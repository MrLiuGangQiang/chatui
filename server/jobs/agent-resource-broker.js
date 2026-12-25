'use strict';

const contract = require('../../shared/agent-contract');
const {
  MAX_TEXT_FILE_CHARS,
  prepareAgentResourceForModel,
} = require('../services/agent/document-text.service');

const DEFAULT_RESOURCE_DELIVERY_TIMEOUT_MS = Math.max(
  1000,
  Number(process.env.AGENT_RESOURCE_DELIVERY_TIMEOUT_MS) || 60000,
);
const MAX_DELIVERY_ITEMS = 32;
const brokers = new WeakMap();

function brokerError(message, code, statusCode = 400, options = {}) {
  const error = new Error(String(message || '附件内容读取失败'));
  error.code = String(code || 'AGENT_RESOURCE_DELIVERY_FAILED');
  error.statusCode = Number(statusCode) || 400;
  if (options.fatal === true) error.fatal = true;
  if (options.fatal === false) error.fatal = false;
  if (options.toolMessage) error.toolMessage = String(options.toolMessage);
  if (options.toolTraceSummary) error.toolTraceSummary = String(options.toolTraceSummary);
  return error;
}

function abortReason(signal = null) {
  if (signal?.reason instanceof Error) return signal.reason;
  return brokerError('任务已停止', 'AGENT_CANCELLED', 499, { fatal: true });
}

function timeoutError() {
  return brokerError('读取附件超时，请稍后重试或重新上传附件。', 'AGENT_RESOURCE_TIMEOUT', 504, {
    fatal: false,
    toolMessage: '读取附件超时，请告知用户检查本地附件后重试或重新上传。',
    toolTraceSummary: '附件读取超时',
  });
}

function normalizeResourceRequest(value) {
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
  const createdAt = Number(value.createdAt);
  return {
    id,
    resourceIds,
    ...(Number.isFinite(createdAt) && createdAt > 0 ? { createdAt } : {}),
  };
}

function publicAgentResourceRequest(job = {}) {
  return normalizeResourceRequest(job?.resourceRequest);
}

function uniqueResourceIds(value) {
  const result = [];
  for (const rawId of Array.isArray(value) ? value : []) {
    const id = String(rawId || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id) || result.includes(id)) continue;
    result.push(id);
  }
  return result;
}

function replaceResourceInPlace(target, next) {
  if (!target || !next || typeof target !== 'object') return;
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, next);
}

