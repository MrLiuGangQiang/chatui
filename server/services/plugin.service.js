'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { assertResolvedUpstreamUrl, normalizeBaseUrl, privateUpstreamAllowed } = require('../security/url-policy');
const { fetchWithValidatedRedirects, upstreamDispatcher } = require('../proxy/upstream-fetch');
const pluginContract = require('../../shared/plugin-contract');
const { AGENT_MCP_TIMEOUT_DEFAULT_MS, AGENT_MCP_TIMEOUT_MAX_MS, supportsMcpWait } = require('../../shared/agent-contract');
const { withChatuiUserAgent } = require('../proxy/headers');
const { diagnosticField } = require('../logging/diagnostics');

const MCP_WAIT_GRACE_MS = 5000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 10 * 1000;
const DEFAULT_DISCOVERY_REFRESH_TIMEOUT_MS = 30 * 1000;
const DEFAULT_DISCOVERY_CONCURRENCY = 4;
const MAX_DISCOVERY_PAGES = 1024;
const MAX_RESULT_BYTES = 512 * 1024;
// Tool calls may carry inline images that are discarded before entering the
// model context. Read a bounded transport envelope separately so a 700 KiB
// ticket with screenshots is not rejected before the 512 KiB text cap applies.
const MAX_TOOL_CALL_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const DEFAULT_ROUTING_METADATA_LOCAL_TTL_MS = 5 * 60 * 1000;

function pluginError(message, code = 'PLUGIN_REQUEST_FAILED', statusCode = 502, options = {}) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  const upstreamStatus = Number(options?.upstreamStatus);
  if (Number.isFinite(upstreamStatus) && upstreamStatus > 0) error.upstreamStatus = Math.floor(upstreamStatus);
  if (options?.upstreamCode !== undefined && options?.upstreamCode !== null && String(options.upstreamCode).trim()) {
    error.upstreamCode = diagnosticField(options.upstreamCode, 120);
  }
  if (options?.upstreamMessage !== undefined && options?.upstreamMessage !== null && String(options.upstreamMessage).trim()) {
    error.upstreamMessage = diagnosticField(options.upstreamMessage, 600);
  }
  return error;
}

function errorText(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function extractUpstreamErrorDetails(raw = '') {
  const text = String(raw || '').trim();
  if (!text) return {};
  let parsed;
  try { parsed = JSON.parse(text); } catch {}
  if (isPlainObject(parsed)) {
    const source = isPlainObject(parsed.error) ? parsed.error : parsed;
    const code = errorText(source?.code) || errorText(parsed?.code);
    const message = errorText(source?.message)
      || errorText(parsed?.message)
      || errorText(parsed?.detail)
      || errorText(parsed?.error);
    return {
      ...(code ? { upstreamCode: diagnosticField(code, 120) } : {}),
      ...(message ? { upstreamMessage: diagnosticField(message, 600) } : {}),
    };
  }
  if (!/^\s*</.test(text)) {
    const message = diagnosticField(text, 600);
    if (message) return { upstreamMessage: message };
  }
  return {};
}

function jsonRpcErrorDetails(error) {
  if (typeof error === 'string' || typeof error === 'number') {
    const message = diagnosticField(error, 600);
    return message ? { upstreamMessage: message } : {};
  }
  if (!isPlainObject(error)) return {};
  const code = errorText(error.code);
  const message = errorText(error.message) || errorText(error.data?.message);
  return {
    ...(code ? { upstreamCode: diagnosticField(code, 120) } : {}),
    ...(message ? { upstreamMessage: diagnosticField(message, 600) } : {}),
  };
}

function mcpErrorResultMessage(result = {}) {
  if (!isPlainObject(result) || !Array.isArray(result.content)) return '';
  const text = result.content
    .filter(item => isPlainObject(item) && item.type === 'text' && typeof item.text === 'string')
    .map(item => item.text)
    .join('\n');
  return diagnosticField(text, 600);
}

function emptyInternalConfig() {
  return { schemaVersion: pluginContract.SCHEMA_VERSION, plugins: [] };
}

function configInvalidError() {
  return pluginError('MCP 配置文件格式无效，请修复或导入标准配置', 'MCP_CONFIG_INVALID', 409);
}

function readRawConfig({ filePath, fsImpl = fs } = {}) {
  if (!filePath) {
    return { exists: false, config: { mcpServers: {} }, normalized: emptyInternalConfig(), error: null };
  }
  try {
    const stat = fsImpl.statSync(filePath);
    if (!stat.isFile() || stat.size > pluginContract.MAX_CONFIG_BYTES) {
      return { exists: true, config: null, normalized: emptyInternalConfig(), error: configInvalidError() };
    }
    const text = fsImpl.readFileSync(filePath, 'utf8');
    const parsed = text.trim() ? JSON.parse(text) : { mcpServers: {} };
    const normalized = pluginContract.normalizePluginConfig(parsed);
    if (!normalized) {
      return { exists: true, config: null, normalized: emptyInternalConfig(), error: configInvalidError() };
    }
    return { exists: true, config: parsed, normalized, error: null };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { exists: false, config: { mcpServers: {} }, normalized: emptyInternalConfig(), error: null };
    }
    return { exists: true, config: null, normalized: emptyInternalConfig(), error: configInvalidError() };
  }
}

function readConfig({ filePath, fsImpl = fs } = {}) {
  const raw = readRawConfig({ filePath, fsImpl });
  if (raw.error) throw raw.error;
  return raw.normalized;
}

function writeRawConfig({
  filePath,
  config,
  fsImpl = fs,
  missingMessage = 'MCP 配置保存路径未配置',
  missingCode = 'MCP_CONFIG_PATH_MISSING',
  tooLargeMessage = 'MCP 配置过大，请减少服务或请求头数量',
  tooLargeCode = 'MCP_CONFIG_TOO_LARGE',
  writeMessage = 'MCP 配置保存失败，请检查服务端写入权限',
  writeCode = 'MCP_CONFIG_WRITE_FAILED',
} = {}) {
  if (!filePath) throw pluginError(missingMessage, missingCode, 500);
  const text = `${JSON.stringify(config, null, 2)}\n`;
  if (Buffer.byteLength(text, 'utf8') > pluginContract.MAX_CONFIG_BYTES) {
    throw pluginError(tooLargeMessage, tooLargeCode, 400);
  }
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
    fsImpl.writeFileSync(tempPath, text, { encoding: 'utf8', mode: 0o600 });
    fsImpl.renameSync(tempPath, filePath);
  } catch (error) {
    try { fsImpl.unlinkSync(tempPath); } catch {}
    throw pluginError(writeMessage, writeCode, 500);
  }
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeTokenInput(value = '') {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const match = raw.match(/^Bearer(?:\s+([\s\S]+))?$/i);
  return String(match ? match[1] || '' : raw).trim();
}

const WEB_SEARCH_DEFAULTS = Object.freeze({
  baseUrl: '',
  apiKey: '',
  model: '',
  enabledByDefault: true,
});
const MAX_WEB_SEARCH_BASE_URL_LENGTH = 2048;
const MAX_WEB_SEARCH_API_KEY_LENGTH = 8192;
const MAX_WEB_SEARCH_MODEL_LENGTH = 160;

function normalizeWebSearchBaseUrl(value = '') {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > MAX_WEB_SEARCH_BASE_URL_LENGTH) return '';
  const normalized = normalizeBaseUrl(raw);
  if (!normalized) return '';
  try {
    const parsed = new URL(normalized);
    if (parsed.username || parsed.password) return '';
    return normalized;
  } catch {
    return '';
  }
}

function normalizeWebSearchModel(value = '') {
  const model = String(value ?? '').trim();
  if (!model || model.length > MAX_WEB_SEARCH_MODEL_LENGTH || /[\u0000-\u001f\u007f]/.test(model)) return '';
  return model;
}

