'use strict';

const assert = require('assert');
const { Readable } = require('stream');
const capabilityRegistry = require('../../shared/capability-registry');
const dispatchContract = require('../../shared/dispatch-contract');
const chatService = require('../../client/services/chat-service');
const { normalizeWebSearchJobError } = require('../../server/jobs/chat');
const contract = require('../../shared/agent-contract');
const { createAgentToolRuntime } = require('../../server/services/agent/tool-registry.service');
const { createWebSearchCapabilityService } = require('../../server/services/agent/web-search-capability.service');
const { runAgentKernel } = require('../../server/services/agent/kernel.service');

const OPENAI_TOOLS = [{ type: 'web_search' }];
const DEEPSEEK_TOOLS = [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }];
const DEFAULT_SOURCES = [{ type: 'url', url: 'https://example.com/news', title: '最新消息' }];

function makeAgentRequest(overrides = {}) {
  return contract.assertAgentRunRequest({
    schema_version: 'agent_run.v1',
    model: { chat: 'gpt-test' },
    messages: [{ role: 'user', content: '查一下最新消息' }],
    resources: [],
    mode: 'auto',
    capabilities: { webSearch: true, images: false, mcp: { enabled: false } },
    options: { reasoningEnabled: false },
    ...overrides,
  });
}

function searchCandidates() {
  return [
    { method: 'web_search', tools: OPENAI_TOOLS.map(tool => ({ ...tool })) },
    { method: 'deepseek_web', tools: DEEPSEEK_TOOLS.map(tool => ({ ...tool })) },
  ];
}

function makeCapability({ method = 'web_search', cacheHit = false } = {}) {
  const calls = { resolve: [], remember: [], forget: [] };
  return {
    calls,
    async resolve(entry) {
      calls.resolve.push({ ...entry });
      const candidates = searchCandidates();
      const selected = candidates.find(item => item.method === method) || candidates[0];
      return {
        key: 'cache-key',
        method: selected.method,
        tools: selected.tools.map(tool => ({ ...tool })),
        candidates,
        cacheHit,
      };
    },
    async remember(entry) {
      calls.remember.push({ ...entry });
      return true;
    },
    async forget(entry) {
      calls.forget.push({ ...entry });
      return true;
    },
  };
}

function createMemoryCache() {
  const values = new Map();
  return {
    async getJson(key) {
      return values.has(key) ? JSON.parse(values.get(key)) : null;
    },
    async setJson(key, value) {
      values.set(key, JSON.stringify(value));
      return true;
    },
    async delete(key) {
      return values.delete(key);
    },
  };
}

function makeMcpPluginService() {
  const tool = {
    name: 'search_kb',
    title: '检索本地知识库',
    description: '查询本地知识库',
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    },
  };
  const plugin = {
    id: 'kb',
    type: 'mcp',
    label: '本地知识库',
    connectionId: 'mcp-kb',
    enabled: true,
    availability: 'ready',
    auth: { type: 'server', token: 'server-token' },
    toolsDefaultEnabled: true,
    businessDescriptionText: '',
    tools: [tool],
  };
  return {
    resolveSelectedTools(toolIds = []) {
      return toolIds.includes('kb:search_kb') ? [{ plugin, tool, toolId: 'kb:search_kb' }] : [];
    },
    async ensureTools() { return [plugin]; },
    routingMetadata() {
      return [{
        id: plugin.id,
        label: plugin.label,
        connectionId: plugin.connectionId,
        connectionLabel: plugin.label,
        businessDescriptionText: '',
      }];
    },
    async callTool() { return { content: 'ok' }; },
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function webSearchResponse({ text = '最新搜索结果。', sources = DEFAULT_SOURCES, id = 'ws_1' } = {}) {
  return jsonResponse({
    status: 'completed',
    output: [
      {
        id,
        type: 'web_search_call',
        status: 'completed',
        kind: 'search',
        action: { type: 'search', sources },
      },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text }],
      },
    ],
  });
}

function deepSeekChatSearchResponse({
  text = 'DeepSeek 最新搜索结果。',
  sources = DEFAULT_SOURCES,
  annotations = [{ type: 'url_citation', url_citation: { url: 'https://example.com/cited', title: '引用来源' } }],
  id = 'ds_ws_1',
  page = null,
} = {}) {
  const calls = [{
    index: 0,
    id,
    type: 'deepseek_web_search',
    kind: 'search',
    status: 'completed',
    action: { type: 'search', queries: ['最新消息'] },
    sources,
  }];
  if (page) {
    calls.push({
      index: calls.length,
      id: 'ds_read_1',
      type: 'deepseek_read_url',
      kind: 'read_link',
      status: 'completed',
      page,
    });
  }
  return jsonResponse({
    id: 'chatcmpl_1',
    object: 'chat.completion',
    model: 'deepseek-pro',
    choices: [{
      index: 0,
      finish_reason: 'stop',
      message: {
        role: 'assistant',
        content: text,
        annotations,
        server_tool_calls: [{
          index: 0,
          calls,
        }],
      },
    }],
    usage: {
      prompt_tokens: 128,
      completion_tokens: 32,
      total_tokens: 160,
      server_tool_use: { tool_search: 1, tool_fetch: 0 },
    },
  });
}

function sseEvent(data) {
  return `data: ${JSON.stringify(data)}\n\n`;
}

function sseResponse(chunks) {
  return {
    ok: true,
    status: 200,
    headers: { get(name) { return String(name).toLowerCase() === 'content-type' ? 'text/event-stream' : null; } },
    body: Readable.from(chunks.map(chunk => Buffer.from(String(chunk), 'utf8'))),
  };
}

function unsupportedResponse(toolName) {
  return jsonResponse({
    error: {
      code: toolName + '_not_supported',
      message: toolName + ' tool is not supported by this model',
    },
  }, 400);
}

