const { sendJson } = require('../http/response');
const { makeJobId, getJobIdFromUrl, publicJob, extractProxyRequest, createUpstreamFetch, readUpstreamText, safeParseJson, respondJobError, normalizeUpstreamErrorMessage } = require('./common');
const { safeLog } = require('../logging/safe-log');
const { imageLimiter: defaultImageLimiter, withImageLimiter } = require('../concurrency');
const executionProtocolValidator = require('../validators/dispatch-contract.validator');
const {
  executionConsumedError,
  executionIdempotencyConflictError,
  executionIdempotencyScope,
  deriveIdempotencyKey,
  contentFingerprint,
} = require('../validators/idempotency.validator');
const { assertProviderCapability } = require('../validators/provider-capability.validator');
const { assertJobOwnedBy, assertRequestPrincipal, bindJobOwner, findOwnedJob, jobOwnedBy, jobOwnerScope } = require('../security/job-ownership');
const { JOB_RESPONSE_HEADERS, sendJobNotFound } = require('./http-contract');
const { IMAGE_EDIT_TRANSPORT } = require('../config');
const {
  failJobIfRunning,
  jobCancellationSignal,
  jobCanRun,
  preserveJobCancellation,
  releaseJobIdempotency,
} = require('./cancellation');

const {
  buildImageEditMultipartBody,
  buildOpenAiImageEditPayload,
  dataFiles,
  imageFileToDataUrl,
  imageFilesOnly,
  ensureImageEditPrompt,
  extractImageEditFiles,
  extractImageEditMasks,
  imageJobTargetPath,
  imageJobTargetUrl,
  isTaggedMaskFile,
  joinUrl,
  stripImageEditFileFields,
  validateImageFilePayloads,
} = require('../services/image-edit-payload.service');

function resolveImageJobMode(body = {}, imageFiles = []) {
  return body.mode === 'edit_image' || imageFiles.length ? 'edit_image' : 'image';
}

function createImageJobValidationError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function validateImageRoleMap(payload = {}, imageFiles = []) {
  const encoded = payload?.image_role_map;
  const taggedFiles = imageFiles.filter(file => String(file?.routeRole || '').trim());
  if (encoded === undefined || encoded === null || encoded === '') {
    if (imageFiles.length > 1 && taggedFiles.length) {
      throw createImageJobValidationError('无法确定多张图片各自的用途，请重新上传后再试');
    }
    return;
  }
  let entries;
  try {
    entries = typeof encoded === 'string' ? JSON.parse(encoded) : encoded;
  } catch {
    throw createImageJobValidationError('参考图片的用途信息无效，请重新上传后再试');
  }
  if (!Array.isArray(entries) || entries.length !== imageFiles.length) {
    throw createImageJobValidationError('参考图片数量与用途说明不一致，请重新上传后再试');
  }
  const allowedRoles = new Set(['target', 'reference', 'style_reference']);
  const resourceKeys = new Set();
  entries.forEach((entry, index) => {
    const file = imageFiles[index] || {};
    const role = String(entry?.role || '').trim();
    const resourceKey = String(entry?.resource_key || '').trim();
    if (!entry || typeof entry !== 'object'
        || Number(entry.position) !== index + 1
        || !allowedRoles.has(role)
        || role !== String(file.routeRole || '')
        || !resourceKey
        || resourceKeys.has(resourceKey)
        || resourceKey !== String(file.routeResourceKey || '')
        || String(entry.id || '') !== String(file.routeId || '')
        || String(entry.reference_id || '') !== String(file.routeReferenceId || '')) {
      throw createImageJobValidationError('图片用途信息不一致，请重新上传图片后再试');
    }
    resourceKeys.add(resourceKey);
  });
}

function normalizeImageEditTransport(value = '') {
  return String(value || '').trim().toLowerCase() === 'responses' ? 'responses' : 'image_api';
}

// Only edit_image has a Responses implementation. Generation keeps the Image
// API path so a transport flag can never silently change generation behavior.
function resolveImageJobTransport(mode = '', requested = '') {
  if (String(mode || '') !== 'edit_image') return 'image_api';
  const explicit = String(requested || '').trim();
  return normalizeImageEditTransport(explicit || IMAGE_EDIT_TRANSPORT);
}