function normalizeWebSearchApiKey(value = '') {
  const apiKey = normalizeTokenInput(value);
  if (!apiKey) return '';
  if (apiKey.length > MAX_WEB_SEARCH_API_KEY_LENGTH || /[\s\u0000-\u001f\u007f]/.test(apiKey)) return '';
  return apiKey;
}

function normalizeWebSearchConfig(value = {}) {
  const source = isPlainObject(value) ? value : {};
  const baseUrl = normalizeWebSearchBaseUrl(source.baseUrl ?? WEB_SEARCH_DEFAULTS.baseUrl);
  const model = normalizeWebSearchModel(source.model ?? WEB_SEARCH_DEFAULTS.model);
  const apiKey = normalizeWebSearchApiKey(source.apiKey ?? WEB_SEARCH_DEFAULTS.apiKey);
  return {
    baseUrl,
    apiKey,
    model,
    enabledByDefault: source.enabledByDefault === false ? false : WEB_SEARCH_DEFAULTS.enabledByDefault,
    configured: Boolean(baseUrl && model && apiKey),
  };
}

function toPublicWebSearchConfig(value = {}) {
  const config = normalizeWebSearchConfig(value);
  return {
    configured: config.configured,
    enabledByDefault: config.enabledByDefault,
  };
}

function toAdminWebSearchConfig(value = {}) {
  const config = normalizeWebSearchConfig(value);
  return {
    baseUrl: config.baseUrl,
    model: config.model,
    enabledByDefault: config.enabledByDefault,
    hasApiKey: Boolean(config.apiKey),
    configured: config.configured,
  };
}

function normalizeWebSearchConfigInput(input = {}, existing = {}) {
  if (!isPlainObject(input)) throw adminValidationError('联网搜索配置必须是对象', 'WEB_SEARCH_CONFIG_INVALID');
  const current = normalizeWebSearchConfig(existing);
  const hasBaseUrl = Object.prototype.hasOwnProperty.call(input, 'baseUrl');
  const hasModel = Object.prototype.hasOwnProperty.call(input, 'model');
  const rawBaseUrl = hasBaseUrl ? input.baseUrl : current.baseUrl;
  const rawModel = hasModel ? input.model : current.model;
  const baseUrl = normalizeWebSearchBaseUrl(rawBaseUrl);
  const model = normalizeWebSearchModel(rawModel);
  if (String(rawBaseUrl ?? '').trim() && !baseUrl) {
    throw adminValidationError('联网搜索 Base URL 无效，请填写 HTTP/HTTPS 地址', 'WEB_SEARCH_BASE_URL_INVALID');
  }
  if (String(rawModel ?? '').trim() && !model) {
    throw adminValidationError('联网搜索模型名称无效', 'WEB_SEARCH_MODEL_INVALID');
  }
  let apiKey = input.clearApiKey === true ? '' : current.apiKey;
  if (Object.prototype.hasOwnProperty.call(input, 'apiKey')) {
    const rawApiKey = String(input.apiKey ?? '').trim();
    if (rawApiKey) {
      apiKey = normalizeWebSearchApiKey(rawApiKey);
      if (!apiKey) throw adminValidationError('API Key 格式无效', 'WEB_SEARCH_API_KEY_INVALID');
    }
  }
  if (!apiKey) {
    throw adminValidationError('联网搜索 API Key 为必填项，请填写有效的 API Key', 'WEB_SEARCH_API_KEY_REQUIRED');
  }
  if (!baseUrl || !model) {
    throw adminValidationError('联网搜索需要同时填写 Base URL 和模型名称', 'WEB_SEARCH_CONFIG_INCOMPLETE');
  }
  if (Object.prototype.hasOwnProperty.call(input, 'enabledByDefault')
    && typeof input.enabledByDefault !== 'boolean') {
    throw adminValidationError('默认开启设置必须是布尔值', 'WEB_SEARCH_DEFAULT_INVALID');
  }
  const enabledByDefault = Object.prototype.hasOwnProperty.call(input, 'enabledByDefault')
    ? input.enabledByDefault
    : current.enabledByDefault;
  return {
    baseUrl,
    apiKey,
    model,
    enabledByDefault,
    configured: true,
  };
}

function existingPluginToken(plugin) {
  if (!plugin || !plugin.auth) return '';
  if (plugin.auth.type === 'client') return String(plugin.auth.testToken || '').trim();
  if (plugin.auth.type === 'server' || plugin.auth.type === 'client-first') return String(plugin.auth.token || '').trim();
  return '';
}

function adminValidationError(message, code = 'MCP_SERVER_INVALID') {
  return pluginError(message, code, 400);
}

function buildRawServer(input, existingPlugin = null) {
  if (!isPlainObject(input)) throw adminValidationError('MCP 服务配置必须是对象');
  const id = pluginContract.serverId(input.id);
  if (!id) throw adminValidationError('服务标识无效，请使用字母开头的 2-64 位小写字母、数字、- 或 _', 'MCP_SERVER_ID_INVALID');
  const label = String(input.label ?? '').trim().slice(0, 80) || id;
  const hasBusinessInput = Object.prototype.hasOwnProperty.call(input, 'businessDescription')
    || Object.prototype.hasOwnProperty.call(input, 'businessScope');
  const businessDescription = hasBusinessInput
    ? pluginContract.normalizeServerBusinessDescription(input)
    : pluginContract.normalizeBusinessDescription(existingPlugin?.businessDescription);
  const hasUsageInstructionsInput = Object.prototype.hasOwnProperty.call(input, 'usageInstructions');
  const usageInstructions = hasUsageInstructionsInput
    ? pluginContract.normalizeUsageInstructions(input.usageInstructions)
    : pluginContract.normalizeUsageInstructions(existingPlugin?.usageInstructions);
  let toolsDefaultEnabled;
  if (Object.prototype.hasOwnProperty.call(input, 'toolsDefaultEnabled')) {
    if (typeof input.toolsDefaultEnabled !== 'boolean') {
      throw adminValidationError('工具默认开启设置必须是布尔值', 'MCP_SERVER_TOOLS_DEFAULT_INVALID');
    }
    toolsDefaultEnabled = input.toolsDefaultEnabled;
  } else {
    toolsDefaultEnabled = existingPlugin?.toolsDefaultEnabled !== false;
  }
  const url = String(input.url ?? '').trim();
  if (!/^https:\/\/[^\s]+$/i.test(url)) throw adminValidationError('MCP 地址必须是 HTTPS URL', 'MCP_SERVER_URL_INVALID');
  const enabled = input.enabled !== false;

  const existingMode = existingPlugin?.auth?.type || '';
  let authMode = String(input.authMode ?? '').trim().toLowerCase();
  if (!authMode) authMode = existingMode || (normalizeTokenInput(input.token) ? 'server' : 'none');
  if (!['server', 'client', 'client-first', 'none'].includes(authMode)) {
    throw adminValidationError('鉴权方式只能是服务端鉴权、客户端鉴权、客户端鉴权优先或无鉴权', 'MCP_SERVER_AUTH_MODE_INVALID');
  }

  const rawInputToken = String(input.token ?? '').trim();
  const inputToken = normalizeTokenInput(rawInputToken);
  if (/^Bearer$/i.test(rawInputToken) || inputToken.length > 4096 || /\s/.test(inputToken)) {
    throw adminValidationError('Token 格式无效，请填写不含空白的 Bearer Token', 'MCP_SERVER_TOKEN_INVALID');
  }
  const token = authMode === 'none' ? '' : (inputToken || existingPluginToken(existingPlugin));
  if (authMode !== 'none' && !token) {
    throw adminValidationError('请填写该 MCP 服务的 Token', 'MCP_SERVER_TOKEN_REQUIRED');
  }

  let extraHeaders;
  if (Object.prototype.hasOwnProperty.call(input, 'extraHeaders')) {
    const normalizedHeaders = pluginContract.normalizeHeaders(input.extraHeaders ?? {});
    if (!normalizedHeaders) {
      throw adminValidationError('额外请求头无效，请填写合法 HTTP Header 名称和值', 'MCP_SERVER_HEADERS_INVALID');
    }
    if (Object.keys(normalizedHeaders).some(name => name.toLowerCase() === 'authorization')) {
      throw adminValidationError('请在 Token 字段配置 Authorization，不要在额外请求头中重复填写', 'MCP_SERVER_HEADERS_INVALID');
    }
    extraHeaders = normalizedHeaders;
  } else {
    extraHeaders = existingPlugin?.extraHeaders ? { ...existingPlugin.extraHeaders } : {};
  }

  const headers = { ...extraHeaders };
  if (authMode !== 'none') headers.Authorization = `Bearer ${token}`;
  if (Object.keys(headers).length > pluginContract.MAX_HEADERS) {
    throw adminValidationError('请求头总数不能超过 16 个', 'MCP_SERVER_HEADERS_INVALID');
  }

  const raw = { type: 'http', url };
  if (label && label !== id) raw.label = label;
  if (businessDescription) raw.businessDescription = businessDescription;
  if (usageInstructions) raw.usageInstructions = usageInstructions;
  if (toolsDefaultEnabled === false) raw.toolsDefaultEnabled = false;
  if (enabled === false) raw.enabled = false;
  if (authMode !== 'server') raw.authMode = authMode;
  if (Object.keys(headers).length) raw.headers = headers;
  return { id, raw };
}

