(function initChatUIAgentContract(root, factory) {
  'use strict';

  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  const registry = root?.[Symbol.for('chatui.module-registry.v1')]?.get('moduleRegistry');
  if (registry?.register) registry.register('agentContract', api);
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function createChatUIAgentContract() {
  'use strict';

  const AGENT_RUN_VERSION = 'agent_run.v1';
  const AGENT_EVENT_VERSION = 'agent_event.v1';
  const AGENT_TRACE_VERSION = 'agent_trace.v1';
  // The default stays 64; operators can raise it to 256 through the documented environment variables.
  const AGENT_TOOL_LIMIT_MAX = 256;
  const AGENT_MAX_TOOL_CALLS = 64;
  const AGENT_MAX_TOOL_ACTIONS = 64;
  const AGENT_WEB_SEARCH_MAX_CALLS = 1;
  const AGENT_MCP_TOOL_BATCH_SIZE = 128;
  const AGENT_READY_TOOL_NAME = 'chatui_ready_to_answer';
  const AGENT_MCP_TOOLS_PER_TURN = 128;
  const AGENT_MCP_TIMEOUT_DEFAULT_MS = 30 * 1000;
  const AGENT_MCP_TIMEOUT_MAX_MS = 120 * 1000;
  const AGENT_TOOL_DEFINITION_BUDGET = 512 * 1024;
  const AGENT_TOOL_OUTPUT_BUDGET = 512 * 1024;
  const AGENT_TOOL_RESULT_CONTEXT_BUDGET = 512 * 1024;
  const MCP_SELECTOR_DESCRIPTION_MAX = 16 * 1024;
  const AGENT_RUN_TIMEOUT_MAX_MS = 30 * 60 * 1000;
  const AGENT_RUN_TIMEOUT_DEFAULT_MS = AGENT_RUN_TIMEOUT_MAX_MS;
  const AGENT_BUILTIN_TOOL_TIMEOUT_MS = 10 * 60 * 1000;
  const AGENT_MAX_MCP_CLIENT_TOKENS = 64;
  const AGENT_MAX_MCP_CLIENT_TOKEN_LENGTH = 4096;
  const AGENT_MAX_RESOURCES = 64;
  const AGENT_IMAGE_PER_CALL_DEFAULT = 1;
  const AGENT_IMAGE_PER_CALL_MAX = 4;
  const AGENT_IMAGE_TASK_MAX = 16;
  const AGENT_IMAGE_TASK_MAX_BYTES = 64 * 1024 * 1024;
  const AGENT_READABLE_IMAGE_MIMES = Object.freeze([
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'image/bmp',
    'image/svg+xml',
    'image/avif',
    'image/heic',
    'image/heif',
  ]);
  const AGENT_EDITABLE_IMAGE_MIMES = Object.freeze([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
  ]);
  const AGENT_MAX_MESSAGES = 512;
  const AGENT_MAX_EVENT_TEXT = 240;
  const AGENT_MAX_TRACE_DIAGNOSTIC = 2048;
  const AGENT_MAX_TRACE_PROGRESS_TEXT = 16 * 1024;
  const AGENT_MAX_TRACE_STREAM_TEXT = 64 * 1024;
  // The Responses driver bounds each upstream response to 8 MiB. The event
  // delta cap must not be smaller, otherwise a complete non-streaming text
  // block would be silently truncated before reaching the Job state.
  const AGENT_MAX_MODEL_RESPONSE_BYTES = 8 * 1024 * 1024;
  const AGENT_MAX_EVENT_DELTA = AGENT_MAX_MODEL_RESPONSE_BYTES;
  const HISTORY_RESOURCE_MARKER_PREFIX = '[[chatui-history-resource:';
  const HISTORY_RESOURCE_MARKER_SUFFIX = ']]';
  const HISTORY_RESOURCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
  const AGENT_INTERRUPTED_TURN_NOTICE = '[上一用户请求已中断或已被后续用户消息取代，尚未完成。该请求只属于历史记录，不是当前任务；不得继续执行旧请求、把它合并到当前任务，或仅因旧请求及其历史附件调用工具。只有当前最新用户消息明确要求继续、重试、补充、纠正或指代该历史请求时，才可按本轮要求承接。]';

  const AGENT_MODES = Object.freeze(['auto', 'chat', 'image', 'edit_image']);
  const AGENT_MESSAGE_ROLES = Object.freeze(['system', 'user', 'assistant']);
  const AGENT_REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
  const AGENT_CAPABILITIES = Object.freeze(['chat', 'mcp', 'image', 'web_search']);
  const AGENT_WEB_SEARCH_PROVIDER_TYPES = Object.freeze([
    'web_search',
    'web_search_preview',
    'deepseek_web_search',
    'deepseek_read_url',
  ]);
  const AGENT_WEB_SEARCH_METHODS = Object.freeze({
    WEB_SEARCH: 'web_search',
    DEEPSEEK_WEB: 'deepseek_web',
  });
  const AGENT_WEB_SEARCH_METHOD_TOOLS = Object.freeze({
    web_search: Object.freeze([Object.freeze({ type: 'web_search' })]),
    deepseek_web: Object.freeze([
      Object.freeze({ type: 'deepseek_web_search' }),
      Object.freeze({ type: 'deepseek_read_url' }),
    ]),
  });
  const AGENT_EVENT_TYPES = Object.freeze([
    'stage',
    'tool_started',
    'tool_finished',
    'tool_failed',
    'text_delta',
    'text_reset',
    'reasoning_delta',
    'completed',
    'failed',
    'cancelled',
  ]);
  const AGENT_STAGES = Object.freeze({
    prepare: '准备上下文',
    understand: '理解你的需求',
    select_capability: '选择能力',
    execute_capability: '调用能力',
    compose: '整理回答',
  });
  const AGENT_STAGE_KEYS = Object.freeze(Object.keys(AGENT_STAGES));
  const AGENT_TOOL_NAMES = Object.freeze({
    mcpSelectServer: 'mcp_select_server',
    resourceRead: 'resource_read',
    imageGenerate: 'image_generate',
    imageEdit: 'image_edit',
    webSearch: 'search_web',
  });
  const AGENT_ERROR_MESSAGES = Object.freeze({
    misunderstood: 'AI 没理解这条请求，请重试；如果还无法理解，请切换更强模型。',
    unavailableCapability: 'AI 请求了当前不可用的功能，请重试；如果反复失败，请检查插件配置或切换更强模型。',
    invalidOutput: 'AI 返回的内容无法理解，请重试；如果反复失败，请切换模型。',
    repeatedToolCall: 'AI 在重复调用同一能力，已停止继续尝试。请缩小问题范围或补充更明确的定位信息后重试。',
    noProgress: 'AI 连续多轮未执行有效操作，已停止。请缩小问题范围或补充更明确的定位信息后重试。',
  });

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function stringValue(value = '', limit = 0) {
    const text = String(value ?? '').trim();
    return limit > 0 ? text.slice(0, limit) : text;
  }

  function isReadableImageMime(value = '') {
    return AGENT_READABLE_IMAGE_MIMES.includes(stringValue(value).toLowerCase());
  }

  function isEditableImageMime(value = '') {
    return AGENT_EDITABLE_IMAGE_MIMES.includes(stringValue(value).toLowerCase());
  }

  function clipTraceStreamText(value = '') {
    const raw = String(value ?? '');
    return raw.length > AGENT_MAX_TRACE_STREAM_TEXT
      ? raw.slice(-AGENT_MAX_TRACE_STREAM_TEXT)
      : raw;
  }

  function normalizeTraceCount(value, { allowZero = false } = {}) {
    if (value === undefined || value === null || value === '') return null;
    const numeric = Number(value);
    if (!Number.isSafeInteger(numeric) || numeric < (allowZero ? 0 : 1)) return null;
    return Math.min(100000, numeric);
  }

  function normalizeTraceTiming(value) {
    if (value === undefined || value === null) return null;
    if (typeof value === 'string' && !value.trim()) return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0) return null;
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(numeric));
  }

  function createHistoryResourceMarker(resourceId = '') {
    const id = stringValue(resourceId);
    return id && HISTORY_RESOURCE_ID_PATTERN.test(id)
      ? HISTORY_RESOURCE_MARKER_PREFIX + id + HISTORY_RESOURCE_MARKER_SUFFIX
      : '';
  }

  function parseHistoryResourceMarker(value = '') {
    const marker = String(value ?? '');
    return marker.startsWith(HISTORY_RESOURCE_MARKER_PREFIX) && marker.endsWith(HISTORY_RESOURCE_MARKER_SUFFIX)
      && HISTORY_RESOURCE_ID_PATTERN.test(marker.slice(HISTORY_RESOURCE_MARKER_PREFIX.length, -HISTORY_RESOURCE_MARKER_SUFFIX.length))
      ? marker.slice(HISTORY_RESOURCE_MARKER_PREFIX.length, -HISTORY_RESOURCE_MARKER_SUFFIX.length)
      : '';
  }

  function isInterruptedTurnStatus(value = '') {
    const status = String(value ?? '').trim();
    if (!status) return false;
    return status === '用户停止'
      || status === '任务已停止，请重新发送或继续新任务'
      || /^任务已停止(?:…)?(?:\s*已等待\s*\d+\s*秒…?)?$/u.test(status);
  }

  function normalizeMcpClientToken(value = '') {
    const raw = String(value ?? '').trim();
    if (!raw) return '';
    const match = raw.match(/^Bearer(?:\s+([\s\S]+))?$/i);
    const token = String(match ? match[1] || '' : raw).trim();
    if (!token || token.length > AGENT_MAX_MCP_CLIENT_TOKEN_LENGTH || /\s/.test(token)) return null;
    return token;
  }

  function traceProgressText(value = '') {
    const raw = String(value ?? '');
    return raw.length > AGENT_MAX_TRACE_PROGRESS_TEXT
      ? raw.slice(-AGENT_MAX_TRACE_PROGRESS_TEXT)
      : raw;
  }

  function uniqueStrings(values = [], limit = 0) {
    const result = [];
    const seen = new Set();
    for (const item of Array.isArray(values) ? values : []) {
      const value = stringValue(item);
      if (!value || seen.has(value)) continue;
      seen.add(value);
      result.push(value);
      if (limit > 0 && result.length >= limit) break;
    }
    return result;
  }

  function utf8ByteLength(value = '') {
    let bytes = 0;
    for (const character of String(value ?? '')) {
      const codePoint = character.codePointAt(0);
      bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    }
    return bytes;
  }

  // An optional wait is a transport control only for read-only tools that declare it.
  function supportsMcpWait(tool) {
    return tool?.risk === 'read' && tool.inputSchema?.properties?.waitSeconds?.type === 'integer'
      && !tool.inputSchema.required?.includes('waitSeconds');
  }

  function assertAgentToolDescriptor(descriptor) {
    const invalid = (message, code = 'AGENT_TOOL_DESCRIPTOR_INVALID') => {
      const error = new TypeError(message);
      error.code = code;
      error.statusCode = 400;
      throw error;
    };
    if (!isPlainObject(descriptor)) invalid('Agent tool descriptor must be an object');
    if (typeof descriptor.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(descriptor.name)) {
      invalid('Agent tool name is invalid');
    }
    if (typeof descriptor.title !== 'string' || !descriptor.title.trim()) invalid('Agent tool title is required');
    if (typeof descriptor.description !== 'string' || !descriptor.description.trim()) {
      invalid('Agent tool description is required');
    }
    if (!isPlainObject(descriptor.inputSchema)) invalid('Agent tool inputSchema is required');
    if (typeof descriptor.source !== 'string' || !['builtin', 'mcp', 'provider'].includes(descriptor.source)) {
      invalid('Agent tool source is invalid');
    }
    if (typeof descriptor.capability !== 'string' || !AGENT_CAPABILITIES.includes(descriptor.capability)) {
      invalid('Agent tool capability is invalid');
    }
    if (typeof descriptor.stage !== 'string' || !AGENT_STAGE_KEYS.includes(descriptor.stage)) {
      invalid('Agent tool stage is invalid');
    }
    if (typeof descriptor.risk !== 'string' || !['read', 'write', 'destructive', 'external'].includes(descriptor.risk)) {
      invalid('Agent tool risk is invalid');
    }
    if (typeof descriptor.effect !== 'string' || !['none', 'state_change'].includes(descriptor.effect)) {
      invalid('Agent tool effect is invalid');
    }
    if (typeof descriptor.cachePolicy !== 'string' || !['reuse', 'never'].includes(descriptor.cachePolicy)) {
      invalid('Agent tool cachePolicy is invalid');
    }
    if (descriptor.repeatPolicy !== undefined
      && (typeof descriptor.repeatPolicy !== 'string' || !['standard', 'polling'].includes(descriptor.repeatPolicy))) {
      invalid('Agent tool repeatPolicy is invalid');
    }
    if (typeof descriptor.toolName !== 'string' || !descriptor.toolName.trim() || descriptor.toolName.slice(0, 120) !== descriptor.toolName) {
      invalid('Agent tool toolName is required');
    }
    if (descriptor.serverName !== undefined
      && (typeof descriptor.serverName !== 'string' || descriptor.serverName.slice(0, 120) !== descriptor.serverName)) {
      invalid('Agent tool serverName is invalid');
    }
    if (typeof descriptor.timeoutMs !== 'number' || !Number.isFinite(descriptor.timeoutMs)
      || descriptor.timeoutMs <= 0 || descriptor.timeoutMs > AGENT_RUN_TIMEOUT_MAX_MS) {
      invalid('Agent tool timeoutMs is invalid');
    }
    if (typeof descriptor.outputBudgetBytes !== 'number' || !Number.isFinite(descriptor.outputBudgetBytes)
      || descriptor.outputBudgetBytes <= 0 || descriptor.outputBudgetBytes > AGENT_TOOL_OUTPUT_BUDGET) {
      invalid('Agent tool outputBudgetBytes is invalid');
    }
    return descriptor;
  }

  function serializedResponsesTool(tool = {}) {
    const type = typeof tool.type === 'string' ? tool.type.trim() : '';
    if (!type) return null;
    if (type === 'web_search' || type === 'web_search_preview') return { type: 'web_search' };
    if (isDeepSeekWebProviderType(type)) return { type };
    if (type !== 'function') return null;
    if (typeof tool.name !== 'string' || !tool.name.trim() || !isPlainObject(tool.inputSchema)) return null;
    return {
      type: 'function',
      name: tool.name.trim(),
      description: typeof tool.description === 'string' ? tool.description.trim() : '',
      parameters: tool.inputSchema,
    };
  }

  function isWebSearchProviderType(value = '') {
    const type = typeof value === 'string' ? value.trim() : '';
    return AGENT_WEB_SEARCH_PROVIDER_TYPES.includes(type);
  }

  function isDeepSeekWebProviderType(value = '') {
    const type = typeof value === 'string' ? value.trim() : '';
    return type === 'deepseek_web_search' || type === 'deepseek_read_url';
  }

  function webSearchMethodForTools(tools = []) {
    const list = Array.isArray(tools) ? tools : [];
    const types = list.map(tool => (typeof tool === 'string' ? tool : tool?.type)).filter(Boolean);
    if (types.some(type => type === 'deepseek_web_search' || type === 'deepseek_read_url')) {
      return AGENT_WEB_SEARCH_METHODS.DEEPSEEK_WEB;
    }
    if (types.some(type => type === 'web_search' || type === 'web_search_preview')) {
      return AGENT_WEB_SEARCH_METHODS.WEB_SEARCH;
    }
    return '';
  }

  function webSearchProviderToolCandidates(model = '') {
    const modelName = String(model ?? '').trim().toLowerCase();
    const methods = modelName.startsWith('deepseek')
      ? [AGENT_WEB_SEARCH_METHODS.DEEPSEEK_WEB, AGENT_WEB_SEARCH_METHODS.WEB_SEARCH]
      : [AGENT_WEB_SEARCH_METHODS.WEB_SEARCH, AGENT_WEB_SEARCH_METHODS.DEEPSEEK_WEB];
    return methods.map(method => ({
      method,
      tools: AGENT_WEB_SEARCH_METHOD_TOOLS[method].map(tool => ({ ...tool })),
    }));
  }

  function webSearchProviderTools(model = '') {
    return webSearchProviderToolCandidates(model)[0].tools;
  }

  function responsesToolsByteLength(functionTools = [], providerTools = []) {
    const definitions = [];
    for (const tool of Array.isArray(functionTools) ? functionTools : []) {
      const serialized = serializedResponsesTool({ ...(isPlainObject(tool) ? tool : {}), type: 'function' });
      if (serialized) definitions.push(serialized);
    }
    for (const tool of Array.isArray(providerTools) ? providerTools : []) {
      const serialized = serializedResponsesTool(tool);
      if (serialized) definitions.push(serialized);
    }
    return definitions.length ? utf8ByteLength(JSON.stringify(definitions)) : 0;
  }

  function normalizeMode(value) {
    if (typeof value !== 'string') return '';
    const mode = value.trim();
    return AGENT_MODES.includes(mode) ? mode : '';
  }

  function normalizeReasoningOptions(options) {
    if (options === undefined || options === null) {
      return { reasoningEnabled: false, reasoningEffort: 'none', imageSize: '', imageStylePrompt: '' };
    }
    if (!isPlainObject(options)) return null;
    if (options.reasoningEnabled !== undefined && typeof options.reasoningEnabled !== 'boolean') return null;
    const enabled = options.reasoningEnabled === true;
    let effort = 'none';
    if (enabled) {
      if (typeof options.reasoningEffort !== 'string' || !AGENT_REASONING_EFFORTS.includes(options.reasoningEffort)) return null;
      effort = options.reasoningEffort;
    } else if (options.reasoningEffort !== undefined && options.reasoningEffort !== 'none') {
      return null;
    }
    if (options.imageSize !== undefined && typeof options.imageSize !== 'string') return null;
    if (options.imageStylePrompt !== undefined && typeof options.imageStylePrompt !== 'string') return null;
    const imageSize = options.imageSize === undefined ? '' : options.imageSize.trim();
    if (imageSize.length > 32) return null;
    const imageStylePrompt = options.imageStylePrompt === undefined ? '' : options.imageStylePrompt.trim();
    if (imageStylePrompt.length > 4000) return null;
    return {
      reasoningEnabled: enabled,
      reasoningEffort: effort,
      imageSize,
      imageStylePrompt,
    };
  }

  function normalizeMessagePart(part) {
    if (!isPlainObject(part) || typeof part.type !== 'string') return null;
    const type = part.type.trim();
    if (type === 'text' || type === 'input_text') {
      if (typeof part.text !== 'string') return null;
      return { type, text: part.text };
    }
    if (type === 'image_url') {
      let url = '';
      let detail = '';
      if (isPlainObject(part.image_url)) {
        if (typeof part.image_url.url !== 'string') return null;
        url = part.image_url.url.trim();
        if (part.image_url.detail !== undefined) {
          if (typeof part.image_url.detail !== 'string') return null;
          detail = part.image_url.detail.trim();
        }
      } else if (typeof part.image_url === 'string') {
        url = part.image_url.trim();
      } else {
        return null;
      }
      if (!url) return null;
      if (!detail && part.detail !== undefined) {
        if (typeof part.detail !== 'string') return null;
        detail = part.detail.trim();
      }
      if (detail && !['low', 'high', 'auto'].includes(detail)) return null;
      return {
        type,
        image_url: {
          url,
          ...(detail ? { detail } : {}),
        },
      };
    }
    if (type === 'input_image') {
      let url = '';
      let detail = '';
      if (typeof part.image_url === 'string') url = part.image_url.trim();
      else if (isPlainObject(part.image_url) && typeof part.image_url.url === 'string') url = part.image_url.url.trim();
      else if (typeof part.url === 'string') url = part.url.trim();
      else return null;
      if (!url) return null;
      if (typeof part.detail === 'string') detail = part.detail.trim();
      else if (part.detail !== undefined) return null;
      if (detail && !['low', 'high', 'auto'].includes(detail)) return null;
      return {
        type,
        image_url: url,
        ...(detail ? { detail } : {}),
      };
    }
    if (type === 'input_file') {
      const fileData = typeof part.file_data === 'string' ? part.file_data.trim()
        : typeof part.fileData === 'string' ? part.fileData.trim() : '';
      if (!fileData) return null;
      const filename = typeof part.filename === 'string' ? part.filename.trim()
        : typeof part.name === 'string' ? part.name.trim() : '';
      if (!filename || filename.length > 240) return null;
      if (part.detail !== undefined && typeof part.detail !== 'string') return null;
      const detail = typeof part.detail === 'string' ? part.detail.trim().slice(0, 32) : '';
      return {
        type,
        filename,
        file_data: fileData,
        ...(detail ? { detail } : {}),
      };
    }
    return null;
  }

  function normalizeMessage(message) {
    if (!isPlainObject(message) || typeof message.role !== 'string') return null;
    const role = message.role.trim();
    if (!AGENT_MESSAGE_ROLES.includes(role)) return null;
    const content = message.content;
    if (typeof content === 'string') return { role, content };
    if (!Array.isArray(content) || !content.length) return null;
    const parts = content.map(normalizeMessagePart);
    if (parts.some(part => !part)) return null;
    return { role, content: parts };
  }

  function normalizeResource(resource) {
    if (!isPlainObject(resource)) return null;
    if (typeof resource.id !== 'string' || resource.id !== resource.id.trim()) return null;
    const id = resource.id;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id)) return null;
    if (typeof resource.type !== 'string') return null;
    const type = resource.type.trim();
    if (!['image', 'file'].includes(type)) return null;
    if (typeof resource.name !== 'string' || !resource.name.trim() || resource.name.length > 240) return null;
    const name = resource.name.trim();
    if (typeof resource.mime !== 'string') return null;
    const mime = resource.mime.trim().toLowerCase();
    if (type === 'image') {
      if (!isReadableImageMime(mime)) return null;
    } else if (!/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(mime)) {
      return null;
    }
    if (typeof resource.source !== 'string') return null;
    const source = resource.source.trim();
    if (!['current', 'quoted', 'history', 'context'].includes(source)) return null;
    const item = { id, type, name, mime, source };
    if (resource.sourceIndex !== undefined && resource.sourceIndex !== null) {
      if (typeof resource.sourceIndex !== 'number' || !Number.isSafeInteger(resource.sourceIndex)
        || resource.sourceIndex <= 0 || resource.sourceIndex > 100000) return null;
      item.sourceIndex = resource.sourceIndex;
    }
    if (resource.referenceId !== undefined && resource.referenceId !== null) {
      if (typeof resource.referenceId !== 'string' || resource.referenceId !== resource.referenceId.trim()) return null;
      if (resource.referenceId) {
        if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(resource.referenceId)) return null;
        item.referenceId = resource.referenceId;
      }
    }
    if (resource.deferred !== undefined && typeof resource.deferred !== 'boolean') return null;
    const deferred = resource.deferred === true;
    if (deferred) item.deferred = true;
    if (resource.bytes !== undefined && resource.bytes !== null) {
      if (!Number.isSafeInteger(resource.bytes) || resource.bytes <= 0 || resource.bytes > 128 * 1024 * 1024) return null;
      item.bytes = resource.bytes;
    }
    if (resource.textChars !== undefined && resource.textChars !== null) {
      if (!Number.isSafeInteger(resource.textChars) || resource.textChars <= 0 || resource.textChars > 100000000) return null;
      item.textChars = resource.textChars;
    }
    for (const key of ['textTruncated', 'textUnavailable']) {
      if (resource[key] === undefined || resource[key] === null) continue;
      if (typeof resource[key] !== 'boolean') return null;
      if (resource[key]) item[key] = true;
    }
    if (resource.anchor !== undefined && resource.anchor !== null) {
      const anchor = resource.anchor;
      if (!isPlainObject(anchor)
        || !Number.isSafeInteger(anchor.messageIndex) || anchor.messageIndex < 0 || anchor.messageIndex > 100000
        || !Number.isSafeInteger(anchor.itemIndex) || anchor.itemIndex <= 0 || anchor.itemIndex > 100000) return null;
      item.anchor = { messageIndex: anchor.messageIndex, itemIndex: anchor.itemIndex };
    }
    const dataValues = [];
    for (const key of ['data', 'dataUrl', 'fileData']) {
      if (resource[key] === undefined || resource[key] === null) continue;
      if (typeof resource[key] !== 'string') return null;
      const value = resource[key].trim();
      if (value) dataValues.push(value);
    }
    if (dataValues.some(value => value !== dataValues[0])) return null;
    const data = dataValues[0] || '';
    if (resource.text !== undefined && resource.text !== null && typeof resource.text !== 'string') return null;
    const text = typeof resource.text === 'string' && resource.text.trim() ? resource.text : '';
    if (data) item.data = data;
    if (text) item.text = text;
    if (deferred && (item.data || item.text)) return null;
    if (!deferred && !item.data && !item.text) return null;
    for (const key of ['width', 'height']) {
      if (resource[key] === undefined || resource[key] === null) continue;
      if (typeof resource[key] !== 'number' || !Number.isInteger(resource[key])
        || resource[key] <= 0 || resource[key] > 100000) return null;
      item[key] = resource[key];
    }
    if (type === 'image' && source === 'context' && (!item.sourceIndex || !item.referenceId)) return null;
    return item;
  }

  function normalizeMcpCapability(value) {
    if (value === undefined || value === null) {
      return { enabled: false, allowedToolIds: [], clientTokens: {} };
    }
    if (!isPlainObject(value)) return null;
    if (value.enabled !== undefined && typeof value.enabled !== 'boolean') return null;
    const selectionMode = value.selectionMode === undefined ? 'explicit' : String(value.selectionMode).trim();
    if (!['explicit', 'default'].includes(selectionMode)) return null;
    const rawToolIds = value.allowedToolIds === undefined ? [] : value.allowedToolIds;
    if (!Array.isArray(rawToolIds)) return null;
    const toolIds = [];
    const seenToolIds = new Set();
    for (const rawToolId of rawToolIds) {
      if (typeof rawToolId !== 'string') return null;
      const toolId = rawToolId.trim();
      if (!/^[a-z][a-z0-9_-]{1,63}:[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(toolId)) return null;
      if (seenToolIds.has(toolId)) return null;
      seenToolIds.add(toolId);
      toolIds.push(toolId);
    }
    if (selectionMode === 'default' && toolIds.length) return null;
    const tokens = {};
    const rawTokens = value.clientTokens;
    if (rawTokens !== undefined && rawTokens !== null && !isPlainObject(rawTokens)) return null;
    const entries = isPlainObject(rawTokens) ? Object.entries(rawTokens) : [];
    if (entries.length > AGENT_MAX_MCP_CLIENT_TOKENS) return null;
    for (const [key, token] of entries) {
      const connectionId = String(key ?? '').trim();
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(connectionId)) return null;
      const valueText = normalizeMcpClientToken(token);
      if (valueText === null) return null;
      if (!valueText) continue;
      tokens[connectionId] = valueText;
    }
    return {
      enabled: value.enabled === true && (toolIds.length > 0 || selectionMode === 'default'),
      allowedToolIds: toolIds,
      clientTokens: tokens,
      ...(selectionMode === 'default' ? { selectionMode } : {}),
    };
  }
  function normalizeAgentRunRequest(value) {
    if (!isPlainObject(value) || value.schema_version !== AGENT_RUN_VERSION) return null;
    if (!isPlainObject(value.model)) return null;
    const model = value.model;
    const readModelField = key => {
      const raw = model[key];
      if (raw === undefined || raw === null || raw === '') return '';
      if (typeof raw !== 'string' || raw.trim().length > 160) return null;
      return raw.trim();
    };
    const chatModel = readModelField('chat');
    const explicitAgentModel = readModelField('agent');
    const imageModel = readModelField('image');
    if (chatModel === null || explicitAgentModel === null || imageModel === null) return null;
    const agentModel = explicitAgentModel || chatModel;
    if (!agentModel) return null;
    if (!Array.isArray(value.messages) || !value.messages.length || value.messages.length > AGENT_MAX_MESSAGES) return null;
    const messages = value.messages.map(normalizeMessage);
    if (messages.some(message => !message) || messages[messages.length - 1].role !== 'user') return null;
    if (!Array.isArray(value.resources) || value.resources.length > AGENT_MAX_RESOURCES) return null;
    const resources = value.resources.map(normalizeResource);
    if (resources.some(resource => !resource)) return null;
    if (new Set(resources.map(item => item.id)).size !== resources.length) return null;
    const mode = normalizeMode(value.mode);
    if (!mode) return null;
    if (!isPlainObject(value.capabilities)) return null;
    const rawWebSearch = value.capabilities.webSearch;
    const rawImages = value.capabilities.images;
    if (rawWebSearch !== undefined && rawWebSearch !== null && typeof rawWebSearch !== 'boolean') return null;
    if (rawImages !== undefined && rawImages !== null && typeof rawImages !== 'boolean') return null;
    const mcpCapability = normalizeMcpCapability(value.capabilities.mcp);
    if (!mcpCapability) return null;
    const capabilities = {
      webSearch: rawWebSearch === true,
      images: rawImages === true,
      mcp: mcpCapability,
    };
    const options = normalizeReasoningOptions(value.options);
    if (!options) return null;
    return Object.freeze({
      schema_version: AGENT_RUN_VERSION,
      model: Object.freeze({
        ...(chatModel ? { chat: chatModel } : {}),
        ...(explicitAgentModel || agentModel !== chatModel ? { agent: agentModel } : {}),
        ...(imageModel ? { image: imageModel } : {}),
      }),
      messages: Object.freeze(messages.map(message => Object.freeze(message))),
      resources: Object.freeze(resources.map(item => Object.freeze(item))),
      mode,
      capabilities: Object.freeze({
        webSearch: capabilities.webSearch,
        images: capabilities.images,
        mcp: Object.freeze({
          enabled: capabilities.mcp.enabled,
          allowedToolIds: Object.freeze([...capabilities.mcp.allowedToolIds]),
          clientTokens: Object.freeze({ ...capabilities.mcp.clientTokens }),
          ...(capabilities.mcp.selectionMode ? { selectionMode: capabilities.mcp.selectionMode } : {}),
        }),
      }),
      options: Object.freeze(options),
    });
  }

  function assertAgentRunRequest(value) {
    const normalized = normalizeAgentRunRequest(value);
    if (normalized) return normalized;
    const error = new TypeError('Agent 请求无效，请检查模型、附件和工具配置后重试。');
    error.code = 'AGENT_RUN_INVALID';
    error.statusCode = 400;
    throw error;
  }

  function normalizeEventType(value = '') {
    const type = stringValue(value);
    return AGENT_EVENT_TYPES.includes(type) ? type : '';
  }

  function normalizeCapability(value = '') {
    const capability = stringValue(value);
    return AGENT_CAPABILITIES.includes(capability) ? capability : '';
  }

  function normalizeStatus(value = '') {
    const status = stringValue(value);
    return ['running', 'completed', 'failed'].includes(status) ? status : '';
  }

  function makeAgentEvent(input = {}) {
    if (!isPlainObject(input)) return null;
    const type = normalizeEventType(input.type);
    if (!type) return null;
    const event = {
      schema_version: AGENT_EVENT_VERSION,
      type,
    };
    const callId = stringValue(input.callId, 128);
    if (callId) event.callId = callId;
    const stage = stringValue(input.stage, 64);
    if (stage && AGENT_STAGE_KEYS.includes(stage)) event.stage = stage;
    const capability = normalizeCapability(input.capability);
    if (capability) event.capability = capability;
    const label = stringValue(input.label, AGENT_MAX_EVENT_TEXT);
    if (label) event.label = label;
    const serverName = stringValue(input.serverName, 120);
    if (serverName) event.serverName = serverName;
    const toolName = stringValue(input.toolName, 120);
    if (toolName) event.toolName = toolName;
    const summary = stringValue(input.summary, AGENT_MAX_EVENT_TEXT);
    if (summary) event.summary = summary;
    const status = normalizeStatus(input.status);
    if (status) event.status = status;
    if (typeof input.delta === 'string' && input.delta) event.delta = input.delta.slice(0, AGENT_MAX_EVENT_DELTA);
    return Object.freeze(event);
  }

  function createAgentTrace({ title = '正在处理你的请求' } = {}) {
    return {
      schema_version: AGENT_TRACE_VERSION,
      status: 'running',
      title: stringValue(title, 80) || '正在处理你的请求',
      steps: [],
      updatedAt: Date.now(),
    };
  }

  function normalizeTraceStep(step = {}) {
    if (!isPlainObject(step)) return null;
    const stage = stringValue(step.stage);
    const summary = stringValue(step.summary || AGENT_STAGES[stage] || '正在处理', AGENT_MAX_EVENT_TEXT);
    if (!summary) return null;
    const status = normalizeStatus(step.status) || 'completed';
    const capability = normalizeCapability(step.capability);
    const label = stringValue(step.label, AGENT_MAX_EVENT_TEXT);
    const requestedCount = normalizeTraceCount(step.requestedCount);
    const requestedTotal = normalizeTraceCount(step.requestedTotal);
    const generatedCount = normalizeTraceCount(step.generatedCount, { allowZero: true });
    const taskLimit = normalizeTraceCount(step.taskLimit);
    const startedAt = normalizeTraceTiming(step.startedAt);
    const durationMs = status === 'running' ? null : normalizeTraceTiming(step.durationMs);
    const serverName = stringValue(step.serverName, 120);
    const toolName = stringValue(step.toolName, 120);
    const decision = stringValue(step.decision, AGENT_MAX_EVENT_TEXT);
    const evidence = Array.isArray(step.evidence)
      ? step.evidence.map(item => stringValue(item, 120)).filter(Boolean).slice(0, 8)
      : [];
    const diagnostic = status === 'failed' && typeof step.diagnostic === 'string'
      ? stringValue(step.diagnostic, AGENT_MAX_TRACE_DIAGNOSTIC)
      : '';
    const liveText = typeof step.liveText === 'string' ? clipTraceStreamText(step.liveText) : '';
    const liveReasoning = typeof step.liveReasoning === 'string' ? clipTraceStreamText(step.liveReasoning) : '';
    const rawLiveSourceCount = Number(step.liveSourceCount);
    const liveSourceCount = Number.isFinite(rawLiveSourceCount) && rawLiveSourceCount > 0
      ? Math.min(100000, Math.floor(rawLiveSourceCount))
      : 0;
    return {
      ...(stringValue(step.id, 64) ? { id: stringValue(step.id, 64) } : {}),
      stage: AGENT_STAGE_KEYS.includes(stage) ? stage : '',
      status,
      summary,
      ...(capability ? { capability } : {}),
      ...(label ? { label } : {}),
      ...(requestedCount !== null ? { requestedCount } : {}),
      ...(requestedTotal !== null ? { requestedTotal } : {}),
      ...(generatedCount !== null ? { generatedCount } : {}),
      ...(taskLimit !== null ? { taskLimit } : {}),
      ...(serverName ? { serverName } : {}),
      ...(toolName ? { toolName } : {}),
      ...(decision ? { decision } : {}),
      ...(evidence.length ? { evidence } : {}),
      ...(diagnostic ? { diagnostic } : {}),
      ...(liveText ? { liveText } : {}),
      ...(liveReasoning ? { liveReasoning } : {}),
      ...(liveSourceCount ? { liveSourceCount } : {}),
      ...(startedAt !== null ? { startedAt } : {}),
      ...(durationMs !== null ? { durationMs } : {}),
    };
  }

  function appendAgentTraceStep(trace = {}, step = {}) {
    const current = isPlainObject(trace) ? trace : createAgentTrace();
    const normalized = normalizeTraceStep(step);
    if (!normalized) return current;
    const progressText = traceProgressText(current.progressText);
    const steps = [...(Array.isArray(current.steps) ? current.steps : []), normalized];
    return {
      schema_version: AGENT_TRACE_VERSION,
      status: ['ready', 'failed', 'cancelled'].includes(current.status) ? current.status : 'running',
      title: stringValue(current.title, 80) || '正在处理你的请求',
      ...(progressText ? { progressText } : {}),
      steps,
      updatedAt: Date.now(),
    };
  }

  function upsertAgentTraceStep(trace = {}, step = {}) {
    const current = isPlainObject(trace) ? trace : createAgentTrace();
    const normalized = normalizeTraceStep(step);
    if (!normalized) return current;
    const progressText = traceProgressText(current.progressText);
    const list = Array.isArray(current.steps) ? [...current.steps] : [];
    const index = normalized.id ? list.findIndex(item => item && item.id === normalized.id) : -1;
    if (index >= 0) {
      const merged = { ...list[index], ...normalized };
      if (normalized.status === 'running') delete merged.durationMs;
      if (normalized.diagnostic) merged.diagnostic = normalized.diagnostic;
      else delete merged.diagnostic;
      list[index] = merged;
    } else {
      list.push(normalized);
    }
    return {
      schema_version: AGENT_TRACE_VERSION,
      status: ['ready', 'failed', 'cancelled'].includes(current.status) ? current.status : 'running',
      title: stringValue(current.title, 80) || '正在处理你的请求',
      ...(progressText ? { progressText } : {}),
      steps: list,
      updatedAt: Date.now(),
    };
  }
  function normalizeTrace(trace = {}) {
    if (!isPlainObject(trace)) return createAgentTrace();
    const status = ['running', 'ready', 'failed', 'cancelled'].includes(trace.status) ? trace.status : 'running';
    const steps = (Array.isArray(trace.steps) ? trace.steps : [])
      .map(normalizeTraceStep)
      .filter(Boolean);
    const progressText = traceProgressText(trace.progressText);
    return {
      schema_version: AGENT_TRACE_VERSION,
      status,
      title: stringValue(trace.title, 80) || '正在处理你的请求',
      ...(progressText ? { progressText } : {}),
      steps,
      updatedAt: Number.isFinite(Number(trace.updatedAt)) ? Number(trace.updatedAt) : Date.now(),
    };
  }

  return Object.freeze({
    AGENT_RUN_VERSION,
    AGENT_EVENT_VERSION,
    AGENT_TRACE_VERSION,
    AGENT_MAX_TOOL_CALLS,
    AGENT_MAX_TOOL_ACTIONS,
    AGENT_TOOL_LIMIT_MAX,
    AGENT_WEB_SEARCH_MAX_CALLS,
    AGENT_MCP_TOOL_BATCH_SIZE,
    AGENT_MCP_TOOLS_PER_TURN,
    AGENT_MCP_TIMEOUT_DEFAULT_MS,
    AGENT_MCP_TIMEOUT_MAX_MS,
    AGENT_TOOL_DEFINITION_BUDGET,
    AGENT_TOOL_OUTPUT_BUDGET,
    AGENT_TOOL_RESULT_CONTEXT_BUDGET,
    MCP_SELECTOR_DESCRIPTION_MAX,
    AGENT_RUN_TIMEOUT_DEFAULT_MS,
    AGENT_RUN_TIMEOUT_MAX_MS,
    AGENT_BUILTIN_TOOL_TIMEOUT_MS,
    AGENT_MAX_RESOURCES,
    AGENT_IMAGE_PER_CALL_DEFAULT,
    AGENT_IMAGE_PER_CALL_MAX,
    AGENT_IMAGE_TASK_MAX,
    AGENT_IMAGE_TASK_MAX_BYTES,
    AGENT_READABLE_IMAGE_MIMES,
    AGENT_EDITABLE_IMAGE_MIMES,
    AGENT_MAX_MESSAGES,
    AGENT_MAX_EVENT_TEXT,
    AGENT_MAX_TRACE_DIAGNOSTIC,
    AGENT_MAX_TRACE_PROGRESS_TEXT,
    AGENT_MAX_TRACE_STREAM_TEXT,
    AGENT_MAX_MODEL_RESPONSE_BYTES,
    AGENT_MAX_EVENT_DELTA,
    HISTORY_RESOURCE_MARKER_PREFIX,
    HISTORY_RESOURCE_MARKER_SUFFIX,
    AGENT_INTERRUPTED_TURN_NOTICE,
    isInterruptedTurnStatus,
    AGENT_MODES,
    AGENT_MESSAGE_ROLES,
    AGENT_REASONING_EFFORTS,
    AGENT_CAPABILITIES,
    AGENT_WEB_SEARCH_PROVIDER_TYPES,
    AGENT_WEB_SEARCH_METHODS,
    AGENT_WEB_SEARCH_METHOD_TOOLS,
    AGENT_EVENT_TYPES,
    AGENT_STAGES,
    AGENT_STAGE_KEYS,
    AGENT_TOOL_NAMES,
    AGENT_READY_TOOL_NAME,
    AGENT_ERROR_MESSAGES,
    createHistoryResourceMarker,
    parseHistoryResourceMarker,
    isReadableImageMime,
    isEditableImageMime,
    normalizeMode,
    utf8ByteLength,
    supportsMcpWait,
    assertAgentToolDescriptor,
    serializedResponsesTool,
    responsesToolsByteLength,
    isWebSearchProviderType,
    isDeepSeekWebProviderType,
    webSearchMethodForTools,
    webSearchProviderTools,
    webSearchProviderToolCandidates,
    normalizeReasoningOptions,
    normalizeResource,
    normalizeAgentRunRequest,
    assertAgentRunRequest,
    makeAgentEvent,
    createAgentTrace,
    normalizeTraceStep,
    appendAgentTraceStep,
    upsertAgentTraceStep,
    normalizeTrace,
  });
});
