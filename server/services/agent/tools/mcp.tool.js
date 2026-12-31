'use strict';

const crypto = require('crypto');
const contract = require('../../../../shared/agent-contract');
const richText = require('../../../../shared/rich-text');
const { diagnosticField } = require('../../../logging/diagnostics');

const SELECT_SERVER_TOOL = contract.AGENT_TOOL_NAMES.mcpSelectServer;
const MCP_TOOL_BATCH_SIZE = contract.AGENT_MCP_TOOLS_PER_TURN;
const TOOL_DEFINITION_BUDGET = contract.AGENT_TOOL_DEFINITION_BUDGET;
const MAX_TOOL_NAME_LENGTH = 64;
const MAX_SELECTOR_DESCRIPTION = contract.MCP_SELECTOR_DESCRIPTION_MAX;
const MCP_TOOL_TIMEOUT_MS = contract.AGENT_MCP_TIMEOUT_DEFAULT_MS;
const MCP_TOOL_OUTPUT_BUDGET_BYTES = contract.AGENT_TOOL_OUTPUT_BUDGET;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value = '') {
  return String(value ?? '').trim();
}

// The contract measures a serialized JSON array (or zero for an empty list).
// Joining two non-empty arrays replaces the adjacent brackets with one comma.
function joinedToolBytes(left, right) {
  return left && right ? left + right - 1 : left + right;
}

function normalizeClientToken(value = '') {
  const raw = stringValue(value);
  if (!raw) return '';
  const match = raw.match(/^Bearer(?:\s+([\s\S]+))?$/i);
  const token = stringValue(match ? match[1] || '' : raw);
  if (!token || token.length > 4096 || /\s/.test(token)) return null;
  return token;
}

function mcpToolError(message, code = 'PLUGIN_TOOL_FAILED', statusCode = 502, options = {}) {
  const error = new Error(String(message || 'MCP 工具调用失败'));
  error.code = String(code || 'PLUGIN_TOOL_FAILED');
  error.statusCode = Number(statusCode) || 502;
  if (options.fatal === true) error.fatal = true;
  if (options.fatal === false) error.fatal = false;
  if (options.userMessage) error.userMessage = String(options.userMessage);
  if (options.toolMessage) error.toolMessage = String(options.toolMessage);
  if (options.toolTraceSummary) error.toolTraceSummary = String(options.toolTraceSummary);
  if (options.cause) error.cause = options.cause;
  const upstreamStatus = Number(options.upstreamStatus);
  if (Number.isFinite(upstreamStatus) && upstreamStatus > 0) error.upstreamStatus = Math.floor(upstreamStatus);
  if (options.upstreamCode !== undefined && options.upstreamCode !== null && String(options.upstreamCode).trim()) {
    error.upstreamCode = diagnosticField(options.upstreamCode, 120);
  }
  if (options.upstreamMessage !== undefined && options.upstreamMessage !== null && String(options.upstreamMessage).trim()) {
    error.upstreamMessage = diagnosticField(options.upstreamMessage, 600);
  }
  if (options.diagnostic !== undefined && options.diagnostic !== null && String(options.diagnostic).trim()) {
    error.diagnostic = diagnosticField(options.diagnostic, 600);
  }
  return error;
}

function mcpToolFeedback(message, upstreamMessage = '', { code = '' } = {}) {
  const detail = diagnosticField(upstreamMessage, 420);
  if (!detail) return message;
  const instruction = ['MCP_TOOL_ERROR', 'PLUGIN_ARGUMENT_INVALID'].includes(String(code))
    ? '请按错误提示修正参数或调整方案，不要重复相同调用。'
    : '请根据错误提示调整参数或方案；若无法修正，请向用户说明，不要重复相同调用。';
  return `MCP 工具返回错误：${detail}。${instruction}`;
}

