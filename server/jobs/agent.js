'use strict';

const { performance } = require('perf_hooks');
const contract = require('../../shared/agent-contract');
const { SECURITY_HEADERS, sendJson } = require('../http/response');
const { readBody, parseJson } = require('../http/body');
const { normalizeBaseUrl } = require('../security/url-policy');
const { DEFAULT_UPSTREAM_BASE_URL } = require('../config');
const { normalizeExtraHeaders } = require('../proxy/headers');
const { publicJob, respondJobError } = require('./common');
const { mergeReasoningText } = require('./reasoning');
const { JOB_RESPONSE_HEADERS, sendJobNotFound } = require('./http-contract');
const { pathSegments, getJobIdFromUrl } = require('./job-url');
const {
  assertRequestPrincipal,
  bindJobOwner,
  assertJobOwnedBy,
  findOwnedJob,
  jobOwnedBy,
  jobOwnerScopeFromJob,
} = require('../security/job-ownership');
const {
  preserveJobCancellation,
  failJobIfRunning,
  jobCancellationSignal,
  jobCancellationMessage,
  cancellationError,
  requestJobCancellation,
} = require('./cancellation');
const { agentLimiter, withLimiter } = require('../concurrency');
const { runAgentKernel } = require('../services/agent/kernel.service');
const { createResponsesDriver } = require('../services/agent/responses-driver.service');
const { prepareAgentResourceForModel } = require('../services/agent/document-text.service');
const { createAgentToolRuntime } = require('../services/agent/tool-registry.service');
const {
  acceptAgentResourceDelivery,
  createAgentResourceBroker,
  releaseAgentResourceBroker,
} = require('./agent-resource-broker');