function mockUpstream(responses, calls) {
  let index = 0;
  return (url, options = {}) => {
    calls.push({
      url: String(url),
      method: String(options.method || 'GET').toUpperCase(),
      body: options.body ? JSON.parse(options.body) : null,
      headers: options.headers,
    });
    const response = responses[Math.min(index, responses.length - 1)];
    index += 1;
    return {
      response: Promise.resolve(response),
      touch() {},
      cleanup() {},
    };
  };
}

function makeRuntime({ request = makeAgentRequest(), capability = null, upstreamFetch, pluginService = null, errorLog = null, webSearchConfig } = {}) {
  const baseUrl = 'https://endpoint.example/v1';
  const searchConfig = webSearchConfig === undefined
    ? { baseUrl, apiKey: 'sk-test', model: request?.model?.agent || request?.model?.chat || 'gpt-test' }
    : webSearchConfig;
  return createAgentToolRuntime({
    request,
    pluginService,
    baseUrl,
    webSearchConfig: searchConfig,
    webSearchCapability: capability,
    upstreamFetch,
    errorLog,
    upstream: {
      upstreamTimeoutMs: 15000,
    },
  });
}

function testWebSearchCapabilityIsRegistered() {
  const capability = capabilityRegistry.capabilityFor('web_search');
  assert.deepStrictEqual({ api: capability.api, mode: capability.mode }, { api: 'chat', mode: 'chat' });
  assert.strictEqual(capabilityRegistry.CAPABILITIES.web_search.operation, 'web_search');
}

async function testAgentToolRuntimeExposesBuiltinWebSearchToolUnlessDisabled() {
  const enabled = await makeRuntime({ capability: makeCapability() }).listTools();
  const searchTool = enabled.functionTools.find(tool => tool.name === contract.AGENT_TOOL_NAMES.webSearch);
  assert.ok(searchTool, 'web search must be exposed as the built-in search_web function tool');
  assert.strictEqual(searchTool.source, 'builtin');
  assert.strictEqual(searchTool.capability, 'web_search');
  assert.strictEqual(searchTool.stage, 'execute_capability');
  assert.deepStrictEqual(searchTool.inputSchema.required, ['query']);
  assert.deepStrictEqual(enabled.providerTools, [], 'the main Agent must not directly receive native provider search tools');

  const disabledRequest = makeAgentRequest({
    capabilities: { webSearch: false, images: false, mcp: { enabled: false } },
  });
  const disabled = await makeRuntime({ request: disabledRequest, capability: makeCapability() }).listTools();
  assert.ok(!disabled.functionTools.some(tool => tool.name === contract.AGENT_TOOL_NAMES.webSearch));
  assert.deepStrictEqual(disabled.providerTools, []);
}

async function testAgentToolRuntimeKeepsGlobalSearchWithMcpTools() {
  const request = makeAgentRequest({
    capabilities: {
      webSearch: true,
      images: false,
      mcp: { enabled: true, allowedToolIds: ['kb:search_kb'], clientTokens: {} },
    },
  });
  const tools = await makeRuntime({
    request,
    capability: makeCapability(),
    pluginService: makeMcpPluginService(),
  }).listTools();
  const names = tools.functionTools.map(tool => tool.name);
  assert.ok(names.includes('search_web'));
  assert.ok(names.includes('mcp__kb__search_kb'));
  assert.ok(names.indexOf('search_web') < names.indexOf('mcp__kb__search_kb'));
  assert.deepStrictEqual(tools.providerTools, []);
}

async function testWebSearchToolUsesCachedOpenAiFormatDirectly() {
  const calls = [];
  const capability = makeCapability({ method: 'web_search', cacheHit: true });
  const runtime = makeRuntime({
    capability,
    upstreamFetch: mockUpstream([webSearchResponse()], calls),
  });
  const result = await runtime.execute({
    name: contract.AGENT_TOOL_NAMES.webSearch,
    args: { query: '查询今天的公开新闻' },
  });

  assert.strictEqual(calls.length, 1, 'a cached format must be used directly without probing the other format');
  assert.strictEqual(calls[0].url, 'https://endpoint.example/v1/responses');
  assert.strictEqual(calls[0].body.model, 'gpt-test');
  assert.deepStrictEqual(calls[0].body.tools, OPENAI_TOOLS);
  assert.ok(!calls[0].body.tools.some(tool => tool.type === 'function'));
  assert.ok(JSON.stringify(calls[0].body.input).includes('查询今天的公开新闻'));
  assert.strictEqual(calls[0].body.stream, true);
  assert.deepStrictEqual(calls[0].body.reasoning, { effort: 'none' });

  const output = JSON.parse(result.content);
  assert.strictEqual(output.ok, true);
  assert.match(output.answer, /最新搜索结果/);
  assert.deepStrictEqual(output.sources, [{ url: 'https://example.com/news', title: '最新消息' }]);
  assert.strictEqual(result.display.capability, 'web_search');
  assert.match(result.display.label, /1 个来源/);
  assert.deepStrictEqual(capability.calls.remember, [{
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-test',
    method: 'web_search',
  }]);
  assert.deepStrictEqual(capability.calls.forget, []);
}

