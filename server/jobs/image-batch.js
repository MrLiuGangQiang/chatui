'use strict';

const { sendJson } = require('../http/response');
const {
  makeJobId,
  getJobIdFromUrl,
  extractProxyRequest,
  respondJobError,
} = require('./common');
const { imageLimiter: defaultImageLimiter, withImageLimiter } = require('../concurrency');
const {
  executionConsumedError,
  executionIdempotencyConflictError,
  deriveIdempotencyKey,
  contentFingerprint,
  executionIdempotencyScope,
} = require('../validators/idempotency.validator');
const { assertProviderCapability } = require('../validators/provider-capability.validator');
const {
  assertJobOwnedBy,
  assertRequestPrincipal,
  bindJobOwner,
  findOwnedJob,
  jobOwnedBy,
  jobOwnerScope,
} = require('../security/job-ownership');
const {
  JOB_NOT_FOUND_MESSAGE,
  JOB_RESPONSE_HEADERS,
  JOB_SSE_HEADERS,
} = require('./http-contract');
const {
  createImageJobFromRequestBody,
  prepareImageJobRequest,
  runImageJob,
} = require('./image');
const executionProtocolValidator = require('../validators/dispatch-contract.validator');
const imageBatchExecution = require('../../shared/image-batch-execution');
const {
  failJobIfRunning,
  jobCancellationSignal,
  releaseJobIdempotency,
  requestJobCancellation,
} = require('./cancellation');