const AGENT_BODY_BYTES = 72 * 1024 * 1024;
const MAX_AGENT_JOB_ID_LENGTH = 96;
const DEFAULT_IMAGE_DELIVERY_TIMEOUT_MS = Math.max(1, Number(process.env.AGENT_IMAGE_DELIVERY_TIMEOUT_MS) || 60000);
const DEFAULT_REMOTE_COMMAND_TIMEOUT_MS = 60000;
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
  AGENT_WEB_SEARCH_UNSUPPORTED: '当前联网搜索服务或配置的搜索模型不支持可用的搜索方式。请联系管理员检查搜索配置，或在工具面板关闭联网搜索后重试。',
  AGENT_WEB_SEARCH_UNCONFIGURED: '联网搜索尚未在管理后台配置，请联系管理员，或在工具面板关闭联网搜索后重试。',
  AGENT_MODEL_FAILED: 'AI 没有正常返回内容，请重试；如果反复失败，请切换模型或检查 Endpoint。',
  AGENT_UPSTREAM_AUTH_FAILED: '模型服务鉴权失败，请检查 API Key、Endpoint 权限和模型配置后重试。',
  AGENT_UPSTREAM_RATE_LIMITED: '模型服务请求过于频繁或额度不足，请稍后重试或检查账户额度。',
  AGENT_UPSTREAM_UNAVAILABLE: '模型服务暂时不可用，请稍后重试或检查 Endpoint。',
  AGENT_UPSTREAM_TIMEOUT: '模型服务响应超时，请稍后重试或检查 Endpoint。',
  AGENT_UPSTREAM_FAILED: '模型服务连接失败，请稍后重试或检查 Endpoint。',
  AGENT_UPSTREAM_REJECTED: '模型服务拒绝了请求，请检查模型是否支持 Responses 与当前输入形式。',
  AGENT_TOOL_NOT_FOUND: contract.AGENT_ERROR_MESSAGES.unavailableCapability,
  AGENT_INVALID_TOOL_ARGUMENTS: contract.AGENT_ERROR_MESSAGES.misunderstood,
  AGENT_TOOL_NOT_AUTHORIZED: contract.AGENT_ERROR_MESSAGES.unavailableCapability,
  AGENT_TOOL_DESCRIPTOR_INVALID: '工具配置无效，请检查插件配置后重试。',
  AGENT_TOOL_DUPLICATE: '工具配置存在重复项，请检查插件配置后重试。',
  AGENT_TOOL_DEFINITION_BUDGET_EXCEEDED: '本轮工具定义超过 512 KiB 上限，请减少启用工具或缩小 MCP 目录后重试。',
  AGENT_TOOL_RESULT_CONTEXT_BUDGET_EXCEEDED: '工具返回内容累计超过 512 KiB 上限，已停止处理。请缩小查询范围后重试。',
  CONTEXT_REQUIRED_CONTENT_TOO_LARGE: '本轮上下文超出模型窗口，已停止发送。请缩短问题、减少附件或减少历史上下文后重试。',
  AGENT_TOOL_RESULT_INVALID: 'AI 调用的工具没有返回有效结果，请重试；如果反复失败，请切换模型。',
  AGENT_TOOL_LIMIT_EXCEEDED: '能力调用次数过多，已停止。请缩小问题范围后重试。',
  AGENT_REPEATED_TOOL_CALL: contract.AGENT_ERROR_MESSAGES.repeatedToolCall,
  AGENT_TOOL_NO_PROGRESS: contract.AGENT_ERROR_MESSAGES.noProgress,
  AGENT_RUN_TIMEOUT: '任务运行时间过长，已停止。请缩小问题范围后重试。',
  AGENT_RESOURCE_INVALID: '当前引用的图片或文件不可用，请重新上传或重新生成后重试。',
  AGENT_IMAGE_RESOURCE_INVALID: '当前引用的图片不可用，请重新上传或重新生成后重试。',
  AGENT_RESOURCES_LIMIT: '本轮附件过多，请减少附件后重试。',
  AGENT_MODE_FORBIDDEN: '当前输入模式不允许执行该操作，请切换模式后重试。',
  AGENT_IMAGES_DISABLED: '当前模式未启用图片能力，请先选择图片模型或切换输入模式。',
  AGENT_IMAGE_MODEL_REQUIRED: '请先在设置里选择生图模型，再重试。',
  AGENT_IMAGE_CAPABILITY_UNSUPPORTED: '当前模型或服务商不支持该图片执行方式，请调整参数或更换模型后重试。',
  AGENT_IMAGE_FAILED: '图片能力调用失败，请稍后重试；如果反复失败，请检查生图模型与 Endpoint。',
  AGENT_IMAGE_FORMAT_UNSUPPORTED: '当前图片格式仅支持查看，不能直接编辑；请转换为 PNG、JPEG、WebP 或 GIF 后重新上传。',
  AGENT_IMAGE_RESULT_INVALID: '图片服务返回的数据无效，请重试或更换生图模型。',
  AGENT_IMAGE_RESULT_MISSING: '图片服务没有返回可用图片，请重试或更换生图模型。',
  AGENT_IMAGE_RESULT_TOO_LARGE: '图片结果过大，无法保存，请缩小尺寸或更换模型后重试。',
  AGENT_IMAGE_LIMIT_EXCEEDED: '单个任务的图片数量或总大小已达到上限，已有图片已保留。请新建一条消息继续生成。',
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
  job.resourceRequest = null;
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

function registerPendingArtifacts(job, stagedArtifacts, notifyJob = () => {}, timeoutMs = DEFAULT_IMAGE_DELIVERY_TIMEOUT_MS) {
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
    const entry = {
      metadata: meta,
      buffer: staged.buffer,
      claimed: false,
      expiryTimer: null,
      transferTimer: null,
    };
    const limit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : DEFAULT_IMAGE_DELIVERY_TIMEOUT_MS;
    entry.expiryTimer = setTimeout(() => {
      if (job.pendingArtifacts.get(meta.id) !== entry) return;
      discardPendingArtifact(job, meta.id);
    }, limit);
    entry.expiryTimer?.unref?.();
    job.pendingArtifacts.set(meta.id, entry);
  }
  const existingPublic = Array.isArray(job.data?.artifacts) ? job.data.artifacts : [];
  job.data.artifacts = publicArtifacts([...existingPublic, ...metadata]);
  job.updatedAt = Date.now();
  try { notifyJob(job); } catch {}
}