async function testWebSearchToolUsesCachedDeepSeekFormatDirectly() {
  const calls = [];
  const capability = makeCapability({ method: 'deepseek_web', cacheHit: true });
  const request = makeAgentRequest({ model: { chat: 'deepseek-pro' } });
  const runtime = makeRuntime({
    request,
    capability,
    upstreamFetch: mockUpstream([deepSeekChatSearchResponse({
      text: 'DeepSeek 搜索结果。',
      sources: [
        { type: 'url', url: 'https://example.com/news', title: '最新消息' },
        { type: 'url', url: 'https://example.com/extra', title: '', site_name: '补充来源' },
      ],
      annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.com/cited', title: '引用来源' } }],
      page: { url: 'https://example.com/page', title: '页面来源' },
    })], calls),
  });
  const result = await runtime.execute({
    name: contract.AGENT_TOOL_NAMES.webSearch,
    args: { query: '查询 DeepSeek 最新动态' },
  });

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'https://endpoint.example/v1/chat/completions');
  assert.strictEqual(calls[0].method, 'POST');
  assert.deepStrictEqual(calls[0].body.tools, DEEPSEEK_TOOLS);
  assert.strictEqual(calls[0].body.model, 'deepseek-pro');
  assert.deepStrictEqual(calls[0].body.thinking, { type: 'disabled' });
  assert.strictEqual(calls[0].body.stream, true);
  assert.strictEqual(Object.hasOwn(calls[0].body, 'max_tokens'), false, 'search model output must not be capped');
  assert.strictEqual(Object.hasOwn(calls[0].body, 'input'), false);
  assert.strictEqual(Object.hasOwn(calls[0].body, 'reasoning'), false);
  assert.ok(Array.isArray(calls[0].body.messages));
  assert.ok(JSON.stringify(calls[0].body.messages).includes('查询 DeepSeek 最新动态'));
  assert.deepStrictEqual(capability.calls.remember, [{
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-pro',
    method: 'deepseek_web',
  }]);
  const output = JSON.parse(result.content);
  assert.match(output.answer, /DeepSeek 搜索结果/);
  assert.strictEqual(output.sourceCount, 4);
  assert.deepStrictEqual(output.sources, [
    { url: 'https://example.com/news', title: '最新消息' },
    { url: 'https://example.com/extra', title: '补充来源' },
    { url: 'https://example.com/page', title: '页面来源' },
    { url: 'https://example.com/cited', title: '引用来源' },
  ]);
}

async function testWebSearchToolFallsBackToNextNativeFormatAndCachesWinner() {
  const calls = [];
  const capability = makeCapability({ method: 'web_search', cacheHit: false });
  const runtime = makeRuntime({
    capability,
    upstreamFetch: mockUpstream([
      jsonResponse({ error: { code: 'not_found', message: 'responses endpoint not found' } }, 404),
      deepSeekChatSearchResponse({ text: '回退后的搜索结果。' }),
    ], calls),
  });
  const result = await runtime.execute({
    name: contract.AGENT_TOOL_NAMES.webSearch,
    args: { query: '查询最新政策' },
  });

  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0].url, 'https://endpoint.example/v1/responses');
  assert.strictEqual(calls[1].url, 'https://endpoint.example/v1/chat/completions');
  assert.deepStrictEqual(calls[0].body.tools, OPENAI_TOOLS);
  assert.deepStrictEqual(calls[1].body.tools, DEEPSEEK_TOOLS);
  assert.strictEqual(calls[1].body.model, 'gpt-test');
  assert.deepStrictEqual(capability.calls.forget, [], 'a cache miss must not delete unrelated cache entries');
  assert.deepStrictEqual(capability.calls.remember, [{
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-test',
    method: 'deepseek_web',
  }]);
  assert.match(JSON.parse(result.content).answer, /回退后的搜索结果/);
}

async function testWebSearchToolClearsFailedCachedFormatBeforeFallback() {
  const calls = [];
  const capability = makeCapability({ method: 'deepseek_web', cacheHit: true });
  const request = makeAgentRequest({ model: { chat: 'deepseek-pro' } });
  const runtime = makeRuntime({
    request,
    capability,
    upstreamFetch: mockUpstream([
      jsonResponse({ error: { message: 'gateway internal error' } }, 500),
      webSearchResponse({ text: '切换格式后成功。' }),
    ], calls),
  });
  const result = await runtime.execute({
    name: contract.AGENT_TOOL_NAMES.webSearch,
    args: { query: '查询最新数据' },
  });

  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0].url, 'https://endpoint.example/v1/chat/completions');
  assert.strictEqual(calls[1].url, 'https://endpoint.example/v1/responses');
  assert.deepStrictEqual(calls[0].body.tools, DEEPSEEK_TOOLS);
  assert.deepStrictEqual(calls[1].body.tools, OPENAI_TOOLS);
  assert.strictEqual(calls[0].body.model, 'deepseek-pro');
  assert.strictEqual(calls[1].body.model, 'deepseek-pro');
  assert.deepStrictEqual(capability.calls.forget, [{
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-pro',
  }]);
  assert.deepStrictEqual(capability.calls.remember, [{
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-pro',
    method: 'web_search',
  }]);
  assert.match(JSON.parse(result.content).answer, /切换格式后成功/);
}

async function testWebSearchToolReportsUnsupportedOnlyAfterAllFormatsFail() {
  const calls = [];
  const capability = makeCapability({ method: 'web_search', cacheHit: false });
  const runtime = makeRuntime({
    capability,
    upstreamFetch: mockUpstream([
      unsupportedResponse('web_search'),
      unsupportedResponse('deepseek_web_search'),
    ], calls),
  });

  await assert.rejects(
    () => runtime.execute({
      name: contract.AGENT_TOOL_NAMES.webSearch,
      args: { query: '查询公开信息' },
    }),
    error => {
      assert.strictEqual(error.code, 'AGENT_WEB_SEARCH_UNSUPPORTED');
      assert.strictEqual(error.fatal, true);
      assert.match(error.userMessage, /不支持|不可用/);
      return true;
    },
  );
  assert.strictEqual(calls.length, 2, 'every native search format must fail before reporting unsupported');
  assert.strictEqual(calls[0].url, 'https://endpoint.example/v1/responses');
  assert.strictEqual(calls[1].url, 'https://endpoint.example/v1/chat/completions');
  assert.strictEqual(calls[0].body.model, 'gpt-test');
  assert.strictEqual(calls[1].body.model, 'gpt-test');
  assert.deepStrictEqual(capability.calls.remember, []);
}

