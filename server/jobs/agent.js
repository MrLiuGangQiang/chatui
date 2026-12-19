'use strict';

const { performance } = require('perf_hooks');
const contract = require('../../shared/agent-contract');
const { SECURITY_HEADERS, sendJson } = require('../http/response');
const { readBody, parseJson } = require('../http/body');
const { normalizeBaseUrl } = require('../security/url-policy');
const { DEFAULT_UPSTREAM_BASE_URL } = require('../config');
const { normalizeExtraHeaders } = require('../proxy/headers');
const { publicJob, findJobOr404, respondJobError } = require('./common');
const { JOB_RESPONSE_HEADERS, sendJobNotFound } = require('./http-contract');
const { pathSegments, getJobIdFromUrl } = require('./job-url');
const {
  assertRequestPrincipal,
  bindJobOwner,
  assertJobOwnedBy,
  findOwnedJob,
} = require('../security/job-ownership');
const {
  preserveJobCancellation,
  failJobIfRunning,
  jobCancellationSignal,
  jobCancellationMessage,
  cancellationError,
} = require('./cancellation');
const { limiter, withLimiter } = require('../concurrency');
const { runAgentKernel } = require('../services/agent/kernel.service');
const { createResponsesDriver } = require('../services/agent/responses-driver.service');
const { prepareAgentRequestForModel } = require('../services/agent/document-text.service');
const { createAgentToolRuntime } = require('../services/agent/tool-registry.service');