function takePendingArtifact(job, artifactId) {
  const pending = job?.pendingArtifacts;
  if (!(pending instanceof Map)) return null;
  const entry = pending.get(artifactId);
  if (!entry) return null;
  pending.delete(artifactId);
  if (entry.expiryTimer) clearTimeout(entry.expiryTimer);
  if (entry.transferTimer) clearTimeout(entry.transferTimer);
  entry.expiryTimer = null;
  entry.transferTimer = null;
  entry.buffer = null;
  return entry;
}

function discardPendingArtifact(job, artifactId) {
  return !!takePendingArtifact(job, artifactId);
}

function claimPendingArtifact(job, artifactId) {
  const pending = job?.pendingArtifacts instanceof Map ? job.pendingArtifacts.get(artifactId) : null;
  const artifact = pending?.metadata || null;
  const mime = typeof artifact?.mime === 'string' ? artifact.mime.trim().toLowerCase() : '';
  if (!job || !['running', 'done'].includes(job.status) || !pending || pending.claimed || !artifact
    || !Buffer.isBuffer(pending.buffer) || !pending.buffer.length
    || !/^image\/[a-z][a-z0-9.+-]*$/.test(mime)) return null;
  const body = pending.buffer;
  pending.claimed = true;
  pending.buffer = null;
  if (pending.expiryTimer) clearTimeout(pending.expiryTimer);
  pending.expiryTimer = null;
  return { pending, artifact, body };
}

function writeAgentArtifactResponse(res, artifact, body, {
  timeoutMs = DEFAULT_IMAGE_DELIVERY_TIMEOUT_MS,
  pending = null,
  onSettled = null,
} = {}) {
  const mime = String(artifact?.mime || '').trim().toLowerCase();
  const headers = {
    ...(SECURITY_HEADERS || {}),
    'Content-Type': mime,
    'Content-Length': String(body.length),
    'Content-Disposition': safeContentDisposition(artifact?.filename),
    'Cache-Control': 'private, no-store',
    'Access-Control-Allow-Origin': '*',
  };
  let settled = false;
  let transferTimer = null;
  const settle = () => {
    if (settled) return;
    settled = true;
    if (transferTimer) clearTimeout(transferTimer);
    if (pending?.transferTimer === transferTimer) pending.transferTimer = null;
    try { onSettled?.(); } catch {}
  };
  const limit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : DEFAULT_IMAGE_DELIVERY_TIMEOUT_MS;
  transferTimer = setTimeout(() => {
    settle();
    try { res.destroy?.(); } catch {}
  }, limit);
  transferTimer?.unref?.();
  if (pending) pending.transferTimer = transferTimer;
  if (typeof res.once === 'function') {
    res.once('finish', settle);
    res.once('close', settle);
  }
  try {
    res.writeHead(200, headers);
    res.end(body);
  } catch (error) {
    settle();
    throw error;
  }
  if (typeof res.once !== 'function') settle();
}

function agentRunnerError(message, code, statusCode = 500) {
  const error = new Error(String(message || '任务操作失败'));
  error.code = String(code || 'AGENT_RUNNER_COMMAND_FAILED');
  error.statusCode = Number(statusCode) || 500;
  return error;
}

function assertAgentRunnerOwner(job, ownerScope) {
  const expected = String(ownerScope || '').trim();
  if (!job || !expected || jobOwnerScopeFromJob(job) !== expected) {
    throw agentRunnerError('任务不存在或服务已重启', 'JOB_NOT_FOUND', 404);
  }
}