async function testWebSearchToolLogsSafeWebSearchDiagnostics() {
  const calls = [];
  const logs = [];
  const errorLog = {
    log(error, context) {
      logs.push({ error, context });
    },
  };
  const capability = makeCapability({ method: 'web_search', cacheHit: false });
  const runtime = makeRuntime({
    capability,
    errorLog,
    upstreamFetch: mockUpstream([
      jsonResponse({
        error: {
          code: 'bad_request',
          message: 'invalid api key sk-supersecret1234567890 with Bearer abcdefghijklmnop',
        },
      }, 400),
      deepSeekChatSearchResponse({ text: '备用格式成功。' }),
    ], calls),
  });

  const result = await runtime.execute({
    name: contract.AGENT_TOOL_NAMES.webSearch,
    args: { query: '查询诊断日志' },
  });

  assert.match(JSON.parse(result.content).answer, /备用格式成功/);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[1].url, 'https://endpoint.example/v1/chat/completions');
  assert.strictEqual(calls[1].body.model, 'gpt-test');
  assert.strictEqual(logs.length, 1);
  assert.strictEqual(logs[0].context.source, 'agent-web-search');
  assert.strictEqual(logs[0].context.stage, 'web_search');
  const diagnostic = String(logs[0].error.message);
  assert.match(diagnostic, /method=web_search/);
  assert.match(diagnostic, /status=400/);
  assert.match(diagnostic, /code=bad_request/);
  assert.match(diagnostic, /\[redacted\]/);
  assert.ok(!diagnostic.includes('supersecret1234567890'));
  assert.ok(!diagnostic.includes('abcdefghijklmnop'));
}

async function testWebSearchToolFailsClosedOnAuthWithoutTryingNextFormat() {
  const calls = [];
  const capability = makeCapability({ method: 'web_search', cacheHit: true });
  const runtime = makeRuntime({
    capability,
    upstreamFetch: mockUpstream([
      jsonResponse({ error: { message: 'invalid api key' } }, 401),
    ], calls),
  });

  await assert.rejects(
    () => runtime.execute({
      name: contract.AGENT_TOOL_NAMES.webSearch,
      args: { query: '查询公开信息' },
    }),
    error => {
      assert.strictEqual(error.code, 'AGENT_UPSTREAM_AUTH_FAILED');
      assert.strictEqual(error.fatal, true);
      assert.match(error.userMessage, /HTTP 401/);
      return true;
    },
  );
  assert.strictEqual(calls.length, 1, 'auth failure must not be misread as a search-format mismatch');
}

async function testWebSearchToolPrefersDeepSeekChatCompletionsForDeepSeekModel() {
  const calls = [];
  const runtime = makeRuntime({
    request: makeAgentRequest({ model: { chat: 'deepseek-pro' } }),
    capability: createWebSearchCapabilityService(),
    upstreamFetch: mockUpstream([deepSeekChatSearchResponse({ text: 'DeepSeek 优先成功。' })], calls),
  });

  const result = await runtime.execute({
    name: contract.AGENT_TOOL_NAMES.webSearch,
    args: { query: '查询今天的实时新闻' },
  });

  assert.strictEqual(calls.length, 1, 'DeepSeek models must use the chat completions search format first');
  assert.strictEqual(calls[0].url, 'https://endpoint.example/v1/chat/completions');
  assert.strictEqual(calls[0].body.model, 'deepseek-pro');
  assert.deepStrictEqual(calls[0].body.tools, DEEPSEEK_TOOLS);
  assert.ok(!calls.some(call => /\/models(?:\?|$)/.test(call.url)), 'search must never probe the models endpoint');
  assert.match(JSON.parse(result.content).answer, /DeepSeek 优先成功/);
}

async function testWebSearchToolUsesConfiguredSearchModelAndIsolatesCacheAcrossChanges() {
  const cache = createMemoryCache();
  const capability = createWebSearchCapabilityService({ cache });
  const calls = [];
  const upstreamFetch = mockUpstream([
    deepSeekChatSearchResponse({ text: 'deepseek-pro 第一次结果。' }),
    webSearchResponse({ text: 'gpt-test 结果。' }),
    deepSeekChatSearchResponse({ text: 'deepseek-pro 第二次结果。' }),
  ], calls);
  const runtimeFor = model => makeRuntime({
    request: makeAgentRequest({ model: { chat: 'chat-main', agent: 'agent-main' } }),
    webSearchConfig: {
      baseUrl: 'https://search.example/v1',
      apiKey: 'sk-search',
      model,
    },
    capability,
    upstreamFetch,
  });

  const first = await runtimeFor('deepseek-pro').execute({
    name: contract.AGENT_TOOL_NAMES.webSearch,
    args: { query: '第一次查询' },
  });
  const second = await runtimeFor('gpt-test').execute({
    name: contract.AGENT_TOOL_NAMES.webSearch,
    args: { query: '切换模型后的查询' },
  });
  const third = await runtimeFor('deepseek-pro').execute({
    name: contract.AGENT_TOOL_NAMES.webSearch,
    args: { query: '切回原模型后的查询' },
  });

  assert.strictEqual(calls.length, 3);
  assert.strictEqual(calls[0].url, 'https://search.example/v1/chat/completions');
  assert.strictEqual(calls[0].body.model, 'deepseek-pro');
  assert.strictEqual(calls[1].url, 'https://search.example/v1/responses');
  assert.strictEqual(calls[1].body.model, 'gpt-test');
  assert.deepStrictEqual(calls[1].body.tools, OPENAI_TOOLS);
  assert.strictEqual(calls[2].url, 'https://search.example/v1/chat/completions');
  assert.strictEqual(calls[2].body.model, 'deepseek-pro');
  assert.deepStrictEqual(calls[2].body.tools, DEEPSEEK_TOOLS);
  assert.ok(!calls.some(call => /\/models(?:\?|$)/.test(call.url)), 'configured search must never probe /models');
  assert.match(JSON.parse(first.content).answer, /第一次结果/);
  assert.match(JSON.parse(second.content).answer, /gpt-test 结果/);
  assert.match(JSON.parse(third.content).answer, /第二次结果/);
}

