'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { Readable } = require('stream');
const { JSDOM } = require('jsdom');
const { createChatJobHandlers } = require('../../server/jobs/chat');
const { JobStore } = require('../../server/jobs/store');
const { publicJob } = require('../../server/jobs/events');
const { createRequestPrincipalService } = require('../../server/security/request-principal');
const { makeDispatchContract } = require('../helpers/dispatch-contract-fixture');

const pluginContract = require('../../shared/plugin-contract');
const richText = require('../../shared/rich-text');
const { createPluginService } = require('../../server/services/plugin.service');
const pluginService = require('../../client/services/plugin-service');
const pluginWorkflowModule = require('../../client/features/plugins/workflow');
const { createPluginRoutes } = require('../../server/api/routes/plugins');

const MCP_SERVER_CONFIG = {
  mcpServers: {
    authinex: {
      type: 'http',
      url: 'https://mcp.example.com/authinex',
      headers: { Authorization: 'Bearer server-token' },
    },
  },
};

const DISCOVERED_TOOLS = [
  {
    name: 'search_kb',
    description: '搜索知识库',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: 'create_ticket',
    description: '创建工单',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

const PANEL_PLUGINS = [
  {
    id: 'server-one',
    type: 'mcp',
    label: 'MCP 服务',
    businessDescription: '<p>搜索与清理<strong>企业文档</strong></p>',
    businessDescriptionText: '搜索与清理企业文档',
    enabled: true,
    availability: 'ready',
    authType: 'server',
    connectionId: 'mcp-server-one',
    connectionLabel: 'MCP 服务',
    tools: [
      { name: 'search', description: '搜索文档', risk: 'read', requiresApproval: false },
      { name: 'delete', description: '删除文档', risk: 'destructive', requiresApproval: true },
    ],
  },
  {
    id: 'client-one',
    type: 'mcp',
    label: '客户端 MCP',
    enabled: true,
    availability: 'ready',
    authType: 'client',
    connectionId: 'mcp-client-one',
    connectionLabel: '客户端 MCP',
    tools: [{ name: 'secure', description: '受保护工具', risk: 'read', requiresApproval: false }],
  },
];

function jsonResponse(value, headers = {}) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function createMemoryStorage() {
  const store = new Map();
  return {
    store,
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: key => { store.delete(key); },
  };
}

function createMcpFetch(calls, tools = DISCOVERED_TOOLS) {
  return async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push({
      method: body.method,
      authorization: init.headers.Authorization || '',
      tenant: init.headers['X-Tenant'] || '',
    });
    if (body.method === 'initialize') {
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }, { 'Mcp-Session-Id': `session-${calls.length}` });
    }
    if (body.method === 'tools/list') {
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { tools } });
    }
    if (body.method === 'tools/call') {
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: '工具结果' }] } });
    }
    return new Response('', { status: 202 });
  };
}

function createPagedMcpFetch(calls, pages) {
  return async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push({
      method: body.method,
      params: body.params || {},
      authorization: init.headers.Authorization || '',
      tenant: init.headers['X-Tenant'] || '',
    });
    if (body.method === 'initialize') {
      return jsonResponse(
        { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } },
        { 'Mcp-Session-Id': `session-${calls.length}` },
      );
    }
    if (body.method === 'tools/list') {
      const cursor = typeof body.params?.cursor === 'string' ? body.params.cursor : '';
      const page = pages[cursor] || { tools: [] };
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: page });
    }
    if (body.method === 'tools/call') {
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: '工具结果' }] } });
    }
    return new Response('', { status: 202 });
  };
}

function createPluginWorkflowFixture(initialSelected = [], panelPlugins = PANEL_PLUGINS, options = {}) {
  const html = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/' });
  const state = {
    selected: [...initialSelected],
    selectionStored: options.selectionStored === true || initialSelected.length > 0,
    enabled: Array.isArray(options.enabled) ? [...options.enabled] : null,
    savedEnabled: [],
    savedWebSearch: [],
    webSearchEnabled: options.webSearchEnabled !== false,
    clientTokens: {},
    lastRunOptions: null,
  };
  const fakeService = {
    enabledPluginIds: () => (state.enabled === null ? null : [...state.enabled]),
    saveEnabledPluginIds: ids => {
      state.enabled = [...ids];
      state.savedEnabled.push([...ids]);
      return state.enabled;
    },
    hasSelectedToolPreference: () => state.selectionStored,
    selectedToolIds: () => {
      if (state.enabled === null) return [...state.selected];
      const allowed = new Set(state.enabled);
      return state.selected.filter(id => {
        const separator = id.lastIndexOf(':');
        return separator > 0 && allowed.has(id.slice(0, separator));
      });
    },
    saveSelectedToolIds: ids => {
      state.selected = [...ids];
      state.selectionStored = true;
      return state.selected;
    },
    clientToken: connectionId => state.clientTokens[connectionId] || '',
    saveClientToken: (connectionId, token) => {
      const raw = String(token ?? '').trim();
      const match = raw.match(/^Bearer(?:\s+([\s\S]+))?$/i);
      const normalized = String(match ? match[1] || '' : raw).trim();
      if (!normalized || /\s/.test(normalized) || normalized.length > 4096) return '';
      state.clientTokens[connectionId] = normalized;
      return normalized;
    },
    clearClientToken: connectionId => { delete state.clientTokens[connectionId]; },
    webSearchEnabled: () => state.webSearchEnabled !== false,
    ...(options.webSearchState
      ? { webSearchState: () => ({ ...options.webSearchState, enabled: state.webSearchEnabled !== false }) }
      : {}),
    saveWebSearchEnabled: enabled => {
      state.webSearchEnabled = enabled !== false;
      state.savedWebSearch.push(state.webSearchEnabled);
      return state.webSearchEnabled;
    },
    listPlugins: typeof options.listPlugins === 'function'
      ? options.listPlugins
      : async () => panelPlugins.map(plugin => ({
        ...plugin,
        tools: plugin.tools.map(tool => ({ ...tool })),
      })),
    runPluginChat: async options => {
      state.lastRunOptions = options;
      return {};
    },
  };
  const workflowDeps = {
    document: dom.window.document,
    pluginService: fakeService,
  };
  if (options.prompt !== null) {
    workflowDeps.prompt = typeof options.prompt === 'function' ? options.prompt : () => 'user-token';
  }
  const workflow = pluginWorkflowModule.createPluginWorkflow(workflowDeps);
  workflow.initPanel();
  return { dom, document: dom.window.document, workflow, state, fakeService };
}

function testMcpServersConfigNormalizesAndRejectsLegacyShapes() {
  const normalized = pluginContract.normalizePluginConfig({
    mcpServers: {
      authinex: {
        type: 'http',
        url: 'https://mcp.example.com/authinex',
        businessScope: '知识库\n工单管理',
        businessDescription: '<p>内部路由能力描述</p>',
        headers: { Authorization: 'Bearer server-token', 'X-Tenant': 'demo' },
      },
    },
  });
  assert.ok(normalized);
  assert.strictEqual(normalized.plugins[0].id, 'authinex');
  assert.strictEqual(normalized.plugins[0].auth.type, 'server');
  assert.strictEqual(normalized.plugins[0].auth.token, 'server-token');
  assert.strictEqual(normalized.plugins[0].connectionId, 'mcp-authinex');
  assert.deepStrictEqual(normalized.plugins[0].extraHeaders, { 'X-Tenant': 'demo' });
  const publicView = pluginContract.publicPlugin(normalized.plugins[0]);
  assert.strictEqual(publicView.authType, 'server');
  assert.ok(!JSON.stringify(publicView).includes('mcp.example.com'));
  assert.ok(!JSON.stringify(publicView).includes('server-token'));

  const clientFirst = pluginContract.normalizePluginConfig({
    mcpServers: {
      authinex: {
        type: 'http',
        url: 'https://mcp.example.com/authinex',
        headers: { Authorization: 'Bearer server-fallback-token' },
        authMode: 'client-first',
      },
    },
  });
  assert.ok(clientFirst, 'client-first auth mode must normalize');
  assert.strictEqual(clientFirst.plugins[0].auth.type, 'client-first');
  assert.strictEqual(clientFirst.plugins[0].auth.token, 'server-fallback-token');
  const clientFirstView = pluginContract.publicPlugin(clientFirst.plugins[0]);
  assert.strictEqual(clientFirstView.authType, 'client-first');
  assert.ok(!JSON.stringify(clientFirstView).includes('server-fallback-token'));
  assert.strictEqual(pluginContract.normalizePluginConfig({
    mcpServers: { authinex: { type: 'http', url: 'https://mcp.example.com', headers: {}, authMode: 'client-first' } },
  }), null, 'client-first mode requires a server fallback token');

  assert.strictEqual(pluginContract.normalizePluginConfig({ schema_version: 'chatui_plugins.v1', plugins: [] }), null,
    'legacy plugins/schema_version config is not supported');
  assert.strictEqual(pluginContract.normalizePluginConfig({
    mcpServers: { authinex: { type: 'http', url: 'http://mcp.example.com', headers: {} } },
  }), null);
  assert.strictEqual(pluginContract.normalizePluginConfig({
    mcpServers: { authinex: { type: 'sse', url: 'https://mcp.example.com', headers: {} } },
  }), null);
  assert.strictEqual(pluginContract.normalizePluginConfig({
    mcpServers: { authinex: { type: 'http', url: 'https://mcp.example.com', headers: {}, authMode: 'server' } },
  }), null, 'server mode requires an Authorization Bearer token');
  assert.strictEqual(pluginContract.normalizePluginConfig({
    mcpServers: { authinex: { type: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Basic abc' } } },
  }), null, 'only Authorization Bearer headers are accepted');

  assert.strictEqual(pluginContract.SCHEMA_VERSION, 'mcp_servers.v2');
  const business = pluginContract.normalizePluginConfig({
    mcpServers: {
      authinex: {
        type: 'http',
        url: 'https://mcp.example.com/authinex',
        description: '旧服务说明',
        businessScope: ' 工单管理  \r\n  项目管理 ',
        businessDescription: ' <p>查询<strong>工单进度</strong></p><p>并创建工单</p> ',
        usageInstructions: ' 任一工具创建异步任务并返回任务编号后结束本轮，不自动轮询。\r\n  仅用户明确要求时查询任务。 ',
        headers: { Authorization: 'Bearer server-token' },
      },
    },
  });
  assert.strictEqual(Object.prototype.hasOwnProperty.call(business.plugins[0], 'businessScope'), false,
    'normalized MCP servers must expose only the canonical businessDescription field');
  assert.strictEqual(
    business.plugins[0].businessDescription,
    '工单管理\n项目管理<br><p>查询<strong>工单进度</strong></p><p>并创建工单</p>',
    'legacy businessScope must migrate ahead of businessDescription',
  );
  const canonicalBusiness = pluginContract.normalizePluginConfig({
    mcpServers: {
      authinex: {
        type: 'http',
        url: 'https://mcp.example.com/authinex',
        businessDescription: '<p>仅使用业务说明</p>',
        headers: { Authorization: 'Bearer server-token' },
      },
    },
  });
  assert.strictEqual(canonicalBusiness.plugins[0].businessDescription, '<p>仅使用业务说明</p>');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(canonicalBusiness.plugins[0], 'businessScope'), false);
  const publicBusiness = pluginContract.publicPlugin(business.plugins[0]);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(publicBusiness, 'businessScopeText'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(publicBusiness, 'businessScope'), false,
    'legacy routing business scope must not be exposed in the ordinary public view');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(publicBusiness, 'businessDescription'), false,
    'routing business description must not be exposed in the ordinary public view');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(publicBusiness, 'businessDescriptionText'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(publicBusiness, 'usageInstructions'), false,
    'host usage instructions must not be exposed in the ordinary public view');
  assert.ok(!JSON.stringify(publicBusiness).includes('server-token'));
  const routingBusiness = pluginContract.routingMetadata(business.plugins[0]);
  assert.deepStrictEqual(
    Object.keys(routingBusiness).sort(),
    ['businessDescription', 'businessDescriptionText', 'connectionId', 'connectionLabel', 'id', 'label', 'usageInstructions', 'usageInstructionsText'],
    'routing metadata v2 must expose canonical routing and host usage fields',
  );
  assert.strictEqual(routingBusiness.businessDescription, business.plugins[0].businessDescription);
  assert.strictEqual(routingBusiness.businessDescriptionText, '工单管理\n项目管理\n查询工单进度\n并创建工单');
  assert.strictEqual(routingBusiness.usageInstructions,
    '任一工具创建异步任务并返回任务编号后结束本轮，不自动轮询。\n仅用户明确要求时查询任务。');
  assert.strictEqual(routingBusiness.usageInstructionsText, routingBusiness.usageInstructions);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(business.plugins[0], 'description'), false,
    'MCP service-level description is no longer part of the normalized config');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(publicBusiness, 'description'), false,
    'MCP service-level description must not be exposed in the public view');
}

function testRichTextSanitizationRemovesWrapperBlankLinesAndNestedParagraphs() {
  const cases = [
    ["<meta charset='utf-8'>\n<div><p>第一行</p><p>第二行</p></div>", '<p>第一行</p><p>第二行</p>'],
    ['<div><p>第一行</p><p>第二行</p></div>', '<p>第一行</p><p>第二行</p>'],
    ['<br><p>第一行</p><p>第二行</p><br>', '<p>第一行</p><p>第二行</p>'],
    ['<p><br></p><p>第一行</p><p>第二行</p><p><br></p>', '<p>第一行</p><p>第二行</p>'],
    ['<ul>\n<li>一</li>\n<li>二</li>\n</ul>', '<ul><li>一</li><li>二</li></ul>'],
    ['<p><strong>第一行</strong> <em>第二行</em></p>', '<p><strong>第一行</strong> <em>第二行</em></p>'],
  ];
  for (const [input, expected] of cases) {
    assert.strictEqual(
      richText.sanitizeRichText(input, { maxLength: 4000 }),
      expected,
      'rich-text sanitization must remove wrapper blank lines and nested paragraphs: ' + input,
    );
  }
}

function testRichTextSanitizationAndMultilineNormalization() {
  assert.strictEqual(pluginContract.MAX_BUSINESS_DESCRIPTION_LENGTH, 2000);
  assert.strictEqual(pluginContract.MAX_USAGE_INSTRUCTIONS_LENGTH, 4000);
  assert.strictEqual(
    richText.richTextToMarkdown('<p><strong>规则</strong></p><ul><li>一</li><li><strong>二</strong></li></ul>'),
    '**规则**\n\n- 一\n- **二**',
    'model-facing usage instructions must preserve Markdown structure',
  );
  assert.strictEqual(
    pluginContract.normalizeUsageInstructions('  规则一  \r\n\r\n\r\n规则二  '),
    '规则一\n\n规则二',
    'usage instructions must normalize plain text into the shared rich-text format',
  );
  assert.strictEqual(
    pluginContract.normalizeUsageInstructions('<p onclick="x">规则一<script>alert(1)</script></p>'),
    '<p>规则一</p>',
    'usage instructions must use the shared rich-text whitelist',
  );
  assert.strictEqual(
    richText.richTextToPlainText(pluginContract.normalizeUsageInstructions('甲'.repeat(4100))).length,
    4000,
    'usage instructions must stay within their plain-text limit',
  );
  assert.strictEqual(
    pluginContract.normalizeBusinessDescription('  工单管理  \r\n  项目管理\t\t审批\r\n\r\n\r\n知识库  '),
    '工单管理\n项目管理 审批\n\n知识库',
    'legacy multiline plain text must stay readable as a single business description',
  );
  assert.strictEqual(
    pluginContract.normalizeBusinessDescription('a'.repeat(2200)).length,
    pluginContract.MAX_BUSINESS_DESCRIPTION_LENGTH,
  );
  assert.strictEqual(
    pluginContract.normalizeBusinessDescription('<p onclick="x"><strong>工单</strong><script>alert(1)</script></p>'),
    '<p><strong>工单</strong></p>',
    'business description must use the shared rich-text whitelist',
  );
  const truncatedDescription = pluginContract.normalizeBusinessDescription(
    '<p><strong>' + '工'.repeat(2200) + '</strong></p>',
  );
  assert.ok(richText.richTextToPlainText(truncatedDescription).length <= pluginContract.MAX_BUSINESS_DESCRIPTION_LENGTH,
    'rich-text business description must stay within the plain-text limit');
  const richRouting = pluginContract.routingMetadata({
    id: 'rich-description',
    businessScope: '<p><strong>工单</strong></p><p>审批</p>',
  });
  assert.strictEqual(richRouting.businessDescription, '<p><strong>工单</strong></p><p>审批</p>');
  assert.strictEqual(richRouting.businessDescriptionText, '工单\n审批',
    'Agent routing metadata must project the unified business description to plain text');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(richRouting, 'businessScope'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(richRouting, 'businessScopeText'), false);

  assert.strictEqual(
    pluginContract.mergeBusinessDescriptions('工单管理', '<p>查询<strong>工单进度</strong></p>'),
    '工单管理<br><p>查询<strong>工单进度</strong></p>',
    'dual business fields must merge scope first and description second',
  );
  assert.strictEqual(
    pluginContract.mergeBusinessDescriptions(
      '查询工单进度\n创建工单',
      '<p>查询<strong>工单进度</strong></p><p>创建工单</p>',
    ),
    '<p>查询<strong>工单进度</strong></p><p>创建工单</p>',
    'equivalent business fields must deduplicate instead of repeating content',
  );
  assert.strictEqual(
    pluginContract.mergeBusinessDescriptions(
      '工单管理 项目管理',
      '<p>工单管理</p><p>项目管理</p>',
    ),
    '<p>工单管理</p><p>项目管理</p>',
    'deduplication must ignore whitespace-only formatting differences',
  );
  const cappedMerge = pluginContract.mergeBusinessDescriptions('甲'.repeat(1500), '乙'.repeat(1500));
  const cappedPlain = richText.richTextToPlainText(cappedMerge);
  assert.ok(cappedPlain.length <= pluginContract.MAX_BUSINESS_DESCRIPTION_LENGTH,
    'merged business descriptions must stay within 2000 plain-text characters');
  assert.ok(cappedPlain.startsWith('甲') && cappedPlain.endsWith('乙'),
    'merged business descriptions must keep scope first and description after within budget');

  assert.strictEqual(
    pluginContract.normalizeBusinessDescription(
      ' <div><b>加粗</b><i>斜体</i><u>下划线</u><strike>删除</strike><br>换行</div>'
      + '<p><strong>段落</strong></p><ul><li>一</li></ul><ol><li>二</li></ol> ',
    ),
    '<p><strong>加粗</strong><em>斜体</em><u>下划线</u><s>删除</s><br>换行</p>'
      + '<p><strong>段落</strong></p><ul><li>一</li></ul><ol><li>二</li></ol>',
  );
  assert.strictEqual(
    pluginContract.normalizeBusinessDescription(
      '<p onclick="alert(1)" style="color:red">正文<script>alert(1)</script>'
      + '<a href="javascript:alert(1)">链接</a><img src="x" onerror="alert(1)"></p>',
    ),
    '<p>正文链接</p>',
  );
  assert.strictEqual(
    pluginContract.normalizeBusinessDescription('<p><strong>加粗</p>'),
    '<p><strong>加粗</strong></p>',
    'mismatched inline formatting must be balanced safely',
  );
  assert.strictEqual(
    pluginContract.normalizeBusinessDescription('<constructor>文本</constructor>'),
    '文本',
    'tag whitelist must not resolve object prototype properties',
  );
  assert.strictEqual(
    pluginContract.normalizeBusinessDescription('&lt;script&gt;alert(1)&lt;/script&gt;'),
    '&lt;script&gt;alert(1)&lt;/script&gt;',
  );
  assert.strictEqual(richText.richTextToPlainText('&lt;script&gt;alert(1)&lt;/script&gt;'), '<script>alert(1)</script>');
  assert.strictEqual(pluginContract.normalizeBusinessDescription('<p><strong> </strong><br></p><script>x</script>'), '');
  const truncated = richText.sanitizeRichText(`<p>${'&<'.repeat(40)}</p>`, { maxLength: 64 });
  assert.ok(truncated.length <= 64, 'sanitized rich text must honor the serialized length limit');
  assert.ok(truncated.startsWith('<p>') && truncated.endsWith('</p>'));
  assert.ok(!truncated.includes('<script'));
}

function testRoutingMetadataSchemaV2MigratesLegacyV1Payload() {
  assert.strictEqual(pluginContract.ROUTING_METADATA_SCHEMA_VERSION, 'mcp_routing_metadata.v2');
  const legacy = pluginContract.normalizeRoutingMetadataPayload({
    schemaVersion: 'mcp_routing_metadata.v1',
    servers: [{
      id: 'authinex',
      label: 'AuthineX',
      businessScope: '<p><strong>工单管理</strong></p>',
      businessScopeText: '工单管理',
      businessDescription: '<p>查询工单</p>',
      businessDescriptionText: '查询工单',
      connectionId: 'mcp-authinex',
      connectionLabel: 'AuthineX',
    }],
  });
  assert.ok(legacy, 'v1 routing metadata must remain readable during migration');
  assert.strictEqual(legacy.schemaVersion, 'mcp_routing_metadata.v2');
  assert.deepStrictEqual(
    Object.keys(legacy.servers[0]).sort(),
    ['businessDescription', 'businessDescriptionText', 'connectionId', 'connectionLabel', 'id', 'label', 'usageInstructions', 'usageInstructionsText'],
  );
  assert.strictEqual(legacy.servers[0].businessDescription, '<p><strong>工单管理</strong></p><p>查询工单</p>');
  assert.strictEqual(legacy.servers[0].businessDescriptionText, '工单管理\n查询工单');
  assert.strictEqual(legacy.servers[0].usageInstructions, '', 'legacy routing metadata must default usage instructions to empty');
  assert.strictEqual(legacy.servers[0].usageInstructionsText, '');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(legacy.servers[0], 'businessScope'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(legacy.servers[0], 'businessScopeText'), false);
  assert.deepStrictEqual(
    pluginContract.normalizeRoutingMetadataPayload({
      schemaVersion: 'mcp_routing_metadata.v2',
      servers: legacy.servers,
    }),
    legacy,
    'v2 routing metadata must round-trip without changing shape',
  );
  const textOnly = pluginContract.normalizeRoutingMetadataPayload({
    schemaVersion: 'mcp_routing_metadata.v1',
    servers: [{
      id: 'legacy-text',
      label: 'Legacy Text',
      businessScopeText: '旧版业务说明',
      connectionId: 'mcp-legacy-text',
      connectionLabel: 'Legacy Text',
    }],
  });
  assert.strictEqual(textOnly.servers[0].businessDescriptionText, '旧版业务说明',
    'v1 text-only projections must migrate into the canonical business description');
}
function testClientAuthModeUsesAuthorizationAsTestToken() {
  const normalized = pluginContract.normalizePluginConfig({
    mcpServers: {
      authinex: {
        type: 'http',
        url: 'https://mcp.example.com/authinex',
        headers: { Authorization: 'Bearer display-test-token' },
        authMode: 'client',
      },
    },
  });
  assert.ok(normalized);
  assert.strictEqual(normalized.plugins[0].auth.type, 'client');
  assert.strictEqual(normalized.plugins[0].auth.testToken, 'display-test-token');
  assert.strictEqual(pluginContract.publicPlugin(normalized.plugins[0]).authType, 'client');
  assert.ok(!JSON.stringify(pluginContract.publicPlugin(normalized.plugins[0])).includes('display-test-token'));
}

