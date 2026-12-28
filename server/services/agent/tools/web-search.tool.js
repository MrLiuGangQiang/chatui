'use strict';

const contract = require('../../../../shared/agent-contract');
const { redactString } = require('../../../logging/logger');
const {
  createResponsesDriver,
  DEFAULT_UPSTREAM_TIMEOUT_MS,
} = require('../responses-driver.service');

const MAX_QUERY_CHARS = 4000;
const MAX_SOURCES = 40;
const MAX_ANSWER_CHARS = 64 * 1024;
const MAX_SOURCE_URL_CHARS = 2048;

const NON_RETRYABLE_CODES = new Set([
  'AGENT_CANCELLED',
  'JOB_CANCELLED',
  'JOB_STOPPED',
  'AGENT_RUN_TIMEOUT',
  'AGENT_RUN_INVALID',
  'AGENT_BASE_URL_REQUIRED',
  'AGENT_BASE_URL_INVALID',
  'AGENT_INVALID_TOOL_ARGUMENTS',
  'AGENT_UPSTREAM_AUTH_FAILED',
  'AGENT_UPSTREAM_RATE_LIMITED',
  'AGENT_UPSTREAM_TIMEOUT',
  'AGENT_UPSTREAM_FAILED',
  'AGENT_RESPONSE_TOO_LARGE',
  'AGENT_RESPONSE_INCOMPLETE',
  'AGENT_STREAM_INVALID_EVENT',
]);

const RETRYABLE_CODES = new Set([
  'AGENT_WEB_SEARCH_UNSUPPORTED',
  'AGENT_WEB_SEARCH_NO_RESULT',
  'AGENT_MODEL_TOOLS_UNSUPPORTED',
  'AGENT_MODEL_OUTPUT_INVALID',
  'AGENT_MODEL_FAILED',
]);

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value = '') {
  return String(value ?? '').trim();
}

function webSearchToolError(message, code = 'AGENT_WEB_SEARCH_FAILED', statusCode = 502, options = {}) {
  const error = new Error(String(message || '联网搜索失败'));
  error.code = String(code || 'AGENT_WEB_SEARCH_FAILED');
  error.statusCode = Number(statusCode) || 502;
  if (options.fatal === true) error.fatal = true;
  if (options.fatal === false) error.fatal = false;
  if (options.userMessage) error.userMessage = String(options.userMessage);
  if (options.toolMessage) error.toolMessage = String(options.toolMessage);
  if (options.toolTraceSummary) error.toolTraceSummary = String(options.toolTraceSummary);
  if (options.candidateFailure === true) error.webSearchCandidateFailed = true;
  if (options.upstreamStatus) error.upstreamStatus = Number(options.upstreamStatus) || 0;
  if (options.upstreamCode) error.upstreamCode = String(options.upstreamCode);
  if (options.upstreamMessage) error.upstreamMessage = String(options.upstreamMessage);
  if (options.cause) error.cause = options.cause;
  return error;
}

function abortError(message = '任务已停止') {
  const error = new Error(message);
  error.name = 'AbortError';
  error.code = 'AGENT_CANCELLED';
  error.statusCode = 499;
  error.cancelled = true;
  return error;
}

function isAbortLike(error, signal = null) {
  return !!signal?.aborted
    || error?.name === 'AbortError'
    || error?.cancelled === true
    || ['AGENT_CANCELLED', 'JOB_CANCELLED', 'JOB_STOPPED'].includes(String(error?.code || ''));
}

function invalidArgumentsError(message) {
  return webSearchToolError(message, 'AGENT_INVALID_TOOL_ARGUMENTS', 400, {
    fatal: false,
    toolMessage: message,
    toolTraceSummary: '联网搜索参数无效，已交回模型处理',
  });
}