async function testWebSearchToolUsesConfiguredEndpointKeyAndModelInsteadOfChatEndpoint() {
  const calls = [];
  const capability = makeCapability({ method: 'deepseek_web', cacheHit: false });
  const runtime = makeRuntime({
    request: makeAgentRequest({ model: { chat: 'chat-main', agent: 'agent-main' } }),
    webSearchConfig: {
      baseUrl: 'https://search-provider.example/v2',
      apiKey: 'sk-search-only',
      model: 'deepseek-pro',
    },
    capability,
    upstreamFetch: mockUpstream([deepSeekChatSearchResponse({ text: '服务端搜索配置生效。' })], calls),
  });

  const result = await runtime.execute({
    name: contract.AGENT_TOOL_NAMES.webSearch,
    args: { query: '检查服务端搜索配置' },
  });

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'https://search-provider.example/v2/chat/completions');
  assert.strictEqual(calls[0].body.model, 'deepseek-pro');
  assert.strictEqual(calls[0].headers.Authorization, 'Bearer sk-search-only');
  assert.deepStrictEqual(capability.calls.resolve, [{
    baseUrl: 'https://search-provider.example/v2',
    model: 'deepseek-pro',
  }]);
  assert.deepStrictEqual(capability.calls.remember, [{
    baseUrl: 'https://search-provider.example/v2',
    model: 'deepseek-pro',
    method: 'deepseek_web',
  }]);
  assert.match(JSON.parse(result.content).answer, /服务端搜索配置生效/);
}

async function testWebSearchToolFailsClosedUntilServerConfigurationExists() {
  const missingKeyConfig = {
    baseUrl: 'https://search.example/v1',
    model: 'deepseek-pro',
    apiKey: '',
  };
  for (const webSearchConfig of [null, missingKeyConfig]) {
    const runtime = makeRuntime({ webSearchConfig, capability: makeCapability() });
    const tools = await runtime.listTools();
    assert.ok(!tools.functionTools.some(tool => tool.name === contract.AGENT_TOOL_NAMES.webSearch),
      'unconfigured server search must not expose the built-in search tool');
    await assert.rejects(
      () => runtime.execute({
        name: contract.AGENT_TOOL_NAMES.webSearch,
        args: { query: '检查未配置状态' },
      }),
      error => error.code === 'AGENT_WEB_SEARCH_UNCONFIGURED' && error.fatal === true,
    );
  }
}

async function testWebSearchToolDeepSeekFormatFallsBackWhenNativeSearchMissing() {
  const calls = [];
  const capability = makeCapability({ method: 'deepseek_web', cacheHit: false });
  const runtime = makeRuntime({
    request: makeAgentRequest({ model: { chat: 'deepseek-pro' } }),
    capability,
    upstreamFetch: mockUpstream([
      jsonResponse({
        choices: [{
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: '只用已有知识回答，没有真正搜索。' },
        }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
      webSearchResponse({ text: '回退格式搜索成功。' }),
    ], calls),
  });

  const result = await runtime.execute({
    name: contract.AGENT_TOOL_NAMES.webSearch,
    args: { query: '查询没有执行搜索时的处理' },
  });

  assert.strictEqual(calls.length, 2, 'a plain answer without native search evidence must not pass as search');
  assert.strictEqual(calls[0].url, 'https://endpoint.example/v1/chat/completions');
  assert.strictEqual(calls[1].url, 'https://endpoint.example/v1/responses');
  assert.strictEqual(calls[0].body.model, 'deepseek-pro');
  assert.strictEqual(calls[1].body.model, 'deepseek-pro');
  assert.deepStrictEqual(capability.calls.remember, [{
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-pro',
    method: 'web_search',
  }]);
  assert.match(JSON.parse(result.content).answer, /回退格式搜索成功/);
}

async function testWebSearchToolDeepSeekFormatAcceptsSearchUsageWithoutCallDetails() {
  const calls = [];
  const capability = makeCapability({ method: 'deepseek_web', cacheHit: true });
  const runtime = makeRuntime({
    request: makeAgentRequest({ model: { chat: 'deepseek-pro' } }),
    capability,
    upstreamFetch: mockUpstream([
      jsonResponse({
        choices: [{
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: '已根据原生搜索核实。' },
        }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 10,
          total_tokens: 110,
          server_tool_use: { tool_search: 1 },
        },
      }),
    ], calls),
  });

  const result = await runtime.execute({
    name: contract.AGENT_TOOL_NAMES.webSearch,
    args: { query: '查询只有搜索计数的响应' },
  });

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'https://endpoint.example/v1/chat/completions');
  const output = JSON.parse(result.content);
  assert.match(output.answer, /原生搜索核实/);
  assert.strictEqual(output.sourceCount, 0);
}

async function testWebSearchToolDeepSeekFormatFailsClosedOnAuthAndRateLimit() {
  for (const [status, expectedCode] of [
    [401, 'AGENT_UPSTREAM_AUTH_FAILED'],
    [403, 'AGENT_UPSTREAM_AUTH_FAILED'],
    [429, 'AGENT_UPSTREAM_RATE_LIMITED'],
  ]) {
    const calls = [];
    const capability = makeCapability({ method: 'deepseek_web', cacheHit: true });
    const runtime = makeRuntime({
      request: makeAgentRequest({ model: { chat: 'deepseek-pro' } }),
      capability,
      upstreamFetch: mockUpstream([jsonResponse({ error: { message: 'request rejected' } }, status)], calls),
    });

    await assert.rejects(
      () => runtime.execute({
        name: contract.AGENT_TOOL_NAMES.webSearch,
        args: { query: '查询鉴权失败时的处理' },
      }),
      error => {
        assert.strictEqual(error.code, expectedCode);
        assert.strictEqual(error.fatal, true);
        return true;
      },
    );
    assert.strictEqual(calls.length, 1, `HTTP ${status} must not switch search formats`);
    assert.strictEqual(calls[0].url, 'https://endpoint.example/v1/chat/completions');
    assert.deepStrictEqual(capability.calls.forget, [], 'auth and rate-limit failures must not evict a cached format');
  }
}