function testMcpToolDiscoveryUsesAnnotationsForRiskLabelsAndKeepsAllToolsSelectable() {
  const tools = pluginContract.normalizeMcpToolList([
    ...DISCOVERED_TOOLS,
    { name: 'update_record', description: '更新记录', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false } },
    { name: 'unannotated', description: '未标注工具', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  ]);
  assert.strictEqual(tools.find(tool => tool.name === 'search_kb').risk, 'read');
  assert.strictEqual(tools.find(tool => tool.name === 'create_ticket').risk, 'destructive');
  assert.strictEqual(tools.find(tool => tool.name === 'update_record').risk, 'write');
  assert.strictEqual(tools.find(tool => tool.name === 'unannotated').risk, 'write');
  assert.ok(tools.every(tool => tool.requiresApproval === false),
    'risk annotations are labels only; every discovered tool must remain selectable');
}

function testMcpToolDescriptionsPreserveFullUsageInstructions() {
  const description = `提交成功后立即返回 taskId 并结束本轮，不要自动轮询。\n${'规范'.repeat(1200)}\nEND_OF_USAGE`;
  const remote = {
    name: 'delegate',
    description,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  };
  const [discovered] = pluginContract.normalizeMcpToolList([remote]);
  assert.strictEqual(discovered.description, description);
  const [cached] = pluginContract.normalizeCachedMcpToolList([{ ...discovered }]);
  assert.strictEqual(cached.description, description);
}

function testMcpToolSchemasRequireExplicitTypeAndNoSyntheticFallback() {
  assert.strictEqual(
    pluginContract.normalizeJsonSchema({ properties: { query: { type: 'string' } }, required: ['query'] }),
    null,
    'an untyped object schema must fail instead of being rewritten to type=object',
  );
  assert.deepStrictEqual(
    pluginContract.normalizeJsonSchema({ type: ['object', 'null'] }),
    { type: ['object', 'null'] },
    'standard JSON Schema type arrays must be preserved instead of rejected',
  );
  assert.ok(
    pluginContract.normalizeJsonSchema({ anyOf: [{ type: 'object', properties: {} }, { type: 'null' }] }),
    'an explicit union schema without a root type must remain supported',
  );
  for (const invalidSchema of [
    { type: 'object', properties: {}, additionalProperties: 'false' },
    { type: 'object', properties: {}, required: ['q', 'q'] },
    { type: 'object', properties: {}, required: ['q', 1] },
    { type: 'string', enum: [] },
    { type: 'string', maxLength: 10.5 },
    { type: 'string', maxLength: '10' },
    { type: 'number', minimum: '0' },
  ]) {
    assert.strictEqual(
      pluginContract.normalizeJsonSchema(invalidSchema),
      null,
      'malformed schema keywords must fail closed instead of being dropped or coerced: ' + JSON.stringify(invalidSchema),
    );
  }
  assert.throws(
    () => pluginContract.normalizeMcpToolList([{ name: 'untyped', description: '无类型', inputSchema: { properties: {} } }]),
    error => error.code === 'MCP_TOOL_SCHEMA_INVALID',
    'MCP discovery must reject an untyped inputSchema instead of inferring object',
  );
  assert.throws(
    () => pluginContract.chatCompletionsTool({ name: 'missing_schema', description: '缺少 Schema' }),
    error => error.code === 'MCP_TOOL_SCHEMA_INVALID',
    'chat tool projection must not fabricate an empty parameters schema',
  );
  const projected = pluginContract.chatCompletionsTool({
    name: 'search',
    description: 'Search',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
  });
  assert.deepStrictEqual(projected.function.parameters, { type: 'object', properties: { q: { type: 'string' } } });
}

function testMcpToolSchemasSupportRealWorldConstraintForms() {
  const schema = pluginContract.normalizeJsonSchema({
    type: 'object',
    properties: {
      buildId: { type: 'integer' },
      job: { type: 'string' },
      data: { type: ['object', 'string'] },
      ids: { type: 'array' },
      modules: { type: 'object', additionalProperties: { type: 'boolean' } },
      content: { type: 'string', contentEncoding: 'base64' },
    },
    required: [],
    anyOf: [
      { required: ['buildId'] },
      { required: ['job'] },
    ],
  });
  assert.ok(schema, 'valid MCP schemas with unions, open objects, and items-less arrays must normalize');
  assert.deepStrictEqual(schema.properties.data.type, ['object', 'string']);
  assert.deepStrictEqual(schema.properties.ids, { type: 'array' });
  assert.deepStrictEqual(schema.properties.modules.additionalProperties, { type: 'boolean' });
  assert.strictEqual(schema.properties.content.contentEncoding, 'base64');
  assert.deepStrictEqual(schema.anyOf, [{ required: ['buildId'] }, { required: ['job'] }]);
  assert.strictEqual(pluginContract.validateArguments({ buildId: 7 }, schema), '');
  assert.strictEqual(
    pluginContract.validateArguments({
      job: 'deploy',
      modules: { report: true },
      ids: [1, 'a'],
      data: { any: 1 },
    }, schema),
    '',
  );
  assert.strictEqual(
    pluginContract.validateArguments({ buildId: 7, data: 'raw', ids: [] }, schema),
    '',
  );
  assert.strictEqual(
    pluginContract.validateArguments({ job: 'deploy', modules: { report: 'yes' } }, schema),
    'arguments.modules.report must be boolean',
  );
  assert.notStrictEqual(pluginContract.validateArguments({ job: 'deploy', data: 42 }, schema), '');
  assert.notStrictEqual(pluginContract.validateArguments({ job: 'deploy', ids: 'not-array' }, schema), '');
  assert.notStrictEqual(pluginContract.validateArguments({}, schema), '');
}

async function testMcpDiscoveryAcceptsRealWorldToolSchemas() {
  const realWorldTools = [
    {
      name: 'deploy_status',
      description: '查询部署状态',
      inputSchema: {
        type: 'object',
        properties: { buildId: { type: 'integer' }, job: { type: 'string' } },
        anyOf: [{ required: ['buildId'] }, { required: ['job'] }],
      },
    },
    {
      name: 'workflow_start',
      description: '发起流程',
      inputSchema: {
        type: 'object',
        properties: { data: { type: ['object', 'string'] }, ids: { type: 'array' } },
        required: ['data'],
      },
    },
    {
      name: 'deploy_presets',
      description: '查询部署预设',
      inputSchema: {
        type: 'object',
        properties: { modules: { type: 'object', additionalProperties: { type: 'boolean' } } },
      },
    },
  ];
  const service = createPluginService({
    initialConfig: {
      mcpServers: {
        realworld: { type: 'http', url: 'https://mcp.example.com/realworld', authMode: 'none' },
      },
    },
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl: createMcpFetch([], realWorldTools),
  });
  const plugins = await service.publicPluginsForDisplay();
  assert.strictEqual(plugins.length, 1);
  assert.strictEqual(plugins[0].availability, 'ready', 'real-world MCP schemas must keep the service available');
  assert.deepStrictEqual(plugins[0].tools.map(tool => tool.name), ['deploy_status', 'workflow_start', 'deploy_presets']);
}

async function testMcpTestReportsToolSchemaErrorsInsteadOfConnectionFailure() {
  const service = createPluginService({
    initialConfig: {
      mcpServers: {
        broken: { type: 'http', url: 'https://mcp.example.com/broken', authMode: 'none' },
      },
    },
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl: createMcpFetch([], [{
      name: 'broken_tool',
      description: '缺少根类型',
      inputSchema: { properties: { query: { type: 'string' } } },
    }]),
  });
  const result = await service.testMcpServer({
    id: 'broken',
    label: 'Broken',
    url: 'https://mcp.example.com/broken',
    authMode: 'none',
  });
  assert.strictEqual(result.connected, false);
  assert.strictEqual(result.code, 'MCP_TOOL_SCHEMA_INVALID');
  assert.match(result.message, /inputSchema/);
  assert.ok(!/Token/.test(result.message), 'schema errors must not be misreported as token or network failures');
}
async function testServerAuthDiscoversToolsAndCallsWithConfiguredToken() {
  const calls = [];
  const config = {
    mcpServers: {
      authinex: {
        type: 'http',
        url: 'https://mcp.example.com/authinex',
        businessScope: '知识库\n工单管理',
        businessDescription: '<p>内部路由能力描述</p>',
        headers: { Authorization: 'Bearer server-token', 'X-Tenant': 'demo' },
      },
    },
  };
  const service = createPluginService({
    initialConfig: config,
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl: createMcpFetch(calls),
  });
  const plugins = await service.publicPluginsForDisplay();
  assert.strictEqual(plugins.length, 1);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(plugins[0], 'businessScope'), false,
    'the ordinary /api/plugins view must not include routing businessScope');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(plugins[0], 'businessDescription'), false,
    'the ordinary /api/plugins view must not include routing businessDescription');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(plugins[0], 'businessDescriptionText'), false,
    'the ordinary /api/plugins view must not include the routing description projection');
  assert.ok(!JSON.stringify(plugins).includes('内部路由能力描述'));
  assert.deepStrictEqual(plugins[0].tools.map(tool => tool.name), ['search_kb', 'create_ticket']);
  assert.strictEqual(plugins[0].tools.find(tool => tool.name === 'create_ticket').requiresApproval, false);
  assert.deepStrictEqual(
    service.resolveSelectedTools(['authinex:create_ticket']).map(item => item.toolId),
    ['authinex:create_ticket'],
    'destructive-labelled tools must remain callable once the user selects them',
  );
  assert.deepStrictEqual(calls.map(call => call.method), ['initialize', 'notifications/initialized', 'tools/list']);
  assert.ok(calls.every(call => call.authorization === 'Bearer server-token'));
  assert.ok(calls.every(call => call.tenant === 'demo'), 'std mcpServers headers must be forwarded');

  const beforeCall = calls.length;
  const result = await service.callTool('authinex:search_kb', { query: '架构' });
  assert.strictEqual(result.content, '工具结果');
  const callMessages = calls.slice(beforeCall);
  assert.deepStrictEqual(callMessages.map(call => call.method), ['initialize', 'notifications/initialized', 'tools/call']);
  assert.ok(!callMessages.some(call => call.method === 'tools/list'), 'tool calls must not repeat full tools/list pagination');
  assert.ok(callMessages.every(call => call.authorization === 'Bearer server-token'));
}

async function testMcpToolCallAcceptsBoundedImagePayloadAndReturnsTextSummary() {
  const calls = [];
  const hugeImage = 'A'.repeat(700 * 1024);
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.method);
    if (body.method === 'initialize') {
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }, { 'Mcp-Session-Id': 'session-ticket' });
    }
    if (body.method === 'tools/list') {
      return jsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [{
            name: 'query_tickets',
            description: '按单号查询工单',
            inputSchema: { type: 'object', properties: { number: { type: 'string' } } },
          }],
        },
      });
    }
    if (body.method === 'tools/call') {
      return jsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          content: [
            { type: 'text', text: '工单正文摘要' },
            { type: 'image', data: hugeImage, mimeType: 'image/png' },
          ],
        },
      });
    }
    return new Response('', { status: 202 });
  };
  const service = createPluginService({
    initialConfig: MCP_SERVER_CONFIG,
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl,
  });
  await service.publicPluginsForDisplay();
  const result = await service.callTool('authinex:query_tickets', { number: '2026121800054' });
  assert.strictEqual(result.content, '工单正文摘要');
  assert.deepStrictEqual(calls, ['initialize', 'notifications/initialized', 'tools/list', 'initialize', 'notifications/initialized', 'tools/call']);
}

async function testMcpToolCallDoesNotTruncateLargeTextOutput() {
  const calls = [];
  const largeText = 'x'.repeat(8 * 1024 * 1024 + 1024);
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.method);
    if (body.method === 'initialize') {
      return jsonResponse(
        { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } },
        { 'Mcp-Session-Id': 'session-large-output' },
      );
    }
    if (body.method === 'tools/list') {
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { tools: DISCOVERED_TOOLS } });
    }
    if (body.method === 'tools/call') {
      return jsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: largeText }] },
      });
    }
    return new Response('', { status: 202 });
  };
  const service = createPluginService({
    initialConfig: MCP_SERVER_CONFIG,
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl,
  });
  await service.publicPluginsForDisplay();
  const result = await service.callTool('authinex:search_kb', { query: 'large' });

  assert.ok(Buffer.byteLength(result.content, 'utf8') > 8 * 1024 * 1024, 'fixture must exceed the old 8 MiB tool transport cap');
  assert.strictEqual(result.content, largeText, 'MCP text output must be returned without truncation');
  assert.deepStrictEqual(calls, ['initialize', 'notifications/initialized', 'tools/list', 'initialize', 'notifications/initialized', 'tools/call']);
}

async function testClientAuthDiscoveryUsesTestTokenAndCallsUseUserToken() {
  const config = {
    mcpServers: {
      authinex: {
        type: 'http',
        url: 'https://mcp.example.com/client',
        headers: { Authorization: 'Bearer display-test-token' },
        authMode: 'client',
      },
    },
  };
  const calls = [];
  const service = createPluginService({
    initialConfig: config,
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl: createMcpFetch(calls),
  });
  const plugins = await service.publicPluginsForDisplay();
  assert.strictEqual(plugins[0].tools[0].inputSchema.properties.query.type, 'string');
  assert.ok(calls.every(call => call.authorization === 'Bearer display-test-token'));
  const discoveryCount = calls.length;

  await assert.rejects(
    () => service.callTool('authinex:search_kb', { query: '架构' }),
    error => error?.code === 'PLUGIN_CLIENT_TOKEN_REQUIRED',
  );
  assert.strictEqual(calls.length, discoveryCount, 'missing user token must not trigger an upstream call');

  const result = await service.callTool('authinex:search_kb', { query: '架构' }, { clientToken: 'user-own-token' });
  assert.strictEqual(result.content, '工具结果');
  const actualCalls = calls.slice(discoveryCount);
  assert.deepStrictEqual(actualCalls.map(call => call.method), ['initialize', 'notifications/initialized', 'tools/call']);
  assert.ok(!actualCalls.some(call => call.method === 'tools/list'), 'client-auth tool calls must reuse discovered schemas');
  assert.ok(actualCalls.every(call => call.authorization === 'Bearer user-own-token'));
  assert.ok(actualCalls.every(call => !call.authorization.includes('display-test-token')));
  assert.deepStrictEqual(
    service.normalizeClientTokens({ 'mcp-authinex': 'Bearer user-own-token' }),
    { 'mcp-authinex': 'user-own-token' },
    'server client-token normalization must strip one Bearer prefix',
  );
  assert.throws(
    () => service.normalizeClientTokens({ 'mcp-authinex': 'Bearer user own token' }),
    error => error?.code === 'PLUGIN_CLIENT_TOKEN_INVALID',
    'client tokens with internal whitespace must be rejected',
  );

  const prefixedStart = calls.length;
  const prefixedResult = await service.callTool('authinex:search_kb', { query: '架构-二' }, { clientToken: 'Bearer user-own-token' });
  assert.strictEqual(prefixedResult.content, '工具结果');
  const prefixedCalls = calls.slice(prefixedStart);
  assert.ok(prefixedCalls.length > 0);
  assert.ok(
    prefixedCalls.every(call => call.authorization === 'Bearer user-own-token'),
    'a pasted Bearer prefix must never produce a double Bearer Authorization header',
  );
}

async function testClientFirstAuthFallsBackToServerTokenThenPrefersUserToken() {
  const calls = [];
  const service = createPluginService({
    initialConfig: {
      mcpServers: {
        authinex: {
          type: 'http',
          url: 'https://mcp.example.com/client-first',
          headers: { Authorization: 'Bearer server-fallback-token' },
          authMode: 'client-first',
        },
      },
    },
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl: createMcpFetch(calls),
  });
  const plugins = await service.publicPluginsForDisplay();
  assert.strictEqual(plugins[0].authType, 'client-first');
  assert.strictEqual(plugins[0].tools.length, DISCOVERED_TOOLS.length);
  assert.ok(calls.length > 0 && calls.every(call => call.authorization === 'Bearer server-fallback-token'),
    'client-first discovery must use the configured server token');

  const discoveryCount = calls.length;
  const fallback = await service.callTool('authinex:search_kb', { query: 'fallback' });
  assert.strictEqual(fallback.content, '工具结果');
  const fallbackCalls = calls.slice(discoveryCount);
  assert.deepStrictEqual(fallbackCalls.map(call => call.method), ['initialize', 'notifications/initialized', 'tools/call']);
  assert.ok(fallbackCalls.every(call => call.authorization === 'Bearer server-fallback-token'),
    'missing user token must fall back to the configured server token');

  const userStart = calls.length;
  const user = await service.callTool('authinex:search_kb', { query: 'user' }, { clientToken: 'Bearer user-own-token' });
  assert.strictEqual(user.content, '工具结果');
  const userCalls = calls.slice(userStart);
  assert.deepStrictEqual(userCalls.map(call => call.method), ['initialize', 'notifications/initialized', 'tools/call']);
  assert.ok(userCalls.every(call => call.authorization === 'Bearer user-own-token'),
    'a provided user token must take priority over the server token');
  assert.ok(userCalls.every(call => !call.authorization.includes('server-fallback-token')));

  const blankStart = calls.length;
  await service.callTool('authinex:search_kb', { query: 'blank' }, { clientToken: '   ' });
  const blankCalls = calls.slice(blankStart);
  assert.ok(blankCalls.length > 0 && blankCalls.every(call => call.authorization === 'Bearer server-fallback-token'),
    'blank user token input must fall back to the server token');

  const invalidStart = calls.length;
  await assert.rejects(
    () => service.callTool('authinex:search_kb', { query: 'invalid' }, { clientToken: 'Bearer invalid token' }),
    error => error?.code === 'PLUGIN_CLIENT_TOKEN_INVALID' && error?.statusCode === 400,
  );
  assert.strictEqual(calls.length, invalidStart, 'invalid user token must fail before any upstream request');
}

async function testClientFirstAuthDoesNotFallbackAfterUserTokenRejected() {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ method: body.method, authorization: init.headers.Authorization || '' });
    if (init.headers.Authorization === 'Bearer rejected-user-token') {
      return new Response('unauthorized', { status: 401 });
    }
    if (body.method === 'initialize') {
      return jsonResponse(
        { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } },
        { 'Mcp-Session-Id': 'session-' + calls.length },
      );
    }
    if (body.method === 'tools/list') {
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { tools: DISCOVERED_TOOLS } });
    }
    return new Response('', { status: 202 });
  };
  const service = createPluginService({
    initialConfig: {
      mcpServers: {
        authinex: {
          type: 'http',
          url: 'https://mcp.example.com/client-first',
          headers: { Authorization: 'Bearer server-fallback-token' },
          authMode: 'client-first',
        },
      },
    },
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl,
  });
  await service.publicPluginsForDisplay();
  const before = calls.length;
  await assert.rejects(
    () => service.callTool('authinex:search_kb', { query: 'rejected' }, { clientToken: 'rejected-user-token' }),
    error => error?.code === 'MCP_AUTH_FAILED' && error?.statusCode === 401,
  );
  const attempted = calls.slice(before);
  assert.ok(attempted.length > 0);
  assert.ok(attempted.every(call => call.authorization === 'Bearer rejected-user-token'),
    'a rejected user token must not silently fall back to the server token');
}

async function testClientAuthDropsStaleSessionAfterRejectedToken() {
  const calls = [];
  let rejectToolCall = true;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push({
      method: body.method,
      authorization: init.headers.Authorization || '',
      session: init.headers['Mcp-Session-Id'] || '',
    });
    if (body.method === 'initialize') {
      return jsonResponse(
        { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } },
        { 'Mcp-Session-Id': 'session-' + calls.length },
      );
    }
    if (body.method === 'tools/list') {
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { tools: DISCOVERED_TOOLS } });
    }
    if (body.method === 'tools/call') {
      if (rejectToolCall) return new Response('unauthorized', { status: 401 });
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: '工具结果' }] } });
    }
    return new Response('', { status: 202 });
  };
  const service = createPluginService({
    initialConfig: {
      mcpServers: {
        authinex: {
          type: 'http',
          url: 'https://mcp.example.com/client',
          headers: { Authorization: 'Bearer display-test-token' },
          authMode: 'client',
        },
      },
    },
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl,
  });
  await service.publicPluginsForDisplay();
  const discoveryCount = calls.length;

  await assert.rejects(
    () => service.callTool('authinex:search_kb', { query: '第一轮' }, { clientToken: 'Bearer user-own-token' }),
    error => error?.code === 'MCP_AUTH_FAILED' && error?.statusCode === 401,
  );
  const failureCalls = calls.slice(discoveryCount);
  assert.deepStrictEqual(
    failureCalls.map(call => call.method),
    ['initialize', 'notifications/initialized', 'tools/call'],
    'an auth failure must not automatically retry a tool call',
  );
  assert.ok(failureCalls.every(call => call.authorization === 'Bearer user-own-token'));

  rejectToolCall = false;
  const retryStart = calls.length;
  const result = await service.callTool('authinex:search_kb', { query: '第二轮' }, { clientToken: 'Bearer user-own-token' });
  assert.strictEqual(result.content, '工具结果');
  const retryCalls = calls.slice(retryStart);
  assert.deepStrictEqual(
    retryCalls.map(call => call.method),
    ['initialize', 'notifications/initialized', 'tools/call'],
    'a user retry after auth failure must establish a fresh MCP session',
  );
}