function validateQuery(args = {}) {
  if (!isPlainObject(args)) {
    throw invalidArgumentsError('联网搜索参数格式无效，请使用 JSON 对象。');
  }
  const unknown = Object.keys(args).filter(key => key !== 'query');
  if (unknown.length) {
    throw invalidArgumentsError(`联网搜索不支持参数：${unknown.join('、')}`);
  }
  if (typeof args.query !== 'string' || !args.query.trim()) {
    throw invalidArgumentsError('缺少 query，联网搜索需要完整的查询问题。');
  }
  const query = args.query.trim();
  if (query.length > MAX_QUERY_CHARS) {
    throw invalidArgumentsError(`query 不能超过 ${MAX_QUERY_CHARS} 个字符。`);
  }
  return query;
}

function normalizeCandidate(plan = {}) {
  if (!isPlainObject(plan)) return null;
  const tools = (Array.isArray(plan.tools) ? plan.tools : [])
    .map(tool => (isPlainObject(tool) ? { ...tool } : null));
  if (!tools.length || tools.some(tool => !tool || !contract.isWebSearchProviderType(tool.type))) return null;
  const method = stringValue(plan.method) || contract.webSearchMethodForTools(tools);
  if (![contract.AGENT_WEB_SEARCH_METHODS.WEB_SEARCH, contract.AGENT_WEB_SEARCH_METHODS.DEEPSEEK_WEB].includes(method)) {
    return null;
  }
  return { method, tools };
}

function fallbackCandidatePlans(model = '') {
  return contract.webSearchProviderToolCandidates(model)
    .map(normalizeCandidate)
    .filter(Boolean);
}

async function resolveCandidatePlans({ capability = null, baseUrl = '', model = '' } = {}) {
  let resolved = null;
  if (capability && typeof capability.resolve === 'function') {
    try {
      resolved = await capability.resolve({ baseUrl, model });
    } catch {
      resolved = null;
    }
  }

  const sourceCandidates = Array.isArray(resolved?.candidates) && resolved.candidates.length
    ? resolved.candidates
    : contract.webSearchProviderToolCandidates(model);
  const candidates = [];
  const seen = new Set();
  for (const raw of sourceCandidates) {
    const candidate = normalizeCandidate(raw);
    if (!candidate || seen.has(candidate.method)) continue;
    seen.add(candidate.method);
    candidates.push(candidate);
  }
  for (const candidate of fallbackCandidatePlans(model)) {
    if (seen.has(candidate.method)) continue;
    seen.add(candidate.method);
    candidates.push(candidate);
  }
  if (!candidates.length) {
    return { key: '', cacheHit: false, plans: [] };
  }

  let resolvedMethod = stringValue(resolved?.method);
  if (!resolvedMethod && Array.isArray(resolved?.tools)) {
    resolvedMethod = contract.webSearchMethodForTools(resolved.tools);
  }
  const selected = candidates.find(candidate => candidate.method === resolvedMethod) || candidates[0];
  const plans = [
    selected,
    ...candidates.filter(candidate => candidate.method !== selected.method),
  ];
  return {
    key: stringValue(resolved?.key),
    cacheHit: resolved?.cacheHit === true && selected.method === resolvedMethod,
    plans,
  };
}

function normalizeSources(values = []) {
  const sources = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    if (!isPlainObject(value)) continue;
    const url = stringValue(value.url || value.link);
    if (!/^https?:\/\//i.test(url) || url.length > MAX_SOURCE_URL_CHARS || seen.has(url)) continue;
    seen.add(url);
    const title = (stringValue(value.title || value.name || value.site_name || value.domain) || url)
      .replace(/\s+/g, ' ')
      .slice(0, 240);
    sources.push({ url, title });
    if (sources.length >= MAX_SOURCES) break;
  }
  return sources;
}

function normalizeAnswer(value = '') {
  const answer = String(value ?? '').trim();
  return answer.length > MAX_ANSWER_CHARS ? `${answer.slice(0, MAX_ANSWER_CHARS)}…` : answer;
}

function isRetryableCandidateFailure(error = {}) {
  const code = String(error?.code || '');
  if (NON_RETRYABLE_CODES.has(code)) return false;
  if (error?.webSearchCandidateFailed === true) return true;
  return RETRYABLE_CODES.has(code);
}