function mcpTestFailure(error) {
  const errorCode = String(error?.code || '');
  if (error?.name === 'AbortError' || ['ABORT_ERR', 'PLUGIN_TIMEOUT', 'MCP_DISCOVERY_TIMEOUT', 'MCP_DISCOVERY_ABORTED'].includes(errorCode)) {
    return { code: 'MCP_TEST_TIMEOUT', message: '连接超时，请检查 MCP 地址或网络是否可达' };
  }
  const safeCodes = new Set([
    'MCP_AUTH_FAILED',
    'MCP_ADDRESS_BLOCKED',
    'MCP_REDIRECT_INVALID',
    'MCP_RESPONSE_INVALID',
    'MCP_HTTP_ERROR',
    'MCP_TOOL_ERROR',
    'MCP_TOOL_LIST_INVALID',
    'MCP_TOOL_SCHEMA_INVALID',
    'MCP_DISCOVERY_PAGE_LIMIT',
    'MCP_DISCOVERY_PAGE_TOO_LARGE',
    'MCP_DISCOVERY_CURSOR_LOOP',
    'PLUGIN_RESULT_TOO_LARGE',
  ]);
  const code = String(error?.code || 'MCP_TEST_FAILED');
  if (safeCodes.has(code) && error?.message) {
    return { code, message: String(error.message) };
  }
  return { code: 'MCP_TEST_FAILED', message: '连接失败，请检查 MCP 地址、网络或 Token' };
}

function authToken(auth = {}, { mode = 'server' } = {}) {
  if (!auth || auth.type === 'none') return '';
  if (auth.type === 'client') return mode === 'discovery' ? String(auth.testToken || '').trim() : '';
  if (auth.type === 'client-first' || auth.type === 'server') return String(auth.token || '').trim();
  return '';
}

function normalizeClientTokens(value = {}) {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) throw pluginError('插件客户端 Token 无效，请重新设置后重试', 'PLUGIN_CLIENT_TOKEN_INVALID', 400);
  const entries = Object.entries(value);
  if (entries.length > pluginContract.MAX_MCP_SERVERS) throw pluginError('插件客户端 Token 过多，请重新设置后重试', 'PLUGIN_CLIENT_TOKEN_INVALID', 400);
  const tokens = {};
  for (const [connectionId, rawToken] of entries) {
    const key = String(connectionId || '').trim();
    const token = normalizeTokenInput(rawToken);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(key) || !token || token.length > 4096 || /\s/.test(token)) {
      throw pluginError('插件客户端 Token 无效，请重新设置后重试', 'PLUGIN_CLIENT_TOKEN_INVALID', 400);
    }
    tokens[key] = token;
  }
  return tokens;
}

function tokenFingerprint(token = '') {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex').slice(0, 16);
}

async function safeFetch(url, options = {}, fetchImpl = fetch, assertUrlImpl = assertResolvedUpstreamUrl) {
  let response;
  try {
    response = await fetchWithValidatedRedirects(url, {
      ...options,
      headers: withChatuiUserAgent(options.headers),
      signal: options.signal,
    }, {
      allowPrivate: privateUpstreamAllowed(),
      maxRedirects: MAX_REDIRECTS,
      fetchImpl,
      assertUrlImpl,
      crossOriginRedirect: 'reject',
      dispatcherFor: upstreamDispatcher,
    });
  } catch (error) {
    if (error?.code === 'INVALID_UPSTREAM_ADDRESS') {
      throw pluginError('插件地址不允许访问，请检查插件配置', 'PLUGIN_ADDRESS_BLOCKED', 400);
    }
    if (error?.code === 'UPSTREAM_CROSS_ORIGIN_REDIRECT') {
      throw pluginError('插件重定向到了其他来源，已拒绝携带凭据', 'PLUGIN_CROSS_ORIGIN_REDIRECT', 400);
    }
    if (error?.code === 'UPSTREAM_REDIRECT_DOWNGRADE' || /重定向/.test(String(error?.message || ''))) {
      throw pluginError('插件地址重定向无效', 'PLUGIN_REDIRECT_INVALID', 400);
    }
    throw error;
  }
  if ([301, 302, 303, 307, 308].includes(Number(response?.status))) {
    try {
      const cancellation = response.body?.cancel?.();
      if (cancellation && typeof cancellation.catch === 'function') cancellation.catch(() => {});
    } catch {}
    throw pluginError('插件地址重定向无效', 'PLUGIN_REDIRECT_INVALID', 400);
  }
  return response;
}

async function readBoundedText(response, maxBytes = MAX_RESULT_BYTES) {
  const limit = Math.max(1, Number(maxBytes) || MAX_RESULT_BYTES);
  const declared = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > limit) {
    try { response.body?.cancel?.(); } catch {}
    throw pluginError('插件返回内容过大', 'PLUGIN_RESULT_TOO_LARGE');
  }
  const reader = response.body?.getReader?.();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value?.byteLength || 0;
    if (received > limit) {
      try { await reader.cancel(); } catch {}
      throw pluginError('插件返回内容过大', 'PLUGIN_RESULT_TOO_LARGE');
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function responseContentType(response) {
  const headers = response?.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get('content-type') || '').toLowerCase();
  const key = Object.keys(headers).find(name => name.toLowerCase() === 'content-type');
  return key ? String(headers[key] || '').toLowerCase() : '';
}

function isMcpRpcResponse(item) {
  return isPlainObject(item)
    && Object.prototype.hasOwnProperty.call(item, 'id')
    && (Object.prototype.hasOwnProperty.call(item, 'result') || Object.prototype.hasOwnProperty.call(item, 'error'));
}

function selectMcpMessage(candidates = [], requestId = '') {
  if (!candidates.length) return {};
  const expectedId = String(requestId || '');
  if (expectedId) {
    return candidates.find(item => isMcpRpcResponse(item) && String(item.id) === expectedId) || {};
  }
  const responses = candidates.filter(isMcpRpcResponse);
  if (responses.length) return responses[responses.length - 1];
  const errored = candidates.find(item => isPlainObject(item) && item.error !== undefined && item.error !== null);
  return errored || candidates[candidates.length - 1];
}

function parseMcpJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    throw pluginError('MCP 服务返回了无法解析的 JSON-RPC 响应', 'MCP_RESPONSE_INVALID', 502);
  }
}