async function testPluginClientTokenStorageAddsTokensToChatJobBody() {
  const storage = new Map();
  const storageApi = {
    getItem: key => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  };
  assert.strictEqual(pluginService.saveClientToken('mcp-client-one', 'Bearer user-token', storageApi), 'user-token');
  assert.strictEqual(pluginService.clientToken('mcp-client-one', storageApi), 'user-token');
  assert.deepStrictEqual(pluginService.clientTokens(storageApi), { 'mcp-client-one': 'user-token' });
  pluginService.saveSelectedToolIds(['client-one:secure'], storageApi);
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), init });
    if (String(url) === '/api/chat-jobs' && init.method === 'POST') {
      return jsonResponse({ id: 'chatjob-client-token', status: 'running' });
    }
    return jsonResponse({ id: 'chatjob-client-token', status: 'done', data: { choices: [{ message: { content: 'ok' } }] } });
  };
  await pluginService.runPluginChat({
    fetch: fetchImpl,
    storage: storageApi,
    tokenStorage: storageApi,
    config: { baseUrl: 'https://model.example.com/v1', apiKey: 'model-key' },
    model: 'chat-model',
    messages: [{ role: 'user', content: 'test' }],
    jobId: 'chatjob-client-token',
  });
  const created = JSON.parse(requests[0].init.body);
  assert.deepStrictEqual(created.pluginClientTokens, { 'mcp-client-one': 'user-token' });
  assert.deepStrictEqual(created.pluginToolIds, ['client-one:secure']);

  requests.length = 0;
  await pluginService.runPluginChat({
    fetch: fetchImpl,
    storage: storageApi,
    tokenStorage: storageApi,
    config: { baseUrl: 'https://model.example.com/v1', apiKey: 'model-key' },
    model: 'chat-model',
    messages: [{ role: 'user', content: 'test' }],
    jobId: 'chatjob-client-token-override',
    pluginToolIds: ['server-one:search'],
  });
  assert.deepStrictEqual(JSON.parse(requests[0].init.body).pluginToolIds, ['server-one:search'], 'effective workflow selection must override stored tool ids');
  assert.strictEqual(pluginService.saveClientToken('mcp-client-one', 'invalid token', storageApi), '',
    'internal whitespace must be rejected instead of saving a malformed header');
  assert.strictEqual(pluginService.saveClientToken('mcp-client-one', 'Bearer   ', storageApi), '',
    'a bare Bearer prefix must not be saved as a token');
  storageApi.setItem(pluginService.CLIENT_TOKENS_KEY, JSON.stringify({ 'mcp-client-one': 'Bearer legacy-user-token' }));
  assert.deepStrictEqual(pluginService.clientTokens(storageApi), { 'mcp-client-one': 'legacy-user-token' },
    'legacy sessionStorage values with a Bearer prefix must normalize on read');
  pluginService.clearClientToken('mcp-client-one', storageApi);
  assert.strictEqual(pluginService.clientToken('mcp-client-one', storageApi), '');
}

function testPluginClientTokensPersistAcrossBrowserSessionsAndMigrateLegacySessionStorage() {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const persistent = createMemoryStorage();
  const session = createMemoryStorage();
  try {
    globalThis.window = globalThis;
    globalThis.localStorage = persistent;
    globalThis.sessionStorage = session;
    assert.strictEqual(pluginService.saveClientToken('mcp-persistent', 'Bearer persistent-token'), 'persistent-token');
    assert.ok(persistent.store.has(pluginService.CLIENT_TOKENS_KEY),
      'user-level tokens must be written to localStorage');
    assert.ok(!session.store.has(pluginService.CLIENT_TOKENS_KEY),
      'user-level tokens must not be limited to sessionStorage');

    globalThis.sessionStorage = createMemoryStorage();
    assert.strictEqual(pluginService.clientToken('mcp-persistent'), 'persistent-token',
      'closing a browser session must not remove a persisted user token');

    pluginService.clearClientToken('mcp-persistent');
    assert.strictEqual(pluginService.clientToken('mcp-persistent'), '');
    assert.ok(!persistent.store.has(pluginService.CLIENT_TOKENS_KEY),
      'clearing the final user token must remove the persisted credential record');
    persistent.store.clear();
    session.store.set(pluginService.CLIENT_TOKENS_KEY, JSON.stringify({ legacy: 'legacy-token' }));
    globalThis.sessionStorage = session;
    assert.deepStrictEqual(pluginService.clientTokens(), { legacy: 'legacy-token' },
      'an existing sessionStorage token should be migrated on first read');
    assert.ok(persistent.store.has(pluginService.CLIENT_TOKENS_KEY),
      'legacy sessionStorage tokens must be copied into persistent storage');
    assert.throws(
      () => pluginService.saveClientToken('mcp-unavailable', 'token', {
        getItem: () => null,
        setItem: () => { throw new Error('blocked'); },
        removeItem: () => { throw new Error('blocked'); },
      }),
      error => error?.code === 'PLUGIN_TOKEN_STORAGE_UNAVAILABLE',
      'a token must not be reported as saved when persistent browser storage rejects the write',
    );
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
    if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
    else delete globalThis.localStorage;
    if (originalSessionStorage) Object.defineProperty(globalThis, 'sessionStorage', originalSessionStorage);
    else delete globalThis.sessionStorage;
  }
}

function testPublicJobHidesPluginClientTokens() {
  const view = publicJob({
    id: 'chatjob-secret',
    status: 'running',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    pluginClientTokens: { 'mcp-client-one': 'secret-user-token' },
    pluginTools: [{ pluginId: 'client-one', toolName: 'secure', connectionId: 'mcp-client-one' }],
    data: null,
    error: '',
  });
  assert.ok(!('pluginClientTokens' in view));
  assert.ok(!JSON.stringify(view).includes('secret-user-token'));
}

function testPluginEnablePreferenceFiltersSelectedTools() {
  const storage = new Map();
  const storageApi = {
    getItem: key => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  };
  assert.strictEqual(pluginService.enabledPluginIds(storageApi), null);
  assert.strictEqual(pluginService.hasSelectedToolPreference(storageApi), false);
  pluginService.saveSelectedToolIds(['weather:get_weather', 'company:search_docs'], storageApi);
  assert.strictEqual(pluginService.hasSelectedToolPreference(storageApi), true);
  assert.deepStrictEqual(pluginService.selectedToolIds(storageApi), ['weather:get_weather', 'company:search_docs']);
  pluginService.saveEnabledPluginIds(['company'], storageApi);
  assert.deepStrictEqual(pluginService.selectedToolIds(storageApi), ['company:search_docs']);
  pluginService.saveEnabledPluginIds([], storageApi);
  assert.deepStrictEqual(pluginService.selectedToolIds(storageApi), []);
}

function testPluginPreferenceDefaultsIgnoreLegacyVersions() {
  const storage = new Map();
  const storageApi = {
    getItem: key => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  };
  storage.set('chatui.plugins.enabled.v1', JSON.stringify(['company']));
  storage.set('chatui.plugins.selected-tools.v1', JSON.stringify(['company:search_docs']));
  storage.set('chatui.plugins.enabled.v2', JSON.stringify(['company']));
  storage.set('chatui.plugins.selected-tools.v2', JSON.stringify(['company:search_docs']));
  assert.strictEqual(pluginService.enabledPluginIds(storageApi), null,
    'pre-v3 preferences were created under the locked-tool policy and must not override the new defaults');
  assert.strictEqual(pluginService.hasSelectedToolPreference(storageApi), false);
  assert.deepStrictEqual(pluginService.selectedToolIds(storageApi), []);
  assert.strictEqual(storage.has(pluginService.ENABLED_PLUGINS_KEY), false);
  assert.strictEqual(storage.has(pluginService.SELECTED_TOOLS_KEY), false);

  pluginService.saveSelectedToolIds([], storageApi);
  assert.strictEqual(pluginService.hasSelectedToolPreference(storageApi), true, 'an explicit empty v3 selection must stay explicit');
  assert.deepStrictEqual(pluginService.selectedToolIds(storageApi), []);
  pluginService.saveEnabledPluginIds([], storageApi);
  assert.deepStrictEqual(pluginService.enabledPluginIds(storageApi), []);
}

function testPluginServiceIgnoresRetiredGlobalMcpToggle() {
  assert.strictEqual(pluginService.USE_MCP_KEY, undefined, 'the global MCP toggle preference key must be retired');
  assert.strictEqual(pluginService.isMcpEnabled, undefined);
  assert.strictEqual(pluginService.saveMcpEnabled, undefined);

  const storage = createMemoryStorage();
  storage.setItem('chatui.plugins.use-mcp.v1', 'false');
  pluginService.saveSelectedToolIds(['weather:get_weather'], storage);
  pluginService.saveEnabledPluginIds(['weather'], storage);
  assert.deepStrictEqual(pluginService.selectedToolIds(storage), ['weather:get_weather'],
    'a legacy global toggle value must not disable configured MCP tools');
  pluginService.saveEnabledPluginIds([], storage);
  assert.deepStrictEqual(pluginService.selectedToolIds(storage), [],
    'per-MCP enabled preferences remain the only way to disable configured tools');
}