function safeSegment(value = '') {
  const text = String(value || '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return text || 'mcp';
}

function namespacedToolName(serverId, toolName, usedNames = new Set()) {
  const base = `mcp__${safeSegment(serverId)}__${safeSegment(toolName)}`;
  if (base.length <= MAX_TOOL_NAME_LENGTH && !usedNames.has(base)) return base;
  const hash = crypto.createHash('sha256').update(`${serverId}:${toolName}`, 'utf8').digest('hex').slice(0, 8);
  const prefix = base.slice(0, MAX_TOOL_NAME_LENGTH - hash.length - 1);
  let candidate = `${prefix}_${hash}`;
  let counter = 1;
  while (usedNames.has(candidate)) {
    const suffix = `_${hash}${counter}`;
    candidate = `${base.slice(0, MAX_TOOL_NAME_LENGTH - suffix.length)}${suffix}`;
    counter += 1;
  }
  return candidate;
}

function truncateUtf8(value = '', maxBytes = 0, suffix = '…') {
  const text = String(value ?? '');
  if (!maxBytes || contract.utf8ByteLength(text) <= maxBytes) return text;
  const budget = Math.max(0, maxBytes - contract.utf8ByteLength(suffix));
  let result = '';
  let used = 0;
  for (const character of text) {
    const size = contract.utf8ByteLength(character);
    if (used + size > budget) break;
    result += character;
    used += size;
  }
  return result.trimEnd() + suffix;
}

function selectorServiceLines(servers = [], totalBudget = 0, { activeServerId = '' } = {}) {
  const budget = Math.max(0, Math.floor(Number(totalBudget) || 0));
  const list = Array.isArray(servers) ? servers : [];
  if (!list.length) return [];
  const fixed = list.map(server => `- ${server.id}（${truncateUtf8(server.label, 120)}）`);
  const fixedTotal = fixed.reduce((sum, line, index) => sum + contract.utf8ByteLength(line) + (index ? 1 : 0), 0);
  if (fixedTotal > budget) {
    const share = Math.max(24, Math.floor(budget / list.length) - 1);
    return fixed.map(line => truncateUtf8(line, share));
  }
  const activeId = stringValue(activeServerId);
  // The active server's description is already in the system prompt; keep
  // selector descriptions only for services the model may switch to.
  const describedServers = list.filter(server => server.id !== activeId && server.businessDescriptionText);
  const prefix = '：业务说明：';
  const prefixBytes = contract.utf8ByteLength(prefix);
  const perServer = describedServers.length
    ? Math.floor(Math.max(0, budget - fixedTotal) / describedServers.length)
    : 0;
  return list.map((server, index) => {
    if (server.id === activeId || !server.businessDescriptionText || perServer <= prefixBytes + 4) return fixed[index];
    const piece = truncateUtf8(server.businessDescriptionText, perServer - prefixBytes);
    return `${fixed[index]}${prefix}${piece}`;
  });
}

function escapeRegExp(value = '') {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function qualifyToolReferences(text, tools = []) {
  let result = String(text || '');
  if (!result) return '';
  const replacements = [];
  const seen = new Set();
  for (const tool of Array.isArray(tools) ? tools : []) {
    const rawName = stringValue(tool?.toolName);
    const modelName = stringValue(tool?.modelName || tool?.name);
    if (!rawName || !modelName || rawName === modelName || seen.has(rawName)) continue;
    seen.add(rawName);
    replacements.push([rawName, modelName]);
  }
  replacements.sort((left, right) => right[0].length - left[0].length);
  for (const [rawName, modelName] of replacements) {
    const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(rawName)}(?![A-Za-z0-9_-])`, 'g');
    result = result.replace(pattern, modelName);
  }
  return result;
}

function mcpInstructionForServer(server = {}) {
  const tools = Array.isArray(server.tools) ? server.tools : [];
  const businessDescription = stringValue(server.businessDescriptionMarkdown || server.businessDescriptionText);
  const usageInstructions = qualifyToolReferences(server.usageInstructions, tools);
  const serverInstructions = qualifyToolReferences(server.serverInstructions, tools);
  const parts = [];
  if (usageInstructions) parts.push(usageInstructions);
  if (serverInstructions) {
    parts.push(`MCP 服务端说明：\n${serverInstructions}`);
  }
  const instructions = parts.join('\n\n').trim();
  if (!businessDescription && !instructions) return null;
  return {
    id: server.id,
    label: server.label || server.id,
    ...(businessDescription ? { businessDescription } : {}),
    ...(instructions ? { instructions } : {}),
  };
}

function mcpInstructionsForServers(servers = []) {
  return (Array.isArray(servers) ? servers : [])
    .map(mcpInstructionForServer)
    .filter(Boolean);
}

function invalidBatchCursorError(server = {}) {
  const label = stringValue(server.label || server.id) || 'MCP 服务';
  return mcpToolError(
    `MCP 服务「${label}」的批次游标无效。`,
    'PLUGIN_MCP_CURSOR_INVALID',
    400,
    {
      fatal: false,
      toolMessage: 'cursor 无效。请省略 cursor 加载第 1 批，或原样传入上一批结果中的 next_cursor。',
      toolTraceSummary: '批次游标无效，已交回模型修正',
    },
  );
}

function mcpFailureFrom(error, serverLabel = '') {
  const code = String(error?.code || 'PLUGIN_TOOL_FAILED');
  const label = stringValue(serverLabel) || 'MCP 服务';
  const upstreamStatus = Number(error?.upstreamStatus);
  const upstreamCode = diagnosticField(error?.upstreamCode || '', 120);
  const upstreamMessage = diagnosticField(
    error?.upstreamMessage || error?.diagnostic || error?.message || '',
    600,
  );
  const failureDetails = {
    ...(Number.isFinite(upstreamStatus) && upstreamStatus > 0 ? { upstreamStatus: Math.floor(upstreamStatus) } : {}),
    ...(upstreamCode ? { upstreamCode } : {}),
    ...(upstreamMessage ? { upstreamMessage } : {}),
  };
  if (error?.name === 'AbortError' || error?.cancelled === true) return error;
  if (error?.fatal === true) return error;
  if (code === 'PLUGIN_CLIENT_TOKEN_INVALID') {
    return mcpToolError('MCP 用户 Token 格式无效，请在插件面板重新设置后重试。', code, 400, {
      ...failureDetails,
      fatal: true,
      userMessage: 'MCP 用户 Token 格式无效，请在插件面板重新设置后重试。',
    });
  }
  if (code === 'MCP_RESPONSE_INVALID' || code === 'AGENT_TOOL_RESULT_INVALID') {
    return mcpToolError('MCP 服务返回了无效结果。', code, 502, {
      ...failureDetails,
      fatal: true,
      userMessage: 'MCP 服务返回了无效结果，请重试或检查服务配置。',
    });
  }
  if (code.startsWith('MCP_DISCOVERY_')
    || ['PLUGINS_UNAVAILABLE', 'PLUGIN_CONFIG_INVALID', 'MCP_CONFIG_INVALID', 'MCP_TOOL_SCHEMA_INVALID', 'PLUGIN_STORAGE_INVALID', 'PLUGIN_TOKEN_STORAGE_INVALID'].includes(code)) {
    return mcpToolError('MCP 能力配置或工具目录当前不可用。', code, 502, {
      ...failureDetails,
      fatal: true,
      userMessage: 'MCP 工具当前不可用，请检查插件配置或重新加载后重试。',
    });
  }
  if (code === 'PLUGIN_CLIENT_TOKEN_REQUIRED') {
    return mcpToolError(
      `请先在插件面板为「${label}」设置用户 Token，再重试。`,
      'PLUGIN_CLIENT_TOKEN_REQUIRED',
      401,
      {
        ...failureDetails,
        fatal: true,
        userMessage: `请先在插件面板为「${label}」设置用户 Token，再重试。`,
      },
    );
  }
  if (['MCP_AUTH_FAILED', 'PLUGIN_AUTH_FAILED'].includes(code) || [401, 403].includes(Number(error?.statusCode))) {
    const statusCode = Number(error?.statusCode) === 403 ? 403 : 401;
    const userMessage = statusCode === 403
      ? `MCP 插件「${label}」无权访问，请确认 Token 和账号权限后重试。`
      : `MCP 插件「${label}」鉴权失败，请确认 Token 有效后重试。`;
    return mcpToolError(userMessage, 'PLUGIN_AUTH_FAILED', statusCode, {
      ...failureDetails,
      fatal: true,
      userMessage,
    });
  }
  if (code === 'MCP_TOOL_NOT_FOUND' || code === 'PLUGIN_TOOL_NOT_FOUND') {
    return mcpToolError(
      `MCP 插件「${label}」当前没有该工具，请重新加载或检查服务配置后重试。`,
      'PLUGIN_TOOL_NOT_FOUND',
      400,
      {
        ...failureDetails,
        fatal: true,
        userMessage: `MCP 插件「${label}」当前没有该工具，请重新加载或检查服务配置后重试。`,
      },
    );
  }
  if (code === 'PLUGIN_ARGUMENT_INVALID') {
    return mcpToolError(
      '工具参数不符合要求，请根据工具说明调整后重试。',
      code,
      400,
      {
        ...failureDetails,
        fatal: false,
        toolMessage: mcpToolFeedback('工具参数不符合要求，请根据工具说明调整后重试。', failureDetails.upstreamMessage, { code }),
        toolTraceSummary: '工具参数不符合要求，已交回模型处理',
      },
    );
  }
  if (code === 'PLUGIN_TIMEOUT') {
    return mcpToolError('能力调用超时。', code, 504, {
      ...failureDetails,
      fatal: false,
      toolMessage: '本次等待超时，无法确认执行结果。不要重复提交任务，请说明尚未确认的状态。',
      toolTraceSummary: '等待超时，尚未确认结果',
    });
  }
  if (code === 'PLUGIN_HTTP_ERROR' || code === 'MCP_HTTP_ERROR' || code === 'MCP_TOOL_ERROR') {
    return mcpToolError(
      '能力调用暂时失败，请根据现有信息继续处理或向用户说明。',
      code,
      502,
      {
        ...failureDetails,
        fatal: false,
        toolMessage: mcpToolFeedback(
          '能力调用暂时失败，请根据现有信息继续处理或向用户说明。',
          failureDetails.upstreamMessage,
          { code },
        ),
        toolTraceSummary: '能力调用失败，已交回模型处理',
      },
    );
  }
  if (code === 'PLUGIN_RESULT_TOO_LARGE') {
    return mcpToolError(
      'MCP 工具返回内容超过安全上限。',
      code,
      502,
      {
        ...failureDetails,
        fatal: false,
        toolMessage: 'MCP 返回内容超过安全上限，请缩小查询范围后重试。',
        toolTraceSummary: '工具返回内容过大，已交回模型处理',
      },
    );
  }
  return mcpToolError(
    '能力调用失败，请根据现有信息继续处理或向用户说明。',
    code,
    502,
    {
      ...failureDetails,
      fatal: false,
      toolMessage: mcpToolFeedback(
        '能力调用失败，请根据现有信息继续处理或向用户说明。',
        failureDetails.upstreamMessage,
        { code },
      ),
      toolTraceSummary: '能力调用失败，已交回模型处理',
    },
  );
}
function selectedToolsUnavailableError(cause = null) {
  const message = '已选择的 MCP 工具当前无法全部加载，请检查插件配置和账号 Token 后重试。';
  return mcpToolError(message, 'PLUGINS_UNAVAILABLE', 502, {
    fatal: true,
    userMessage: message,
    ...(cause ? { cause } : {}),
  });
}
function createMcpToolAdapter({ pluginService = null, request = {} } = {}) {
  const capability = request?.capabilities?.mcp || {};
  const allowedToolIds = Array.isArray(capability.allowedToolIds) ? capability.allowedToolIds : [];
  const clientTokens = isPlainObject(capability.clientTokens) ? capability.clientTokens : {};
  const selectionMode = capability.selectionMode === 'default' ? 'default' : 'explicit';
  const enabled = capability.enabled === true;
  const cursorKey = crypto.randomBytes(32);
  let activeServerId = '';
  let activeToolOffset = 0;
  let catalogPromise = null;
  let catalog = null;
  let reservedBytes = 0;
  const definitions = new WeakMap();
  let directDefinitions = null;
  let cachedPage = null;
  let currentRoundInstructions = [];

  function catalogRevision(servers = []) {
    const material = servers.map(server => ({
      id: server.id,
      tools: server.tools.map(tool => [tool.toolId, tool.modelName, tool.inputSchema]),
    }));
    return crypto.createHash('sha256').update(JSON.stringify(material), 'utf8').digest('hex').slice(0, 16);
  }

  function makeCursor(serverId, offset, revision) {
    const payload = Buffer.from(JSON.stringify({ v: 1, s: serverId, o: offset, r: revision }), 'utf8').toString('base64url');
    const signature = crypto.createHmac('sha256', cursorKey).update(payload).digest('base64url').slice(0, 24);
    return `${payload}.${signature}`;
  }

  function parseCursor(value, server, currentCatalog) {
    if (value === undefined || value === null || value === '') return { ok: true, offset: 0 };
    if (typeof value !== 'string') return { ok: false, offset: 0 };
    const parts = value.trim().split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, offset: 0 };
    const expected = crypto.createHmac('sha256', cursorKey).update(parts[0]).digest('base64url').slice(0, 24);
    const actual = parts[1];
    if (actual.length !== expected.length
      || !crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected))) {
      return { ok: false, offset: 0 };
    }
    let data;
    try { data = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); }
    catch { return { ok: false, offset: 0 }; }
    if (!isPlainObject(data) || data.v !== 1 || data.s !== server.id || data.r !== currentCatalog.revision) {
      return { ok: false, offset: 0 };
    }
    if (!Number.isInteger(data.o) || data.o < 0 || data.o >= server.tools.length) {
      return { ok: false, offset: 0 };
    }
    return { ok: true, offset: data.o };
  }

  function toolDescriptor(entry) {
    const context = `所属 MCP：${entry.serverLabel}（${entry.serverId}）。`;
    const description = [entry.description, context].filter(Boolean).join('\n\n');
    const descriptor = {
      name: entry.modelName,
      title: entry.title || entry.toolName,
      description,
      inputSchema: entry.inputSchema,
      source: 'mcp',
      risk: entry.risk,
      effect: entry.risk === 'read' ? 'none' : 'state_change',
      cachePolicy: entry.risk === 'read' ? 'reuse' : 'never',
      timeoutMs: entry.timeoutMs,
      outputBudgetBytes: MCP_TOOL_OUTPUT_BUDGET_BYTES,
      capability: 'mcp',
      stage: 'execute_capability',
      serverName: entry.serverLabel,
      toolName: entry.toolName,
      ...(entry.repeatPolicy ? { repeatPolicy: entry.repeatPolicy } : {}),
    };
    contract.assertAgentToolDescriptor(descriptor);
    return descriptor;
  }

  function selectorDescriptor(currentCatalog, activeBatch = null) {
    const servers = currentCatalog.servers;
    const serverIds = servers.map(server => server.id);
    const activeStatus = activeBatch
      ? `当前已加载：${activeBatch.server.id}（第 ${activeBatch.meta.start}-${activeBatch.meta.end} 个，共 ${activeBatch.server.tools.length} 个${activeBatch.nextCursor ? `；next_cursor=${activeBatch.nextCursor}` : '；已是最后一批'}）`
      : '当前尚未选择服务';
    const header = servers.length === 1
      ? `当前 MCP 目录超过单轮工具预算，已按预算自动暴露当前批次的工具。每轮最多提供 ${MCP_TOOL_BATCH_SIZE} 个 MCP 工具；当前批次已包含所需工具时请直接调用，不要重复调用本工具，仅在按 next_cursor 翻页时再次调用。${activeStatus}\n可选服务（1 个）：\n`
      : activeBatch
        ? `当前已选择 MCP 服务；当前 MCP 目录超过单轮工具预算，已加载当前批次。当前批次已包含所需工具时请直接调用，不要重复调用本工具，仅在切换服务或按 next_cursor 翻页时再次调用。每轮最多提供 ${MCP_TOOL_BATCH_SIZE} 个 MCP 工具。用户明确点名系统时，优先选择同名或对应的专用服务。\n${activeStatus}\n可选服务（${servers.length} 个）：\n`
        : `当前 MCP 目录超过单轮工具预算，请按用户问题、各服务的业务说明选择最合适的服务；选定服务后再调用该服务提供的工具。每轮最多提供 ${MCP_TOOL_BATCH_SIZE} 个 MCP 工具；加载后当前批次已包含所需工具时请直接调用，不要重复调用本工具，仅在切换服务或按 next_cursor 翻页时再次调用。用户明确点名系统时，优先选择同名或对应的专用服务。\n${activeStatus}\n可选服务（${servers.length} 个）：\n`;
    const summaryBudget = Math.max(0, MAX_SELECTOR_DESCRIPTION - contract.utf8ByteLength(header));
    const lines = selectorServiceLines(servers, summaryBudget, {
      activeServerId: activeBatch?.server?.id || '',
    });
    const description = truncateUtf8(`${header}${lines.join('\n')}`, MAX_SELECTOR_DESCRIPTION);
    return {
      name: SELECT_SERVER_TOOL,
      title: '选择 MCP 服务',
      description,
      inputSchema: {
        type: 'object',
        properties: {
          server_id: {
            type: 'string',
            enum: serverIds,
            description: '要使用的 MCP 服务 ID',
          },
          cursor: {
            type: 'string',
            description: '可选。加载下一批时，传入上一批结果返回的 next_cursor；省略则加载第 1 批。',
          },
        },
        required: ['server_id'],
        additionalProperties: false,
      },
      source: 'mcp',
      risk: 'read',
      effect: 'none',
      cachePolicy: 'reuse',
      timeoutMs: MCP_TOOL_TIMEOUT_MS,
      outputBudgetBytes: MCP_TOOL_OUTPUT_BUDGET_BYTES,
      capability: 'mcp',
      stage: 'select_capability',
      toolName: SELECT_SERVER_TOOL,
    };
  }

  function definitionFor(entry) {
    let definition = definitions.get(entry);
    if (!definition) {
      const tool = Object.freeze(toolDescriptor(entry));
      definition = { tool, bytes: contract.responsesToolsByteLength([tool]) };
      definitions.set(entry, definition);
    }
    return definition;
  }

  function directTools(currentCatalog) {
    if (currentCatalog.toolByModelName.size > MCP_TOOL_BATCH_SIZE) return null;
    if (!directDefinitions) {
      const entries = Array.from(currentCatalog.toolByModelName.values(), definitionFor);
      directDefinitions = {
        tools: entries.map(entry => entry.tool),
        bytes: entries.reduce((sum, entry) => joinedToolBytes(sum, entry.bytes), 0),
      };
    }
    return joinedToolBytes(reservedBytes, directDefinitions.bytes) <= TOOL_DEFINITION_BUDGET
      ? directDefinitions.tools : null;
  }

  function compileBatch(currentCatalog, server, offset) {
    if (cachedPage?.batch.server === server && cachedPage.batch.meta.offset === offset
      && cachedPage.reservedBytes === reservedBytes) return cachedPage;
    const total = server.tools.length;
    const maxCount = Math.min(MCP_TOOL_BATCH_SIZE, total - offset);
    if (offset < 0 || offset >= total || maxCount <= 0) return null;
    const prefixBytes = [reservedBytes];
    const tools = [];
    for (let index = 0; index < maxCount; index += 1) {
      const definition = definitionFor(server.tools[offset + index]);
      const bytes = joinedToolBytes(prefixBytes.at(-1), definition.bytes);
      if (bytes > TOOL_DEFINITION_BUDGET) break;
      prefixBytes.push(bytes);
      tools.push(definition.tool);
    }
    const build = count => {
      const entries = server.tools.slice(offset, offset + count);
      const nextCursor = offset + count < total
        ? makeCursor(server.id, offset + count, currentCatalog.revision)
        : '';
      const batch = {
        server,
        entries,
        meta: {
          offset,
          start: entries.length ? offset + 1 : 0,
          end: offset + entries.length,
          count: entries.length,
          has_more: offset + count < total,
        },
        nextCursor,
      };
      const selector = Object.freeze(selectorDescriptor(currentCatalog, batch));
      const bytes = joinedToolBytes(prefixBytes[count], contract.responsesToolsByteLength([selector]));
      return { batch, selector, bytes };
    };
    // The selector includes a count-dependent cursor. Check the largest possible
    // prefix first, without serializing any business schema more than once.
    for (let count = tools.length; count > 0; count -= 1) {
      const candidate = build(count);
      if (candidate.bytes > TOOL_DEFINITION_BUDGET) continue;
      cachedPage = { ...candidate, reservedBytes, tools: tools.slice(0, count) };
      return cachedPage;
    }
    if (build(0).bytes > TOOL_DEFINITION_BUDGET) {
      throw mcpToolError(
        'MCP 选择器本身超过本轮工具定义预算，无法安全暴露工具目录。',
        'AGENT_TOOL_DEFINITION_BUDGET_EXCEEDED',
        400,
        {
          fatal: true,
          userMessage: '当前 MCP 工具目录超过处理上限，请减少工具或停用部分 MCP 服务后重试。',
        },
      );
    }
    throw mcpToolError(
      '单个 MCP 工具定义超过本轮工具定义预算，无法在不截断 inputSchema 的情况下暴露。',
      'AGENT_TOOL_DEFINITION_BUDGET_EXCEEDED',
      400,
      {
        fatal: true,
        userMessage: '当前 MCP 工具定义过大，无法安全提供给模型，请减少工具或检查该服务的 Schema。',
      },
    );
  }

  async function buildCatalog() {
    let selectedToolIds = allowedToolIds;
    if (!selectedToolIds.length && selectionMode === 'default' && typeof pluginService?.ensureTools === 'function') {
      await pluginService.ensureTools();
      selectedToolIds = typeof pluginService?.defaultSelectedToolIds === 'function'
        ? pluginService.defaultSelectedToolIds(clientTokens)
        : [];
    }
    const resolveSelected = () => {
      const resolved = typeof pluginService?.resolveSelectedTools === 'function'
        ? pluginService.resolveSelectedTools(selectedToolIds)
        : [];
      return Array.isArray(resolved) ? resolved : [];
    };
    const unresolvedToolIds = selected => {
      const resolved = new Set(selected.map(item => String(item?.toolId || '')).filter(Boolean));
      return selectedToolIds.filter(toolId => !resolved.has(toolId));
    };
    let selected = resolveSelected();
    let unresolved = unresolvedToolIds(selected);
    if (unresolved.length) {
      let refreshError = null;
      let refreshed = false;
      if (typeof pluginService?.ensureTools === 'function') {
        try {
          await pluginService.ensureTools({ force: true });
          refreshed = true;
        } catch (error) {
          refreshError = error;
        }
        selected = resolveSelected();
        unresolved = unresolvedToolIds(selected);
      }
      if (unresolved.length) {
        if (!refreshed || refreshError || selectionMode !== 'explicit') {
          throw selectedToolsUnavailableError(refreshError);
        }
        let publishedPlugins = null;
        try {
          publishedPlugins = typeof pluginService?.publicPlugins === 'function'
            ? pluginService.publicPlugins()
            : null;
        } catch {
          publishedPlugins = null;
        }
        if (!Array.isArray(publishedPlugins)) throw selectedToolsUnavailableError();
        const readyServerIds = new Set(publishedPlugins
          .filter(plugin => plugin?.type === 'mcp' && plugin.enabled !== false && plugin.availability === 'ready')
          .map(plugin => stringValue(plugin.id))
          .filter(Boolean));
        // A refreshed ready catalog is authoritative for removed tool IDs. Keep the
        // remaining explicit selection working, but never mask an unavailable server.
        const staleToolIds = unresolved.filter(toolId => {
          const separator = toolId.lastIndexOf(':');
          return separator > 0 && readyServerIds.has(toolId.slice(0, separator));
        });
        if (staleToolIds.length !== unresolved.length) throw selectedToolsUnavailableError();
        const staleSet = new Set(staleToolIds);
        selectedToolIds = selectedToolIds.filter(toolId => !staleSet.has(toolId));
        if (!selectedToolIds.length) throw selectedToolsUnavailableError();
        // A ready catalog migration must not leave an explicit selection with
        // the old server tools and without newly introduced safe defaults. Only
        // carry forward read-only defaults, and only for servers that still
        // have a surviving selected tool; write and destructive tools remain
        // explicit opt-ins.
        const changedServerIds = new Set(staleToolIds.map(toolId => toolId.slice(0, toolId.lastIndexOf(':'))));
        const selectedAfterRefresh = new Set(selectedToolIds);
        for (const plugin of publishedPlugins) {
          if (!changedServerIds.has(plugin.id) || plugin.availability !== 'ready' || plugin.enabled === false) continue;
          const serverPrefix = plugin.id + ':';
          if (!selectedToolIds.some(toolId => toolId.startsWith(serverPrefix))) continue;
          for (const tool of Array.isArray(plugin.tools) ? plugin.tools : []) {
            if (tool.risk !== 'read' || tool.defaultEnabled === false) continue;
            const toolId = serverPrefix + tool.name;
            if (selectedAfterRefresh.has(toolId)) continue;
            selectedAfterRefresh.add(toolId);
            selectedToolIds.push(toolId);
          }
        }
        selected = resolveSelected();
        if (!selected.length) throw selectedToolsUnavailableError();
      }
    }
    if (!selected.length) {
      catalog = { servers: [], toolByModelName: new Map(), revision: '' };
      return catalog;
    }

    const metadataList = typeof pluginService?.routingMetadata === 'function'
      ? pluginService.routingMetadata()
      : [];
    const metadataById = new Map((Array.isArray(metadataList) ? metadataList : []).map(item => [item.id, item]));
    const groups = new Map();
    for (const item of selected) {
      if (!item?.plugin || !item?.tool || !item.toolId) throw selectedToolsUnavailableError();
      if (item.plugin.type !== 'mcp') throw selectedToolsUnavailableError();
      const serverId = stringValue(item.plugin.id);
      if (!serverId) throw selectedToolsUnavailableError();
      if (item.plugin.availability !== 'ready') throw selectedToolsUnavailableError();
      if (!groups.has(serverId)) groups.set(serverId, { plugin: item.plugin, tools: [] });
      groups.get(serverId).tools.push(item);
    }

    const usedNames = new Set();
    const servers = [];
    const toolByModelName = new Map();
    for (const [serverId, group] of groups) {
      const plugin = group.plugin;
      const meta = metadataById.get(serverId) || {};
      const label = stringValue(meta.label || plugin.label || plugin.connectionLabel || serverId).slice(0, 80) || serverId;
      const businessDescriptionSource = meta.businessDescriptionText || plugin.businessDescriptionText
        || richText.richTextToPlainText(meta.businessDescription || plugin.businessDescription || '');
      const businessDescriptionText = stringValue(businessDescriptionSource);
      const businessDescriptionMarkdown = stringValue(
        richText.richTextToMarkdown(meta.businessDescription || plugin.businessDescription || ''),
      ) || businessDescriptionText;
      const usageInstructions = stringValue(
        richText.richTextToMarkdown(meta.usageInstructions || plugin.usageInstructions || '')
        || meta.usageInstructionsText
        || '',
      );
      const serverInstructions = stringValue(plugin.serverInstructions || '');
      const server = {
        id: serverId,
        label,
        businessDescriptionText,
        businessDescriptionMarkdown,
        usageInstructions,
        serverInstructions,
        connectionId: stringValue(meta.connectionId || plugin.connectionId || `mcp-${serverId}`),
        tools: [],
      };
      for (const selectedItem of group.tools) {
        const tool = selectedItem.tool;
        const toolName = stringValue(tool?.name);
        if (!toolName) throw selectedToolsUnavailableError();
        if (!isPlainObject(tool.inputSchema)) throw selectedToolsUnavailableError();
        const risk = stringValue(tool.risk);
        if (!['read', 'write', 'destructive', 'external'].includes(risk)) throw selectedToolsUnavailableError();
        const repeatPolicy = stringValue(tool.repeatPolicy);
        if (repeatPolicy && !['standard', 'polling'].includes(repeatPolicy)) throw selectedToolsUnavailableError();
        const modelName = namespacedToolName(serverId, toolName, usedNames);
        usedNames.add(modelName);
        const entry = {
          serverId,
          timeoutMs: selectedItem.timeoutMs ?? MCP_TOOL_TIMEOUT_MS,
          serverLabel: label,
          connectionId: server.connectionId,
          toolId: stringValue(selectedItem.toolId),
          toolName,
          modelName,
          title: stringValue(tool.title || tool.name || toolName).slice(0, 120),
          description: stringValue(tool.description),
          inputSchema: tool.inputSchema,
          risk,
          ...(repeatPolicy ? { repeatPolicy } : {}),
        };
        server.tools.push(entry);
        toolByModelName.set(modelName, entry);
      }
      if (!server.tools.length) throw selectedToolsUnavailableError();
      servers.push(server);
    }

    if (servers.length === 1) {
      activeServerId = servers[0].id;
      activeToolOffset = 0;
    }
    catalog = { servers, toolByModelName, revision: catalogRevision(servers) };
    return catalog;
  }

  async function ensureCatalog() {
    if (!enabled) return { servers: [], toolByModelName: new Map(), revision: '' };
    if (!pluginService) throw selectedToolsUnavailableError();
    if (catalog) return catalog;
    if (catalogPromise) return catalogPromise;
    catalogPromise = buildCatalog();
    try {
      return await catalogPromise;
    } catch (error) {
      catalogPromise = null;
      throw error;
    }
  }

  async function listTools(options = {}) {
    currentRoundInstructions = [];
    const current = await ensureCatalog();
    if (!current.servers.length) return [];
    const reservedFunctionTools = Array.isArray(options.reservedFunctionTools) ? options.reservedFunctionTools : [];
    const reservedProviderTools = Array.isArray(options.reservedProviderTools) ? options.reservedProviderTools : [];
    reservedBytes = contract.responsesToolsByteLength(reservedFunctionTools, reservedProviderTools);
    const direct = directTools(current);
    if (direct) {
      currentRoundInstructions = mcpInstructionsForServers(current.servers);
      return direct.slice();
    }
    const activeServer = current.servers.find(server => server.id === activeServerId);
    if (!activeServer) return [selectorDescriptor(current)];
    const compiled = compileBatch(current, activeServer, activeToolOffset);
    currentRoundInstructions = mcpInstructionsForServers([activeServer]);
    return [compiled.selector, ...compiled.tools];
  }

  function mcpInstructions() {
    return currentRoundInstructions.map(item => ({ ...item }));
  }

  async function execute({ name = '', args = {}, signal = null, timeoutMs } = {}) {
    if (!isPlainObject(args)) {
      throw mcpToolError('工具参数必须是 JSON 对象。', 'PLUGIN_ARGUMENT_INVALID', 400, {
        fatal: false,
        toolMessage: '工具参数必须是 JSON 对象。',
        toolTraceSummary: '工具参数无效，已交回模型处理',
      });
    }
    const current = await ensureCatalog();
    if (!enabled || !current.servers.length) {
      throw mcpToolError('当前没有可用的 MCP 能力。', 'PLUGIN_TOOL_NOT_AUTHORIZED', 403, {
        fatal: true,
        userMessage: '当前没有可用的 MCP 能力。',
      });
    }
    const direct = directTools(current);
    if (name === SELECT_SERVER_TOOL) {
      if (direct) {
        throw mcpToolError('当前工具目录已在单轮预算内直接暴露，不需要选择 MCP 服务。', 'PLUGIN_SERVER_SELECTION_INVALID', 400, {
          fatal: true,
          userMessage: contract.AGENT_ERROR_MESSAGES.unavailableCapability,
        });
      }
      const requested = stringValue(args?.server_id);
      const server = current.servers.find(item => item.id === requested);
      if (!server) {
        throw mcpToolError('请选择可用列表中的 MCP 服务。', 'PLUGIN_SERVER_SELECTION_INVALID', 400, {
          fatal: true,
          userMessage: contract.AGENT_ERROR_MESSAGES.unavailableCapability,
        });
      }
      const parsedCursor = parseCursor(args?.cursor, server, current);
      if (!parsedCursor.ok) throw invalidBatchCursorError(server);
      const compiled = compileBatch(current, server, parsedCursor.offset);
      if (!compiled) throw invalidBatchCursorError(server);
      const alreadyActive = activeServerId === server.id && activeToolOffset === parsedCursor.offset;
      activeServerId = server.id;
      activeToolOffset = parsedCursor.offset;
      return {
        content: JSON.stringify({
          ok: true,
          selected_server_id: server.id,
          selected_server_label: server.label,
          total_tools: server.tools.length,
          batch: compiled.batch.meta,
          next_cursor: compiled.batch.nextCursor,
          ...(alreadyActive ? {
            already_active: true,
            guidance: '该服务已是当前活动批次。不要重复调用 mcp_select_server；请直接调用当前轮已提供的能力工具，仅在需要切换服务或按 next_cursor 翻页时再次调用本工具。',
          } : {}),
        }),
        display: {
          capability: 'mcp',
          label: '选择 MCP 服务',
          serverName: server.label,
          toolName: SELECT_SERVER_TOOL,
          summary: `已选择能力：${server.label}`,
        },
      };
    }

    const entry = current.toolByModelName.get(name);
    if (!entry) {
      throw mcpToolError('请求的 MCP 工具当前不可用。', 'PLUGIN_TOOL_NOT_AUTHORIZED', 403, {
        fatal: true,
        userMessage: contract.AGENT_ERROR_MESSAGES.unavailableCapability,
      });
    }
    if (!direct) {
      const activeServer = current.servers.find(server => server.id === activeServerId) || null;
      if (!activeServer || entry.serverId !== activeServer.id) {
        throw mcpToolError('请先选择对应的 MCP 服务。', 'PLUGIN_SERVER_SELECTION_INVALID', 403, {
          fatal: true,
          userMessage: contract.AGENT_ERROR_MESSAGES.unavailableCapability,
        });
      }
      const compiled = compileBatch(current, activeServer, activeToolOffset);
      if (!compiled || !compiled.batch.entries.includes(entry)) {
        throw mcpToolError('该 MCP 工具不在当前加载批次中，请先加载对应批次。', 'PLUGIN_TOOL_NOT_AUTHORIZED', 403, {
          fatal: true,
          userMessage: contract.AGENT_ERROR_MESSAGES.unavailableCapability,
        });
      }
    }

    // A cached page is a sizing decision only. Always check current permissions.
    const resolved = typeof pluginService.resolveSelectedTools === 'function'
      ? pluginService.resolveSelectedTools([entry.toolId])
      : [];
    const selected = Array.isArray(resolved) ? resolved[0] : null;
    if (!selected) {
      throw mcpToolError('该 MCP 工具未启用或已从允许列表移除。', 'PLUGIN_TOOL_NOT_AUTHORIZED', 403, {
        fatal: true,
        userMessage: '该 MCP 工具未启用或已从允许列表移除，已停止执行。',
      });
    }
    const plugin = selected.plugin;
    const connectionId = stringValue(plugin.connectionId || entry.connectionId || `mcp-${entry.serverId}`);
    const authType = stringValue(plugin.auth?.type);
    if (!['server', 'client', 'client-first', 'none'].includes(authType)) {
      throw mcpToolError('MCP 服务鉴权配置无效。', 'PLUGINS_UNAVAILABLE', 400, {
        fatal: true,
        userMessage: contract.AGENT_ERROR_MESSAGES.unavailableCapability,
      });
    }
    let clientToken = '';
    if (authType === 'client' || authType === 'client-first') {
      const normalized = normalizeClientToken(clientTokens[connectionId]);
      if (normalized === null) {
        throw mcpToolError('MCP 用户 Token 格式无效，请在插件面板重新设置后重试。', 'PLUGIN_CLIENT_TOKEN_INVALID', 400, {
          fatal: true,
          userMessage: 'MCP 用户 Token 格式无效，请在插件面板重新设置后重试。',
        });
      }
      clientToken = normalized;
      if (authType === 'client' && !clientToken) {
        throw mcpToolError(
          `请先在插件面板为「${entry.serverLabel}」设置用户 Token，再重试。`,
          'PLUGIN_CLIENT_TOKEN_REQUIRED',
          401,
          {
            fatal: true,
            userMessage: `请先在插件面板为「${entry.serverLabel}」设置用户 Token，再重试。`,
          },
        );
      }
    }
    const abort = () => {
      const error = new Error('任务已停止');
      error.name = 'AbortError';
      error.code = 'AGENT_CANCELLED';
      error.cancelled = true;
      return error;
    };
    if (signal?.aborted) throw abort();
    let result;
    try {
      result = await pluginService.callTool(entry.toolId, args, {
        signal,
        timeoutMs,
        clientToken,
      });
    } catch (error) {
      if (signal?.aborted) throw abort();
      throw mcpFailureFrom(error, entry.serverLabel);
    }
    if (signal?.aborted) throw abort();
    if (!isPlainObject(result) || typeof result.content !== 'string') {
      throw mcpToolError('MCP 服务返回了无效结果。', 'AGENT_TOOL_RESULT_INVALID', 502, {
        fatal: true,
        userMessage: 'MCP 服务返回了无效结果，请重试或检查服务配置。',
      });
    }
    const label = entry.title || entry.toolName;
    return {
      content: result.content,
      display: {
        capability: 'mcp',
        label,
        serverName: entry.serverLabel,
        toolName: entry.toolName,
        summary: `已完成能力调用：${label}`,
      },
    };
  }

  return Object.freeze({ listTools, execute, ensureCatalog, mcpInstructions });
}
module.exports = {
  SELECT_SERVER_TOOL,
  namespacedToolName,
  mcpToolError,
  mcpFailureFrom,
  createMcpToolAdapter,
};