function makeBatchJobId(value = '') {
  const supplied = String(value || '').trim();
  if (/^imgbatch-[a-z0-9-]{8,80}$/i.test(supplied)) return supplied;
  return `imgbatch-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function batchContractConflictError() {
  const error = new Error('已有批量任务绑定到不同的执行合同');
  error.code = 'IMAGE_BATCH_CONTRACT_MISMATCH';
  error.statusCode = 409;
  return error;
}

function childOwnershipConflictError() {
  const error = new Error('子任务标识已被其他批量任务占用');
  error.code = 'IMAGE_BATCH_CHILD_CONFLICT';
  error.statusCode = 409;
  return error;
}

function publicImageBatchJob(job = {}) {
  return {
    id: job.id,
    status: job.status,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    data: {
      tasks: Array.isArray(job.tasks)
        ? job.tasks.map(task => ({
            id: task.id,
            status: task.status,
            data: task.data || null,
            error: task.error ? { message: task.error } : null,
          }))
        : [],
    },
    error: job.error ? { message: job.error } : null,
    metrics: null,
  };
}

function createImageBatchJobHandlers({
  imageJobs,
  imageBatchJobs,
  jobSubscribers,
  upstreamTimeoutMs,
  requestTrace,
  errorLog,
  idempotencyTable = null,
  providerCapabilities = null,
  imageCapability = null,
  notifyJob = () => {},
  syncJob = null,
  loadJob = null,
  removeJob = null,
  imageLimiter = defaultImageLimiter,
  upstreamLimiter,
  runImageJobImpl = runImageJob,
}) {
  function parentTerminal(parent) {
    const tasks = Array.isArray(parent.tasks) ? parent.tasks : [];
    if (!tasks.length || !tasks.every(task => task.status === 'done' || task.status === 'error')) return;
    const failed = tasks.filter(task => task.status === 'error');
    if (failed.length) {
      parent.status = 'error';
      const firstError = failed.find(task => task.error)?.error;
      parent.error = failed.length === tasks.length
        ? '多图任务全部失败'
        : `多图任务完成，但 ${failed.length}/${tasks.length} 个子任务失败`;
      if (firstError) parent.error += `：${firstError}`;
      releaseBatchIdempotency(parent);
    } else {
      parent.status = 'done';
      parent.error = '';
    }
  }

  function releaseBatchIdempotency(parent) {
    if (!parent) return;
    Promise.resolve(releaseJobIdempotency(parent, idempotencyTable)).catch(() => {});
  }

  function notifyImageBatchJob(parent, options = {}) {
    if (options?.remote !== true && typeof syncJob === 'function') {
      try { syncJob(parent); } catch {}
    }
    const subscribers = jobSubscribers.get(parent.id);
    if (!subscribers) return;
    const data = `event: update\ndata: ${JSON.stringify(publicImageBatchJob(parent))}\n\n`;
    const terminal = parent.status === 'done' || parent.status === 'error';
    for (const subscriber of [...subscribers]) {
      if (subscriber?.job?.id !== parent.id) continue;
      subscriber.job = parent;
      const res = subscriber.res;
      if (!res || !jobOwnedBy(parent, subscriber.principal)) {
        subscribers.delete(subscriber);
        try { res?.end(); } catch {}
        continue;
      }
      try {
        res.write(data);
        res.flushHeaders?.();
      } catch {
        subscribers.delete(subscriber);
        try { res.end(); } catch {}
        continue;
      }
      if (terminal) {
        subscribers.delete(subscriber);
        try { res.end(); } catch {}
      }
    }
    if (!subscribers.size) jobSubscribers.delete(parent.id);
  }

  function expireImageBatchJob(parent) {
    if (!parent || parent.status === 'done' || parent.status === 'error') return;
    requestJobCancellation(parent, { message: '任务运行超时，已自动清理', reason: 'timeout', code: 'JOB_TIMEOUT' });
    for (const task of parent.tasks || []) {
      if (task.status === 'running') {
        task.status = 'error';
        task.error = '任务运行超时，已自动清理';
      }
    }
    for (const childId of parent.childIds || []) {
      const child = imageJobs.get(childId);
      if (!child || child.status !== 'running') continue;
      requestJobCancellation(child, { message: '任务运行超时，已自动清理', reason: 'timeout', code: 'JOB_TIMEOUT' });
      child.status = 'error';
      child.error = '任务运行超时，已自动清理';
      child.updatedAt = Date.now();
      notifyJob(child);
    }
    parent.status = 'error';
    parent.error = '任务运行超时，已自动清理';
    releaseBatchIdempotency(parent);
    parent.updatedAt = Date.now();
    notifyImageBatchJob(parent);
  }

  function updateParentFromChild(parent, child) {
    if (!parent || parent.status === 'done' || parent.status === 'error') return;
    const task = (parent.tasks || []).find(item => item.id === child.id);
    if (task) {
      task.status = child.status;
      task.data = child.data || null;
      task.error = child.error ? String(child.error) : null;
    }
    parent.updatedAt = Date.now();
    parentTerminal(parent);
    notifyImageBatchJob(parent);
  }

  async function subscribeImageBatchJob(req, res) {
    const id = getJobIdFromUrl(req);
    let parent = findOwnedJob(imageBatchJobs, id, req.authPrincipal);
    if (!parent && typeof loadJob === 'function') {
      const loaded = await loadJob('image_batch', id);
      parent = jobOwnedBy(loaded, req.authPrincipal) ? loaded : null;
    }
    if (!parent) {
      res.writeHead(200, JOB_SSE_HEADERS);
      res.write(`event: update\ndata: ${JSON.stringify({ status: 'error', error: { message: JOB_NOT_FOUND_MESSAGE } })}\n\n`);
      res.end();
      return;
    }
    res.writeHead(200, JOB_SSE_HEADERS);
    res.write(`event: update\ndata: ${JSON.stringify(publicImageBatchJob(parent))}\n\n`);
    res.flushHeaders?.();
    if (parent.status === 'done' || parent.status === 'error') return res.end();
    if (!jobSubscribers.has(parent.id)) jobSubscribers.set(parent.id, new Set());
    const subscriber = { res, principal: req.authPrincipal, job: parent };
    jobSubscribers.get(parent.id).add(subscriber);
    req.on('close', () => {
      const set = jobSubscribers.get(parent.id);
      if (!set) return;
      set.delete(subscriber);
      if (!set.size) jobSubscribers.delete(parent.id);
    });
  }

  function abortImageBatchJob(store, id, principal) {
    const parent = findOwnedJob(store, id, principal);
    if (!parent) return null;
    if (parent.status === 'done' || parent.status === 'error') return parent;
    requestJobCancellation(parent, { message: '任务已停止', reason: 'user_stop', code: 'JOB_STOPPED' });
    parent.status = 'error';
    parent.error = '任务已停止';
    parent.updatedAt = Date.now();
    for (const task of parent.tasks || []) {
      if (task.status === 'running') {
        task.status = 'error';
        task.error = '任务已停止';
      }
    }
    for (const childId of parent.childIds || []) {
      const child = imageJobs.get(childId);
      if (!child || child.status !== 'running') continue;
      requestJobCancellation(child, { message: '任务已停止', reason: 'user_stop', code: 'JOB_STOPPED' });
      child.status = 'error';
      child.error = '任务已停止';
      child.updatedAt = Date.now();
      notifyJob(child);
    }
    notifyImageBatchJob(parent);
    releaseBatchIdempotency(parent);
    return parent;
  }

  function disposeImageBatchJob(store, id, principal) {
    const parent = findOwnedJob(store, id, principal);
    if (!parent) return null;
    if (parent.status !== 'done' && parent.status !== 'error') {
      abortImageBatchJob(store, id, principal);
    } else {
      const subscribers = jobSubscribers.get(id);
      if (subscribers) {
        for (const subscriber of [...subscribers]) {
          if (subscriber?.job !== parent) continue;
          subscribers.delete(subscriber);
          try { subscriber.res?.end(); } catch {}
        }
        if (!subscribers.size) jobSubscribers.delete(id);
      }
    }
    for (const childId of parent.childIds || []) {
      imageJobs.delete(childId);
      if (typeof removeJob === 'function') {
        try { Promise.resolve(removeJob('image', childId)).catch(() => {}); } catch {}
      }
    }
    store.delete(id);
    if (typeof removeJob === 'function') {
      try { Promise.resolve(removeJob('image_batch', id)).catch(() => {}); } catch {}
    }
    return parent;
  }

  function validateChildTask(task, principal, batchId) {
    const prepared = prepareImageJobRequest(task);
    const validation = executionProtocolValidator.validateManagedImageRequest(task, {
      payload: prepared.payload,
      mode: prepared.mode,
      files: prepared.files,
      masks: prepared.masks,
    });
    if (providerCapabilities && validation.dispatchContract) {
      assertProviderCapability({
        operation: validation.dispatchContract.operation || '',
        bindings: Array.isArray(validation.dispatchContract.bindings)
          ? validation.dispatchContract.bindings
          : [],
        argumentsValue: validation.dispatchContract.arguments || {},
        provider: providerCapabilities,
      });
    }
    const childJobId = makeJobId(task.jobId);
    const existingChild = imageJobs.get(childJobId);
    if (existingChild) {
      assertJobOwnedBy(existingChild, principal);
      throw childOwnershipConflictError();
    }
    return { prepared, validation, childJobId };
  }

  async function startImageBatchJob(req, res) {
    const extracted = await extractProxyRequest(req, res);
    if (!extracted) return;
    const { body, baseUrl, apiKey, extraHeaders } = extracted;
    let claimedIdempotency = null;
    let claimCommitted = false;
    try {
      const contract = {
        schema_version: body.schema_version,
        batchId: body.batchId,
        submissionId: body.submissionId || '',
        tasks: Array.isArray(body.tasks) ? body.tasks : [],
      };
      imageBatchExecution.assertImageBatchExecution(contract);
      const principal = assertRequestPrincipal(req);
      const batchId = makeBatchJobId(contract.batchId);
      const existing = imageBatchJobs.get(batchId);
      if (existing) {
        assertJobOwnedBy(existing, principal);
        const plan = imageBatchExecution.imageBatchIdempotencyPlan(contract);
        if (existing.contentFingerprint !== contentFingerprint(plan)) {
          throw batchContractConflictError();
        }
        return sendJson(res, 200, publicImageBatchJob(existing), JOB_RESPONSE_HEADERS);
      }

      const preparedTasks = contract.tasks.map(task => validateChildTask(task, principal, batchId));
      const plan = imageBatchExecution.imageBatchIdempotencyPlan(contract);
      const fingerprint = contentFingerprint(plan);
      const idempotencyScope = executionIdempotencyScope(jobOwnerScope(principal), contract.submissionId, batchId);
      if (idempotencyTable) {
        const idempotencyKey = deriveIdempotencyKey(plan);
        const idempotency = await idempotencyTable.claim({
          key: idempotencyKey,
          fingerprint,
          scope: idempotencyScope,
          result: batchId,
        });
        if (idempotency.status === 'conflict') throw executionIdempotencyConflictError(idempotency.result);
        if (idempotency.status === 'consumed' || idempotency.status === 'pending') throw executionConsumedError(idempotency.result);
        claimedIdempotency = { key: idempotencyKey, fingerprint, scope: idempotencyScope };
      }

      const parent = {
        id: batchId,
        kind: 'image_batch',
        status: 'running',
        submissionId: contract.submissionId,
        contentFingerprint: fingerprint,
        tasks: [],
        childIds: [],
        error: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        parentTraceId: req._traceId || '',
        rootTraceId: req._rootTraceId || '',
        idempotencyKey: deriveIdempotencyKey(plan),
        idempotencyFingerprint: fingerprint,
        idempotencyScope,
      };
      parent.onExpire = () => expireImageBatchJob(parent);

      const children = preparedTasks.map(item => {
        const child = createImageJobFromRequestBody(item.childJobId, {
          requestPurpose: item.validation.requestPurpose,
          dispatchContract: item.validation.dispatchContract,
          bindingEvidence: item.validation.bindingEvidence,
          mode: item.prepared.mode,
          payload: item.prepared.payload,
          files: item.prepared.files,
          masks: item.prepared.masks,
          submissionId: contract.submissionId,
        }, { baseUrl, apiKey, extraHeaders, prepared: item.prepared });
        child.parentBatchId = batchId;
        child.parentTraceId = req._traceId || '';
        child.rootTraceId = req._rootTraceId || '';
        return child;
      });
      parent.tasks = children.map(child => ({
        id: child.id,
        status: child.status,
        data: null,
        error: null,
      }));
      parent.childIds = children.map(child => child.id);

      bindJobOwner(parent, principal);
      imageBatchJobs.set(parent.id, parent);
      children.forEach(child => {
        bindJobOwner(child, principal);
        imageJobs.set(child.id, child);
      });
      if (typeof syncJob === 'function') {
        await syncJob(parent, { flush: true });
        await Promise.all(children.map(child => syncJob(child, { flush: true })));
      }
      if (idempotencyTable) {
        await idempotencyTable.consume({ key: deriveIdempotencyKey(plan), fingerprint, scope: idempotencyScope, result: parent.id });
        claimCommitted = true;
      }

      for (const child of children) {
        let childReported = false;
        const childNotify = job => {
          childReported = true;
          updateParentFromChild(parent, job);
          notifyJob(job);
        };
        withImageLimiter(() => runImageJobImpl(child, {
          notifyJob: childNotify,
          upstreamTimeoutMs,
          requestTrace,
          errorLog,
          imageCapability,
        }), {
          signal: jobCancellationSignal(child),
          imageLimiter,
          upstreamLimiter,
        }).catch(error => {
          if (failJobIfRunning(child, error)) childNotify(child);
        }).finally(() => {
          if (!childReported && child.status === 'error') childNotify(child);
          if (parent.status === 'error') releaseBatchIdempotency(parent);
        });
      }

      sendJson(res, 202, publicImageBatchJob(parent), JOB_RESPONSE_HEADERS);
    } catch (error) {
      if (claimedIdempotency && !claimCommitted) {
        await releaseJobIdempotency({
          id: batchId,
          idempotencyKey: claimedIdempotency.key,
          idempotencyFingerprint: claimedIdempotency.fingerprint,
          idempotencyScope: claimedIdempotency.scope,
        }, idempotencyTable).catch(() => {});
      }
      respondJobError(res, error);
    }
  }

  async function getImageBatchJob(req, res) {
    const id = getJobIdFromUrl(req);
    let parent = findOwnedJob(imageBatchJobs, id, req.authPrincipal);
    if (!parent && typeof loadJob === 'function') {
      const loaded = await loadJob('image_batch', id);
      parent = jobOwnedBy(loaded, req.authPrincipal) ? loaded : null;
    }
    if (!parent) {
      return sendJson(res, 404, { error: { message: JOB_NOT_FOUND_MESSAGE } }, JOB_RESPONSE_HEADERS);
    }
    sendJson(res, 200, publicImageBatchJob(parent), JOB_RESPONSE_HEADERS);
  }

  return {
    startImageBatchJob,
    getImageBatchJob,
    subscribeImageBatchJob,
    abortImageBatchJob,
    disposeImageBatchJob,
    publicImageBatchJob,
    makeBatchJobId,
    notifyImageBatchJob,
  };
}

module.exports = { createImageBatchJobHandlers, publicImageBatchJob, makeBatchJobId };