const AGENT_BODY_BYTES = 72 * 1024 * 1024;
const MAX_AGENT_JOB_ID_LENGTH = 96;
const DEFAULT_IMAGE_DELIVERY_TIMEOUT_MS = Math.max(1, Number(process.env.AGENT_IMAGE_DELIVERY_TIMEOUT_MS) || 15000);
const DEFAULT_AGENT_ERROR = '任务失败，请稍后重试。';
const AGENT_ERROR_COPY_BY_CODE = Object.freeze({
  AGENT_RUN_INVALID: '本次请求无效，请刷新页面或重新提交；如果仍失败，请检查模型与插件配置。',
  AGENT_MODEL_REQUIRED: '请先在设置里选择 Agent 模型或聊天模型，再重试。',
  AGENT_BASE_URL_REQUIRED: '缺少模型 Endpoint 配置，请先在设置中完成配置。',
  AGENT_BASE_URL_INVALID: '模型 Endpoint 地址无效，请检查设置后重试。',
  AGENT_MODEL_OUTPUT_INVALID: contract.AGENT_ERROR_MESSAGES.invalidOutput,
  AGENT_RESPONSE_INCOMPLETE: 'AI 的回答没有完整返回，请重试；如果反复失败，请缩短内容或切换模型。',
  AGENT_RESPONSE_TOO_LARGE: '模型响应过大，已停止处理。请缩小问题范围后重试。',
  AGENT_STREAM_INVALID_EVENT: '模型响应格式异常，请重试；如果反复失败，请检查模型或网关配置。',
  AGENT_MODEL_TOOLS_UNSUPPORTED: '当前模型接口不支持 Responses 或工具调用，请切换支持该能力的模型或网关后重试。',
  AGENT_WEB_SEARCH_UNSUPPORTED: '联网搜索已开启，但当前模型或网关不支持 web_search。请在设置中关闭联网搜索，或切换支持该工具的模型后重试。',
  AGENT_MODEL_FAILED: 'AI 没有正常返回内容，请重试；如果反复失败，请切换模型或检查 Endpoint。',
  AGENT_UPSTREAM_AUTH_FAILED: '模型服务鉴权失败，请检查 API Key、Endpoint 权限和模型配置后重试。',
  AGENT_UPSTREAM_RATE_LIMITED: '模型服务请求过于频繁或额度不足，请稍后重试或检查账户额度。',
  AGENT_UPSTREAM_UNAVAILABLE: '模型服务暂时不可用，请稍后重试或检查 Endpoint。',
  AGENT_UPSTREAM_TIMEOUT: '模型服务响应超时，请稍后重试或检查 Endpoint。',
  AGENT_UPSTREAM_FAILED: '模型服务连接失败，请稍后重试或检查 Endpoint。',
  AGENT_UPSTREAM_REJECTED: '模型服务拒绝了请求，请检查模型是否支持 Responses 与当前输入形式。',
  AGENT_TOOL_NOT_FOUND: contract.AGENT_ERROR_MESSAGES.misunderstood,
  AGENT_INVALID_TOOL_ARGUMENTS: contract.AGENT_ERROR_MESSAGES.misunderstood,
  AGENT_TOOL_NOT_AUTHORIZED: contract.AGENT_ERROR_MESSAGES.unavailableCapability,
  AGENT_TOOL_DESCRIPTOR_INVALID: '工具配置无效，请检查插件配置后重试。',
  AGENT_TOOL_DUPLICATE: '工具配置存在重复项，请检查插件配置后重试。',
  AGENT_TOOL_DEFINITION_BUDGET_EXCEEDED: '本轮工具定义超过 512 KiB 上限，请减少启用工具或缩小 MCP 目录后重试。',
  AGENT_TOOL_RESULT_CONTEXT_BUDGET_EXCEEDED: '工具返回内容累计超过 512 KiB 上限，已停止处理。请缩小查询范围后重试。',
  AGENT_TOOL_RESULT_INVALID: 'AI 调用的工具没有返回有效结果，请重试；如果反复失败，请切换模型。',
  AGENT_TOOL_LIMIT_EXCEEDED: '能力调用次数过多，已停止。请缩小问题范围后重试。',
  AGENT_REPEATED_TOOL_CALL: contract.AGENT_ERROR_MESSAGES.repeatedToolCall,
  AGENT_ROUNDS_EXCEEDED: '处理步骤过多，已停止。请缩小问题范围后重试。',
  AGENT_RUN_TIMEOUT: '任务运行时间过长，已停止。请缩小问题范围后重试。',
  AGENT_RESOURCE_INVALID: '当前引用的图片或文件不可用，请重新上传或重新生成后重试。',
  AGENT_IMAGE_RESOURCE_INVALID: '当前引用的图片不可用，请重新上传或重新生成后重试。',
  AGENT_RESOURCES_LIMIT: '本轮附件过多，请减少附件后重试。',
  AGENT_MODE_FORBIDDEN: '当前输入模式不允许执行该操作，请切换模式后重试。',
  AGENT_IMAGES_DISABLED: '当前模式未启用图片能力，请先选择图片模型或切换输入模式。',
  AGENT_IMAGE_MODEL_REQUIRED: '请先在设置里选择生图模型，再重试。',
  AGENT_IMAGE_CAPABILITY_UNSUPPORTED: '当前模型或服务商不支持该图片执行方式，请调整参数或更换模型后重试。',
  AGENT_IMAGE_FAILED: '图片能力调用失败，请稍后重试；如果反复失败，请检查生图模型与 Endpoint。',
  AGENT_IMAGE_RESULT_INVALID: '图片服务返回的数据无效，请重试或更换生图模型。',
  AGENT_IMAGE_RESULT_MISSING: '图片服务没有返回可用图片，请重试或更换生图模型。',
  AGENT_IMAGE_RESULT_TOO_LARGE: '图片结果过大，无法保存，请缩小尺寸或更换模型后重试。',
  AGENT_IMAGE_LIMIT_EXCEEDED: '单次任务返回的图片过多或过大，已停止处理。',
  AGENT_IMAGE_DELIVERY_FAILED: '图片已经生成，但未能实时送达当前页面，请重新生成；如果页面已关闭或刷新，请重新发送请求。',
  AGENT_IMAGE_DELIVERY_UNAVAILABLE: '图片结果无法实时送达当前页面，请刷新页面后重试。',
  PLUGIN_CLIENT_TOKEN_REQUIRED: '请先在插件面板为该 MCP 设置用户 Token，再重试。',
  PLUGIN_CLIENT_TOKEN_INVALID: 'MCP 用户 Token 格式无效，请在插件面板重新设置后重试。',
  PLUGIN_AUTH_FAILED: 'MCP 鉴权失败，请检查插件凭据或用户 Token 后重试。',
  PLUGIN_TOOL_NOT_FOUND: contract.AGENT_ERROR_MESSAGES.unavailableCapability,
  PLUGIN_TOOL_NOT_AUTHORIZED: contract.AGENT_ERROR_MESSAGES.unavailableCapability,
  PLUGIN_SERVER_SELECTION_INVALID: contract.AGENT_ERROR_MESSAGES.unavailableCapability,
  PLUGIN_STORAGE_INVALID: '插件本地配置格式无效，请重新设置后重试。',
  PLUGIN_TOKEN_STORAGE_INVALID: '插件 Token 本地配置格式无效，请重新设置后重试。',
  PLUGINS_UNAVAILABLE: 'MCP 工具目录暂时不可用，请重试；如果暂时不需要 MCP，可在插件面板清空工具选择或停用相关服务后继续。',
});

