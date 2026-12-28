'use strict';

const crypto = require('crypto');
const { bindJobOwnerScope, jobOwnerScopeFromJob } = require('../security/job-ownership');
const { DEFAULT_TTL_MS, DEFAULT_RUNNING_TTL_MS } = require('./store');
const contract = require('../../shared/agent-contract');

const DEFAULT_STREAM_KEY = 'chatui:jobs:events:v1';
const DEFAULT_COMMAND_STREAM_KEY = 'chatui:jobs:commands:v1';
const DEFAULT_STREAM_MAX_LENGTH = 10000;
const DEFAULT_COMMAND_STREAM_MAX_LENGTH = 1000;
const DEFAULT_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const DEFAULT_PUBLISH_DELAY_MS = 40;
const DEFAULT_REMOTE_CACHE_ENTRIES = 1000;
const DEFAULT_LEASE_MS = 30 * 1000;
const DEFAULT_LEASE_HEARTBEAT_MS = 5 * 1000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30 * 1000;
const COMMAND_RESPONSE_TTL_SLACK_MS = 30 * 1000;
const JOB_INTERRUPTED_MESSAGE = '\u4efb\u52a1\u56e0\u670d\u52a1\u91cd\u542f\u5df2\u4e2d\u65ad\uff0c\u8bf7\u91cd\u65b0\u53d1\u9001';
const JOB_INTERRUPTED_CODE = 'JOB_INTERRUPTED_BY_RESTART';

// Every write that can create or replace a job snapshot is guarded by the
// lease in one Redis script. A stale runner therefore cannot overwrite a newer
// snapshot, delete another instance's lease, or resurrect an orphaned job.
const SAVE_RUNNING_SCRIPT = `
-- JOB_SAVE_RUNNING
local owner = redis.call('GET', KEYS[1])
if owner then
  if owner ~= ARGV[1] then return 0 end
elseif redis.call('EXISTS', KEYS[2]) == 1 then
  return 0
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
redis.call('SET', KEYS[2], ARGV[3], 'PX', ARGV[4])
return 1
`;

const SAVE_TERMINAL_SCRIPT = `
-- JOB_SAVE_TERMINAL
local owner = redis.call('GET', KEYS[1])
if owner then
  if owner ~= ARGV[1] then return 0 end
else
  local existing = redis.call('GET', KEYS[2])
  if existing then
    local ok, decoded = pcall(cjson.decode, existing)
    if not ok or type(decoded) ~= 'table' or decoded.status == 'running' or decoded.runnerInstanceId ~= ARGV[1] then
      return 0
    end
  end
end
redis.call('SET', KEYS[2], ARGV[3], 'PX', ARGV[2])
if owner then redis.call('DEL', KEYS[1]) end
return 1
`;

const MARK_INTERRUPTED_SCRIPT = `
-- JOB_MARK_INTERRUPTED
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
return 1
`;

const REMOVE_JOB_SCRIPT = `
-- JOB_REMOVE
local owner = redis.call('GET', KEYS[1])
if owner and owner ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[2])
if owner then redis.call('DEL', KEYS[1]) end
return 1
`;

function cloneJson(value) {
  if (value === undefined) return null;
  try { return JSON.parse(JSON.stringify(value)); } catch { return null; }
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function commandError(message, code = 'JOB_RUNNER_COMMAND_FAILED', statusCode = 500) {
  const error = new Error(String(message || '跨实例任务命令执行失败'));
  error.code = String(code || 'JOB_RUNNER_COMMAND_FAILED');
  error.statusCode = Number(statusCode) || 500;
  return error;
}

function serializeRunnerError(error = {}) {
  const statusCode = Number(error?.statusCode);
  const result = {
    message: String(error?.message || '跨实例任务命令执行失败'),
    code: String(error?.code || 'JOB_RUNNER_COMMAND_FAILED'),
    statusCode: Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599 ? statusCode : 500,
  };
  for (const key of ['name', 'toolMessage', 'toolTraceSummary', 'userMessage']) {
    if (typeof error?.[key] === 'string' && error[key].trim()) result[key] = error[key].trim();
  }
  if (error?.fatal === true || error?.fatal === false) result.fatal = error.fatal;
  return result;
}

function deserializeRunnerError(value = {}) {
  const error = commandError(value?.message, value?.code, value?.statusCode);
  for (const key of ['name', 'toolMessage', 'toolTraceSummary', 'userMessage']) {
    if (typeof value?.[key] === 'string' && value[key]) error[key] = value[key];
  }
  if (value?.fatal === true || value?.fatal === false) error.fatal = value.fatal;
  return error;
}

function snapshotResourceRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const id = String(value.id || '').trim();
  if (!id || id.length > 128) return null;
  const resourceIds = [];
  for (const rawId of Array.isArray(value.resourceIds) ? value.resourceIds : []) {
    const resourceId = String(rawId || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(resourceId) || resourceIds.includes(resourceId)) continue;
    resourceIds.push(resourceId);
    if (resourceIds.length >= contract.AGENT_MAX_RESOURCES) break;
  }
  if (!resourceIds.length) return null;
  const createdAt = finiteNumber(value.createdAt);
  return {
    id,
    resourceIds,
    ...(createdAt && createdAt > 0 ? { createdAt } : {}),
  };
}