async function testPluginConfigEntryReplacesGlobalToggleAndOpensPanel() {
  const html = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/' });
  try {
    const document = dom.window.document;
    const sidebar = document.getElementById('sessionSidebar');
    const sessionList = document.getElementById('sessionList');
    const sidebarEntry = sidebar?.querySelector('.session-plugin-entry');
    const pluginButton = document.getElementById('pluginBtn');
    const toggleButton = document.getElementById('mcpToggleBtn');
    const configButton = document.getElementById('mcpConfigBtn');
    const badge = document.getElementById('mcpConfigCount');
    const promptButton = document.getElementById('sessionPromptBtn');
    const imageStyleButton = document.getElementById('sessionImageStyleBtn');
    const left = document.querySelector('#composer .composer-action-left');
    const modal = document.getElementById('pluginModal');
    const panel = document.getElementById('pluginPanel');
    assert.ok(sidebar && sessionList && promptButton && left && modal && panel);
    assert.strictEqual(sidebarEntry, null, 'the sidebar plugin entry must be removed');
    assert.strictEqual(pluginButton, null, 'the retired sidebar plugin button must be removed');
    assert.strictEqual(toggleButton, null, 'the global MCP toggle must be removed');
    assert.ok(configButton, 'the composer must expose the MCP configuration entry');
    assert.ok(badge, 'the MCP configuration entry must include a service-count badge');
    assert.strictEqual(badge.hidden, true, 'the empty badge starts hidden');
    assert.strictEqual(badge.textContent, '', 'the empty badge starts without text');
    assert.strictEqual(badge.getAttribute('aria-hidden'), 'true');
    assert.strictEqual(configButton.closest('.composer-action-left'), left);
    assert.strictEqual(imageStyleButton, null,
      'the separate image-style entry must be merged into the prompt entry');
    assert.strictEqual(promptButton.nextElementSibling, configButton,
      'the MCP configuration entry must remain directly after the merged prompt entry in the composer slot');
    assert.strictEqual(configButton.type, 'button');
    assert.strictEqual(configButton.classList.contains('session-prompt-btn'), true,
      'the configuration entry must keep the responsive left-toolbar button sizing');
    assert.strictEqual(configButton.classList.contains('mcp-config-btn'), true);
    assert.strictEqual(configButton.textContent.trim(), '', 'the MCP configuration entry must be icon-only');
    assert.strictEqual(configButton.querySelectorAll('svg path').length, 1,
      'the tools entry must use a single wrench icon instead of the MCP mark');
    assert.strictEqual(configButton.querySelector('svg').getAttribute('viewBox'), '0 0 24 24');
    assert.strictEqual(configButton.getAttribute('aria-label'), '工具');
    assert.strictEqual(configButton.getAttribute('aria-haspopup'), 'dialog');
    assert.strictEqual(configButton.getAttribute('aria-controls'), 'pluginPanel');
    assert.strictEqual(configButton.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(configButton.hasAttribute('aria-pressed'), false,
      'the configuration entry must not expose toggle state');
    assert.strictEqual(configButton.dataset.mcpEnabled, undefined);
    assert.strictEqual((html.match(/id="mcpConfigBtn"/g) || []).length, 1);
    assert.strictEqual(html.includes('id="mcpToggleBtn"'), false);
    assert.strictEqual(html.includes('id="pluginBtn"'), false);
    assert.strictEqual(html.includes('id="webSearchEnabled"'), false,
      'the settings modal must not retain a separate web search toggle');
    assert.strictEqual(fs.readFileSync(path.join(__dirname, '../../client/app/config-workflow.js'), 'utf8')
      .includes('webSearchEnabled'), false);
  } finally {
    dom.window.close();
  }

  const fixture = createPluginWorkflowFixture([], PANEL_PLUGINS);
  const { dom: fixtureDom, document, state, workflow } = fixture;
  try {
    await workflow.loadPlugins();
    const configButton = document.getElementById('mcpConfigBtn');
    const badge = document.getElementById('mcpConfigCount');
    assert.strictEqual(configButton.disabled, false);
    assert.strictEqual(configButton.classList.contains('has-tools'), true);
    assert.strictEqual(configButton.title, '工具（联网搜索已开启，已启用 2 个 MCP 服务，已选 1 个 MCP 工具）');
    assert.strictEqual(configButton.getAttribute('aria-label'), '工具（联网搜索已开启，已启用 2 个 MCP 服务，已选 1 个 MCP 工具）');
    assert.strictEqual(configButton.dataset.mcpServiceCount, '2');
    assert.strictEqual(configButton.dataset.webSearchEnabled, 'true');
    assert.strictEqual(configButton.dataset.toolCount, '3');
    assert.strictEqual(badge.hidden, false);
    assert.strictEqual(badge.textContent, '3');
    assert.strictEqual(configButton.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(typeof workflow.isMcpEnabled, 'undefined',
      'the workflow must not expose a global MCP switch');
    assert.strictEqual(typeof workflow.setMcpEnabled, 'undefined');

    configButton.click();
    assert.strictEqual(document.getElementById('pluginModal').getAttribute('aria-hidden'), 'false');
    assert.strictEqual(configButton.getAttribute('aria-expanded'), 'true');
    assert.strictEqual(document.getElementById('pluginListView').hidden, false);

    const serverSwitch = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-server-one"] input[role="switch"]');
    serverSwitch.checked = false;
    serverSwitch.dispatchEvent(new fixtureDom.window.Event('change', { bubbles: true }));
    assert.deepStrictEqual(state.savedEnabled.at(-1), ['client-one'],
      'each MCP must remain individually switchable from the configuration dialog');
    assert.deepStrictEqual(workflow.selectedToolIds(), []);
    assert.strictEqual(configButton.classList.contains('has-tools'), true,
      'default-on web search keeps the tools entry active even without selected MCP tools');
    assert.strictEqual(configButton.title, '工具（联网搜索已开启，已启用 1 个 MCP 服务）');
    assert.strictEqual(configButton.dataset.mcpServiceCount, '1');
    assert.strictEqual(badge.hidden, false);
    assert.strictEqual(badge.textContent, '2');

    const reenabledSwitch = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-server-one"] input[role="switch"]');
    reenabledSwitch.checked = true;
    reenabledSwitch.dispatchEvent(new fixtureDom.window.Event('change', { bubbles: true }));
    assert.deepStrictEqual(state.savedEnabled.at(-1), ['server-one', 'client-one']);
    assert.deepStrictEqual(workflow.selectedToolIds(), ['server-one:search']);
    assert.strictEqual(configButton.classList.contains('has-tools'), true);
    assert.strictEqual(configButton.dataset.mcpServiceCount, '2');
    assert.strictEqual(badge.textContent, '3');

    document.getElementById('pluginPanelClose').click();
    assert.strictEqual(document.getElementById('pluginModal').getAttribute('aria-hidden'), 'true');
    assert.strictEqual(configButton.getAttribute('aria-expanded'), 'false');

    const composerCss = fs.readFileSync(path.join(__dirname, '../../styles/composer.css'), 'utf8');
    const pluginsCss = fs.readFileSync(path.join(__dirname, '../../styles/plugins.css'), 'utf8');
    assert.match(composerCss, /\.composer-actions \.composer-action-left \.mcp-config-btn\{/);
    assert.match(composerCss, /\.composer-actions \.composer-action-left \.mcp-config-count\{/);
    assert.match(composerCss, /\.mcp-config-count\{\s*position:absolute!important;/);
    assert.match(composerCss, /\.mcp-config-count\[hidden\]\{[\s\S]*?display:none!important;/);
    assert.match(composerCss, /\.composer-actions \.composer-action-left \.mcp-config-btn\.has-tools\{/);
    assert.match(composerCss, /stroke-width:1\.8!important/);
    assert.ok(!/\.mcp-toggle-btn/.test(composerCss), 'retired MCP toggle styles must be removed');
    assert.ok(!/\.session-plugin-entry|\.session-plugin-btn|\.plugin-count/.test(pluginsCss),
      'retired sidebar plugin entry styles must be removed');
    assert.match(pluginsCss, /\.plugin-modal\s*\{[^}]*position:\s*fixed/);
  } finally {
    fixtureDom.window.close();
  }
}

async function testMcpConfigBadgeShowsEnabledServiceCount() {
  const fixture = createPluginWorkflowFixture([]);
  const { dom, document, workflow } = fixture;
  try {
    await workflow.loadPlugins();
    const button = document.getElementById('mcpConfigBtn');
    const badge = document.getElementById('mcpConfigCount');
    const switchFor = id => document.querySelector(`#pluginList .plugin-row[data-plugin-id="${id}"] input[role="switch"]`);
    const changeSwitch = (id, checked) => {
      const input = switchFor(id);
      assert.ok(input, `switch must exist for ${id}`);
      input.checked = checked;
      input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    };

    assert.strictEqual(badge.hidden, false, 'badge is shown when MCP services are enabled');
    assert.strictEqual(badge.textContent, '3', 'badge counts web search plus enabled MCP services');
    assert.strictEqual(button.dataset.mcpServiceCount, '2');
    button.click();

    changeSwitch('mcp-server-one', false);
    assert.strictEqual(badge.hidden, false);
    assert.strictEqual(badge.textContent, '2', 'badge keeps counting search plus enabled services even when no MCP tools are selected');
    assert.strictEqual(button.dataset.mcpServiceCount, '1');
    assert.strictEqual(button.title, '工具（联网搜索已开启，已启用 1 个 MCP 服务）');

    changeSwitch('mcp-client-one', false);
    assert.strictEqual(badge.hidden, false, 'web search keeps the badge visible when no MCP service is enabled');
    assert.strictEqual(badge.textContent, '1');
    assert.strictEqual(button.dataset.mcpServiceCount, '0');
    assert.strictEqual(button.dataset.toolCount, '1');
    assert.strictEqual(button.title, '工具（联网搜索已开启）');

    changeSwitch('mcp-server-one', true);
    assert.strictEqual(badge.hidden, false);
    assert.strictEqual(badge.textContent, '2', 'badge updates when a service is re-enabled');
    assert.strictEqual(button.dataset.mcpServiceCount, '1');

    changeSwitch('mcp-client-one', true);
    assert.strictEqual(badge.textContent, '3', 'badge reflects search plus all re-enabled MCP services');
    assert.strictEqual(button.getAttribute('aria-label'), '工具（联网搜索已开启，已启用 2 个 MCP 服务，已选 1 个 MCP 工具）');
  } finally {
    dom.window.close();
  }
}

async function testEmptyMcpCatalogDoesNotShowStaleSelectedTools() {
  const staleSelection = Array.from({ length: 63 }, (_, index) => `removed-mcp:tool_${index + 1}`);
  const fixture = createPluginWorkflowFixture(staleSelection, []);
  const { dom, document, workflow, state } = fixture;
  try {
    await workflow.loadPlugins();
    const button = document.getElementById('mcpConfigBtn');
    assert.strictEqual(button.classList.contains('has-tools'), true);
    assert.strictEqual(button.title, '工具（联网搜索已开启）');
    assert.deepStrictEqual(workflow.selectedToolIds(), []);
    assert.deepStrictEqual(workflow.selectedToolIds({ strict: true }), []);

    button.click();
    assert.match(document.getElementById('pluginList').textContent, /尚未配置 MCP 或 HTTP 插件。/);
    assert.strictEqual(
      document.getElementById('pluginSelectionSummary').textContent.trim(),
      '联网搜索已开启',
      'an empty MCP catalog must not display persisted selections as active tools',
    );
    assert.deepStrictEqual(state.selected, staleSelection,
      'the stored preference must remain available for restoration when MCP services return');
  } finally {
    dom.window.close();
  }
}

async function testPluginCatalogMigrationCarriesForwardNewReadTools() {
  const migratedPlugins = [{
    id: 'authinex',
    type: 'mcp',
    label: 'AuthineX',
    enabled: true,
    availability: 'ready',
    authType: 'none',
    connectionId: 'mcp-authinex',
    connectionLabel: 'AuthineX',
    tools: [
      { name: 'search_kb', risk: 'read', defaultEnabled: true },
      { name: 'discover_tools', risk: 'read', defaultEnabled: true },
      { name: 'invoke_tool', risk: 'read', defaultEnabled: true },
      { name: 'write_tool', risk: 'write', defaultEnabled: true },
      { name: 'create_ticket', risk: 'destructive', defaultEnabled: false },
    ],
  }];
  const fixture = createPluginWorkflowFixture(
    ['authinex:search_kb', 'authinex:removed_tool'],
    migratedPlugins,
  );
  const { dom, document, workflow } = fixture;
  try {
    await workflow.loadPlugins();
    assert.deepStrictEqual(
      workflow.selectedToolIds(),
      ['authinex:search_kb', 'authinex:discover_tools', 'authinex:invoke_tool'],
      'a catalog migration must carry forward newly added default read-only tools without enabling new write tools',
    );
    document.getElementById('mcpConfigBtn').click();
    document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-authinex"] [data-plugin-action="show-tools"]').click();
    const selected = [...document.querySelectorAll('#pluginToolList input[type="checkbox"]:checked')]
      .map(input => input.value);
    assert.deepStrictEqual(
      selected,
      ['authinex:search_kb', 'authinex:discover_tools', 'authinex:invoke_tool'],
      'the migrated read-only tools must also be reflected in the tools panel',
    );
  } finally {
    dom.window.close();
  }
}

async function testPluginCatalogMigrationPreservesOmittedToolsWithoutStaleSelection() {
  const migratedPlugins = [{
    id: 'authinex',
    type: 'mcp',
    label: 'AuthineX',
    enabled: true,
    availability: 'ready',
    authType: 'none',
    connectionId: 'mcp-authinex',
    connectionLabel: 'AuthineX',
    tools: [
      { name: 'search_kb', risk: 'read', defaultEnabled: true },
      { name: 'discover_tools', risk: 'read', defaultEnabled: true },
    ],
  }];
  const fixture = createPluginWorkflowFixture(['authinex:search_kb'], migratedPlugins);
  try {
    await fixture.workflow.loadPlugins();
    assert.deepStrictEqual(
      fixture.workflow.selectedToolIds(),
      ['authinex:search_kb'],
      'without a stale selected tool, an explicit selection must remain explicit',
    );
  } finally {
    fixture.dom.window.close();
  }
}

async function testPluginRouteForwardsForcedRefresh() {
  const seen = [];
  const route = createPluginRoutes({
    pluginService: {
      async publicPluginsForDisplay(options) {
        seen.push(options);
        return [];
      },
    },
  });
  const response = {
    status: 0,
    body: '',
    writeHead(status) { this.status = status; },
    end(body) { this.body = body; },
  };
  await route.routePlugins({ method: 'GET', url: '/api/plugins?refresh=1' }, response);
  assert.strictEqual(response.status, 200);
  await route.routePlugins({ method: 'GET', url: '/api/plugins' }, response);
  assert.deepStrictEqual(seen, [{ force: true }, { force: false }]);
}

async function testMcpForceRefreshReplacesCachedCatalog() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-mcp-force-refresh-'));
  const filePath = path.join(directory, 'plugins.json');
  fs.writeFileSync(filePath, JSON.stringify({
    mcpServers: {
      authinex: { type: 'http', url: 'https://mcp.example.com/authinex', authMode: 'none' },
    },
  }, null, 2) + '\n', 'utf8');
  const schema = { type: 'object', properties: {}, additionalProperties: false };
  let remoteTools = [
    { name: 'search_kb', description: 'Search', inputSchema: schema, annotations: { readOnlyHint: true } },
  ];
  const cache = createTrackingCache();
  const service = createPluginService({
    configPath: filePath,
    cache,
    discoveryTtlMs: 60000,
    assertUrl: async () => true,
    async fetchImpl(_url, { body }) {
      const { id, method } = JSON.parse(body);
      if (method === 'notifications/initialized') return new Response('', { status: 202 });
      const result = method === 'tools/list' ? { tools: remoteTools } : { capabilities: {} };
      return Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'Mcp-Session-Id': 'authinex-session' } });
    },
  });
  try {
    const first = await service.publicPluginsForDisplay();
    assert.deepStrictEqual(first[0].tools.map(tool => tool.name), ['search_kb']);
    const cacheKey = [...cache.store.keys()][0];
    remoteTools = [
      { name: 'search_kb', description: 'Search', inputSchema: schema, annotations: { readOnlyHint: true } },
      { name: 'discover_tools', description: 'Discover', inputSchema: schema, annotations: { readOnlyHint: true } },
    ];
    const refreshed = await service.publicPluginsForDisplay({ force: true });
    assert.deepStrictEqual(refreshed[0].tools.map(tool => tool.name), ['search_kb', 'discover_tools']);
    const cached = JSON.parse(cache.store.get(cacheKey));
    assert.deepStrictEqual(cached.tools.map(tool => tool.name), ['search_kb', 'discover_tools']);
    assert.ok(cache.calls.some(call => call[0] === 'delete' && call[1] === cacheKey),
      'force refresh must clear the old cache entry before recaching the changed catalog');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function testPluginServiceListSupportsForcedRefresh() {
  const urls = [];
  const result = await pluginService.listPlugins(async url => {
    urls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ plugins: [] }) };
  }, { force: true });
  assert.deepStrictEqual(urls, ['/api/plugins?refresh=1']);
  assert.deepStrictEqual(result, []);
}

async function testPluginPanelShowsMcpListAndToolsView() {
  const fixture = createPluginWorkflowFixture([]);
  await fixture.workflow.loadPlugins();
  const { document, state, workflow } = fixture;
  const button = document.getElementById('mcpConfigBtn');
  const modal = document.getElementById('pluginModal');

  assert.deepStrictEqual(workflow.selectedToolIds(), ['server-one:search'], 'only non-destructive, authorized default tools may be selected by default');
  assert.strictEqual(button.title, '工具（联网搜索已开启，已启用 2 个 MCP 服务，已选 1 个 MCP 工具）');
  assert.strictEqual(document.getElementById('mcpConfigCount').textContent, '3');

  button.click();
  assert.strictEqual(modal.getAttribute('aria-hidden'), 'false');
  const rows = [...document.querySelectorAll('#pluginList .plugin-row')];
  assert.strictEqual(rows.length, 2);
  assert.ok(rows.every(row => row.querySelector('[data-plugin-action="show-tools"]')?.textContent === '展示工具'));
  assert.ok(rows.every(row => row.querySelector('input[role="switch"]')?.checked === true), 'MCP connections must be enabled by default');
  const serverRow = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-server-one"]');
  const clientRow = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-one"]');
  assert.strictEqual(serverRow.querySelector('.plugin-tool-count').textContent, '2 个工具');
  assert.strictEqual(serverRow.querySelector('.plugin-tool-selected').textContent, '已选 1 个');
  assert.strictEqual(serverRow.querySelector('.plugin-tool-selected').title, '当前已选 1 / 2 个工具');
  assert.strictEqual(serverRow.querySelector('.plugin-tool-selected').classList.contains('has-selection'), true);
  assert.strictEqual(clientRow.querySelector('.plugin-tool-count').textContent, '1 个工具');
  assert.strictEqual(clientRow.querySelector('.plugin-tool-selected').textContent, '已选 0 个');
  assert.strictEqual(clientRow.querySelector('.plugin-tool-selected').title, '当前已选 0 / 1 个工具');
  assert.strictEqual(clientRow.querySelector('.plugin-tool-selected').classList.contains('has-selection'), false);
  assert.strictEqual(serverRow.querySelector('.plugin-description'), null,
    'the ordinary plugin panel must not render business description nodes');
  const listText = document.getElementById('pluginList').textContent;
  assert.ok(!listText.includes('搜索与清理企业文档'), 'the plugin panel must not expose businessDescriptionText');
  assert.ok(!listText.includes('知识库'), 'the plugin panel must not expose business routing metadata');
  assert.ok(document.getElementById('pluginListSummary').textContent.includes('共 2 个连接'));
  assert.ok(document.getElementById('pluginListSummary').textContent.includes('2 个已启用'));

  document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-server-one"] [data-plugin-action="show-tools"]').click();
  assert.strictEqual(document.getElementById('pluginListView').hidden, true);
  assert.strictEqual(document.getElementById('pluginToolsView').hidden, false);
  assert.strictEqual(document.getElementById('pluginToolsTitle').textContent, 'MCP 服务');
  const toolInputs = [...document.querySelectorAll('#pluginToolList input[type="checkbox"]')];
  assert.strictEqual(toolInputs.length, 2);
  assert.strictEqual(toolInputs[0].disabled, false);
  assert.strictEqual(toolInputs[0].checked, true, 'selectable tools must be checked by default');
  assert.strictEqual(toolInputs[1].disabled, false, 'destructive tools must remain explicitly selectable');
  assert.strictEqual(toolInputs[1].checked, false, 'destructive tools must be opt-in, never selected by default');
  assert.strictEqual(document.getElementById('pluginToolsSelectAll').textContent, '全选');
  assert.ok(!document.getElementById('pluginToolList').textContent.includes('需逐次确认'));
  assert.strictEqual(document.getElementById('pluginToolsSave').hidden, false);
  assert.strictEqual(document.getElementById('pluginToolsCancel').hidden, false);
  assert.strictEqual(document.getElementById('pluginPanelSave').hidden, true);
  assert.strictEqual(document.getElementById('pluginPanelCancel').hidden, true);

  document.getElementById('pluginToolsSave').click();
  assert.strictEqual(modal.getAttribute('aria-hidden'), 'false', 'saving tools must return to the MCP list instead of closing the dialog');
  assert.strictEqual(document.getElementById('pluginListView').hidden, false);
  assert.strictEqual(document.getElementById('pluginToolsView').hidden, true);
  assert.strictEqual(document.getElementById('pluginPanelSave').hidden, false);
  assert.strictEqual(document.getElementById('pluginPanelCancel').hidden, false);
  assert.strictEqual(document.getElementById('pluginToolsSave').hidden, true);
  assert.strictEqual(document.getElementById('pluginToolsCancel').hidden, true);
  assert.strictEqual(state.selectionStored, true);
  assert.deepStrictEqual(state.selected, ['server-one:search']);
}

async function testPluginToolViewSaveAndCancelReturnToList() {
  const fixture = createPluginWorkflowFixture([]);
  const { document, state, workflow } = fixture;
  try {
    await workflow.loadPlugins();
    document.getElementById('mcpConfigBtn').click();
    const modal = document.getElementById('pluginModal');
    const openServerTools = () => document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-server-one"] [data-plugin-action="show-tools"]').click();
    const serverRow = () => document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-server-one"]');

    openServerTools();
    const toolInputs = () => [...document.querySelectorAll('#pluginToolList input[type="checkbox"]')];
    toolInputs()[0].checked = false;
    toolInputs()[0].dispatchEvent(new fixture.dom.window.Event('change', { bubbles: true }));
    document.getElementById('pluginToolsCancel').click();

    assert.strictEqual(modal.getAttribute('aria-hidden'), 'false', 'canceling tool edits must keep the MCP dialog open');
    assert.strictEqual(document.getElementById('pluginListView').hidden, false);
    assert.strictEqual(document.getElementById('pluginToolsView').hidden, true);
    assert.deepStrictEqual(workflow.selectedToolIds(), ['server-one:search'], 'cancel must restore the connection selection');
    assert.deepStrictEqual(state.selected, [], 'cancel must not persist an explicit selection');
    assert.strictEqual(serverRow().querySelector('.plugin-tool-selected').textContent, '已选 1 个');
    assert.strictEqual(serverRow().querySelector('.plugin-tool-selected').classList.contains('has-selection'), true);

    openServerTools();
    toolInputs()[1].checked = true;
    toolInputs()[1].dispatchEvent(new fixture.dom.window.Event('change', { bubbles: true }));
    document.getElementById('pluginToolsSave').click();

    assert.strictEqual(modal.getAttribute('aria-hidden'), 'false', 'saving tool edits must keep the MCP dialog open');
    assert.strictEqual(document.getElementById('pluginListView').hidden, false);
    assert.strictEqual(document.getElementById('pluginToolsView').hidden, true);
    assert.deepStrictEqual(state.selected, ['server-one:search', 'server-one:delete'], 'save must persist only the edited connection tools');
    assert.strictEqual(serverRow().querySelector('.plugin-tool-selected').textContent, '已选 2 个');
    assert.strictEqual(serverRow().querySelector('.plugin-tool-selected').title, '当前已选 2 / 2 个工具');
    assert.strictEqual(document.getElementById('mcpConfigBtn').title, '工具（联网搜索已开启，已启用 2 个 MCP 服务，已选 2 个 MCP 工具）');
    assert.strictEqual(document.getElementById('mcpConfigCount').textContent, '3');
  } finally {
    fixture.dom.window.close();
  }
}

async function testPluginToolViewMatchesServerCardsAndCloseReturnsToList() {
  const panelPlugins = [{
    id: 'card-mcp',
    type: 'mcp',
    label: '文档服务',
    enabled: true,
    availability: 'ready',
    authType: 'server',
    connectionId: 'mcp-card',
    connectionLabel: '文档服务',
    tools: [
      { name: 'search_documents', description: '按关键词搜索\n并返回完整摘要', risk: 'read', requiresApproval: false },
      { name: 'update_ticket', description: '更新工单内容', risk: 'write', requiresApproval: false },
      { name: 'delete_workspace', description: '', risk: 'destructive', requiresApproval: true },
    ],
  }];
  const fixture = createPluginWorkflowFixture([], panelPlugins);
  const { dom, document } = fixture;
  try {
    await fixture.workflow.loadPlugins();
    document.getElementById('mcpConfigBtn').click();
    const modal = document.getElementById('pluginModal');
    const closeButton = document.getElementById('pluginPanelClose');
    assert.strictEqual(closeButton.getAttribute('aria-label'), '关闭工具');
    assert.strictEqual(closeButton.title, '关闭工具');

    document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-card"] [data-plugin-action="show-tools"]').click();
    assert.strictEqual(document.getElementById('pluginListView').hidden, true);
    assert.strictEqual(document.getElementById('pluginToolsView').hidden, false);
    assert.strictEqual(closeButton.getAttribute('aria-label'), '关闭工具列表');
    assert.strictEqual(closeButton.title, '关闭工具列表');
    assert.strictEqual(document.getElementById('pluginToolsBack'), null,
      'the tool view must not duplicate the top-right close action with a back-to-list button');
    const search = document.getElementById('pluginToolSearch');
    assert.ok(search, 'the tool view must expose a tool search field');
    assert.strictEqual(search.tagName, 'INPUT');
    assert.strictEqual(search.type, 'search');
    assert.match(search.placeholder, /搜索工具/);

    const cards = [...document.querySelectorAll('#pluginToolList .plugin-tool-row')];
    assert.strictEqual(cards.length, 3);
    const expected = [
      ['search_documents', 'is-read', '只读', '按关键词搜索\n并返回完整摘要'],
      ['update_ticket', 'is-write', '写入', '更新工单内容'],
      ['delete_workspace', 'is-destructive', '破坏性', null],
    ];
    cards.forEach((card, index) => {
      const [name, riskClass, riskText, description] = expected[index];
      const top = card.querySelector('.plugin-tool-card-top');
      assert.ok(top, 'tool cards must group the checkbox, name, and risk badge in a top row');
      assert.strictEqual(top.children.length, 3);
      assert.strictEqual(top.children[0].tagName, 'INPUT');
      assert.strictEqual(top.children[0].getAttribute('aria-label'), `选择工具 ${name}`);
      assert.strictEqual(top.children[1].tagName, 'CODE');
      assert.strictEqual(top.children[1].className, 'plugin-tool-name');
      assert.strictEqual(top.children[1].textContent, name);
      const risk = top.children[2];
      assert.strictEqual(risk.className, `plugin-tool-risk ${riskClass}`);
      assert.strictEqual(risk.textContent.trim(), riskText);
      assert.ok(risk.querySelector('i'), 'risk badges must keep the server-card status dot');
      assert.strictEqual(card.querySelector('.plugin-tool-desc')?.textContent || null, description,
        'tool descriptions must render in full without a truncation placeholder');
      assert.strictEqual(card.classList.contains('is-selected'), index < 2, 'destructive tools must start unselected');
    });

    const firstInput = cards[0].querySelector('input[type="checkbox"]');
    firstInput.checked = false;
    firstInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.strictEqual(cards[0].classList.contains('is-selected'), false);
    assert.strictEqual(cards[1].classList.contains('is-selected'), true);
    assert.match(document.getElementById('pluginSelectionSummary').textContent, /已选 MCP 工具：1 个/);
    document.getElementById('pluginToolsSelectAll').click();
    assert.ok(cards.every(card => card.classList.contains('is-selected') && card.querySelector('input').checked));

    search.value = 'UPDATE';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    let visible = [...document.querySelectorAll('#pluginToolList .plugin-tool-row')];
    assert.strictEqual(visible.length, 1, 'tool search must match names case-insensitively');
    assert.strictEqual(visible[0].querySelector('.plugin-tool-name').textContent, 'update_ticket');
    assert.match(document.getElementById('pluginToolsSelectAll').title, /当前搜索结果的/);

    search.value = '摘要';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    visible = [...document.querySelectorAll('#pluginToolList .plugin-tool-row')];
    assert.strictEqual(visible.length, 1, 'tool search must also match full descriptions');
    assert.strictEqual(visible[0].querySelector('.plugin-tool-name').textContent, 'search_documents');

    search.value = 'not-found-tool';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.strictEqual(document.querySelectorAll('#pluginToolList .plugin-tool-row').length, 0);
    assert.match(document.querySelector('#pluginToolList .plugin-empty')?.textContent || '', /没有匹配的工具/);
    assert.strictEqual(document.getElementById('pluginToolsSelectAll').disabled, true);
    assert.strictEqual(document.getElementById('pluginToolsClear').disabled, true);

    search.value = '';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.strictEqual(document.querySelectorAll('#pluginToolList .plugin-tool-row').length, 3);

    search.value = 'update';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    document.getElementById('pluginToolsClear').click();
    visible = [...document.querySelectorAll('#pluginToolList .plugin-tool-row')];
    assert.strictEqual(visible[0].querySelector('input').checked, false, 'bulk clear must act on the visible search result');
    assert.match(document.getElementById('pluginSelectionSummary').textContent, /已选 MCP 工具：2 个/);
    search.value = '';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.deepStrictEqual(
      [...document.querySelectorAll('#pluginToolList .plugin-tool-row input')].map(input => input.checked),
      [true, false, true],
      'filtering must preserve selections outside the current search result',
    );
    document.getElementById('pluginToolsSelectAll').click();
    assert.ok([...document.querySelectorAll('#pluginToolList .plugin-tool-row input')].every(input => input.checked));

    search.value = 'update';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    search.focus();
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.strictEqual(search.value, '', 'Escape inside a non-empty search clears the query first');
    assert.strictEqual(document.querySelectorAll('#pluginToolList .plugin-tool-row').length, 3);
    assert.strictEqual(document.getElementById('pluginToolsView').hidden, false);
    assert.strictEqual(modal.getAttribute('aria-hidden'), 'false');

    closeButton.click();
    assert.strictEqual(modal.getAttribute('aria-hidden'), 'false', 'closing the tool view must keep the MCP dialog open');
    assert.strictEqual(document.getElementById('pluginListView').hidden, false);
    assert.strictEqual(document.getElementById('pluginToolsView').hidden, true);
    assert.strictEqual(closeButton.getAttribute('aria-label'), '关闭工具');

    document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-card"] [data-plugin-action="show-tools"]').click();
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.strictEqual(modal.getAttribute('aria-hidden'), 'false');
    assert.strictEqual(document.getElementById('pluginListView').hidden, false);
    assert.strictEqual(document.getElementById('pluginToolsView').hidden, true);

    document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-card"] [data-plugin-action="show-tools"]').click();
    closeButton.click();
    assert.strictEqual(document.getElementById('pluginListView').hidden, false);
    assert.strictEqual(document.getElementById('pluginToolsView').hidden, true);
    closeButton.click();
    assert.strictEqual(modal.getAttribute('aria-hidden'), 'true', 'closing from the connection list must exit the MCP dialog');

    const css = fs.readFileSync(path.join(__dirname, '../../styles/plugins.css'), 'utf8');
    const toolRowRule = css.match(/\.plugin-modal \.plugin-tool-row\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(toolRowRule, /display:\s*flex/);
    assert.match(toolRowRule, /flex-direction:\s*column/);
    assert.match(toolRowRule, /break-inside:\s*avoid/);
    assert.match(toolRowRule, /border:\s*1px solid color-mix/);
    assert.ok(!/border:\s*0(?:;|\s)/.test(toolRowRule), 'tool cards need a visible border to separate adjacent cards');
    assert.match(toolRowRule, /box-shadow:/);
    const selectedRule = css.match(/\.plugin-modal \.plugin-tool-row\.is-selected\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(selectedRule, /border-color:/);
    assert.match(css, /\.plugin-dialog-footer-actions \[hidden\]\s*\{[^}]*display:\s*none/);
    assert.match(css, /\.plugin-tool-selected\.has-selection\s*\{[^}]*color:/);
    const descRule = css.match(/\.plugin-modal \.plugin-tool-desc\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(descRule, /white-space:\s*pre-wrap/);
    assert.ok(!/line-clamp|overflow:\s*hidden|text-overflow/.test(descRule),
      'tool descriptions must not be clamped or ellipsized');
    assert.match(css, /\.plugin-modal \.plugin-tool-list\s*\{[^}]*column-width:\s*260px[^}]*column-gap:\s*10px[^}]*column-fill:\s*balance/s);
    assert.match(css, /\.plugin-modal \.plugin-tool-list > \.plugin-empty\s*\{[^}]*column-span:\s*all/s);
    assert.match(css, /\.plugin-modal \.plugin-tool-card-top\s*\{[^}]*display:\s*flex/s);
    assert.match(css, /\.plugin-modal \.plugin-tool-name\s*\{[^}]*font-family:\s*ui-monospace/s);
    assert.match(css, /\.plugin-modal \.plugin-tool-risk i[\s\S]*?border-radius:\s*50%/s);
    assert.match(css, /\.plugin-modal \.plugin-tool-risk\.is-write[\s\S]*?var\(--plugin-warning\)/s);
    assert.match(css, /\.plugin-modal \.plugin-tool-risk\.is-destructive[\s\S]*?var\(--plugin-danger\)/s);
    const toolbarRule = css.match(/\.plugin-modal \.plugin-tools-toolbar\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(toolbarRule, /flex-wrap:\s*wrap/);
    const searchRule = css.match(/\.plugin-modal \.plugin-tool-search\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(searchRule, /display:\s*flex/);
    assert.match(searchRule, /height:\s*34px/);
    assert.match(searchRule, /border:\s*1px solid/);
    const searchInputRule = css.match(/\.plugin-modal \.plugin-tool-search input\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(searchInputRule, /border:\s*0/);
    assert.match(searchInputRule, /background:\s*transparent/);
    assert.strictEqual(css.includes('.plugin-back-btn'), false, 'redundant back-to-list styles must be removed');
    assert.match(css, /@media \(max-width: 560px\)[\s\S]*?\.plugin-modal \.plugin-tool-list\s*\{[^}]*column-count:\s*1/s);
  } finally {
    dom.window.close();
  }
}

async function testPluginPanelMatchesConnectionCardLayout() {
  const panelPlugins = [
    {
      id: 'github',
      type: 'mcp',
      label: 'GitHub',
      enabled: true,
      availability: 'ready',
      authType: 'client-first',
      connectionId: 'mcp-github',
      connectionLabel: 'GitHub',
      tools: [
        { name: 'search', description: '搜索仓库', risk: 'read', requiresApproval: false },
        { name: 'create_issue', description: '创建 Issue', risk: 'write', requiresApproval: false },
      ],
    },
    {
      id: 'slack',
      type: 'mcp',
      label: 'Slack',
      enabled: true,
      availability: 'ready',
      authType: 'server',
      connectionId: 'mcp-slack',
      connectionLabel: 'Slack',
      tools: [
        { name: 'send_message', description: '发送消息', risk: 'write', requiresApproval: false },
      ],
    },
  ];
  const fixture = createPluginWorkflowFixture([], panelPlugins);
  const { dom, document } = fixture;
  try {
    await fixture.workflow.loadPlugins();
    document.getElementById('mcpConfigBtn').click();

    const header = document.querySelector('.plugin-dialog-head');
    assert.ok(header.querySelector('.plugin-dialog-mark svg'), 'dialog header must lead with a tools mark');
    assert.strictEqual(header.querySelector('.plugin-dialog-kicker'), null, 'dialog header must not keep the retired English kicker');
    assert.strictEqual(document.getElementById('pluginPanelTitle').textContent.trim(), '工具');
    assert.match(document.getElementById('pluginPanelDescription').textContent, /选择需要启用的全局工具/);
    const closeButton = document.getElementById('pluginPanelClose');
    assert.ok(closeButton.querySelector('svg'), 'close control must render a line icon');
    assert.strictEqual(closeButton.textContent.trim(), '', 'close control must not render a text glyph');

    const builtinHead = document.querySelector('#pluginListView .plugin-builtin-head');
    assert.ok(builtinHead, 'built-in tools must have their own section header');
    assert.strictEqual(builtinHead.querySelector('.plugin-list-title')?.textContent.trim(), '内置工具');
    const listHead = document.querySelector('#pluginListView .plugin-connections-head');
    assert.ok(listHead, 'connection list must have a section header');
    assert.strictEqual(listHead.querySelector('.plugin-list-title')?.textContent.trim(), 'MCP 与插件');
    assert.ok(listHead.querySelector('#pluginListSummary'), 'connection summary must sit beside the section title');

    const rows = [...document.querySelectorAll('#pluginList .plugin-row')];
    assert.strictEqual(rows.length, 2);
    const githubRow = rows[0];
    assert.strictEqual(githubRow.querySelector('.plugin-icon')?.textContent.trim(), 'G');
    assert.strictEqual(githubRow.querySelector('.plugin-name')?.textContent.trim(), 'GitHub');
    const githubMode = githubRow.querySelector('.plugin-name-row .plugin-auth-mode');
    assert.ok(githubMode, 'client-first connection must show its auth mode beside the name');
    assert.strictEqual(githubMode.textContent.trim(), '客户端鉴权优先');
    assert.ok(githubMode.classList.contains('is-client-first'));
    assert.strictEqual(githubMode.dataset.pluginAuthMode, 'client-first');
    assert.match(githubMode.title, /优先使用用户 Token/);
    assert.strictEqual(githubRow.querySelector('.plugin-badge.is-type')?.textContent.trim(), 'MCP');
    assert.ok(githubRow.querySelector('.plugin-meta-divider'));
    assert.strictEqual(githubRow.querySelector('.plugin-tool-count')?.textContent.trim(), '2 个工具');
    assert.ok(githubRow.querySelector('.plugin-meta .plugin-auth-status'), 'client auth status must sit with connection metadata');

    const actionChildren = [...githubRow.querySelector('.plugin-row-actions').children];
    assert.match(actionChildren[0].className, /plugin-tools-btn/);
    assert.match(actionChildren[1].className, /plugin-auth-btn/);
    assert.match(actionChildren[2].className, /plugin-switch/);
    const toolsButton = githubRow.querySelector('[data-plugin-action="show-tools"]');
    const authButton = githubRow.querySelector('[data-plugin-action="authorize"]');
    assert.strictEqual(toolsButton?.textContent.trim(), '展示工具');
    assert.strictEqual(toolsButton?.querySelectorAll('svg path').length, 3, 'tool action must render a list icon');
    assert.strictEqual(authButton?.textContent.trim(), '设置 Token');
    assert.strictEqual(authButton?.querySelectorAll('svg path').length, 3, 'token action must render a key icon');
    const switchLabel = githubRow.querySelector('.plugin-switch');
    assert.ok(switchLabel?.querySelector('input[role="switch"]'));
    assert.strictEqual(switchLabel.querySelector('.plugin-switch-caption'), null, 'switch must not keep the old caption');
    assert.strictEqual(switchLabel.querySelector('.plugin-switch-state'), null, 'switch must not keep the old state label');
    assert.strictEqual(switchLabel.textContent.trim(), '');

    const slackRow = rows[1];
    const slackMode = slackRow.querySelector('.plugin-name-row .plugin-auth-mode');
    assert.strictEqual(slackMode?.textContent.trim(), '服务端鉴权');
    assert.ok(slackMode?.classList.contains('is-server'));
    assert.strictEqual(slackMode?.dataset.pluginAuthMode, 'server');
    assert.strictEqual(slackRow.querySelector('.plugin-auth-status'), null,
      'server-auth connection must not show a user-token status badge');
    assert.strictEqual(slackRow.querySelector('[data-plugin-action="authorize"]'), null,
      'server-auth connection must not render a token action');
    assert.strictEqual(slackRow.querySelector('.plugin-row-actions')?.lastElementChild?.className, 'plugin-switch');

    const footer = document.querySelector('.plugin-dialog-footer');
    assert.ok(footer.querySelector('.plugin-selection-icon svg'), 'footer must render the selected-tools icon tile');
    assert.strictEqual(document.getElementById('pluginSelectionSummary').textContent.trim(), '联网搜索已开启 · 已选 MCP 工具：3 个');
    assert.strictEqual(document.getElementById('pluginPanelCancel').textContent.trim(), '取消');
    assert.strictEqual(document.getElementById('pluginPanelSave').textContent.trim(), '保存');
    assert.ok(document.getElementById('pluginListSummary').textContent.includes('共 2 个连接'));
    assert.ok(document.getElementById('pluginListSummary').textContent.includes('2 个已启用'));

    const css = fs.readFileSync(path.join(__dirname, '../../styles/plugins.css'), 'utf8');
    assert.match(css, /\.plugin-dialog-heading\s*\{[^}]*display:\s*flex/s);
    assert.match(css, /\.plugin-modal \.plugin-dialog\s*\{[^}]*width:\s*min\(980px,\s*100%\)[^}]*border:\s*0[^}]*border-radius:\s*22px/s);
    assert.match(css, /\.plugin-modal \.plugin-dialog-head\s*\{[^}]*border-bottom:\s*0[^}]*background:\s*transparent/s);
    assert.match(css, /\.plugin-modal \.plugin-dialog-body\s*\{[^}]*background:\s*transparent/s);
    assert.match(css, /\.plugin-modal \.plugin-dialog-footer\s*\{[^}]*border-top:\s*0[^}]*background:\s*transparent/s);
    assert.match(css, /@media \(max-width: 720px\)[\s\S]*?\.plugin-modal \.plugin-row\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
    assert.match(css, /@media \(max-width: 720px\)[\s\S]*?\.plugin-dialog-footer-actions button\s*\{[^}]*flex:\s*1 1 0/s);
    assert.match(css, /\.plugin-dialog-mark\s*\{[^}]*width:\s*50px[^}]*border:\s*0[^}]*border-radius:\s*15px/s);
    assert.match(css, /\.plugin-modal \.plugin-row\s*\{[^}]*border:\s*0[^}]*background:\s*color-mix\(in srgb,\s*var\(--plugin-surface-subtle\) 72%,\s*var\(--plugin-surface\)\)/s);
    assert.match(css, /\.plugin-tools-btn,\s*\.plugin-modal \.plugin-auth-btn\s*\{[^}]*height:\s*38px[^}]*border:\s*0[^}]*background:\s*var\(--plugin-surface\)/s);
    assert.match(css, /\.plugin-btn-primary\s*\{[^}]*background:\s*var\(--plugin-accent\)/s);
    assert.match(css, /\.plugin-selection-icon\s*\{[^}]*width:\s*42px[^}]*border:\s*0/s);
    assert.match(css, /\.plugin-selection-summary strong\s*\{[^}]*color:\s*var\(--plugin-accent\)/s);
    assert.match(css, /\.plugin-notice\s*\{[^}]*border:\s*0/s);
    assert.match(css, /\.plugin-tool-list\s*\{[^}]*column-width:\s*260px[^}]*column-gap:\s*10px/s);
    assert.match(css, /\.plugin-tool-row\s*\{[^}]*break-inside:\s*avoid[^}]*border:\s*1px solid/s);
    assert.match(css, /\.plugin-tool-card-top\s*\{[^}]*display:\s*flex/s);
    assert.match(css, /\.plugin-tool-name\s*\{[^}]*font-family:\s*ui-monospace/s);
    assert.match(css, /\.plugin-token-panel\s*\{[^}]*border:\s*0/s);
    assert.match(css, /\.plugin-name-row\s*\{[^}]*display:\s*flex[^}]*flex-wrap:\s*wrap/s);
    assert.match(css, /\.plugin-auth-mode\.is-client-first\s*\{[^}]*background:\s*var\(--plugin-accent-soft\)[^}]*color:\s*var\(--plugin-accent\)/s);
    assert.strictEqual(css.includes('background: var(--plugin-surface-soft);'), false, 'modal surfaces must use tonal fills rather than nearly white soft panels');
    assert.strictEqual(css.includes('.plugin-auth-group'), false, 'retired auth group wrapper styles must be removed');
    assert.strictEqual(css.includes('.plugin-switch-caption'), false, 'retired switch caption styles must be removed');
    assert.strictEqual(css.includes('.plugin-switch-state'), false, 'retired switch state styles must be removed');
    assert.strictEqual(css.includes('.plugin-dialog-kicker'), false, 'retired kicker styles must be removed');
  } finally {
    dom.window.close();
  }
}