async function testAgentKernelCallsBuiltinSearchOnceAndFeedsEvidenceBack() {
  const providerCalls = [];
  const capability = makeCapability({ method: 'web_search', cacheHit: true });
  const runtime = makeRuntime({
    capability,
    upstreamFetch: mockUpstream([webSearchResponse({ text: '今天有新的公开进展。' })], providerCalls),
  });
  const request = makeAgentRequest();
  const mainTurns = [];
  const driver = {
    createSession() {
      return {
        async runTurn({ round, tools, providerTools, functionOutputs }) {
          mainTurns.push({
            round,
            names: tools.map(tool => tool.name),
            providerTools: providerTools.map(tool => tool.type),
          });
          if (round === 1) {
            return {
              text: '',
              reasoning: '',
              functionCalls: [{
                callId: 'search_1',
                name: contract.AGENT_TOOL_NAMES.webSearch,
                arguments: JSON.stringify({ query: '今天有哪些公开进展' }),
              }],
              nativeTools: [],
            };
          }
          assert.strictEqual(functionOutputs.length, 1);
          const evidence = JSON.parse(functionOutputs[0].output);
          assert.strictEqual(evidence.ok, true);
          assert.match(evidence.answer, /新的公开进展/);
          assert.deepStrictEqual(evidence.sources, [{ url: 'https://example.com/news', title: '最新消息' }]);
          return {
            text: '根据联网搜索结果：今天有新的公开进展。',
            reasoning: '',
            functionCalls: [],
            nativeTools: [],
          };
        },
      };
    },
  };

  const result = await runAgentKernel({ request, driver, toolRuntime: runtime });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.toolCalls, 1);
  assert.strictEqual(providerCalls.length, 1);
  assert.strictEqual(mainTurns[0].round, 1);
  assert.ok(mainTurns[0].names.includes('search_web'));
  assert.deepStrictEqual(mainTurns[0].providerTools, []);
  assert.deepStrictEqual(mainTurns[1].providerTools, []);
  const searchStep = result.trace.steps.find(step => step.toolName === 'search_web');
  assert.ok(searchStep);
  assert.strictEqual(searchStep.capability, 'web_search');
  assert.strictEqual(searchStep.status, 'completed');
}

async function testAgentKernelBlocksSecondBuiltinSearchWithoutExecutingOrAddingStep() {
  const providerCalls = [];
  const capability = makeCapability({ method: 'web_search', cacheHit: true });
  const runtime = makeRuntime({
    capability,
    upstreamFetch: mockUpstream([webSearchResponse({ text: '第一次搜索的结果。' })], providerCalls),
  });
  const request = makeAgentRequest();
  let secondOutput = null;
  let secondRoundHadTools = false;
  const driver = {
    createSession() {
      return {
        async runTurn({ round, tools, finalize, functionOutputs }) {
          if (round === 1) {
            return {
              text: '',
              reasoning: '',
              functionCalls: [
                {
                  callId: 'search_1',
                  name: contract.AGENT_TOOL_NAMES.webSearch,
                  arguments: JSON.stringify({ query: '第一个查询' }),
                },
                {
                  callId: 'search_2',
                  name: contract.AGENT_TOOL_NAMES.webSearch,
                  arguments: JSON.stringify({ query: '第二个查询' }),
                },
              ],
              nativeTools: [],
            };
          }
          secondRoundHadTools = finalize === false && tools.length > 0;
          assert.strictEqual(functionOutputs.length, 2);
          assert.strictEqual(JSON.parse(functionOutputs[0].output).ok, true);
          secondOutput = JSON.parse(functionOutputs[1].output);
          return {
            text: '已根据第一次搜索结果回答。',
            reasoning: '',
            functionCalls: [],
            nativeTools: [],
          };
        },
      };
    },
  };

  const result = await runAgentKernel({ request, driver, toolRuntime: runtime });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(providerCalls.length, 1, 'only one built-in search may execute per task');
  assert.strictEqual(result.toolCalls, 1, 'the blocked second call must not count as an executed action');
  assert.strictEqual(secondRoundHadTools, true, 'a blocked search must return to the model with tools available');
  assert.strictEqual(secondOutput.ok, false);
  assert.strictEqual(secondOutput.error.code, 'AGENT_WEB_SEARCH_LIMIT_REACHED');
  assert.match(secondOutput.error.message, /不要重复|不能再次搜索/);
  assert.strictEqual(
    result.trace.steps.filter(step => step.toolName === 'search_web').length,
    1,
    'the blocked second call must not add another search trace step',
  );
}