function buildJobSnapshot(job = {}, kind = '') {
  const snapshot = {
    version: 1,
    kind: String(kind || job.kind || '').trim(),
    id: String(job.id || ''),
    status: String(job.status || ''),
    createdAt: Number(job.createdAt) || 0,
    updatedAt: Number(job.updatedAt) || 0,
    ownerScope: jobOwnerScopeFromJob(job),
    data: cloneJson(job.data),
    error: job.error ? String(job.error) : '',
    errorCode: job.errorCode ? String(job.errorCode) : '',
    errorStatus: finiteNumber(job.errorStatus),
    firstTokenMs: finiteNumber(job.firstTokenMs),
    durationMs: finiteNumber(job.durationMs),
    compactStream: job.compactStream === true,
    streamMode: String(job.streamMode || ''),
    streamSeq: Number(job.streamSeq) || 0,
    agentTextRevision: Number(job.agentTextRevision) || 0,
    agentStreamSeq: Number(job.agentStreamSeq) || 0,
    agentStreamFrameSeq: Number(job.agentStreamFrameSeq) || 0,
    firstTokenNotified: job.firstTokenNotified === true,
    pluginTrace: Array.isArray(job.pluginTrace) ? cloneJson(job.pluginTrace) : null,
    agentTrace: job.agentTrace && typeof job.agentTrace === 'object' ? cloneJson(job.agentTrace) : null,
    tasks: Array.isArray(job.tasks) ? cloneJson(job.tasks) : null,
    runnerInstanceId: String(job.runnerInstanceId || ''),
    leaseExpiresAt: finiteNumber(job.leaseExpiresAt),
    resourceRequest: snapshotResourceRequest(job.resourceRequest),
  };
  return snapshot;
}

function mergeSnapshotIntoJob(job, snapshot = {}) {
  for (const key of Object.keys(job)) delete job[key];
  for (const [key, value] of Object.entries(snapshot)) {
    if (key === 'ownerScope' || key === 'version') continue;
    job[key] = cloneJson(value);
  }
  bindJobOwnerScope(job, snapshot.ownerScope);
  return job;
}

