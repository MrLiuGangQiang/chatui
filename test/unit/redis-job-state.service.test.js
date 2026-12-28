'use strict';

const assert = require('assert');
const { bindJobOwnerScope, jobOwnerScopeFromJob } = require('../../server/security/job-ownership');
const { createRedisJobStateService, DEFAULT_COMMAND_STREAM_KEY } = require('../../server/jobs/redis-state');
const { makeRedisJobStateFake } = require('../helpers/redis-job-state-fake');

async function waitFor(predicate, message = 'timed out waiting for condition', timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  throw new Error(message);
}

function withTimeout(promise, timeoutMs, message = 'timed out waiting for promise') {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function sampleJob(ownerScope, overrides = {}) {
  const job = {
    id: 'chatjob-cross-12345678',
    kind: 'chat',
    status: 'running',
    createdAt: 1000,
    updatedAt: 2000,
    apiKey: 'raw-api-key-must-not-persist',
    payload: { messages: [{ role: 'user', content: 'private request' }] },
    data: { choices: [{ message: { content: 'A', reasoning_content: '' } }] },
    error: '',
    compactStream: true,
    streamSeq: 3,
    firstTokenMs: 12,
    durationMs: null,
    ...overrides,
  };
  bindJobOwnerScope(job, ownerScope);
  return job;
}

async function testRedisJobStatePersistsOnlySharedPublicSnapshot() {
  const redis = makeRedisJobStateFake();
  const service = createRedisJobStateService({ client: redis, instanceId: 'instance-a' });
  const ownerScope = Buffer.alloc(32, 1).toString('base64url');
  const job = sampleJob(ownerScope);
  assert.strictEqual(await service.saveNow(job, { kind: 'chat' }), true);
  const raw = redis.strings.get(service.keyFor('chat', job.id));
  assert.ok(raw, 'the job snapshot must be stored under the job key');
  assert.ok(!raw.includes('raw-api-key-must-not-persist'));
  assert.ok(!raw.includes('private request'));
  assert.ok(raw.includes('"kind":"chat"'));
  assert.ok(raw.includes(ownerScope));
  assert.strictEqual(redis.events.length, 1);
  assert.strictEqual(redis.events[0].instanceId, 'instance-a');
}

async function testRedisAgentClaimSurvivesNotificationFailureAfterLeaseCommit() {
  const redis = makeRedisJobStateFake();
  redis.xadd = async () => { throw new Error('notifications unavailable'); };
  const service = createRedisJobStateService({ client: redis, instanceId: 'agent-runner' });
  const job = sampleJob(Buffer.alloc(32, 1).toString('base64url'), { id: 'agentjob-publish-0001', kind: 'agent' });
  try {
    assert.strictEqual(await service.saveNow(job), true, 'a committed lease is not a competing runner');
    assert.strictEqual(await redis.get(service.leaseKeyFor('agent', job.id)), 'agent-runner');
    assert.strictEqual((await service.load('agent', job.id)).status, 'running');
  } finally {
    await service.stop();
  }
}

async function testRedisJobStateLoadHydratesStableOwnedObject() {
  const redis = makeRedisJobStateFake();
  const service = createRedisJobStateService({ client: redis });
  const ownerScope = Buffer.alloc(32, 2).toString('base64url');
  const job = sampleJob(ownerScope);
  await service.saveNow(job, { kind: 'chat' });
  const first = await service.load('chat', job.id);
  assert.strictEqual(jobOwnerScopeFromJob(first), ownerScope);
  job.data.choices[0].message.content = 'AB';
  job.updatedAt = 3000;
  await service.saveNow(job, { kind: 'chat' });
  const second = await service.load('chat', job.id);
  assert.strictEqual(second, first, 'stream updates must reuse one local job object for active SSE bindings');
  assert.strictEqual(second.data.choices[0].message.content, 'AB');
}

async function testExpiredRunningLeaseBecomesTerminalInterruption() {
  let current = 10000;
  const redis = makeRedisJobStateFake();
  const service = createRedisJobStateService({
    client: redis,
    instanceId: 'instance-a',
    now: () => current,
    leaseMs: 60000,
    leaseHeartbeatMs: 5000,
  });
  const ownerScope = Buffer.alloc(32, 6).toString('base64url');
  const job = sampleJob(ownerScope, { id: 'chatjob-interrupt-12345678' });
  await service.saveNow(job, { kind: 'chat' });
  assert.ok(redis.strings.has(service.leaseKeyFor('chat', job.id)), 'a running job must publish a lease');

  await redis.del(service.leaseKeyFor('chat', job.id));
  const interrupted = await service.load('chat', job.id);
  assert.strictEqual(interrupted.status, 'error');
  assert.strictEqual(interrupted.errorCode, 'JOB_INTERRUPTED_BY_RESTART');
  assert.strictEqual(interrupted.error, '\u4efb\u52a1\u56e0\u670d\u52a1\u91cd\u542f\u5df2\u4e2d\u65ad\uff0c\u8bf7\u91cd\u65b0\u53d1\u9001');
  assert.strictEqual(redis.strings.has(service.leaseKeyFor('chat', job.id)), false, 'an interrupted job must release its lease');
  const persisted = JSON.parse(redis.strings.get(service.keyFor('chat', job.id)));
  assert.strictEqual(persisted.status, 'error');
  assert.strictEqual(persisted.errorCode, 'JOB_INTERRUPTED_BY_RESTART');
  assert.strictEqual(redis.events.at(-1).status, 'error');
  await service.stop();
}

async function testRedisJobStreamDispatchIgnoresOriginAndUpdatesRemoteInstance() {
  const redis = makeRedisJobStateFake();
  const updates = [];
  const service = createRedisJobStateService({
    client: redis,
    instanceId: 'instance-b',
    onUpdate: (kind, job) => updates.push({ kind, content: job.data.choices[0].message.content }),
  });
  const ownerScope = Buffer.alloc(32, 3).toString('base64url');
  const job = sampleJob(ownerScope, { id: 'chatjob-remote-12345678' });
  await service.saveNow(job, { kind: 'chat' });

  await service.handleStreamMessage({ kind: 'chat', jobId: job.id, instanceId: 'instance-b' });
  assert.strictEqual(updates.length, 0, 'the origin instance must not echo its own Redis event into SSE');
  await service.handleStreamMessage({ kind: 'chat', jobId: job.id, instanceId: 'instance-a' });
  assert.deepStrictEqual(updates, [{ kind: 'chat', content: 'A' }]);
}

async function testRedisJobStreamSkipsSnapshotLoadWithoutLocalSubscriber() {
  const redis = makeRedisJobStateFake();
  const updates = [];
  const checks = [];
  let subscribed = false;
  const service = createRedisJobStateService({
    client: redis,
    instanceId: 'instance-b',
    onUpdate: (kind, job) => updates.push({ kind, content: job.data.choices[0].message.content }),
    hasLocalSubscriber: (kind, id) => {
      checks.push({ kind, id });
      return subscribed;
    },
  });
  const ownerScope = Buffer.alloc(32, 12).toString('base64url');
  const job = sampleJob(ownerScope, { id: 'chatjob-no-subscriber-12345678' });
  try {
    await service.saveNow(job, { kind: 'chat' });
    const get = redis.get.bind(redis);
    let snapshotReads = 0;
    redis.get = async key => {
      snapshotReads += 1;
      return get(key);
    };
    const message = { kind: 'chat', jobId: job.id, instanceId: 'instance-a' };
    await service.handleStreamMessage(message);
    assert.strictEqual(snapshotReads, 0, 'instances without local subscribers must not reload remote snapshots');
    assert.strictEqual(updates.length, 0);
    assert.deepStrictEqual(checks, [{ kind: 'chat', id: job.id }]);

    subscribed = true;
    await service.handleStreamMessage(message);
    assert.ok(snapshotReads >= 1, 'instances with a local subscriber must reload the snapshot');
    assert.deepStrictEqual(updates, [{ kind: 'chat', content: 'A' }]);
    assert.strictEqual(checks.length, 2);
  } finally {
    await service.stop();
  }
}

async function testSnapshotKeepsNullableMetricsNull() {
  const snapshot = createRedisJobStateService({}).buildSnapshot({
    id: 'chatjob-null-12345678',
    kind: 'chat',
    status: 'running',
    createdAt: 1,
    updatedAt: 2,
    firstTokenMs: null,
    durationMs: null,
  });
  assert.strictEqual(snapshot.firstTokenMs, null);
  assert.strictEqual(snapshot.durationMs, null);
}

async function testRemoteSnapshotCacheIsBounded() {
  const redis = makeRedisJobStateFake();
  const service = createRedisJobStateService({ client: redis, snapshotCacheMaxEntries: 1 });
  const ownerScope = Buffer.alloc(32, 5).toString('base64url');
  const first = sampleJob(ownerScope, { id: 'chatjob-cache-first-12345678' });
  const second = sampleJob(ownerScope, { id: 'chatjob-cache-second-12345678' });
  await service.saveNow(first, { kind: 'chat' });
  await service.saveNow(second, { kind: 'chat' });
  const firstLoaded = await service.load('chat', first.id);
  await service.load('chat', second.id);
  first.data.choices[0].message.content = 'reloaded';
  await service.saveNow(first, { kind: 'chat' });
  const firstReloaded = await service.load('chat', first.id);
  assert.notStrictEqual(firstReloaded, firstLoaded, 'the least-recently-used remote snapshot must be evicted');
  assert.strictEqual(firstReloaded.data.choices[0].message.content, 'reloaded');
}

async function testRedisJobRemoveDeletesSnapshotAndPublishesDeletion() {
  const redis = makeRedisJobStateFake();
  const service = createRedisJobStateService({ client: redis });
  const ownerScope = Buffer.alloc(32, 4).toString('base64url');
  const job = sampleJob(ownerScope, { id: 'agentjob-remove-12345678', kind: 'agent' });
  await service.saveNow(job, { kind: 'agent' });
  assert.strictEqual(await service.remove('agent', job.id), true);
  assert.strictEqual(redis.strings.size, 0);
  assert.strictEqual(redis.events.at(-1).deleted, true);
}

async function testRedisJobStateRejectsStaleRunnerAfterLeaseTakeover() {
  const redis = makeRedisJobStateFake();
  const ownerScope = Buffer.alloc(32, 8).toString('base64url');
  const job = sampleJob(ownerScope, { id: 'chatjob-lease-takeover-12345678' });
  const serviceA = createRedisJobStateService({ client: redis, instanceId: 'instance-a' });
  const serviceB = createRedisJobStateService({ client: redis, instanceId: 'instance-b' });
  await serviceA.saveNow(job, { kind: 'chat' });
  const snapshotKey = serviceA.keyFor('chat', job.id);
  const leaseKey = serviceA.leaseKeyFor('chat', job.id);
  const baseline = redis.strings.get(snapshotKey);
  redis.strings.set(leaseKey, 'instance-b');

  job.data.choices[0].message.content = 'STALE_RUNNING_WRITE';
  job.updatedAt = 9000;
  assert.strictEqual(await serviceA.saveNow(job, { kind: 'chat' }), false,
    'a stale runner must not overwrite a snapshot once another instance owns the lease');
  assert.strictEqual(redis.strings.get(snapshotKey), baseline);
  assert.strictEqual(redis.strings.get(leaseKey), 'instance-b');

  job.status = 'done';
  job.durationMs = 1;
  assert.strictEqual(await serviceA.saveNow(job, { kind: 'chat' }), false,
    'a stale runner must not finalize a job owned by another instance');
  assert.strictEqual(redis.strings.get(leaseKey), 'instance-b', 'stale finalization must not delete the new owner lease');
  assert.strictEqual(await serviceA.remove('chat', job.id), false,
    'a stale instance must not delete a job leased by another instance');
  assert.strictEqual(redis.strings.get(snapshotKey), baseline);
  await serviceA.stop();
  await serviceB.stop();
}

async function testRedisJobStateDoesNotReacquireOwnedSnapshotAfterLeaseExpiry() {
  let current = 10000;
  const redis = makeRedisJobStateFake();
  const ownerScope = Buffer.alloc(32, 9).toString('base64url');
  const job = sampleJob(ownerScope, { id: 'chatjob-lease-expired-12345678' });
  const serviceA = createRedisJobStateService({
    client: redis,
    instanceId: 'instance-a',
    now: () => current,
    leaseMs: 60000,
    leaseHeartbeatMs: 5000,
  });
  const serviceB = createRedisJobStateService({
    client: redis,
    instanceId: 'instance-b',
    now: () => current,
    leaseMs: 60000,
    leaseHeartbeatMs: 5000,
  });
  await serviceA.saveNow(job, { kind: 'chat' });
  const snapshotKey = serviceA.keyFor('chat', job.id);
  const leaseKey = serviceA.leaseKeyFor('chat', job.id);
  const baseline = redis.strings.get(snapshotKey);
  await redis.del(leaseKey);

  current += 1000;
  job.data.choices[0].message.content = 'RESURRECTED';
  assert.strictEqual(await serviceA.saveNow(job, { kind: 'chat' }), false,
    'an expired owner must not silently reacquire an existing running snapshot');
  assert.strictEqual(await serviceB.saveNow(job, { kind: 'chat' }), false,
    'another instance must not take over an existing running snapshot without an explicit recovery path');
  assert.strictEqual(redis.strings.get(snapshotKey), baseline);
  assert.strictEqual(redis.strings.has(leaseKey), false);
  const interrupted = await serviceA.load('chat', job.id);
  assert.strictEqual(interrupted.status, 'error');
  assert.strictEqual(interrupted.errorCode, 'JOB_INTERRUPTED_BY_RESTART');
  await serviceA.stop();
  await serviceB.stop();
}

async function testRedisJobStateAllowsOwnerToFinalizeIdempotently() {
  const redis = makeRedisJobStateFake();
  const ownerScope = Buffer.alloc(32, 10).toString('base64url');
  const job = sampleJob(ownerScope, { id: 'chatjob-lease-terminal-12345678' });
  const service = createRedisJobStateService({ client: redis, instanceId: 'instance-a' });
  await service.saveNow(job, { kind: 'chat' });
  job.status = 'done';
  job.durationMs = 7;
  job.updatedAt = 3000;
  assert.strictEqual(await service.saveNow(job, { kind: 'chat' }), true);
  assert.strictEqual(redis.strings.has(service.leaseKeyFor('chat', job.id)), false);
  job.durationMs = 8;
  job.updatedAt = 4000;
  assert.strictEqual(await service.saveNow(job, { kind: 'chat' }), true,
    'the owning instance may update its own terminal snapshot without resurrecting a lease');
  const persisted = JSON.parse(redis.strings.get(service.keyFor('chat', job.id)));
  assert.strictEqual(persisted.status, 'done');
  assert.strictEqual(persisted.durationMs, 8);
}

async function testRedisJobStatePersistsAgentResourceRequestMetadata() {
  const redis = makeRedisJobStateFake();
  const service = createRedisJobStateService({ client: redis, instanceId: 'instance-a' });
  const ownerScope = Buffer.alloc(32, 11).toString('base64url');
  const resourceRequest = { id: 'resource-req-cross-1', resourceIds: ['img_current_1'], createdAt: 1234 };
  const job = sampleJob(ownerScope, {
    id: 'agentjob-cross-resource',
    kind: 'agent',
    resourceRequest,
  });

  assert.strictEqual(await service.saveNow(job, { kind: 'agent' }), true);
  const raw = redis.strings.get(service.keyFor('agent', job.id));
  const snapshot = JSON.parse(raw);
  assert.deepStrictEqual(snapshot.resourceRequest, resourceRequest,
    'the shared snapshot must expose only the pending resource request metadata needed by any instance');
  const loaded = await service.load('agent', job.id);
  assert.deepStrictEqual(loaded.resourceRequest, resourceRequest);
}

async function testRedisJobStateRoutesRunnerCommandsAcrossInstances() {
  const redis = makeRedisJobStateFake();
  const commands = [];
  const commandEntries = () => redis.streams.get(DEFAULT_COMMAND_STREAM_KEY) || [];
  const serviceA = createRedisJobStateService({ client: redis, instanceId: 'instance-a' });
  const serviceB = createRedisJobStateService({
    client: redis,
    instanceId: 'instance-b',
    onCommand: async (name, payload) => {
      commands.push({ name, payload });
      if (name === 'echo') return { value: payload.value };
      const error = new Error('跨实例命令失败');
      error.code = 'TEST_COMMAND_FAILED';
      error.statusCode = 409;
      throw error;
    },
  });
  let pending = null;
  let failed = null;
  try {
    pending = serviceA.command('instance-b', 'echo', { value: 42 });
    pending.catch(() => {});
    await waitFor(() => commandEntries().length === 1, 'command was not published to the command stream');
    assert.strictEqual(redis.events.length, 0, 'commands must not use the high-frequency job event stream');
    const commandEntry = commandEntries()[0];
    assert.strictEqual(commandEntry.payload.type, 'runner_command');

    await serviceA.handleStreamMessage(commandEntry.payload, {
      stream: DEFAULT_COMMAND_STREAM_KEY,
      id: commandEntry.id,
    });
    assert.strictEqual(commandEntries().length, 1, 'non-target instances must not acknowledge commands');

    await serviceB.handleStreamMessage(commandEntry.payload, {
      stream: DEFAULT_COMMAND_STREAM_KEY,
      id: commandEntry.id,
    });
    assert.strictEqual(commandEntries().length, 1, 'the target must replace its command with a result');
    const resultEntry = commandEntries()[0];
    assert.strictEqual(resultEntry.payload.type, 'runner_command_result');

    await serviceB.handleStreamMessage(resultEntry.payload, {
      stream: DEFAULT_COMMAND_STREAM_KEY,
      id: resultEntry.id,
    });
    assert.strictEqual(commandEntries().length, 1, 'non-target instances must not acknowledge results');
    await serviceA.handleStreamMessage(resultEntry.payload, {
      stream: DEFAULT_COMMAND_STREAM_KEY,
      id: resultEntry.id,
    });
    assert.deepStrictEqual(await pending, { value: 42 });
    assert.deepStrictEqual(commands, [{ name: 'echo', payload: { value: 42 } }]);
    assert.strictEqual(commandEntries().length, 0, 'processed command results must be acknowledged');

    failed = serviceA.command('instance-b', 'fail', {});
    const failedExpectation = assert.rejects(
      failed,
      error => error.code === 'TEST_COMMAND_FAILED' && error.statusCode === 409,
    );
    failed.catch(() => {});
    await waitFor(() => commandEntries().length === 1, 'failed command was not published');
    const failedCommand = commandEntries()[0];
    await serviceB.handleStreamMessage(failedCommand.payload, {
      stream: DEFAULT_COMMAND_STREAM_KEY,
      id: failedCommand.id,
    });
    const failedResult = commandEntries()[0];
    await serviceA.handleStreamMessage(failedResult.payload, {
      stream: DEFAULT_COMMAND_STREAM_KEY,
      id: failedResult.id,
    });
    await failedExpectation;
    assert.strictEqual(commandEntries().length, 0);
    assert.ok(redis.xdelCalls.every(call => call.stream === DEFAULT_COMMAND_STREAM_KEY));
  } finally {
    pending?.catch(() => {});
    failed?.catch(() => {});
    await serviceA.stop();
    await serviceB.stop();
  }
}

async function testRedisJobStateReadLoopConsumesDedicatedCommandStream() {
  const redis = makeRedisJobStateFake();
  const commands = [];
  const serviceA = createRedisJobStateService({
    client: redis,
    reader: redis,
    instanceId: 'instance-a',
  });
  const serviceB = createRedisJobStateService({
    client: redis,
    reader: redis,
    instanceId: 'instance-b',
    onCommand: async (name, payload) => {
      commands.push({ name, payload });
      return { value: payload.value };
    },
  });
  let pending = null;
  serviceA.start();
  serviceB.start();
  try {
    await waitFor(
      () => redis.xrevrangeCalls.length >= 4 && redis.xreadCalls.length >= 2,
      'readers did not initialize both streams',
    );
    pending = serviceA.command('instance-b', 'echo', { value: 7 });
    pending.catch(() => {});
    assert.deepStrictEqual(
      await withTimeout(pending, 1500, 'cross-instance command timed out'),
      { value: 7 },
    );
    assert.deepStrictEqual(commands, [{ name: 'echo', payload: { value: 7 } }]);
    await waitFor(
      () => (redis.streams.get(DEFAULT_COMMAND_STREAM_KEY)?.length || 0) === 0,
      'processed command stream entries were not acknowledged',
    );
    assert.strictEqual(redis.events.length, 0, 'command routing must not write to the job event stream');
    assert.ok(redis.xdelCalls.length >= 2, 'both command and result entries must be acknowledged');
    assert.ok(redis.xdelCalls.every(call => call.stream === DEFAULT_COMMAND_STREAM_KEY));
  } finally {
    pending?.catch(() => {});
    await Promise.all([serviceA.stop(), serviceB.stop()]);
  }
}

function slowJobWriter() {
  const redis = makeRedisJobStateFake();
  const timers = new Set();
  let now = 0;
  const service = createRedisJobStateService({
    client: redis, instanceId: 'origin', publishDelayMs: 40, leaseHeartbeatMs: 500,
    now: () => now,
    setTimeoutImpl(callback, delay) {
      const timer = { callback, due: now + delay };
      timers.add(timer);
      return timer;
    },
    clearTimeoutImpl(timer) { timers.delete(timer); },
  });
  async function advance(ms) {
    now += ms;
    for (const timer of [...timers]) {
      if (timer.due <= now && timers.delete(timer)) timer.callback();
    }
    await new Promise(resolve => setImmediate(resolve));
  }
  const job = sampleJob(Buffer.alloc(32, 5).toString('base64url'), { kind: 'agent', id: 'agentjob-stalled' });
  const writes = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const evaluate = redis.eval.bind(redis);
  redis.eval = async (script, count, ...args) => {
    if (script.includes('JOB_SAVE_') && args[1] === service.keyFor(job.kind, job.id)) {
      writes.push(JSON.parse(args[4]));
      if (writes.length === 1) await gate;
    }
    return evaluate(script, count, ...args);
  };
  return { job, redis, service, writes, timers, advance, release };
}

async function testSlowRedisCoalescesProgressWithoutBlockingAnotherJob() {
  const { job, redis, service, writes, advance, release } = slowJobWriter();
  const remote = createRedisJobStateService({ client: redis, instanceId: 'remote' });
  try {
    for (let i = 1; i <= 75; i++) {
      job.updatedAt += 60;
      job.data.choices[0].message.content += 'x'.repeat(320);
      assert.strictEqual(service.schedule(job), true);
      await advance(60);
    }
    assert.strictEqual(writes.length, 1, 'slow Redis must not accumulate one full snapshot per update');
    const other = sampleJob(jobOwnerScopeFromJob(job), { kind: 'agent', id: 'agentjob-next' });
    assert.strictEqual(await service.saveNow(other), true, 'a different job must be able to claim its lease');
    job.resourceRequest = { id: 'read-last', resourceIds: ['img_last'], createdAt: 10 };
    service.schedule(job);
    release();
    await advance(40);
    assert.strictEqual(writes.length, 2, 'only the latest pending state should follow the in-flight write');
    const recovered = await remote.load('agent', job.id);
    assert.strictEqual(recovered.updatedAt, job.updatedAt);
    assert.deepStrictEqual(recovered.data, job.data);
    assert.deepStrictEqual(recovered.resourceRequest, job.resourceRequest);
    assert.strictEqual(jobOwnerScopeFromJob(recovered), jobOwnerScopeFromJob(job));
    assert.strictEqual(redis.events.filter(event => event.jobId === job.id).length, 2);
  } finally {
    release();
    await service.stop();
    await remote.stop();
  }
}

async function testTerminalUpdatePreemptsPendingProgressAndWaitsForTheActiveWrite() {
  for (const status of ['done', 'error']) {
    const { job, redis, service, writes, advance, release, timers } = slowJobWriter();
    try {
      service.schedule(job);
      await advance(40);
      job.data.choices[0].message.content += 'B';
      service.schedule(job);
      job.status = status;
      job.error = status === 'error' ? '已停止' : '';
      job.data.choices[0].message.content += 'C';
      service.schedule(job);
      await advance(0);
      assert.strictEqual(writes.length, 1);
      release();
      await advance(0);
      assert.deepStrictEqual(writes.map(write => write.status), ['running', status]);
      const saved = await service.load(job.kind, job.id);
      assert.strictEqual(saved.data.choices[0].message.content, 'ABC');
      assert.strictEqual(saved.error, job.error);
      assert.strictEqual(redis.events.at(-1).status, status);
      assert.ok(!redis.strings.has(service.leaseKeyFor(job.kind, job.id)));
      assert.strictEqual(timers.size, 0, 'terminal jobs must not rearm a heartbeat');
    } finally {
      release();
      await service.stop();
    }
  }
}

async function testRedisRemovalDiscardsPendingUpdatesAndCannotResurrectAnActiveWrite() {
  const { job, redis, service, writes, advance, release, timers } = slowJobWriter();
  try {
    service.schedule(job);
    await advance(40);
    service.schedule(job);
    const removal = service.remove(job.kind, job.id);
    release();
    assert.strictEqual(await removal, true);
    await advance(1000);
    assert.strictEqual(writes.length, 1);
    assert.strictEqual(await service.load(job.kind, job.id), null);
    assert.strictEqual(redis.events.at(-1).deleted, true);
    assert.strictEqual(timers.size, 0);
  } finally {
    release();
    await service.stop();
  }
}

async function testRedisFlushAndHeartbeatCannotOverwriteTheLatestScheduledSnapshot() {
  const { job, redis, service, writes, advance, release } = slowJobWriter();
  try {
    release();
    assert.strictEqual(await service.saveNow(job), true);
    const newer = sampleJob(jobOwnerScopeFromJob(job), { id: job.id, kind: job.kind, updatedAt: 3000 });
    newer.data.choices[0].message.content = 'newest';
    service.schedule(newer);
    await advance(20);
    service.schedule(newer);
    await advance(20);
    assert.strictEqual(writes.length, 2, 'new deltas must not keep postponing the first snapshot indefinitely');
    await advance(500);
    assert.strictEqual(writes.length, 3);
    assert.strictEqual(redis.events.length, 2, 'heartbeats do not publish extra user updates');
    assert.deepStrictEqual((await service.load(job.kind, job.id)).data, newer.data);

    service.schedule(newer);
    const latest = sampleJob(jobOwnerScopeFromJob(job), { id: job.id, kind: job.kind, updatedAt: 4000 });
    assert.strictEqual(await service.saveNow(latest, { publish: false }), true);
    assert.strictEqual(redis.events.length, 3, 'a silent flush must not suppress an already scheduled notification');
    assert.strictEqual(redis.events.at(-1).updatedAt, latest.updatedAt);
  } finally {
    await service.stop();
  }
}

async function testRedisFlushWaitsForItsOwnCommitAndRejectsForeignProgress() {
  const { job, service, writes, advance, release } = slowJobWriter();
  try {
    const first = service.saveNow(job);
    await advance(0);
    job.updatedAt++;
    service.schedule(job);
    let settled = false;
    const flush = service.saveNow(job).then(result => { settled = true; return result; });
    const foreign = sampleJob(Buffer.alloc(32, 6).toString('base64url'), { kind: job.kind, id: job.id });
    assert.strictEqual(service.schedule(foreign), false);
    await advance(0);
    assert.strictEqual(settled, false);
    assert.strictEqual(writes.length, 1);
    release();
    assert.strictEqual(await first, true);
    assert.strictEqual(await flush, true);
    assert.deepStrictEqual(writes.map(write => write.updatedAt), [2000, 2001]);
  } finally {
    release();
    await service.stop();
  }
}

async function testRedisStopCancelsQueuedFlushWithoutRestartingTheWriter() {
  const { job, service, writes, advance, release, timers } = slowJobWriter();
  try {
    const first = service.saveNow(job);
    await advance(0);
    const queued = service.saveNow(job);
    await service.stop();
    assert.strictEqual(await queued, false);
    assert.strictEqual(service.schedule(job), false);
    release();
    await first;
    await advance(1000);
    assert.strictEqual(writes.length, 1);
    assert.strictEqual(timers.size, 0);
  } finally {
    release();
    await service.stop();
  }
}

module.exports = [
  testRedisFlushAndHeartbeatCannotOverwriteTheLatestScheduledSnapshot,
  testRedisFlushWaitsForItsOwnCommitAndRejectsForeignProgress,
  testRedisStopCancelsQueuedFlushWithoutRestartingTheWriter,
  testSlowRedisCoalescesProgressWithoutBlockingAnotherJob,
  testTerminalUpdatePreemptsPendingProgressAndWaitsForTheActiveWrite,
  testRedisRemovalDiscardsPendingUpdatesAndCannotResurrectAnActiveWrite,
  testRedisJobStatePersistsOnlySharedPublicSnapshot,
  testRedisAgentClaimSurvivesNotificationFailureAfterLeaseCommit,
  testRedisJobStateLoadHydratesStableOwnedObject,
  testExpiredRunningLeaseBecomesTerminalInterruption,
  testRedisJobStreamDispatchIgnoresOriginAndUpdatesRemoteInstance,
  testRedisJobStreamSkipsSnapshotLoadWithoutLocalSubscriber,
  testSnapshotKeepsNullableMetricsNull,
  testRemoteSnapshotCacheIsBounded,
  testRedisJobRemoveDeletesSnapshotAndPublishesDeletion,
  testRedisJobStateRejectsStaleRunnerAfterLeaseTakeover,
  testRedisJobStateDoesNotReacquireOwnedSnapshotAfterLeaseExpiry,
  testRedisJobStateAllowsOwnerToFinalizeIdempotently,
  testRedisJobStatePersistsAgentResourceRequestMetadata,
  testRedisJobStateRoutesRunnerCommandsAcrossInstances,
  testRedisJobStateReadLoopConsumesDedicatedCommandStream,
];