async function testWebSearchToolStreamsOpenAiSearchBeforeCompletion() {
  const calls = [];
  let releaseStream;
  const gate = new Promise(resolve => { releaseStream = resolve; });
  let settled = false;
  let firstTextResolve;
  const firstTextSeen = new Promise(resolve => { firstTextResolve = resolve; });
  const finalOutput = [
    {
      id: 'ws_stream',
      type: 'web_search_call',
      status: 'completed',
      action: { type: 'search', sources: DEFAULT_SOURCES },
    },
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: '实时结果' }],
    },
  ];
  const body = Readable.from((async function* generate() {
    yield Buffer.from(sseEvent({ type: 'response.reasoning_text.delta', delta: '先核对。' }), 'utf8');
    yield Buffer.from(sseEvent({ type: 'response.output_text.delta', delta: '实时' }), 'utf8');
    await gate;
    yield Buffer.from(sseEvent({ type: 'response.output_text.delta', delta: '结果' }), 'utf8');
    yield Buffer.from(sseEvent({ type: 'response.output_item.done', item: finalOutput[0] }), 'utf8');
    yield Buffer.from(sseEvent({ type: 'response.completed', response: { status: 'completed', output: finalOutput } }), 'utf8');
  })());
  const runtime = makeRuntime({
    capability: makeCapability({ method: 'web_search', cacheHit: true }),
    upstreamFetch: mockUpstream([{
      ok: true,
      status: 200,
      headers: { get(name) { return String(name).toLowerCase() === 'content-type' ? 'text/event-stream' : null; } },
      body,
    }], calls),
  });
  const textDeltas = [];
  const reasoningDeltas = [];
  const sourceUpdates = [];
  const pending = runtime.execute({
    name: contract.AGENT_TOOL_NAMES.webSearch,
    args: { query: '查询实时结果' },
    onTextDelta: delta => {
      textDeltas.push(delta);
      if (delta === '实时') firstTextResolve();
    },
    onReasoningDelta: delta => reasoningDeltas.push(delta),
    onSources: sources => sourceUpdates.push(sources.map(item => ({ ...item }))),
  }).then(result => {
    settled = true;
    return result;
  });

  await firstTextSeen;
  assert.strictEqual(settled, false, 'OpenAI Responses search text must reach the caller before the stream ends');
  assert.deepStrictEqual(reasoningDeltas, ['先核对。']);
  releaseStream();
  const result = await pending;
  assert.deepStrictEqual(textDeltas, ['实时', '结果']);
  assert.ok(sourceUpdates.some(sources => sources.some(item => item.url === DEFAULT_SOURCES[0].url)));
  assert.strictEqual(JSON.parse(result.content).answer, '实时结果');
}

async function testWebSearchToolStreamsDeepSeekSearchBeforeCompletion() {
  const calls = [];
  let releaseStream;
  const gate = new Promise(resolve => { releaseStream = resolve; });
  let settled = false;
  let firstTextResolve;
  const firstTextSeen = new Promise(resolve => { firstTextResolve = resolve; });
  const body = Readable.from((async function* generate() {
    yield Buffer.from(sseEvent({
      id: 'chatcmpl_stream',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { reasoning_content: '先搜索。' }, finish_reason: null }],
    }), 'utf8');
    yield Buffer.from(sseEvent({
      id: 'chatcmpl_stream',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: 'DeepSeek ' }, finish_reason: null }],
    }), 'utf8');
    await gate;
    yield Buffer.from(sseEvent({
      id: 'chatcmpl_stream',
      choices: [{
        index: 0,
        delta: {},
        server_tool_event: {
          type: 'call_started',
          step: 0,
          call: {
            index: 0,
            id: 'ds_stream_1',
            type: 'deepseek_web_search',
            kind: 'search',
            action: { type: 'search', queries: ['实时搜索'] },
          },
        },
        finish_reason: null,
      }],
    }), 'utf8');
    yield Buffer.from(sseEvent({
      id: 'chatcmpl_stream',
      choices: [{
        index: 0,
        delta: {},
        server_tool_event: {
          type: 'call_completed',
          step: 0,
          call: {
            index: 0,
            id: 'ds_stream_1',
            type: 'deepseek_web_search',
            kind: 'search',
            status: 'completed',
            sources: [{ type: 'url', url: 'https://example.com/stream', title: '实时来源' }],
          },
        },
        finish_reason: null,
      }],
    }), 'utf8');
    yield Buffer.from(sseEvent({
      id: 'chatcmpl_stream',
      object: 'chat.completion.chunk',
      choices: [{
        index: 0,
        delta: {
          content: '实时结果',
          server_tool_calls: [{
            index: 0,
            calls: [{
              index: 0,
              id: 'ds_stream_1',
              type: 'deepseek_web_search',
              kind: 'search',
              status: 'completed',
              sources: [{ type: 'url', url: 'https://example.com/stream', title: '实时来源' }],
            }],
          }],
          annotations: [{
            type: 'url_citation',
            url_citation: { url: 'https://example.com/cited', title: '引用来源' },
          }],
        },
        finish_reason: 'stop',
      }],
      usage: {
        prompt_tokens: 20,
        completion_tokens: 10,
        total_tokens: 30,
        server_tool_use: { tool_search: 1, tool_fetch: 0 },
      },
    }), 'utf8');
    yield Buffer.from('data: [DONE]\n\n', 'utf8');
  })());
  const textDeltas = [];
  const reasoningDeltas = [];
  const sourceUpdates = [];
  const runtime = makeRuntime({
    request: makeAgentRequest({ model: { chat: 'deepseek-pro' } }),
    capability: makeCapability({ method: 'deepseek_web', cacheHit: true }),
    upstreamFetch: mockUpstream([{
      ok: true,
      status: 200,
      headers: { get(name) { return String(name).toLowerCase() === 'content-type' ? 'text/event-stream' : null; } },
      body,
    }], calls),
  });
  const pending = runtime.execute({
    name: contract.AGENT_TOOL_NAMES.webSearch,
    args: { query: '查询 DeepSeek 实时结果' },
    onTextDelta: delta => {
      textDeltas.push(delta);
      if (delta === 'DeepSeek ') firstTextResolve();
    },
    onReasoningDelta: delta => reasoningDeltas.push(delta),
    onSources: sources => sourceUpdates.push(sources.map(item => ({ ...item }))),
  }).then(result => {
    settled = true;
    return result;
  });

  await firstTextSeen;
  assert.strictEqual(settled, false, 'DeepSeek search text must reach the caller before the stream ends');
  assert.deepStrictEqual(reasoningDeltas, ['先搜索。']);
  releaseStream();
  const result = await pending;
  assert.strictEqual(calls.length, 1);
  assert.match(calls[0].url, /\/chat\/completions$/);
  assert.strictEqual(calls[0].body.stream, true);
  assert.deepStrictEqual(textDeltas, ['DeepSeek ', '实时结果']);
  assert.ok(sourceUpdates.some(sources => sources.some(item => item.url === 'https://example.com/stream')));
  const output = JSON.parse(result.content);
  assert.strictEqual(output.answer, 'DeepSeek 实时结果');
  assert.deepStrictEqual(output.sources, [
    { url: 'https://example.com/stream', title: '实时来源' },
    { url: 'https://example.com/cited', title: '引用来源' },
  ]);
}

