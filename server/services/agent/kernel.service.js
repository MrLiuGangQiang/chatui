'use strict';

const crypto = require('crypto');
const contract = require('../../../shared/agent-contract');
const { diagnosticField, redactDiagnosticText } = require('../../logging/diagnostics');

const MAX_TOOL_DEFINITION_BYTES = contract.AGENT_TOOL_DEFINITION_BUDGET;
const MAX_IDENTICAL_TOOL_CALLS = 2;
const MAX_STALLED_ROUNDS = 3;
const MAX_PARALLEL_READ_TOOL_CALLS = 4;
const MAX_WEB_SEARCH_CANDIDATES = Math.max(1, Object.keys(contract.AGENT_WEB_SEARCH_METHOD_TOOLS || {}).length);
const MAX_WEB_SEARCH_CALLS = Math.max(1, Math.floor(Number(contract.AGENT_WEB_SEARCH_MAX_CALLS) || 1));
const MAX_TOOL_LIVE_TEXT = Math.max(1, Number(contract.AGENT_MAX_TRACE_STREAM_TEXT) || 64 * 1024);
const MAX_TOOL_DIAGNOSTIC_CHARS = Math.max(1, Number(contract.AGENT_MAX_TRACE_DIAGNOSTIC) || 2048);
const MAX_WORKING_NOTE_CHARS = Math.max(1, Number(contract.AGENT_WORKING_NOTE_MAX_CHARS));
const { AGENT_READY_TOOL_NAME } = contract;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function webSearchProviderToolSignature(tools = []) {
  return (Array.isArray(tools) ? tools : [])
    .map(tool => String(tool?.type || '').trim())
    .filter(Boolean)
    .sort()
    .join('|');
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
  if (options.diagnostic) error.diagnostic = diagnosticField(options.diagnostic, 600);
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

function waitWithAbort(start, signal) {
  if (signal.aborted) return Promise.reject(signal.reason || abortError());
  let onAbort;
  return new Promise((resolve, reject) => {
    onAbort = () => reject(signal.reason || abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(start()).then(resolve, reject);
  }).finally(() => signal.removeEventListener('abort', onAbort));
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function normalizeWorkingNote(value = '', maxChars = MAX_WORKING_NOTE_CHARS) {
  const text = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
  if (!text) return '';
  const limit = Math.max(1, Math.floor(Number(maxChars) || MAX_WORKING_NOTE_CHARS));
  return text.length > limit ? text.slice(0, limit).trim() : text;
}

function readEvidenceFingerprint(toolName, output) {
  return crypto.createHash('sha256')
    .update(`${String(toolName || '')}\n${String(output ?? '').trim()}`, 'utf8')
    .digest('hex');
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

// Some OpenAI-compatible gateways wrap one function call inside the
// arguments object as { tool_name: { ...declaredArguments } }. Accept that
// alternate envelope only when every nested key is declared by the offered
// tool, then keep the normal strict argument validation unchanged.
function unwrapNestedToolArguments(parsed, descriptor = {}) {
  if (!isPlainObject(parsed)) return { value: parsed, repaired: false };
  const topKeys = Object.keys(parsed);
  if (topKeys.length !== 1 || topKeys[0] !== 'tool_name' || !isPlainObject(parsed.tool_name)) {
    return { value: parsed, repaired: false };
  }
  const properties = descriptor?.inputSchema?.properties;
  const declared = new Set(isPlainObject(properties) ? Object.keys(properties) : []);
  if (!declared.size || declared.has('tool_name')) return { value: parsed, repaired: false };
  const allDeclared = value => {
    if (!isPlainObject(value)) return false;
    const keys = Object.keys(value);
    return keys.length > 0 && keys.every(key => declared.has(key));
  };
  const nested = parsed.tool_name;
  if (allDeclared(nested)) return { value: nested, repaired: true };
  const nestedName = String(nested.name || nested.tool_name || '').trim();
  const nestedArgs = isPlainObject(nested.arguments)
    ? nested.arguments
    : isPlainObject(nested.parameters) ? nested.parameters : null;
  if (nestedArgs && allDeclared(nestedArgs) && (!nestedName || nestedName === descriptor.name)) {
    return { value: nestedArgs, repaired: true };
  }
  const nestedKeys = Object.keys(nested);
  if (nestedKeys.length === 1 && nestedKeys[0] === descriptor.name && allDeclared(nested[descriptor.name])) {
    return { value: nested[descriptor.name], repaired: true };
  }
  return { value: parsed, repaired: false };
}

function normalizeToolOutput(value) {
  if (typeof value === 'string') {
    if (!value.trim()) throw kernelError('工具返回了空内容。', 'AGENT_TOOL_RESULT_INVALID', 502);
    return value;
  }
  if (value === undefined || value === null) {
    throw kernelError('工具返回了空内容。', 'AGENT_TOOL_RESULT_INVALID', 502);
  }
  let output = '';
  try {
    output = JSON.stringify(value);
  } catch {
    throw kernelError('工具返回内容无法序列化。', 'AGENT_TOOL_RESULT_INVALID', 502);
  }
  if (typeof output !== 'string') {
    throw kernelError('工具返回内容无法序列化。', 'AGENT_TOOL_RESULT_INVALID', 502);
  }
  return output;
}

function normalizeExecutionResult(result) {
  if (typeof result === 'string') {
    if (!result.trim()) throw kernelError('工具返回了空内容。', 'AGENT_TOOL_RESULT_INVALID', 502);
    return { content: normalizeToolOutput(result), artifacts: [], display: null };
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
    content: normalizeToolOutput(rawContent),
    artifacts,
    display,
  };
}

function appendToolGuidance(output = '', guidance = '') {
  const note = String(guidance || '').trim();
  if (!note) return normalizeToolOutput(output);
  return normalizeToolOutput(String(output ?? '').trimEnd() + '\n\n【编排约束】' + note);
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

function toolFailureDiagnostic(item, error, { attempt = 0, round = 0 } = {}) {
  const descriptor = item?.descriptor || {};
  const errorCode = diagnosticField(error?.code || error?.cause?.code || 'TOOL_EXECUTION_FAILED', 96)
    || 'TOOL_EXECUTION_FAILED';
  const causeCode = diagnosticField(error?.cause?.code || '', 96);
  const statusCode = Number(error?.statusCode) || 0;
  const upstreamStatus = Number(error?.upstreamStatus) || 0;
  const upstreamCode = diagnosticField(error?.upstreamCode || '', 120);
  const reason = diagnosticField(
    error?.diagnostic || error?.upstreamMessage || error?.cause?.message || error?.message || '能力调用失败',
    600,
  ) || '能力调用失败';
  const callId = diagnosticField(item?.callId || '', 128);
  const capability = diagnosticField(descriptor.capability || 'unknown', 64) || 'unknown';
  const serverName = diagnosticField(descriptor.serverName || '', 120);
  const toolName = diagnosticField(descriptor.toolName || item?.name || '', 120);
  const lines = [
    ...(callId ? [`call_id=${callId}`] : []),
    `capability=${capability}`,
    ...(serverName ? [`server=${serverName}`] : []),
    ...(toolName ? [`tool=${toolName}`] : []),
    `error_code=${errorCode}`,
    ...(causeCode && causeCode !== errorCode ? [`cause_code=${causeCode}`] : []),
    ...(statusCode > 0 ? [`status=${Math.floor(statusCode)}`] : []),
    ...(upstreamStatus > 0 ? [`upstream_status=${Math.floor(upstreamStatus)}`] : []),
    ...(upstreamCode ? [`upstream_code=${upstreamCode}`] : []),
    `reason=${reason}`,
    ...(Number(round) > 0 ? [`round=${Math.floor(Number(round))}`] : []),
    ...(Number(attempt) > 0 ? [`attempt=${Math.floor(Number(attempt))}`] : []),
  ];
  return {
    text: redactDiagnosticText(lines.join('\n'), {
      maxLength: MAX_TOOL_DIAGNOSTIC_CHARS,
      multiline: true,
    }),
    errorCode,
    statusCode: statusCode > 0 ? Math.floor(statusCode) : 0,
    upstreamStatus: upstreamStatus > 0 ? Math.floor(upstreamStatus) : 0,
    upstreamCode,
    reason,
  };
}

function createToolResultEntry({ callId, name, output, round = 0, replayRequired = false }) {
  return {
    callId: String(callId || ''),
    name: String(name || ''),
    output: normalizeToolOutput(output),
    ...(Number.isInteger(round) && round > 0 ? { round } : {}),
    ...(replayRequired === true ? { replayRequired: true } : {}),
  };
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
    toolName: descriptor.toolName.trim().slice(0, 120),
  };
  const serverName = typeof descriptor.serverName === 'string' ? descriptor.serverName.trim().slice(0, 120) : '';
  if (serverName) normalized.serverName = serverName;
  else delete normalized.serverName;
  if (descriptor.repeatPolicy) normalized.repeatPolicy = descriptor.repeatPolicy;
  else delete normalized.repeatPolicy;
  return normalized;
}

function normalizeMcpInstructions(value = []) {
  if (!Array.isArray(value)) return [];
  const instructions = [];
  const seen = new Set();
  for (const item of value) {
    if (!isPlainObject(item)) continue;
    const id = String(item.id || '').trim().slice(0, 64);
    const label = String(item.label || id).trim().slice(0, 80) || id;
    const businessDescription = String(item.businessDescription || '').trim();
    const text = String(item.instructions || '').trim();
    if (!id || (!businessDescription && !text) || seen.has(id)) continue;
    seen.add(id);
    instructions.push({
      id,
      label,
      ...(businessDescription ? { businessDescription } : {}),
      ...(text ? { instructions: text } : {}),
    });
  }
  return instructions;
}

function normalizeRoundTools(roundTools = {}) {
  let listed = null;
  let providerList = [];
  let mcpInstructionList = [];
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
    mcpInstructionList = roundTools.mcpInstructions;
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
    if (!isPlainObject(tool) || !contract.isWebSearchProviderType(tool.type)) {
      throw kernelError('原生工具定义无效。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
    }
    const serialized = contract.serializedResponsesTool(tool);
    if (!serialized || !contract.isWebSearchProviderType(serialized.type)) {
      throw kernelError('原生工具定义无效。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
    }
    if (providerNames.has(serialized.type)) {
      throw kernelError('原生工具名称重复。', 'AGENT_TOOL_DUPLICATE', 400);
    }
    providerNames.add(serialized.type);
    return serialized;
  });
  if (contract.responsesToolsByteLength(functionTools, providerTools) > MAX_TOOL_DEFINITION_BYTES) {
    throw kernelError(
      '本轮工具定义超过 512 KiB 上限，请减少启用工具或缩小 MCP 目录后重试。',
      'AGENT_TOOL_DEFINITION_BUDGET_EXCEEDED',
      400,
    );
  }
  return { functionTools, providerTools, mcpInstructions: normalizeMcpInstructions(mcpInstructionList) };
}

function toolLimitError() {
  return kernelError('能力调用次数过多，已停止。请缩小问题范围后重试。', 'AGENT_TOOL_LIMIT_EXCEEDED', 502);
}

function isBuiltinImageTool(descriptor) {
  return descriptor.source === 'builtin' && descriptor.capability === 'image' && descriptor.effect === 'state_change'
    && (descriptor.name === contract.AGENT_TOOL_NAMES.imageGenerate || descriptor.name === contract.AGENT_TOOL_NAMES.imageEdit);
}

function imagePromptCount(args = {}) {
  const prompts = args?.prompts;
  return Array.isArray(prompts) && prompts.length >= 1 && prompts.length <= contract.AGENT_IMAGE_PER_CALL_MAX
    ? prompts.length : 0;
}

function prepareImageBatches(item) {
  const { args } = item;
  const { prompts } = args;
  const limit = contract.AGENT_IMAGE_PER_CALL_MAX;
  if (!Array.isArray(prompts) || prompts.length <= limit) return [item];
  const total = args.task_count === undefined ? (args.count ?? prompts.length) : args.task_count;
  if (!Number.isSafeInteger(total)
    || prompts.length > total || total > contract.AGENT_IMAGE_TASK_MAX) return [item];

  // A complete plan still has one model call ID. Each execution must go through
  // the usual action budget, duplicate guard, timeout and trace separately.
  const batches = [];
  const group = {
    outputs: [], size: Math.ceil(prompts.length / limit), promptsCount: prompts.length,
    declaredCount: args.count, declaredTotal: args.task_count,
  };
  for (let offset = 0; offset < prompts.length; offset += limit) {
    const tasks = prompts.slice(offset, offset + limit);
    batches.push({
      ...item,
      args: { ...args, prompts: tasks, count: tasks.length, task_count: total },
      imageGroup: group,
      imagePlanPrompts: offset === 0 ? prompts : undefined,
    });
  }
  return batches;
}

function imageBatchCount(args) {
  const count = imagePromptCount(args) || args.count;
  return Number.isInteger(count) && count >= 1 && count <= contract.AGENT_IMAGE_PER_CALL_MAX ? count : 0;
}

function imageArgumentState(value) {
  if (value === undefined) return 'missing';
  if (value === null) return 'null';
  if (typeof value === 'string') return value.trim() ? 'string' : 'blank';
  return Array.isArray(value) ? 'array' : typeof value;
}

function imageOnlyBatchTarget(calls) {
  const total = calls[0]?.args.task_count;
  if (!Number.isInteger(total) || total < 1 || total > contract.AGENT_IMAGE_TASK_MAX) return 0;
  return calls.every(({ descriptor, args, imageGroup }) => isBuiltinImageTool(descriptor)
    && args.image_only === true && imageBatchCount(args) > 0
    && (imageGroup ? imageGroup.declaredTotal : args.task_count) === total)
    ? total : 0;
}

function prepareToolCalls(calls, offeredTools, seenCallIds, maxToolCalls = contract.AGENT_MAX_TOOL_CALLS) {
  const toolMap = new Map(offeredTools.map(tool => [tool.name, tool]));
  const rawMcpAliases = new Map();
  for (const tool of offeredTools) {
    if (tool.source !== 'mcp') continue;
    const rawName = typeof tool.toolName === 'string' ? tool.toolName.trim() : '';
    if (!rawName || rawName === tool.name) continue;
    if (rawMcpAliases.has(rawName)) rawMcpAliases.set(rawName, null);
    else rawMcpAliases.set(rawName, tool.name);
  }
  const prepared = [];
  const unavailable = [];
  for (const call of calls) {
    const callId = typeof call?.callId === 'string' ? call.callId.trim() : '';
    const requestedName = typeof call?.name === 'string' ? call.name.trim() : '';
    // Replay joins outputs by full call ID across the run, not by display ID or round.
    if (!isPlainObject(call) || !callId || callId.length > 256 || seenCallIds.has(callId)
      || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(requestedName) || typeof call.arguments !== 'string') {
      throw kernelError('模型返回了无效的工具调用，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
    }
    seenCallIds.add(callId);
    let name = requestedName;
    let descriptor = toolMap.get(name);
    if (!descriptor) {
      const alias = rawMcpAliases.get(name);
      if (alias) {
        name = alias;
        descriptor = toolMap.get(name);
      }
    }
    if (!descriptor) {
      if (requestedName === AGENT_READY_TOOL_NAME) {
        const offered = offeredTools.map(tool => tool.name).filter(Boolean).join(',');
        throw kernelError(contract.AGENT_ERROR_MESSAGES.misunderstood, 'AGENT_TOOL_NOT_FOUND', 400, {
          diagnostic: `tool=${requestedName}; offered=${offered}`,
        });
      }
      unavailable.push({ callId, name: requestedName });
      continue;
    }
    const parsed = parseToolArguments(call.arguments);
    if (!parsed.ok) {
      throw kernelError(contract.AGENT_ERROR_MESSAGES.misunderstood, 'AGENT_INVALID_TOOL_ARGUMENTS', 400);
    }
    const normalizedArguments = unwrapNestedToolArguments(parsed.value, descriptor);
    const callArgs = normalizedArguments.value;
    const readOnly = descriptor.risk === 'read' && descriptor.effect === 'none';
    const reusable = readOnly && descriptor.cachePolicy === 'reuse';
    const polling = reusable && descriptor.repeatPolicy === 'polling';
    // A requested blocking read needs a fresh result, not a cached snapshot.
    // Waiting changes latency, not the identity of the task being read.
    const waitable = reusable && (polling || descriptor.source === 'mcp') && contract.supportsMcpWait(descriptor);
    const { waitSeconds, ...target } = callArgs;
    const hasWait = waitable && Number.isSafeInteger(waitSeconds) && waitSeconds >= 0;
    const image = isBuiltinImageTool(descriptor);
    const item = {
      name,
      callId,
      descriptor,
      args: callArgs,
      argsRepaired: normalizedArguments.repaired,
      readOnly,
      reusable,
      selector: descriptor.stage === 'select_capability',
      freshRead: polling || (hasWait && waitSeconds > 0 && !descriptor.repeatPolicy),
    };
    const actions = image ? prepareImageBatches(item) : [item];
    if (prepared.length + actions.length > maxToolCalls) throw toolLimitError();
    for (const action of actions) {
      let identity = hasWait ? target : action.args;
      // Whether a reply is needed does not change the image action being deduplicated.
      if (image && typeof identity.image_only === 'boolean') {
        const { image_only, ...imageArgs } = identity;
        identity = imageArgs;
      }
      prepared.push({ ...action, duplicateKey: `${name}:${stableStringify(identity)}` });
    }
  }
  return { prepared, unavailable };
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
    AGENT_TOOL_LIMIT_EXCEEDED: '能力调用次数超过上限，已停止',
    AGENT_IMAGE_LIMIT_EXCEEDED: '图片数量或总大小达到上限，已有图片已保留',
    AGENT_TOOL_DEFINITION_BUDGET_EXCEEDED: '工具定义超过上限，已停止',
    AGENT_TOOL_RESULT_INVALID: '工具返回结果无效，已停止',
    AGENT_MODEL_OUTPUT_INVALID: 'AI 返回内容无效，已停止',
    AGENT_RESPONSE_INCOMPLETE: 'AI 回答未完成，已停止',
    AGENT_STREAM_INVALID_EVENT: '模型响应格式异常，已停止',
    AGENT_TOOL_NOT_FOUND: 'AI 尝试了当前不可用的能力，已停止',
    AGENT_INVALID_TOOL_ARGUMENTS: 'AI 返回的工具参数无效，已停止',
    AGENT_REPEATED_TOOL_CALL: 'AI 在重复调用同一能力，已停止',
    AGENT_TOOL_NO_PROGRESS: 'AI 连续多轮未执行有效操作，已停止',
  }[code];
  if (mapped) return mapped;
  return '任务失败，请稍后重试。';
}

function usageNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : 0;
}

function accumulateUsage(current = {}, incoming = {}) {
  const next = { ...current };
  const fields = [
    ['prompt_tokens', 'input_tokens'],
    ['completion_tokens', 'output_tokens'],
    ['total_tokens'],
  ];
  for (const [field, alias] of fields) {
    const hasField = Object.prototype.hasOwnProperty.call(incoming, field)
      || (alias && Object.prototype.hasOwnProperty.call(incoming, alias));
    if (!hasField) continue;
    const value = Object.prototype.hasOwnProperty.call(incoming, field)
      ? incoming[field]
      : incoming[alias];
    next[field] = usageNumber(next[field]) + usageNumber(value);
  }
  if (!Object.prototype.hasOwnProperty.call(incoming, 'total_tokens')
    && (Object.prototype.hasOwnProperty.call(incoming, 'prompt_tokens')
      || Object.prototype.hasOwnProperty.call(incoming, 'input_tokens')
      || Object.prototype.hasOwnProperty.call(incoming, 'completion_tokens')
      || Object.prototype.hasOwnProperty.call(incoming, 'output_tokens'))) {
    next.total_tokens = usageNumber(next.total_tokens)
      + usageNumber(incoming.prompt_tokens ?? incoming.input_tokens)
      + usageNumber(incoming.completion_tokens ?? incoming.output_tokens);
  }
  return next;
}

async function runAgentKernel({
  request,
  driver,
  toolRuntime,
  signal = null,
  onEvent = () => {},
  onTrace = () => {},
  onImageToolTrace = null,
  onToolDiagnostic = null,
  onRoundTools = null,
  onRoundFinished = null,
  limits = {},
  now = () => Date.now(),
} = {}) {
  if (!request) throw new TypeError('request is required');
  if (!driver || typeof driver.createSession !== 'function') throw new TypeError('driver.createSession is required');
  if (!toolRuntime || typeof toolRuntime.listTools !== 'function' || typeof toolRuntime.execute !== 'function') {
    throw new TypeError('toolRuntime.listTools and toolRuntime.execute are required');
  }

  const maxToolCalls = safeLimit(
    limits.maxToolCalls,
    contract.AGENT_MAX_TOOL_CALLS,
    contract.AGENT_TOOL_LIMIT_MAX,
  );
  const maxToolActions = safeLimit(
    limits.maxToolActions ?? limits.maxToolCalls,
    contract.AGENT_MAX_TOOL_ACTIONS,
    contract.AGENT_TOOL_LIMIT_MAX,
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
  const selectionTransitions = new Set();
  let lastSelection = '';
  const seenCallIds = new Set();
  const nativeSteps = new Map();
  const toolResultHistory = [];
  const seenReadEvidence = new Set();
  let pendingRoundOutputs = null;
  let workingNote = '';
  let budgetNoticeSent = false;
  const queueToolResult = (item, output) => {
    const { callId, name, imageGroup } = item;
    if (imageGroup) {
      const parsed = parseToolArguments(output);
      imageGroup.outputs.push(parsed.ok ? parsed.value : output);
      if (imageGroup.outputs.length < imageGroup.size) return;
      output = { batches: imageGroup.outputs };
    }
    const replayRequired = item?.replayRequired === true || item?.descriptor?.effect === 'state_change';
    const entry = createToolResultEntry({
      callId,
      name,
      output,
      round: modelRounds,
      replayRequired,
    });
    toolResultHistory.push(entry);
    if (!Array.isArray(pendingRoundOutputs)) pendingRoundOutputs = [];
    pendingRoundOutputs.push({
      callId: entry.callId,
      name: entry.name,
      output: entry.output,
      ...(entry.round ? { round: entry.round } : {}),
      ...(entry.replayRequired ? { replayRequired: true } : {}),
    });
  };
  const captureWorkingNote = value => {
    const note = normalizeWorkingNote(value);
    if (note) workingNote = note;
  };
  const noteToolOutcome = (item, outcome) => {
    if (!outcome || outcome.kind === 'aborted' || outcome.kind === 'fatal') return false;
    if (outcome.kind === 'failure') return true;
    if (!item?.readOnly || item.freshRead || item.selector) {
      if (item && !item.readOnly) seenReadEvidence.clear();
      return true;
    }
    const fingerprint = readEvidenceFingerprint(item.name, outcome.output);
    if (seenReadEvidence.has(fingerprint)) return false;
    seenReadEvidence.add(fingerprint);
    return true;
  };
  const appendRoundGuidance = guidance => {
    const note = String(guidance || '').trim();
    if (!note || !Array.isArray(pendingRoundOutputs) || !pendingRoundOutputs.length) return false;
    const last = pendingRoundOutputs[pendingRoundOutputs.length - 1];
    if (!last || typeof last.output !== 'string') return false;
    const updated = appendToolGuidance(last.output, note);
    if (updated === last.output) return false;
    last.output = updated;
    for (let index = toolResultHistory.length - 1; index >= 0; index -= 1) {
      if (toolResultHistory[index].callId === last.callId) {
        toolResultHistory[index].output = updated;
        break;
      }
    }
    return true;
  };
  const usedStepIds = new Set();
  let trace = contract.createAgentTrace({ title: '正在处理你的请求' });
  let modelRounds = 0;
  let toolCalls = 0;
  let webSearchCalls = 0;
  let usage = {};
  let session = null;
  let understandingCompleted = false;
  let hasToolActivity = false;
  let imageOnlyTarget = 0;
  let lastToolFinishedAt = null;
  let finalizeReason = '';
  let stalledRounds = 0;
  let roundEmittedText = '';
  let roundPendingText = '';
  let roundToolsOffered = false;
  let roundHasExplicitFinalText = false;
  let roundToolCallDetected = false;
  let roundReasoningEmitted = false;
  let webSearchOfferedThisRound = false;
  let processHistoryText = '';
  let roundCommentaryText = '';
  let nativeToolActivityThisRound = false;
  const maxProcessText = contract.AGENT_MAX_TRACE_PROGRESS_TEXT;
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
    roundEmittedText += event.delta;
  };
  const publishTrace = () => {
    trace = { ...trace, updatedAt: now() };
    try { onTrace(contract.normalizeTrace(trace)); } catch {}
  };
  const liveToolStates = new Map();
  const clipToolLiveText = value => {
    const raw = String(value ?? '');
    return raw.length > MAX_TOOL_LIVE_TEXT ? raw.slice(-MAX_TOOL_LIVE_TEXT) : raw;
  };
  const publishToolLiveState = (stepId, state = {}) => {
    if (!stepId) return;
    const next = {
      liveText: clipToolLiveText(state.liveText || ''),
      liveReasoning: clipToolLiveText(state.liveReasoning || ''),
      liveSourceCount: Math.max(0, Math.min(100000, Math.floor(Number(state.liveSourceCount) || 0))),
    };
    liveToolStates.set(stepId, next);
    let found = false;
    let changed = false;
    const steps = trace.steps.map(step => {
      if (!step || step.id !== stepId) return step;
      found = true;
      const currentText = typeof step.liveText === 'string' ? step.liveText : '';
      const currentReasoning = typeof step.liveReasoning === 'string' ? step.liveReasoning : '';
      const currentSourceCount = Number(step.liveSourceCount) || 0;
      if (currentText === next.liveText
        && currentReasoning === next.liveReasoning
        && currentSourceCount === next.liveSourceCount) {
        return step;
      }
      changed = true;
      const updated = { ...step };
      if (next.liveText) updated.liveText = next.liveText;
      else delete updated.liveText;
      if (next.liveReasoning) updated.liveReasoning = next.liveReasoning;
      else delete updated.liveReasoning;
      if (next.liveSourceCount > 0) updated.liveSourceCount = next.liveSourceCount;
      else delete updated.liveSourceCount;
      return updated;
    });
    if (!found || !changed) return;
    trace = { ...trace, steps };
    publishTrace();
  };
  const roundProgressText = () => appendProcessSegment(roundCommentaryText, clipProcessText(roundPendingText));
  const publishProcessProgress = () => {
    trace = { ...trace, progressText: appendProcessSegment(processHistoryText, roundProgressText()) };
    publishTrace();
  };
  const keepPendingNarration = () => {
    if (!roundPendingText) return;
    roundCommentaryText = roundProgressText();
    roundPendingText = '';
  };
  const confirmPendingAnswer = () => {
    if (!roundPendingText) return;
    emitTextDelta(roundPendingText);
    roundPendingText = '';
    publishProcessProgress();
  };
  const commitRoundCommentary = (toolTurn = null) => {
    const text = toolTurn?.text || '';
    const appendText = Boolean(text.trim()) && !roundCommentaryText.includes(text.trim());
    if (!roundCommentaryText && !appendText) return;
    processHistoryText = appendProcessSegment(processHistoryText, roundCommentaryText);
    if (appendText) processHistoryText = appendProcessSegment(processHistoryText, text);
    roundCommentaryText = '';
    publishProcessProgress();
  };
  const traceStepNow = () => {
    const value = Number(now());
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : Math.floor(Date.now());
  };
  const upsertStep = step => {
    if (!isPlainObject(step)) return null;
    const timestamp = traceStepNow();
    const stepId = typeof step.id === 'string' ? step.id.trim().slice(0, 64) : '';
    const existing = stepId ? trace.steps.find(item => item?.id === stepId) : null;
    const rawStatus = String(step.status || '').trim();
    const status = ['running', 'completed', 'failed'].includes(rawStatus) ? rawStatus : 'completed';
    const providedStartedAt = Number(step.startedAt);
    const existingStartedAt = Number(existing?.startedAt);
    const startedAt = Number.isFinite(providedStartedAt) && providedStartedAt >= 0
      ? Math.floor(providedStartedAt)
      : (Number.isFinite(existingStartedAt) && existingStartedAt >= 0
        ? Math.floor(existingStartedAt)
        : timestamp);
    const providedDuration = Number(step.durationMs);
    const durationMs = status === 'running'
      ? null
      : (Number.isFinite(providedDuration) && providedDuration >= 0
        ? Math.floor(providedDuration)
        : Math.max(0, timestamp - startedAt));
    trace = contract.upsertAgentTraceStep(trace, {
      ...step,
      status,
      startedAt,
      ...(durationMs !== null ? { durationMs } : {}),
    });
    return stepId ? trace.steps.find(item => item?.id === stepId) || null : null;
  };
  const removeTraceStep = stepId => {
    if (!stepId) return false;
    if (!trace.steps.some(item => item?.id === stepId)) return false;
    trace = contract.normalizeTrace({
      ...trace,
      steps: trace.steps.filter(item => item?.id !== stepId),
      // The client prefers newer timestamps, then more steps on ties. Advance
      // monotonically so removing a transient step cannot be reverted on a tie.
      updatedAt: Math.max(traceStepNow(), Number(trace.updatedAt || 0) + 1),
    });
    liveToolStates.delete(stepId);
    publishTrace();
    return true;
  };
  const completeUnderstanding = () => {
    if (understandingCompleted) return;
    understandingCompleted = true;
    upsertStep({ id: 'stage-understand', stage: 'understand', status: 'completed', summary: '已完成理解' });
    publishTrace();
  };
  const reserveStepId = id => {
    const base = id.slice(0, 64);
    let candidate = base;
    let counter = 2;
    while (usedStepIds.has(candidate)) {
      const suffix = `-${counter}`;
      candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
      counter += 1;
    }
    usedStepIds.add(candidate);
    return candidate;
  };
  const imageRunningDisplay = item => {
    const isEdit = item?.name === contract.AGENT_TOOL_NAMES.imageEdit;
    const isGenerate = item?.name === contract.AGENT_TOOL_NAMES.imageGenerate;
    if (!isEdit && !isGenerate) return null;
    const baseLabel = isEdit ? '编辑图片' : '生成图片';
    const promptCount = imagePromptCount(item?.args);
    const rawCount = item?.args?.count;
    const declaredCount = rawCount === undefined
      ? contract.AGENT_IMAGE_PER_CALL_DEFAULT
      : (Number.isInteger(rawCount) && rawCount > 0 ? rawCount : null);
    const count = promptCount || declaredCount;
    const rawTaskCount = item?.args?.task_count;
    const taskCountNumber = Number(rawTaskCount);
    const hasTaskCount = rawTaskCount !== undefined && rawTaskCount !== null && rawTaskCount !== '';
    const fallbackTotal = promptCount > 0 && Number.isInteger(rawCount) && rawCount > promptCount
      ? Math.min(contract.AGENT_IMAGE_TASK_MAX, rawCount)
      : count;
    const requestedTotal = hasTaskCount && Number.isSafeInteger(taskCountNumber) && taskCountNumber > 0
      ? Math.min(contract.AGENT_IMAGE_TASK_MAX, taskCountNumber)
      : fallbackTotal;
    const taskLimit = requestedTotal !== null ? contract.AGENT_IMAGE_TASK_MAX : null;
    return {
      capability: 'image',
      toolName: item.name,
      label: count === null ? `${baseLabel}（本次数量无效）` : `${baseLabel}（本次 ${count} 张）`,
      summary: count === null
        ? `正在调用能力：${baseLabel}`
        : `${isEdit ? '正在编辑' : '正在生成'} ${count} 张图片`,
      ...(count !== null ? { requestedCount: count } : {}),
      ...(requestedTotal !== null ? { requestedTotal } : {}),
      ...(taskLimit !== null ? { taskLimit } : {}),
    };
  };
  const reportTool = (item, status, summary, display = {}, errorCode = '', {
    trace: traceUser = true,
    diagnostic = '',
  } = {}) => {
    const { descriptor, stepId, callId } = item;
    if (display && typeof display === 'object' && Object.keys(display).length) {
      item.traceDisplay = { ...(item.traceDisplay || {}), ...display };
    }
    const resolvedDisplay = item.traceDisplay || {};
    const label = String(resolvedDisplay.label || descriptor.title).trim().slice(0, 120) || descriptor.title;
    const requestedRaw = Number(resolvedDisplay.requestedCount);
    const requestedCount = Number.isSafeInteger(requestedRaw) && requestedRaw > 0 ? requestedRaw : 0;
    const requestedTotalRaw = Number(resolvedDisplay.requestedTotal);
    const requestedTotal = Number.isSafeInteger(requestedTotalRaw) && requestedTotalRaw > 0
      ? Math.min(contract.AGENT_IMAGE_TASK_MAX, requestedTotalRaw)
      : 0;
    const taskLimitRaw = Number(resolvedDisplay.taskLimit);
    const taskLimit = Number.isSafeInteger(taskLimitRaw) && taskLimitRaw > 0 ? taskLimitRaw : 0;
    const hasGeneratedCount = resolvedDisplay.generatedCount !== undefined
      && resolvedDisplay.generatedCount !== null
      && resolvedDisplay.generatedCount !== '';
    const generatedRaw = hasGeneratedCount ? Number(resolvedDisplay.generatedCount) : NaN;
    const generatedCount = Number.isSafeInteger(generatedRaw) && generatedRaw >= 0 ? generatedRaw : null;
    if (onImageToolTrace && isBuiltinImageTool(descriptor)) {
      // Only record argument shapes and counts. Model text, IDs, arbitrary
      // keys and failure messages must never enter diagnostic records.
      const { args, imageGroup } = item;
      const count = imageGroup ? imageGroup.declaredCount : args.count;
      const total = imageGroup ? imageGroup.declaredTotal : args.task_count;
      try {
        onImageToolTrace({
          tool: descriptor.name, round: modelRounds, action: toolCalls, status,
          unknown_field_count: Object.keys(args).filter(key => !Object.hasOwn(descriptor.inputSchema.properties || {}, key)).length,
          tool_name_field: imageArgumentState(args[descriptor.name]),
          ...(item.argsRepaired ? { repaired_envelope: true } : {}),
          prompt_state: imageArgumentState(args.prompt),
          prompts_state: imageArgumentState(args.prompts),
          prompts_count: imageGroup?.promptsCount ?? (Array.isArray(args.prompts) ? args.prompts.length : 0),
          count: Number.isSafeInteger(count) ? count : null,
          task_count: Number.isSafeInteger(total) ? total : null,
          batch_count: requestedCount, generated_count: generatedCount,
          ...(status === 'failed' ? { failure: errorCode === 'AGENT_INVALID_TOOL_ARGUMENTS' ? 'invalid_arguments' : 'execution' } : {}),
        });
      } catch {}
    }
    if (!traceUser) return null;
    const safeDiagnostic = status === 'failed'
      ? redactDiagnosticText(diagnostic, { maxLength: MAX_TOOL_DIAGNOSTIC_CHARS, multiline: true })
      : '';
    const fields = {
      status,
      label,
      capability: String(resolvedDisplay.capability || descriptor.capability).trim() || descriptor.capability,
      serverName: resolvedDisplay.serverName || descriptor.serverName,
      toolName: resolvedDisplay.toolName || descriptor.toolName,
      summary: summary || resolvedDisplay.summary || `已完成能力调用：${label}`,
      ...(requestedCount ? { requestedCount } : {}),
      ...(requestedTotal ? { requestedTotal } : {}),
      ...(generatedCount !== null ? { generatedCount } : {}),
      ...(taskLimit ? { taskLimit } : {}),
      ...(safeDiagnostic ? { diagnostic: safeDiagnostic } : {}),
    };
    const tracedStep = upsertStep({ id: stepId, stage: descriptor.stage, ...fields });
    if (status !== 'running' && tracedStep) {
      const startedAt = Number(tracedStep.startedAt);
      const durationMs = Number(tracedStep.durationMs);
      if (Number.isFinite(startedAt) && Number.isFinite(durationMs)) {
        lastToolFinishedAt = Math.max(lastToolFinishedAt ?? 0, Math.floor(startedAt + durationMs));
      }
    }
    publishTrace();
    const type = status === 'running' ? 'tool_started' : status === 'completed' ? 'tool_finished' : 'tool_failed';
    emit({ type, callId, ...fields });
    return tracedStep;
  };
  const notifyToolDiagnostic = (item, failure, { attempt = 0, round = 0, tracedStep = null } = {}) => {
    if (!failure?.text || typeof onToolDiagnostic !== 'function') return;
    const durationMs = Number(tracedStep?.durationMs);
    try {
      onToolDiagnostic({
        callId: String(item?.callId || ''),
        capability: String(item?.descriptor?.capability || ''),
        serverName: String(item?.descriptor?.serverName || ''),
        toolName: String(item?.descriptor?.toolName || item?.name || ''),
        stage: String(item?.descriptor?.stage || ''),
        errorCode: String(failure.errorCode || ''),
        statusCode: Number(failure.statusCode) || 0,
        upstreamStatus: Number(failure.upstreamStatus) || 0,
        upstreamCode: String(failure.upstreamCode || ''),
        reason: String(failure.reason || ''),
        diagnostic: failure.text,
        attempt: Math.max(0, Math.floor(Number(attempt) || 0)),
        round: Math.max(0, Math.floor(Number(round) || 0)),
        durationMs: Number.isFinite(durationMs) ? Math.max(0, Math.floor(durationMs)) : null,
      });
    } catch {}
  };
  const executeToolCall = async (item, round) => {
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
      toolTimeoutError.toolMessage = '本次调用超时，结果尚未确认。不要重复提交任务。';
      toolTimeoutError.toolTraceSummary = '等待超时，尚未确认结果';
      if (!toolController.signal.aborted) toolController.abort(toolTimeoutError);
    }, Math.floor(toolTimeoutMs));
    const liveCallbacks = {};
    if (item.name === contract.AGENT_TOOL_NAMES.webSearch) {
      const currentLiveState = () => liveToolStates.get(item.stepId) || {};
      const canPublishLive = () => Boolean(item.stepId)
        && !toolController.signal.aborted
        && !effectiveSignal.aborted
        && trace.status === 'running';
      liveCallbacks.onTextDelta = delta => {
        if (!canPublishLive() || typeof delta !== 'string' || !delta) return;
        const current = currentLiveState();
        publishToolLiveState(item.stepId, {
          ...current,
          liveText: clipToolLiveText(String(current.liveText || '') + delta),
        });
      };
      liveCallbacks.onReasoningDelta = delta => {
        if (!canPublishLive() || typeof delta !== 'string' || !delta) return;
        const current = currentLiveState();
        publishToolLiveState(item.stepId, {
          ...current,
          liveReasoning: clipToolLiveText(String(current.liveReasoning || '') + delta),
        });
      };
      liveCallbacks.onSources = sources => {
        if (!canPublishLive() || !Array.isArray(sources)) return;
        const current = currentLiveState();
        const sourceCount = Math.min(100000, sources.length);
        if (sourceCount === Number(current.liveSourceCount || 0)) return;
        publishToolLiveState(item.stepId, { ...current, liveSourceCount: sourceCount });
      };
      liveCallbacks.onReset = () => {
        if (!item.stepId || effectiveSignal.aborted) return;
        const current = currentLiveState();
        if (!current.liveText && !current.liveReasoning && !current.liveSourceCount) return;
        publishToolLiveState(item.stepId, { liveText: '', liveReasoning: '', liveSourceCount: 0 });
      };
    }
    try {
      try {
        return await waitWithAbort(() => toolRuntime.execute({
          callId: item.callId,
          name: item.name,
          args: item.args,
          ...(item.imagePlanPrompts ? { imagePlanPrompts: item.imagePlanPrompts } : {}),
          descriptor: item.descriptor,
          request,
          signal: toolController.signal,
          timeoutMs: toolTimeoutMs,
          round,
          artifacts,
          ...liveCallbacks,
        }), toolController.signal);
      } catch (error) {
        if (toolTimeoutError && !effectiveSignal.aborted) throw toolTimeoutError;
        throw error;
      }
    } finally {
      clearTimeout(toolTimer);
      effectiveSignal.removeEventListener('abort', onRunAbort);
    }
  };
  const runToolAttempt = async (item, attempt, round) => {
    try {
      const execution = await executeToolCall(item, round);
      const normalized = normalizeExecutionResult(execution);
      // An adapter can return useful partial evidence without satisfying the prerequisite.
      // Never infer execution status from untrusted text inside the tool output.
      if (execution?.failed === true) {
        attempt.failures += 1;
        attempt.content = '';
        const summary = normalized.display?.summary || '能力调用未完成';
        const failure = toolFailureDiagnostic(item, {
          code: 'AGENT_TOOL_FAILED',
          message: summary,
        }, { attempt: attempt.failures, round });
        const tracedStep = reportTool(item, 'failed', summary, normalized.display || {}, 'AGENT_TOOL_FAILED', {
          diagnostic: failure.text,
        });
        notifyToolDiagnostic(item, failure, { attempt: attempt.failures, round, tracedStep });
        return {
          kind: 'failure',
          output: normalized.content,
          ...(isBuiltinImageTool(item.descriptor) ? { artifacts: normalized.artifacts } : {}),
        };
      }
      attempt.failures = 0;
      attempt.content = normalized.content;
      reportTool(item, 'completed', '', normalized.display || {});
      return {
        kind: 'success',
        output: normalized.content,
        artifacts: normalized.artifacts,
      };
    } catch (error) {
      if (isAbortLike(error, effectiveSignal)) {
        return { kind: 'aborted', error };
      }
      if (isFatalToolError(error)) {
        const failure = toolFailureDiagnostic(item, error, {
          attempt: Math.max(1, attempt.failures + 1),
          round,
        });
        const tracedStep = reportTool(item, 'failed', '能力调用失败', {}, error?.code, {
          diagnostic: failure.text,
        });
        notifyToolDiagnostic(item, failure, {
          attempt: Math.max(1, attempt.failures + 1),
          round,
          tracedStep,
        });
        return { kind: 'fatal', error };
      }
      attempt.timedOut = error?.code === 'AGENT_TOOL_TIMEOUT' || error?.code === 'PLUGIN_TIMEOUT';
      attempt.failures += 1;
      attempt.content = '';
      const internalImageArgumentRejection = isBuiltinImageTool(item.descriptor)
        && error?.code === 'AGENT_INVALID_TOOL_ARGUMENTS'
        && error?.fatal === false;
      const failure = toolFailureDiagnostic(item, error, { attempt: attempt.failures, round });
      const tracedStep = reportTool(
        item,
        'failed',
        error?.toolTraceSummary || '能力调用失败，已交回模型处理',
        {},
        error?.code,
        { trace: !internalImageArgumentRejection, diagnostic: failure.text },
      );
      notifyToolDiagnostic(item, failure, { attempt: attempt.failures, round, tracedStep });
      if (internalImageArgumentRejection) removeTraceStep(item.stepId);
      return {
        kind: 'failure',
        output: safeToolFailure(error),
        timedOut: attempt.timedOut,
      };
    }
  };
  const dispatchTool = async (item, attempt, round) => {
    item.stepId = reserveStepId(`tool-${item.callId}`);
    liveToolStates.delete(item.stepId);
    const runningDisplay = imageRunningDisplay(item);
    reportTool(
      item,
      'running',
      runningDisplay?.summary || `正在调用能力：${item.descriptor.title}`,
      runningDisplay || {},
    );
    throwIfStopped();
    return runToolAttempt(item, attempt, round);
  };
  const handleNativeTool = nativeTool => {
    if (!webSearchOfferedThisRound) {
      throw kernelError('模型返回了当前轮未提供的原生工具，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
    }
    const id = typeof nativeTool?.id === 'string' ? nativeTool.id.trim() : '';
    const status = typeof nativeTool?.phase === 'string' ? nativeTool.phase.trim() : '';
    if (!isPlainObject(nativeTool) || !contract.isWebSearchProviderType(nativeTool.type) || !id || id.length > 128
      || !['running', 'completed', 'failed'].includes(status)) {
      throw kernelError('模型返回的原生工具结构无效，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
    }
    // Streaming events and the completed response describe the same action.
    let step = nativeSteps.get(id);
    if (!step) {
      if (toolCalls >= maxToolActions) throw toolLimitError();
      toolCalls += 1;
      hasToolActivity = true;
      keepPendingNarration();
      step = {
        stepId: reserveStepId(`native-${id}`),
        callId: `native-${id}`,
        descriptor: { stage: 'execute_capability', capability: 'web_search', title: '联网搜索', toolName: 'web_search' },
      };
      nativeSteps.set(id, step);
    }
    if (step.status === status) return;
    step.status = status;
    nativeToolActivityThisRound = true;
    const summary = status === 'completed' ? '联网搜索完成' : status === 'failed' ? '联网搜索失败' : '正在联网搜索';
    const nativeError = nativeTool?.error && typeof nativeTool.error === 'object'
      ? nativeTool.error
      : { code: 'AGENT_WEB_SEARCH_FAILED', message: String(nativeTool?.error || '联网搜索失败') };
    const failure = status === 'failed'
      ? toolFailureDiagnostic(step, nativeError, { attempt: 1, round: modelRounds })
      : null;
    const tracedStep = reportTool(step, status, summary, {}, status === 'failed' ? 'AGENT_WEB_SEARCH_FAILED' : '', {
      ...(failure ? { diagnostic: failure.text } : {}),
    });
    if (failure) notifyToolDiagnostic(step, failure, { attempt: 1, round: modelRounds, tracedStep });
  };

  const finishReply = (result, { imageOnly = false } = {}) => {
    // Tool-turn narration is not a final answer. Do not replay it or animate old reasoning after delivery.
    const confirmedFinalText = imageOnly ? '' : String(result.text || '');
    if (!roundEmittedText && confirmedFinalText.trim()) {
      emitTextDelta(confirmedFinalText);
    }
    if (!roundEmittedText.trim() && !artifacts.length) {
      throw kernelError(
        'AI 没有返回有效回答，请重试；如果反复失败，请切换模型。',
        'AGENT_MODEL_OUTPUT_INVALID',
        502,
      );
    }
    const reasoning = result.reasoning || '';
    if (!imageOnly && !result.streamedReasoning && reasoning) emit({ type: 'reasoning_delta', delta: reasoning });
    completeUnderstanding();
    if (hasToolActivity && !imageOnly) {
      upsertStep({
        id: 'stage-compose',
        stage: 'compose',
        status: 'completed',
        summary: '已完成整理',
        ...(Number.isFinite(lastToolFinishedAt) ? { startedAt: lastToolFinishedAt } : {}),
      });
    }
    trace = contract.normalizeTrace({ ...trace, status: 'ready', updatedAt: now() });
    publishTrace();
    const finalResult = {
      status: 'done',
      text: roundEmittedText,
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

  const acceptDriverOutput = () => !effectiveSignal.aborted && trace.status === 'running';
  const sessionOptions = {
    request,
    signal: effectiveSignal,
    onTextDelta: (delta, meta = {}) => {
      if (!delta || !acceptDriverOutput()) return;
      const value = String(delta);
      const phase = String(meta?.phase || '').trim().toLowerCase();
      if (phase === 'commentary' || (roundToolCallDetected && phase !== 'final_answer')) {
        keepPendingNarration();
        roundCommentaryText = clipProcessText(roundCommentaryText + value);
        publishProcessProgress();
        return;
      }
      if (phase === 'final_answer') {
        roundHasExplicitFinalText = true;
        confirmPendingAnswer();
      }
      // An unphased prefix can precede a tool call. Stream its bounded preview
      // in the card, but keep the complete text until its destination is known.
      if (roundToolsOffered && !roundHasExplicitFinalText) {
        roundPendingText += value;
        publishProcessProgress();
        return;
      }
      emitTextDelta(value);
    },
    onReasoningDelta: delta => {
      if (!delta || !acceptDriverOutput()) return;
      roundReasoningEmitted = true;
      emit({ type: 'reasoning_delta', delta: String(delta) });
    },
    onNativeTool(nativeTool) {
      if (acceptDriverOutput()) handleNativeTool(nativeTool);
    },
    onFunctionCall() {
      if (!acceptDriverOutput()) return;
      roundToolCallDetected = true;
      keepPendingNarration();
    },
  };

  try {
    throwIfStopped();
    session = driver.createSession(sessionOptions);
    const understanding = { stage: 'understand', summary: '理解你的需求', status: 'running' };
    upsertStep({ id: 'stage-understand', ...understanding });
    publishTrace();
    emit({ type: 'stage', ...understanding });

    // No fixed model-round cap: explicit tool budgets, wall-clock timeout,
    // and a guard for consecutive zero-execution rounds terminate the run.
    for (let round = 1; ; round += 1) {
      throwIfStopped();
      modelRounds = round;
      nativeToolActivityThisRound = false;
      const actionsBeforeRound = toolCalls;
      // Never offer an action if there is no budget to execute it and return its result.
      if (!finalizeReason && toolCalls >= maxToolActions) finalizeReason = 'tool_action_limit';
      const finalizeOnly = Boolean(finalizeReason);
      let roundTools = finalizeOnly
        ? { functionTools: [], providerTools: [], mcpInstructions: [] }
        : normalizeRoundTools(await waitWithAbort(() => toolRuntime.listTools({ request, round }), effectiveSignal));
      throwIfStopped();
      if (roundTools.functionTools.some(tool => tool.name === AGENT_READY_TOOL_NAME)) {
        throw kernelError(`Agent 工具名称重复：${AGENT_READY_TOOL_NAME}`, 'AGENT_TOOL_DUPLICATE', 400);
      }
      try {
        onRoundTools?.({
          round,
          request,
          finalize: finalizeOnly,
          finalizeReason,
          stalledRounds,
          toolCalls,
          maxToolActions,
          functionTools: roundTools.functionTools.map(tool => ({ name: tool.name, type: tool.type })),
          providerTools: roundTools.providerTools.map(tool => ({ type: tool.type })),
        });
      } catch {}
      const functionOutputs = Array.isArray(pendingRoundOutputs) ? pendingRoundOutputs : null;
      const historyOutputs = toolResultHistory.length
        ? toolResultHistory.map(({ callId, name, output, round, replayRequired }) => ({
          callId,
          name,
          output,
          ...(round ? { round } : {}),
          ...(replayRequired ? { replayRequired: true } : {}),
        }))
        : null;
      pendingRoundOutputs = [];

      let result;
      const attemptedWebSearchSignatures = new Set();
      for (let webSearchAttempt = 0; ; webSearchAttempt += 1) {
        throwIfStopped();
        roundEmittedText = '';
        roundPendingText = '';
        roundToolsOffered = roundTools.functionTools.length > 0 || roundTools.providerTools.length > 0;
        roundHasExplicitFinalText = false;
        roundToolCallDetected = false;
        roundReasoningEmitted = false;
        roundCommentaryText = '';
        webSearchOfferedThisRound = roundTools.providerTools.some(tool => contract.isWebSearchProviderType(tool.type));
        const roundWebSearchSignature = webSearchProviderToolSignature(roundTools.providerTools);
        if (roundWebSearchSignature) attemptedWebSearchSignatures.add(roundWebSearchSignature);
        const nativeStepCountBeforeTurn = nativeSteps.size;
        try {
          result = await waitWithAbort(() => session.runTurn({
            round,
            tools: roundTools.functionTools,
            providerTools: roundTools.providerTools,
            mcpInstructions: roundTools.mcpInstructions,
            functionOutputs,
            historyOutputs,
            workingNote,
            signal: effectiveSignal,
            finalize: finalizeOnly,
            allowEmptyText: artifacts.length > 0,
          }), effectiveSignal);
          throwIfStopped();
          const nativeWebSearchUsed = (Array.isArray(result?.nativeTools) && result.nativeTools.length > 0)
            || nativeSteps.size > nativeStepCountBeforeTurn;
          if (webSearchOfferedThisRound && nativeWebSearchUsed && typeof toolRuntime.markWebSearchAccepted === 'function') {
            try {
              await waitWithAbort(() => toolRuntime.markWebSearchAccepted({
                request,
                round,
                providerTools: roundTools.providerTools,
              }), effectiveSignal);
            } catch (cacheError) {
              if (isAbortLike(cacheError, effectiveSignal)) throw cacheError;
            }
          }
          break;
        } catch (error) {
          const retryableSearchFailure = String(error?.code || '') === 'AGENT_WEB_SEARCH_UNSUPPORTED'
            || error?.webSearchCandidateFailed === true;
          const canTryNextWebSearch = retryableSearchFailure
            && webSearchOfferedThisRound
            && !finalizeOnly
            && webSearchAttempt + 1 < MAX_WEB_SEARCH_CANDIDATES
            && !roundEmittedText
            && !roundPendingText
            && !roundCommentaryText
            && !roundHasExplicitFinalText
            && !roundToolCallDetected
            && !roundReasoningEmitted
            && nativeSteps.size === nativeStepCountBeforeTurn
            && typeof toolRuntime.nextWebSearchProviderTools === 'function';
          if (!canTryNextWebSearch) throw error;
          const nextProviderTools = await waitWithAbort(
            () => toolRuntime.nextWebSearchProviderTools({
              request,
              round,
              providerTools: roundTools.providerTools,
            }),
            effectiveSignal,
          );
          throwIfStopped();
          if (!Array.isArray(nextProviderTools)) throw error;
          if (!nextProviderTools.length) throw error;
          const nextSignature = webSearchProviderToolSignature(nextProviderTools);
          if (!nextSignature || attemptedWebSearchSignatures.has(nextSignature)) throw error;
          roundTools = normalizeRoundTools({
            functionTools: roundTools.functionTools,
            providerTools: nextProviderTools,
            mcpInstructions: roundTools.mcpInstructions,
          });
          attemptedWebSearchSignatures.add(nextSignature);
        }
      }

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
      if (result.nativeTools !== undefined && !Array.isArray(result.nativeTools)) {
        throw kernelError('模型返回的原生工具结构无效，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
      }
      for (const nativeTool of result.nativeTools || []) handleNativeTool(nativeTool);
      if (result.usage && typeof result.usage === 'object') usage = accumulateUsage(usage, result.usage);

      if (!result.functionCalls.length) {
        confirmPendingAnswer();
        commitRoundCommentary();
        return finishReply(result);
      }
      if (roundHasExplicitFinalText) {
        throw kernelError('AI 同时返回了最终回答和工具调用，无法安全继续，请重试。', 'AGENT_MODEL_OUTPUT_INVALID', 502);
      }
      // Some drivers only report calls in the completed response.
      keepPendingNarration();
      if (finalizeOnly) throw toolLimitError();
      const prepared = prepareToolCalls(result.functionCalls, roundTools.functionTools, seenCallIds, maxToolCalls);
      const preparedCalls = prepared.prepared;
      const unavailableCalls = prepared.unavailable;
      const hasUnavailableCalls = unavailableCalls.length > 0;
      const executableCalls = hasUnavailableCalls ? [] : preparedCalls;
      if (hasUnavailableCalls) {
        const offered = roundTools.functionTools.map(tool => tool.name).filter(Boolean).join(',');
        const unavailableIds = new Set(unavailableCalls.map(item => item.callId));
        for (const call of result.functionCalls) {
          if (unavailableIds.has(call.callId)) continue;
          queueToolResult({ callId: call.callId, name: call.name }, orchestratorToolFailure(
            'AGENT_TOOL_LOOP_STOPPED',
            '本轮包含不可用的工具调用，其他调用未执行。请只使用本轮提供的工具重新规划。',
          ));
        }
        for (const item of unavailableCalls) {
          const failure = {
            errorCode: 'AGENT_TOOL_NOT_FOUND',
            statusCode: 400,
            reason: `tool=${item.name}`,
            text: `tool=${item.name}; offered=${offered}`,
          };
          notifyToolDiagnostic({
            callId: item.callId,
            name: item.name,
            descriptor: { capability: 'unknown', stage: 'execute_capability', toolName: item.name },
          }, failure, { attempt: 1, round: modelRounds });
          queueToolResult(item, orchestratorToolFailure(
            'AGENT_TOOL_NOT_FOUND',
            `工具「${item.name}」不在本轮可用工具中。${offered ? `本轮只能调用：${offered}。` : '本轮没有可用工具。'}请改用可用工具，或直接说明无法完成。`,
          ));
        }
      }
      // Only a consistently declared, image-only run may finish without a model reply.
      const batchTarget = imageOnlyBatchTarget(executableCalls);
      if (round === 1) imageOnlyTarget = batchTarget;
      if (nativeSteps.size || imageOnlyTarget !== batchTarget) imageOnlyTarget = 0;
      if (modelRounds > 1) {
        const commentary = String(roundCommentaryText || '').trim();
        const responseText = String(result.text || '').trim();
        const noteSource = [commentary, responseText && !commentary.includes(responseText) ? responseText : '']
          .filter(Boolean)
          .join('\n');
        captureWorkingNote(noteSource);
      }
      commitRoundCommentary(result);
      completeUnderstanding();

      // Independent reads can skip a blocked call. A batch with side effects must fit
      // before dispatch and must not continue past a blocked prerequisite.
      const readOnlyBatch = executableCalls.every(item => item.readOnly);
      if (!readOnlyBatch && executableCalls.length > maxToolActions - toolCalls) throw toolLimitError();
      if (executableCalls.length) hasToolActivity = true;
      let roundMadeProgress = nativeToolActivityThisRound;
      let stopBatch = false;
      let skippedThisRound = hasUnavailableCalls ? result.functionCalls.length : 0;
      const parallelReadBatch = readOnlyBatch
        && executableCalls.length > 1
        && executableCalls.length <= maxToolActions - toolCalls
        && executableCalls.every(item => item.reusable && !item.selector)
        && executableCalls.every(item => item.name !== contract.AGENT_TOOL_NAMES.webSearch)
        && new Set(executableCalls.map(item => item.duplicateKey)).size === executableCalls.length
        && executableCalls.every(item => !callAttempts.has(item.duplicateKey));
      if (parallelReadBatch) {
        for (let offset = 0; offset < executableCalls.length; offset += MAX_PARALLEL_READ_TOOL_CALLS) {
          throwIfStopped();
          const chunk = executableCalls.slice(offset, offset + MAX_PARALLEL_READ_TOOL_CALLS);
          const settled = await Promise.allSettled(chunk.map(item => {
            const attempt = { reusable: item.reusable, selector: item.selector, failures: 0, round };
            callAttempts.set(item.duplicateKey, attempt);
            toolCalls += 1;
            return dispatchTool(item, attempt, round);
          }));
          let fatal = null;
          for (let index = 0; index < settled.length; index += 1) {
            const item = chunk[index];
            const result = settled[index];
            if (result.status === 'rejected') {
              if (isAbortLike(result.reason, effectiveSignal)) { throwIfStopped(); throw result.reason; }
              throw result.reason;
            }
            const outcome = result.value;
            if (outcome.kind === 'aborted') {
              throwIfStopped();
              throw outcome.error;
            }
            if (outcome.kind === 'fatal') {
              fatal = { item, outcome };
              continue;
            }
            if (outcome.artifacts?.length) artifacts.push(...outcome.artifacts);
            if (outcome.output !== undefined) queueToolResult(item, outcome.output);
            if (noteToolOutcome(item, outcome)) roundMadeProgress = true;
          }
          if (fatal) throw createAgentKernelErrorFromTool(fatal.outcome.error, fatal.item.descriptor);
        }
      } else {
        let prerequisiteFailed = false;
        for (const item of executableCalls) {
          throwIfStopped();
          const skipCall = output => {
            skippedThisRound += 1;
            queueToolResult(item, output);
            stopBatch = !readOnlyBatch;
          };
          if (stopBatch || (prerequisiteFailed && !item.readOnly)) {
            // Suppress side effects from the stale plan. The model receives the
            // skipped call's failure and can choose a corrected action next turn.
            skippedThisRound += 1;
            queueToolResult(item, orchestratorToolFailure(
              'AGENT_TOOL_LOOP_STOPPED', '前序调用未成功，本次操作未执行。',
            ));
            continue;
          }
          if (item.name === contract.AGENT_TOOL_NAMES.webSearch && webSearchCalls >= MAX_WEB_SEARCH_CALLS) {
            skipCall(orchestratorToolFailure(
              'AGENT_WEB_SEARCH_LIMIT_REACHED',
              '本任务已经调用过联网搜索，不能再次搜索。请直接基于已返回的搜索结果回答；不要重复搜索或编造来源。',
            ));
            stopBatch = true;
            continue;
          }

          const previous = callAttempts.get(item.duplicateKey);
          if (previous && (!previous.reusable || !item.reusable)) {
            skipCall(orchestratorToolFailure('AGENT_REPEATED_TOOL_CALL', '该状态变更或外部能力已经调用过，不能自动重复相同调用。请基于已有结果回答。'));
            continue;
          }
          if (previous?.content && item.freshRead && previous.round === round) {
            skipCall(previous.content);
            continue;
          }
          if (previous?.content && !item.freshRead) {
            skipCall(appendToolGuidance(
              previous.content,
              '相同工具与参数的结果已经返回，请直接使用已有结果，不要再次调用相同工具。',
            ));
            continue;
          }
          if (previous?.timedOut) {
            skipCall(orchestratorToolFailure('AGENT_TOOL_TIMEOUT', '该调用已超时，未重复执行。请说明尚未确认的结果。'));
            continue;
          }
          if (previous?.failures >= MAX_IDENTICAL_TOOL_CALLS) {
            skipCall(orchestratorToolFailure('AGENT_TOOL_LOOP_STOPPED', '相同工具调用已多次失败，请按错误提示调整参数或方案；不要重复相同调用，必要时直接说明缺少的条件。'));
            continue;
          }
          // Account for cache hits first. Each omitted read still needs a matching
          // output so the next turn can consume the evidence already collected.
          if (toolCalls >= maxToolActions) {
            if (!readOnlyBatch) throw toolLimitError();
            skipCall(orchestratorToolFailure('AGENT_TOOL_LIMIT_EXCEEDED', '已达到调用上限，本次查询未执行。请基于已返回的结果回答，并说明未查询的部分。'));
            continue;
          }
          if (item.selector) {
            // A → B → A may restore the right batch. Repeating A → B without
            // executing a business tool in between provides no new evidence.
            const transition = JSON.stringify([lastSelection, item.duplicateKey]);
            if (selectionTransitions.has(transition)) {
              skipCall(orchestratorToolFailure('AGENT_TOOL_NO_PROGRESS', '没有获得新的工具或结果，请根据已有信息回答。'));
              continue;
            }
            selectionTransitions.add(transition);
            lastSelection = item.duplicateKey;
          } else {
            selectionTransitions.clear();
          }
          // Only the current selector is reusable. A write can take effect even if its reply is lost.
          if (item.selector || item.descriptor.effect === 'state_change') {
            for (const [key, record] of callAttempts) {
              if (record.reusable && record.selector === item.selector) callAttempts.delete(key);
            }
          }
          const attempt = previous || { reusable: item.reusable, selector: item.selector, failures: 0 };
          attempt.round = round;
          callAttempts.set(item.duplicateKey, attempt);
          if (item.name === contract.AGENT_TOOL_NAMES.webSearch) webSearchCalls += 1;
          toolCalls += 1;
          const outcome = await dispatchTool(item, attempt, round);
          if (outcome.kind === 'aborted') {
            throwIfStopped();
            throw outcome.error;
          }
          if (outcome.kind === 'fatal') {
            throw createAgentKernelErrorFromTool(outcome.error, item.descriptor);
          }
          if (outcome.artifacts?.length) artifacts.push(...outcome.artifacts);
          if (outcome.output !== undefined) queueToolResult(item, outcome.output);
          if (noteToolOutcome(item, outcome)) roundMadeProgress = true;
          if (outcome.kind === 'failure') prerequisiteFailed = true;
          if (imageOnlyTarget && (outcome.kind !== 'success' || outcome.artifacts?.length !== imageBatchCount(item.args))) {
            imageOnlyTarget = 0;
          }
          if (outcome.timedOut && !readOnlyBatch) stopBatch = true;
        }
      }

      const executedThisRound = toolCalls - actionsBeforeRound;
      const executedWithoutNewEvidence = executedThisRound > 0 && !roundMadeProgress;
      const madeProgress = executedThisRound > 0 && !executedWithoutNewEvidence;
      const nextStalledRounds = madeProgress ? 0 : stalledRounds + 1;
      try {
        onRoundFinished?.({
          round,
          request,
          executed: executedThisRound,
          skipped: skippedThisRound,
          stalledRounds: nextStalledRounds,
          toolCalls,
          maxToolActions,
          finalizeReason,
        });
      } catch {}
      if (!stopBatch && imageOnlyTarget > 0 && artifacts.length === imageOnlyTarget) {
        throwIfStopped();
        return finishReply(result, { imageOnly: true });
      }
      if (nextStalledRounds < MAX_STALLED_ROUNDS) {
        const guidance = [];
        if (executedWithoutNewEvidence) {
          guidance.push('本轮工具调用没有获得新证据。不要继续换关键词重复查询；请基于已有证据回答，或换用不同的能力/信息源，必要时直接说明缺少的条件。');
        }
        let budgetNoticeAdded = false;
        const remainingToolCalls = Math.max(0, maxToolActions - toolCalls);
        const noticeThreshold = maxToolActions >= 4 ? Math.max(2, Math.floor(maxToolActions * 0.2)) : 0;
        if (!budgetNoticeSent && remainingToolCalls > 0 && remainingToolCalls <= noticeThreshold) {
          guidance.push(`当前剩余工具调用 ${remainingToolCalls}/${maxToolActions} 次。请优先基于已有证据收敛；只有仍缺少关键证据时才继续调用工具，不要重复查询相同内容。`);
          budgetNoticeAdded = true;
        }
        if (guidance.length && appendRoundGuidance(guidance.join('\n')) && budgetNoticeAdded) {
          budgetNoticeSent = true;
        }
      }
      if (madeProgress) {
        stalledRounds = 0;
      } else {
        stalledRounds = nextStalledRounds;
        if (stalledRounds >= MAX_STALLED_ROUNDS) {
          throw kernelError(
            contract.AGENT_ERROR_MESSAGES.noProgress,
            'AGENT_TOOL_NO_PROGRESS',
            502,
          );
        }
      }
    }

  } catch (error) {
    const errorCode = String(error?.code || '');
    const cancelled = !timedOut
      && (!!signal?.aborted || ['AGENT_CANCELLED', 'JOB_CANCELLED', 'JOB_STOPPED'].includes(errorCode));
    const failure = timedOut
      ? (timeoutError || kernelError('任务运行超过时限，已停止。', 'AGENT_RUN_TIMEOUT', 504))
      : cancelled
        ? abortError('任务已停止')
        : (error instanceof Error ? error : kernelError('任务失败，请稍后重试。', 'AGENT_FAILED', 502));
    const summary = cancelled ? '任务已停止' : kernelFailureSummary(failure);
    const failedAt = traceStepNow();
    const steps = trace.steps.map(step => {
      if (step.status !== 'running') return step;
      const startedAt = Number(step.startedAt);
      const hasStartedAt = Number.isFinite(startedAt) && startedAt >= 0;
      return {
        ...step,
        status: 'failed',
        summary,
        ...(hasStartedAt ? {
          startedAt: Math.floor(startedAt),
          durationMs: Math.max(0, failedAt - Math.floor(startedAt)),
        } : {}),
      };
    });
    trace = contract.normalizeTrace({ ...trace, steps, status: cancelled ? 'cancelled' : 'failed' });
    publishTrace();
    emit({ type: cancelled ? 'cancelled' : 'failed', summary, status: 'failed' });
    throw failure;
  } finally {
    clearTimeout(timeoutHandle);
    signal?.removeEventListener?.('abort', onExternalAbort);
    try { await session?.close?.(); } catch {}
  }
}
module.exports = {
  MAX_TOOL_DEFINITION_BYTES,
  MAX_IDENTICAL_TOOL_CALLS,
  MAX_STALLED_ROUNDS,
  kernelError,
  abortError,
  isAbortLike,
  normalizeToolOutput,
  normalizeExecutionResult,
  parseToolArguments,
  unwrapNestedToolArguments,
  safeToolFailure,
  isFatalToolError,
  runAgentKernel,
};
