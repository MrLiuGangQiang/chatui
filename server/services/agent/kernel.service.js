'use strict';

const contract = require('../../../shared/agent-contract');

const MAX_TOOL_OUTPUT_BYTES = contract.AGENT_TOOL_OUTPUT_BUDGET;
const MAX_TOOL_RESULT_CONTEXT_BYTES = contract.AGENT_TOOL_RESULT_CONTEXT_BUDGET;
const MAX_TOOL_DEFINITION_BYTES = contract.AGENT_TOOL_DEFINITION_BUDGET;
const MAX_IDENTICAL_TOOL_CALLS = 2;
const MAX_UNCHANGED_TOOL_RESULTS = 2;
const AGENT_READY_TOOL_NAME = contract.AGENT_READY_TOOL_NAME || 'chatui_ready_to_answer';
const AGENT_READY_TOOL_DESCRIPTOR = Object.freeze({
  name: AGENT_READY_TOOL_NAME,
  title: '准备最终回答',
  description: '仅在已经收集到足够证据、准备直接向用户输出最终回答时调用。调用时不要附带正文；系统会在随后不提供工具的回答轮输出最终回答。',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
});

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function safeLimit(value, fallback, max) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.min(Math.max(1, Math.floor(number)), max);
}

function kernelError(message, code = 'AGENT_FAILED', statusCode = 502, options = {}) {
  const error = new Error(String(message || 'Agent run failed'));
  error.code = String(code || 'AGENT_FAILED');
  error.statusCode = Number(statusCode) || 502;
  if (options.cause) error.cause = options.cause;
  if (options.fatal === false) error.fatal = false;
  if (options.retryable === true) error.retryable = true;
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

function isAbortLike(error, signal) {
  return !!signal?.aborted
    || error?.name === 'AbortError'
    || error?.cancelled === true
    || ['AGENT_CANCELLED', 'JOB_CANCELLED', 'JOB_STOPPED'].includes(String(error?.code || ''));
}

function waitWithAbort(value, signal) {
  const promise = Promise.resolve(value);
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason || abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason || abortError());
    signal.addEventListener?.('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener?.('abort', onAbort));
  });
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function truncateUtf8Bytes(value = '', maxBytes = 0) {
  const text = String(value ?? '');
  const originalBytes = contract.utf8ByteLength(text);
  const limit = Math.max(0, Math.floor(Number(maxBytes) || 0));
  if (originalBytes <= limit) return { text, truncated: false, originalBytes, keptBytes: originalBytes };
  let keptBytes = 0;
  let result = '';
  for (const character of text) {
    const bytes = contract.utf8ByteLength(character);
    if (keptBytes + bytes > limit) break;
    result += character;
    keptBytes += bytes;
  }
  return { text: result, truncated: true, originalBytes, keptBytes };
}

function fitUtf8WithMarker(value = '', marker = '', maxBytes = MAX_TOOL_OUTPUT_BYTES) {
  const text = String(value ?? '');
  const suffix = String(marker ?? '');
  const suffixBytes = contract.utf8ByteLength(suffix);
  if (suffixBytes >= maxBytes) return truncateUtf8Bytes(suffix, maxBytes).text;
  const head = truncateUtf8Bytes(text, maxBytes - suffixBytes).text;
  return `${head}${suffix}`;
}

function parseToolArguments(value) {
  if (typeof value !== 'string') return { ok: false, value: {} };
  const raw = value.trim();
  if (!raw) return { ok: false, value: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) return { ok: false, value: {} };
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, value: {} };
  }
}