function elapsedSince(startedAtPerf) {
  const value = Number(startedAtPerf);
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(performance.now() - value));
}

function categoryAgentErrorCopy(code = '') {
  const value = String(code || '');
  if (value.startsWith('AGENT_UPSTREAM_')) return '模型服务暂时不可用，请稍后重试或检查 Endpoint。';
  if (value.startsWith('AGENT_IMAGE_')) return '图片能力调用失败，请稍后重试；如果反复失败，请检查生图模型与 Endpoint。';
  if (value.startsWith('PLUGIN_') || value.startsWith('MCP_')) {
    return contract.AGENT_ERROR_MESSAGES.unavailableCapability;
  }
  return '';
}

function sanitizePublicErrorCopy(value = '') {
  return String(value || '')
    .replace(/https?:\/\/[^\s"']+/gi, '[地址已隐藏]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, '[凭据已隐藏]')
    .replace(/(?:api[_-]?key|token|authorization)\s*[:=]\s*["']?[^\s"',}]+/gi, '[凭据已隐藏]')
    .replace(/(?:sk-|ahx_)[A-Za-z0-9_-]{12,}/gi, '[凭据已隐藏]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[凭据已隐藏]')
    .replace(/\s+/g, ' ')
    .trim();
}

function publicAgentError(error) {
  const code = String(error?.code || '').trim();
  const mapped = AGENT_ERROR_COPY_BY_CODE[code] || categoryAgentErrorCopy(code) || DEFAULT_AGENT_ERROR;
  return (sanitizePublicErrorCopy(mapped) || DEFAULT_AGENT_ERROR).slice(0, 600);
}

function releasePrivateJobData(job = {}) {
  job.request = null;
  job.resources = [];
  job.apiKey = '';
  job.extraHeaders = {};
  job.baseUrl = '';
  job.targetUrl = '';
}

function parseAgentArtifactPath(url = '') {
  const segments = pathSegments(url);
  if (segments.length !== 5 || segments[0] !== 'api' || segments[1] !== 'agent-jobs' || segments[3] !== 'artifacts') return null;
  try {
    return {
      jobId: decodeURIComponent(segments[2]),
      artifactId: decodeURIComponent(segments[4]),
    };
  } catch {
    return null;
  }
}

function safeContentDisposition(filename = 'image.png') {
  const clean = String(filename || 'image.png').replace(/[\r\n"\\/]+/g, '_').slice(0, 180) || 'image.png';
  return `inline; filename="${clean.replace(/[^\x20-\x7E]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

function publicArtifacts(artifacts = []) {
  if (!Array.isArray(artifacts)) {
    const error = new TypeError('artifacts must be an array');
    error.code = 'AGENT_IMAGE_RESULT_INVALID';
    error.statusCode = 502;
    throw error;
  }
  return artifacts.map(item => {
    const id = String(item?.id || '').trim();
    const filename = String(item?.filename || '').trim();
    const mime = String(item?.mime || '').trim();
    const kind = String(item?.kind || '').trim();
    const byteLength = Number(item?.byteLength);
    if (!id || !filename || !/^image\/[a-z0-9.+-]+$/i.test(mime) || !kind
      || !Number.isSafeInteger(byteLength) || byteLength <= 0) {
      const error = new TypeError('Agent artifact metadata is invalid');
      error.code = 'AGENT_IMAGE_RESULT_INVALID';
      error.statusCode = 502;
      throw error;
    }
    return {
      id,
      filename,
      mime,
      kind,
      width: Math.max(0, Math.floor(Number(item?.width) || 0)),
      height: Math.max(0, Math.floor(Number(item?.height) || 0)),
      byteLength,
    };
  });
}

function syncPublicArtifacts(job) {
  if (!job || !job.data || typeof job.data !== 'object') {
    const error = new TypeError('Agent job data is invalid');
    error.code = 'AGENT_IMAGE_RESULT_INVALID';
    error.statusCode = 502;
    throw error;
  }
  job.data.artifacts = publicArtifacts(job.artifacts);
}

function createDeferred() {
  let resolve = null;
  let reject = null;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function artifactDeliveryError() {
  const error = new Error('图片结果未能实时送达当前页面，请重新生成后重试。');
  error.code = 'AGENT_IMAGE_DELIVERY_FAILED';
  error.statusCode = 504;
  return error;
}

function registerPendingArtifacts(job, stagedArtifacts, notifyJob = () => {}) {
  if (!Array.isArray(stagedArtifacts) || !stagedArtifacts.length) {
    const error = new TypeError('Agent image artifacts must be a non-empty array');
    error.code = 'AGENT_IMAGE_RESULT_INVALID';
    error.statusCode = 502;
    throw error;
  }
  if (!(job.pendingArtifacts instanceof Map)) job.pendingArtifacts = new Map();
  const metadata = publicArtifacts(stagedArtifacts);
  const existingIds = new Set((Array.isArray(job.artifacts) ? job.artifacts : []).map(item => String(item?.id || '')));
  for (let index = 0; index < stagedArtifacts.length; index += 1) {
    const staged = stagedArtifacts[index];
    const meta = metadata[index];
    if (!Buffer.isBuffer(staged?.buffer) || !staged.buffer.length || staged.buffer.length !== meta.byteLength) {
      const error = new TypeError('Agent image artifact payload is invalid');
      error.code = 'AGENT_IMAGE_RESULT_INVALID';
      error.statusCode = 502;
      throw error;
    }
    if (existingIds.has(meta.id) || job.pendingArtifacts.has(meta.id)) {
      const error = new TypeError('Agent image artifact id is duplicated');
      error.code = 'AGENT_IMAGE_RESULT_INVALID';
      error.statusCode = 502;
      throw error;
    }
    existingIds.add(meta.id);
    const deferred = createDeferred();
    // Delivery may fail before the kernel reaches waitForPendingArtifacts; mark
    // the promise as observed now while preserving rejection for the real wait.
    deferred.promise.catch(() => {});
    job.pendingArtifacts.set(meta.id, {
      metadata: meta,
      buffer: staged.buffer,
      claimed: false,
      delivered: deferred.promise,
      resolve: deferred.resolve,
      reject: deferred.reject,
    });
  }
  const existingPublic = Array.isArray(job.data?.artifacts) ? job.data.artifacts : [];
  job.data.artifacts = publicArtifacts([...existingPublic, ...metadata]);
  job.updatedAt = Date.now();
  try { notifyJob(job); } catch {}
}

function completePendingArtifact(job, artifactId, error = null) {
  const pending = job?.pendingArtifacts;
  if (!(pending instanceof Map)) return false;
  const entry = pending.get(artifactId);
  if (!entry) return false;
  pending.delete(artifactId);
  entry.buffer = null;
  try {
    if (error) {
      if (typeof entry.reject === 'function') entry.reject(error);
      else if (typeof entry.resolve === 'function') entry.resolve();
      if (!job.artifactDeliveryError) job.artifactDeliveryError = error;
    } else if (typeof entry.resolve === 'function') {
      entry.resolve();
    }
  } catch {}
  return true;
}

function releasePendingArtifacts(job = {}) {
  const pending = job.pendingArtifacts;
  if (!(pending instanceof Map) || !pending.size) return;
  for (const entry of pending.values()) {
    entry.buffer = null;
    try { entry.resolve(); } catch {}
  }
  pending.clear();
}

function stripArtifactBuffers(artifacts = []) {
  if (!Array.isArray(artifacts)) return;
  for (let index = 0; index < artifacts.length; index += 1) {
    const item = artifacts[index];
    if (item && typeof item === 'object' && Object.prototype.hasOwnProperty.call(item, 'buffer')) {
      const { buffer, ...metadata } = item;
      artifacts[index] = metadata;
    }
  }
}

function waitForPendingArtifacts(job, { timeoutMs = DEFAULT_IMAGE_DELIVERY_TIMEOUT_MS, signal = null } = {}) {
  if (job?.artifactDeliveryError) return Promise.reject(job.artifactDeliveryError);
  const pending = job?.pendingArtifacts;
  if (!(pending instanceof Map) || pending.size === 0) return Promise.resolve();
  const deliveries = [...pending.values()].map(entry => entry.delivered);
  const limit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : DEFAULT_IMAGE_DELIVERY_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const onAbort = () => finish(cancellationError('任务已停止', 'AGENT_CANCELLED'));
    const finish = error => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    timer = setTimeout(() => finish(artifactDeliveryError()), limit);
    timer.unref?.();
    Promise.all(deliveries).then(() => finish(), finish);
  });
}

function makeAgentJobId(value) {
  if (value === undefined || value === null) {
    return `agentjob-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  }
  if (typeof value !== 'string') {
    const error = new TypeError('jobId 必须是字符串');
    error.code = 'INVALID_JOB_ID';
    error.statusCode = 400;
    throw error;
  }
  const supplied = value.trim();
  if (!supplied) {
    const error = new TypeError('jobId 不能为空字符串');
    error.code = 'INVALID_JOB_ID';
    error.statusCode = 400;
    throw error;
  }
  if (supplied.length > MAX_AGENT_JOB_ID_LENGTH || !/^agentjob-[a-z0-9][a-z0-9-]{0,86}$/i.test(supplied)) {
    const error = new TypeError('jobId 格式无效，必须是以 agentjob- 开头的任务标识');
    error.code = 'INVALID_JOB_ID';
    error.statusCode = 400;
    throw error;
  }
  return supplied;
}

function createAgentJob(jobId, { request, baseUrl, apiKey, extraHeaders, submissionId = '' }) {
  const now = Date.now();
  return {
    id: jobId,
    kind: 'agent',
    status: 'running',
    createdAt: now,
    updatedAt: now,
    compactStream: false,
    baseUrl,
    targetUrl: `${String(baseUrl || '').replace(/\/+$/, '')}/responses`,
    apiKey,
    extraHeaders: normalizeExtraHeaders(extraHeaders),
    submissionId: String(submissionId || ''),
    request,
    resources: request.resources.map(item => ({ ...item })),
    artifacts: [],
    pendingArtifacts: new Map(),
    data: { choices: [{ message: { content: '', reasoning_content: '' } }] },
    agentTrace: contract.createAgentTrace({ title: '正在处理你的请求' }),
    agentTextRevision: 0,
    rounds: 0,
    toolCalls: 0,
    firstTokenMs: null,
    durationMs: null,
    error: '',
    startedAtPerf: performance.now(),
  };
}

async function runAgentJob(job, {
  pluginService = null,
  upstreamTimeoutMs,
  agentRunTimeoutMs,
  imageDeliveryTimeoutMs = DEFAULT_IMAGE_DELIVERY_TIMEOUT_MS,
  errorLog = null,
  notifyJob = () => {},
  providerCapabilities = null,
  runKernel = runAgentKernel,
  createDriver = createResponsesDriver,
  createRuntime = createAgentToolRuntime,
} = {}) {
  const message = job.data.choices[0].message;
  const signal = jobCancellationSignal(job);
  const markFirstToken = () => {
    if (job.firstTokenMs === null || job.firstTokenMs === undefined) {
      job.firstTokenMs = elapsedSince(job.startedAtPerf);
    }
  };

  const handleEvent = event => {
    if (!event) return;
    if (event.type === 'text_reset') {
      message.content = '';
      job.agentTextRevision = Math.max(0, Number(job.agentTextRevision) || 0) + 1;
      job.updatedAt = Date.now();
      notifyJob(job);
      return;
    }
    if (event.type === 'text_delta' && event.delta) {
      markFirstToken();
      message.content += String(event.delta);
      job.updatedAt = Date.now();
      notifyJob(job);
      return;
    }
    if (event.type === 'reasoning_delta' && event.delta) {
      markFirstToken();
      message.reasoning_content += String(event.delta);
      job.updatedAt = Date.now();
      notifyJob(job);
      return;
    }
  };

  try {
    // Keep driver/runtime references scoped to the kernel call so request
    // resources can be reclaimed before waiting for live image delivery.
    const result = await (async () => {
      const request = await prepareAgentRequestForModel(job.request);
      const driver = createDriver({
        baseUrl: job.baseUrl,
        apiKey: job.apiKey,
        extraHeaders: job.extraHeaders,
        upstreamTimeoutMs,
        errorLog,
      });
      const runtime = createRuntime({
        request,
        pluginService,
        resources: request.resources,
        artifacts: job.artifacts,
        upstream: {
          baseUrl: job.baseUrl,
          apiKey: job.apiKey,
          extraHeaders: job.extraHeaders,
          upstreamTimeoutMs,
        },
        providerCapabilities,
        onArtifactsReady: stagedArtifacts => registerPendingArtifacts(job, stagedArtifacts, notifyJob),
      });
      return runKernel({
        request,
        driver,
        toolRuntime: runtime,
        signal,
        limits: { runTimeoutMs: agentRunTimeoutMs },
        onEvent: handleEvent,
        onTrace: trace => {
          const normalized = contract.normalizeTrace(trace);
          if (normalized.progressText) markFirstToken();
          job.agentTrace = normalized;
          job.updatedAt = Date.now();
          notifyJob(job);
        },
      });
    })();
    releasePrivateJobData(job);
    if (!signal.aborted) {
      await waitForPendingArtifacts(job, { timeoutMs: imageDeliveryTimeoutMs, signal });
      message.content = String(result?.text ?? message.content);
      message.reasoning_content = String(result?.reasoning ?? message.reasoning_content);
      job.agentTrace = contract.normalizeTrace({
        ...(result?.trace || job.agentTrace),
        status: 'ready',
      });
      job.rounds = Number(result?.rounds) || 0;
      job.toolCalls = Number(result?.toolCalls) || 0;
      stripArtifactBuffers(job.artifacts);
      job.status = 'done';
      job.error = '';
      syncPublicArtifacts(job);
      job.durationMs = elapsedSince(job.startedAtPerf);
      job.updatedAt = Date.now();
    }
  } catch (error) {
    const cancelled = preserveJobCancellation(job)
      || ['AGENT_CANCELLED', 'JOB_CANCELLED', 'JOB_STOPPED'].includes(String(error?.code || ''));
    if (cancelled) {
      job.status = 'error';
      job.error = jobCancellationMessage(job, '任务已停止');
      job.agentTrace = contract.normalizeTrace({
        ...(job.agentTrace || contract.createAgentTrace()),
        status: 'cancelled',
      });
    } else {
      job.status = 'error';
      job.error = publicAgentError(error);
      job.agentTrace = contract.normalizeTrace({
        ...(job.agentTrace || contract.createAgentTrace()),
        status: 'failed',
      });
      try { errorLog?.log?.(error, { source: 'agent-job', jobId: job.id }); } catch {}
    }
  } finally {
    if (job.status === 'running') {
      const cancelled = !!signal?.aborted;
      job.status = 'error';
      job.error = cancelled ? jobCancellationMessage(job, '任务已停止') : DEFAULT_AGENT_ERROR;
      job.agentTrace = contract.normalizeTrace({
        ...(job.agentTrace || contract.createAgentTrace()),
        status: cancelled ? 'cancelled' : 'failed',
      });
    }
    job.durationMs = Number.isFinite(job.durationMs) ? job.durationMs : elapsedSince(job.startedAtPerf);
    job.updatedAt = Date.now();
    releasePendingArtifacts(job);
    stripArtifactBuffers(job.artifacts);
    if (job.status === 'done') {
      syncPublicArtifacts(job);
    } else {
      if (Array.isArray(job.artifacts)) job.artifacts.length = 0;
      if (job.data && typeof job.data === 'object') delete job.data.artifacts;
    }
    if (Object.prototype.hasOwnProperty.call(job, 'artifactDeliveryError')) delete job.artifactDeliveryError;
    releasePrivateJobData(job);
    try { notifyJob(job); } catch {}
  }
  return job;
}

function createAgentJobHandlers({
  agentJobs,
  pluginService = null,
  notifyJob = () => {},
  upstreamTimeoutMs,
  agentRunTimeoutMs,
  imageDeliveryTimeoutMs,
  errorLog = null,
  providerCapabilities = null,
  runJobImpl = runAgentJob,
} = {}) {
  if (!agentJobs || typeof agentJobs.get !== 'function' || typeof agentJobs.set !== 'function') {
    throw new TypeError('agentJobs store is required');
  }

  async function startAgentJob(req, res) {
    let body;
    try {
      const rawBody = await readBody(req, { maxBytes: AGENT_BODY_BYTES });
      body = parseJson(rawBody);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        const error = new TypeError('Agent 请求体必须是 JSON 对象');
        error.code = 'INVALID_REQUEST_BODY';
        error.statusCode = 400;
        throw error;
      }
    } catch (error) {
      return respondJobError(res, error);
    }

    try {
      const principal = assertRequestPrincipal(req);
      const baseUrl = normalizeBaseUrl(body.baseUrl || DEFAULT_UPSTREAM_BASE_URL);
      if (!baseUrl) {
        const error = new TypeError('缺少或非法 baseUrl');
        error.code = 'INVALID_BASE_URL';
        error.statusCode = 400;
        throw error;
      }
      const apiKey = String(body.apiKey || '').trim();
      const extraHeaders = normalizeExtraHeaders(body.headers || body.extraHeaders || {});
      const request = contract.assertAgentRunRequest(body.request);
      const jobId = makeAgentJobId(body.jobId);
      const existingJob = agentJobs.get(jobId);
      if (existingJob) {
        assertJobOwnedBy(existingJob, principal);
        return sendJson(res, 200, publicJob(existingJob), JOB_RESPONSE_HEADERS);
      }

      const job = createAgentJob(jobId, {
        request,
        baseUrl,
        apiKey,
        extraHeaders,
        submissionId: body.submissionId,
      });
      bindJobOwner(job, principal);
      agentJobs.set(job.id, job);
      job.parentTraceId = req._traceId || '';
      job.rootTraceId = req._rootTraceId || '';

      withLimiter(
        limiter,
        () => runJobImpl(job, { pluginService, upstreamTimeoutMs, agentRunTimeoutMs, imageDeliveryTimeoutMs, errorLog, notifyJob, providerCapabilities }),
        { signal: jobCancellationSignal(job) },
      ).catch(error => {
        if (preserveJobCancellation(job)) {
          job.agentTrace = contract.normalizeTrace({
            ...(job.agentTrace || contract.createAgentTrace()),
            status: 'cancelled',
          });
        } else if (failJobIfRunning(job, error)) {
          job.error = publicAgentError(error);
          job.agentTrace = contract.normalizeTrace({
            ...(job.agentTrace || contract.createAgentTrace()),
            status: 'failed',
          });
        } else {
          return;
        }
        job.updatedAt = Date.now();
        try { notifyJob(job); } catch {}
      });

      return sendJson(res, 202, publicJob(job), JOB_RESPONSE_HEADERS);
    } catch (error) {
      return respondJobError(res, error);
    }
  }

  function getAgentJob(req, res) {
    const id = getJobIdFromUrl(req);
    const job = findJobOr404(agentJobs, id, res, req.authPrincipal);
    if (!job) return;
    return sendJson(res, 200, publicJob(job), JOB_RESPONSE_HEADERS);
  }

  function getAgentArtifact(req, res) {
    const parsed = parseAgentArtifactPath(req.url || '');
    if (!parsed) return sendJobNotFound(res);
    const job = findOwnedJob(agentJobs, parsed.jobId, req.authPrincipal);
    const pending = job?.pendingArtifacts instanceof Map ? job.pendingArtifacts.get(parsed.artifactId) : null;
    const artifact = pending?.metadata || null;
    const mime = typeof artifact?.mime === 'string' ? artifact.mime.trim().toLowerCase() : '';
    if (!job || job.status !== 'running' || !pending || pending.claimed || !artifact
      || !Buffer.isBuffer(pending.buffer) || !pending.buffer.length
      || !/^image\/[a-z][a-z0-9.+-]*$/.test(mime)) {
      return sendJobNotFound(res);
    }
    // Claim before writing so concurrent readers cannot obtain the same
    // one-shot image, and drop the Map-owned Buffer reference immediately.
    const body = pending.buffer;
    pending.claimed = true;
    pending.buffer = null;
    const headers = {
      ...(SECURITY_HEADERS || {}),
      'Content-Type': mime,
      'Content-Length': String(body.length),
      'Content-Disposition': safeContentDisposition(artifact.filename),
      'Cache-Control': 'private, no-store',
      'Access-Control-Allow-Origin': '*',
    };
    let settled = false;
    const settle = error => {
      if (settled) return;
      settled = true;
      completePendingArtifact(job, parsed.artifactId, error || null);
    };
    if (typeof res.once === 'function') {
      res.once('finish', () => settle());
      res.once('close', () => settle(artifactDeliveryError()));
    }
    try {
      res.writeHead(200, headers);
      res.end(body);
    } catch (error) {
      settle(artifactDeliveryError());
      throw error;
    }
    if (typeof res.once !== 'function') settle();
  }

  return Object.freeze({ startAgentJob, getAgentJob, getAgentArtifact });
}

module.exports = {
  AGENT_BODY_BYTES,
  makeAgentJobId,
  publicArtifacts,
  publicAgentError,
  parseAgentArtifactPath,
  safeContentDisposition,
  createAgentJob,
  runAgentJob,
  createAgentJobHandlers,
};