async function testWebSearchToolClearsPartialStreamBeforeFallbackCandidate() {
  const calls = [];
  const log = [];
  const capability = makeCapability({ method: 'deepseek_web', cacheHit: false });
  const runtime = makeRuntime({
    request: makeAgentRequest({ model: { chat: 'deepseek-pro' } }),
    capability,
    upstreamFetch: mockUpstream([
      sseResponse([
        sseEvent({ choices: [{ index: 0, delta: { content: '错误草稿' }, finish_reason: null }] }),
        sseEvent({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
        'data: [DONE]\n\n',
      ]),
      webSearchResponse({ text: '回退成功结果。' }),
    ], calls),
  });

  const result = await runtime.execute({
    name: contract.AGENT_TOOL_NAMES.webSearch,
    args: { query: '查询回退结果' },
    onTextDelta: delta => log.push(`text:${delta}`),
    onReset: () => log.push('reset'),
  });

  assert.ok(log.includes('text:错误草稿'), 'the rejected candidate must stream before it fails');
  assert.ok(log.indexOf('reset') > log.indexOf('text:错误草稿'), 'switching search methods must clear the rejected candidate output');
  assert.strictEqual(calls.length, 2);
  assert.match(calls[0].url, /\/chat\/completions$/);
  assert.match(calls[1].url, /\/responses$/);
  assert.match(JSON.parse(result.content).answer, /回退成功结果/);
  assert.ok(!result.content.includes('错误草稿'));
}

function testResponsesPayloadAddsOnlyTheAuthorizedWebSearchTool() {
  const payload = chatService.buildResponsesPayload('search-model', [
    { role: 'user', content: '搜索最新的人工智能新闻' },
  ], { stream: true, webSearch: true });
  assert.deepStrictEqual(payload.tools, [{ type: 'web_search' }]);
  assert.strictEqual(payload.stream, true);

  const plan = dispatchContract.compileDispatchContract({
    operation: 'web_search',
    input: '搜索最新的人工智能新闻',
  });
  assert.strictEqual(dispatchContract.assertPayloadMatchesDispatchContract(plan, {
    payload,
    transportApi: 'responses',
    enforceContextPolicy: true,
  }), true);
  assert.throws(() => dispatchContract.assertPayloadMatchesDispatchContract(plan, {
    payload: { ...payload, tools: [] },
    transportApi: 'responses',
    enforceContextPolicy: true,
  }), error => error.code === 'EXECUTION_CONTEXT_TOOL_MISMATCH');
}

function testOrdinaryChatCannotInjectWebSearchTool() {
  const plan = dispatchContract.compileDispatchContract({
    operation: 'plain_chat',
    input: '解释一下什么是闭包',
  });
  const payload = chatService.buildResponsesPayload('chat-model', [
    { role: 'user', content: '解释一下什么是闭包' },
  ], { stream: true, webSearch: true });
  assert.throws(() => dispatchContract.assertPayloadMatchesDispatchContract(plan, {
    payload,
    transportApi: 'responses',
    enforceContextPolicy: true,
  }), error => error.code === 'EXECUTION_CONTEXT_CONTROL_FORBIDDEN');
}

function testUnsupportedProviderGetsExplicitWebSearchError() {
  const job = { payload: { tools: [{ type: 'web_search' }] } };
  assert.strictEqual(
    normalizeWebSearchJobError(job, new Error('Unknown tool: web_search')),
    '当前联网搜索服务或配置的搜索模型不支持可用的搜索方式，请联系管理员检查搜索配置，或在工具面板关闭联网搜索后重试。',
  );
  assert.strictEqual(
    normalizeWebSearchJobError({ payload: {} }, new Error('upstream failed')),
    'upstream failed',
  );
}

module.exports = [
  testWebSearchCapabilityIsRegistered,
  testAgentToolRuntimeExposesBuiltinWebSearchToolUnlessDisabled,
  testAgentToolRuntimeKeepsGlobalSearchWithMcpTools,
  testWebSearchToolUsesCachedOpenAiFormatDirectly,
  testWebSearchToolUsesCachedDeepSeekFormatDirectly,
  testWebSearchToolFallsBackToNextNativeFormatAndCachesWinner,
  testWebSearchToolClearsFailedCachedFormatBeforeFallback,
  testWebSearchToolReportsUnsupportedOnlyAfterAllFormatsFail,
  testWebSearchToolLogsSafeWebSearchDiagnostics,
  testWebSearchToolFailsClosedOnAuthWithoutTryingNextFormat,
  testWebSearchToolPrefersDeepSeekChatCompletionsForDeepSeekModel,
  testWebSearchToolUsesConfiguredSearchModelAndIsolatesCacheAcrossChanges,
  testWebSearchToolUsesConfiguredEndpointKeyAndModelInsteadOfChatEndpoint,
  testWebSearchToolFailsClosedUntilServerConfigurationExists,
  testWebSearchToolDeepSeekFormatFallsBackWhenNativeSearchMissing,
  testWebSearchToolDeepSeekFormatAcceptsSearchUsageWithoutCallDetails,
  testWebSearchToolDeepSeekFormatFailsClosedOnAuthAndRateLimit,
  testAgentKernelCallsBuiltinSearchOnceAndFeedsEvidenceBack,
  testAgentKernelBlocksSecondBuiltinSearchWithoutExecutingOrAddingStep,
  testWebSearchToolStreamsOpenAiSearchBeforeCompletion,
  testWebSearchToolStreamsDeepSeekSearchBeforeCompletion,
  testWebSearchToolClearsPartialStreamBeforeFallbackCandidate,
  testResponsesPayloadAddsOnlyTheAuthorizedWebSearchTool,
  testOrdinaryChatCannotInjectWebSearchTool,
  testUnsupportedProviderGetsExplicitWebSearchError,
];