async function testPluginPanelClearlyLabelsAllAuthModes() {
  const panelPlugins = [
    {
      id: 'server-conn',
      type: 'mcp',
      label: '服务端连接',
      enabled: true,
      availability: 'ready',
      authType: 'server',
      connectionId: 'mcp-server-conn',
      connectionLabel: '服务端连接',
      tools: [{ name: 'server_tool', description: '服务端工具', risk: 'read', requiresApproval: false }],
    },
    {
      id: 'client-conn',
      type: 'mcp',
      label: '客户端连接',
      enabled: true,
      availability: 'ready',
      authType: 'client',
      connectionId: 'mcp-client-conn',
      connectionLabel: '客户端连接',
      tools: [{ name: 'client_tool', description: '客户端工具', risk: 'read', requiresApproval: false }],
    },
    {
      id: 'client-first-conn',
      type: 'mcp',
      label: '优先用户连接',
      enabled: true,
      availability: 'ready',
      authType: 'client-first',
      connectionId: 'mcp-client-first-conn',
      connectionLabel: '优先用户连接',
      tools: [{ name: 'profile', description: '读取当前用户', risk: 'read', requiresApproval: false }],
    },
    {
      id: 'none-conn',
      type: 'mcp',
      label: '开放连接',
      enabled: true,
      availability: 'ready',
      authType: 'none',
      connectionId: 'mcp-none-conn',
      connectionLabel: '开放连接',
      tools: [{ name: 'public_tool', description: '无需鉴权工具', risk: 'read', requiresApproval: false }],
    },
  ];
  const fixture = createPluginWorkflowFixture([], panelPlugins, { prompt: () => 'user-token' });
  const { dom, document } = fixture;
  try {
    await fixture.workflow.loadPlugins();
    document.getElementById('mcpConfigBtn').click();

    const expectations = [
      ['mcp-server-conn', 'server', '服务端鉴权', 'is-server', '无需设置，可直接使用', null, false],
      ['mcp-client-conn', 'client', '客户端鉴权', 'is-client', '必须设置用户鉴权', '未设置用户 Token', true],
      ['mcp-client-first-conn', 'client-first', '客户端鉴权优先', 'is-client-first', '建议设置，以获取个人级体验', '使用服务端 Token', true],
      ['mcp-none-conn', 'none', '无需鉴权', 'is-none', '无需设置，可直接使用', null, false],
    ];
    for (const [connectionId, mode, label, className, hintText, statusText, hasTokenButton] of expectations) {
      const row = document.querySelector(`#pluginList .plugin-row[data-plugin-id="${connectionId}"]`);
      assert.ok(row, `missing connection row for ${mode}`);
      const modeBadge = row.querySelector('.plugin-name-row .plugin-auth-mode');
      assert.ok(modeBadge, `${mode} must show an auth mode badge beside the connection name`);
      assert.strictEqual(modeBadge.textContent.trim(), label);
      assert.ok(modeBadge.classList.contains(className));
      assert.strictEqual(modeBadge.dataset.pluginAuthMode, mode);
      assert.ok(modeBadge.title && modeBadge.title.length > 4, 'auth mode badge must explain its behavior on hover');
      assert.strictEqual(row.querySelector('.plugin-meta .plugin-auth-hint')?.textContent.trim(), hintText);
      const status = row.querySelector('.plugin-meta .plugin-auth-status');
      if (statusText) assert.strictEqual(status?.textContent.trim(), statusText);
      else assert.strictEqual(status, null, `${mode} must not show a user-token status badge`);
      assert.strictEqual(Boolean(row.querySelector('[data-plugin-action="authorize"]')), hasTokenButton);
    }

    const clientRowBeforeToken = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-conn"]');
    assert.ok(clientRowBeforeToken.classList.contains('needs-auth'));
    assert.strictEqual(document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-none-conn"] [data-plugin-action="authorize"]'), null,
      'no-auth connection must not expose a token action');

    clientRowBeforeToken.querySelector('[data-plugin-action="show-tools"]').click();
    assert.strictEqual(document.querySelector('#pluginToolList input[type="checkbox"]').disabled, true,
      'strict client-auth tools must stay locked until a user token is set');
    assert.strictEqual(document.getElementById('pluginToolsNotice').hidden, false);
    assert.match(document.getElementById('pluginToolsNotice').textContent, /返回连接列表/);
    assert.strictEqual(document.querySelector('#pluginToolsView [data-plugin-action="authorize"]'), null,
      'the tool view must not duplicate the list-card Token action');
    assert.strictEqual(document.querySelector('#pluginToolsView .plugin-auth-btn'), null);
    document.getElementById('pluginPanelClose').click();

    document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-first-conn"] [data-plugin-action="show-tools"]').click();
    assert.strictEqual(document.getElementById('pluginToolsMeta').textContent.trim(), 'MCP · 1 个工具 · 客户端鉴权优先（建议设置，以获取个人级体验）');
    assert.strictEqual(document.getElementById('pluginToolsNotice').hidden, true,
      'client-first tool view must not render an inline Token notice');
    assert.strictEqual(document.querySelector('#pluginToolsView [data-plugin-action="authorize"]'), null);
    document.getElementById('pluginPanelClose').click();

    document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-conn"] [data-plugin-action="authorize"]').click();
    const clientRowAfterToken = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-conn"]');
    assert.strictEqual(clientRowAfterToken.querySelector('.plugin-auth-mode').textContent.trim(), '客户端鉴权');
    assert.strictEqual(clientRowAfterToken.querySelector('.plugin-auth-status').textContent.trim(), '已设置用户 Token');
    assert.strictEqual(clientRowAfterToken.querySelector('[data-plugin-action="authorize"]').textContent.trim(), '更新 Token');
    assert.strictEqual(clientRowAfterToken.classList.contains('needs-auth'), false);
    clientRowAfterToken.querySelector('[data-plugin-action="show-tools"]').click();
    assert.strictEqual(document.querySelector('#pluginToolList input[type="checkbox"]').disabled, false);
    assert.match(document.getElementById('pluginToolsMeta').textContent, /客户端鉴权（必须设置用户鉴权）/);
    assert.strictEqual(document.getElementById('pluginToolsNotice').hidden, true);
    document.getElementById('pluginPanelClose').click();

    document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-first-conn"] [data-plugin-action="authorize"]').click();
    const clientFirstRowAfterToken = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-first-conn"]');
    assert.strictEqual(clientFirstRowAfterToken.querySelector('.plugin-auth-mode').textContent.trim(), '客户端鉴权优先');
    assert.strictEqual(clientFirstRowAfterToken.querySelector('.plugin-auth-status').textContent.trim(), '已设置用户 Token');
    clientFirstRowAfterToken.querySelector('[data-plugin-action="show-tools"]').click();
    assert.strictEqual(document.getElementById('pluginToolsNotice').hidden, true);
    assert.strictEqual(document.querySelector('#pluginToolsView [data-plugin-action="authorize"]'), null);
  } finally {
    dom.window.close();
  }
}
async function testPluginTokenDialogUsesInAppModal() {
  const fixture = createPluginWorkflowFixture([], PANEL_PLUGINS, { prompt: null });
  const { dom, document, state } = fixture;
  let nativePromptCalls = 0;
  dom.window.prompt = () => { nativePromptCalls += 1; return 'native-token'; };
  try {
    await fixture.workflow.loadPlugins();
    document.getElementById('mcpConfigBtn').click();
    const tokenModal = document.getElementById('pluginTokenModal');
    const tokenPanel = document.getElementById('pluginTokenPanel');
    const tokenInput = document.getElementById('pluginTokenInput');
    const tokenSave = document.getElementById('pluginTokenSave');
    const tokenError = document.getElementById('pluginTokenError');
    const tokenHelp = document.getElementById('pluginTokenHelp');
    const tokenContext = document.getElementById('pluginTokenContext');
    const tokenVisibility = document.getElementById('pluginTokenVisibility');
    const tokenClose = document.getElementById('pluginTokenClose');
    const tokenCancel = document.getElementById('pluginTokenCancel');
    assert.strictEqual(tokenModal.getAttribute('aria-hidden'), 'true');

    const authButton = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-one"] [data-plugin-action="authorize"]');
    authButton.focus();
    authButton.click();
    assert.strictEqual(nativePromptCalls, 0, 'setting a token must not call window.prompt');
    assert.strictEqual(tokenModal.getAttribute('aria-hidden'), 'false');
    assert.ok(tokenPanel);
    assert.strictEqual(document.getElementById('pluginTokenTitle').textContent, '设置用户 Token');
    assert.match(tokenContext.textContent, /客户端 MCP · 客户端鉴权/);
    assert.match(tokenHelp.textContent, /必须设置用户鉴权/);
    assert.strictEqual(tokenInput.type, 'password');
    assert.strictEqual(tokenInput.value, '');
    assert.strictEqual(document.activeElement, tokenInput);

    tokenVisibility.click();
    assert.strictEqual(tokenInput.type, 'text');
    assert.strictEqual(tokenVisibility.textContent, '隐藏');
    assert.strictEqual(tokenVisibility.getAttribute('aria-label'), '隐藏 Token');
    tokenVisibility.click();
    assert.strictEqual(tokenInput.type, 'password');
    assert.strictEqual(tokenVisibility.textContent, '显示');

    tokenInput.value = 'invalid token';
    tokenInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    tokenSave.click();
    assert.strictEqual(tokenModal.getAttribute('aria-hidden'), 'false');
    assert.strictEqual(tokenError.hidden, false);
    assert.match(tokenError.textContent, /格式无效/);
    assert.strictEqual(tokenInput.getAttribute('aria-invalid'), 'true');
    assert.strictEqual(state.clientTokens['mcp-client-one'], undefined);

    tokenInput.value = 'user-token';
    tokenInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.strictEqual(tokenError.hidden, true);
    tokenSave.click();
    assert.strictEqual(tokenModal.getAttribute('aria-hidden'), 'true');
    assert.strictEqual(state.clientTokens['mcp-client-one'], 'user-token');
    assert.match(document.getElementById('pluginNotice').textContent, /用户 Token 已保存/);
    const updatedButton = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-one"] [data-plugin-action="authorize"]');
    assert.strictEqual(updatedButton.textContent.trim(), '更新 Token');

    updatedButton.focus();
    updatedButton.click();
    assert.strictEqual(document.getElementById('pluginTokenTitle').textContent, '更新用户 Token');
    assert.strictEqual(tokenInput.value, '');
    assert.match(tokenInput.placeholder, /留空保存可清除当前 Token/);
    tokenInput.value = 'temporary-token';
    tokenInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    tokenCancel.click();
    assert.strictEqual(tokenModal.getAttribute('aria-hidden'), 'true');
    assert.strictEqual(state.clientTokens['mcp-client-one'], 'user-token');
    assert.strictEqual(document.activeElement, updatedButton, 'cancel must restore focus to the token trigger');

    updatedButton.click();
    assert.strictEqual(tokenInput.type, 'password');
    assert.strictEqual(tokenInput.value, '');
    tokenModal.querySelector('.plugin-token-mask').click();
    assert.strictEqual(tokenModal.getAttribute('aria-hidden'), 'true');
    assert.strictEqual(state.clientTokens['mcp-client-one'], 'user-token');

    updatedButton.click();
    tokenClose.click();
    assert.strictEqual(tokenModal.getAttribute('aria-hidden'), 'true');

    updatedButton.click();
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.strictEqual(tokenModal.getAttribute('aria-hidden'), 'true');
    assert.strictEqual(document.getElementById('pluginModal').getAttribute('aria-hidden'), 'false',
      'closing the token dialog must not close the MCP dialog');

    updatedButton.click();
    tokenSave.click();
    assert.strictEqual(tokenModal.getAttribute('aria-hidden'), 'true');
    assert.strictEqual(state.clientTokens['mcp-client-one'], undefined);
    assert.match(document.getElementById('pluginNotice').textContent, /已清除/);
    assert.strictEqual(
      document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-one"] .plugin-auth-status').textContent,
      '未设置用户 Token',
    );

    const css = fs.readFileSync(path.join(__dirname, '../../styles/plugins.css'), 'utf8');
    const tokenModalRule = css.match(/\.plugin-modal \.plugin-token-modal\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(tokenModalRule, /position:\s*fixed/);
    assert.match(tokenModalRule, /z-index:\s*3/);
    const tokenPanelRule = css.match(/\.plugin-modal \.plugin-token-panel\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(tokenPanelRule, /border:\s*0/);
    assert.match(tokenPanelRule, /border-radius:\s*20px/);
    const tokenInputRule = css.match(/\.plugin-modal \.plugin-token-input\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(tokenInputRule, /border:\s*0/);
    assert.match(tokenInputRule, /background:\s*transparent/);
  } finally {
    dom.window.close();
  }

  const clientFirstPlugins = [{
    id: 'client-first-one',
    type: 'mcp',
    label: '优先用户 MCP',
    enabled: true,
    availability: 'ready',
    authType: 'client-first',
    connectionId: 'mcp-client-first-one',
    connectionLabel: '优先用户 MCP',
    tools: [{ name: 'profile', description: '读取当前用户', risk: 'read', requiresApproval: false }],
  }];
  const first = createPluginWorkflowFixture([], clientFirstPlugins, { prompt: null });
  try {
    await first.workflow.loadPlugins();
    first.document.getElementById('mcpConfigBtn').click();
    first.document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-first-one"] [data-plugin-action="authorize"]').click();
    const firstModal = first.document.getElementById('pluginTokenModal');
    assert.strictEqual(firstModal.getAttribute('aria-hidden'), 'false');
    assert.match(first.document.getElementById('pluginTokenContext').textContent, /客户端鉴权优先/);
    assert.match(first.document.getElementById('pluginTokenHelp').textContent, /建议设置，以获取个人级体验/);
    assert.match(first.document.getElementById('pluginTokenHelp').textContent, /改用服务端 Token/);
    const input = first.document.getElementById('pluginTokenInput');
    input.value = 'Bearer personal-token';
    input.dispatchEvent(new first.dom.window.Event('input', { bubbles: true }));
    first.document.getElementById('pluginTokenSave').click();
    assert.strictEqual(first.state.clientTokens['mcp-client-first-one'], 'personal-token');
    assert.match(first.document.getElementById('pluginNotice').textContent, /将优先使用用户 Token/);
  } finally {
    first.dom.window.close();
  }
}

async function testPluginEnableSwitchAndClientTokenSetting() {
  const fixture = createPluginWorkflowFixture(['server-one:search']);
  await fixture.workflow.loadPlugins();
  const { dom, document, state } = fixture;
  const button = document.getElementById('mcpConfigBtn');
  document.getElementById('mcpConfigBtn').click();

  const authButtons = [...document.querySelectorAll('#pluginList [data-plugin-action="authorize"]')];
  assert.strictEqual(authButtons.length, 1);
  assert.strictEqual(authButtons[0].closest('.plugin-row').dataset.pluginId, 'mcp-client-one');
  authButtons[0].click();
  const notice = document.getElementById('pluginNotice');
  assert.strictEqual(notice.hidden, false);
  assert.match(notice.textContent, /用户 Token 已保存/u);
  assert.strictEqual(state.clientTokens['mcp-client-one'], 'user-token');

  document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-one"] [data-plugin-action="show-tools"]').click();
  const clientToolInputs = [...document.querySelectorAll('#pluginToolList input[type="checkbox"]')];
  assert.strictEqual(clientToolInputs.length, 1);
  assert.strictEqual(clientToolInputs[0].disabled, false);
  assert.strictEqual(clientToolInputs[0].checked, false, 'explicit saved selection must not be overwritten when a client token is added');

  document.getElementById('pluginPanelClose').click();
  const switchInput = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-server-one"] input[role="switch"]');
  switchInput.checked = false;
  switchInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.deepStrictEqual(state.savedEnabled.at(-1), ['client-one']);
  assert.deepStrictEqual(state.selected, []);
  assert.strictEqual(button.title, '工具（联网搜索已开启，已启用 1 个 MCP 服务）');
  assert.strictEqual(document.getElementById('mcpConfigCount').textContent, '2');
}

async function testPluginClientFirstAuthShowsOptionalTokenAndFallsBack() {
  const clientFirstPlugins = [{
    id: 'client-first-one',
    type: 'mcp',
    label: '优先用户 MCP',
    enabled: true,
    availability: 'ready',
    authType: 'client-first',
    connectionId: 'mcp-client-first-one',
    connectionLabel: '优先用户 MCP',
    tools: [{ name: 'profile', description: '读取当前用户', risk: 'read', requiresApproval: false }],
  }];
  let promptValue = '';
  const fixture = createPluginWorkflowFixture([], clientFirstPlugins, { prompt: () => promptValue });
  const { dom, document, state, workflow } = fixture;
  try {
    await workflow.loadPlugins();
    assert.deepStrictEqual(workflow.selectedToolIds(), ['client-first-one:profile'],
      'client-first tools must be selected by default using the server fallback');
    document.getElementById('mcpConfigBtn').click();
    let row = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-first-one"]');
    assert.ok(row);
    assert.strictEqual(row.classList.contains('needs-auth'), false);
    assert.strictEqual(row.querySelector('.plugin-auth-status').textContent, '使用服务端 Token');
    let authButton = row.querySelector('[data-plugin-action="authorize"]');
    assert.ok(authButton);
    assert.strictEqual(authButton.textContent, '设置 Token');
    assert.ok(authButton.classList.contains('is-optional'));

    row.querySelector('[data-plugin-action="show-tools"]').click();
    const toolsNotice = document.getElementById('pluginToolsNotice');
    assert.strictEqual(toolsNotice.hidden, true, 'client-first tool view must not ask for a Token inline');
    assert.strictEqual(document.querySelector('#pluginToolsView [data-plugin-action="authorize"]'), null);
    assert.strictEqual(document.querySelector('#pluginToolsView .plugin-auth-btn'), null);
    const toolInput = document.querySelector('#pluginToolList input[type="checkbox"]');
    assert.strictEqual(toolInput.disabled, false);
    assert.strictEqual(toolInput.checked, true);
    document.getElementById('pluginPanelClose').click();

    promptValue = 'user-token';
    authButton = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-first-one"] [data-plugin-action="authorize"]');
    authButton.click();
    assert.strictEqual(state.clientTokens['mcp-client-first-one'], 'user-token');
    row = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-first-one"]');
    assert.strictEqual(row.querySelector('.plugin-auth-status').textContent, '已设置用户 Token');
    assert.strictEqual(row.querySelector('[data-plugin-action="authorize"]').textContent, '更新 Token');
    assert.match(document.getElementById('pluginNotice').textContent, /将优先使用用户 Token/);
    assert.deepStrictEqual(workflow.selectedToolIds(), ['client-first-one:profile']);

    promptValue = '';
    row.querySelector('[data-plugin-action="authorize"]').click();
    assert.strictEqual(state.clientTokens['mcp-client-first-one'], undefined);
    row = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-first-one"]');
    assert.strictEqual(row.querySelector('.plugin-auth-status').textContent, '使用服务端 Token');
    assert.match(document.getElementById('pluginNotice').textContent, /改用服务端 Token/);
    assert.deepStrictEqual(workflow.selectedToolIds(), ['client-first-one:profile'],
      'clearing a user token must restore server fallback without dropping tool selection');
  } finally {
    dom.window.close();
  }
}

async function testPluginDefaultsEnableMcpAndSelectAllTools() {
  const fixture = createPluginWorkflowFixture([], PANEL_PLUGINS);
  const { dom, document, state, workflow } = fixture;
  try {
    for (let attempt = 0; attempt < 50 && workflow.selectedToolIds().length === 0; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    assert.deepStrictEqual(workflow.selectedToolIds(), ['server-one:search'], 'panel initialization must preload every safe default-selected tool');
    assert.strictEqual(state.selectionStored, false, 'default selection must remain unset until the user saves or changes it');

    await workflow.runPluginChat({ model: 'chat-model' });
    assert.deepStrictEqual(state.lastRunOptions.pluginToolIds, ['server-one:search'], 'safe default tools must be passed to plugin jobs without opening the panel');

    document.getElementById('mcpConfigBtn').click();
    const switches = [...document.querySelectorAll('#pluginList input[role="switch"]')];
    assert.strictEqual(switches.length, 2);
    assert.ok(switches.every(input => input.checked), 'all MCP connections must be enabled by default');

    const serverSwitch = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-server-one"] input[role="switch"]');
    serverSwitch.checked = false;
    serverSwitch.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.strictEqual(state.selectionStored, false, 'disabling an MCP must not freeze the default selection as an explicit preference');
    assert.deepStrictEqual(workflow.selectedToolIds(), []);
    const reenabledSwitch = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-server-one"] input[role="switch"]');
    assert.strictEqual(reenabledSwitch.checked, false);
    reenabledSwitch.checked = true;
    reenabledSwitch.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.strictEqual(state.selectionStored, false);
    assert.deepStrictEqual(workflow.selectedToolIds(), ['server-one:search'], 're-enabling a default MCP must restore all safe default-selected tools');
    assert.strictEqual(document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-server-one"] input[role="switch"]').checked, true);

    const clientRow = document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-client-one"]');
    clientRow.querySelector('[data-plugin-action="authorize"]').click();
    assert.deepStrictEqual(
      workflow.selectedToolIds(),
      ['server-one:search', 'client-one:secure'],
      'authorizing a default client MCP must add its non-destructive tools to the effective selection',
    );

    clientRow.querySelector('[data-plugin-action="show-tools"]').click();
    const clientToolInput = document.querySelector('#pluginToolList input[type="checkbox"]');
    assert.strictEqual(clientToolInput.checked, true);
    document.getElementById('pluginPanelClose').click();
    document.getElementById('pluginPanelSave').click();
    assert.strictEqual(state.selectionStored, true);
    assert.deepStrictEqual(state.selected, ['server-one:search', 'client-one:secure']);

    const cleared = createPluginWorkflowFixture([], PANEL_PLUGINS, { selectionStored: true });
    try {
      await cleared.workflow.loadPlugins();
      assert.deepStrictEqual(cleared.workflow.selectedToolIds(), [], 'an explicit empty selection must remain empty');
    } finally {
      cleared.dom.window.close();
    }
  } finally {
    dom.window.close();
  }
}

async function testPluginDefaultSelectionExceedsLegacyLimitAndServerResolvesAllTools() {
  const remoteTools = Array.from({ length: 40 }, (_, index) => ({
    name: `tool_${String(index + 1).padStart(2, '0')}`,
    description: `只读工具 ${index + 1}`,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
  }));
  remoteTools.push({
    name: 'write_tool',
    description: '写入工具',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false },
  });
  const panelPlugin = {
    id: 'bulk',
    type: 'mcp',
    label: '批量 MCP',
    enabled: true,
    availability: 'ready',
    authType: 'server',
    connectionId: 'mcp-bulk',
    connectionLabel: '批量 MCP',
    tools: pluginContract.normalizeMcpToolList(remoteTools).map(tool => ({ ...tool })),
  };
  const fixture = createPluginWorkflowFixture([], [panelPlugin]);
  try {
    await fixture.workflow.loadPlugins();
    const selected = fixture.workflow.selectedToolIds();
    assert.strictEqual(selected.length, 41, 'default select-all must not truncate or exclude write tools');
    assert.ok(selected.includes('bulk:write_tool'), 'write tools must be part of default select-all');
    assert.strictEqual(fixture.state.selectionStored, false);

    await fixture.workflow.runPluginChat({ model: 'chat-model' });
    assert.strictEqual(fixture.state.lastRunOptions.pluginToolIds.length, 41);
    assert.deepStrictEqual(fixture.state.lastRunOptions.pluginToolIds, selected);

    const storage = new Map();
    const storageApi = {
      getItem: key => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    };
    const saved = pluginService.saveSelectedToolIds(selected, storageApi);
    assert.strictEqual(saved.length, 41, 'browser preference storage must keep every selected tool');
    assert.strictEqual(JSON.parse(storage.get(pluginService.SELECTED_TOOLS_KEY)).length, 41);

    const calls = [];
    const serverService = createPluginService({
      initialConfig: {
        mcpServers: {
          bulk: {
            type: 'http',
            url: 'https://mcp.example.com/bulk',
            headers: {},
          },
        },
      },
      assertUrl: async () => true,
      discoveryTtlMs: 0,
      fetchImpl: createMcpFetch(calls, remoteTools),
    });
    await serverService.ensureTools();
    const resolved = serverService.resolveSelectedTools(selected);
    assert.strictEqual(resolved.length, 41, 'server tool resolution must accept the full select-all selection');
    assert.deepStrictEqual(resolved.map(item => item.toolId), selected);
  } finally {
    fixture.dom.window.close();
  }
}

async function testPluginDefaultSelectionWaitsForPreload() {
  let resolvePlugins;
  const pluginsPromise = new Promise(resolve => { resolvePlugins = resolve; });
  const fixture = createPluginWorkflowFixture([], PANEL_PLUGINS, {
    listPlugins: () => pluginsPromise,
  });
  try {
    assert.deepStrictEqual(fixture.workflow.selectedToolIds(), [], 'default selection is unknown before tool discovery completes');
    let settled = false;
    const ready = fixture.workflow.ensureLoaded().then(result => {
      settled = true;
      return result;
    });
    await Promise.resolve();
    assert.strictEqual(settled, false, 'ensureLoaded must wait for the in-flight plugin discovery request');

    resolvePlugins(PANEL_PLUGINS.map(plugin => ({
      ...plugin,
      tools: plugin.tools.map(tool => ({ ...tool })),
    })));
    await ready;
    assert.deepStrictEqual(fixture.workflow.selectedToolIds(), ['server-one:search']);
  } finally {
    fixture.dom.window.close();
  }
}

async function testPluginWorkflowRegistryExposesLoadedInstance() {
  const html = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' });
  try {
    dom.window.fetch = async url => {
      assert.strictEqual(String(url), '/api/plugins');
      return {
        ok: true,
        status: 200,
        json: async () => ({ plugins: PANEL_PLUGINS }),
      };
    };
    for (const file of [
      '../../client/runtime/module-registry.js',
      '../../client/services/plugin-service.js',
      '../../client/features/plugins/workflow.js',
    ]) {
      dom.window.eval(fs.readFileSync(path.join(__dirname, file), 'utf8'));
    }
    const registry = dom.window[Symbol.for('chatui.module-registry.v1')];
    const workflow = registry?.get?.('pluginWorkflow');
    assert.strictEqual(typeof workflow?.selectedToolIds, 'function', 'chat workflow must resolve the plugin workflow instance, not its factory');
    assert.strictEqual(typeof workflow?.ensureLoaded, 'function');
    assert.strictEqual(typeof workflow?.runPluginChat, 'function');
    assert.strictEqual(typeof workflow?.webSearchEnabled, 'function');
    assert.strictEqual(typeof workflow?.setWebSearchEnabled, 'function');
    assert.strictEqual(workflow.webSearchEnabled(), true, 'the registered workflow must expose the default-on global search tool');
    assert.strictEqual(typeof workflow?.isMcpEnabled, 'undefined');
    assert.strictEqual(typeof workflow?.setMcpEnabled, 'undefined');

    await workflow.ensureLoaded();
    assert.deepStrictEqual([...workflow.selectedToolIds()], ['server-one:search']);
    assert.ok(dom.window.document.getElementById('mcpConfigBtn').classList.contains('has-tools'));
  } finally {
    dom.window.close();
  }
}

function testCommonJsPluginWorkflowImportDoesNotRegisterBrowserInstance() {
  const context = vm.createContext({ module: { exports: {} }, console });
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, '../../client/runtime/module-registry.js'), 'utf8'),
    context,
    { filename: 'module-registry.js' },
  );
  context.module = { exports: {} };
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, '../../client/features/plugins/workflow.js'), 'utf8'),
    context,
    { filename: 'plugin-workflow.js' },
  );
  const registry = context[Symbol.for('chatui.module-registry.v1')];
  const moduleRegistry = registry?.get?.('moduleRegistry');
  assert.strictEqual(typeof context.module.exports.createPluginWorkflow, 'function');
  assert.strictEqual(
    moduleRegistry?.resolve?.('pluginWorkflow'),
    null,
    'CommonJS imports must not register a live browser plugin workflow globally',
  );
}