function createRedisJobStateService({
  client = null,
  reader = null,
  errorLog = null,
  onUpdate = null,
  onDelete = null,
  onCommand = null,
  hasLocalSubscriber = null,
  keyPrefix = 'chatui:jobs:v1',
  streamKey = DEFAULT_STREAM_KEY,
  commandStreamKey = DEFAULT_COMMAND_STREAM_KEY,
  ttlMs = DEFAULT_TTL_MS,
  runningTtlMs = DEFAULT_RUNNING_TTL_MS,
  snapshotMaxBytes = DEFAULT_SNAPSHOT_BYTES,
  publishDelayMs = DEFAULT_PUBLISH_DELAY_MS,
  leaseMs = DEFAULT_LEASE_MS,
  leaseHeartbeatMs = DEFAULT_LEASE_HEARTBEAT_MS,
  streamMaxLength = DEFAULT_STREAM_MAX_LENGTH,
  commandStreamMaxLength = DEFAULT_COMMAND_STREAM_MAX_LENGTH,
  snapshotCacheMaxEntries = DEFAULT_REMOTE_CACHE_ENTRIES,
  instanceId = crypto.randomUUID(),
  now = () => Date.now(),
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  const snapshots = new Map();
  const pendingSaves = new Map();
  const leaseTimers = new Map();
  const pendingCommands = new Map();
  const omittedSnapshots = new Set();
  const boundedTtlMs = Math.max(1, Number(ttlMs) || DEFAULT_TTL_MS);
  const boundedRunningTtlMs = Math.max(1, Number(runningTtlMs) || DEFAULT_RUNNING_TTL_MS);
  const boundedSnapshotBytes = Math.max(1024, Number(snapshotMaxBytes) || DEFAULT_SNAPSHOT_BYTES);
  const boundedPublishDelayMs = Math.max(0, Number(publishDelayMs) || 0);
  const boundedLeaseMs = Math.max(1000, Number(leaseMs) || DEFAULT_LEASE_MS);
  const boundedLeaseHeartbeatMs = Math.max(250, Math.min(
    Number(leaseHeartbeatMs) || DEFAULT_LEASE_HEARTBEAT_MS,
    Math.floor(boundedLeaseMs / 2),
  ));
  const boundedStreamMaxLength = Math.max(1, Number(streamMaxLength) || DEFAULT_STREAM_MAX_LENGTH);
  const boundedCommandStreamMaxLength = Math.max(
    1,
    Number(commandStreamMaxLength) || DEFAULT_COMMAND_STREAM_MAX_LENGTH,
  );
  const boundedSnapshotCacheMaxEntries = Math.max(1, Number(snapshotCacheMaxEntries) || DEFAULT_REMOTE_CACHE_ENTRIES);
  let stopped = false;
  let readerLoop = null;
  let lastEventStreamId = '$';
  let lastCommandStreamId = '$';
  let streamCursorsReady = false;

  function report(operation, error) {
    if (!errorLog || typeof errorLog.log !== 'function') return;
    const safeError = new Error('Redis job state operation failed');
    safeError.code = String(error?.code || 'REDIS_JOB_STATE_ERROR');
    try { errorLog.log(safeError, { source: 'redis-job-state', operation }); } catch {}
  }

  function ready(target = client) {
    return !!target && (target.status === undefined || target.status === 'ready');
  }

  function waitForReady(target = client, timeoutMs = 3000) {
    if (stopped) return Promise.resolve(false);
    if (ready(target)) return Promise.resolve(true);
    if (!target || typeof target.once !== 'function' || typeof target.removeListener !== 'function') {
      return Promise.resolve(false);
    }
    return new Promise(resolve => {
      let settled = false;
      let timer = null;
      const cleanup = () => {
        if (timer !== null) clearTimeoutImpl(timer);
        target.removeListener('ready', onReady);
      };
      const finish = value => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const onReady = () => finish(true);
      timer = setTimeoutImpl(() => finish(false), Math.max(250, Number(timeoutMs) || 3000));
      timer?.unref?.();
      target.once('ready', onReady);
      if (ready(target)) finish(true);
    });
  }

  function keyFor(kind, id) {
    return `${keyPrefix}:${String(kind || '')}:${String(id || '')}`;
  }

  function commandKey(commandId, suffix) {
    return `${keyPrefix}:command:${String(commandId || '')}:${String(suffix || '')}`;
  }

  function leaseKeyFor(kind, id) {
    return `${keyFor(kind, id)}:lease`;
  }

  function clearLeaseTimer(kind, id) {
    const key = `${String(kind || '')}:${String(id || '')}`;
    const entry = leaseTimers.get(key);
    if (entry?.timer) clearTimeoutImpl(entry.timer);
    leaseTimers.delete(key);
  }

  function armLeaseHeartbeat(job, kind) {
    const resolvedKind = String(kind || job?.kind || '').trim();
    const id = String(job?.id || '');
    if (stopped || !ready() || !resolvedKind || !id || job?.status !== 'running') {
      clearLeaseTimer(resolvedKind, id);
      return false;
    }
    const key = `${resolvedKind}:${id}`;
    if (leaseTimers.get(key)?.job === job) return true;
    clearLeaseTimer(resolvedKind, id);
    const timer = setTimeoutImpl(() => {
      leaseTimers.delete(key);
      const slot = pendingSaves.get(key);
      const latest = slot?.next?.job || slot?.active?.job || job;
      if (!stopped && latest.status === 'running') void saveNow(latest, { kind: resolvedKind, publish: false });
    }, boundedLeaseHeartbeatMs);
    timer?.unref?.();
    leaseTimers.set(key, { job, kind: resolvedKind, timer });
    return true;
  }

  function ttlFor(snapshot) {
    return snapshot.status === 'running' ? boundedRunningTtlMs + 60000 : boundedTtlMs + 60000;
  }

  function boundedSnapshot(snapshot) {
    let raw = JSON.stringify(snapshot);
    if (Buffer.byteLength(raw, 'utf8') <= boundedSnapshotBytes) {
      return { snapshot, raw, dataOmitted: false };
    }
    const compact = { ...snapshot, data: null, snapshotDataOmitted: true };
    if (Array.isArray(compact.tasks)) {
      compact.tasks = compact.tasks.map(task => ({ ...task, data: null }));
    }
    raw = JSON.stringify(compact);
    if (Buffer.byteLength(raw, 'utf8') > boundedSnapshotBytes) {
      throw Object.assign(new Error('Job snapshot exceeds Redis size limit'), { code: 'JOB_SNAPSHOT_TOO_LARGE' });
    }
    return { snapshot: compact, raw, dataOmitted: true };
  }

  async function writeSnapshot(job, slot, publish) {
    try {
      if (!await waitForReady() || stopped || slot.removing) return false;
      const snapshot = buildJobSnapshot(job, slot.kind);
      const savedAt = now();
      snapshot.runnerInstanceId = instanceId;
      snapshot.leaseExpiresAt = snapshot.status === 'running' ? savedAt + boundedLeaseMs : null;
      const bounded = boundedSnapshot(snapshot);
      const { snapshot: savedSnapshot, raw, dataOmitted } = bounded;
      if (!savedSnapshot.kind || !savedSnapshot.ownerScope) throw Object.assign(new Error('Job snapshot is incomplete'), { code: 'JOB_SNAPSHOT_INCOMPLETE' });
      const snapshotKey = keyFor(savedSnapshot.kind, savedSnapshot.id);
      const leaseKey = leaseKeyFor(savedSnapshot.kind, savedSnapshot.id);
      const snapshotTtl = ttlFor(savedSnapshot);
      const saved = savedSnapshot.status === 'running'
        ? Number(await client.eval(
          SAVE_RUNNING_SCRIPT,
          2,
          leaseKey,
          snapshotKey,
          instanceId,
          String(boundedLeaseMs),
          raw,
          String(snapshotTtl),
        ))
        : Number(await client.eval(
          SAVE_TERMINAL_SCRIPT,
          2,
          leaseKey,
          snapshotKey,
          instanceId,
          String(snapshotTtl),
          raw,
        ));
      if (stopped || slot.removing) return false;
      if (saved !== 1) {
        cancelPendingSave(slot);
        clearLeaseTimer(savedSnapshot.kind, savedSnapshot.id);
        report('lease', Object.assign(new Error('Job lease ownership lost'), { code: 'JOB_LEASE_LOST' }));
        return false;
      }
      if (dataOmitted && !omittedSnapshots.has(snapshotKey)) {
        omittedSnapshots.add(snapshotKey);
        report('snapshot-size', Object.assign(new Error('large job data omitted'), { code: 'JOB_SNAPSHOT_DATA_OMITTED' }));
      }
      if (savedSnapshot.status === 'running') armLeaseHeartbeat(job, savedSnapshot.kind);
      else clearLeaseTimer(savedSnapshot.kind, savedSnapshot.id);
      // The lease and snapshot have committed. A missed stream notification
      // cannot turn this claim into a loss or leave a job without a runner.
      if (publish) {
        try {
          await client.xadd(
            streamKey,
            'MAXLEN', '~', boundedStreamMaxLength,
            '*',
            'payload', JSON.stringify({
              jobId: savedSnapshot.id,
              kind: savedSnapshot.kind,
              status: savedSnapshot.status,
              updatedAt: savedSnapshot.updatedAt,
              instanceId,
            }),
          );
        } catch (error) {
          report('publish', error);
        }
      }
      return true;
    } catch (error) {
      report('save', error);
      return false;
    }
  }

  function saveSlot(kind, id) {
    const key = `${kind}:${id}`;
    let slot = pendingSaves.get(key);
    if (!slot) {
      slot = { key, kind, timer: null, active: null, next: null, removing: false };
      pendingSaves.set(key, slot);
    }
    return slot;
  }

  function cancelPendingSave(slot) {
    if (slot.timer !== null) clearTimeoutImpl(slot.timer);
    slot.timer = null;
    slot.next?.resolve(false);
    slot.next = null;
  }

  async function drainSave(slot) {
    if (slot.active || slot.timer !== null || !slot.next || slot.removing || stopped) return;
    const current = slot.next;
    slot.next = null;
    slot.active = current;
    const saved = await writeSnapshot(current.job, slot, current.publish);
    slot.active = null;
    current.resolve(saved);
    if (slot.removing || stopped) return;
    if (slot.next) void drainSave(slot);
    else pendingSaves.delete(slot.key);
  }

  // Only serialize at dispatch. While Redis is busy, keep one reference to the
  // latest state, not a promise chain or a copy of each growing response.
  function queueSave(job, kind, publish, immediate) {
    const resolvedKind = String(kind || job?.kind || '').trim();
    if (stopped || !job?.id || !resolvedKind) return null;
    const slot = saveSlot(resolvedKind, job.id);
    if (slot.removing) return null;
    const previous = slot.next || slot.active;
    if (previous && previous.job !== job) {
      if (jobOwnerScopeFromJob(previous.job) !== jobOwnerScopeFromJob(job)) return null;
      if (previous.job.status !== 'running' && job.status === 'running') return null;
    }
    if (!slot.next) {
      const next = { job, publish };
      next.result = new Promise(resolve => { next.resolve = resolve; });
      slot.next = next;
      if (!immediate) {
        slot.timer = setTimeoutImpl(() => {
          slot.timer = null;
          void drainSave(slot);
        }, boundedPublishDelayMs);
        slot.timer?.unref?.();
      }
    } else {
      slot.next.job = job;
      slot.next.publish ||= publish;
    }
    const result = slot.next.result;
    if (immediate) {
      if (slot.timer !== null) clearTimeoutImpl(slot.timer);
      slot.timer = null;
      void drainSave(slot);
    }
    return result;
  }

  async function saveNow(job, { kind = '', publish = true } = {}) {
    return queueSave(job, kind, publish, true) || false;
  }

  function schedule(job, { kind = '', flush = false } = {}) {
    const immediate = flush || job?.status === 'done' || job?.status === 'error';
    return ready() && !!queueSave(job, kind, true, immediate);
  }

  async function markInterrupted(job, kind, snapshot, expectedRaw = '') {
    if (!expectedRaw) return false;
    const interrupted = {
      ...snapshot,
      status: 'error',
      error: JOB_INTERRUPTED_MESSAGE,
      errorCode: JOB_INTERRUPTED_CODE,
      errorStatus: null,
      updatedAt: now(),
      runnerInstanceId: '',
      leaseExpiresAt: null,
    };
    const bounded = boundedSnapshot(interrupted);
    const snapshotKey = keyFor(kind, interrupted.id);
    const leaseKey = leaseKeyFor(kind, interrupted.id);
    try {
      const updated = Number(await client.eval(
        MARK_INTERRUPTED_SCRIPT,
        2,
        leaseKey,
        snapshotKey,
        String(expectedRaw),
        bounded.raw,
        String(ttlFor(bounded.snapshot)),
      ));
      if (updated !== 1) return false;
    } catch (error) {
      report('interrupt', error);
      return false;
    }
    clearLeaseTimer(kind, interrupted.id);
    try {
      await client.xadd(
        streamKey,
        'MAXLEN', '~', boundedStreamMaxLength,
        '*',
        'payload', JSON.stringify({
          jobId: interrupted.id,
          kind,
          status: interrupted.status,
          updatedAt: interrupted.updatedAt,
          instanceId,
        }),
      );
    } catch (error) {
      report('interrupt-event', error);
    }
    mergeSnapshotIntoJob(job, interrupted);
    return true;
  }

  async function load(kind, id) {
    if (!kind || !id || !await waitForReady()) return null;
    try {
      const raw = await client.get(keyFor(kind, id));
      if (!raw) return null;
      const snapshot = JSON.parse(String(raw));
      const cacheKey = `${kind}:${id}`;
      let job = snapshots.get(cacheKey);
      if (job) snapshots.delete(cacheKey);
      else job = {};
      snapshots.set(cacheKey, job);
      while (snapshots.size > boundedSnapshotCacheMaxEntries) snapshots.delete(snapshots.keys().next().value);
      mergeSnapshotIntoJob(job, snapshot);
      if (snapshot.status === 'running') {
        const lease = await client.get(leaseKeyFor(kind, id));
        if (!lease) {
          const interrupted = await markInterrupted(job, kind, snapshot, String(raw));
          if (!interrupted) {
            const latest = await client.get(keyFor(kind, id));
            if (latest && String(latest) !== String(raw)) {
              try { mergeSnapshotIntoJob(job, JSON.parse(String(latest))); } catch {}
            }
          }
        }
      }
      return job;
    } catch (error) {
      report('load', error);
      return null;
    }
  }

  async function remove(kind, id) {
    if (stopped || !kind || !id) return false;
    const slot = saveSlot(kind, id);
    if (slot.removing) return false;
    slot.removing = true;
    cancelPendingSave(slot);
    clearLeaseTimer(kind, id);
    try {
      // An already submitted write must finish before this key can be deleted.
      if (slot.active) await slot.active.result;
      if (stopped || !ready()) return false;
      const removed = Number(await client.eval(
        REMOVE_JOB_SCRIPT,
        2,
        leaseKeyFor(kind, id),
        keyFor(kind, id),
        instanceId,
      ));
      if (removed !== 1) {
        report('remove-lease', Object.assign(new Error('Job lease ownership lost'), { code: 'JOB_LEASE_LOST' }));
        return false;
      }
      snapshots.delete(slot.key);
      omittedSnapshots.delete(keyFor(kind, id));
      await client.xadd(
        streamKey,
        'MAXLEN', '~', boundedStreamMaxLength,
        '*',
        'payload', JSON.stringify({ jobId: String(id), kind: String(kind), deleted: true, updatedAt: now(), instanceId }),
      );
      return true;
    } catch (error) {
      report('remove', error);
      return false;
    } finally {
      pendingSaves.delete(slot.key);
    }
  }

  async function command(targetInstanceId, name, payload = {}, { timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS } = {}) {
    const target = String(targetInstanceId || '').trim();
    const commandName = String(name || '').trim();
    if (!target || !commandName) {
      throw commandError('跨实例任务命令缺少目标或名称。', 'JOB_RUNNER_COMMAND_INVALID', 400);
    }
    if (target === instanceId) {
      if (typeof onCommand !== 'function') {
        throw commandError('当前实例不支持跨实例任务命令。', 'JOB_RUNNER_COMMAND_UNAVAILABLE', 503);
      }
      return onCommand(commandName, payload ?? {});
    }
    if (!client || stopped || !await waitForReady()) {
      throw commandError('任务执行实例当前不可用，请稍后重试。', 'JOB_RUNNER_UNAVAILABLE', 503);
    }
    const limit = Math.max(1000, Math.floor(Number(timeoutMs) || DEFAULT_COMMAND_TIMEOUT_MS));
    const commandId = crypto.randomUUID();
    const requestKey = commandKey(commandId, 'request');
    const responseKey = commandKey(commandId, 'response');
    let rawRequest = '';
    try {
      rawRequest = JSON.stringify({ name: commandName, payload: payload ?? {} });
    } catch {
      throw commandError('跨实例任务命令内容无效。', 'JOB_RUNNER_COMMAND_INVALID', 400);
    }
    try {
      await client.set(requestKey, rawRequest, 'PX', limit + COMMAND_RESPONSE_TTL_SLACK_MS);
    } catch (error) {
      report('command-save', error);
      throw commandError('无法保存跨实例任务命令，请稍后重试。', 'JOB_RUNNER_UNAVAILABLE', 503);
    }
    let resolveCommand;
    let rejectCommand;
    const result = new Promise((resolve, reject) => {
      resolveCommand = resolve;
      rejectCommand = reject;
    });
    const timer = setTimeoutImpl(() => {
      const pending = pendingCommands.get(commandId);
      if (!pending) return;
      pendingCommands.delete(commandId);
      try { Promise.resolve(client.del(requestKey)).catch(() => {}); } catch {}
      pending.reject(commandError('任务执行实例未及时响应，请稍后重试。', 'JOB_RUNNER_COMMAND_TIMEOUT', 504));
    }, limit);
    timer?.unref?.();
    pendingCommands.set(commandId, {
      resolve: resolveCommand,
      reject: rejectCommand,
      timer,
      requestKey,
      responseKey,
    });
    try {
      await client.xadd(
        commandStreamKey,
        'MAXLEN', '~', boundedCommandStreamMaxLength,
        '*',
        'payload',
        JSON.stringify({
          type: 'runner_command',
          commandId,
          targetInstanceId: target,
          sourceInstanceId: instanceId,
          name: commandName,
          responseTtlMs: limit + COMMAND_RESPONSE_TTL_SLACK_MS,
          createdAt: now(),
        }),
      );
    } catch (error) {
      const pending = pendingCommands.get(commandId);
      if (pending) clearTimeoutImpl(pending.timer);
      pendingCommands.delete(commandId);
      try { Promise.resolve(client.del(requestKey)).catch(() => {}); } catch {}
      report('command-publish', error);
      rejectCommand(commandError('无法发送跨实例任务命令，请稍后重试。', 'JOB_RUNNER_UNAVAILABLE', 503));
    }
    return result;
  }

  async function acknowledgeCommandEvent(context = {}) {
    const ackStream = String(context?.stream || '').trim();
    const ackId = String(context?.id || '').trim();
    if (!ackStream || !ackId || !client || typeof client.xdel !== 'function') return false;
    try {
      await client.xdel(ackStream, ackId);
      return true;
    } catch (error) {
      report('command-ack', error);
      return false;
    }
  }

  async function handleCommandMessage(message = {}, context = {}) {
    if (message.type === 'runner_command') {
      if (String(message.targetInstanceId || '') !== instanceId) return;
      try {
        const commandId = String(message.commandId || '').trim();
        if (!commandId) return;
        const requestKey = commandKey(commandId, 'request');
        const responseKey = commandKey(commandId, 'response');
        let request = null;
        try {
          const raw = await client.get(requestKey);
          await client.del(requestKey);
          if (raw) request = JSON.parse(String(raw));
        } catch (error) {
          report('command-consume', error);
        }
        let response;
        if (!request || !request.name) {
          response = {
            ok: false,
            error: serializeRunnerError(commandError('跨实例任务命令已过期。', 'JOB_RUNNER_COMMAND_EXPIRED', 409)),
          };
        } else if (typeof onCommand !== 'function') {
          response = {
            ok: false,
            error: serializeRunnerError(commandError('当前实例不支持该任务命令。', 'JOB_RUNNER_COMMAND_UNAVAILABLE', 503)),
          };
        } else {
          try {
            response = { ok: true, value: await onCommand(String(request.name), request.payload ?? {}) };
          } catch (error) {
            response = { ok: false, error: serializeRunnerError(error) };
          }
        }
        const ttl = Math.max(
          1000,
          Math.floor(Number(message.responseTtlMs) || (DEFAULT_COMMAND_TIMEOUT_MS + COMMAND_RESPONSE_TTL_SLACK_MS)),
        );
        try {
          await client.set(responseKey, JSON.stringify(response), 'PX', ttl);
          await client.xadd(
            commandStreamKey,
            'MAXLEN', '~', boundedCommandStreamMaxLength,
            '*',
            'payload',
            JSON.stringify({
              type: 'runner_command_result',
              commandId,
              targetInstanceId: String(message.sourceInstanceId || ''),
              sourceInstanceId: instanceId,
            }),
          );
        } catch (error) {
          report('command-response', error);
        }
      } finally {
        await acknowledgeCommandEvent(context);
      }
      return;
    }
    if (message.type === 'runner_command_result') {
      if (String(message.targetInstanceId || '') !== instanceId) return;
      try {
        const commandId = String(message.commandId || '').trim();
        const pending = pendingCommands.get(commandId);
        if (!pending) return;
        pendingCommands.delete(commandId);
        clearTimeoutImpl(pending.timer);
        let raw = '';
        try {
          raw = await client.get(pending.responseKey);
          await client.del(pending.responseKey);
        } catch (error) {
          report('command-result-read', error);
        }
        let response = null;
        try { response = raw ? JSON.parse(String(raw)) : null; } catch {}
        if (!response) {
          pending.reject(commandError('跨实例任务响应已过期，请稍后重试。', 'JOB_RUNNER_COMMAND_EXPIRED', 409));
          return;
        }
        if (response.ok) pending.resolve(response.value);
        else pending.reject(deserializeRunnerError(response.error));
      } finally {
        await acknowledgeCommandEvent(context);
      }
    }
  }

  async function handleStreamMessage(message = {}, context = {}) {
    if (message?.type === 'runner_command' || message?.type === 'runner_command_result') {
      await handleCommandMessage(message, context);
      return;
    }
    if (!message || message.deleted) {
      if (message?.kind && message?.jobId && typeof onDelete === 'function') {
        onDelete(String(message.kind), String(message.jobId));
      }
      return;
    }
    if (message.instanceId && message.instanceId === instanceId) return;
    const kind = String(message.kind || '').trim();
    const jobId = String(message.jobId || '').trim();
    if (!kind || !jobId) return;
    if (typeof hasLocalSubscriber === 'function') {
      let hasLocal = true;
      try { hasLocal = hasLocalSubscriber(kind, jobId) !== false; } catch (error) { report('subscriber-check', error); }
      if (!hasLocal) return;
    }
    const job = await load(kind, jobId);
    if (job && typeof onUpdate === 'function') onUpdate(kind, job);
  }

  async function resolveStreamCursor(target, key) {
    if (!target || typeof target.xrevrange !== 'function') return '$';
    try {
      const entries = await target.xrevrange(key, '+', '-', 'COUNT', 1);
      if (Array.isArray(entries) && entries.length) return String(entries[0][0]);
      return '0-0';
    } catch (error) {
      report('stream-cursor', error);
      return '$';
    }
  }

  async function initializeStreamCursors() {
    if (streamCursorsReady) return;
    const [eventId, commandId] = await Promise.all([
      resolveStreamCursor(reader, streamKey),
      resolveStreamCursor(reader, commandStreamKey),
    ]);
    if (stopped) return;
    lastEventStreamId = eventId;
    lastCommandStreamId = commandId;
    streamCursorsReady = true;
  }

  async function readLoop() {
    while (!stopped) {
      if (!ready(reader)) {
        await new Promise(resolve => setTimeoutImpl(resolve, 100));
        continue;
      }
      try {
        await initializeStreamCursors();
        if (stopped) break;
        const response = await reader.xread(
          'BLOCK', 1000, 'COUNT', 100,
          'STREAMS', streamKey, commandStreamKey,
          lastEventStreamId, lastCommandStreamId,
        );
        if (!response?.length) continue;
        if (stopped) break;
        for (const [streamName, entries] of response) {
          const sourceStream = String(streamName || '');
          const isCommandStream = sourceStream === commandStreamKey;
          if (!isCommandStream && sourceStream !== streamKey) continue;
          for (const [id, fields] of entries || []) {
            if (stopped) break;
            const entryId = String(id);
            if (isCommandStream) lastCommandStreamId = entryId;
            else lastEventStreamId = entryId;
            const values = Array.isArray(fields) ? fields : [];
            const payloadIndex = values.findIndex(value => value === 'payload');
            if (payloadIndex < 0 || payloadIndex + 1 >= values.length) continue;
            let message = null;
            try { message = JSON.parse(values[payloadIndex + 1]); } catch { continue; }
            try {
              await handleStreamMessage(message, { stream: sourceStream, id: entryId });
            } catch {}
          }
        }
      } catch (error) {
        if (!stopped) report('stream-read', error);
        await new Promise(resolve => setTimeoutImpl(resolve, 500));
      }
    }
  }

  function start() {
    if (stopped || !reader) return false;
    if (!readerLoop) readerLoop = Promise.resolve().then(readLoop);
    return true;
  }

  async function stop() {
    stopped = true;
    for (const slot of pendingSaves.values()) cancelPendingSave(slot);
    for (const entry of leaseTimers.values()) {
      if (entry?.timer) clearTimeoutImpl(entry.timer);
    }
    for (const pending of pendingCommands.values()) {
      if (pending?.timer) clearTimeoutImpl(pending.timer);
      pending.reject(commandError('服务正在停止，跨实例任务命令已取消。', 'JOB_RUNNER_COMMAND_CANCELLED', 503));
    }
    pendingSaves.clear();
    leaseTimers.clear();
    pendingCommands.clear();
    await readerLoop?.catch(() => {});
    readerLoop = null;
  }

  return Object.freeze({
    enabled: !!client,
    instanceId,
    command,
    handleStreamMessage,
    leaseKeyFor,
    load,
    remove,
    saveNow,
    schedule,
    start,
    stop,
    buildSnapshot: job => buildJobSnapshot(job, job?.kind),
    keyFor,
  });
}

module.exports = {
  DEFAULT_COMMAND_STREAM_KEY,
  DEFAULT_LEASE_HEARTBEAT_MS,
  DEFAULT_LEASE_MS,
  DEFAULT_PUBLISH_DELAY_MS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_REMOTE_CACHE_ENTRIES,
  DEFAULT_SNAPSHOT_BYTES,
  DEFAULT_STREAM_MAX_LENGTH,
  JOB_INTERRUPTED_CODE,
  JOB_INTERRUPTED_MESSAGE,
  buildJobSnapshot,
  createRedisJobStateService,
  mergeSnapshotIntoJob,
};