function makeRequestId(now) {
  return `resource-req-${Number(now()).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function validateDeliveryContent(resource, delivery) {
  if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery)) {
    throw brokerError('附件内容格式无效。', 'AGENT_RESOURCE_DELIVERY_INVALID', 400);
  }
  const allowed = new Set(['id', 'resourceId', 'error', 'data', 'dataUrl', 'fileData', 'text', 'mime', 'width', 'height']);
  const unknown = Object.keys(delivery).filter(key => !allowed.has(key));
  if (unknown.length) {
    throw brokerError(`附件回传包含不支持的字段：${unknown.join('、')}`, 'AGENT_RESOURCE_DELIVERY_INVALID', 400);
  }
  const base = { ...resource };
  delete base.deferred;
  for (const key of ['data', 'dataUrl', 'fileData', 'text', 'mime', 'width', 'height']) {
    if (Object.prototype.hasOwnProperty.call(delivery, key)) base[key] = delivery[key];
  }
  const normalized = contract.normalizeResource(base);
  if (!normalized || normalized.deferred === true) {
    throw brokerError('附件内容与资源元数据不匹配。', 'AGENT_RESOURCE_DELIVERY_INVALID', 400);
  }
  if (normalized.type !== resource.type || normalized.source !== resource.source) {
    throw brokerError('附件内容不能修改资源类型或来源。', 'AGENT_RESOURCE_DELIVERY_INVALID', 400);
  }
  if (resource.type === 'image') {
    if (!normalized.data) {
      throw brokerError('图片资源必须回传原始图片数据。', 'AGENT_RESOURCE_DELIVERY_INVALID', 400);
    }
    if (/^data:/i.test(normalized.data)) {
      const comma = normalized.data.indexOf(',');
      const header = comma > 0 ? normalized.data.slice(5, comma).split(';')[0].trim().toLowerCase() : '';
      if (!header || header !== normalized.mime) {
        throw brokerError('图片数据类型与 MIME 不一致。', 'AGENT_RESOURCE_DELIVERY_INVALID', 400);
      }
    }
  }
  return normalized;
}

async function prepareDeliveredResource(resource, delivery) {
  let prepared = validateDeliveryContent(resource, delivery);
  if (prepared.type === 'file' && prepared.data) {
    prepared = await prepareAgentResourceForModel(prepared);
  }
  if (prepared.type === 'file' && typeof prepared.text === 'string' && prepared.text.length > MAX_TEXT_FILE_CHARS) {
    const totalChars = prepared.text.length;
    prepared = {
      ...prepared,
      text: prepared.text.slice(0, MAX_TEXT_FILE_CHARS),
      textMeta: {
        totalChars,
        keptChars: MAX_TEXT_FILE_CHARS,
        truncated: true,
      },
    };
  }
  return prepared;
}

function createAgentResourceBroker(job, {
  notifyJob = () => {},
  timeoutMs = DEFAULT_RESOURCE_DELIVERY_TIMEOUT_MS,
  now = Date.now,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  const resources = Array.isArray(job?.resources) ? job.resources : [];
  const resourceById = new Map(resources.map(resource => [String(resource?.id || ''), resource]));
  const waiters = new Map();
  const failed = new Map();
  let activeRequest = null;
  let closed = false;
  let acceptChain = Promise.resolve();

  const deliveryTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.max(1, Math.floor(Number(timeoutMs)))
    : DEFAULT_RESOURCE_DELIVERY_TIMEOUT_MS;

  function notify() {
    job.updatedAt = now();
    try { notifyJob(job); } catch {}
  }

  function currentRequest() {
    if (!activeRequest) return null;
    const pendingIds = activeRequest.resourceIds.filter(id => {
      const resource = resourceById.get(id);
      return resource?.deferred === true
        && !failed.has(id)
        && (waiters.get(id)?.size || 0) > 0;
    });
    if (!pendingIds.length) {
      activeRequest = null;
      return null;
    }
    activeRequest.resourceIds = pendingIds;
    return {
      id: activeRequest.id,
      resourceIds: [...pendingIds],
      createdAt: activeRequest.createdAt,
    };
  }

  function syncJobRequest() {
    const next = currentRequest();
    const previous = publicAgentResourceRequest(job);
    const previousKey = previous ? JSON.stringify(previous) : '';
    const nextKey = next ? JSON.stringify(next) : '';
    if (previousKey === nextKey) return false;
    job.resourceRequest = next;
    return true;
  }

  function addWaiter(resourceId, waiter) {
    if (!waiters.has(resourceId)) waiters.set(resourceId, new Set());
    waiters.get(resourceId).add(waiter);
  }

  function removeWaiter(resourceId, waiter) {
    const set = waiters.get(resourceId);
    if (!set) return;
    set.delete(waiter);
    if (!set.size) waiters.delete(resourceId);
  }

  function settleWaiters(resourceId, status) {
    const set = waiters.get(resourceId);
    if (!set) return;
    waiters.delete(resourceId);
    for (const waiter of set) {
      try { waiter.resolve({ resourceId, status }); } catch {}
    }
  }

  function ensureActiveRequest(resourceIds) {
    const pending = resourceIds.filter(id => {
      const resource = resourceById.get(id);
      return resource?.deferred === true
        && !failed.has(id)
        && (waiters.get(id)?.size || 0) > 0;
    });
    if (!pending.length) return false;
    if (!activeRequest) {
      activeRequest = { id: makeRequestId(now), resourceIds: [], createdAt: now() };
    }
    let expanded = false;
    for (const id of pending) {
      if (!activeRequest.resourceIds.includes(id)) {
        activeRequest.resourceIds.push(id);
        expanded = true;
      }
    }
    const changed = syncJobRequest();
    return expanded || changed;
  }

  async function waitForIds(resourceIds, signal, callTimeoutMs) {
    const entries = resourceIds.map(resourceId => {
      const waiter = {};
      waiter.promise = new Promise((resolve, reject) => {
        waiter.resolve = resolve;
        waiter.reject = reject;
      });
      addWaiter(resourceId, waiter);
      return { resourceId, waiter };
    });
    const changed = ensureActiveRequest(resourceIds);
    if (changed) notify();

    let timer = null;
    let onAbort = null;
    const cleanup = () => {
      if (timer !== null) clearTimeoutImpl(timer);
      timer = null;
      if (signal && onAbort) signal.removeEventListener?.('abort', onAbort);
      onAbort = null;
    };
    const wait = Promise.all(entries.map(entry => entry.waiter.promise));
    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (callback, value) => {
          if (settled) return;
          settled = true;
          cleanup();
          callback(value);
        };
        if (signal?.aborted) return finish(reject, abortReason(signal));
        if (signal?.addEventListener) {
          onAbort = () => finish(reject, abortReason(signal));
          signal.addEventListener('abort', onAbort, { once: true });
        }
        const limit = Number(callTimeoutMs);
        const effectiveTimeout = Number.isFinite(limit) && limit > 0 ? limit : deliveryTimeoutMs;
        timer = setTimeoutImpl(() => finish(reject, timeoutError()), effectiveTimeout);
        timer?.unref?.();
        wait.then(value => finish(resolve, value), error => finish(reject, error));
      });
    } catch (error) {
      for (const entry of entries) {
        removeWaiter(entry.resourceId, entry.waiter);
        try { entry.waiter.resolve({ resourceId: entry.resourceId, status: 'cancelled' }); } catch {}
      }
      const requestChanged = syncJobRequest();
      if (requestChanged) notify();
      throw error;
    }
  }

  async function load(resourceIds, { signal = null, timeoutMs: callTimeoutMs } = {}) {
    if (closed) {
      throw brokerError('任务已结束，不能再读取附件。', 'AGENT_RESOURCE_CLOSED', 409, { fatal: true });
    }
    if (signal?.aborted) throw abortReason(signal);
    const requestedIds = uniqueResourceIds(resourceIds);
    if (!requestedIds.length) return { loaded: [], failed: [] };
    const pendingIds = [];
    for (const resourceId of requestedIds) {
      const resource = resourceById.get(resourceId);
      if (!resource || failed.has(resourceId) || resource.deferred !== true) continue;
      pendingIds.push(resourceId);
    }
    if (pendingIds.length) {
      try {
        await waitForIds(pendingIds, signal, callTimeoutMs);
      } catch (error) {
        if (String(error?.code || '') !== 'AGENT_RESOURCE_TIMEOUT' || signal?.aborted) throw error;
      }
    }
    const loaded = [];
    const failedList = [];
    for (const resourceId of requestedIds) {
      const resource = resourceById.get(resourceId);
      if (resource && !failed.has(resourceId) && resource.deferred !== true) {
        loaded.push(resourceId);
        continue;
      }
      const failure = failed.get(resourceId) || {
        code: 'AGENT_RESOURCE_TIMEOUT',
        message: '读取附件超时，请稍后重试。',
      };
      failedList.push({
        id: resourceId,
        ...(resource ? {} : { code: 'AGENT_RESOURCE_NOT_FOUND', message: '附件资源不存在。' }),
        ...(resource ? failure : {}),
      });
    }
    return { loaded, failed: failedList };
  }

  async function acceptInternal(body = {}) {
    if (closed) {
      throw brokerError('任务已结束，附件请求已失效。', 'AGENT_RESOURCE_REQUEST_EXPIRED', 409);
    }
    const requestId = String(body?.requestId || '').trim();
    if (!activeRequest || !requestId || requestId !== activeRequest.id) {
      throw brokerError('附件请求已过期，请等待任务刷新后重试。', 'AGENT_RESOURCE_REQUEST_EXPIRED', 409);
    }
    const deliveries = Array.isArray(body?.resources)
      ? body.resources
      : (body?.resource && typeof body.resource === 'object' ? [body.resource] : []);
    if (!deliveries.length || deliveries.length > MAX_DELIVERY_ITEMS) {
      throw brokerError('附件回传内容为空或过多。', 'AGENT_RESOURCE_DELIVERY_INVALID', 400);
    }

    const planned = [];
    const claimed = new Set();
    for (const delivery of deliveries) {
      const resourceId = String(delivery?.resourceId || delivery?.id || '').trim();
      if (!resourceId || !activeRequest.resourceIds.includes(resourceId)) {
        throw brokerError('回传了未请求的附件资源。', 'AGENT_RESOURCE_NOT_REQUESTED', 409);
      }
      if (claimed.has(resourceId)) continue;
      claimed.add(resourceId);
      const resource = resourceById.get(resourceId);
      if (!resource) {
        throw brokerError('附件资源不存在。', 'AGENT_RESOURCE_NOT_FOUND', 404);
      }
      if (resource.deferred !== true || failed.has(resourceId)) {
        planned.push({ resourceId, resource, unchanged: true });
        continue;
      }
      if (delivery?.error) {
        planned.push({ resourceId, resource, unavailable: true });
        continue;
      }
      const prepared = await prepareDeliveredResource(resource, delivery);
      planned.push({ resourceId, resource, prepared });
    }

    let accepted = 0;
    let changed = false;
    for (const item of planned) {
      accepted += 1;
      if (item.unchanged) continue;
      if (item.unavailable) {
        failed.set(item.resourceId, {
          code: 'AGENT_RESOURCE_UNAVAILABLE',
          message: '浏览器无法读取该附件，可能已被清理或移动。',
        });
        settleWaiters(item.resourceId, 'failed');
        changed = true;
        continue;
      }
      replaceResourceInPlace(item.resource, item.prepared);
      settleWaiters(item.resourceId, 'loaded');
      changed = true;
    }

    const requestChanged = syncJobRequest();
    if (changed || requestChanged) notify();
    return {
      requestId,
      accepted,
      remainingResourceIds: activeRequest ? [...activeRequest.resourceIds] : [],
    };
  }

  function accept(body = {}) {
    const run = acceptChain.then(() => acceptInternal(body));
    acceptChain = run.catch(() => {});
    return run;
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const set of waiters.values()) {
      for (const waiter of set) {
        try { waiter.reject(brokerError('任务已停止', 'AGENT_CANCELLED', 499, { fatal: true })); } catch {}
      }
    }
    waiters.clear();
    activeRequest = null;
    job.resourceRequest = null;
  }

  const broker = Object.freeze({
    load,
    accept,
    close,
    get request() { return publicAgentResourceRequest(job); },
  });
  brokers.set(job, broker);
  return broker;
}

function acceptAgentResourceDelivery(job, body = {}) {
  const broker = brokers.get(job);
  if (!broker) {
    return Promise.reject(brokerError('任务当前未等待附件内容，请求已失效。', 'AGENT_RESOURCE_REQUEST_EXPIRED', 409));
  }
  return broker.accept(body);
}

function releaseAgentResourceBroker(job) {
  const broker = brokers.get(job);
  if (broker) broker.close();
  brokers.delete(job);
}

module.exports = {
  DEFAULT_RESOURCE_DELIVERY_TIMEOUT_MS,
  MAX_DELIVERY_ITEMS,
  publicAgentResourceRequest,
  normalizeResourceRequest,
  createAgentResourceBroker,
  acceptAgentResourceDelivery,
  releaseAgentResourceBroker,
  validateDeliveryContent,
};