async function testManagedPluginChatRejectsResponsesTransportBeforeJobCreation() {
  const principalService = createRequestPrincipalService({ secret: 'a'.repeat(32) });
  const principal = principalService.attach({}, {});
  const handlers = createChatJobHandlers({
    chatJobs: new JobStore('chat'),
    notifyJob: () => {},
    pluginService: {
      chatTools: () => [{ type: 'function', function: { name: 'get_weather' } }],
      resolveSelectedTools: () => [{ plugin: { id: 'weather' }, tool: { name: 'get_weather' } }],
    },
  });
  const res = {
    status: null,
    headers: {},
    body: '',
    writeHead(status, headers = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = String(body || ''); },
  };
  const body = {
    jobId: 'chatjob-plugin-responses',
    baseUrl: 'https://model.example.com/v1',
    apiKey: 'model-key',
    api: 'responses',
    payload: { model: 'chat-model', input: [{ role: 'user', content: '上海天气' }], stream: false },
    pluginToolIds: ['weather:get_weather'],
    requestPurpose: 'final_execution',
    dispatchContract: makeDispatchContract({ operation: 'plain_chat', prompt: '上海天气' }),
    bindingEvidence: [],
  };
  const req = Readable.from([JSON.stringify(body)]);
  req.url = '/api/chat-jobs';
  req.method = 'POST';
  req.headers = {};
  req.authPrincipal = principal;

  await handlers.startChatJob(req, res);
  assert.strictEqual(res.status, 400);
  assert.deepStrictEqual(JSON.parse(res.body), {
    error: {
      message: '当前模型接口不支持插件调用，请使用 Chat Completions 兼容模型',
      code: 'PLUGIN_TRANSPORT_UNSUPPORTED',
    },
  });
}

function testChatWorkflowBundlesPluginModulesAndUsesPluginBranchOnlyAfterSelection() {
  const html = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
  const workflow = fs.readFileSync(path.join(__dirname, '../../client/app/chat-workflow.js'), 'utf8');
  assert.ok(html.includes('client/services/plugin-service.js'));
  assert.ok(html.includes('client/features/plugins/workflow.js'));
  const selectionIndex = workflow.indexOf("pluginWorkflow?.selectedToolIds?.().length>0");
  const readyIndex = workflow.indexOf('await pluginWorkflow.ensureLoaded()');
  assert.ok(selectionIndex >= 0, 'chat workflow must branch to plugin jobs only when effective tools are selected');
  assert.ok(readyIndex >= 0 && readyIndex < selectionIndex,
    'chat workflow must await plugin preload before deciding whether default-selected tools are available');
}

function createTrackingCache() {
  const store = new Map();
  const calls = [];
  return {
    enabled: true,
    store,
    calls,
    async getJson(key) {
      calls.push(['get', key]);
      const raw = store.get(key);
      return raw === undefined ? null : JSON.parse(raw);
    },
    async setJson(key, value, ttl) {
      calls.push(['set', key, ttl]);
      store.set(key, JSON.stringify(value));
      return true;
    },
    async delete(key) {
      calls.push(['delete', key]);
      store.delete(key);
      return true;
    },
  };
}

async function testMcpBusinessMetadataUsesLocalL1Cache() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-routing-l1-'));
  const filePath = path.join(directory, 'plugins.json');
  const config = {
    mcpServers: {
      authinex: {
        type: 'http',
        label: 'AuthineX',
        businessDescription: '<p>查询<strong>工单进度</strong></p><p>并创建工单</p>',
        usageInstructions: '<p>使用规范：<strong>委派后结束</strong>。</p>',
        url: 'https://secret-mcp.example.com/authinex',
        headers: { Authorization: 'Bearer server-secret-token' },
      },
      disabled: {
        type: 'http',
        label: '停用服务',
        businessScope: '停用范围',
        businessDescription: '不应进入路由缓存',
        url: 'https://disabled.example.com/mcp',
        authMode: 'none',
        enabled: false,
      },
    },
  };
  const cache = createTrackingCache();
  try {
    fs.writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    const service = createPluginService({
      configPath: filePath,
      cache,
      discoveryTtlMs: 0,
      routingMetadataLocalTtlMs: 60000,
    });

    const first = service.routingMetadata();
    assert.deepStrictEqual(first.map(item => item.id), ['authinex']);
    assert.strictEqual(first[0].businessDescription, '<p>查询<strong>工单进度</strong></p><p>并创建工单</p>');
    assert.strictEqual(first[0].businessDescriptionText, '查询工单进度\n并创建工单');
    assert.strictEqual(first[0].usageInstructions, '<p>使用规范：<strong>委派后结束</strong>。</p>');
    assert.strictEqual(first[0].usageInstructionsText, '使用规范：委派后结束。');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(first[0], 'businessScope'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(first[0], 'businessScopeText'), false);
    assert.ok(!JSON.stringify(first).includes('secret-mcp.example.com'));
    assert.ok(!JSON.stringify(first).includes('server-secret-token'));
    assert.deepStrictEqual(cache.calls, [], 'routing metadata L1 cache must not read or write Redis');
    assert.ok(!cache.store.has('chatui:plugins:routing-metadata:v1'));
    assert.ok(!cache.store.has('chatui:plugins:routing-metadata:v2'));
    const publicRoutingView = service.publicPlugins()[0];
    assert.strictEqual(Object.prototype.hasOwnProperty.call(publicRoutingView, 'businessScope'), false,
      'public plugin view must not expose legacy business scope');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(publicRoutingView, 'businessDescription'), false,
      'public plugin view must not expose internal routing business description');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(publicRoutingView, 'businessDescriptionText'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(publicRoutingView, 'usageInstructions'), false);

    const mutated = service.routingMetadata();
    mutated[0].businessDescription = '调用方修改';
    assert.strictEqual(service.routingMetadata()[0].businessDescription, '<p>查询<strong>工单进度</strong></p><p>并创建工单</p>',
      'L1 cache must return isolated copies so callers cannot poison cached metadata');
    assert.deepStrictEqual(cache.calls, [], 'repeated L1 reads must stay in process memory');

    await service.saveMcpServers([{
      id: 'authinex',
      label: 'AuthineX',
      businessScope: '工单管理\r\n项目管理\r\n审批管理',
      businessDescription: '<p onclick="x">查询工单、创建工单并查看<em>审批流</em></p><script>alert(1)</script>',
      usageInstructions: '<p>使用规范：<strong>保存后生效</strong>。</p>',
      url: 'https://secret-mcp.example.com/authinex',
      authMode: 'server',
      enabled: true,
      token: '',
    }]);
    const saved = JSON.parse(fs.readFileSync(filePath, 'utf8')).mcpServers.authinex;
    assert.strictEqual(Object.prototype.hasOwnProperty.call(saved, 'businessScope'), false,
      'admin save must write only the canonical businessDescription field');
    assert.strictEqual(saved.businessDescription, '工单管理\n项目管理\n审批管理<br><p>查询工单、创建工单并查看<em>审批流</em></p>');
    assert.strictEqual(saved.usageInstructions, '<p>使用规范：<strong>保存后生效</strong>。</p>');
    const afterSave = service.routingMetadata();
    assert.strictEqual(afterSave[0].businessDescription, saved.businessDescription);
    assert.strictEqual(afterSave[0].businessDescriptionText, '工单管理\n项目管理\n审批管理\n查询工单、创建工单并查看审批流');
    assert.strictEqual(afterSave[0].usageInstructions, saved.usageInstructions);
    assert.strictEqual(afterSave[0].usageInstructionsText, '使用规范：保存后生效。');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(afterSave[0], 'businessScope'), false);
    assert.ok(!cache.store.has('chatui:plugins:routing-metadata:v1'), 'admin save must keep routing metadata out of Redis');
    assert.ok(!cache.store.has('chatui:plugins:routing-metadata:v2'), 'admin save must keep routing metadata out of Redis');

    await service.saveMcpServers([{
      id: 'authinex',
      url: 'https://secret-mcp.example.com/authinex',
      authMode: 'server',
      enabled: true,
      token: '',
    }]);
    const preserved = JSON.parse(fs.readFileSync(filePath, 'utf8')).mcpServers.authinex;
    assert.strictEqual(Object.prototype.hasOwnProperty.call(preserved, 'businessScope'), false);
    assert.strictEqual(preserved.businessDescription, saved.businessDescription,
      'omitted businessDescription must preserve existing metadata');
    assert.strictEqual(preserved.usageInstructions, saved.usageInstructions,
      'omitted usageInstructions must preserve existing host usage rules');

    const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    delete onDisk.mcpServers.authinex.businessDescription;
    onDisk.mcpServers.authinex.businessScope = '外部文件修改\n第二行';
    fs.writeFileSync(filePath, `${JSON.stringify(onDisk, null, 2)}\n`, 'utf8');
    assert.strictEqual(service.routingMetadata()[0].businessDescription, saved.businessDescription,
      'L1 cache must serve the last loaded catalog without rereading the source');
    service.reload();
    const reloaded = service.routingMetadata()[0];
    assert.strictEqual(reloaded.businessDescription, '外部文件修改\n第二行',
      'reload must invalidate L1 and migrate legacy businessScope from the source');
    assert.strictEqual(reloaded.businessDescriptionText, '外部文件修改\n第二行');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(reloaded, 'businessScope'), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