function unsupportedError(cause = null) {
  return webSearchToolError(
    '当前联网搜索服务无法完成原生联网搜索。',
    'AGENT_WEB_SEARCH_UNSUPPORTED',
    400,
    {
      fatal: true,
      userMessage: '当前联网搜索服务或配置的搜索模型不支持可用的搜索方式，或搜索服务暂时不可用。请联系管理员检查搜索配置，或在工具面板关闭联网搜索后重试。',
      toolMessage: '当前联网搜索服务或配置的搜索模型不支持可用的搜索方式。',
      toolTraceSummary: '联网搜索方式不可用',
      cause,
    },
  );
}

function unconfiguredError() {
  return webSearchToolError(
    '联网搜索尚未在管理后台配置 API Key、Base URL 与模型名称。',
    'AGENT_WEB_SEARCH_UNCONFIGURED',
    400,
    {
      fatal: true,
      userMessage: '联网搜索尚未在管理后台配置，请联系管理员，或在工具面板关闭联网搜索后重试。',
      toolMessage: '联网搜索尚未配置。',
      toolTraceSummary: '联网搜索未配置',
    },
  );
}

function normalizeConfiguredSearch(value = {}) {
  if (!isPlainObject(value)) return null;
  const baseUrl = stringValue(value.baseUrl);
  const model = stringValue(value.model);
  const apiKey = stringValue(value.apiKey);
  if (!baseUrl || !model || !apiKey) return null;
  return {
    baseUrl,
    model,
    apiKey,
    configured: true,
  };
}

function mapToolError(error = {}) {
  if (isAbortLike(error)) return abortError();
  const code = String(error?.code || 'AGENT_WEB_SEARCH_FAILED');
  const statusCode = Number(error?.statusCode) || 502;
  const detail = stringValue(error?.message) || '联网搜索失败，请稍后重试。';
  if (code === 'AGENT_UPSTREAM_AUTH_FAILED' || code === 'AGENT_UPSTREAM_RATE_LIMITED'
    || statusCode === 401 || statusCode === 403 || statusCode === 429) {
    const mappedCode = code === 'AGENT_WEB_SEARCH_FAILED'
      ? (statusCode === 429 ? 'AGENT_UPSTREAM_RATE_LIMITED' : 'AGENT_UPSTREAM_AUTH_FAILED')
      : code;
    return webSearchToolError(detail, mappedCode, statusCode, {
      fatal: true,
      userMessage: detail,
      toolMessage: detail,
      toolTraceSummary: statusCode === 429 ? '联网搜索请求过于频繁' : '联网搜索鉴权失败',
      cause: error,
    });
  }
  return webSearchToolError(detail, code, statusCode, {
    fatal: false,
    toolMessage: `${detail} 请根据已有信息回答；如果无法核实，请明确告知用户联网搜索暂不可用，不要编造搜索结果或来源。`,
    toolTraceSummary: '联网搜索失败，已交回模型处理',
    cause: error,
  });
}

function buildSuccessResult({ query, answer, sources }) {
  const sourceCount = sources.length;
  const label = sourceCount > 0 ? `联网搜索（${sourceCount} 个来源）` : '联网搜索';
  const summary = sourceCount > 0 ? `已完成联网搜索，找到 ${sourceCount} 个来源` : '已完成联网搜索';
  return {
    content: JSON.stringify({
      ok: true,
      query,
      answer,
      sources,
      sourceCount,
    }),
    display: {
      capability: 'web_search',
      label,
      summary,
    },
  };
}