function buildResponsesImageEditRequest(job = {}, payload = {}) {
  const content = [{ type: 'input_text', text: String(payload.prompt || '') }];
  for (const file of imageFilesOnly(job.files || [])) {
    content.push({ type: 'input_image', image_url: imageFileToDataUrl(file) });
  }
  const tool = {
    type: 'image_generation',
    model: String(payload.model || '').trim(),
    action: 'edit',
  };
  const mask = dataFiles(job.masks || [])[0];
  if (mask) tool.input_image_mask = { image_url: imageFileToDataUrl(mask) };
  for (const field of ['size', 'quality', 'background', 'output_format', 'output_compression']) {
    const value = payload[field];
    if (value === undefined || value === null || value === '') continue;
    if (value === 'auto' && field !== 'background') continue;
    if (value === 'auto' && field === 'background') continue;
    tool[field] = value;
  }
  const body = {
    model: String(job.transportModel || payload.transport_model || '').trim() || String(payload.model || '').trim(),
    input: [{ role: 'user', content }],
    tools: [tool],
  };
  if (job.previousResponseId) body.previous_response_id = String(job.previousResponseId);
  return body;
}

// The Responses image tool reports one base64 result per image_generation_call
// output. Normalize it to the Image API shape the client already renders, and
// keep the response id so a later turn can continue the same edit chain.
function normalizeResponsesImageResult(data = {}) {
  const output = Array.isArray(data?.output) ? data.output : [];
  const images = output
    .filter(item => item && item.type === 'image_generation_call' && typeof item.result === 'string' && item.result.trim())
    .map(item => ({ b64_json: item.result }));
  if (!images.length) {
    const error = new Error('\u4e0a\u6e38\u672a\u8fd4\u56de\u56fe\u7247\u7ed3\u679c\uff0c\u8bf7\u91cd\u8bd5');
    error.code = 'IMAGE_RESPONSES_RESULT_MISSING';
    throw error;
  }
  return {
    created: Number(data.created_at) || Math.floor(Date.now() / 1000),
    data: images,
    ...(data.id ? { response_id: String(data.id) } : {}),
  };
}

function embeddedImageUpstreamError(data = {}) {
  const error = data?.error;
  if (typeof error === 'string' && error.trim()) {
    return { message: error.trim(), code: String(data?.code || '').trim() };
  }
  if (error && typeof error === 'object' && !Array.isArray(error)) {
    const message = String(error.message || error.code || '').trim();
    if (message) return { message, code: String(error.code || data?.code || '').trim() };
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const code = String(data.code || '').trim();
    const message = String(data.message || '').trim();
    if (code && message) return { message, code };
  }
  return null;
}

function imagePayloadHasResult(data = {}) {
  const items = Array.isArray(data)
    ? data
    : Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.images)
        ? data.images
        : Array.isArray(data?.output)
          ? data.output
          : null;
  if (!items?.length) return false;
  const nestedString = (value, fields) => {
    if (typeof value === 'string') return value.trim() !== '';
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    return fields.some(field => nestedString(value[field], fields));
  };
  const urlFields = ['url', 'src', 'image_url', 'image', 'href'];
  const base64Fields = ['b64_json', 'image_base64', 'base64', 'data'];
  return items.some(item => {
    if (typeof item === 'string') return item.trim() !== '';
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    return nestedString(item, urlFields) || nestedString(item, base64Fields);
  });
}

// A 2xx response can still be an upstream failure (some gateways wrap errors in
// JSON) or contain no image payload at all. Treat both as terminal job errors so
// the client shows the actionable message instead of "没有返回图片数据".
function normalizeImageApiResult(data = {}) {
  const embedded = embeddedImageUpstreamError(data);
  if (embedded) {
    const error = new Error(embedded.message);
    error.code = embedded.code || 'IMAGE_UPSTREAM_ERROR';
    error.upstreamStatus = 200;
    throw error;
  }
  if (!imagePayloadHasResult(data)) {
    const error = new Error('上游未返回图片结果，请重试');
    error.code = 'IMAGE_RESULT_MISSING';
    error.userMessage = '上游未返回图片结果，请重试';
    throw error;
  }
  return data;
}

