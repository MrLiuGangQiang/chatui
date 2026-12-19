'use strict';

const contract = require('../../../shared/agent-contract');
const { createMcpToolAdapter } = require('./tools/mcp.tool');
const { createImageToolAdapter } = require('./tools/image.tool');

function registryError(message, code = 'AGENT_TOOL_FAILED', statusCode = 502) {
  const error = new Error(String(message || '工具调用失败'));
  error.code = String(code || 'AGENT_TOOL_FAILED');
  error.statusCode = Number(statusCode) || 502;
  return error;
}

function assertFunctionTools(tools = [], label = 'function tools') {
  if (!Array.isArray(tools)) throw registryError(`${label} 必须是数组。`, 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
  const names = new Set();
  for (const tool of tools) {
    contract.assertAgentToolDescriptor(tool);
    const name = String(tool.name || '').trim();
    if (names.has(name)) {
      throw registryError(`Agent 工具名称重复：${name}`, 'AGENT_TOOL_DUPLICATE', 400);
    }
    names.add(name);
  }
  return tools;
}

function assertProviderTools(tools = []) {
  if (!Array.isArray(tools)) throw registryError('providerTools 必须是数组。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
  const types = new Set();
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool) || String(tool.type || '') !== 'web_search') {
      throw registryError('原生工具描述无效。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
    }
    if (types.has(tool.type)) throw registryError('原生工具名称重复。', 'AGENT_TOOL_DUPLICATE', 400);
    types.add(tool.type);
  }
  return tools;
}

function createAgentToolRuntime({
  request = {},
  pluginService = null,
  resources = [],
  artifacts = [],
  upstream = {},
  providerCapabilities = null,
  onArtifactsReady = null,
} = {}) {
  if (!request) throw new TypeError('Agent request is required');
  const mcpAdapter = createMcpToolAdapter({ pluginService, request });
  const imageAdapter = createImageToolAdapter({
    request,
    resources,
    artifacts,
    upstream,
    providerCapabilities,
    onArtifactsReady,
  });

  async function listTools() {
    const imageTools = assertFunctionTools(imageAdapter.listTools(), '内置工具');
    const providerTools = assertProviderTools(
      request.capabilities?.webSearch === true ? [{ type: 'web_search' }] : [],
    );
    const mcpTools = assertFunctionTools(
      await mcpAdapter.listTools({ reservedFunctionTools: imageTools, reservedProviderTools: providerTools }),
      'MCP 工具',
    );
    const functionTools = [...imageTools, ...mcpTools];
    const names = new Set();
    for (const tool of functionTools) {
      if (names.has(tool.name)) {
        throw registryError(`Agent 工具名称重复：${tool.name}`, 'AGENT_TOOL_DUPLICATE', 400);
      }
      names.add(tool.name);
    }
    if (contract.responsesToolsByteLength(functionTools, providerTools) > contract.AGENT_TOOL_DEFINITION_BUDGET) {
      throw registryError(
        '本轮工具定义超过 512 KiB 上限，请减少启用工具或缩小 MCP 目录后重试。',
        'AGENT_TOOL_DEFINITION_BUDGET_EXCEEDED',
        400,
      );
    }
    return { functionTools, providerTools };
  }

  async function execute(call = {}) {
    const name = String(call.name || '').trim();
    if (!name) throw registryError('缺少工具名称。', 'AGENT_TOOL_NOT_FOUND', 400);
    if (name === contract.AGENT_TOOL_NAMES.mcpSelectServer || name.startsWith('mcp__')) {
      return mcpAdapter.execute({
        name,
        args: call.args,
        signal: call.signal,
        timeoutMs: call.timeoutMs,
        request: call.request,
        round: call.round,
      });
    }
    if (name === contract.AGENT_TOOL_NAMES.imageGenerate || name === contract.AGENT_TOOL_NAMES.imageEdit) {
      return imageAdapter.execute({
        name,
        args: call.args,
        signal: call.signal,
        request: call.request,
        round: call.round,
      });
    }
    throw registryError(contract.AGENT_ERROR_MESSAGES.misunderstood, 'AGENT_TOOL_NOT_FOUND', 400);
  }

  return Object.freeze({
    listTools,
    execute,
    adapters: Object.freeze({ mcp: mcpAdapter, image: imageAdapter }),
  });
}

module.exports = { createAgentToolRuntime, registryError, assertFunctionTools, assertProviderTools };