function mcpSseData(block = '') {
  return String(block || '').split(/\r?\n/)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).replace(/^ /, ''))
    .join('\n')
    .trim();
}

function parseMcpMessage(text = '', requestId = '') {
  const trimmed = String(text || '').trim();
  if (!trimmed) return {};
  const candidates = [];
  if (trimmed.startsWith('{')) {
    const parsed = parseMcpJson(trimmed);
    if (isPlainObject(parsed)) candidates.push(parsed);
  } else {
    for (const block of trimmed.split(/\r?\n\r?\n/)) {
      const data = mcpSseData(block);
      if (!data || data === '[DONE]') continue;
      const parsed = parseMcpJson(data);
      if (isPlainObject(parsed)) candidates.push(parsed);
    }
  }
  return selectMcpMessage(candidates, requestId);
}

async function readMcpRpcMessage(response, requestId = '', { maxBytes = MAX_RESULT_BYTES } = {}) {
  const limit = Math.max(1, Number(maxBytes) || MAX_RESULT_BYTES);
  if (!responseContentType(response).includes('text/event-stream')) {
    return parseMcpMessage(await readBoundedText(response, limit), requestId);
  }
  const reader = response.body?.getReader?.();
  if (!reader) return {};
  const decoder = new TextDecoder();
  const candidates = [];
  let buffer = '';
  let received = 0;
  const processBlock = block => {
    const data = mcpSseData(block);
    if (!data || data === '[DONE]') return null;
    const parsed = parseMcpJson(data);
    if (!isPlainObject(parsed)) return null;
    if (isMcpRpcResponse(parsed) && String(parsed.id) === String(requestId || '')) return parsed;
    candidates.push(parsed);
    return null;
  };
  let streamEnded = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        streamEnded = true;
        break;
      }
      received += Number(value?.byteLength) || 0;
      if (received > limit) {
        try { await reader.cancel(); } catch {}
        throw pluginError('插件返回内容过大', 'PLUGIN_RESULT_TOO_LARGE');
      }
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() || '';
      for (const block of blocks) {
        const matched = processBlock(block);
        if (matched) return matched;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const matched = processBlock(buffer);
      if (matched) return matched;
    }
    return selectMcpMessage(candidates, requestId);
  } finally {
    if (!streamEnded) {
      try { Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
    }
    try { reader.releaseLock?.(); } catch {}
  }
}

function truncateUtf8(value, maxBytes = MAX_RESULT_BYTES) {
  const text = String(value ?? '');
  const total = Buffer.byteLength(text, 'utf8');
  if (total <= maxBytes) return text;
  const marker = `\n[工具输出已截断：原始 ${total} 字节]`;
  let budget = Math.max(0, maxBytes - Buffer.byteLength(marker, 'utf8'));
  let result = '';
  let used = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character, 'utf8');
    if (used + size > budget) break;
    result += character;
    used += size;
  }
  return result + marker;
}

function normalizeResult(value) {
  if (typeof value === 'string') {
    if (!value.trim()) throw pluginError('MCP 工具没有返回可用内容', 'MCP_RESPONSE_INVALID', 502);
    return truncateUtf8(value);
  }
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw pluginError('MCP 工具返回结果无法序列化', 'MCP_RESPONSE_INVALID', 502);
  }
  if (typeof serialized !== 'string' || !serialized.trim()) {
    throw pluginError('MCP 工具没有返回可用内容', 'MCP_RESPONSE_INVALID', 502);
  }
  return truncateUtf8(serialized);
}

function boundedOption(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(number)));
}