function testMcpConfigSupportsSixtyFourServersAndKeepsHeaderLimit() {
  const servers = count => Object.fromEntries(Array.from({ length: count }, (_, index) => {
    const suffix = String(index + 1).padStart(2, '0');
    return ['svc_' + suffix, {
      type: 'http',
      url: 'https://svc-' + suffix + '.example.com/mcp',
      authMode: 'none',
    }];
  }));
  assert.strictEqual(pluginContract.MAX_MCP_SERVERS, 64);
  assert.strictEqual(pluginContract.normalizePluginConfig({ mcpServers: servers(50) }).plugins.length, 50);
  assert.strictEqual(pluginContract.normalizePluginConfig({ mcpServers: servers(64) }).plugins.length, 64);
  assert.strictEqual(pluginContract.normalizePluginConfig({ mcpServers: servers(65) }), null);
  const headers = Object.fromEntries(Array.from({ length: 17 }, (_, index) => ['X-Test-' + index, '1']));
  assert.strictEqual(
    pluginContract.normalizePluginConfig({
      mcpServers: {
        headers: { type: 'http', url: 'https://headers.example.com/mcp', authMode: 'none', headers },
      },
    }),
    null,
    'request header limit must remain 16 while MCP server capacity grows to 64',
  );
}

async function testMcpDiscoveryFollowsNextCursorWithoutTruncatingTools() {
  const remoteTools = Array.from({ length: 300 }, (_, index) => ({
    name: 'tool_' + String(index + 1).padStart(3, '0'),
    description: '工具 ' + (index + 1),
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
  }));
  const pages = {
    '': { tools: remoteTools.slice(0, 150), nextCursor: 'page-2' },
    'page-2': { tools: remoteTools.slice(150), nextCursor: '' },
  };
  const calls = [];
  const service = createPluginService({
    initialConfig: {
      mcpServers: {
        bulk: { type: 'http', url: 'https://bulk.example.com/mcp', authMode: 'none' },
      },
    },
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl: createPagedMcpFetch(calls, pages),
  });
  await service.ensureTools();
  const plugin = service.publicPlugins()[0];
  assert.strictEqual(plugin.tools.length, 300, 'MCP discovery must keep every tool across nextCursor pages');
  assert.strictEqual(
    service.resolveSelectedTools(remoteTools.map(tool => 'bulk:' + tool.name)).length,
    300,
    'server selection must resolve tools beyond the old 128/2048 limits',
  );
  const listCalls = calls.filter(call => call.method === 'tools/list');
  assert.deepStrictEqual(listCalls.map(call => call.params), [{}, { cursor: 'page-2' }]);
}

async function testMcpDiscoveryStopsOnRepeatedNextCursor() {
  const tool = name => ({
    name,
    description: name,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  });
  const pages = {
    '': { tools: [tool('first_tool')], nextCursor: 'repeat' },
    repeat: { tools: [tool('second_tool')], nextCursor: 'repeat' },
  };
  const calls = [];
  const service = createPluginService({
    initialConfig: {
      mcpServers: {
        loop: { type: 'http', url: 'https://loop.example.com/mcp', authMode: 'none' },
      },
    },
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl: createPagedMcpFetch(calls, pages),
  });
  await service.ensureTools();
  const plugin = service.publicPlugins()[0];
  assert.strictEqual(plugin.availability, 'unavailable', 'a repeated nextCursor must mark the catalog unavailable');
  assert.strictEqual(plugin.tools.length, 0, 'a failed discovery must not cache or expose a partial catalog');
  const listCalls = calls.filter(call => call.method === 'tools/list');
  assert.strictEqual(listCalls.length, 2, 'a repeated nextCursor must terminate discovery');
  assert.deepStrictEqual(listCalls.map(call => call.params), [{}, { cursor: 'repeat' }]);
}

async function testMcpResponseRejectsJsonRpcErrorsMissingResultAndEmptyContent() {
  const calls = [];
  const createService = toolsListPayload => {
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.method);
      if (body.method === 'initialize') {
        return jsonResponse(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } },
          { 'Mcp-Session-Id': 'session-1' },
        );
      }
      if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
      if (body.method === 'tools/list') return jsonResponse(toolsListPayload(body));
      if (body.method === 'tools/call') {
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: '' }] } });
      }
      return new Response('', { status: 202 });
    };
    return createPluginService({
      initialConfig: {
        mcpServers: {
          authinex: { type: 'http', url: 'https://mcp.example.com/authinex', authMode: 'none' },
        },
      },
      assertUrl: async () => true,
      discoveryTtlMs: 0,
      fetchImpl,
    });
  };

  const validService = createService(body => ({ jsonrpc: '2.0', id: body.id, result: { tools: DISCOVERED_TOOLS } }));
  await validService.ensureTools();
  assert.strictEqual(validService.publicPlugins()[0].availability, 'ready');
  await assert.rejects(
    () => validService.callTool('authinex:search_kb', { query: 'x' }),
    error => error.code === 'MCP_RESPONSE_INVALID',
    'empty MCP text content must fail instead of succeeding',
  );

  const errorService = createService(body => ({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'boom' } }));
  await errorService.ensureTools();
  assert.strictEqual(errorService.publicPlugins()[0].availability, 'unavailable');
  assert.strictEqual(errorService.publicPlugins()[0].tools.length, 0, 'JSON-RPC errors must not leave a partial catalog');

  const missingResultService = createService(body => ({ jsonrpc: '2.0', id: body.id }));
  await missingResultService.ensureTools();
  assert.strictEqual(missingResultService.publicPlugins()[0].availability, 'unavailable');
  assert.strictEqual(missingResultService.publicPlugins()[0].tools.length, 0, 'missing JSON-RPC result must fail closed');

  const mismatchedIdService = createService(body => ({
    jsonrpc: '2.0',
    id: `${body.id}-other`,
    result: { tools: DISCOVERED_TOOLS },
  }));
  await mismatchedIdService.ensureTools();
  assert.strictEqual(mismatchedIdService.publicPlugins()[0].availability, 'unavailable');
  assert.strictEqual(
    mismatchedIdService.publicPlugins()[0].tools.length,
    0,
    'a JSON-RPC response whose id does not match the request must fail closed',
  );
}

async function testMcpToolCallPreservesSafeUpstreamFailureDiagnostic() {
  const createDiagnosticService = toolCallResponse => createPluginService({
    initialConfig: {
      mcpServers: {
        authinex: { type: 'http', url: 'https://mcp.example.com/authinex', authMode: 'none' },
      },
    },
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'initialize') {
        return jsonResponse(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } },
          { 'Mcp-Session-Id': 'session-diagnostic' },
        );
      }
      if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
      if (body.method === 'tools/list') {
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { tools: DISCOVERED_TOOLS } });
      }
      if (body.method === 'tools/call') return toolCallResponse(body);
      return new Response('', { status: 202 });
    },
  });

  const httpService = createDiagnosticService(() => new Response(JSON.stringify({
    error: {
      code: 'E_PMO',
      message: 'database unavailable Bearer abcdefghijklmnop api_key=secret-value',
    },
  }), { status: 503, headers: { 'Content-Type': 'application/json' } }));
  await httpService.ensureTools();
  await assert.rejects(
    () => httpService.callTool('authinex:search_kb', { query: 'x' }),
    error => {
      assert.strictEqual(error.code, 'MCP_HTTP_ERROR');
      assert.strictEqual(error.statusCode, 502);
      assert.strictEqual(error.upstreamStatus, 503);
      assert.strictEqual(error.upstreamCode, 'E_PMO');
      assert.match(error.upstreamMessage, /database unavailable/);
      assert.match(error.upstreamMessage, /\[redacted\]/);
      assert.ok(!error.upstreamMessage.includes('abcdefghijklmnop'));
      assert.ok(!error.upstreamMessage.includes('secret-value'));
      return true;
    },
  );

  const rpcService = createDiagnosticService(body => jsonResponse({
    jsonrpc: '2.0',
    id: body.id,
    error: { code: -32001, message: 'query failed token=top-secret' },
  }));
  await rpcService.ensureTools();
  await assert.rejects(
    () => rpcService.callTool('authinex:search_kb', { query: 'x' }),
    error => {
      assert.strictEqual(error.code, 'MCP_TOOL_ERROR');
      assert.strictEqual(error.upstreamCode, '-32001');
      assert.match(error.upstreamMessage, /query failed/);
      assert.match(error.upstreamMessage, /\[redacted\]/);
      assert.ok(!error.upstreamMessage.includes('top-secret'));
      return true;
    },
  );

  const toolErrorService = createDiagnosticService(body => jsonResponse({
    jsonrpc: '2.0',
    id: body.id,
    result: {
      isError: true,
      content: [{ type: 'text', text: 'permission denied token=top-secret' }],
    },
  }));
  await toolErrorService.ensureTools();
  await assert.rejects(
    () => toolErrorService.callTool('authinex:search_kb', { query: 'x' }),
    error => {
      assert.strictEqual(error.code, 'MCP_TOOL_ERROR');
      assert.match(error.upstreamMessage, /permission denied/);
      assert.match(error.upstreamMessage, /\[redacted\]/);
      assert.ok(!error.upstreamMessage.includes('top-secret'));
      return true;
    },
  );
}