function prepareImageJobRequest(body = {}) {
  let payload = body.payload || {};
  const files = extractImageEditFiles(body);
  const imageFiles = files.filter(item => !isTaggedMaskFile(item));
  const masks = extractImageEditMasks(body);
  validateImageRoleMap(payload, imageFiles);
  if (masks.length > 1) {
    throw createImageJobValidationError('编辑图片时只能选择一张蒙版图，请只保留一张蒙版后重新发送');
  }
  validateImageFilePayloads([...imageFiles, ...masks]);
  const mode = resolveImageJobMode(body, imageFiles);
  if (mode === 'edit_image') payload = ensureImageEditPrompt(payload, body);
  if (mode === 'edit_image' && !imageFiles.length) {
    throw createImageJobValidationError('图片编辑任务缺少图片附件');
  }
  if (mode === 'edit_image' && !String(payload.prompt || '').trim()) {
    throw createImageJobValidationError('图片编辑任务缺少修改说明，请输入要如何修改图片');
  }
  return { mode, payload, files: imageFiles, masks };
}

function createImageJobFromRequestBody(jobId, body = {}, { baseUrl, apiKey, extraHeaders, prepared = null } = {}) {
  const { mode, payload, files, masks } = prepared || prepareImageJobRequest(body);
  const transport = resolveImageJobTransport(mode, body.transport || body.payload?.transport);
  return {
    id: jobId,
    kind: 'image',
    status: 'running',
    mode,
    transport,
    transportModel: String(body.transportModel || '').trim(),
    previousResponseId: String(body.previousResponseId || '').trim(),
    requestPurpose: body.requestPurpose || '',
    submissionId: String(body.submissionId || ''),
    dispatchContract: body.dispatchContract || null,
    bindingEvidence: Array.isArray(body.bindingEvidence) ? body.bindingEvidence.map(item => ({ ...item })) : [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    baseUrl: String(baseUrl || '').trim(),
    targetUrl: transport === 'responses'
      ? joinUrl(baseUrl, '/responses')
      : imageJobTargetUrl(baseUrl, mode, payload),
    apiKey,
    extraHeaders,
    payload,
    files,
    masks,
    data: null,
    error: '',
    durationMs: null,
  };
}

function imageUpstreamBaseHeaders(job = {}) {
  return { ...(job.extraHeaders || {}), ...(job.apiKey ? { Authorization: `Bearer ${job.apiKey}` } : {}) };
}

function buildImageUpstreamRequest(job = {}) {
  const headers = imageUpstreamBaseHeaders(job);
  if (job.mode === 'edit_image' && job.transport === 'responses') {
    headers['Content-Type'] = 'application/json';
    const editPayload = stripImageEditFileFields(job.payload);
    const responsesBody = buildResponsesImageEditRequest(job, editPayload);
    safeLog('[image-edit] upstream responses', {
      model: responsesBody.model,
      imageModel: responsesBody.tools?.[0]?.model || '',
      images: job.files?.length || 0,
      masks: job.masks?.length || 0,
    });
    return { headers, body: JSON.stringify(responsesBody) };
  }
  if (job.mode === 'edit_image') {
    const editPayload = stripImageEditFileFields(job.payload);
    const editBody = buildImageEditMultipartBody(editPayload, job.files, { masks: job.masks });
    safeLog('[image-edit] upstream multipart', { model: editPayload.model || '', fields: Object.keys(editPayload).filter(key => String(key || '').toLowerCase() !== 'n'), images: job.files?.length || 0, masks: job.masks?.length || 0 });
    Object.assign(headers, editBody.headers || {});
    return { headers, body: editBody.body };
  }
  headers['Content-Type'] = 'application/json';
  const generationPayload = stripImageEditFileFields(job.payload);
  safeLog('[image-generation] upstream json', { model: generationPayload.model || '', fields: Object.keys(generationPayload) });
  return { headers, body: JSON.stringify(generationPayload || {}) };
}

function createUpstreamHttpError(upstream = {}, data = null, text = '') {
  const message = data?.error?.message || data?.message || data?.raw || text || `上游返回 ${upstream.status}`;
  const err = new Error(message);
  err.upstreamStatus = Number(upstream.status) || 0;
  err.upstreamCode = data?.error?.code || data?.code || '';
  return err;
}

function parseImageUpstreamResponse(upstream = {}, text = '') {
  const data = safeParseJson(text);
  if (!upstream.ok) throw createUpstreamHttpError(upstream, data, text);
  return data;
}

function formatImageJobError(err) {
  return String(err?.userMessage || '').trim() || normalizeUpstreamErrorMessage(err);
}

function markImageJobDone(job = {}, data, now = Date.now()) {
  if (!jobCanRun(job)) return job;
  job.status = 'done';
  job.data = data;
  job.error = '';
  job.durationMs = now - Number(job.serverStartAt || job.createdAt || now);
  return job;
}

function markImageJobFailed(job = {}, err) {
  if (preserveJobCancellation(job)) return job;
  if (job.status !== 'running') return job;
  job.status = 'error';
  job.error = formatImageJobError(err);
  job.errorCode = String(err?.code || '');
  job.errorStatus = Number(err?.upstreamStatus || err?.statusCode) || 0;
  return job;
}

function releaseImageJobPrivateData(job = {}) {
  job.files = [];
  job.masks = [];
  job.payload = null;
  job.apiKey = '';
  job.extraHeaders = {};
  job.baseUrl = '';
  job.targetUrl = '';
}

const IMAGE_FORMAT_OPTIONAL_FIELDS = Object.freeze(['size', 'quality', 'background', 'output_format']);

function imageJobBaseUrl(job = {}) {
  const explicit = String(job.baseUrl || '').trim();
  if (explicit) return explicit;
  return String(job.targetUrl || '').trim()
    .replace(/\/images\/(?:generations|edits)\/?$/i, '')
    .replace(/\/responses\/?$/i, '');
}

function imageJobModel(job = {}) {
  return String(job?.payload?.model || '').trim();
}

function applyImageFormatProfile(job, profile, originalPayload = job.payload || {}) {
  if (!profile) return job;
  const payload = { ...(originalPayload || {}) };
  if (profile.parameterFormat === 'minimal') {
    for (const field of IMAGE_FORMAT_OPTIONAL_FIELDS) delete payload[field];
  }
  const transport = job.mode === 'edit_image' && profile.transport === 'responses'
    ? 'responses'
    : 'image_api';
  job.payload = payload;
  job.transport = transport;
  const baseUrl = imageJobBaseUrl(job);
  if (baseUrl) {
    job.targetUrl = transport === 'responses'
      ? joinUrl(baseUrl, '/responses')
      : imageJobTargetUrl(baseUrl, job.mode, payload);
  }
  return job;
}

function isRetryableImageFormatError(error = null) {
  if (!error || error.name === 'AbortError' || error.cancelled === true) return false;
  const status = Number(error.upstreamStatus || error.statusCode) || 0;
  if (![400, 404, 405, 415, 422].includes(status)) return false;
  if (status === 404 || status === 405 || status === 415 || status === 422) return true;
  const code = String(error.upstreamCode || error.code || '').trim();
  const message = String(error.message || '');
  return /unsupported|unknown|unrecognized|invalid[_ -]?(?:parameter|argument|field|format|value)|not[_ -]?supported|extra[_ -]?(?:field|input)|unexpected/i.test(`${code} ${message}`);
}

function nextImageFormatIndex(profiles = [], currentIndex = 0, error = null) {
  const current = profiles[currentIndex];
  const status = Number(error?.upstreamStatus || error?.statusCode) || 0;
  const endpointUnsupported = status === 404 || status === 405 || status === 415;
  for (let index = currentIndex + 1; index < profiles.length; index += 1) {
    if (endpointUnsupported && profiles[index]?.transport === current?.transport) continue;
    return index;
  }
  return -1;
}

async function resolveImageJobFormat(job, imageCapability) {
  if (!imageCapability || typeof imageCapability.resolve !== 'function') {
    return { key: '', cacheHit: false, profiles: [null] };
  }
  try {
    const resolved = await imageCapability.resolve({
      baseUrl: imageJobBaseUrl(job),
      model: imageJobModel(job),
      mode: job.mode || 'image',
      transport: job.transport || 'image_api',
    });
    if (resolved && Array.isArray(resolved.profiles) && resolved.profiles.length) return resolved;
  } catch {}
  return { key: '', cacheHit: false, profiles: [null] };
}

async function executeImageUpstreamAttempt(job, { upstreamTimeoutMs, requestTrace } = {}) {
  const traceSpan = requestTrace?.begin?.({
    parentTraceId: job.parentTraceId || '',
    rootTraceId: job.rootTraceId || '',
    source: 'image_job',
    jobId: job.id,
    submissionId: job.submissionId || '',
    method: 'POST',
    target: job.targetUrl,
    targetPath: imageJobTargetPath(job.mode, job.payload),
    payload: job.payload,
    headerNames: Object.keys(job.extraHeaders || {}),
    fileCount: job.files?.length || 0,
    maskCount: job.masks?.length || 0,
    secrets: [job.apiKey],
  });
  let cleanup = null;
  let upstreamStatus = 0;
  try {
    const { headers, body } = buildImageUpstreamRequest(job);
    const upstreamRequest = createUpstreamFetch(job.targetUrl, {
      method: 'POST',
      headers,
      body,
      job,
      upstreamTimeoutMs,
      signal: jobCancellationSignal(job),
    });
    cleanup = upstreamRequest.cleanup;
    const upstream = await upstreamRequest.response;
    if (!jobCanRun(job)) return { stopped: true, traceSpan, upstreamStatus };
    upstreamStatus = Number(upstream.status) || 0;
    const text = await readUpstreamText(upstream, upstreamRequest.touch);
    if (!jobCanRun(job)) return { stopped: true, traceSpan, upstreamStatus };
    const data = parseImageUpstreamResponse(upstream, text);
    return {
      data: job.transport === 'responses' ? normalizeResponsesImageResult(data) : normalizeImageApiResult(data),
      traceSpan,
      upstreamStatus,
    };
  } catch (error) {
    return { error, traceSpan, upstreamStatus };
  } finally {
    cleanup?.();
    delete job.controller;
  }
}

async function runImageJob(job, {
  notifyJob,
  upstreamTimeoutMs,
  requestTrace,
  errorLog,
  imageCapability = null,
} = {}) {
  if (!jobCanRun(job)) return job;
  const originalPayload = { ...(job.payload || {}) };
  const originalTransport = job.transport || 'image_api';
  const originalModel = imageJobModel({ payload: originalPayload });
  const originalBaseUrl = imageJobBaseUrl(job);
  const resolved = await resolveImageJobFormat(job, imageCapability);
  const profiles = resolved.profiles;
  let lastError = null;
  let lastTraceSpan = null;
  let lastUpstreamStatus = 0;
  job.serverStartAt = Date.now();
  try {
    for (let index = 0; index < profiles.length; index += 1) {
      const profile = profiles[index];
      applyImageFormatProfile(job, profile, originalPayload);
      const attempt = await executeImageUpstreamAttempt(job, { upstreamTimeoutMs, requestTrace });
      lastTraceSpan = attempt.traceSpan;
      lastUpstreamStatus = attempt.upstreamStatus;
      if (attempt.stopped) {
        requestTrace?.fail?.(attempt.traceSpan, {
          status: lastUpstreamStatus,
          error: abortError(),
        });
        return job;
      }
      if (!attempt.error) {
        markImageJobDone(job, attempt.data);
        if (resolved.key && profile?.id && imageCapability?.remember) {
          try {
            await imageCapability.remember({
              baseUrl: originalBaseUrl,
              model: originalModel,
              mode: job.mode || 'image',
              transport: originalTransport,
              profile: profile.id,
            });
          } catch {}
        }
        requestTrace?.complete?.(attempt.traceSpan, {
          status: lastUpstreamStatus,
          response: job.data,
          durationMs: job.durationMs,
        });
        return job;
      }
      lastError = attempt.error;
      const retryable = isRetryableImageFormatError(attempt.error);
      if (resolved.cacheHit && index === 0 && resolved.key && retryable && imageCapability?.forget) {
        try {
          await imageCapability.forget({
            baseUrl: originalBaseUrl,
            model: originalModel,
            mode: job.mode || 'image',
          });
        } catch {}
      }
      const nextIndex = retryable ? nextImageFormatIndex(profiles, index, attempt.error) : -1;
      requestTrace?.fail?.(attempt.traceSpan, {
        status: lastUpstreamStatus,
        error: attempt.error,
      });
      if (nextIndex < 0) break;
      index = nextIndex - 1;
    }
    if (!preserveJobCancellation(job)) {
      errorLog?.log?.(lastError || new Error('图片任务异常结束，请重试'), {
        source: 'image_job',
        traceId: lastTraceSpan?.traceId || '',
      });
      markImageJobFailed(job, lastError || new Error('图片任务异常结束，请重试'));
    }
    return job;
  } finally {
    delete job.controller;
    if (job.status === 'running') markImageJobFailed(job, lastError || new Error('图片任务异常结束，请重试'));
    job.updatedAt = Date.now();
    releaseImageJobPrivateData(job);
    if (typeof notifyJob === 'function') notifyJob(job);
  }
}

function createImageJobHandlers({ imageJobs, notifyJob, syncJob = null, loadJob = null, upstreamTimeoutMs, requestTrace, errorLog, idempotencyTable = null, providerCapabilities = null, imageCapability = null, imageLimiter = defaultImageLimiter, upstreamLimiter }) {
  async function startImageJob(req, res) {
    const extracted = await extractProxyRequest(req, res);
    if (!extracted) return;
    const { body, baseUrl, apiKey, extraHeaders } = extracted;
    let prepared = null;
    let jobId = String(body?.jobId || '');
    let validationStage = 'prepare_request';
    let claimedIdempotency = null;
    let claimCommitted = false;
    const traceExecution = (event, extra = {}) => requestTrace?.[event]?.({
      traceId: req._traceId || '',
      rootTraceId: req._rootTraceId || '',
      source: 'managed_image_execution',
      submissionId: String(body?.submissionId || ''),
      jobId,
      body,
      payload: prepared?.payload || body?.payload || {},
      mode: prepared?.mode || body?.mode || '',
      files: prepared?.files || [],
      masks: prepared?.masks || [],
      secrets: [apiKey],
      stage: validationStage,
      ...extra,
    });
    try {
      const principal = assertRequestPrincipal(req);
      jobId = makeJobId(body.jobId);
      const existingJob = imageJobs.get(jobId);
      if (existingJob) {
        validationStage = 'job_owner';
        assertJobOwnedBy(existingJob, principal);
      }
      prepared = prepareImageJobRequest(body);
      validationStage = 'execution_protocol';
      const validation = executionProtocolValidator.validateManagedImageRequest(
        { ...body, mode: prepared.mode, payload: prepared.payload },
        {
          payload: prepared.payload,
          mode: prepared.mode,
          files: prepared.files,
          masks: prepared.masks,
        },
      );
      const executionContract = {
        requestPurpose: validation.requestPurpose,
        dispatchContract: validation.dispatchContract,
        bindingEvidence: validation.bindingEvidence,
      };
      if (existingJob) {
        validationStage = 'job_contract';
        executionProtocolValidator.assertJobExecutionContract(existingJob, executionContract);
        traceExecution('executionAccepted', { reused: true });
        return sendJson(res, 200, publicJob(existingJob), JOB_RESPONSE_HEADERS);
      }
      // Design doc v2.7 10: idempotency dedup before creating a new Job.
      let idempotencyEntry = null;
      if (idempotencyTable && executionContract.dispatchContract) {
        const plan = executionContract.dispatchContract;
        const key = deriveIdempotencyKey(plan);
        const fingerprint = contentFingerprint(plan);
        const scope = executionIdempotencyScope(jobOwnerScope(principal), body.submissionId, jobId);
        const idem = await idempotencyTable.claim({ key, fingerprint, scope, result: jobId });
        if (idem.status === 'conflict') throw executionIdempotencyConflictError(idem.result);
        if (idem.status === 'consumed' || idem.status === 'pending') throw executionConsumedError(idem.result);
        idempotencyEntry = { key, fingerprint, scope };
        claimedIdempotency = idempotencyEntry;
      }
      // Design doc v2.7 7.1: provider capability gate before Job creation.
      if (providerCapabilities && executionContract.dispatchContract) {
        assertProviderCapability({
          operation: executionContract.dispatchContract.operation || '',
          bindings: Array.isArray(executionContract.dispatchContract.bindings)
            ? executionContract.dispatchContract.bindings
            : [],
          argumentsValue: executionContract.dispatchContract.arguments || {},
          provider: providerCapabilities,
        });
      }
      validationStage = 'accepted';
      traceExecution('executionAccepted');
      const job = createImageJobFromRequestBody(jobId, {
        ...body,
        requestPurpose: executionContract.requestPurpose,
        dispatchContract: executionContract.dispatchContract,
        bindingEvidence: executionContract.bindingEvidence,
      }, { baseUrl, apiKey, extraHeaders, prepared });
      if (idempotencyEntry) {
        job.idempotencyKey = idempotencyEntry.key;
        job.idempotencyFingerprint = idempotencyEntry.fingerprint;
        job.idempotencyScope = idempotencyEntry.scope;
      }
      bindJobOwner(job, principal);
      imageJobs.set(job.id, job);
      if (typeof syncJob === 'function') await syncJob(job, { flush: true });
      if (idempotencyEntry && idempotencyTable) {
        await idempotencyTable.consume({ ...idempotencyEntry, result: job.id });
        claimCommitted = true;
      }
      job.parentTraceId = req._traceId || '';
      job.rootTraceId = req._rootTraceId || '';
      withImageLimiter(
        () => runImageJob(job, { notifyJob, upstreamTimeoutMs, requestTrace, errorLog, imageCapability }),
        { signal: jobCancellationSignal(job), imageLimiter, upstreamLimiter },
      ).catch(err => {
        if (failJobIfRunning(job, err)) notifyJob?.(job);
      }).finally(async () => {
        if (job.status === 'error') await releaseJobIdempotency(job, idempotencyTable);
      });
      sendJson(res, 202, publicJob(job), JOB_RESPONSE_HEADERS);
    } catch (err) {
      if (claimedIdempotency && !claimCommitted) {
        await releaseJobIdempotency({
          id: jobId,
          idempotencyKey: claimedIdempotency.key,
          idempotencyFingerprint: claimedIdempotency.fingerprint,
          idempotencyScope: claimedIdempotency.scope,
        }, idempotencyTable).catch(() => {});
      }
      traceExecution('executionRejected', { error: err });
      errorLog?.log?.(err, {
        source: 'image_job_rejected',
        stage: validationStage,
        traceId: req._traceId || '',
      });
      respondJobError(res, err);
    }
  }

  async function getImageJob(req, res) {
    const id = getJobIdFromUrl(req);
    let job = findOwnedJob(imageJobs, id, req.authPrincipal);
    if (!job && typeof loadJob === 'function') {
      const loaded = await loadJob('image', id);
      job = jobOwnedBy(loaded, req.authPrincipal) ? loaded : null;
    }
    if (!job) return sendJobNotFound(res);
    sendJson(res, 200, publicJob(job), JOB_RESPONSE_HEADERS);
  }

  return { startImageJob, getImageJob };
}

module.exports = {
  buildImageUpstreamRequest,
  buildResponsesImageEditRequest,
  normalizeResponsesImageResult,
  normalizeImageApiResult,
  resolveImageJobTransport,
  createImageJobHandlers,
  createImageJobFromRequestBody,
  createImageJobValidationError,
  createUpstreamHttpError,
  formatImageJobError,
  imageUpstreamBaseHeaders,
  markImageJobDone,
  markImageJobFailed,
  parseImageUpstreamResponse,
  prepareImageJobRequest,
  validateImageRoleMap,
  resolveImageJobMode,
  runImageJob,
  applyImageFormatProfile,
  isRetryableImageFormatError,
  nextImageFormatIndex,
  buildImageEditMultipartBody,
  extractImageEditFiles,
  extractImageEditMasks,
  imageJobTargetPath,
  imageJobTargetUrl,
  stripImageEditFileFields,
  ensureImageEditPrompt,
  buildOpenAiImageEditPayload,
  joinUrl,
};