async function requestWithTimeout(run, {
  timeoutMs,
  signal = null,
  timeoutCode = 'PLUGIN_TIMEOUT',
  abortedCode = 'PLUGIN_ABORTED',
} = {}) {
  if (signal?.aborted) throw pluginError('插件请求已取消', abortedCode, 499);
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;
  let onAbort = null;
  const abortPromise = new Promise((_, reject) => {
    if (!signal) return;
    onAbort = () => {
      controller.abort();
      const error = pluginError('插件请求已取消', abortedCode, 499);
      error.name = 'AbortError';
      error.cancelled = true;
      reject(error);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(pluginError('插件请求超时', timeoutCode, 504));
    }, timeoutMs);
  });
  const work = Promise.resolve().then(() => run(controller.signal));
  work.catch(() => {});
  try {
    return await Promise.race([work, timeoutPromise, abortPromise]);
  } catch (error) {
    if (timedOut) throw pluginError('插件请求超时', timeoutCode, 504);
    if (signal?.aborted) throw pluginError('插件请求已取消', abortedCode, 499);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function createPluginService(options = {}) {
  const assertUrl = options.assertUrl || assertResolvedUpstreamUrl;
  const fetchImpl = options.fetchImpl || fetch;
  const configPath = options.configPath || '';
  const timeoutMs = boundedOption(options.timeoutMs, AGENT_MCP_TIMEOUT_DEFAULT_MS, 1000, AGENT_MCP_TIMEOUT_MAX_MS);
  const waitLimitMs = options.timeoutMs == null ? AGENT_MCP_TIMEOUT_MAX_MS : timeoutMs;
  const discoveryTimeoutMs = boundedOption(options.discoveryTimeoutMs, DEFAULT_DISCOVERY_TIMEOUT_MS, 1000, 120000);
  const discoveryRefreshTimeoutMs = boundedOption(
    options.discoveryRefreshTimeoutMs,
    DEFAULT_DISCOVERY_REFRESH_TIMEOUT_MS,
    1000,
    120000,
  );
  const discoveryConcurrency = boundedOption(
    options.discoveryConcurrency,
    DEFAULT_DISCOVERY_CONCURRENCY,
    1,
    8,
  );
  const discoveryTtlMs = Math.max(0, Number(options.discoveryTtlMs ?? 60 * 1000));
  const localTtlOption = Number(options.routingMetadataLocalTtlMs ?? DEFAULT_ROUTING_METADATA_LOCAL_TTL_MS);
  const routingMetadataLocalTtlMs = Number.isFinite(localTtlOption)
    ? Math.max(0, localTtlOption)
    : DEFAULT_ROUTING_METADATA_LOCAL_TTL_MS;
  const cache = options.cache || null;
  const mcpSessions = new Map();
  const discoveryCache = new Map();
  let discoveryRefreshPromise = null;
  let routingMetadataLocal = null;
  let configError = null;
  let currentConfig = emptyInternalConfig();
  let currentWebSearchConfig = normalizeWebSearchConfig();
  if (options.initialConfig !== undefined) {
    const initial = pluginContract.normalizePluginConfig(options.initialConfig);
    if (initial) {
      currentConfig = initial;
      currentWebSearchConfig = normalizeWebSearchConfig(options.initialConfig.webSearch);
    } else {
      configError = configInvalidError();
    }
  } else {
    try {
      const raw = readRawConfig({ filePath: configPath, fsImpl: options.fsImpl });
      if (raw.error) throw raw.error;
      currentConfig = raw.normalized;
      currentWebSearchConfig = normalizeWebSearchConfig(raw.config?.webSearch);
    } catch (error) {
      configError = error;
    }
  }
  for (const plugin of currentConfig.plugins) {
    if (plugin.type === 'mcp') plugin.availability = 'unavailable';
  }

  function invalidateRoutingMetadataCache() {
    routingMetadataLocal = null;
  }

  function reload() {
    try {
      const raw = readRawConfig({ filePath: configPath, fsImpl: options.fsImpl });
      if (raw.error) throw raw.error;
      currentConfig = raw.normalized;
      currentWebSearchConfig = normalizeWebSearchConfig(raw.config?.webSearch);
      configError = null;
    } catch (error) {
      currentConfig = emptyInternalConfig();
      currentWebSearchConfig = normalizeWebSearchConfig();
      configError = error;
      discoveryCache.clear();
      mcpSessions.clear();
      discoveryRefreshPromise = null;
      invalidateRoutingMetadataCache();
      throw error;
    }
    for (const plugin of currentConfig.plugins) {
      if (plugin.type === 'mcp') plugin.availability = 'unavailable';
    }
    discoveryCache.clear();
    mcpSessions.clear();
    discoveryRefreshPromise = null;
    invalidateRoutingMetadataCache();
    return publicPlugins();
  }

  function publicPlugins() {
    return currentConfig.plugins.filter(plugin => plugin.enabled !== false).map(pluginContract.publicPlugin);
  }

  function findPlugin(pluginId) {
    const id = String(pluginId || '').trim();
    return currentConfig.plugins.find(plugin => plugin.id === id && plugin.enabled !== false) || null;
  }

  function resolveSelectedTools(toolIds = []) {
    const requested = (Array.isArray(toolIds) ? toolIds : []).map(value => String(value || '').trim()).filter(Boolean);
    const selected = [];
    const seen = new Set();
    for (const toolId of requested) {
      const separator = toolId.lastIndexOf(':');
      if (separator <= 0) continue;
      const pluginId = toolId.slice(0, separator);
      const toolName = toolId.slice(separator + 1);
      const plugin = findPlugin(pluginId);
      const tool = plugin?.availability === 'ready'
        ? plugin.tools?.find(item => item.name === toolName)
        : null;
      const key = `${pluginId}:${toolName}`;
      if (!plugin || !tool || seen.has(key)) continue;
      seen.add(key);
      selected.push({ plugin, tool, toolId: key, timeoutMs: supportsMcpWait(tool) ? waitLimitMs : timeoutMs });
    }
    return selected;
  }

  function defaultSelectedToolIds(clientTokens = {}) {
    const tokens = isPlainObject(clientTokens) ? clientTokens : {};
    const selected = [];
    for (const plugin of publicPlugins()) {
      if (plugin.type !== 'mcp' || plugin.availability !== 'ready') continue;
      const connectionId = String(plugin.connectionId || plugin.id || '');
      if (plugin.authType === 'client' && !String(tokens[connectionId] || tokens[plugin.id] || '').trim()) continue;
      for (const tool of Array.isArray(plugin.tools) ? plugin.tools : []) {
        if (tool.defaultEnabled === false || tool.risk === 'destructive') continue;
        selected.push(plugin.id + ':' + tool.name);
      }
    }
    return [...new Set(selected)];
  }

  function chatTools(toolIds = []) {
    return resolveSelectedTools(toolIds).map(({ tool }) => pluginContract.chatCompletionsTool(tool));
  }

  function mcpContext(plugin, context = {}) {
    const token = String(context.authToken ?? authToken(plugin.auth)).trim();
    const scope = String(context.sessionScope || 'server');
    return {
      ...context,
      authToken: token,
      sessionKey: context.sessionKey || `${plugin.id}:${scope}:${tokenFingerprint(token)}`,
    };
  }

  async function mcpRpc(plugin, method, params = {}, context = {}) {
    const authContext = mcpContext(plugin, context);
    const token = authContext.authToken;
    const sessionId = mcpSessions.get(authContext.sessionKey) || '';
    const requestTimeoutMs = Number(context.requestTimeoutMs) || timeoutMs;
    const requestId = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const run = signal => safeFetch(plugin.serverUrl, {
      method: 'POST',
      headers: {
        ...(plugin.extraHeaders || {}),
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
      signal,
    }, fetchImpl, assertUrl).then(response => readRpcResult(response, plugin, method, requestId, authContext.sessionKey));
    // callTool owns a single deadline spanning session setup and the call body.
    if (method === 'tools/call') return run(authContext.signal);
    return requestWithTimeout(run, {
      timeoutMs: requestTimeoutMs,
      signal: authContext.signal,
      timeoutCode: String(context.timeoutCode || 'PLUGIN_TIMEOUT'),
      abortedCode: String(context.abortedCode || 'PLUGIN_ABORTED'),
    });
  }

  async function readRpcResult(response, plugin, method, requestId, sessionKey) {
    if (!response?.ok) {
      const raw = await readBoundedText(response).catch(() => '');
      const upstreamDetails = extractUpstreamErrorDetails(raw);
      if (response.status === 401 || response.status === 403) {
        mcpSessions.delete(sessionKey);
        const message = response.status === 403
          ? `MCP 插件 ${plugin.label} 无权访问，请确认 Token 和账号权限后重试`
          : `MCP 插件 ${plugin.label} 鉴权失败，请确认 Token 有效后重试`;
        throw pluginError(message, 'MCP_AUTH_FAILED', response.status, {
          upstreamStatus: response.status,
          ...upstreamDetails,
        });
      }
      throw pluginError(
        `MCP 插件 ${plugin.label} 返回 ${response.status}${raw ? '（响应无效）' : ''}`,
        'MCP_HTTP_ERROR',
        response.status >= 500 ? 502 : 400,
        {
          upstreamStatus: response.status,
          ...upstreamDetails,
        },
      );
    }
    const responseLimit = method === 'tools/call' ? MAX_TOOL_CALL_RESPONSE_BYTES : MAX_RESULT_BYTES;
    const message = await readMcpRpcMessage(response, requestId, { maxBytes: responseLimit });
    const nextSession = response.headers.get('mcp-session-id');
    if (nextSession) mcpSessions.set(sessionKey, nextSession);
    if (!isPlainObject(message)) {
      throw pluginError('MCP 服务返回了无效 JSON-RPC 响应', 'MCP_RESPONSE_INVALID', 502);
    }
    if (message.error !== undefined && message.error !== null) {
      throw pluginError(
        `MCP 插件 ${plugin.label} 调用失败`,
        method === 'tools/call' ? 'MCP_TOOL_ERROR' : 'MCP_RESPONSE_INVALID',
        502,
        jsonRpcErrorDetails(message.error),
      );
    }
    if (!Object.prototype.hasOwnProperty.call(message, 'result') || !isPlainObject(message.result)) {
      throw pluginError('MCP 服务响应缺少合法 result', 'MCP_RESPONSE_INVALID', 502);
    }
    return message.result;
  }

  async function ensureMcpSession(plugin, context = {}) {
    const authContext = mcpContext(plugin, context);
    if (mcpSessions.has(authContext.sessionKey)) return authContext;
    const initializeResult = await mcpRpc(plugin, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'chatui-plugins', version: '1' },
    }, authContext);
    const rawInstructions = isPlainObject(initializeResult) && typeof initializeResult.instructions === 'string'
      ? initializeResult.instructions.trim()
      : '';
    const instructionLimit = pluginContract.MAX_USAGE_INSTRUCTIONS_LENGTH;
    plugin.serverInstructions = rawInstructions.length > instructionLimit
      ? `${rawInstructions.slice(0, instructionLimit - 1).trimEnd()}…`
      : rawInstructions;
    // Streamable HTTP servers may return 202 for notifications. The safe fetch
    // contract still resolves it; no response body means the notification is
    // complete. Invalid session IDs fail on the next tools/list call.
    const requestTimeoutMs = Number(authContext.requestTimeoutMs) || timeoutMs;
    await requestWithTimeout(signal => safeFetch(plugin.serverUrl, {
      method: 'POST',
      headers: {
        ...(plugin.extraHeaders || {}),
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': mcpSessions.get(authContext.sessionKey) || '',
        ...(authContext.authToken ? { Authorization: `Bearer ${authContext.authToken}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      signal,
    }, fetchImpl, assertUrl).then(response => {
      if (!response?.ok) throw pluginError(`MCP 插件 ${plugin.label} 返回 ${response?.status || 0}`, 'MCP_HTTP_ERROR', response?.status >= 500 ? 502 : 400);
      return readBoundedText(response);
    }), {
      timeoutMs: requestTimeoutMs,
      signal: authContext.signal,
      timeoutCode: String(authContext.timeoutCode || 'PLUGIN_TIMEOUT'),
      abortedCode: String(authContext.abortedCode || 'PLUGIN_ABORTED'),
    });
    return authContext;
  }

  async function listMcpTools(plugin, context = {}) {
    const authContext = await ensureMcpSession(plugin, context);
    const tools = [];
    const seenCursors = new Set();
    let cursor = '';
    let pageCount = 0;
    for (;;) {
      pageCount += 1;
      if (pageCount > MAX_DISCOVERY_PAGES) {
        throw pluginError('MCP 工具目录分页过多，已停止发现', 'MCP_DISCOVERY_PAGE_LIMIT', 502);
      }
      let result;
      try {
        result = await mcpRpc(plugin, 'tools/list', cursor ? { cursor } : {}, authContext);
      } catch (error) {
        if (String(error?.code || '') === 'PLUGIN_RESULT_TOO_LARGE') {
          throw pluginError('MCP 工具目录单页超过 512 KiB', 'MCP_DISCOVERY_PAGE_TOO_LARGE', 502);
        }
        throw error;
      }
      if (!isPlainObject(result) || !Array.isArray(result.tools)) {
        throw pluginError('MCP tools/list 未返回合法 tools 数组', 'MCP_RESPONSE_INVALID', 502);
      }
      for (const tool of result.tools) tools.push(tool);
      if (result?.nextCursor !== undefined && result?.nextCursor !== null && typeof result.nextCursor !== 'string') {
        throw pluginError('MCP tools/list 返回的 nextCursor 无效', 'MCP_RESPONSE_INVALID', 502);
      }
      const nextCursor = typeof result?.nextCursor === 'string' ? result.nextCursor.trim() : '';
      if (!nextCursor) break;
      if (seenCursors.has(nextCursor) || nextCursor === cursor) {
        throw pluginError('MCP 工具目录出现重复分页游标', 'MCP_DISCOVERY_CURSOR_LOOP', 502);
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return {
      tools,
      instructions: String(plugin.serverInstructions || '').trim(),
    };
  }

  function cacheUsable() {
    return !!(cache && cache.enabled !== false && typeof cache.getJson === 'function' && typeof cache.setJson === 'function');
  }

  function discoveryCacheKey(plugin) {
    const authFingerprint = crypto.createHash('sha256')
      .update(JSON.stringify(plugin.auth || {}), 'utf8')
      .digest('hex');
    const material = JSON.stringify({
      connectionId: plugin.connectionId || plugin.id,
      url: plugin.serverUrl,
      authFingerprint,
      extraHeaders: plugin.extraHeaders || {},
    });
    const fingerprint = crypto.createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 24);
    return `chatui:plugins:tools:v4:${plugin.connectionId || plugin.id}:${fingerprint}`;
  }

  function toolCatalogFingerprint(tools = []) {
    const material = (Array.isArray(tools) ? tools : [])
      .map(tool => ({
        name: String(tool?.name || ''),
        description: String(tool?.description || ''),
        risk: String(tool?.risk || ''),
        inputSchema: tool?.inputSchema || null,
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
    return crypto.createHash('sha256').update(JSON.stringify(material), 'utf8').digest('hex');
  }

  function clearPluginMcpSessions(pluginId = '') {
    const prefix = String(pluginId || '') + ':';
    if (prefix === ':') return;
    for (const key of [...mcpSessions.keys()]) {
      if (key.startsWith(prefix)) mcpSessions.delete(key);
    }
  }

  function cloneRoutingMetadata(servers = []) {
    return servers.map(server => ({ ...server }));
  }

  function readLocalRoutingMetadata() {
    if (routingMetadataLocalTtlMs <= 0 || !routingMetadataLocal) return null;
    if (routingMetadataLocal.expiresAt <= Date.now()) {
      routingMetadataLocal = null;
      return null;
    }
    return cloneRoutingMetadata(routingMetadataLocal.servers);
  }

  function writeLocalRoutingMetadata(servers = []) {
    if (routingMetadataLocalTtlMs <= 0) return;
    routingMetadataLocal = {
      servers: cloneRoutingMetadata(servers),
      expiresAt: Date.now() + routingMetadataLocalTtlMs,
    };
  }

  function buildCurrentRoutingMetadata() {
    return pluginContract.buildRoutingMetadataPayload(currentConfig.plugins);
  }

  function refreshRoutingMetadataCache() {
    const payload = buildCurrentRoutingMetadata();
    writeLocalRoutingMetadata(payload.servers);
    return cloneRoutingMetadata(payload.servers);
  }

  function routingMetadata() {
    const local = readLocalRoutingMetadata();
    if (local) return local;
    const payload = buildCurrentRoutingMetadata();
    writeLocalRoutingMetadata(payload.servers);
    return cloneRoutingMetadata(payload.servers);
  }

  async function discoverConnectionTools(plugin, { signal = null, force = false } = {}) {
    const cacheKey = plugin.connectionId || plugin.id;
    const remoteKey = discoveryCacheKey(plugin);
    const previousFingerprint = Array.isArray(plugin.tools) && plugin.tools.length
      ? toolCatalogFingerprint(plugin.tools)
      : '';
    if (!force && discoveryTtlMs > 0 && cacheUsable()) {
      let cachedRemote = null;
      try { cachedRemote = await cache.getJson(remoteKey); } catch {}
      const cachedTools = Array.isArray(cachedRemote)
        ? cachedRemote
        : Array.isArray(cachedRemote?.tools) ? cachedRemote.tools : null;
      if (cachedTools) {
        try {
          const normalized = pluginContract.normalizeCachedMcpToolList(cachedTools);
          const instructions = typeof cachedRemote?.instructions === 'string' ? cachedRemote.instructions.trim() : '';
          const nextFingerprint = toolCatalogFingerprint(normalized);
          if (previousFingerprint && previousFingerprint !== nextFingerprint) {
            clearPluginMcpSessions(plugin.id);
          }
          plugin.tools = normalized;
          plugin.serverInstructions = instructions;
          plugin.availability = 'ready';
          discoveryCache.set(cacheKey, { tools: normalized, instructions, expiresAt: Date.now() + discoveryTtlMs });
          return normalized;
        } catch {}
      }
    }
    const cached = discoveryCache.get(cacheKey);
    if (!force && cached && cached.expiresAt > Date.now()) {
      const nextFingerprint = toolCatalogFingerprint(cached.tools);
      if (previousFingerprint && previousFingerprint !== nextFingerprint) {
        clearPluginMcpSessions(plugin.id);
      }
      plugin.tools = cached.tools;
      plugin.serverInstructions = String(cached.instructions || '').trim();
      plugin.availability = 'ready';
      return cached.tools;
    }
    try {
      const discovered = await listMcpTools(plugin, {
        authToken: authToken(plugin.auth, { mode: 'discovery' }),
        sessionScope: 'discovery',
        signal,
        requestTimeoutMs: discoveryTimeoutMs,
        timeoutCode: 'MCP_DISCOVERY_TIMEOUT',
        abortedCode: 'MCP_DISCOVERY_ABORTED',
      });
      const normalizedTools = pluginContract.normalizeMcpToolList(discovered.tools);
      const nextFingerprint = toolCatalogFingerprint(normalizedTools);
      const catalogChanged = Boolean(previousFingerprint) && previousFingerprint !== nextFingerprint;
      if (catalogChanged) clearPluginMcpSessions(plugin.id);
      plugin.serverInstructions = String(discovered.instructions || '').trim();
      plugin.tools = normalizedTools;
      plugin.availability = 'ready';
      plugin.lastDiscoveryErrorCode = '';
      if (force || catalogChanged) {
        discoveryCache.delete(cacheKey);
        if (cacheUsable() && typeof cache.delete === 'function') {
          try { await cache.delete(remoteKey); } catch {}
        }
      }
      discoveryCache.set(cacheKey, {
        tools: normalizedTools,
        instructions: plugin.serverInstructions,
        expiresAt: Date.now() + discoveryTtlMs,
      });
      if (discoveryTtlMs > 0 && cacheUsable()) {
        try {
          await cache.setJson(
            remoteKey,
            { version: 2, tools: normalizedTools, instructions: plugin.serverInstructions },
            Math.max(1, Math.ceil(discoveryTtlMs / 1000)),
          );
        } catch {}
      }
      return normalizedTools;
    } catch (error) {
      plugin.tools = [];
      plugin.serverInstructions = '';
      plugin.availability = 'unavailable';
      plugin.lastDiscoveryErrorCode = String(error?.code || 'MCP_DISCOVERY_FAILED');
      discoveryCache.delete(cacheKey);
      if (cacheUsable() && typeof cache.delete === 'function') {
        try { await cache.delete(remoteKey); } catch {}
      }
      throw error;
    }
  }

  async function ensureTools(options = {}) {
    if (configError) throw configError;
    const targets = currentConfig.plugins.filter(plugin => plugin.type === 'mcp' && plugin.enabled !== false);
    if (!targets.length) return publicPlugins();
    if (discoveryRefreshPromise) {
      await discoveryRefreshPromise;
      return publicPlugins();
    }
    discoveryRefreshPromise = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), discoveryRefreshTimeoutMs);
      let cursor = 0;
      const workers = Array.from({ length: Math.min(discoveryConcurrency, targets.length) }, async () => {
        while (cursor < targets.length) {
          const plugin = targets[cursor];
          cursor += 1;
          try {
            await discoverConnectionTools(plugin, { signal: controller.signal, force: options.force === true });
          } catch (error) {
            plugin.tools = [];
            plugin.availability = 'unavailable';
            plugin.lastDiscoveryErrorCode = String(error?.code || 'MCP_DISCOVERY_FAILED');
            discoveryCache.delete(plugin.connectionId || plugin.id);
          }
        }
      });
      try {
        await Promise.all(workers);
      } finally {
        clearTimeout(timer);
      }
    })();
    try {
      await discoveryRefreshPromise;
    } finally {
      discoveryRefreshPromise = null;
    }
    return publicPlugins();
  }

  async function publicPluginsForDisplay(options = {}) {
    await ensureTools({ force: options.force === true });
    return publicPlugins();
  }

  function mcpToolResult(result = {}) {
    if (!isPlainObject(result)) {
      throw pluginError('MCP 工具返回结果无效', 'MCP_RESPONSE_INVALID', 502);
    }
    if (result.content !== undefined && !Array.isArray(result.content)) {
      throw pluginError('MCP content 必须是数组', 'MCP_RESPONSE_INVALID', 502);
    }
    const content = Array.isArray(result.content) ? result.content : [];
    const texts = [];
    for (const item of content) {
      if (!isPlainObject(item) || typeof item.type !== 'string' || !item.type.trim()) {
        throw pluginError('MCP 工具返回了无效内容项', 'MCP_RESPONSE_INVALID', 502);
      }
      if (item.type === 'text') {
        if (typeof item.text !== 'string') throw pluginError('MCP 文本内容项缺少 text', 'MCP_RESPONSE_INVALID', 502);
        texts.push(item.text);
      }
    }
    if (texts.length) return normalizeResult(texts.join('\n'));
    if (result.structuredContent !== undefined) {
      if (!isPlainObject(result.structuredContent) && !Array.isArray(result.structuredContent)) {
        throw pluginError('MCP structuredContent 格式无效', 'MCP_RESPONSE_INVALID', 502);
      }
      return normalizeResult(result.structuredContent);
    }
    if (content.length) return normalizeResult({ content });
    throw pluginError('MCP 工具没有返回可用内容', 'MCP_RESPONSE_INVALID', 502);
  }

  function callAuthContext(plugin, context = {}) {
    const authType = String(plugin.auth?.type || '').trim();
    if (!['server', 'client', 'client-first', 'none'].includes(authType)) {
      throw pluginError('MCP 服务鉴权配置无效', 'PLUGIN_CONFIG_INVALID', 500);
    }
    if (authType === 'client') {
      const clientToken = normalizeTokenInput(context.clientToken);
      if (!clientToken || clientToken.length > 4096 || /\s/.test(clientToken)) {
        throw pluginError('请先在插件面板设置该 MCP 的用户 Token，再使用其工具。', 'PLUGIN_CLIENT_TOKEN_REQUIRED', 401);
      }
      return { authToken: clientToken, sessionScope: `user:${plugin.connectionId || plugin.id}` };
    }
    if (authType === 'client-first') {
      const rawClientToken = String(context.clientToken ?? '').trim();
      if (rawClientToken) {
        const clientToken = normalizeTokenInput(rawClientToken);
        if (!clientToken || clientToken.length > 4096 || /\s/.test(clientToken)) {
          throw pluginError('用户 Token 格式无效，请重新设置后重试', 'PLUGIN_CLIENT_TOKEN_INVALID', 400);
        }
        return { authToken: clientToken, sessionScope: `user:${plugin.connectionId || plugin.id}` };
      }
      return { authToken: authToken(plugin.auth), sessionScope: 'server' };
    }
    return { authToken: authToken(plugin.auth), sessionScope: 'server' };
  }

  async function callTool(toolId, args = {}, context = {}) {
    const [selected] = resolveSelectedTools([toolId]);
    if (!selected) throw pluginError('插件工具不存在或未启用', 'PLUGIN_TOOL_NOT_FOUND', 404);
    const authContext = callAuthContext(selected.plugin, context);
    const failure = pluginContract.validateArguments(args, selected.tool.inputSchema);
    if (failure) throw pluginError(failure, 'PLUGIN_ARGUMENT_INVALID', 400);
    const wait = supportsMcpWait(selected.tool) && Number.isSafeInteger(args.waitSeconds) && args.waitSeconds > 0
      ? args.waitSeconds : 0;
    // The server's blocking wait is not transport overhead. Neither the operator's cap
    // nor the remaining Agent budget may be extended by model-supplied arguments.
    const callMs = Math.min(selected.timeoutMs, timeoutMs + wait * 1000, context.timeoutMs ?? selected.timeoutMs);
    const deadline = Date.now() + callMs;
    return requestWithTimeout(async signal => {
      const session = await ensureMcpSession(selected.plugin, { ...authContext, signal });
      const maxWait = Math.max(0, Math.floor((deadline - Date.now() - MCP_WAIT_GRACE_MS) / 1000));
      const params = wait > maxWait ? { ...args, waitSeconds: maxWait } : args;
      if (params !== args && pluginContract.validateArguments(params, selected.tool.inputSchema)) {
        throw pluginError('剩余时间不足以完成工具等待', 'PLUGIN_TIMEOUT', 504);
      }
      const result = await mcpRpc(selected.plugin, 'tools/call', { name: selected.tool.name, arguments: params }, session);
      if (!isPlainObject(result)) throw pluginError('MCP 工具返回结果无效', 'MCP_RESPONSE_INVALID', 502);
      if (result.isError === true) {
        const upstreamMessage = mcpErrorResultMessage(result);
        throw pluginError(`MCP 插件 ${selected.plugin.label} 工具执行失败`, 'MCP_TOOL_ERROR', 502, {
          ...(upstreamMessage ? { upstreamMessage } : {}),
        });
      }
      return { pluginId: selected.plugin.id, toolName: selected.tool.name, content: mcpToolResult(result) };
    }, { timeoutMs: callMs, signal: context.signal });
  }

  function adminServers() {
    const raw = readRawConfig({ filePath: configPath, fsImpl: options.fsImpl });
    if (raw.error) throw raw.error;
    return raw.normalized.plugins.map(plugin => ({
      id: plugin.id,
      label: plugin.label,
      businessDescription: plugin.businessDescription || '',
      usageInstructions: plugin.usageInstructions || '',
      type: 'http',
      url: plugin.serverUrl,
      authMode: plugin.auth?.type || 'none',
      enabled: plugin.enabled !== false,
      toolsDefaultEnabled: plugin.toolsDefaultEnabled !== false,
      hasToken: !!plugin.auth && plugin.auth.type !== 'none',
      extraHeaderNames: Object.keys(plugin.extraHeaders || {}),
    }));
  }

  async function saveMcpServers(value = [], saveOptions = {}) {
    if (!Array.isArray(value)) throw adminValidationError('MCP 服务列表格式无效', 'MCP_SERVERS_INVALID');
    if (value.length > pluginContract.MAX_MCP_SERVERS) throw adminValidationError(`最多配置 ${pluginContract.MAX_MCP_SERVERS} 个 MCP 服务`, 'MCP_SERVERS_LIMIT');
    const raw = readRawConfig({ filePath: configPath, fsImpl: options.fsImpl });
    if (raw.error && saveOptions?.replaceInvalid !== true) throw raw.error;
    const existingPlugins = raw.error ? [] : raw.normalized.plugins;
    const existingById = new Map(existingPlugins.map(plugin => [plugin.id, plugin]));
    const seen = new Set();
    const mcpServers = {};
    for (const input of value) {
      if (!isPlainObject(input)) throw adminValidationError('MCP 服务配置必须是对象');
      const id = pluginContract.serverId(input.id);
      if (!id) throw adminValidationError('服务标识无效，请使用字母开头的 2-64 位小写字母、数字、- 或 _', 'MCP_SERVER_ID_INVALID');
      if (seen.has(id)) throw adminValidationError(`MCP 服务标识重复：${id}`, 'MCP_SERVER_ID_DUPLICATE');
      seen.add(id);
      const built = buildRawServer(input, existingById.get(id));
      mcpServers[built.id] = built.raw;
    }
    const nextConfig = {
      ...(isPlainObject(raw.config) && !raw.error ? raw.config : {}),
      mcpServers,
    };
    const normalized = pluginContract.normalizePluginConfig(nextConfig);
    if (!normalized) throw adminValidationError('MCP 配置校验失败，请检查各服务配置', 'MCP_CONFIG_INVALID');
    const cachePlugins = new Map();
    for (const plugin of [...currentConfig.plugins, ...normalized.plugins]) {
      if (plugin?.type === 'mcp') cachePlugins.set(plugin.id, plugin);
    }
    if (cacheUsable() && typeof cache.delete === 'function') {
      for (const plugin of cachePlugins.values()) {
        try { await cache.delete(discoveryCacheKey(plugin)); } catch {}
      }
    }
    writeRawConfig({ filePath: configPath, config: nextConfig, fsImpl: options.fsImpl });
    for (const plugin of normalized.plugins) {
      if (plugin.type === 'mcp') plugin.availability = 'unavailable';
    }
    currentConfig = normalized;
    currentWebSearchConfig = normalizeWebSearchConfig(nextConfig.webSearch);
    configError = null;
    discoveryCache.clear();
    discoveryRefreshPromise = null;
    mcpSessions.clear();
    refreshRoutingMetadataCache();
    return adminServers();
  }

  function webSearchConfig() {
    return { ...currentWebSearchConfig };
  }

  function publicWebSearchConfig() {
    return toPublicWebSearchConfig(currentWebSearchConfig);
  }

  function adminWebSearchConfig() {
    if (!configPath) return toAdminWebSearchConfig(currentWebSearchConfig);
    const raw = readRawConfig({ filePath: configPath, fsImpl: options.fsImpl });
    if (raw.error) throw raw.error;
    return toAdminWebSearchConfig(raw.config?.webSearch);
  }

  async function saveWebSearchConfig(input = {}) {
    const raw = readRawConfig({ filePath: configPath, fsImpl: options.fsImpl });
    if (raw.error) throw raw.error;
    const existing = normalizeWebSearchConfig(raw.config?.webSearch);
    const nextWebSearch = normalizeWebSearchConfigInput(input, existing);
    const nextConfig = {
      ...(isPlainObject(raw.config) ? raw.config : {}),
      mcpServers: isPlainObject(raw.config?.mcpServers) ? raw.config.mcpServers : {},
      webSearch: {
        baseUrl: nextWebSearch.baseUrl,
        apiKey: nextWebSearch.apiKey,
        model: nextWebSearch.model,
        enabledByDefault: nextWebSearch.enabledByDefault,
      },
    };
    const normalized = pluginContract.normalizePluginConfig(nextConfig);
    if (!normalized) throw adminValidationError('配置校验失败，请检查 MCP 配置', 'MCP_CONFIG_INVALID');
    writeRawConfig({
      filePath: configPath,
      config: nextConfig,
      fsImpl: options.fsImpl,
      missingMessage: '联网搜索配置保存路径未配置',
      missingCode: 'WEB_SEARCH_CONFIG_PATH_MISSING',
      writeMessage: '联网搜索配置保存失败，请检查服务端写入权限',
      writeCode: 'WEB_SEARCH_CONFIG_WRITE_FAILED',
    });
    currentWebSearchConfig = normalizeWebSearchConfig(nextWebSearch);
    currentConfig = normalized;
    configError = null;
    return toAdminWebSearchConfig(currentWebSearchConfig);
  }

  async function testMcpServer(input = {}) {
    const raw = readRawConfig({ filePath: configPath, fsImpl: options.fsImpl });
    const candidateId = pluginContract.serverId(input.id);
    const existing = raw.error ? null : raw.normalized.plugins.find(plugin => plugin.id === candidateId) || null;
    const built = buildRawServer(input, existing);
    const normalized = pluginContract.normalizePluginConfig({ mcpServers: { [built.id]: built.raw } });
    if (!normalized) throw adminValidationError('MCP 配置校验失败，请检查服务配置', 'MCP_CONFIG_INVALID');
    const plugin = normalized.plugins[0];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const discovered = await listMcpTools(plugin, {
        authToken: authToken(plugin.auth, { mode: 'discovery' }),
        sessionScope: 'admin-test',
        signal: controller.signal,
        requestTimeoutMs: discoveryTimeoutMs,
        timeoutCode: 'MCP_DISCOVERY_TIMEOUT',
        abortedCode: 'MCP_DISCOVERY_ABORTED',
      });
      const tools = pluginContract.normalizeMcpToolList(discovered.tools);
      const toolsDefaultEnabled = plugin.toolsDefaultEnabled !== false;
      return {
        connected: true,
        toolCount: tools.length,
        toolsDefaultEnabled,
        tools: tools.map(tool => ({
          name: tool.name,
          description: tool.description,
          risk: tool.risk,
          requiresApproval: tool.requiresApproval,
          defaultEnabled: toolsDefaultEnabled && tool.risk !== 'destructive',
        })),
      };
    } catch (error) {
      return { connected: false, ...mcpTestFailure(error) };
    } finally {
      clearTimeout(timer);
      for (const key of [...mcpSessions.keys()]) {
        if (key.startsWith(`${plugin.id}:admin-test:`)) mcpSessions.delete(key);
      }
    }
  }

  return Object.freeze({
    reload,
    publicPlugins,
    publicPluginsForDisplay,
    routingMetadata,
    ensureTools,
    normalizeClientTokens,
    chatTools,
    resolveSelectedTools,
    defaultSelectedToolIds,
    callTool,
    adminServers,
    saveMcpServers,
    testMcpServer,
    webSearchConfig,
    publicWebSearchConfig,
    adminWebSearchConfig,
    saveWebSearchConfig,
  });
}

module.exports = {
  createPluginService,
  readConfig,
  readRawConfig,
  normalizeResult,
  normalizeClientTokens,
  safeFetch,
};