function toolOutputDigest(value = '') {
  const normalized = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized || ['{}', '[]', 'null', '\"\"'].includes(normalized)) return 'empty';
  let hash = 2166136261;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${normalized.length}:${(hash >>> 0).toString(16)}`;
}

function normalizeToolOutput(value, maxBytes = MAX_TOOL_OUTPUT_BYTES) {
  let output = '';
  if (typeof value === 'string') {
    if (!value.trim()) throw kernelError('工具返回了空内容。', 'AGENT_TOOL_RESULT_INVALID', 502);
    output = value;
  } else {
    if (value === undefined || value === null) {
      throw kernelError('工具返回了空内容。', 'AGENT_TOOL_RESULT_INVALID', 502);
    }
    try {
      output = JSON.stringify(value);
    } catch {
      throw kernelError('工具返回内容无法序列化。', 'AGENT_TOOL_RESULT_INVALID', 502);
    }
    if (typeof output !== 'string') {
      throw kernelError('工具返回内容无法序列化。', 'AGENT_TOOL_RESULT_INVALID', 502);
    }
  }
  const limit = Math.min(MAX_TOOL_OUTPUT_BYTES, Math.max(1, Math.floor(Number(maxBytes) || MAX_TOOL_OUTPUT_BYTES)));
  const originalBytes = contract.utf8ByteLength(output);
  if (originalBytes <= limit) return output;
  const marker = `\n[tool output truncated: original ${originalBytes} bytes, digest ${toolOutputDigest(output)}]`;
  return fitUtf8WithMarker(output, marker, limit);
}

function normalizeExecutionResult(result, maxOutputBytes = MAX_TOOL_OUTPUT_BYTES) {
  if (typeof result === 'string') {
    if (!result.trim()) throw kernelError('工具返回了空内容。', 'AGENT_TOOL_RESULT_INVALID', 502);
    return { content: normalizeToolOutput(result, maxOutputBytes), artifacts: [], display: null };
  }
  if (!isPlainObject(result)) {
    throw kernelError('工具返回结果格式无效。', 'AGENT_TOOL_RESULT_INVALID', 502);
  }
  const hasContent = Object.prototype.hasOwnProperty.call(result, 'content');
  const hasOutput = Object.prototype.hasOwnProperty.call(result, 'output');
  const hasValue = Object.prototype.hasOwnProperty.call(result, 'value');
  if (!hasContent && !hasOutput && !hasValue) {
    throw kernelError('工具返回结果缺少内容。', 'AGENT_TOOL_RESULT_INVALID', 502);
  }
  const rawContent = hasContent ? result.content : hasOutput ? result.output : result.value;
  if (rawContent === undefined || rawContent === null) {
    throw kernelError('工具返回了空内容。', 'AGENT_TOOL_RESULT_INVALID', 502);
  }
  if (typeof rawContent === 'string' && !rawContent.trim()) {
    throw kernelError('工具返回了空内容。', 'AGENT_TOOL_RESULT_INVALID', 502);
  }
  const artifacts = result.artifacts === undefined ? [] : result.artifacts;
  if (!Array.isArray(artifacts) || artifacts.some(item => !isPlainObject(item))) {
    throw kernelError('工具返回的工件格式无效。', 'AGENT_TOOL_RESULT_INVALID', 502);
  }
  const display = result.display === undefined || result.display === null ? null : result.display;
  if (display !== null && !isPlainObject(display)) {
    throw kernelError('工具返回的展示信息格式无效。', 'AGENT_TOOL_RESULT_INVALID', 502);
  }
  return {
    content: normalizeToolOutput(rawContent, maxOutputBytes),
    artifacts,
    display,
  };
}

function appendToolGuidance(output = '', guidance = '', maxBytes = MAX_TOOL_OUTPUT_BYTES) {
  const limit = Math.min(MAX_TOOL_OUTPUT_BYTES, Math.max(1, Math.floor(Number(maxBytes) || MAX_TOOL_OUTPUT_BYTES)));
  const note = String(guidance || '').trim();
  if (!note) return normalizeToolOutput(output, limit);
  const suffix = `\n\n【编排约束】${note}`;
  return normalizeToolOutput(fitUtf8WithMarker(String(output ?? '').trimEnd(), suffix, limit), limit);
}

function orchestratorToolFailure(code, message) {
  return normalizeToolOutput({ ok: false, error: { code, message } });
}

function safeToolFailure(error) {
  const code = String(error?.code || 'TOOL_EXECUTION_FAILED').trim().slice(0, 96) || 'TOOL_EXECUTION_FAILED';
  const message = String(
    error?.toolMessage
    || '工具调用失败，请根据现有信息继续处理或向用户说明。',
  ).trim().slice(0, 600);
  return normalizeToolOutput({ ok: false, error: { code, message } });
}

function compressedToolResultMarker(entry = {}) {
  return `[较早的工具结果已压缩：call_id=${String(entry.callId || '')}，原始 ${Number(entry.originalBytes) || 0} 字节，摘要 ${String(entry.digest || 'empty')}]`;
}

function createToolResultEntry({ callId, name, output }) {
  const content = normalizeToolOutput(output);
  return {
    callId: String(callId || ''),
    name: String(name || ''),
    output: content,
    originalBytes: contract.utf8ByteLength(content),
    digest: toolOutputDigest(content),
    compressed: false,
  };
}

function projectToolResultContext(entries = []) {
  const projected = entries.map(entry => ({
    ...entry,
    output: String(entry.output ?? ''),
    bytes: contract.utf8ByteLength(String(entry.output ?? '')),
  }));
  let totalBytes = projected.reduce((sum, entry) => sum + entry.bytes, 0);
  if (totalBytes <= MAX_TOOL_RESULT_CONTEXT_BYTES) {
    return projected.map(entry => ({ callId: entry.callId, name: entry.name, output: entry.output }));
  }
  for (let index = 0; index < projected.length - 1 && totalBytes > MAX_TOOL_RESULT_CONTEXT_BYTES; index += 1) {
    const entry = projected[index];
    if (entry.compressed) continue;
    const marker = compressedToolResultMarker(entry);
    const markerBytes = contract.utf8ByteLength(marker);
    if (markerBytes >= entry.bytes) continue;
    totalBytes -= entry.bytes - markerBytes;
    projected[index] = { ...entry, output: marker, bytes: markerBytes, compressed: true };
  }
  if (totalBytes > MAX_TOOL_RESULT_CONTEXT_BYTES) {
    throw kernelError(
      '累计工具输出超过 512 KiB 上限，已停止处理。请缩小查询范围后重试。',
      'AGENT_TOOL_RESULT_CONTEXT_BUDGET_EXCEEDED',
      502,
    );
  }
  return projected.map(entry => ({ callId: entry.callId, name: entry.name, output: entry.output }));
}

const FATAL_TOOL_CODES = new Set([
  'AGENT_ABORTED',
  'AGENT_CANCELLED',
  'JOB_CANCELLED',
  'JOB_STOPPED',
  'AGENT_TOOL_NOT_AUTHORIZED',
  'AGENT_TOOL_DESCRIPTOR_INVALID',
  'AGENT_TOOL_DUPLICATE',
  'AGENT_TOOL_RESULT_INVALID',
  'AGENT_TOOL_DEFINITION_BUDGET_EXCEEDED',
  'AGENT_TOOL_RESULT_CONTEXT_BUDGET_EXCEEDED',
  'AGENT_TOOL_LIMIT_EXCEEDED',
  'AGENT_RESOURCE_INVALID',
  'AGENT_IMAGE_MODEL_REQUIRED',
  'AGENT_IMAGES_DISABLED',
  'AGENT_MODE_FORBIDDEN',
  'AGENT_MODEL_OUTPUT_INVALID',
  'AGENT_RESPONSE_INCOMPLETE',
  'AGENT_STREAM_INVALID_EVENT',
  'PLUGIN_CLIENT_TOKEN_REQUIRED',
  'PLUGIN_AUTH_FAILED',
  'PLUGIN_TOOL_NOT_FOUND',
  'PLUGIN_TOOL_NOT_AUTHORIZED',
  'PLUGIN_SERVER_SELECTION_INVALID',
  'PLUGINS_UNAVAILABLE',
]);

function isFatalToolError(error) {
  if (!error) return false;
  if (error.fatal === true) return true;
  if (error.fatal === false) return false;
  if (FATAL_TOOL_CODES.has(String(error.code || ''))) return true;
  return Number(error.statusCode) === 401 || Number(error.statusCode) === 403;
}

function normalizeDescriptor(descriptor) {
  contract.assertAgentToolDescriptor(descriptor);
  const normalized = {
    ...descriptor,
    name: descriptor.name.trim(),
    title: descriptor.title.trim().slice(0, 120),
    description: descriptor.description.trim(),
    inputSchema: descriptor.inputSchema,
    source: descriptor.source,
    capability: descriptor.capability,
    stage: descriptor.stage,
    risk: descriptor.risk,
    effect: descriptor.effect,
    cachePolicy: descriptor.cachePolicy,
    timeoutMs: descriptor.timeoutMs,
    outputBudgetBytes: descriptor.outputBudgetBytes,
    toolName: descriptor.toolName.trim().slice(0, 120),
  };
  const serverName = typeof descriptor.serverName === 'string' ? descriptor.serverName.trim().slice(0, 120) : '';
  if (serverName) normalized.serverName = serverName;
  else delete normalized.serverName;
  if (descriptor.repeatPolicy) normalized.repeatPolicy = descriptor.repeatPolicy;
  else delete normalized.repeatPolicy;
  return normalized;
}

function normalizeRoundTools(roundTools = {}) {
  let listed = null;
  let providerList = [];
  if (Array.isArray(roundTools)) {
    listed = roundTools;
  } else if (isPlainObject(roundTools)) {
    if (!Array.isArray(roundTools.functionTools)) {
      throw kernelError('工具目录格式无效。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
    }
    if (roundTools.providerTools !== undefined && !Array.isArray(roundTools.providerTools)) {
      throw kernelError('原生工具目录格式无效。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
    }
    listed = roundTools.functionTools;
    providerList = Array.isArray(roundTools.providerTools) ? roundTools.providerTools : [];
  } else {
    throw kernelError('工具目录格式无效。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
  }

  const functionTools = listed.map(normalizeDescriptor);
  const names = new Set();
  for (const tool of functionTools) {
    if (names.has(tool.name)) {
      throw kernelError(`Agent 工具名称重复：${tool.name}`, 'AGENT_TOOL_DUPLICATE', 400);
    }
    names.add(tool.name);
  }
  const providerNames = new Set();
  const providerTools = providerList.map(tool => {
    if (!isPlainObject(tool) || String(tool.type || '') !== 'web_search') {
      throw kernelError('原生工具定义无效。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
    }
    if (providerNames.has(tool.type)) {
      throw kernelError('原生工具名称重复。', 'AGENT_TOOL_DUPLICATE', 400);
    }
    providerNames.add(tool.type);
    return { type: 'web_search' };
  });
  if (contract.responsesToolsByteLength(functionTools, providerTools) > MAX_TOOL_DEFINITION_BYTES) {
    throw kernelError(
      '本轮工具定义超过 512 KiB 上限，请减少启用工具或缩小 MCP 目录后重试。',
      'AGENT_TOOL_DEFINITION_BUDGET_EXCEEDED',
      400,
    );
  }
  return { functionTools, providerTools };
}

function nativeToolDisplay(nativeTool = {}) {
  if (nativeTool && nativeTool.type === 'web_search') {
    return { capability: 'web_search', label: '联网搜索', toolName: 'web_search', summary: '正在联网搜索' };
  }
  return null;
}

function createAgentKernelErrorFromTool(error, descriptor = {}) {
  if (error?.name === 'AbortError' || error?.cancelled === true) return error;
  const message = String(
    error?.userMessage
    || error?.toolMessage
    || error?.message
    || '能力调用失败，请稍后重试。',
  ).trim();
  const wrapped = kernelError(message, error?.code || 'AGENT_TOOL_FAILED', error?.statusCode || 502, { cause: error });
  wrapped.toolDescriptor = descriptor;
  return wrapped;
}

function kernelFailureSummary(error = {}) {
  const code = String(error?.code || '').trim();
  const mapped = {
    AGENT_RUN_TIMEOUT: '任务运行超过时限，已停止',
    AGENT_ROUNDS_EXCEEDED: '处理步骤过多，已停止',
    AGENT_TOOL_LIMIT_EXCEEDED: '能力调用次数超过上限，已停止',
    AGENT_TOOL_DEFINITION_BUDGET_EXCEEDED: '工具定义超过上限，已停止',
    AGENT_TOOL_RESULT_CONTEXT_BUDGET_EXCEEDED: '累计工具输出超过上限，已停止',
    AGENT_TOOL_RESULT_INVALID: '工具返回结果无效，已停止',
    AGENT_MODEL_OUTPUT_INVALID: 'AI 返回内容无效，已停止',
    AGENT_RESPONSE_INCOMPLETE: 'AI 回答未完成，已停止',
    AGENT_STREAM_INVALID_EVENT: '模型响应格式异常，已停止',
    AGENT_TOOL_NOT_FOUND: 'AI 尝试了当前不可用的能力，已停止',
    AGENT_INVALID_TOOL_ARGUMENTS: 'AI 返回的工具参数无效，已停止',
    AGENT_REPEATED_TOOL_CALL: 'AI 在重复调用同一能力，已停止',
  }[code];
  if (mapped) return mapped;
  return '任务失败，请稍后重试。';
}

async function runAgentKernel({
  request,
  driver,
  toolRuntime,
  signal = null,
  onEvent = () => {},
  onTrace = () => {},
  limits = {},
  now = () => Date.now(),
} = {}) {
  if (!request) throw new TypeError('request is required');
  if (!driver || typeof driver.createSession !== 'function') throw new TypeError('driver.createSession is required');
  if (!toolRuntime || typeof toolRuntime.listTools !== 'function' || typeof toolRuntime.execute !== 'function') {
    throw new TypeError('toolRuntime.listTools and toolRuntime.execute are required');
  }

  const maxModelRounds = safeLimit(limits.maxModelRounds, contract.AGENT_MAX_MODEL_ROUNDS, contract.AGENT_MAX_MODEL_ROUNDS);
  const maxToolActions = safeLimit(
    limits.maxToolActions ?? limits.maxToolCalls,
    contract.AGENT_MAX_TOOL_ACTIONS,
    contract.AGENT_MAX_TOOL_ACTIONS,
  );
  const requestedTimeout = Number(limits.runTimeoutMs);
  const runTimeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
    ? Math.min(Math.max(1, Math.floor(requestedTimeout)), contract.AGENT_RUN_TIMEOUT_MAX_MS)
    : contract.AGENT_RUN_TIMEOUT_DEFAULT_MS;
  const runDeadlineAt = Date.now() + runTimeoutMs;
  const runController = new AbortController();
  let timedOut = false;
  let timeoutError = null;
  const onExternalAbort = () => {
    if (!runController.signal.aborted) runController.abort(signal?.reason || abortError());
  };
  if (signal?.aborted) onExternalAbort();
  else signal?.addEventListener?.('abort', onExternalAbort, { once: true });
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    timeoutError = kernelError(
      '任务运行超过时限，已停止。请缩小问题范围后重试。',
      'AGENT_RUN_TIMEOUT',
      504,
    );
    if (!runController.signal.aborted) runController.abort(timeoutError);
  }, runTimeoutMs);
  const effectiveSignal = runController.signal;
  const throwIfStopped = () => {
    if (!effectiveSignal.aborted) return;
    if (timedOut) throw timeoutError || kernelError('任务运行超过时限，已停止。', 'AGENT_RUN_TIMEOUT', 504);
    throw abortError();
  };

  const artifacts = [];
  const callAttempts = new Map();
  const lastToolOutputs = new Map();
  const nativeSteps = new Map();
  const seenNativeToolIds = new Set();
  const toolResultHistory = [];
  let pendingRoundOutputs = null;
  const queueToolResult = (callId, name, output) => {
    const entry = createToolResultEntry({ callId, name, output });
    toolResultHistory.push(entry);
    if (!Array.isArray(pendingRoundOutputs)) pendingRoundOutputs = [];
    pendingRoundOutputs.push({ callId: entry.callId, name: entry.name, output: entry.output });
  };
  const usedStepIds = new Set();
  let trace = contract.createAgentTrace({ title: '正在处理你的请求' });
  let modelRounds = 0;
  let toolCalls = 0;
  let usage = {};
  let session = null;
  let activeStepId = '';
  let understandingCompleted = false;
  let hasToolActivity = false;
  let forceFinalAnswer = false;
  let lastActionToolName = '';
  let finalReplyText = '';
  let roundTextEmitted = false;
  let roundEmittedText = '';
  let webSearchOfferedThisRound = false;
  let roundOfferedTools = false;
  let processHistoryText = '';
  let roundCommentaryText = '';
  const maxProcessText = Math.max(1, Number(contract.AGENT_MAX_TRACE_PROGRESS_TEXT) || 16 * 1024);
  const clipProcessText = value => {
    const raw = String(value || '');
    return raw.length > maxProcessText ? raw.slice(-maxProcessText) : raw;
  };
  const appendProcessSegment = (base, addition) => {
    if (!addition) return clipProcessText(base);
    if (!base) return clipProcessText(addition);
    if (/\s$/.test(base) || /^\s/.test(addition)) return clipProcessText(base + addition);
    return clipProcessText(`${base}\n${addition}`);
  };

  const emit = event => {
    const normalized = contract.makeAgentEvent(event);
    if (!normalized) return normalized;
    try { onEvent(normalized); } catch {}
    return normalized;
  };
  const emitTextDelta = delta => {
    const value = String(delta || '');
    if (!value) return;
    const event = emit({ type: 'text_delta', delta: value });
    if (!event?.delta) return;
    roundTextEmitted = true;
    roundEmittedText += event.delta;
  };
  const publishTrace = () => {
    trace = { ...trace, updatedAt: now() };
    try { onTrace(contract.normalizeTrace(trace)); } catch {}
  };
  const visibleProcessText = () => appendProcessSegment(
    processHistoryText,
    clipProcessText(roundCommentaryText),
  );
  const publishProcessProgress = () => {
    trace = { ...trace, progressText: visibleProcessText() };
    publishTrace();
  };
  const commitRoundCommentary = () => {
    if (!roundCommentaryText) return false;
    processHistoryText = appendProcessSegment(processHistoryText, roundCommentaryText);
    roundCommentaryText = '';
    publishProcessProgress();
    return true;
  };
  const upsertStep = step => {
    trace = contract.upsertAgentTraceStep(trace, step);
  };
  const findStep = id => (trace.steps || []).find(step => step && step.id === id) || null;
  const startStep = (id, step) => {
    activeStepId = id;
    upsertStep({ id, ...step, status: 'running' });
    publishTrace();
    emit({ type: 'stage', stage: step.stage, capability: step.capability || '', label: step.label || '', summary: step.summary, status: 'running' });
  };
  const completeStep = (id, summary = '') => {
    if (!id) return;
    const current = findStep(id);
    if (!current) return;
    upsertStep({
      ...current,
      status: 'completed',
      ...(summary ? { summary } : {}),
    });
    if (activeStepId === id) activeStepId = '';
    publishTrace();
  };
  const completeUnderstanding = () => {
    if (understandingCompleted) return;
    understandingCompleted = true;
    completeStep('stage-understand', '已完成理解');
  };
  const failActiveStep = () => {
    if (!activeStepId) return;
    const current = findStep(activeStepId);
    activeStepId = '';
    if (!current) return;
    upsertStep({ ...current, status: 'failed' });
    publishTrace();
  };
  const failTrace = (status = 'failed') => {
    trace = contract.normalizeTrace({ ...trace, status });
    publishTrace();
  };
  const invalidateReadCachesAfterMutation = item => {
    if (!item || item.descriptor?.effect !== 'state_change') return;
    for (const record of callAttempts.values()) {
      if (record.succeeded && record.cachePolicy === 'reuse') record.stale = true;
    }
    lastToolOutputs.clear();
    lastActionToolName = '';
  };
  const reserveToolStepId = callId => {
    const raw = String(callId || 'call').trim() || 'call';
    const base = `tool-${raw}`.slice(0, 64);
    let candidate = base;
    let counter = 2;
    while (usedStepIds.has(candidate) || findStep(candidate)) {
      const suffix = `-${counter}`;
      candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
      counter += 1;
    }
    usedStepIds.add(candidate);
    return candidate;
  };

  const handleNativeTool = nativeTool => {
    const display = nativeToolDisplay(nativeTool);
    if (!display) throw kernelError('模型返回的原生工具结构无效，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
    if (!webSearchOfferedThisRound) {
      throw kernelError('模型返回了当前轮未提供的原生工具，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
    }
    const rawId = typeof nativeTool.id === 'string' ? nativeTool.id.trim() : '';
    if (!rawId || rawId.length > 128) throw kernelError('模型返回的原生工具缺少标识，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
    const id = `native-${rawId}`;
    const phase = typeof nativeTool.phase === 'string' ? nativeTool.phase.trim() : '';
    if (!['running', 'completed', 'failed'].includes(phase)) {
      throw kernelError('模型返回的原生工具状态无效，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
    }
    const status = phase;
    const existing = nativeSteps.get(id);
    if (existing && existing.status === status) return;
    nativeSteps.set(id, { status });
    const summary = status === 'completed' ? '联网搜索完成' : status === 'failed' ? '联网搜索失败' : '正在联网搜索';
    upsertStep({
      id,
      stage: 'execute_capability',
      status,
      capability: display.capability,
      label: display.label,
      ...(display.serverName ? { serverName: display.serverName } : {}),
      ...(display.toolName ? { toolName: display.toolName } : {}),
      summary,
    });
    publishTrace();
    const eventMeta = {
      ...(display.serverName ? { serverName: display.serverName } : {}),
      ...(display.toolName ? { toolName: display.toolName } : {}),
    };
    if (status === 'completed') emit({ type: 'tool_finished', callId: id, capability: display.capability, label: display.label, ...eventMeta, summary, status });
    else if (status === 'failed') emit({ type: 'tool_failed', callId: id, capability: display.capability, label: display.label, ...eventMeta, summary, status });
    else emit({ type: 'tool_started', callId: id, capability: display.capability, label: display.label, ...eventMeta, summary, status });
  };

  const finishReply = result => {
    const confirmedFinalText = String(result.text || '');
    if (!roundTextEmitted && confirmedFinalText.trim()) {
      emitTextDelta(confirmedFinalText);
    }
    if (!roundEmittedText.trim() && !artifacts.length) {
      throw kernelError(
        'AI 没有返回有效回答，请重试；如果反复失败，请切换模型。',
        'AGENT_MODEL_OUTPUT_INVALID',
        502,
      );
    }
    finalReplyText += roundEmittedText;
    const reasoning = result.reasoning || '';
    if (!result.streamedReasoning && reasoning) emit({ type: 'reasoning_delta', delta: reasoning });
    completeUnderstanding();
    if (hasToolActivity) {
      upsertStep({
        id: 'stage-compose',
        stage: 'compose',
        status: 'completed',
        summary: '已完成整理',
      });
    }
    trace = contract.normalizeTrace({ ...trace, status: 'ready', updatedAt: now() });
    publishTrace();
    const finalResult = {
      status: 'done',
      text: finalReplyText,
      reasoning,
      artifacts,
      trace: contract.normalizeTrace(trace),
      usage,
      rounds: modelRounds,
      toolCalls,
    };
    emit({ type: 'completed', summary: '处理完成', status: 'completed' });
    return finalResult;
  };

  session = driver.createSession({
    request,
    signal: effectiveSignal,
    onTextDelta: (delta, meta = {}) => {
      if (!delta) return;
      const value = String(delta);
      const phase = String(meta?.phase || '').trim().toLowerCase();
      if (phase === 'commentary') {
        roundCommentaryText = clipProcessText(`${roundCommentaryText}${value}`);
        publishProcessProgress();
        return;
      }
      if (forceFinalAnswer || !roundOfferedTools || phase === 'final_answer') {
        emitTextDelta(value);
        return;
      }
      // Unphased text in a tool-capable round may precede a function call.
      // Keep it in the process card; only the dedicated final round can
      // stream into the message body.
      roundCommentaryText = clipProcessText(`${roundCommentaryText}${value}`);
      publishProcessProgress();
    },
    onReasoningDelta: delta => {
      if (!delta) return;
      emit({ type: 'reasoning_delta', delta: String(delta) });
    },
    onNativeTool: handleNativeTool,
  });

  try {
    throwIfStopped();
    startStep('stage-understand', {
      stage: 'understand',
      summary: '理解你的需求',
      status: 'running',
    });

    for (let round = 1; round <= maxModelRounds; round += 1) {
      throwIfStopped();
      modelRounds = round;
      roundTextEmitted = false;
      roundEmittedText = '';
      roundCommentaryText = '';
      roundOfferedTools = false;
      const listedTools = forceFinalAnswer
        ? { functionTools: [], providerTools: [] }
        : await waitWithAbort(toolRuntime.listTools({ request, round }), effectiveSignal);
      throwIfStopped();
      const roundTools = forceFinalAnswer
        ? { functionTools: [], providerTools: [] }
        : normalizeRoundTools(listedTools);
      if (!forceFinalAnswer && roundTools.functionTools.some(tool => tool.name === AGENT_READY_TOOL_NAME)) {
        throw kernelError(`Agent 工具名称重复：${AGENT_READY_TOOL_NAME}`, 'AGENT_TOOL_DUPLICATE', 400);
      }
      webSearchOfferedThisRound = !forceFinalAnswer
        && roundTools.providerTools.some(tool => tool && tool.type === 'web_search');
      roundOfferedTools = !forceFinalAnswer
        && (roundTools.functionTools.length > 0 || roundTools.providerTools.length > 0);
      const offeredFunctionTools = roundOfferedTools
        ? [...roundTools.functionTools, AGENT_READY_TOOL_DESCRIPTOR]
        : [];
      const functionOutputs = Array.isArray(pendingRoundOutputs) ? pendingRoundOutputs : null;
      const historyOutputs = toolResultHistory.length
        ? projectToolResultContext(toolResultHistory)
        : null;
      pendingRoundOutputs = [];
      const runSessionTurn = requireToolCall => waitWithAbort(session.runTurn({
        round,
        tools: offeredFunctionTools,
        providerTools: forceFinalAnswer ? [] : roundTools.providerTools,
        functionOutputs,
        historyOutputs,
        signal: effectiveSignal,
        finalize: forceFinalAnswer,
        requireToolCall,
        allowEmptyText: artifacts.length > 0,
      }), effectiveSignal);
      let result;
      try {
        result = await runSessionTurn(roundOfferedTools);
      } catch (error) {
        throwIfStopped();
        if (error?.code === 'AGENT_TOOL_CHOICE_UNSUPPORTED'
          && roundOfferedTools
          && !roundTextEmitted
          && !roundCommentaryText) {
          try {
            result = await runSessionTurn(false);
          } catch (retryError) {
            throwIfStopped();
            throw retryError;
          }
        } else {
          throw error;
        }
      }
      throwIfStopped();

      if (!isPlainObject(result)) {
        throw kernelError('模型返回结构无效，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
      }
      if (typeof result.text !== 'string') {
        throw kernelError('模型没有返回有效文本，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
      }
      if (result.reasoning !== undefined && typeof result.reasoning !== 'string') {
        throw kernelError('模型返回结构无效，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
      }
      if (result.usage !== undefined && !isPlainObject(result.usage)) {
        throw kernelError('模型返回结构无效，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
      }
      if (!Array.isArray(result.functionCalls)) {
        throw kernelError('模型返回结构无效，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
      }
      const seenCallIds = new Set();
      const functionCalls = result.functionCalls.map(call => {
        if (!isPlainObject(call)) {
          throw kernelError('模型返回了无效的工具调用，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
        }
        const callId = typeof call.callId === 'string' ? call.callId.trim() : '';
        const name = typeof call.name === 'string' ? call.name.trim() : '';
        if (!callId || callId.length > 256 || seenCallIds.has(callId)) {
          throw kernelError('模型返回了无效的工具调用，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
        }
        if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) || typeof call.arguments !== 'string') {
          throw kernelError('模型返回了无效的工具调用，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
        }
        seenCallIds.add(callId);
        return { callId, name, arguments: call.arguments };
      });
      const readyCalls = roundOfferedTools
        ? functionCalls.filter(call => call.name === AGENT_READY_TOOL_NAME)
        : [];
      const realFunctionCalls = roundOfferedTools
        ? functionCalls.filter(call => call.name !== AGENT_READY_TOOL_NAME)
        : functionCalls;
      for (const call of readyCalls) {
        if (!parseToolArguments(call.arguments).ok) {
          throw kernelError(contract.AGENT_ERROR_MESSAGES.misunderstood, 'AGENT_INVALID_TOOL_ARGUMENTS', 400);
        }
      }

      if (result.nativeTools !== undefined && !Array.isArray(result.nativeTools)) {
        throw kernelError('模型返回的原生工具结构无效，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
      }
      const nativeTools = Array.isArray(result.nativeTools) ? result.nativeTools : [];
      for (const nativeTool of nativeTools) {
        if (!isPlainObject(nativeTool)) {
          throw kernelError('模型返回的原生工具结构无效，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
        }
        const nativeId = typeof nativeTool.id === 'string' ? nativeTool.id.trim() : '';
        const nativeType = typeof nativeTool.type === 'string' ? nativeTool.type.trim() : '';
        const nativePhase = typeof nativeTool.phase === 'string' ? nativeTool.phase.trim() : '';
        if (!nativeId || nativeId.length > 128 || !nativeToolDisplay({ type: nativeType })
          || !['running', 'completed', 'failed'].includes(nativePhase)) {
          throw kernelError('模型返回的原生工具结构无效，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
        }
        if (!webSearchOfferedThisRound) {
          throw kernelError('模型返回了当前轮未提供的原生工具，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
        }
        if (!seenNativeToolIds.has(nativeId)) {
          if (toolCalls >= maxToolActions) {
            throw kernelError('能力调用次数过多，已停止。请缩小问题范围后重试。', 'AGENT_TOOL_LIMIT_EXCEEDED', 502);
          }
          toolCalls += 1;
          seenNativeToolIds.add(nativeId);
        }
        handleNativeTool({ ...nativeTool, id: nativeId, type: nativeType, phase: nativePhase });
      }
      if (result.usage && typeof result.usage === 'object') usage = { ...usage, ...result.usage };

      if (forceFinalAnswer) {
        commitRoundCommentary();
        if (functionCalls.length) {
          throw kernelError(
            contract.AGENT_ERROR_MESSAGES.repeatedToolCall,
            'AGENT_REPEATED_TOOL_CALL',
            502,
          );
        }
        return finishReply(result);
      }

      if (roundOfferedTools && readyCalls.length && !realFunctionCalls.length) {
        if (roundTextEmitted) {
          throw kernelError('AI 同时返回了最终回答和工具调用，无法安全继续，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
        }
        const roundProcessText = roundCommentaryText;
        commitRoundCommentary();
        if (!result.streamedText && String(result.text || '').trim()
          && !roundProcessText.includes(String(result.text).trim())) {
          processHistoryText = appendProcessSegment(processHistoryText, result.text);
          publishProcessProgress();
        }
        if (round >= maxModelRounds) {
          throw kernelError('处理步骤过多，已停止。请缩小问题范围后重试。', 'AGENT_ROUNDS_EXCEEDED', 502);
        }
        completeUnderstanding();
        forceFinalAnswer = true;
        continue;
      }

      if (roundOfferedTools && !realFunctionCalls.length) {
        if (roundTextEmitted) {
          commitRoundCommentary();
          return finishReply(result);
        }
        const hadProcessDelta = Boolean(roundCommentaryText) || result.streamedText === true;
        if (hadProcessDelta) {
          const roundProcessText = roundCommentaryText;
          commitRoundCommentary();
          if (!result.streamedText && String(result.text || '').trim()
            && !roundProcessText.includes(String(result.text).trim())) {
            processHistoryText = appendProcessSegment(processHistoryText, result.text);
            publishProcessProgress();
          }
          if (round >= maxModelRounds) {
            throw kernelError('处理步骤过多，已停止。请缩小问题范围后重试。', 'AGENT_ROUNDS_EXCEEDED', 502);
          }
          completeUnderstanding();
          forceFinalAnswer = true;
          continue;
        }
        commitRoundCommentary();
        return finishReply(result);
      }

      if (!roundOfferedTools && !functionCalls.length) {
        commitRoundCommentary();
        return finishReply(result);
      }

      const roundProcessText = roundCommentaryText;
      processHistoryText = appendProcessSegment(processHistoryText, roundProcessText);
      const roundText = String(result.text || '');
      const committedNonStreamingProcessText = !result.streamedText
        && Boolean(roundText.trim())
        && !roundProcessText.includes(roundText.trim());
      if (committedNonStreamingProcessText) {
        processHistoryText = appendProcessSegment(processHistoryText, roundText);
      }
      roundCommentaryText = '';
      if (roundProcessText || committedNonStreamingProcessText) publishProcessProgress();

      if (roundTextEmitted) {
        throw kernelError('AI 同时返回了最终回答和工具调用，无法安全继续，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
      }

      if (round >= maxModelRounds) {
        throw kernelError('处理步骤过多，已停止。请缩小问题范围后重试。', 'AGENT_ROUNDS_EXCEEDED', 502);
      }

      completeUnderstanding();

      hasToolActivity = true;
      const toolMap = new Map(roundTools.functionTools.map(tool => [tool.name, tool]));
      const preparedCalls = realFunctionCalls.map((call, index) => {
        const name = String(call.name || '').trim();
        const callId = String(call.callId || '').trim().slice(0, 128);
        const descriptor = toolMap.get(name);
        if (!descriptor) {
          throw kernelError(contract.AGENT_ERROR_MESSAGES.misunderstood, 'AGENT_TOOL_NOT_FOUND', 400);
        }
        const parsed = parseToolArguments(call.arguments);
        if (!parsed.ok) {
          throw kernelError(contract.AGENT_ERROR_MESSAGES.misunderstood, 'AGENT_INVALID_TOOL_ARGUMENTS', 400);
        }
        const args = parsed.value;
        return {
          call,
          index,
          name,
          callId,
          descriptor,
          args,
          duplicateKey: `${name}:${stableStringify(args)}`,
          stepId: reserveToolStepId(callId),
          title: descriptor.title,
          stage: descriptor.stage,
          capability: descriptor.capability,
          serverName: descriptor.serverName || '',
          toolName: descriptor.toolName,
          polling: descriptor.repeatPolicy === 'polling',
          outputBudgetBytes: Math.min(MAX_TOOL_OUTPUT_BYTES, descriptor.outputBudgetBytes),
        };
      });

      let stopRoundCalls = false;
      let roundBlockedForFinalize = false;
      let stopReason = '';

      for (const item of preparedCalls) {
        throwIfStopped();

        if (stopRoundCalls) {
          queueToolResult(
            item.callId,
            item.name,
            orchestratorToolFailure(
              'AGENT_TOOL_LOOP_STOPPED',
              stopReason || '已停止继续重复调用同一能力，请基于已有结果直接回答。',
            ),
          );
          continue;
        }

        const previousAttempt = callAttempts.get(item.duplicateKey) || null;
        const attempt = previousAttempt || {
          count: 0,
          firstRound: round,
          succeeded: false,
          stale: false,
          risk: item.descriptor.risk,
          effect: item.descriptor.effect,
          cachePolicy: item.descriptor.cachePolicy,
          cachedContent: '',
          duplicateCount: 0,
        };
        attempt.count += 1;
        callAttempts.set(item.duplicateKey, attempt);

        if (!item.polling && previousAttempt && item.descriptor.cachePolicy === 'never') {
          const reason = '该状态变更或外部能力已经调用过，不能自动重复相同调用。请基于已有结果回答，或调整参数后再尝试。';
          queueToolResult(
            item.callId,
            item.name,
            orchestratorToolFailure('AGENT_REPEATED_TOOL_CALL', reason),
          );
          stopRoundCalls = true;
          roundBlockedForFinalize = true;
          stopReason = reason;
          continue;
        }

        if (!item.polling && previousAttempt?.succeeded && !previousAttempt.stale) {
          attempt.duplicateCount += 1;
          const repeatedAcrossRounds = round > previousAttempt.firstRound;
          const repeatedTooMany = attempt.duplicateCount > 1;
          const content = appendToolGuidance(
            previousAttempt.cachedContent,
            '相同工具与参数的结果已经返回，请直接使用已有结果，不要再次调用相同工具。',
            item.outputBudgetBytes,
          );
          queueToolResult(item.callId, item.name, content);
          const selectorStep = item.stage === 'select_capability';
          if (repeatedTooMany || (repeatedAcrossRounds && !selectorStep)) {
            stopRoundCalls = true;
            roundBlockedForFinalize = true;
            stopReason = '相同的工具调用已重复出现，已停止继续调用。请基于已有结果直接回答；若仍无法确定，请说明缺少的条件。';
          }
          continue;
        }

        if (previousAttempt && !previousAttempt.succeeded && attempt.count > MAX_IDENTICAL_TOOL_CALLS) {
          queueToolResult(
            item.callId,
            item.name,
            orchestratorToolFailure(
              'AGENT_TOOL_LOOP_STOPPED',
              '相同工具调用已多次失败，已停止继续重试。请基于已有信息直接回答；若仍无法确定，请说明缺少的条件。',
            ),
          );
          stopRoundCalls = true;
          roundBlockedForFinalize = true;
          stopReason = '相同工具调用已多次失败，已停止继续重试。请基于已有信息直接回答；若仍无法确定，请说明缺少的条件。';
          continue;
        }

        const previousOutput = lastToolOutputs.get(item.name);
        if (previousOutput && lastActionToolName === item.name && previousOutput.unchangedCount >= MAX_UNCHANGED_TOOL_RESULTS) {
          queueToolResult(
            item.callId,
            item.name,
            orchestratorToolFailure(
              'AGENT_TOOL_NO_PROGRESS',
              '该能力连续返回相同结果，继续调用无法获得新证据。请直接基于已有结果回答；若仍无法确定，请说明缺少的条件。',
            ),
          );
          stopRoundCalls = true;
          roundBlockedForFinalize = true;
          stopReason = '该能力连续返回相同结果，已停止继续调用。请基于已有结果直接回答；若仍无法确定，请说明缺少的条件。';
          continue;
        }

        if (toolCalls >= maxToolActions) {
          throw kernelError('能力调用次数过多，已停止。请缩小问题范围后重试。', 'AGENT_TOOL_LIMIT_EXCEEDED', 502);
        }

        toolCalls += 1;
        const runningSummary = `正在调用能力：${item.title}`;
        upsertStep({
          id: item.stepId,
          stage: item.stage,
          status: 'running',
          capability: item.capability,
          label: item.title,
          ...(item.serverName ? { serverName: item.serverName } : {}),
          ...(item.toolName ? { toolName: item.toolName } : {}),
          summary: runningSummary,
        });
        publishTrace();
        emit({
          type: 'tool_started',
          callId: item.callId,
          capability: item.capability,
          label: item.title,
          ...(item.serverName ? { serverName: item.serverName } : {}),
          ...(item.toolName ? { toolName: item.toolName } : {}),
          summary: runningSummary,
          status: 'running',
        });

        const remainingRunMs = runDeadlineAt - Date.now();
        if (remainingRunMs <= 0) {
          timedOut = true;
          timeoutError = timeoutError || kernelError('任务运行超过时限，已停止。请缩小问题范围后重试。', 'AGENT_RUN_TIMEOUT', 504);
          if (!runController.signal.aborted) runController.abort(timeoutError);
          throwIfStopped();
        }
        const toolTimeoutMs = Math.max(1, Math.min(item.descriptor.timeoutMs, remainingRunMs));
        const toolController = new AbortController();
        let toolTimeoutError = null;
        const onRunAbort = () => {
          if (!toolController.signal.aborted) toolController.abort(effectiveSignal.reason || abortError());
        };
        if (effectiveSignal.aborted) onRunAbort();
        else effectiveSignal.addEventListener('abort', onRunAbort, { once: true });
        const toolTimer = setTimeout(() => {
          toolTimeoutError = kernelError('能力调用超时，已停止本次能力调用。', 'AGENT_TOOL_TIMEOUT', 504, { fatal: false });
          toolTimeoutError.toolMessage = '该能力调用超时，请缩小查询范围或稍后重试。';
          toolTimeoutError.toolTraceSummary = '能力调用超时，已交回模型处理';
          if (!toolController.signal.aborted) toolController.abort(toolTimeoutError);
        }, Math.floor(toolTimeoutMs));
        try {
          let execution;
          try {
            execution = await waitWithAbort(toolRuntime.execute({
              callId: item.callId,
              name: item.name,
              args: item.args,
              descriptor: item.descriptor,
              request,
              signal: toolController.signal,
              timeoutMs: toolTimeoutMs,
              round,
              artifacts,
            }), toolController.signal);
          } catch (error) {
            if (toolTimeoutError && !effectiveSignal.aborted) throw toolTimeoutError;
            throw error;
          } finally {
            clearTimeout(toolTimer);
            effectiveSignal.removeEventListener('abort', onRunAbort);
          }
          const normalized = normalizeExecutionResult(execution, item.outputBudgetBytes);
          if (normalized.artifacts.length) artifacts.push(...normalized.artifacts);
          const display = normalized.display || {};
          const finishedLabel = String(display.label || item.title).trim().slice(0, 120) || item.title;
          const finishedSummary = String(display.summary || `已完成能力调用：${finishedLabel}`).trim().slice(0, 240);
          const finishedCapability = String(display.capability || item.capability).trim() || item.capability;
          const finishedServerName = String(display.serverName || item.serverName || '').trim().slice(0, 120);
          const finishedToolName = String(display.toolName || item.toolName || '').trim().slice(0, 120);
          attempt.succeeded = true;
          attempt.stale = false;
          attempt.risk = item.descriptor.risk;
          attempt.effect = item.descriptor.effect;
          attempt.cachePolicy = item.descriptor.cachePolicy;
          attempt.cachedContent = normalized.content;
          const digest = toolOutputDigest(normalized.content);
          let unchangedCount = 1;
          if (item.stage !== 'select_capability') {
            const priorOutput = lastToolOutputs.get(item.name);
            const sameToolRun = lastActionToolName === item.name;
            unchangedCount = sameToolRun && priorOutput && priorOutput.digest === digest
              ? priorOutput.unchangedCount + 1
              : 1;
            lastToolOutputs.set(item.name, { digest, unchangedCount });
            lastActionToolName = item.name;
            invalidateReadCachesAfterMutation(item);
          }
          let outputContent = normalized.content;
          if (unchangedCount >= MAX_UNCHANGED_TOOL_RESULTS) {
            outputContent = appendToolGuidance(
              outputContent,
              '该能力连续返回相同结果，请不要继续重复调用；请基于已有结果回答或改用更合适的能力。',
              item.outputBudgetBytes,
            );
          }
          upsertStep({
            id: item.stepId,
            stage: item.stage,
            status: 'completed',
            capability: finishedCapability,
            label: finishedLabel,
            ...(finishedServerName ? { serverName: finishedServerName } : {}),
            ...(finishedToolName ? { toolName: finishedToolName } : {}),
            summary: finishedSummary,
          });
          publishTrace();
          emit({
            type: 'tool_finished',
            callId: item.callId,
            capability: finishedCapability,
            label: finishedLabel,
            ...(finishedServerName ? { serverName: finishedServerName } : {}),
            ...(finishedToolName ? { toolName: finishedToolName } : {}),
            summary: finishedSummary,
            status: 'completed',
          });
          queueToolResult(item.callId, item.name, outputContent);
        } catch (error) {
          if (isAbortLike(error, effectiveSignal)) { throwIfStopped(); throw error; }
          if (isFatalToolError(error)) {
            const wrapped = createAgentKernelErrorFromTool(error, item.descriptor);
            upsertStep({
              id: item.stepId,
              stage: item.stage,
              status: 'failed',
              capability: item.capability,
              label: item.title,
              ...(item.serverName ? { serverName: item.serverName } : {}),
              ...(item.toolName ? { toolName: item.toolName } : {}),
              summary: '能力调用失败',
            });
            publishTrace();
            emit({
              type: 'tool_failed',
              callId: item.callId,
              capability: item.capability,
              label: item.title,
              ...(item.serverName ? { serverName: item.serverName } : {}),
              ...(item.toolName ? { toolName: item.toolName } : {}),
              summary: '能力调用失败',
              status: 'failed',
            });
            throw wrapped;
          }
          const content = safeToolFailure(error);
          attempt.succeeded = false;
          attempt.stale = false;
          const digest = toolOutputDigest(content);
          let unchangedCount = 1;
          if (item.stage !== 'select_capability') {
            const priorOutput = lastToolOutputs.get(item.name);
            const sameToolRun = lastActionToolName === item.name;
            unchangedCount = sameToolRun && priorOutput && priorOutput.digest === digest
              ? priorOutput.unchangedCount + 1
              : 1;
            lastToolOutputs.set(item.name, { digest, unchangedCount });
            lastActionToolName = item.name;
          }
          let outputContent = content;
          if (unchangedCount >= MAX_UNCHANGED_TOOL_RESULTS) {
            outputContent = appendToolGuidance(
              outputContent,
              '该能力连续返回相同结果，请不要继续重复调用；请基于已有结果回答或改用更合适的能力。',
              item.outputBudgetBytes,
            );
          }
          const failedSummary = String(error?.toolTraceSummary || '能力调用失败，已交回模型处理').trim().slice(0, 240);
          upsertStep({
            id: item.stepId,
            stage: item.stage,
            status: 'failed',
            capability: item.capability,
            label: item.title,
            ...(item.serverName ? { serverName: item.serverName } : {}),
            ...(item.toolName ? { toolName: item.toolName } : {}),
            summary: failedSummary,
          });
          publishTrace();
          emit({
            type: 'tool_failed',
            callId: item.callId,
            capability: item.capability,
            label: item.title,
            ...(item.serverName ? { serverName: item.serverName } : {}),
            ...(item.toolName ? { toolName: item.toolName } : {}),
            summary: failedSummary,
            status: 'failed',
          });
          queueToolResult(item.callId, item.name, outputContent);
        }
      }

      if (roundBlockedForFinalize) forceFinalAnswer = true;
    }

    throw kernelError('处理步骤过多，已停止。请缩小问题范围后重试。', 'AGENT_ROUNDS_EXCEEDED', 502);
  } catch (error) {
    const errorCode = String(error?.code || '');
    const cancelled = !timedOut
      && (!!signal?.aborted || ['AGENT_CANCELLED', 'JOB_CANCELLED', 'JOB_STOPPED'].includes(errorCode));
    const failure = timedOut
      ? (timeoutError || kernelError('任务运行超过时限，已停止。', 'AGENT_RUN_TIMEOUT', 504))
      : cancelled
        ? abortError('任务已停止')
        : (error instanceof Error ? error : kernelError('任务失败，请稍后重试。', 'AGENT_FAILED', 502));
    failActiveStep();
    failTrace(cancelled ? 'cancelled' : 'failed');
    emit({
      type: cancelled ? 'cancelled' : 'failed',
      summary: cancelled ? '任务已停止' : kernelFailureSummary(failure),
      status: 'failed',
    });
    throw failure;
  } finally {
    clearTimeout(timeoutHandle);
    signal?.removeEventListener?.('abort', onExternalAbort);
    try { await session?.close?.(); } catch {}
  }
}
module.exports = {
  MAX_TOOL_OUTPUT_BYTES,
  MAX_TOOL_RESULT_CONTEXT_BYTES,
  MAX_TOOL_DEFINITION_BYTES,
  MAX_IDENTICAL_TOOL_CALLS,
  MAX_UNCHANGED_TOOL_RESULTS,
  kernelError,
  abortError,
  isAbortLike,
  normalizeToolOutput,
  normalizeExecutionResult,
  parseToolArguments,
  safeToolFailure,
  projectToolResultContext,
  isFatalToolError,
  runAgentKernel,
};