function releasePendingArtifacts(job = {}) {
  const pending = job.pendingArtifacts;
  if (!(pending instanceof Map) || !pending.size) return;
  for (const artifactId of [...pending.keys()]) takePendingArtifact(job, artifactId);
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
  const resources = request.resources.map(item => ({ ...item }));
  return {
    id: jobId,
    kind: 'agent',
    status: 'running',
    createdAt: now,
    updatedAt: now,
    compactStream: false,
    streamMode: 'agent',
    agentStreamSeq: 0,
    agentStreamFrameSeq: 0,
    baseUrl,
    targetUrl: `${String(baseUrl || '').replace(/\/+$/, '')}/responses`,
    apiKey,
    extraHeaders: normalizeExtraHeaders(extraHeaders),
    submissionId: String(submissionId || ''),
    request,
    resources,
    resourceRequest: null,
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

function replaceResourceInPlace(target, next) {
  if (!target || !next || typeof target !== 'object') return;
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, next);
}

async function prepareLoadedAgentResources(resources = []) {
  for (const resource of Array.isArray(resources) ? resources : []) {
    if (!resource || resource.deferred === true || resource.type !== 'file' || !resource.data) continue;
    const prepared = await prepareAgentResourceForModel(resource);
    if (prepared && prepared !== resource) replaceResourceInPlace(resource, prepared);
  }
}

async function runAgentJob(job, {
  pluginService = null,
  upstreamTimeoutMs,
  agentRunTimeoutMs,
  agentMaxToolCalls,
  agentMaxToolActions,
  contextWindowTokens,
  imageDeliveryTimeoutMs = DEFAULT_IMAGE_DELIVERY_TIMEOUT_MS,
  resourceDeliveryTimeoutMs,
  requestTrace = null,
  errorLog = null,
  notifyJob = () => {},
  providerCapabilities = null,
  webSearchCapability = null,
  imageCapability = null,
  runKernel = runAgentKernel,
  createDriver = createResponsesDriver,
  createRuntime = createAgentToolRuntime,
} = {}) {
  const message = job.data.choices[0].message;
  const signal = jobCancellationSignal(job);
  const resourceBroker = createAgentResourceBroker(job, {
    notifyJob,
    timeoutMs: resourceDeliveryTimeoutMs,
  });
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
    // resources can be reclaimed as soon as model execution ends.
    const result = await (async () => {
      await prepareLoadedAgentResources(job.resources);
      const originalResources = Array.isArray(job.request?.resources) ? job.request.resources : [];
      const resourcesChanged = job.resources.some((resource, index) => {
        const original = originalResources[index];
        return resource?.deferred === true
          || !original
          || original.data !== resource?.data
          || original.text !== resource?.text
          || original.deferred !== resource?.deferred;
      });
      const request = resourcesChanged
        ? { ...job.request, resources: job.resources }
        : job.request;
      const driver = createDriver({
        baseUrl: job.baseUrl,
        apiKey: job.apiKey,
        extraHeaders: job.extraHeaders,
        upstreamTimeoutMs,
        contextWindowTokens,
        errorLog,
      });
      const runtime = createRuntime({
        request,
        pluginService,
        baseUrl: job.baseUrl,
        webSearchCapability,
        imageCapability,
        webSearchConfig: typeof pluginService?.webSearchConfig === 'function'
          ? pluginService.webSearchConfig()
          : null,
        errorLog,
        resources: request.resources,
        loadResources: (resourceIds, options) => resourceBroker.load(resourceIds, options),
        artifacts: job.artifacts,
        upstream: {
          baseUrl: job.baseUrl,
          apiKey: job.apiKey,
          extraHeaders: job.extraHeaders,
          upstreamTimeoutMs,
        },
        providerCapabilities,
        onArtifactsReady: stagedArtifacts => registerPendingArtifacts(job, stagedArtifacts, notifyJob, imageDeliveryTimeoutMs),
      });
      const recordToolDiagnostic = details => {
        if (!details || !details.diagnostic) return;
        try {
          const diagnosticError = new Error(`job_id=${job.id}\n${details.diagnostic}`);
          diagnosticError.name = 'AgentToolDiagnostic';
          diagnosticError.code = String(details.errorCode || 'AGENT_TOOL_FAILED');
          diagnosticError.statusCode = Number(details.statusCode) || 502;
          errorLog?.log?.(diagnosticError, {
            source: 'agent-tool',
            stage: details.stage || details.toolName || '',
            traceId: job.parentTraceId || '',
          });
        } catch {}
        if (!requestTrace?.enabled || typeof requestTrace.record !== 'function') return;
        try {
          requestTrace.record({
            event: 'agent.tool.failed',
            trace_id: job.parentTraceId || '',
            job_id: job.id,
            ...(details.callId ? { call_id: details.callId } : {}),
            ...(details.capability ? { capability: details.capability } : {}),
            ...(details.serverName ? { server_name: details.serverName } : {}),
            ...(details.toolName ? { tool_name: details.toolName } : {}),
            ...(details.errorCode ? { error_code: details.errorCode } : {}),
            ...(details.statusCode ? { status_code: details.statusCode } : {}),
            ...(details.upstreamStatus ? { upstream_status: details.upstreamStatus } : {}),
            ...(details.upstreamCode ? { upstream_code: details.upstreamCode } : {}),
            ...(details.reason ? { reason: details.reason } : {}),
            ...(details.attempt ? { attempt: details.attempt } : {}),
            ...(details.round ? { round: details.round } : {}),
            ...(Number.isFinite(Number(details.durationMs)) ? { duration_ms: Number(details.durationMs) } : {}),
            diagnostic: details.diagnostic,
          });
        } catch {}
      };
      return runKernel({
        request,
        driver,
        toolRuntime: runtime,
        signal,
        limits: {
          runTimeoutMs: agentRunTimeoutMs,
          ...(agentMaxToolCalls !== undefined ? { maxToolCalls: agentMaxToolCalls } : {}),
          ...(agentMaxToolActions !== undefined ? { maxToolActions: agentMaxToolActions } : {}),
        },
        onEvent: handleEvent,
        onImageToolTrace: requestTrace?.enabled ? details => requestTrace.record({
          event: 'agent.image.tool', trace_id: job.parentTraceId, ...details,
        }) : null,
        onToolDiagnostic: recordToolDiagnostic,
        onRoundTools: requestTrace?.enabled ? details => requestTrace.record({
          event: 'agent.tools.offered',
          trace_id: job.parentTraceId,
          job_id: job.id,
          round: details.round,
          finalize: details.finalize === true,
          finalize_reason: details.finalizeReason || '',
          stalled_rounds: Number(details.stalledRounds) || 0,
          tool_calls: Number(details.toolCalls) || 0,
          max_tool_actions: Number(details.maxToolActions) || 0,
          model: details.request?.model || {},
          mode: details.request?.mode || '',
          capabilities: {
            images: details.request?.capabilities?.images === true,
            webSearch: details.request?.capabilities?.webSearch === true,
          },
          tools: details.functionTools.map(item => item.name).filter(Boolean),
          provider_tools: details.providerTools.map(item => item.type).filter(Boolean),
        }) : null,
        onRoundFinished: requestTrace?.enabled ? details => requestTrace.record({
          event: 'agent.round.finished',
          trace_id: job.parentTraceId,
          job_id: job.id,
          round: details.round,
          executed_tool_calls: Number(details.executed) || 0,
          skipped_tool_calls: Number(details.skipped) || 0,
          stalled_rounds: Number(details.stalledRounds) || 0,
          tool_calls: Number(details.toolCalls) || 0,
          max_tool_actions: Number(details.maxToolActions) || 0,
          finalize_reason: details.finalizeReason || '',
        }) : null,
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
      message.content = String(result?.text ?? message.content);
      message.reasoning_content = mergeReasoningText(message.reasoning_content, result?.reasoning);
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
    if (job.status !== 'done') releasePendingArtifacts(job);
    stripArtifactBuffers(job.artifacts);
    if (job.status === 'done') {
      syncPublicArtifacts(job);
    } else {
      if (Array.isArray(job.artifacts)) job.artifacts.length = 0;
      if (job.data && typeof job.data === 'object') delete job.data.artifacts;
    }
    releaseAgentResourceBroker(job);
    releasePrivateJobData(job);
    try { notifyJob(job); } catch {}
  }
  return job;
}

function createAgentJobHandlers({
  agentJobs,
  pluginService = null,
  notifyJob = () => {},
  syncJob = null,
  loadJob = null,
  forwardCommand = null,
  snapshotJob = null,
  localAbortJob = null,
  upstreamTimeoutMs,
  agentRunTimeoutMs,
  agentMaxToolCalls,
  agentMaxToolActions,
  contextWindowTokens,
  imageDeliveryTimeoutMs,
  resourceDeliveryTimeoutMs = undefined,
  requestTrace = null,
  errorLog = null,
  providerCapabilities = null,
  webSearchCapability = null,
  imageCapability = null,
  runJobImpl = runAgentJob,
} = {}) {
  if (!agentJobs || typeof agentJobs.get !== 'function' || typeof agentJobs.set !== 'function') {
    throw new TypeError('agentJobs store is required');
  }

  // Concurrent retries of the same client job id must share one creation and
  // one runner. The store write happens only after Redis confirms this instance
  // owns the job, otherwise a refresh replay could start a duplicate model task.
  const pendingAgentStarts = new Map();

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
      const inflightStart = pendingAgentStarts.get(jobId);
      if (inflightStart) {
        const startedJob = await inflightStart;
        assertJobOwnedBy(startedJob.job, principal);
        return sendJson(res, 200, publicJob(startedJob.job), JOB_RESPONSE_HEADERS);
      }

      const creation = (async () => {
        const racedLocal = agentJobs.get(jobId);
        if (racedLocal) return { job: racedLocal, created: false };
        if (typeof loadJob === 'function') {
          const persistedJob = await loadJob('agent', jobId);
          if (persistedJob) return { job: persistedJob, created: false };
        }
        const createdJob = createAgentJob(jobId, {
          request,
          baseUrl,
          apiKey,
          extraHeaders,
          submissionId: body.submissionId,
        });
        bindJobOwner(createdJob, principal);
        createdJob.parentTraceId = req._traceId || '';
        createdJob.rootTraceId = req._rootTraceId || '';
        const synced = typeof syncJob === 'function'
          ? await syncJob(createdJob, { flush: true })
          : true;
        if (synced !== true) {
          const winner = typeof loadJob === 'function' ? await loadJob('agent', jobId) : null;
          if (winner) return { job: winner, created: false };
          throw agentRunnerError('暂时无法确认任务状态，请稍后重试。', 'AGENT_JOB_CLAIM_UNCONFIRMED', 503);
        }
        agentJobs.set(createdJob.id, createdJob);
        return { job: createdJob, created: true };
      })();
      pendingAgentStarts.set(jobId, creation);
      let outcome;
      try {
        outcome = await creation;
        assertJobOwnedBy(outcome.job, principal);
      } finally {
        if (pendingAgentStarts.get(jobId) === creation) pendingAgentStarts.delete(jobId);
      }

      const job = outcome.job;
      if (!outcome.created) return sendJson(res, 200, publicJob(job), JOB_RESPONSE_HEADERS);
      withLimiter(
        agentLimiter,
        () => runJobImpl(job, { pluginService, upstreamTimeoutMs, agentRunTimeoutMs, agentMaxToolCalls, agentMaxToolActions, contextWindowTokens, imageDeliveryTimeoutMs, resourceDeliveryTimeoutMs, requestTrace, errorLog, notifyJob, providerCapabilities, webSearchCapability, imageCapability }),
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

  async function getAgentJob(req, res) {
    const id = getJobIdFromUrl(req);
    let job = findOwnedJob(agentJobs, id, req.authPrincipal);
    if (!job && typeof loadJob === 'function') {
      const loaded = await loadJob('agent', id);
      job = jobOwnedBy(loaded, req.authPrincipal) ? loaded : null;
    }
    if (!job) return sendJobNotFound(res);
    return sendJson(res, 200, publicJob(job), JOB_RESPONSE_HEADERS);
  }

  async function getRemoteAgentArtifact(res, parsed, principal) {
    try {
      const loaded = await loadJob('agent', parsed.jobId);
      if (!loaded || !jobOwnedBy(loaded, principal) || !['running', 'done'].includes(loaded.status)) {
        return sendJobNotFound(res);
      }
      const runnerInstanceId = String(loaded.runnerInstanceId || '').trim();
      if (!runnerInstanceId) return sendJobNotFound(res);
      const remote = await forwardCommand(runnerInstanceId, 'agent.claimArtifact', {
        jobId: parsed.jobId,
        artifactId: parsed.artifactId,
        ownerScope: jobOwnerScopeFromJob(loaded),
      }, { timeoutMs: DEFAULT_REMOTE_COMMAND_TIMEOUT_MS });
      const artifact = remote?.artifact || null;
      const mime = typeof artifact?.mime === 'string' ? artifact.mime.trim().toLowerCase() : '';
      const encoded = typeof remote?.bodyBase64 === 'string' ? remote.bodyBase64.trim() : '';
      const byteLength = Number(artifact?.byteLength);
      const body = /^[A-Za-z0-9+/]+={0,2}$/.test(encoded) && encoded.length % 4 === 0
        ? Buffer.from(encoded, 'base64')
        : null;
      if (!artifact
        || String(artifact.id || '') !== parsed.artifactId
        || typeof artifact.filename !== 'string' || !artifact.filename.trim()
        || !/^image\/[a-z][a-z0-9.+-]*$/.test(mime)
        || !Number.isSafeInteger(byteLength) || byteLength <= 0
        || !body || body.length !== byteLength) {
        return sendJobNotFound(res);
      }
      writeAgentArtifactResponse(res, artifact, body, { timeoutMs: imageDeliveryTimeoutMs });
      return;
    } catch (error) {
      if (Number(error?.statusCode) === 404) return sendJobNotFound(res);
      return respondJobError(res, error);
    }
  }

  function getAgentArtifact(req, res) {
    const parsed = parseAgentArtifactPath(req.url || '');
    if (!parsed) return sendJobNotFound(res);
    const job = findOwnedJob(agentJobs, parsed.jobId, req.authPrincipal);
    if (!job) {
      if (typeof loadJob === 'function' && typeof forwardCommand === 'function') {
        return getRemoteAgentArtifact(res, parsed, req.authPrincipal);
      }
      return sendJobNotFound(res);
    }
    // Claim before writing so concurrent readers cannot obtain the same
    // one-shot image, and drop the Map-owned Buffer reference immediately.
    const claimed = claimPendingArtifact(job, parsed.artifactId);
    if (!claimed) return sendJobNotFound(res);
    writeAgentArtifactResponse(res, claimed.artifact, claimed.body, {
      timeoutMs: imageDeliveryTimeoutMs,
      pending: claimed.pending,
      onSettled: () => discardPendingArtifact(job, parsed.artifactId),
    });
  }

  async function submitAgentResources(req, res) {
    let body;
    try {
      const rawBody = await readBody(req, { maxBytes: AGENT_BODY_BYTES });
      body = parseJson(rawBody);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        const error = new TypeError('Agent 资源回传请求体必须是 JSON 对象');
        error.code = 'INVALID_REQUEST_BODY';
        error.statusCode = 400;
        throw error;
      }
    } catch (error) {
      return respondJobError(res, error);
    }

    try {
      const principal = assertRequestPrincipal(req);
      const segments = pathSegments(req.url || '');
      let jobId = '';
      try { jobId = decodeURIComponent(segments[2] || ''); } catch { jobId = ''; }
      let result;
      const job = findOwnedJob(agentJobs, jobId, principal);
      if (job) {
        if (job.status !== 'running') {
          throw agentRunnerError('任务已结束，附件请求已失效。', 'AGENT_RESOURCE_REQUEST_EXPIRED', 409);
        }
        result = await acceptAgentResourceDelivery(job, body);
      } else {
        if (typeof loadJob !== 'function' || typeof forwardCommand !== 'function') return sendJobNotFound(res);
        const loaded = await loadJob('agent', jobId);
        if (!loaded || !jobOwnedBy(loaded, principal)) return sendJobNotFound(res);
        if (loaded.status !== 'running') {
          throw agentRunnerError('任务已结束，附件请求已失效。', 'AGENT_RESOURCE_REQUEST_EXPIRED', 409);
        }
        const runnerInstanceId = String(loaded.runnerInstanceId || '').trim();
        if (!runnerInstanceId) {
          throw agentRunnerError('附件请求已过期，请等待任务刷新后重试。', 'AGENT_RESOURCE_REQUEST_EXPIRED', 409);
        }
        result = await forwardCommand(runnerInstanceId, 'agent.acceptResourceDelivery', {
          jobId,
          ownerScope: jobOwnerScopeFromJob(loaded),
          body,
        }, { timeoutMs: DEFAULT_REMOTE_COMMAND_TIMEOUT_MS });
      }
      const remainingResourceIds = Array.isArray(result?.remainingResourceIds) ? result.remainingResourceIds : [];
      return sendJson(res, 200, {
        accepted: true,
        requestId: result.requestId,
        remainingCount: remainingResourceIds.length,
      }, JOB_RESPONSE_HEADERS);
    } catch (error) {
      return respondJobError(res, error);
    }
  }

  async function abortRemoteAgentJob(id, principal, message) {
    const loaded = await loadJob('agent', id);
    if (!loaded || !jobOwnedBy(loaded, principal)) return null;
    if (loaded.status === 'done' || loaded.status === 'error') return loaded;
    const runnerInstanceId = String(loaded.runnerInstanceId || '').trim();
    if (!runnerInstanceId) return null;
    return forwardCommand(runnerInstanceId, 'agent.abortJob', {
      jobId: id,
      ownerScope: jobOwnerScopeFromJob(loaded),
      message,
    }, { timeoutMs: DEFAULT_REMOTE_COMMAND_TIMEOUT_MS });
  }

  function abortAgentJob(store, id, principal, message = '任务已停止') {
    const localJob = findOwnedJob(store, id, principal);
    if (localJob) {
      return typeof localAbortJob === 'function'
        ? localAbortJob(store, id, principal, message)
        : localJob;
    }
    if (typeof loadJob !== 'function' || typeof forwardCommand !== 'function') return null;
    return abortRemoteAgentJob(id, principal, message);
  }

  async function handleRunnerCommand(name, payload = {}) {
    const commandName = String(name || '').trim();
    const supported = new Set(['agent.acceptResourceDelivery', 'agent.abortJob', 'agent.claimArtifact']);
    if (!supported.has(commandName)) {
      throw agentRunnerError('不支持的任务命令', 'JOB_RUNNER_COMMAND_UNKNOWN', 404);
    }
    const jobId = String(payload?.jobId || '').trim();
    const job = jobId ? agentJobs.get(jobId) : null;
    assertAgentRunnerOwner(job, payload?.ownerScope);
    if (commandName === 'agent.acceptResourceDelivery') {
      if (job.status !== 'running') {
        throw agentRunnerError('任务已结束，附件请求已失效。', 'AGENT_RESOURCE_REQUEST_EXPIRED', 409);
      }
      return acceptAgentResourceDelivery(job, payload?.body || {});
    }
    if (commandName === 'agent.abortJob') {
      if (job.status === 'done' || job.status === 'error') {
        return typeof snapshotJob === 'function' ? snapshotJob(job) : job;
      }
      const message = String(payload?.message || '任务已停止').slice(0, 200);
      requestJobCancellation(job, { message, reason: 'user_stop', code: 'JOB_STOPPED' });
      job.status = 'error';
      job.error = message;
      job.updatedAt = Date.now();
      try { notifyJob(job); } catch {}
      return typeof snapshotJob === 'function' ? snapshotJob(job) : job;
    }
    const artifactId = String(payload?.artifactId || '').trim();
    const claimed = artifactId ? claimPendingArtifact(job, artifactId) : null;
    if (!claimed) {
      throw agentRunnerError('图片结果不存在或已送达', 'AGENT_ARTIFACT_NOT_FOUND', 404);
    }
    const bodyBase64 = claimed.body.toString('base64');
    discardPendingArtifact(job, artifactId);
    return { artifact: claimed.artifact, bodyBase64 };
  }

  return Object.freeze({
    startAgentJob,
    getAgentJob,
    getAgentArtifact,
    submitAgentResources,
    abortAgentJob,
    handleRunnerCommand,
  });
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