async function testMcpAcceptsStreamableHttpSseResponses() {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    assert.strictEqual(init.headers.Accept, 'application/json, text/event-stream');
    const body = JSON.parse(init.body);
    calls.push(body.method);
    if (body.method === 'initialize') {
      return jsonResponse(
        { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } },
        { 'Mcp-Session-Id': 'session-sse' },
      );
    }
    if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
    const progress = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 50 } })}\n\n`;
    if (body.method === 'tools/list') {
      const result = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: DISCOVERED_TOOLS } })}\n\n`;
      return new Response(progress + result, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (body.method === 'tools/call') {
      const result = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: '流式 MCP 最终结果' }] } })}\n\n`;
      return new Response(progress + result, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return new Response('', { status: 202 });
  };
  const service = createPluginService({
    initialConfig: MCP_SERVER_CONFIG,
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl,
  });
  await service.ensureTools();
  assert.strictEqual(service.publicPlugins()[0].availability, 'ready');
  const result = await service.callTool('authinex:search_kb', { query: 'x' });
  assert.strictEqual(result.content, '流式 MCP 最终结果', 'SSE progress notifications must not hide the final JSON-RPC result');
  assert.deepStrictEqual(calls, ['initialize', 'notifications/initialized', 'tools/list', 'initialize', 'notifications/initialized', 'tools/call']);
}


async function testMcpStreamableHttpResolvesSseResponseBeforeStreamClose() {
  let openController = null;
  let canceled = 0;
  const encoder = new TextEncoder();
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === 'initialize') {
      return jsonResponse(
        { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } },
        { 'Mcp-Session-Id': 'session-open-sse' },
      );
    }
    if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
    if (body.method === 'tools/list') {
      const progress = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 50 } })}\n\n`;
      const result = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: DISCOVERED_TOOLS } })}\n\n`;
      const cut = Math.max(1, Math.floor(result.length / 2));
      const stream = new ReadableStream({
        start(controller) {
          openController = controller;
          controller.enqueue(encoder.encode(progress));
          controller.enqueue(encoder.encode(result.slice(0, cut)));
          controller.enqueue(encoder.encode(result.slice(cut)));
        },
        cancel() {
          canceled += 1;
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return new Response('', { status: 202 });
  };
  const service = createPluginService({
    initialConfig: MCP_SERVER_CONFIG,
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    timeoutMs: 5000,
    fetchImpl,
  });
  let timer = null;
  try {
    await Promise.race([
      service.ensureTools(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('MCP SSE reader waited for the stream to close')), 1000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    try { openController?.close(); } catch {}
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(service.publicPlugins()[0].availability, 'ready');
  assert.strictEqual(canceled, 1, 'the MCP client must cancel an open SSE stream once the matching JSON-RPC result arrives');
}

async function testPluginPreferencesScaleWithMcpLimitAndKeepAllSelectedTools() {
  const selected = Array.from({ length: 2100 }, (_, index) => 'bulk:tool_' + String(index + 1).padStart(4, '0'));
  const storage = createMemoryStorage();
  assert.strictEqual(pluginService.saveSelectedToolIds(selected, storage).length, 2100);
  assert.strictEqual(pluginService.selectedToolIds(storage).length, 2100, 'localStorage preference must not truncate selected tools');

  const enabled = Array.from({ length: 50 }, (_, index) => 'svc_' + String(index + 1).padStart(2, '0'));
  assert.deepStrictEqual(pluginService.saveEnabledPluginIds(enabled, storage), enabled);
  assert.deepStrictEqual(pluginService.enabledPluginIds(storage), enabled);

  const tokenStorage = createMemoryStorage();
  for (let index = 0; index < 50; index += 1) {
    const connectionId = 'mcp-svc_' + String(index + 1).padStart(2, '0');
    pluginService.saveClientToken(connectionId, 'token-' + (index + 1), tokenStorage);
  }
  assert.strictEqual(Object.keys(pluginService.clientTokens(tokenStorage)).length, 50);

  const tokens = Object.fromEntries(Array.from({ length: 50 }, (_, index) => {
    const connectionId = 'mcp-svc_' + String(index + 1).padStart(2, '0');
    return [connectionId, 'token-' + (index + 1)];
  }));
  const remoteTools = Array.from({ length: 2100 }, (_, index) => ({
    name: 'tool_' + String(index + 1).padStart(4, '0'),
    description: '',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  }));
  const service = createPluginService({
    initialConfig: {
      mcpServers: {
        bulk: { type: 'http', url: 'https://bulk.example.com/mcp', authMode: 'none' },
      },
    },
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl: createMcpFetch([], remoteTools),
  });
  assert.strictEqual(Object.keys(service.normalizeClientTokens(tokens)).length, 50);
  await service.ensureTools();
  assert.strictEqual(service.publicPlugins()[0].tools.length, 2100);
  assert.strictEqual(
    service.resolveSelectedTools(selected).length,
    2100,
    'server selected-tool resolution must keep selections beyond 2048',
  );
}


function testMcpToolsDefaultEnabledNormalizeAndPublicView() {
  const normalized = pluginContract.normalizePluginConfig({
    mcpServers: {
      authinex: {
        type: 'http',
        url: 'https://mcp.example.com/authinex',
        authMode: 'none',
        toolsDefaultEnabled: false,
      },
    },
  });
  assert.ok(normalized);
  assert.strictEqual(normalized.plugins[0].toolsDefaultEnabled, false);

  const legacy = pluginContract.normalizePluginConfig({
    mcpServers: {
      authinex: { type: 'http', url: 'https://mcp.example.com/authinex', authMode: 'none' },
    },
  });
  assert.strictEqual(legacy.plugins[0].toolsDefaultEnabled, true, 'legacy configs must default to tools enabled');

  const explicitTrue = pluginContract.normalizePluginConfig({
    mcpServers: {
      authinex: {
        type: 'http',
        url: 'https://mcp.example.com/authinex',
        authMode: 'none',
        toolsDefaultEnabled: true,
      },
    },
  });
  assert.strictEqual(explicitTrue.plugins[0].toolsDefaultEnabled, true);

  for (const invalid of ['false', 0, 1, null, {}, []]) {
    assert.strictEqual(pluginContract.normalizePluginConfig({
      mcpServers: {
        authinex: {
          type: 'http',
          url: 'https://mcp.example.com/authinex',
          authMode: 'none',
          toolsDefaultEnabled: invalid,
        },
      },
    }), null, 'invalid toolsDefaultEnabled must fail closed: ' + JSON.stringify(invalid));
  }

  const tools = pluginContract.normalizeMcpToolList(DISCOVERED_TOOLS);
  const view = pluginContract.publicPlugin({ ...normalized.plugins[0], tools });
  assert.ok(view.tools.every(tool => tool.defaultEnabled === false));
  assert.strictEqual(Object.prototype.hasOwnProperty.call(view, 'toolsDefaultEnabled'), false,
    'public plugin view must expose only derived per-tool defaultEnabled, not the service switch');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(view, 'defaultDisabledTools'), false);

  const legacyView = pluginContract.publicPlugin({ ...legacy.plugins[0], tools });
  assert.strictEqual(legacyView.tools.find(tool => tool.name === 'search_kb').defaultEnabled, true);
  assert.strictEqual(
    legacyView.tools.find(tool => tool.name === 'create_ticket').defaultEnabled,
    false,
    'destructive tools must stay opt-in even when toolsDefaultEnabled is true',
  );
}

async function testDisabledMcpServerIsHiddenAndUncallableWhileToolDefaultIsIndependent() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-mcp-enabled-boundary-'));
  const filePath = path.join(directory, 'plugins.json');
  fs.writeFileSync(filePath, JSON.stringify({
    mcpServers: {
      active: {
        type: 'http',
        label: 'Active',
        url: 'https://active.example.com/mcp',
        headers: { Authorization: 'Bearer active-server-token' },
        enabled: true,
        toolsDefaultEnabled: false,
      },
      hidden: {
        type: 'http',
        label: 'Hidden',
        url: 'https://hidden.example.com/mcp',
        authMode: 'none',
        enabled: false,
        toolsDefaultEnabled: true,
      },
    },
  }, null, 2) + '\n', 'utf8');
  const calls = [];
  const service = createPluginService({
    configPath: filePath,
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl: createMcpFetch(calls),
  });
  try {
    const admin = service.adminServers();
    const activeAdmin = admin.find(item => item.id === 'active');
    const hiddenAdmin = admin.find(item => item.id === 'hidden');
    assert.strictEqual(admin.length, 2, 'admins must still see disabled servers in order to manage them');
    assert.strictEqual(activeAdmin.enabled, true);
    assert.strictEqual(activeAdmin.toolsDefaultEnabled, false);
    assert.strictEqual(hiddenAdmin.enabled, false);
    assert.strictEqual(hiddenAdmin.toolsDefaultEnabled, true, 'service enabled and tool defaults must remain independent');
    assert.deepStrictEqual(service.routingMetadata().map(item => item.id), ['active']);

    const pluginView = await service.publicPluginsForDisplay();
    assert.deepStrictEqual(pluginView.map(item => item.id), ['active'], 'disabled servers must be invisible to ordinary users');
    assert.ok(pluginView[0].tools.length > 0);
    assert.ok(pluginView[0].tools.every(tool => tool.defaultEnabled === false));
    const callsAfterDiscovery = calls.length;
    assert.strictEqual(callsAfterDiscovery > 0, true);

    assert.deepStrictEqual(
      service.resolveSelectedTools(['active:create_ticket', 'hidden:search_kb']).map(item => item.toolId),
      ['active:create_ticket'],
      'disabled servers must not resolve even when a caller submits their tool ids',
    );
    await assert.rejects(
      () => service.callTool('hidden:search_kb', {}),
      error => error?.code === 'PLUGIN_TOOL_NOT_FOUND' && error?.statusCode === 404,
    );
    assert.strictEqual(calls.length, callsAfterDiscovery, 'calling a disabled server must not reach its upstream');

    const activeResult = await service.callTool('active:create_ticket', {});
    assert.strictEqual(activeResult.pluginId, 'active');
    assert.ok(calls.length > callsAfterDiscovery, 'toolsDefaultEnabled:false must not block an explicitly allowed call');

    await service.saveMcpServers([
      {
        id: 'active',
        label: 'Active',
        url: 'https://active.example.com/mcp',
        authMode: 'server',
        enabled: false,
        toolsDefaultEnabled: false,
        token: '',
      },
      {
        id: 'hidden',
        label: 'Hidden',
        url: 'https://hidden.example.com/mcp',
        authMode: 'none',
        enabled: false,
        toolsDefaultEnabled: true,
        token: '',
      },
    ]);
    const savedAdmin = service.adminServers();
    assert.strictEqual(savedAdmin.find(item => item.id === 'active').enabled, false);
    assert.strictEqual(savedAdmin.find(item => item.id === 'active').toolsDefaultEnabled, false);
    assert.strictEqual(savedAdmin.find(item => item.id === 'hidden').enabled, false);
    assert.strictEqual(savedAdmin.find(item => item.id === 'hidden').toolsDefaultEnabled, true);
    assert.deepStrictEqual(service.publicPlugins(), [], 'saving enabled:false must remove the service from the public view');

    const callsBeforeDisabledCall = calls.length;
    await assert.rejects(
      () => service.callTool('active:create_ticket', {}),
      error => error?.code === 'PLUGIN_TOOL_NOT_FOUND' && error?.statusCode === 404,
    );
    assert.strictEqual(calls.length, callsBeforeDisabledCall, 'a newly disabled service must stop serving calls immediately');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function testMcpAdminToolsDefaultEnabledPersistAndTestResults() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-mcp-tool-defaults-'));
  const filePath = path.join(directory, 'plugins.json');
  fs.writeFileSync(filePath, JSON.stringify({
    mcpServers: {
      authinex: {
        type: 'http',
        url: 'https://mcp.example.com/authinex',
        headers: { Authorization: 'Bearer server-token' },
        toolsDefaultEnabled: false,
      },
    },
  }, null, 2) + '\n', 'utf8');
  const calls = [];
  const service = createPluginService({
    configPath: filePath,
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl: createMcpFetch(calls),
  });
  try {
    assert.strictEqual(service.adminServers()[0].toolsDefaultEnabled, false);
    const published = await service.publicPluginsForDisplay();
    assert.ok(published[0].tools.every(tool => tool.defaultEnabled === false));
    assert.strictEqual(service.resolveSelectedTools(['authinex:create_ticket']).length, 1,
      'default-disabled tools must remain explicitly selectable and callable');

    const testedExisting = await service.testMcpServer({
      id: 'authinex',
      url: 'https://mcp.example.com/authinex',
      authMode: 'server',
      token: '',
    });
    assert.strictEqual(testedExisting.toolsDefaultEnabled, false);
    assert.ok(testedExisting.tools.every(tool => tool.defaultEnabled === false));

    const testedOverride = await service.testMcpServer({
      id: 'authinex',
      url: 'https://mcp.example.com/authinex',
      authMode: 'server',
      token: '',
      toolsDefaultEnabled: true,
    });
    assert.strictEqual(testedOverride.toolsDefaultEnabled, true);
    assert.strictEqual(testedOverride.tools.find(tool => tool.name === 'search_kb').defaultEnabled, true);
    assert.strictEqual(
      testedOverride.tools.find(tool => tool.name === 'create_ticket').defaultEnabled,
      false,
      'test results must keep destructive tools opt-in even when the service default is enabled',
    );

    await service.saveMcpServers([{
      id: 'authinex',
      label: 'Authinex',
      url: 'https://mcp.example.com/authinex',
      authMode: 'server',
      token: '',
    }]);
    const preserved = JSON.parse(fs.readFileSync(filePath, 'utf8')).mcpServers.authinex;
    assert.strictEqual(preserved.toolsDefaultEnabled, false, 'omitting toolsDefaultEnabled must preserve the stored value');

    await service.saveMcpServers([{
      id: 'authinex',
      label: 'Authinex',
      url: 'https://mcp.example.com/authinex',
      authMode: 'server',
      token: '',
      toolsDefaultEnabled: true,
    }]);
    const enabled = JSON.parse(fs.readFileSync(filePath, 'utf8')).mcpServers.authinex;
    assert.strictEqual(Object.prototype.hasOwnProperty.call(enabled, 'toolsDefaultEnabled'), false,
      'the default true value must be omitted from the raw config');
    assert.strictEqual(service.adminServers()[0].toolsDefaultEnabled, true);

    await service.saveMcpServers([{
      id: 'authinex',
      label: 'Authinex',
      url: 'https://mcp.example.com/authinex',
      authMode: 'server',
      token: '',
      toolsDefaultEnabled: false,
    }]);
    assert.strictEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')).mcpServers.authinex.toolsDefaultEnabled, false);

    await assert.rejects(
      () => service.saveMcpServers([{
        id: 'authinex',
        url: 'https://mcp.example.com/authinex',
        authMode: 'server',
        token: '',
        toolsDefaultEnabled: 'false',
      }]),
      error => error?.code === 'MCP_SERVER_TOOLS_DEFAULT_INVALID',
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function testPluginDefaultSelectionRespectsAdminToolDefaults() {
  const panelPlugins = [
    {
      id: 'server-one',
      type: 'mcp',
      label: '默认开启服务',
      enabled: true,
      availability: 'ready',
      authType: 'server',
      connectionId: 'mcp-server-one',
      connectionLabel: '默认开启服务',
      tools: [
        { name: 'search', description: '搜索文档', risk: 'read', requiresApproval: false, defaultEnabled: true },
      ],
    },
    {
      id: 'server-two',
      type: 'mcp',
      label: '默认关闭服务',
      enabled: true,
      availability: 'ready',
      authType: 'server',
      connectionId: 'mcp-server-two',
      connectionLabel: '默认关闭服务',
      tools: [
        { name: 'delete', description: '删除文档', risk: 'destructive', requiresApproval: false, defaultEnabled: false },
      ],
    },
  ];
  const fixture = createPluginWorkflowFixture([], panelPlugins);
  try {
    await fixture.workflow.loadPlugins();
    assert.deepStrictEqual(fixture.workflow.selectedToolIds(), ['server-one:search'],
      'tools from a service disabled by admin default must not be selected for users without an explicit preference');

    fixture.document.getElementById('mcpConfigBtn').click();
    fixture.document.querySelector('#pluginList .plugin-row[data-plugin-id="mcp-server-two"] [data-plugin-action="show-tools"]').click();
    const checkboxes = [...fixture.document.querySelectorAll('#pluginToolList input[type="checkbox"]')];
    assert.strictEqual(checkboxes[0].checked, false, 'default-disabled service tools must render unchecked');
    checkboxes[0].checked = true;
    checkboxes[0].dispatchEvent(new fixture.dom.window.Event('change', { bubbles: true }));
    fixture.document.getElementById('pluginToolsSave').click();
    assert.strictEqual(fixture.document.getElementById('pluginModal').getAttribute('aria-hidden'), 'false');
    assert.deepStrictEqual(fixture.workflow.selectedToolIds(), ['server-one:search', 'server-two:delete'],
      'users must still be able to explicitly opt into a default-disabled service tool');
  } finally {
    fixture.dom.window.close();
  }

  const explicit = createPluginWorkflowFixture(['server-one:search', 'server-two:delete'], panelPlugins);
  try {
    await explicit.workflow.loadPlugins();
    assert.deepStrictEqual(explicit.workflow.selectedToolIds(), ['server-one:search', 'server-two:delete'],
      'an existing explicit selection must not be filtered by admin defaultEnabled');
  } finally {
    explicit.dom.window.close();
  }
}

function testAgentDefaultMcpEligibilityDoesNotDependOnFrontendCatalog() {
  const fixture = createPluginWorkflowFixture([], [], {
    listPlugins: async () => [],
  });
  try {
    assert.strictEqual(fixture.workflow.shouldPrefetchForAgent(), true,
      'an empty or stale frontend catalog must not disable backend MCP discovery');
  } finally {
    fixture.dom.window.close();
  }

  const explicitEmpty = createPluginWorkflowFixture([], PANEL_PLUGINS, {
    selectionStored: true,
  });
  try {
    assert.strictEqual(explicitEmpty.workflow.shouldPrefetchForAgent(), false,
      'an explicit empty tool selection must continue to disable MCP');
  } finally {
    explicitEmpty.dom.window.close();
  }
}

async function testBackendDefaultMcpSelectionUsesSafeAuthorizedTools() {
  const toolSchema = { type: 'object', properties: {}, additionalProperties: false };
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === 'initialize') {
      return jsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-03-26', capabilities: {} },
      });
    }
    if (body.method === 'tools/list') {
      const tools = String(url).includes('/client')
        ? [{ name: 'profile', description: 'Profile', inputSchema: toolSchema, annotations: { readOnlyHint: true, destructiveHint: false } }]
        : [
            { name: 'search', description: 'Search', inputSchema: toolSchema, annotations: { readOnlyHint: true, destructiveHint: false } },
            { name: 'delete', description: 'Delete', inputSchema: toolSchema, annotations: { readOnlyHint: false, destructiveHint: true } },
          ];
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { tools } });
    }
    return new Response('', { status: 202 });
  };
  const service = createPluginService({
    initialConfig: {
      mcpServers: {
        server: {
          type: 'http',
          url: 'https://mcp.example.com/server',
          headers: { Authorization: 'Bearer server-token' },
          authMode: 'server',
        },
        client: {
          type: 'http',
          url: 'https://mcp.example.com/client',
          headers: { Authorization: 'Bearer discovery-token' },
          authMode: 'client',
        },
      },
    },
    assertUrl: async () => true,
    discoveryTtlMs: 0,
    fetchImpl,
  });
  await service.ensureTools();
  const clientPlugin = service.publicPlugins().find(plugin => plugin.id === 'client');
  assert.ok(clientPlugin?.connectionId);
  assert.deepStrictEqual(service.defaultSelectedToolIds({}), ['server:search'],
    'backend defaults must skip destructive tools and client-auth services without a user token');
  assert.deepStrictEqual(service.defaultSelectedToolIds({ [clientPlugin.connectionId]: 'user-token' }), ['server:search', 'client:profile']);
}

async function testWebSearchServerConfigPersistsSecretAndPublishesPolicy() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-web-search-config-'));
  const filePath = path.join(directory, 'plugins.json');
  try {
    const service = createPluginService({ configPath: filePath, assertUrl: async () => true });
    assert.deepStrictEqual(service.publicWebSearchConfig(), { configured: false, enabledByDefault: true });
    await assert.rejects(
      () => service.saveWebSearchConfig({
        baseUrl: 'https://search.example/v1',
        model: 'deepseek-pro',
        enabledByDefault: true,
      }),
      error => error.code === 'WEB_SEARCH_API_KEY_REQUIRED',
    );
    const saved = await service.saveWebSearchConfig({
      baseUrl: 'https://search.example/v1/',
      apiKey: 'Bearer sk-search-secret',
      model: 'deepseek-pro',
      enabledByDefault: false,
    });
    assert.deepStrictEqual(saved, {
      baseUrl: 'https://search.example/v1',
      model: 'deepseek-pro',
      enabledByDefault: false,
      hasApiKey: true,
      configured: true,
    });
    assert.strictEqual(Object.hasOwn(saved, 'apiKey'), false, 'admin config must never return the stored API key');
    assert.deepStrictEqual(service.publicWebSearchConfig(), { configured: true, enabledByDefault: false });
    assert.strictEqual(service.webSearchConfig().apiKey, 'sk-search-secret');
    let persisted = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.strictEqual(persisted.webSearch.apiKey, 'sk-search-secret');

    const kept = await service.saveWebSearchConfig({
      baseUrl: 'https://search.example/v2',
      model: 'deepseek-v4-pro',
      enabledByDefault: true,
    });
    assert.strictEqual(kept.hasApiKey, true, 'a blank API key must preserve the stored key');
    assert.strictEqual(service.webSearchConfig().apiKey, 'sk-search-secret');

    await service.saveMcpServers([{ id: 'demo', url: 'https://mcp.example.com/mcp', authMode: 'none' }]);
    persisted = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.strictEqual(persisted.webSearch.model, 'deepseek-v4-pro', 'saving MCP servers must preserve server web search config');
    assert.strictEqual(persisted.webSearch.apiKey, 'sk-search-secret');

    await assert.rejects(
      () => service.saveWebSearchConfig({
        baseUrl: 'https://search.example/v2',
        model: 'deepseek-v4-pro',
        enabledByDefault: true,
        clearApiKey: true,
      }),
      error => error.code === 'WEB_SEARCH_API_KEY_REQUIRED',
    );
    assert.strictEqual(service.adminWebSearchConfig().hasApiKey, true);
    assert.strictEqual(service.webSearchConfig().apiKey, 'sk-search-secret');
    assert.strictEqual(service.publicWebSearchConfig().configured, true);
    await assert.rejects(
      () => service.saveWebSearchConfig({
        baseUrl: 'https://search.example/v2',
        apiKey: 'sk-search-secret',
        model: '',
      }),
      error => error.code === 'WEB_SEARCH_CONFIG_INCOMPLETE',
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function testWebSearchToolPreferenceDefaultsOnAndPersistsGlobally() {
  const storage = createMemoryStorage();
  assert.strictEqual(pluginService.WEB_SEARCH_ENABLED_KEY, 'chatui.tools.web-search-enabled.v1');
  assert.strictEqual(pluginService.webSearchEnabled(storage), true, 'global web search must default on');
  pluginService.saveWebSearchEnabled(false, storage);
  assert.strictEqual(pluginService.webSearchEnabled(storage), false);
  assert.strictEqual(storage.getItem(pluginService.WEB_SEARCH_ENABLED_KEY), 'false');
  pluginService.saveWebSearchEnabled(true, storage);
  assert.strictEqual(pluginService.webSearchEnabled(storage), true);
  storage.setItem(pluginService.WEB_SEARCH_ENABLED_KEY, '{bad json');
  assert.strictEqual(pluginService.webSearchEnabled(storage), true, 'malformed local state falls back to enabled');
  assert.strictEqual(pluginService.webSearchEnabled({
    getItem() { throw new Error('blocked'); },
  }), true, 'storage read errors must not disable web search');
  assert.strictEqual(pluginService.saveWebSearchEnabled(false, {
    setItem() { throw new Error('blocked'); },
  }), false);
}

function testWebSearchStateFollowsServerPolicyAndUserOverride() {
  const storage = createMemoryStorage();
  const unconfigured = pluginService.webSearchState(storage, { configured: false, enabledByDefault: true });
  assert.strictEqual(unconfigured.configured, false);
  assert.strictEqual(unconfigured.enabled, false);
  assert.strictEqual(unconfigured.source, 'unconfigured');

  const defaultOff = pluginService.webSearchState(storage, { configured: true, enabledByDefault: false });
  assert.strictEqual(defaultOff.enabled, false, 'server default off applies when the user has no explicit choice');
  assert.strictEqual(defaultOff.source, 'server-default');
  const defaultOn = pluginService.webSearchState(storage, { configured: true, enabledByDefault: true });
  assert.strictEqual(defaultOn.enabled, true);

  pluginService.saveWebSearchEnabled(false, storage);
  assert.strictEqual(pluginService.webSearchState(storage, { configured: true, enabledByDefault: true }).enabled, false,
    'an explicit user switch must override the server default');
  pluginService.saveWebSearchEnabled(true, storage);
  assert.strictEqual(pluginService.webSearchState(storage, { configured: true, enabledByDefault: false }).enabled, true,
    'user-enabled mode must remain explicit when server default is off');
}

function testWebSearchPolicyIsAppliedFromPublicConfiguration() {
  const storage = createMemoryStorage();
  try {
    pluginService.applyWebSearchPolicy({ configured: false, enabledByDefault: true });
    assert.strictEqual(pluginService.webSearchEnabled(storage), false);
    pluginService.applyWebSearchPolicy({ configured: true, enabledByDefault: false });
    assert.strictEqual(pluginService.webSearchEnabled(storage), false);
    pluginService.applyWebSearchPolicy({ configured: true, enabledByDefault: true });
    assert.strictEqual(pluginService.webSearchEnabled(storage), true);
  } finally {
    pluginService.applyWebSearchPolicy({ configured: true, enabledByDefault: true });
  }
}

async function testBuiltInWebSearchToolIsGlobalAndEnabledByDefault() {
  const fixture = createPluginWorkflowFixture([], []);
  const { dom, document, state, workflow } = fixture;
  try {
    await workflow.loadPlugins();
    const builtinList = document.getElementById('builtinToolList');
    const row = builtinList.querySelector('.plugin-builtin-row[data-builtin-tool="web-search"]');
    assert.ok(row, 'the tools panel must render the built-in web search tool');
    assert.strictEqual(row.querySelector('.plugin-name')?.textContent.trim(), '联网搜索');
    assert.match(row.textContent, /由管理后台提供 Endpoint、Key 与模型/);
    assert.strictEqual(typeof workflow.webSearchEnabled, 'function');
    assert.strictEqual(typeof workflow.setWebSearchEnabled, 'function');
    assert.strictEqual(workflow.webSearchEnabled(), true, 'web search must default on');
    const enabledSwitch = row.querySelector('input[role="switch"]');
    assert.strictEqual(enabledSwitch?.checked, true);
    assert.strictEqual(enabledSwitch?.getAttribute('aria-label'), '是否启用联网搜索');

    const button = document.getElementById('mcpConfigBtn');
    const badge = document.getElementById('mcpConfigCount');
    assert.strictEqual(button.title, '工具（联网搜索已开启）');
    assert.strictEqual(badge.hidden, false);
    assert.strictEqual(badge.textContent, '1');
    assert.strictEqual(button.dataset.webSearchEnabled, 'true');

    enabledSwitch.checked = false;
    enabledSwitch.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.deepStrictEqual(state.savedWebSearch, [false], 'the switch must persist globally, not per session');
    assert.strictEqual(workflow.webSearchEnabled(), false);
    const disabledRow = document.querySelector('#builtinToolList .plugin-builtin-row[data-builtin-tool="web-search"]');
    assert.strictEqual(disabledRow.querySelector('input[role="switch"]')?.checked, false);
    assert.match(disabledRow.textContent, /已关闭/);
    assert.strictEqual(button.title, '工具');
    assert.strictEqual(button.dataset.webSearchEnabled, 'false');
    assert.strictEqual(badge.hidden, true);
    assert.strictEqual(document.getElementById('pluginSelectionSummary').textContent.trim(), '未选择工具，将保持普通对话');

    const reenabledSwitch = disabledRow.querySelector('input[role="switch"]');
    reenabledSwitch.checked = true;
    reenabledSwitch.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.deepStrictEqual(state.savedWebSearch, [false, true]);
    assert.strictEqual(workflow.webSearchEnabled(), true);
    assert.strictEqual(button.title, '工具（联网搜索已开启）');
    assert.strictEqual(badge.hidden, false);
    assert.strictEqual(badge.textContent, '1');
  } finally {
    dom.window.close();
  }
}

function testBuiltInWebSearchToolShowsUnconfiguredStateAndCannotBeEnabled() {
  const fixture = createPluginWorkflowFixture([], [], {
    webSearchEnabled: false,
    webSearchState: { configured: false, enabledByDefault: true },
  });
  const { dom, document, state, workflow } = fixture;
  return workflow.loadPlugins().then(() => {
    try {
      const row = document.querySelector('#builtinToolList .plugin-builtin-row[data-builtin-tool="web-search"]');
      assert.ok(row);
      assert.match(row.textContent, /等待管理后台配置/);
      assert.match(row.textContent, /未配置/);
      const switchInput = row.querySelector('input[role="switch"]');
      assert.strictEqual(switchInput.disabled, true);
      assert.strictEqual(workflow.webSearchEnabled(), false);
      assert.strictEqual(workflow.setWebSearchEnabled(true), false);
      assert.deepStrictEqual(state.savedWebSearch, []);
    } finally {
      dom.window.close();
    }
  });
}

module.exports = [
  testMcpServersConfigNormalizesAndRejectsLegacyShapes,
  testRichTextSanitizationAndMultilineNormalization,
  testRichTextSanitizationRemovesWrapperBlankLinesAndNestedParagraphs,
  testRoutingMetadataSchemaV2MigratesLegacyV1Payload,
  testMcpBusinessMetadataUsesLocalL1Cache,
  testClientAuthModeUsesAuthorizationAsTestToken,
  testMcpToolDiscoveryUsesAnnotationsForRiskLabelsAndKeepsAllToolsSelectable,
  testMcpToolDescriptionsPreserveFullUsageInstructions,
  testMcpToolSchemasRequireExplicitTypeAndNoSyntheticFallback,
  testMcpToolSchemasSupportRealWorldConstraintForms,
  testMcpDiscoveryAcceptsRealWorldToolSchemas,
  testMcpTestReportsToolSchemaErrorsInsteadOfConnectionFailure,
  testServerAuthDiscoversToolsAndCallsWithConfiguredToken,
  testMcpToolCallAcceptsBoundedImagePayloadAndReturnsTextSummary,
  testMcpToolCallDoesNotTruncateLargeTextOutput,
  testClientAuthDiscoveryUsesTestTokenAndCallsUseUserToken,
  testClientFirstAuthFallsBackToServerTokenThenPrefersUserToken,
  testClientFirstAuthDoesNotFallbackAfterUserTokenRejected,
  testClientAuthDropsStaleSessionAfterRejectedToken,
  testPluginClientTokenStorageAddsTokensToChatJobBody,
  testPluginClientTokensPersistAcrossBrowserSessionsAndMigrateLegacySessionStorage,
  testPublicJobHidesPluginClientTokens,
  testPluginEnablePreferenceFiltersSelectedTools,
  testPluginPreferenceDefaultsIgnoreLegacyVersions,
  testPluginServiceIgnoresRetiredGlobalMcpToggle,
  testWebSearchServerConfigPersistsSecretAndPublishesPolicy,
  testWebSearchToolPreferenceDefaultsOnAndPersistsGlobally,
  testWebSearchStateFollowsServerPolicyAndUserOverride,
  testWebSearchPolicyIsAppliedFromPublicConfiguration,
  testBuiltInWebSearchToolIsGlobalAndEnabledByDefault,
  testBuiltInWebSearchToolShowsUnconfiguredStateAndCannotBeEnabled,
  testPluginConfigEntryReplacesGlobalToggleAndOpensPanel,
  testMcpConfigBadgeShowsEnabledServiceCount,
  testEmptyMcpCatalogDoesNotShowStaleSelectedTools,
  testPluginCatalogMigrationCarriesForwardNewReadTools,
  testPluginCatalogMigrationPreservesOmittedToolsWithoutStaleSelection,
  testMcpForceRefreshReplacesCachedCatalog,
  testPluginRouteForwardsForcedRefresh,
  testPluginServiceListSupportsForcedRefresh,
  testPluginPanelShowsMcpListAndToolsView,
  testPluginToolViewSaveAndCancelReturnToList,
  testPluginToolViewMatchesServerCardsAndCloseReturnsToList,
  testPluginPanelMatchesConnectionCardLayout,
  testPluginPanelClearlyLabelsAllAuthModes,
  testPluginEnableSwitchAndClientTokenSetting,
  testPluginClientFirstAuthShowsOptionalTokenAndFallsBack,
  testPluginTokenDialogUsesInAppModal,
  testPluginDefaultsEnableMcpAndSelectAllTools,
  testPluginDefaultSelectionExceedsLegacyLimitAndServerResolvesAllTools,
  testMcpConfigSupportsSixtyFourServersAndKeepsHeaderLimit,
  testMcpDiscoveryFollowsNextCursorWithoutTruncatingTools,
  testMcpDiscoveryStopsOnRepeatedNextCursor,
  testMcpResponseRejectsJsonRpcErrorsMissingResultAndEmptyContent,
  testMcpToolCallPreservesSafeUpstreamFailureDiagnostic,
  testMcpAcceptsStreamableHttpSseResponses,
  testMcpStreamableHttpResolvesSseResponseBeforeStreamClose,
  testPluginPreferencesScaleWithMcpLimitAndKeepAllSelectedTools,
  testMcpToolsDefaultEnabledNormalizeAndPublicView,
  testMcpAdminToolsDefaultEnabledPersistAndTestResults,
  testDisabledMcpServerIsHiddenAndUncallableWhileToolDefaultIsIndependent,
  testPluginDefaultSelectionRespectsAdminToolDefaults,
  testAgentDefaultMcpEligibilityDoesNotDependOnFrontendCatalog,
  testBackendDefaultMcpSelectionUsesSafeAuthorizedTools,
  testPluginDefaultSelectionWaitsForPreload,
  testPluginWorkflowRegistryExposesLoadedInstance,
  testCommonJsPluginWorkflowImportDoesNotRegisterBrowserInstance,
  testManagedPluginChatRejectsResponsesTransportBeforeJobCreation,
  testChatWorkflowBundlesPluginModulesAndUsesPluginBranchOnlyAfterSelection,
];