function createWebSearchToolAdapter({
  request = {},
  webSearchConfig = null,
  webSearchCapability = null,
  upstreamTimeoutMs = null,
  upstreamFetch = null,
  driverFactory = createResponsesDriver,
  errorLog = null,
  now = () => new Date(),
} = {}) {
  const configuredSearch = normalizeConfiguredSearch(webSearchConfig);
  let driver = null;

  function getDriver() {
    if (!configuredSearch) throw unconfiguredError();
    if (driver) return driver;
    const timeoutValue = Number(upstreamTimeoutMs);
    driver = driverFactory({
      baseUrl: configuredSearch.baseUrl,
      apiKey: configuredSearch.apiKey,
      extraHeaders: {},
      upstreamTimeoutMs: Number.isFinite(timeoutValue) && timeoutValue > 0 ? timeoutValue : DEFAULT_UPSTREAM_TIMEOUT_MS,
      upstreamFetch: upstreamFetch || undefined,
      errorLog,
      now,
    });
    if (!driver || typeof driver.searchWeb !== 'function' || typeof driver.searchDeepSeekWeb !== 'function') {
      throw webSearchToolError('联网搜索驱动初始化失败。', 'AGENT_WEB_SEARCH_FAILED', 500, {
        fatal: false,
        toolMessage: '联网搜索暂不可用，请根据已有信息回答。',
        toolTraceSummary: '联网搜索初始化失败',
      });
    }
    return driver;
  }

  function logCandidateFailure({ method = '', error = null } = {}) {
    if (!errorLog || typeof errorLog.log !== 'function') return;
    try {
      const upstreamStatus = Number(error?.upstreamStatus || 0);
      const statusCode = Number(error?.statusCode || 0);
      const upstreamCode = stringValue(error?.upstreamCode);
      const upstreamMessage = redactString(
        stringValue(error?.upstreamMessage || error?.message || ''),
      ).slice(0, 240);
      const parts = [
        'web search candidate failed',
        `method=${method || 'unknown'}`,
      ];
      if (upstreamStatus || statusCode) parts.push(`status=${upstreamStatus || statusCode}`);
      if (upstreamCode) parts.push(`code=${upstreamCode}`);
      if (upstreamMessage) parts.push(`message=${upstreamMessage}`);
      const diagnostic = new Error(parts.join(' '));
      diagnostic.name = 'WebSearchCandidateError';
      diagnostic.code = stringValue(error?.code || 'AGENT_WEB_SEARCH_FAILED');
      diagnostic.statusCode = upstreamStatus || statusCode;
      errorLog.log(diagnostic, {
        source: 'agent-web-search',
        stage: method || 'web_search',
      });
    } catch {}
  }

  async function rememberMethod(method = '') {
    if (!webSearchCapability || typeof webSearchCapability.remember !== 'function') return false;
    try {
      return await webSearchCapability.remember({
        baseUrl: configuredSearch?.baseUrl || '',
        model: configuredSearch?.model || '',
        method,
      });
    } catch {
      return false;
    }
  }

  async function forgetMethod() {
    if (!webSearchCapability || typeof webSearchCapability.forget !== 'function') return false;
    try {
      return await webSearchCapability.forget({
        baseUrl: configuredSearch?.baseUrl || '',
        model: configuredSearch?.model || '',
      });
    } catch {
      return false;
    }
  }

  function listTools() {
    if (request.capabilities?.webSearch !== true || !configuredSearch) return [];
    return [{
      name: contract.AGENT_TOOL_NAMES.webSearch,
      title: '联网搜索',
      description: '当用户需要查询最新、实时、公开新闻或外部事实时调用。把实体、时间范围、地区与限定条件合并为一个完整 query；同一任务只调用一次，不要拆成多次搜索，也不要用 MCP 的本地知识库或平台查询工具替代公共互联网搜索。',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_QUERY_CHARS,
            description: '完整、具体的联网搜索问题；包含实体、时间、地区和限定条件，不要拆分为多次查询',
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
      source: 'builtin',
      risk: 'read',
      effect: 'none',
      cachePolicy: 'never',
      timeoutMs: contract.AGENT_BUILTIN_TOOL_TIMEOUT_MS,
      outputBudgetBytes: contract.AGENT_TOOL_OUTPUT_BUDGET,
      toolName: contract.AGENT_TOOL_NAMES.webSearch,
      capability: 'web_search',
      stage: 'execute_capability',
    }];
  }

  async function execute({
    name = '',
    args = {},
    signal = null,
    onTextDelta = () => {},
    onReasoningDelta = () => {},
    onSources = () => {},
    onReset = () => {},
  } = {}) {
    if (name !== contract.AGENT_TOOL_NAMES.webSearch) {
      throw webSearchToolError('未知的联网搜索工具。', 'AGENT_TOOL_NOT_FOUND', 400, {
        fatal: true,
        userMessage: contract.AGENT_ERROR_MESSAGES.unavailableCapability,
      });
    }
    if (request.capabilities?.webSearch !== true) {
      throw webSearchToolError('联网搜索当前不可用。', 'AGENT_WEB_SEARCH_DISABLED', 400, {
        fatal: true,
        userMessage: '当前未启用联网搜索。',
      });
    }
    if (!configuredSearch) throw unconfiguredError();

    const emitText = typeof onTextDelta === 'function' ? onTextDelta : () => {};
    const emitReasoning = typeof onReasoningDelta === 'function' ? onReasoningDelta : () => {};
    const emitSources = typeof onSources === 'function' ? onSources : () => {};
    const resetLive = typeof onReset === 'function' ? onReset : () => {};
    const query = validateQuery(args);
    const resolved = await resolveCandidatePlans({
      capability: webSearchCapability,
      baseUrl: configuredSearch.baseUrl,
      model: configuredSearch.model,
    });
    if (!resolved.plans.length) throw unsupportedError();

    let lastError = null;
    for (let index = 0; index < resolved.plans.length; index += 1) {
      if (signal?.aborted) throw abortError();
      const plan = resolved.plans[index];
      if (index > 0) resetLive();
      const liveCallbacks = {
        onTextDelta: delta => {
          if (!signal?.aborted) emitText(delta);
        },
        onReasoningDelta: delta => {
          if (!signal?.aborted) emitReasoning(delta);
        },
        onSources: (added, all) => {
          if (signal?.aborted) return;
          const normalized = normalizeSources(Array.isArray(all) ? all : added);
          if (normalized.length) emitSources(normalized);
        },
      };
      try {
        const driver = getDriver();
        const result = plan.method === contract.AGENT_WEB_SEARCH_METHODS.DEEPSEEK_WEB
          ? await driver.searchDeepSeekWeb({
              request,
              model: configuredSearch.model,
              query,
              providerTools: plan.tools,
              signal,
              round: 1,
              ...liveCallbacks,
            })
          : await driver.searchWeb({
              request,
              model: configuredSearch.model,
              query,
              providerTools: plan.tools,
              signal,
              round: 1,
              ...liveCallbacks,
            });
        if (isAbortLike(null, signal)) throw abortError();
        const sources = normalizeSources(result?.sources);
        const searchCompleted = Array.isArray(result?.nativeTools)
          && result.nativeTools.some(tool => tool.phase === 'completed');
        if (!searchCompleted && !sources.length) {
          throw webSearchToolError(
            '模型没有执行原生联网搜索或未返回可核实结果。',
            'AGENT_WEB_SEARCH_NO_RESULT',
            502,
            { candidateFailure: true },
          );
        }
        const answer = normalizeAnswer(result?.text);
        if (!answer) {
          throw webSearchToolError(
            '联网搜索没有返回可读结果。',
            'AGENT_WEB_SEARCH_NO_RESULT',
            502,
            { candidateFailure: true },
          );
        }
        await rememberMethod(plan.method);
        return buildSuccessResult({ query, answer, sources });
      } catch (error) {
        if (isAbortLike(error, signal)) {
          resetLive();
          throw abortError();
        }
        lastError = error;
        logCandidateFailure({ method: plan.method, error });
        if (!isRetryableCandidateFailure(error)) {
          resetLive();
          throw mapToolError(error);
        }
        if (resolved.cacheHit && index === 0) await forgetMethod();
      }
    }

    resetLive();
    throw unsupportedError(lastError);
  }

  return Object.freeze({ listTools, execute });
}

module.exports = {
  MAX_QUERY_CHARS,
  MAX_SOURCES,
  validateQuery,
  createWebSearchToolAdapter,
};
