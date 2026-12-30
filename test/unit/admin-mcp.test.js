'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { JSDOM } = require('jsdom');

const pluginContract = require('../../shared/plugin-contract');
const { createPluginService } = require('../../server/services/plugin.service');
const { serveStatic, NO_STORE } = require('../../server/http/static');
const adminService = require('../../client/services/admin-service');
const adminWorkflowModule = require('../../client/features/admin/workflow');

function tempPlugins(rawConfig) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-admin-mcp-'));
  const filePath = path.join(directory, 'plugins.json');
  fs.writeFileSync(filePath, `${JSON.stringify(rawConfig, null, 2)}\n`, 'utf8');
  return {
    directory,
    filePath,
    read() { return JSON.parse(fs.readFileSync(filePath, 'utf8')); },
    cleanup() { fs.rmSync(directory, { recursive: true, force: true }); },
  };
}

function jsonResponse(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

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

function createMcpFetch(calls, { tools = DISCOVERED_TOOLS, failToken = '', instructions = '' } = {}) {
  return async (_url, init) => {
    const body = JSON.parse(init.body);
    const authorization = init.headers.Authorization || '';
    calls.push({ method: body.method, authorization });
    if (failToken && authorization === `Bearer ${failToken}`) {
      return new Response('', { status: 401 });
    }
    if (body.method === 'initialize') {
      return jsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          ...(instructions ? { instructions } : {}),
        },
      }, 200, { 'Mcp-Session-Id': 'session-1' });
    }
    if (body.method === 'tools/list') {
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { tools } });
    }
    return new Response('', { status: 202 });
  };
}

function createFakeCache() {
  const store = new Map();
  return {
    enabled: true,
    store,
    async getJson(key) {
      const raw = store.get(key);
      return raw === undefined ? null : JSON.parse(raw);
    },
    async setJson(key, value) {
      store.set(key, JSON.stringify(value));
      return true;
    },
    async delete(key) {
      store.delete(key);
      return true;
    },
  };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now();
  for (;;) {
    if (predicate()) return true;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for UI state');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function testAdminMcpMenuSeparatesSecretsAndPreservesExistingValues() {
  const temp = tempPlugins({
    mcpServers: {
      authinex: {
        type: 'http',
        label: 'Authinex',
        businessScope: '工单管理\n项目管理',
        businessDescription: '<p>查询<strong>工单进度</strong></p><p>并创建工单</p>',
        usageInstructions: '<p>初始<strong>使用规范</strong></p>',
        url: 'https://mcp.example.com/authinex',
        headers: { Authorization: 'Bearer stored-server-token', 'X-Tenant': 'demo' },
      },
      clientone: {
        type: 'http',
        url: 'https://client.example.com/mcp',
        authMode: 'client',
        headers: { Authorization: 'Bearer stored-test-token' },
        enabled: false,
      },
    },
  });
  try {
    const normalized = pluginContract.normalizePluginConfig(temp.read());
    assert.strictEqual(normalized.plugins.find(plugin => plugin.id === 'clientone').enabled, false);
    assert.deepStrictEqual(pluginContract.normalizePluginConfig({ mcpServers: {} }).plugins, []);

    const service = createPluginService({
      configPath: temp.filePath,
      assertUrl: async () => true,
      fetchImpl: async () => { throw new Error('admin list must not call upstream'); },
      discoveryTtlMs: 0,
    });
    const list = service.adminServers();
    assert.strictEqual(list.length, 2);
    assert.strictEqual(list.find(item => item.id === 'authinex').authMode, 'server');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(list.find(item => item.id === 'authinex'), 'businessScope'), false,
      'admin GET must return only the unified businessDescription field');
    assert.strictEqual(list.find(item => item.id === 'authinex').businessDescription,
      '工单管理\n项目管理<br><p>查询<strong>工单进度</strong></p><p>并创建工单</p>');
    assert.strictEqual(list.find(item => item.id === 'authinex').usageInstructions, '<p>初始<strong>使用规范</strong></p>');
    assert.strictEqual(list.find(item => item.id === 'authinex').hasToken, true);
    assert.deepStrictEqual(list.find(item => item.id === 'authinex').extraHeaderNames, ['X-Tenant']);
    assert.strictEqual(list.find(item => item.id === 'clientone').enabled, false);
    assert.strictEqual(list.find(item => item.id === 'clientone').authMode, 'client');
    assert.ok(!JSON.stringify(list).includes('stored-server-token'));
    assert.ok(!JSON.stringify(list).includes('stored-test-token'));
    assert.strictEqual(service.publicPlugins().length, 1, 'disabled MCP servers must stay out of the public plugin view');
    const publicServer = service.publicPlugins()[0];
    assert.strictEqual(Object.prototype.hasOwnProperty.call(publicServer, 'businessScope'), false,
      'admin-only routing metadata must not leak into the ordinary public plugin view');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(publicServer, 'businessDescription'), false,
      'admin-only rich business description must not leak into the ordinary public plugin view');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(publicServer, 'businessDescriptionText'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(publicServer, 'usageInstructions'), false,
      'admin-only host usage instructions must not leak into the ordinary public plugin view');

    const saved = await service.saveMcpServers([
      {
        id: 'authinex',
        label: 'Authinex',
        businessScope: '工单管理\r\n审批管理\r\n',
        businessDescription: '<p onclick="x">查询工单、创建工单并查看<em>审批流</em></p><script>alert(1)</script>',
        usageInstructions: '<p>保存后的<strong>使用规范</strong></p>',
        url: 'https://mcp.example.com/authinex',
        authMode: 'server',
        enabled: true,
        token: '',
      },
      {
        id: 'clientone',
        label: 'Client One',
        url: 'https://client.example.com/mcp',
        authMode: 'client',
        enabled: false,
        token: '',
        extraHeaders: { 'X-Demo': '1' },
      },
    ]);
    assert.strictEqual(saved.length, 2);
    assert.ok(!JSON.stringify(saved).includes('stored-server-token'));
    const raw = temp.read();
    assert.strictEqual(raw.mcpServers.authinex.headers.Authorization, 'Bearer stored-server-token');
    assert.strictEqual(raw.mcpServers.authinex.headers['X-Tenant'], 'demo');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(raw.mcpServers.authinex, 'description'), false,
      'MCP service-level description must not be persisted');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(raw.mcpServers.authinex, 'businessScope'), false,
      'saving through the admin API must not write legacy businessScope');
    assert.strictEqual(
      raw.mcpServers.authinex.businessDescription,
      '工单管理\n审批管理<br><p>查询工单、创建工单并查看<em>审批流</em></p>',
    );
    assert.strictEqual(raw.mcpServers.authinex.usageInstructions, '<p>保存后的<strong>使用规范</strong></p>');
    assert.strictEqual(raw.mcpServers.authinex.authMode, undefined, 'default server auth stays a standard mcpServers entry');
    assert.strictEqual(raw.mcpServers.clientone.headers.Authorization, 'Bearer stored-test-token');
    assert.deepStrictEqual(raw.mcpServers.clientone.headers, { Authorization: 'Bearer stored-test-token', 'X-Demo': '1' });
    assert.strictEqual(raw.mcpServers.clientone.authMode, 'client');
    assert.strictEqual(raw.mcpServers.clientone.enabled, false);

    await service.saveMcpServers([
      {
        id: 'authinex',
        label: 'Authinex',
        url: 'https://mcp.example.com/authinex',
        authMode: 'none',
        token: '',
        extraHeaders: {},
      },
    ]);
    const noAuth = temp.read();
    assert.strictEqual(noAuth.mcpServers.authinex.authMode, 'none');
    assert.strictEqual(noAuth.mcpServers.authinex.headers, undefined);
    assert.strictEqual(noAuth.mcpServers.authinex.businessDescription,
      '工单管理\n审批管理<br><p>查询工单、创建工单并查看<em>审批流</em></p>',
      'omitted business fields must preserve the existing unified description');
    assert.strictEqual(noAuth.mcpServers.authinex.usageInstructions, '<p>保存后的<strong>使用规范</strong></p>',
      'omitted usageInstructions must preserve existing host usage rules');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(noAuth.mcpServers.authinex, 'businessScope'), false);

    await service.saveMcpServers([]);
    assert.deepStrictEqual(temp.read().mcpServers, {});

    await assert.rejects(
      () => service.saveMcpServers([
        { id: 'dup', url: 'https://a.example.com/mcp', authMode: 'none' },
        { id: 'dup', url: 'https://b.example.com/mcp', authMode: 'none' },
      ]),
      error => error.code === 'MCP_SERVER_ID_DUPLICATE' && error.statusCode === 400,
    );
  } finally {
    temp.cleanup();
  }
}

async function testMcpConnectionTestReusesStoredTokenAndReturnsSafeTools() {
  const temp = tempPlugins({
    mcpServers: {
      authinex: {
        type: 'http',
        label: 'Authinex',
        url: 'https://mcp.example.com/authinex',
        headers: { Authorization: 'Bearer stored-server-token' },
        toolsDefaultEnabled: false,
      },
    },
  });
  const before = fs.readFileSync(temp.filePath, 'utf8');
  const calls = [];
  const service = createPluginService({
    configPath: temp.filePath,
    assertUrl: async () => true,
    fetchImpl: createMcpFetch(calls, { failToken: 'bad-secret-token' }),
    discoveryTtlMs: 0,
  });
  try {
    const tested = await service.testMcpServer({
      id: 'authinex',
      label: 'Authinex',
      url: 'https://mcp.example.com/authinex',
      authMode: 'server',
      token: '',
    });
    assert.strictEqual(tested.connected, true);
    assert.strictEqual(tested.toolCount, 2);
    assert.strictEqual(tested.tools.find(tool => tool.name === 'search_kb').risk, 'read');
    assert.strictEqual(tested.tools.find(tool => tool.name === 'create_ticket').risk, 'destructive');
    assert.strictEqual(tested.tools.find(tool => tool.name === 'create_ticket').requiresApproval, false);
    assert.strictEqual(tested.toolsDefaultEnabled, false);
    assert.ok(tested.tools.every(tool => tool.defaultEnabled === false));
    assert.ok(calls.filter(call => call.method === 'initialize' || call.method === 'tools/list').every(call => call.authorization === 'Bearer stored-server-token'));
    assert.ok(!JSON.stringify(tested).includes('stored-server-token'));
    assert.strictEqual(fs.readFileSync(temp.filePath, 'utf8'), before, 'connection tests must not write the config file');

    const failed = await service.testMcpServer({
      id: 'other',
      label: 'Other',
      url: 'https://other.example.com/mcp',
      authMode: 'server',
      token: 'bad-secret-token',
    });
    assert.strictEqual(failed.connected, false);
    assert.ok(!JSON.stringify(failed).includes('bad-secret-token'));
    await assert.rejects(
      () => service.testMcpServer({ id: 'bad', url: 'http://insecure.example.com/mcp', authMode: 'none' }),
      error => error.code === 'MCP_SERVER_URL_INVALID',
    );
  } finally {
    temp.cleanup();
  }
}

async function testAdminMcpClientFirstAuthPersistsTestsAndUsesServerToken() {
  const temp = tempPlugins({
    mcpServers: {
      pmo: {
        type: 'http',
        label: 'PMO',
        url: 'https://pmo.example.com/mcp',
        authMode: 'client-first',
        headers: { Authorization: 'Bearer stored-fallback-token' },
      },
    },
  });
  const calls = [];
  const service = createPluginService({
    configPath: temp.filePath,
    assertUrl: async () => true,
    fetchImpl: createMcpFetch(calls),
    discoveryTtlMs: 0,
  });
  try {
    const list = service.adminServers();
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].authMode, 'client-first');
    assert.strictEqual(list[0].hasToken, true);
    assert.ok(!JSON.stringify(list).includes('stored-fallback-token'));

    const discoveryStart = calls.length;
    const plugins = await service.publicPluginsForDisplay();
    assert.strictEqual(plugins[0].authType, 'client-first');
    assert.strictEqual(plugins[0].tools.length, DISCOVERED_TOOLS.length);
    const discoveryCalls = calls.slice(discoveryStart);
    assert.ok(discoveryCalls.length > 0 && discoveryCalls.every(call => call.authorization === 'Bearer stored-fallback-token'),
      'client-first discovery must use the configured server token');

    const testStart = calls.length;
    const tested = await service.testMcpServer({
      id: 'pmo',
      label: 'PMO',
      url: 'https://pmo.example.com/mcp',
      authMode: 'client-first',
      token: '',
    });
    assert.strictEqual(tested.connected, true);
    assert.strictEqual(tested.toolCount, DISCOVERED_TOOLS.length);
    const testCalls = calls.slice(testStart);
    assert.ok(testCalls.length > 0 && testCalls.every(call => call.authorization === 'Bearer stored-fallback-token'),
      'admin connection tests for client-first must reuse the stored server token');
    assert.ok(!JSON.stringify(tested).includes('stored-fallback-token'));

    const saved = await service.saveMcpServers([{
      id: 'pmo',
      label: 'PMO Updated',
      url: 'https://pmo.example.com/mcp',
      authMode: 'client-first',
      token: '',
      enabled: true,
    }]);
    assert.strictEqual(saved[0].authMode, 'client-first');
    const raw = temp.read();
    assert.strictEqual(raw.mcpServers.pmo.authMode, 'client-first');
    assert.strictEqual(raw.mcpServers.pmo.headers.Authorization, 'Bearer stored-fallback-token');
    assert.strictEqual(raw.mcpServers.pmo.label, 'PMO Updated');

    await assert.rejects(
      () => service.saveMcpServers([{ id: 'missing', url: 'https://missing.example.com/mcp', authMode: 'client-first', token: '' }]),
      error => error?.code === 'MCP_SERVER_TOKEN_REQUIRED',
    );
    await assert.rejects(
      () => service.saveMcpServers([{ id: 'bad', url: 'https://bad.example.com/mcp', authMode: 'client-first-typo', token: 'x' }]),
      error => error?.code === 'MCP_SERVER_AUTH_MODE_INVALID',
    );
    assert.strictEqual(temp.read().mcpServers.pmo.authMode, 'client-first', 'rejected saves must not overwrite the stored config');
  } finally {
    temp.cleanup();
  }
}

async function testMcpDiscoveryUsesRedisCacheAndSkipsDisabledServers() {
  const config = {
    mcpServers: {
      authinex: {
        type: 'http',
        url: 'https://mcp.example.com/authinex',
        headers: { Authorization: 'Bearer stored-server-token' },
      },
      disabled: {
        type: 'http',
        url: 'https://disabled.example.com/mcp',
        authMode: 'none',
        enabled: false,
      },
    },
  };
  const cache = createFakeCache();
  const calls = [];
  const service = createPluginService({
    initialConfig: config,
    cache,
    discoveryTtlMs: 60000,
    assertUrl: async () => true,
    fetchImpl: createMcpFetch(calls, { instructions: '服务端标准说明' }),
  });
  await service.ensureTools();
  assert.ok(calls.length >= 2);
  const cacheKey = [...cache.store.keys()].find(key => key.startsWith('chatui:plugins:tools:v4:mcp-authinex:'));
  assert.ok(cacheKey, 'MCP discovery should populate Redis-compatible cache');
  assert.strictEqual(service.publicPlugins().length, 1);
  assert.strictEqual(
    service.resolveSelectedTools(['authinex:search_kb'])[0].plugin.serverInstructions,
    '服务端标准说明',
    'standard MCP initialize instructions must be retained for the model prompt',
  );

  let upstreamCalls = 0;
  const cachedService = createPluginService({
    initialConfig: config,
    cache,
    discoveryTtlMs: 60000,
    assertUrl: async () => true,
    fetchImpl: async () => { upstreamCalls += 1; throw new Error('cache miss'); },
  });
  const displayed = await cachedService.publicPluginsForDisplay();
  assert.strictEqual(upstreamCalls, 0, 'second service must read discovered tools from Redis cache');
  assert.strictEqual(displayed.length, 1);
  assert.strictEqual(
    cachedService.resolveSelectedTools(['authinex:search_kb'])[0].plugin.serverInstructions,
    '服务端标准说明',
    'cached MCP discovery must retain standard server instructions',
  );
  assert.strictEqual(displayed[0].tools.find(tool => tool.name === 'search_kb').risk, 'read');
  assert.strictEqual(
    displayed[0].tools.find(tool => tool.name === 'create_ticket').risk,
    'destructive',
    'cached tools must preserve read/destructive risk instead of re-deriving write from missing annotations',
  );
}
async function testAdminServiceUsesCredentialedJsonEndpoints() {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url === '/api/auth/session') return jsonResponse({ authenticated: false, user: null, setupRequired: true });
    if (url === '/api/auth/register' || url === '/api/auth/login') {
      return jsonResponse({ authenticated: true, user: { id: 'u1', username: 'admin', role: 'admin' }, setupRequired: false });
    }
    if (url === '/api/auth/logout') return jsonResponse({ authenticated: false });
    if (url === '/api/admin/mcp-servers' && options.method === 'GET') return jsonResponse({ servers: [] });
    if (url === '/api/admin/mcp-servers' && options.method === 'PUT') return jsonResponse({ servers: [] });
    if (url === '/api/admin/mcp-servers/test') return jsonResponse({ connected: true, toolCount: 0, tools: [] });
    if (url === '/api/admin/web-search' && options.method === 'GET') return jsonResponse({ webSearch: { baseUrl: 'https://search.example/v1', model: 'deepseek-pro', enabledByDefault: true, hasApiKey: true, configured: true } });
    if (url === '/api/admin/web-search' && options.method === 'PUT') return jsonResponse({ webSearch: { baseUrl: 'https://search.example/v2', model: 'deepseek-v4', enabledByDefault: false, hasApiKey: true, configured: true } });
    return jsonResponse({ error: { code: 'ADMIN_REQUIRED', message: '当前账号不是管理员' } }, 403);
  };

  await adminService.getSession(fetchImpl);
  await adminService.register('admin', '123456', fetchImpl);
  await adminService.login('admin', '123456', fetchImpl);
  await adminService.logout(fetchImpl);
  await adminService.listMcpServers(fetchImpl);
  await adminService.saveMcpServers({ servers: [{ id: 'demo', url: 'https://mcp.example.com/mcp', authMode: 'none' }] }, fetchImpl);
  await adminService.testMcpServer({ id: 'demo', url: 'https://mcp.example.com/mcp', authMode: 'none' }, fetchImpl);
  await adminService.getWebSearchConfig(fetchImpl);
  await adminService.saveWebSearchConfig({ baseUrl: 'https://search.example/v2', model: 'deepseek-v4', apiKey: 'sk-new-key', enabledByDefault: false }, fetchImpl);

  assert.deepStrictEqual(calls.map(call => `${call.options.method} ${call.url}`), [
    'GET /api/auth/session',
    'POST /api/auth/register',
    'POST /api/auth/login',
    'POST /api/auth/logout',
    'GET /api/admin/mcp-servers',
    'PUT /api/admin/mcp-servers',
    'POST /api/admin/mcp-servers/test',
    'GET /api/admin/web-search',
    'PUT /api/admin/web-search',
  ]);
  assert.ok(calls.every(call => call.options.credentials === 'same-origin'));
  assert.ok(calls.every(call => call.options.cache === 'no-store'));
  assert.ok(calls.every(call => call.options.headers.Accept === 'application/json'));
  assert.strictEqual(calls[0].options.headers['Content-Type'], undefined);
  assert.strictEqual(calls[1].options.headers['Content-Type'], 'application/json');
  assert.deepStrictEqual(JSON.parse(calls[1].options.body), { username: 'admin', password: '123456' });
  assert.deepStrictEqual(JSON.parse(calls[5].options.body), { servers: [{ id: 'demo', url: 'https://mcp.example.com/mcp', authMode: 'none' }] });
  assert.deepStrictEqual(JSON.parse(calls[6].options.body), { server: { id: 'demo', url: 'https://mcp.example.com/mcp', authMode: 'none' } });

  await assert.rejects(
    () => adminService.getSession(async () => jsonResponse({ error: { code: 'ADMIN_REQUIRED', message: '当前账号不是管理员' } }, 403)),
    error => error.code === 'ADMIN_REQUIRED' && error.statusCode === 403,
  );
}

function createWorkflowFixture({ initialSession, servers = [], tools = null, testConnected = true, url = 'http://localhost/admin', webSearch = null } = {}) {
  const html = fs.readFileSync(path.join(__dirname, '../../client/admin.html'), 'utf8');
  const dom = new JSDOM(html, { url });
  const document = dom.window.document;
  const workflowTools = Array.isArray(tools)
    ? tools
    : [
      { name: 'search_kb', description: '搜索知识库', risk: 'read', requiresApproval: false },
      { name: 'create_ticket', description: '创建工单', risk: 'destructive', requiresApproval: false },
    ];
  const state = {
    session: initialSession || { authenticated: false, user: null, setupRequired: true },
    servers: JSON.parse(JSON.stringify(servers)),
    savedPayloads: [],
    testedServers: [],
    webSearch: webSearch
      ? {
          baseUrl: String(webSearch.baseUrl || ''),
          model: String(webSearch.model || ''),
          enabledByDefault: webSearch.enabledByDefault !== false,
          hasApiKey: webSearch.hasApiKey === true,
          configured: webSearch.configured === true,
        }
      : { baseUrl: '', model: '', enabledByDefault: true, hasApiKey: false, configured: false },
    savedWebSearchPayloads: [],
  };
  const service = {
    async getSession() { return state.session; },
    async register(username) {
      state.session = {
        authenticated: true,
        user: { id: 'u-admin', username, role: 'admin' },
        setupRequired: false,
      };
      return state.session;
    },
    async login() { return state.session; },
    async logout() {
      state.session = { authenticated: false, user: null, setupRequired: false };
      return { authenticated: false };
    },
    async listMcpServers() { return { servers: state.servers }; },
    async saveMcpServers(payload) {
      state.savedPayloads.push(JSON.parse(JSON.stringify(payload)));
      const previous = new Map(state.servers.map(item => [item.id, item]));
      state.servers = payload.servers.map(item => {
        const before = previous.get(item.id);
        return {
          id: item.id,
          label: item.label || item.id,
          businessDescription: item.businessDescription || '',
          usageInstructions: item.usageInstructions || '',
          url: item.url,
          authMode: item.authMode,
          enabled: item.enabled !== false,
          toolsDefaultEnabled: item.toolsDefaultEnabled !== false,
          hasToken: item.authMode !== 'none' && (!!item.token || before?.hasToken === true),
          extraHeaderNames: item.extraHeaders
            ? Object.keys(item.extraHeaders)
            : (Array.isArray(before?.extraHeaderNames) ? before.extraHeaderNames : []),
        };
      });
      return { servers: state.servers };
    },
    async getWebSearchConfig() { return { webSearch: { ...state.webSearch } }; },
    async saveWebSearchConfig(payload) {
      state.savedWebSearchPayloads.push(JSON.parse(JSON.stringify(payload)));
      const baseUrl = String(payload.baseUrl || state.webSearch.baseUrl || '');
      const model = String(payload.model || state.webSearch.model || '');
      const hasApiKey = !!String(payload.apiKey || '').trim() || state.webSearch.hasApiKey === true;
      state.webSearch = {
        baseUrl,
        model,
        enabledByDefault: payload.enabledByDefault !== false,
        hasApiKey,
        configured: Boolean(baseUrl && model && hasApiKey),
      };
      return { webSearch: { ...state.webSearch } };
    },
    async testMcpServer(server) {
      state.testedServers.push(server);
      if (testConnected === false) {
        return { connected: false, message: '无法连接该 MCP 服务，请检查地址与鉴权配置。' };
      }
      const toolsDefaultEnabled = server?.toolsDefaultEnabled !== false;
      return {
        connected: true,
        toolCount: workflowTools.length,
        toolsDefaultEnabled,
        tools: workflowTools.map(tool => ({
          ...tool,
          defaultEnabled: toolsDefaultEnabled,
        })),
      };
    },
  };
  const workflow = adminWorkflowModule.createAdminWorkflow({
    document,
    adminService: service,
    confirm: () => true,
  });
  return { dom, document, state, workflow };
}

async function testAdminMcpWorkflowSupportsRegisterEditTestImportAndDirectSave() {
  const fixture = createWorkflowFixture({
    servers: [{
      id: 'authinex',
      label: 'Authinex',
      businessScope: '<p><strong>工单管理</strong></p><p>项目管理</p><script>alert(2)</script>',
      businessDescription: '<p>查询<strong>工单进度</strong>并创建工单</p><script>alert(1)</script>',
      usageInstructions: '<p>查询工单时<strong>优先使用准确条件</strong>。</p>',
      url: 'https://test-integration.cloudpivot.cn/api/authinex/mcp',
      authMode: 'server',
      enabled: true,
      hasToken: true,
      token: 'server-token-must-not-render',
      extraHeaderNames: ['X-Tenant'],
    }],
  });
  const { dom, document, state, workflow } = fixture;
  workflow.init();
  await waitFor(() => workflow.getState().view === 'auth');
  assert.strictEqual(workflow.getState().view, 'auth');
  assert.strictEqual(workflow.getState().authTab, 'register');
  assert.strictEqual(workflow.getState().modalOpen, true);
  assert.strictEqual(document.querySelector('[data-admin-action="auth-tab"]'), null);
  assert.strictEqual(document.querySelectorAll('#adminAuthForm input').length, 3);
  assert.ok(document.getElementById('adminBody').textContent.includes('创建后只保留登录，不再开放注册'));

  document.getElementById('adminUsername').value = 'admin';
  document.getElementById('adminPassword').value = '123456';
  document.getElementById('adminPasswordConfirm').value = '123456';
  document.getElementById('adminAuthForm').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => workflow.getState().view === 'mcp' && workflow.getState().session.user?.role === 'admin');
  assert.strictEqual(document.querySelectorAll('.admin-mcp-card').length, 1);
  assert.ok(!document.body.innerHTML.includes('server-token-must-not-render'));
  assert.strictEqual(document.body.classList.contains('admin-mode-app'), true);
  assert.strictEqual(document.getElementById('adminSidebarUsername').textContent, 'admin');
  assert.strictEqual(document.querySelectorAll('.admin-stat-card').length, 3);
  assert.strictEqual(document.querySelectorAll('.admin-stat-copy').length, 3);
  assert.strictEqual(document.querySelectorAll('.admin-stat-icon svg').length, 3);
  assert.strictEqual(document.querySelector('.admin-stat-top'), null);
  assert.ok(document.querySelector('.admin-dashboard-head'));
  assert.ok(document.querySelector('.admin-table'));
  assert.deepStrictEqual(
    [...document.querySelectorAll('.admin-table thead th')].map(cell => cell.textContent.trim()),
    ['服务', '业务说明', '连接地址', '鉴权', '是否启用', '默认开启', '操作'],
  );
  assert.strictEqual(document.getElementById('adminBody').textContent.includes('业务范围'), false,
    'admin UI must expose one unified business description field');
  const serviceRow = document.querySelector('.admin-mcp-card');
  assert.strictEqual(serviceRow.children.length, 7, 'desktop list rows must have one cell for the unified business description');
  const enabledCell = serviceRow.querySelector('.admin-table-enabled');
  const enabledToggle = enabledCell?.querySelector('[data-admin-enabled-toggle]');
  assert.strictEqual(enabledCell?.dataset.label, '是否启用');
  assert.strictEqual(enabledToggle?.checked, true, 'service enable switch must reflect the persisted enabled state');
  assert.strictEqual(enabledCell?.querySelector('[data-admin-tools-default-toggle]'), null, 'service enable and tool default switches must stay in separate columns');
  assert.ok(serviceRow.querySelector('.admin-table-default [data-admin-tools-default-toggle]'), 'tool default switch must live in its own column');
  assert.strictEqual(serviceRow.querySelector('.admin-table-service .admin-mcp-name').textContent, 'Authinex');
  assert.strictEqual(serviceRow.querySelector('.admin-table-service .admin-mcp-id').textContent, 'authinex');
  assert.strictEqual(serviceRow.querySelector('.admin-table-scope'), null, 'the retired business scope column must not render');
  const businessCell = serviceRow.querySelector('.admin-table-business');
  assert.strictEqual(businessCell.dataset.label, '业务说明');
  assert.strictEqual(
    businessCell.querySelector('.admin-mcp-business-desc').textContent,
    '工单管理 项目管理 查询工单进度并创建工单',
  );
  assert.ok(!businessCell.innerHTML.includes('<strong>'), 'list business description must render plain text instead of rich HTML');
  assert.ok(!serviceRow.innerHTML.includes('<script'), 'list rows must never render business description HTML directly');
  assert.strictEqual(serviceRow.querySelector('.admin-table-endpoint .admin-url-protocol').textContent, 'https://');
  assert.strictEqual(serviceRow.querySelector('.admin-table-endpoint .admin-url-host').textContent, 'test-integration.cloudpivot.cn');
  assert.strictEqual(serviceRow.querySelector('.admin-table-endpoint .admin-url-path').textContent, '/api/authinex/mcp');
  assert.strictEqual(
    serviceRow.querySelector('.admin-table-endpoint .admin-mcp-url').textContent,
    'https://test-integration.cloudpivot.cn/api/authinex/mcp',
    'list address must render the complete URL including protocol and path',
  );
  assert.strictEqual(
    serviceRow.querySelector('.admin-table-endpoint .admin-mcp-url').title,
    'https://test-integration.cloudpivot.cn/api/authinex/mcp',
  );
  assert.ok(serviceRow.querySelector('.admin-table-auth .admin-badges-inline'));
  assert.strictEqual(serviceRow.querySelector('.admin-mcp-routing'), null);
  assert.strictEqual(serviceRow.querySelector('.admin-badges-stack'), null);
  assert.strictEqual(document.querySelector('.admin-mcp-desc'), null, 'service description must not render in the list');
  const initialDetailsButton = document.querySelector('[data-admin-action="test"]');
  assert.strictEqual(initialDetailsButton.textContent.trim(), '详情');
  assert.ok(initialDetailsButton.classList.contains('is-quiet'));
  assert.ok(document.querySelector('[data-admin-action="edit"]').classList.contains('is-quiet'));
  assert.ok(document.querySelector('[data-admin-action="delete"]').classList.contains('is-quiet'));
  assert.ok([...document.querySelectorAll('.admin-mcp-actions button')].every(button => button.classList.contains('is-quiet')), 'all row actions must share the same quiet style');
  assert.strictEqual(document.querySelector('.admin-mcp-actions').textContent.includes('测试连接'), false, 'row actions must not expose a separate test connection button');
  assert.strictEqual(document.querySelector('.admin-save-bar'), null, 'direct-save workflow must not render a batch save bar');
  assert.strictEqual(document.body.textContent.includes('草稿'), false, 'admin UI must not expose draft terminology');

  document.querySelector('[data-admin-action="add"]').click();
  assert.strictEqual(workflow.getState().view, 'editor');
  document.getElementById('adminServerId').value = 'clientone';
  document.getElementById('adminServerLabel').value = 'Client One';
  assert.strictEqual(document.getElementById('adminServerBusinessScope'), null, 'editor must expose only one business description field');
  document.getElementById('adminServerBusinessDescription').innerHTML = '<p>查询<strong>客户资料</strong>与联系人</p><script>alert(1)</script>';
  document.getElementById('adminServerUsageInstructions').innerHTML = '<p>查询客户资料时先按<strong>客户编号</strong>精确检索。</p>';
  document.getElementById('adminServerUrl').value = 'https://client.example.com/mcp';
  document.getElementById('adminServerAuthMode').value = 'client';
  document.getElementById('adminServerToken').value = 'Bearer client-secret-token';
  document.getElementById('adminMcpForm').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => workflow.getState().view === 'mcp' && state.savedPayloads.length === 1);
  assert.strictEqual(workflow.getState().servers.length, 2);
  assert.strictEqual(document.querySelector('.admin-save-bar'), null, 'editor submit must not create a batch save bar');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(state.savedPayloads[0].servers[1], 'businessScope'), false,
    'admin editor save must submit only businessDescription');
  assert.strictEqual(state.savedPayloads[0].servers[1].businessDescription, '<p>查询<strong>客户资料</strong>与联系人</p>');
  assert.strictEqual(state.savedPayloads[0].servers[1].usageInstructions, '<p>查询客户资料时先按<strong>客户编号</strong>精确检索。</p>');
  assert.strictEqual(state.savedPayloads[0].servers[1].token, 'client-secret-token');
  assert.strictEqual(state.savedPayloads[0].servers[1].authMode, 'client');
  assert.ok(!document.body.innerHTML.includes('client-secret-token'));

  document.querySelector('[data-admin-action="edit"][data-index="1"]').click();
  assert.strictEqual(workflow.getState().view, 'editor');
  assert.strictEqual(document.getElementById('adminEditorSaveBtn').textContent.trim(), '保存');
  assert.strictEqual(document.getElementById('adminBody').textContent.includes('草稿'), false);
  document.getElementById('adminServerLabel').value = 'Client One Updated';
  document.getElementById('adminMcpForm').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => state.savedPayloads.length === 2 && workflow.getState().view === 'mcp');
  assert.strictEqual(state.savedPayloads[1].servers[1].label, 'Client One Updated');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(state.savedPayloads[1].servers[1], 'businessScope'), false);
  assert.strictEqual(state.savedPayloads[1].servers[1].businessDescription, '<p>查询<strong>客户资料</strong>与联系人</p>');
  assert.strictEqual(state.savedPayloads[1].servers[1].usageInstructions, '<p>查询客户资料时先按<strong>客户编号</strong>精确检索。</p>');
  const addedRow = document.querySelectorAll('.admin-mcp-card')[1];
  assert.match(addedRow.textContent, /Client One Updated/);
  assert.strictEqual(addedRow.querySelector('.admin-mcp-scope'), null);
  assert.strictEqual(addedRow.querySelectorAll('.admin-mcp-business-desc').length, 1, 'each row must render one business description cell');
  assert.strictEqual(addedRow.querySelector('.admin-mcp-business-desc').textContent, '查询客户资料与联系人');

  document.querySelector('[data-admin-action="test"]').click();
  const drawer = document.getElementById('adminToolDrawer');
  await waitFor(() => !drawer.hidden && document.querySelectorAll('.admin-tool-card').length === 2);
  assert.strictEqual(document.body.classList.contains('admin-drawer-open'), true);
  assert.strictEqual(drawer.querySelector('.admin-drawer-eyebrow'), null, 'detail drawer must stay compact without a decorative eyebrow');
  assert.strictEqual(drawer.querySelector('.admin-drawer-status').textContent.trim(), '连接成功');
  assert.strictEqual(drawer.textContent.includes('连接成功 · 2 个工具'), false, 'tool count must not be duplicated in the drawer header');
  assert.ok(document.querySelector('.admin-tool-grid'));
  assert.strictEqual(drawer.querySelector('.admin-risk-summary'), null, 'detail drawer must not render redundant risk summary chips');
  assert.strictEqual(drawer.querySelector('.admin-tool-list-meta'), null, 'detail drawer must not render redundant metadata rows');
  assert.strictEqual(drawer.querySelector('.admin-tool-glyph'), null, 'tool cards must not render decorative icon tiles');
  assert.strictEqual(document.getElementById('adminToolVisibleCount').textContent, '共 2 个工具');
  assert.strictEqual(document.querySelectorAll('.admin-tool-card').length, 2);
  assert.ok(document.querySelector('.admin-tool-card').textContent.includes('搜索知识库'));
  assert.ok(document.querySelector('.admin-risk-badge'));
  assert.strictEqual(state.testedServers.length, 1);
  const reloadButton = drawer.querySelector('[data-admin-drawer-retest]');
  assert.ok(reloadButton);
  assert.strictEqual(reloadButton.textContent.trim(), '重新加载');
  assert.strictEqual(drawer.textContent.includes('重新测试'), false);
  reloadButton.click();
  await waitFor(() => state.testedServers.length === 2 && drawer.querySelector('[data-admin-drawer-retest]'));
  assert.strictEqual(drawer.querySelector('[data-admin-drawer-retest]').textContent.trim(), '重新加载');

  const search = document.getElementById('adminToolSearch');
  search.value = '工单';
  search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const visibleCards = [...document.querySelectorAll('.admin-tool-card')].filter(card => !card.hidden);
  assert.strictEqual(visibleCards.length, 1);
  assert.ok(visibleCards[0].textContent.includes('创建工单'));
  assert.strictEqual(document.getElementById('adminToolVisibleCount').textContent, '匹配 1 个工具');

  document.querySelector('[data-admin-drawer-close]').click();
  assert.strictEqual(drawer.hidden, true);
  assert.strictEqual(document.body.classList.contains('admin-drawer-open'), false);
  const viewDetailsButton = document.querySelector('[data-admin-action="test"]');
  assert.strictEqual(viewDetailsButton.textContent, '详情');
  assert.ok(viewDetailsButton.classList.contains('is-quiet'), 'detail action must match the quiet edit/remove button style');
  assert.strictEqual(viewDetailsButton.classList.contains('is-accent'), false, 'detail action must not render as a blue pill');
  viewDetailsButton.click();
  assert.strictEqual(drawer.hidden, false);
  assert.strictEqual(document.querySelectorAll('.admin-tool-card').length, 2);
  document.querySelector('[data-admin-drawer-close]').click();

  document.querySelector('[data-admin-action="import"]').click();
  assert.strictEqual(workflow.getState().view, 'import');
  document.getElementById('adminImportJson').value = JSON.stringify({
    mcpServers: {
      imported: {
        type: 'http',
        url: 'https://imported.example.com/mcp',
        authMode: 'client',
        businessScope: '<p><strong>知识库管理</strong></p><p>文档检索</p><script>alert(2)</script><img src=x onerror=alert(1)>',
        enabled: false,
        toolsDefaultEnabled: false,
        headers: { Authorization: 'Bearer imported-secret-token' },
      },
    },
  });
  document.querySelector('[data-admin-action="import-apply"]').click();
  await waitFor(() => state.savedPayloads.length === 3 && workflow.getState().view === 'mcp');
  assert.strictEqual(workflow.getState().servers.length, 3);
  assert.ok(!document.body.innerHTML.includes('imported-secret-token'));
  assert.ok(document.getElementById('adminNotice').textContent.includes('已导入 1 个服务'));
  const imported = state.savedPayloads[2].servers.find(item => item.id === 'imported');
  assert.strictEqual(imported.token, 'imported-secret-token');
  assert.strictEqual(imported.authMode, 'client');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(imported, 'businessScope'), false,
    'legacy imported businessScope must be written only as canonical businessDescription');
  assert.strictEqual(imported.businessDescription, '<p><strong>知识库管理</strong></p><p>文档检索</p>');
  assert.strictEqual(imported.enabled, false);
  assert.strictEqual(imported.toolsDefaultEnabled, false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(imported, 'description'), false,
    'imported service description must not enter the admin payload');

  document.querySelectorAll('[data-admin-action="delete"]')[2].click();
  await waitFor(() => state.savedPayloads.length === 4 && workflow.getState().view === 'mcp');
  assert.strictEqual(workflow.getState().servers.length, 2);
  assert.strictEqual(state.savedPayloads[3].servers.some(item => item.id === 'imported'), false);
  assert.strictEqual(document.querySelector('.admin-save-bar'), null);
}

async function testAdminMcpClientFirstAuthEditorAndImportWiring() {
  const fixture = createWorkflowFixture({
    initialSession: {
      authenticated: true,
      user: { id: 'u-admin', username: 'admin', role: 'admin' },
      setupRequired: false,
    },
    servers: [{
      id: 'pmo',
      label: 'PMO',
      url: 'https://pmo.example.com/mcp',
      authMode: 'client-first',
      enabled: true,
      hasToken: true,
      toolsDefaultEnabled: true,
    }],
  });
  const { dom, document, state, workflow } = fixture;
  try {
    workflow.init();
    await waitFor(() => workflow.getState().view === 'mcp' && document.querySelector('.admin-mcp-card'));
    const row = document.querySelector('.admin-mcp-card');
    const pills = [...row.querySelectorAll('.admin-table-auth .admin-meta-pill')].map(item => item.textContent.trim());
    assert.deepStrictEqual(pills, ['客户端鉴权优先', 'Token 已配置']);

    document.querySelector('[data-admin-action="edit"]').click();
    await waitFor(() => workflow.getState().view === 'editor' && document.getElementById('adminServerAuthMode'));
    const authMode = document.getElementById('adminServerAuthMode');
    const clientFirstOption = [...authMode.options].find(option => option.value === 'client-first');
    assert.ok(clientFirstOption);
    assert.strictEqual(clientFirstOption.textContent, '客户端鉴权优先');
    assert.strictEqual(authMode.value, 'client-first');
    assert.strictEqual(document.getElementById('adminServerTokenLabel').textContent, '服务端 Token');
    assert.strictEqual(document.getElementById('adminServerTokenHint').textContent, '缺失时回退服务端 Token');

    authMode.value = 'client';
    authMode.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.strictEqual(document.getElementById('adminServerTokenLabel').textContent, '客户端测试 Token');
    authMode.value = 'client-first';
    authMode.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.strictEqual(document.getElementById('adminServerTokenLabel').textContent, '服务端 Token');

    document.getElementById('adminMcpForm').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => state.savedPayloads.length === 1 && workflow.getState().view === 'mcp');
    assert.strictEqual(state.savedPayloads[0].servers[0].authMode, 'client-first');
    assert.strictEqual(state.savedPayloads[0].servers[0].token, '');

    document.querySelector('[data-admin-action="import"]').click();
    await waitFor(() => workflow.getState().view === 'import');
    document.getElementById('adminImportJson').value = JSON.stringify({
      mcpServers: {
        priority: {
          type: 'http',
          url: 'https://priority.example.com/mcp',
          authMode: 'client-first',
          headers: { Authorization: 'Bearer priority-server-token' },
        },
      },
    });
    document.querySelector('[data-admin-action="import-apply"]').click();
    await waitFor(() => state.savedPayloads.length === 2 && workflow.getState().view === 'mcp');
    const imported = state.savedPayloads[1].servers.find(item => item.id === 'priority');
    assert.ok(imported);
    assert.strictEqual(imported.authMode, 'client-first');
    assert.strictEqual(imported.token, 'priority-server-token');
  } finally {
    dom.window.close();
  }
}

async function testAdminMcpToolsDefaultSwitchPersistsFromList() {
  const fixture = createWorkflowFixture({
    initialSession: {
      authenticated: true,
      user: { id: 'u-admin', username: 'admin', role: 'admin' },
      setupRequired: false,
    },
    servers: [{
      id: 'authinex',
      label: 'Authinex',
      url: 'https://mcp.example.com/mcp',
      authMode: 'server',
      enabled: true,
      toolsDefaultEnabled: true,
      hasToken: true,
    }],
  });
  const { dom, document, state, workflow } = fixture;
  try {
    workflow.init();
    await waitFor(() => workflow.getState().view === 'mcp' && document.querySelector('[data-admin-tools-default-toggle]'));
    const toggle = () => document.querySelector('.admin-mcp-card [data-admin-tools-default-toggle]');
    assert.strictEqual(toggle().checked, true);
    const defaultCell = toggle().closest('.admin-table-default');
    assert.ok(defaultCell, 'tool default switch must render in the dedicated default column');
    assert.strictEqual(defaultCell.dataset.label, '默认开启');
    assert.strictEqual(toggle().getAttribute('aria-label'), 'Authinex 工具默认开启');
    const enabledCell = document.querySelector('.admin-mcp-card .admin-table-enabled');
    assert.strictEqual(enabledCell.querySelector('[data-admin-enabled-toggle]')?.checked, true);
    assert.strictEqual(enabledCell.querySelector('[data-admin-tools-default-toggle]'), null);

    toggle().checked = false;
    toggle().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await waitFor(() => state.savedPayloads.length === 1 && workflow.getState().view === 'mcp');
    assert.strictEqual(state.savedPayloads[0].servers[0].toolsDefaultEnabled, false);
    assert.strictEqual(state.savedPayloads[0].servers[0].enabled, true, 'tool default switch must not change service enabled state');
    assert.strictEqual(state.servers[0].toolsDefaultEnabled, false);
    assert.strictEqual(state.savedPayloads[0].servers[0].token, '');
    assert.strictEqual(state.servers[0].hasToken, true, 'saving the tool default switch must not drop the existing Token');
    assert.strictEqual(toggle().checked, false);
    assert.match(document.getElementById('adminNotice').textContent, /已关闭 Authinex 的工具默认开启/);

    document.querySelector('[data-admin-action="test"]').click();
    await waitFor(() => !document.getElementById('adminToolDrawer').hidden && document.querySelectorAll('.admin-tool-card').length === 2);
    const drawer = document.getElementById('adminToolDrawer');
    assert.strictEqual(drawer.querySelector('[data-tool-default-toggle]'), null);
    assert.strictEqual(drawer.querySelector('[data-admin-drawer-save-defaults]'), null);
    assert.strictEqual(drawer.querySelector('#adminToolDefaultCount'), null);
    assert.strictEqual(drawer.querySelectorAll('.admin-tool-glyph, .admin-approval-badge').length, 0);
    assert.strictEqual(drawer.textContent.includes('保存默认设置'), false);
    assert.ok(drawer.querySelector('.admin-tool-card .admin-risk-badge'));
    document.querySelector('[data-admin-drawer-close]').click();

    document.querySelector('[data-admin-action="edit"]').click();
    await waitFor(() => workflow.getState().view === 'editor');
    assert.strictEqual(document.getElementById('adminServerDefaultDisabledTools'), null);
    document.getElementById('adminMcpForm').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => state.savedPayloads.length === 2 && workflow.getState().view === 'mcp');
    assert.strictEqual(state.savedPayloads[1].servers[0].toolsDefaultEnabled, false, 'editing a service must preserve its tool default switch');
    assert.strictEqual(state.savedPayloads[1].servers[0].token, '');
    assert.strictEqual(state.servers[0].hasToken, true);
    assert.strictEqual(toggle().checked, false);

    toggle().checked = true;
    toggle().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await waitFor(() => state.savedPayloads.length === 3 && workflow.getState().view === 'mcp');
    assert.strictEqual(state.savedPayloads[2].servers[0].toolsDefaultEnabled, true);
    assert.strictEqual(state.servers[0].toolsDefaultEnabled, true);
    assert.strictEqual(toggle().checked, true);
    assert.match(document.getElementById('adminNotice').textContent, /已开启 Authinex 的工具默认开启/);
  } finally {
    dom.window.close();
  }
}

async function testAdminMcpEnabledSwitchAndToolDefaultAreIndependent() {
  const fixture = createWorkflowFixture({
    initialSession: {
      authenticated: true,
      user: { id: 'u-admin', username: 'admin', role: 'admin' },
      setupRequired: false,
    },
    servers: [{
      id: 'authinex',
      label: 'Authinex',
      url: 'https://mcp.example.com/mcp',
      authMode: 'server',
      enabled: true,
      toolsDefaultEnabled: false,
      hasToken: true,
    }],
  });
  const { dom, document, state, workflow } = fixture;
  try {
    workflow.init();
    await waitFor(() => workflow.getState().view === 'mcp' && document.querySelector('[data-admin-enabled-toggle]'));
    const enabledToggle = () => document.querySelector('.admin-mcp-card [data-admin-enabled-toggle]');
    const defaultToggle = () => document.querySelector('.admin-mcp-card [data-admin-tools-default-toggle]');
    const enabledCell = enabledToggle().closest('.admin-table-enabled');
    const defaultCell = defaultToggle().closest('.admin-table-default');
    assert.strictEqual(enabledCell.dataset.label, '是否启用');
    assert.strictEqual(defaultCell.dataset.label, '默认开启');
    assert.strictEqual(enabledToggle().checked, true);
    assert.strictEqual(defaultToggle().checked, false);
    assert.strictEqual(enabledToggle().getAttribute('aria-label'), 'Authinex 是否启用');
    assert.strictEqual(enabledToggle().closest('.admin-table-default'), null);
    assert.strictEqual(defaultToggle().closest('.admin-table-enabled'), null);

    enabledToggle().checked = false;
    enabledToggle().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await waitFor(() => state.savedPayloads.length === 1 && workflow.getState().view === 'mcp');
    assert.strictEqual(state.savedPayloads[0].servers[0].enabled, false);
    assert.strictEqual(state.savedPayloads[0].servers[0].toolsDefaultEnabled, false, 'disabling the service must preserve the independent default switch');
    assert.strictEqual(state.savedPayloads[0].servers[0].token, '');
    assert.strictEqual(state.servers[0].hasToken, true);
    assert.strictEqual(document.querySelector('.admin-mcp-card').classList.contains('is-disabled'), true);
    assert.strictEqual(enabledToggle().checked, false);
    assert.strictEqual(defaultToggle().checked, false);
    assert.match(document.getElementById('adminNotice').textContent, /已停用 Authinex/);

    defaultToggle().checked = true;
    defaultToggle().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await waitFor(() => state.savedPayloads.length === 2 && workflow.getState().view === 'mcp');
    assert.strictEqual(state.savedPayloads[1].servers[0].enabled, false, 'changing tool defaults must not re-enable the service');
    assert.strictEqual(state.savedPayloads[1].servers[0].toolsDefaultEnabled, true);
    assert.strictEqual(enabledToggle().checked, false);
    assert.strictEqual(defaultToggle().checked, true);
    assert.match(document.getElementById('adminNotice').textContent, /已开启 Authinex 的工具默认开启/);

    enabledToggle().checked = true;
    enabledToggle().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await waitFor(() => state.savedPayloads.length === 3 && workflow.getState().view === 'mcp');
    assert.strictEqual(state.savedPayloads[2].servers[0].enabled, true);
    assert.strictEqual(state.savedPayloads[2].servers[0].toolsDefaultEnabled, true);
    assert.strictEqual(document.querySelector('.admin-mcp-card').classList.contains('is-disabled'), false);
    const successNotice = document.getElementById('adminNotice');
    assert.match(successNotice.textContent, /已启用 Authinex/);
    assert.strictEqual(successNotice.getAttribute('role'), 'status');
    assert.ok(successNotice.querySelector('.admin-notice-close'), 'notices must expose an explicit close action');
    successNotice.querySelector('.admin-notice-close').click();
    assert.strictEqual(successNotice.hidden, true);
  } finally {
    dom.window.close();
  }
}

async function testAdminMcpToolDrawerShowsCompleteResponsiveCards() {
  const longDescription = '很长的说明'.repeat(24);
  const fixture = createWorkflowFixture({
    initialSession: {
      authenticated: true,
      user: { id: 'u-admin', username: 'admin', role: 'admin' },
      setupRequired: false,
    },
    servers: [{
      id: 'authinex',
      label: 'AuthineX平台',
      url: 'https://mcp.example.com/mcp',
      authMode: 'server',
      enabled: true,
      hasToken: true,
    }],
    tools: [
      { name: 'workflow_list', description: '短说明', risk: 'write', requiresApproval: false },
      { name: 'workflow_instance_list', description: longDescription, risk: 'write', requiresApproval: false },
      { name: 'work_item_list', description: '中等说明', risk: 'write', requiresApproval: false },
      { name: 'business_data_list', description: '列表说明', risk: 'read', requiresApproval: false },
    ],
  });
  const { dom, document, workflow } = fixture;
  try {
    workflow.init();
    await waitFor(() => workflow.getState().view === 'mcp' && document.querySelector('[data-admin-action="test"]'));
    document.querySelector('[data-admin-action="test"]').click();
    await waitFor(() => document.querySelectorAll('.admin-tool-card[data-tool-index]').length === 4);
    const grid = document.getElementById('adminToolCardGrid');
    assert.strictEqual(grid.querySelector('.admin-tool-column'), null, 'responsive masonry must not split cards into manual columns');
    assert.strictEqual([...grid.children].filter(child => child.classList.contains('admin-tool-card')).length, 4);
    const longCard = grid.querySelector('[data-tool-index="1"]');
    assert.strictEqual(longCard.querySelector('.admin-tool-desc').textContent, longDescription,
      'tool descriptions must render in full without ellipsis or line clamping');
    assert.strictEqual(longCard.querySelector('.admin-tool-desc').hasAttribute('title'), false);

    const search = document.getElementById('adminToolSearch');
    search.value = 'workflow_instance';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.strictEqual([...grid.querySelectorAll('.admin-tool-card')].filter(card => !card.hidden).length, 1);
    assert.strictEqual(document.getElementById('adminToolVisibleCount').textContent, '匹配 1 个工具');
    search.value = '';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.strictEqual([...grid.querySelectorAll('.admin-tool-card')].filter(card => !card.hidden).length, 4);

    const adminCss = fs.readFileSync(path.join(__dirname, '../../styles/admin.css'), 'utf8');
    const gridRule = adminCss.match(/\.admin-tool-grid\s*\{([^}]*)\}/s)?.[1] || '';
    const cardRule = adminCss.match(/\.admin-tool-card\s*\{([^}]*)\}/s)?.[1] || '';
    const descRule = adminCss.match(/\.admin-tool-desc\s*\{([^}]*)\}/s)?.[1] || '';
    const drawerRule = adminCss.match(/^\.admin-drawer\s*\{([^}]*)\}/m)?.[1] || '';
    const drawerBodyRule = adminCss.match(/^\.admin-drawer-body\s*\{([^}]*)\}/m)?.[1] || '';
    assert.match(gridRule, /column-width:\s*260px/);
    assert.match(gridRule, /column-gap:\s*10px/);
    assert.match(gridRule, /column-fill:\s*balance/);
    assert.match(cardRule, /break-inside:\s*avoid/);
    assert.match(drawerRule, /--drawer-canvas:\s*#[0-9a-f]{6}/i);
    assert.match(drawerBodyRule, /background:\s*var\(--drawer-canvas\)/, 'drawer body must use a distinct tinted canvas behind white tool cards');
    assert.match(cardRule, /border:\s*1px solid var\(--drawer-card-border\)/, 'tool cards need a clearly visible outline');
    assert.match(cardRule, /box-shadow:\s*var\(--drawer-card-shadow\)/, 'tool cards need visible separation from the drawer canvas');
    assert.match(descRule, /color:\s*var\(--drawer-muted-strong\)/, 'tool descriptions need stronger text contrast');
    assert.strictEqual(/grid-template-columns/.test(gridRule), false, 'tool cards must use masonry columns instead of fixed grid rows that leave large gaps');
    assert.match(descRule, /white-space:\s*pre-wrap/);
    assert.match(descRule, /overflow-wrap:\s*anywhere/);
    assert.strictEqual(/line-clamp|overflow:\s*hidden/.test(descRule), false, 'tool descriptions must stay fully visible');
  } finally {
    dom.window.close();
  }
}

async function testAdminMcpEditorSubmitPersistsServerChangeImmediately() {
  const temp = tempPlugins({
    mcpServers: {
      authinex: {
        type: 'http',
        label: 'Authinex',
        url: 'https://old.example.com/mcp',
        headers: { Authorization: 'Bearer stored-token', 'X-Tenant': 'demo' },
      },
    },
  });
  const html = fs.readFileSync(path.join(__dirname, '../../client/admin.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/admin' });
  const document = dom.window.document;
  try {
    const pluginService = createPluginService({
      configPath: temp.filePath,
      assertUrl: async () => true,
      fetchImpl: async () => { throw new Error('editor save must not call upstream'); },
      discoveryTtlMs: 0,
    });
    const service = {
      async getSession() {
        return {
          authenticated: true,
          user: { id: 'u-admin', username: 'admin', role: 'admin' },
          setupRequired: false,
        };
      },
      async listMcpServers() {
        return { servers: pluginService.adminServers() };
      },
      async saveMcpServers(payload) {
        const saved = await pluginService.saveMcpServers(payload.servers, { replaceInvalid: payload.replaceInvalid === true });
        return { servers: saved };
      },
      async testMcpServer(server) {
        return pluginService.testMcpServer(server);
      },
    };
    const workflow = adminWorkflowModule.createAdminWorkflow({ document, adminService: service, confirm: () => true });
    workflow.init();
    await waitFor(() => workflow.getState().view === 'mcp' && document.querySelector('[data-admin-action="edit"]'));
    document.querySelector('[data-admin-action="edit"]').click();
    assert.strictEqual(document.getElementById('adminEditorSaveBtn').textContent.trim(), '保存');
    assert.strictEqual(document.getElementById('adminServerHeaders'), null, 'extra headers must not clutter the editor form');
    document.getElementById('adminServerUrl').value = 'https://updated.example.com/mcp';
    assert.strictEqual(document.getElementById('adminServerBusinessScope'), null);
    document.getElementById('adminServerBusinessDescription').innerHTML = '<p>查询和创建<em>服务台工单</em></p><script>alert(1)</script>';
    const form = document.getElementById('adminMcpForm');
    assert.ok(form.querySelector('[name="serverId"]'), 'service id control must not use the reserved form property name "id"');
    Object.defineProperty(form, 'id', { value: document.getElementById('adminServerId'), configurable: true });
    const submitEvent = new dom.window.Event('submit', { bubbles: true, cancelable: true });
    form.dispatchEvent(submitEvent);
    assert.strictEqual(submitEvent.defaultPrevented, true, 'submit handling must not depend on a shadowable form.id property');
    await waitFor(() => workflow.getState().view === 'mcp' && temp.read().mcpServers.authinex.url === 'https://updated.example.com/mcp');

    const persisted = temp.read().mcpServers.authinex;
    assert.strictEqual(Object.prototype.hasOwnProperty.call(persisted, 'description'), false,
      'service description must be removed when saving through the admin editor');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(persisted, 'businessScope'), false,
      'editor save must persist only canonical businessDescription');
    assert.strictEqual(persisted.businessDescription, '<p>查询和创建<em>服务台工单</em></p>');
    assert.strictEqual(persisted.headers.Authorization, 'Bearer stored-token', 'blank Token must preserve the stored credential');
    assert.strictEqual(persisted.headers['X-Tenant'], 'demo', 'editor save must preserve hidden extra headers');
    assert.strictEqual(document.querySelector('.admin-mcp-card .admin-url-protocol').textContent, 'https://');
    assert.strictEqual(document.querySelector('.admin-mcp-card .admin-url-host').textContent, 'updated.example.com');
    assert.strictEqual(document.querySelector('.admin-mcp-card .admin-url-path').textContent, '/mcp');
    assert.strictEqual(document.querySelector('.admin-mcp-card .admin-mcp-url').textContent, 'https://updated.example.com/mcp');
    assert.strictEqual(document.querySelector('.admin-mcp-card .admin-mcp-scope'), null);
    assert.strictEqual(document.querySelector('.admin-mcp-card .admin-mcp-business-desc').textContent, '查询和创建服务台工单');
    assert.match(document.getElementById('adminNotice').textContent, /已更新并生效/);
  } finally {
    dom.window.close();
    temp.cleanup();
  }
}

async function testAdminMcpWorkflowShowsAccountViewForNonAdmin() {
  const fixture = createWorkflowFixture({
    initialSession: {
      authenticated: true,
      user: { id: 'u-user', username: 'user1', role: 'user' },
      setupRequired: false,
    },
  });
  const { document, workflow } = fixture;
  workflow.init();
  await waitFor(() => workflow.getState().view === 'account');
  assert.strictEqual(workflow.getState().view, 'account');
  assert.match(document.getElementById('adminBody').textContent, /当前账号不是管理员/);
  assert.strictEqual(document.querySelector('[data-admin-action="add"]'), null);
}

async function testAdminMcpEditorUsesSingleFormAndTokenControls() {
  const fixture = createWorkflowFixture({
    initialSession: {
      authenticated: true,
      user: { id: 'u-admin', username: 'admin', role: 'admin' },
      setupRequired: false,
    },
    servers: [{
      id: 'authinex',
      label: 'Authinex',
      businessDescription: '<p>查询<strong>工单进度</strong>并创建工单</p>',
      usageInstructions: '<p>查询工单时<strong>优先使用准确条件</strong>。</p>',
      url: 'https://mcp.example.com/authinex',
      authMode: 'server',
      enabled: true,
      hasToken: true,
      extraHeaderNames: ['X-Tenant'],
    }],
  });
  const { dom, document, state, workflow } = fixture;
  try {
    workflow.init();
    await waitFor(() => workflow.getState().view === 'mcp');
    document.querySelector('[data-admin-action="edit"]').click();
    assert.strictEqual(workflow.getState().view, 'editor');

    const form = document.getElementById('adminMcpForm');
    assert.ok(form, 'editor must render one form container');
    assert.deepStrictEqual(
      [...form.children].map(element => element.className),
      ['admin-editor-bar', 'admin-editor-test-result', 'admin-editor-body'],
      'single editor must keep the utility bar, test result slot, and fields in one form',
    );
    assert.strictEqual(document.querySelectorAll('.admin-form-section').length, 0, 'editor must not split into section cards');
    assert.strictEqual(document.querySelector('.admin-editor-aside'), null, 'editor must not keep a separate side rail');
    const bar = form.querySelector('.admin-editor-bar');
    assert.ok(bar, 'editor must keep one top utility bar');
    assert.ok(bar.querySelector('.admin-editor-bar-status .admin-editor-switch #adminServerEnabled'));
    assert.match(bar.querySelector('.admin-editor-status-note').textContent, /普通用户不可见/);
    assert.ok(bar.querySelector('.admin-editor-bar-actions #adminEditorTestBtn'));
    assert.ok(bar.querySelector('.admin-editor-bar-actions [data-admin-action="editor-cancel"]'));
    assert.ok(bar.querySelector('.admin-editor-bar-actions #adminEditorSaveBtn'));
    assert.strictEqual(document.querySelector('.admin-editor-head p').textContent.trim(), '修改服务配置，保存后立即生效。', 'editor header must keep one concise action hint');
    assert.strictEqual(document.getElementById('adminServerDescription'), null, 'service description field must be removed from the editor');
    assert.strictEqual(document.getElementById('adminServerBusinessScope'), null, 'editor must not render the retired business scope field');
    assert.strictEqual(document.getElementById('adminBody').textContent.includes('业务范围'), false,
      'editor copy must use only the unified business description concept');
    assert.strictEqual(form.querySelectorAll('.admin-rich-content[contenteditable="true"]').length, 2,
      'editor must expose rich-text business description and usage instruction fields');
    const richEditor = document.getElementById('adminServerBusinessDescription');
    assert.strictEqual(richEditor.tagName, 'DIV');
    assert.strictEqual(richEditor.getAttribute('contenteditable'), 'true');
    assert.strictEqual(richEditor.getAttribute('role'), 'textbox');
    assert.strictEqual(richEditor.getAttribute('aria-multiline'), 'true');
    assert.ok(richEditor.classList.contains('admin-rich-content'));
    assert.strictEqual(richEditor.innerHTML, '<p>查询<strong>工单进度</strong>并创建工单</p>');
    const businessGroup = richEditor.closest('.admin-editor-group');
    const businessGroupHead = businessGroup.querySelector('.admin-editor-group-head');
    assert.ok(businessGroupHead, 'business description must use the group heading instead of a duplicate field label');
    assert.match(businessGroupHead.querySelector('.admin-editor-group-hint').textContent, /Agent 选择服务/);
    assert.match(businessGroupHead.querySelector('.admin-editor-group-hint').textContent, /白名单清洗/);
    assert.strictEqual(businessGroup.querySelector('.admin-field-head'), null,
      'business description must not repeat a second field title below the group heading');
    assert.strictEqual(businessGroup.querySelector('.admin-editor-group-title').id, 'adminServerBusinessDescriptionLabel');
    const businessCounter = document.getElementById('adminBusinessDescriptionCount');
    assert.strictEqual(businessCounter.textContent, '11/2000');
    const usageEditor = document.getElementById('adminServerUsageInstructions');
    assert.ok(usageEditor && usageEditor.tagName === 'DIV', 'host usage instructions must render as a rich-text editor');
    assert.strictEqual(usageEditor.getAttribute('contenteditable'), 'true');
    assert.strictEqual(usageEditor.getAttribute('role'), 'textbox');
    assert.strictEqual(usageEditor.getAttribute('aria-labelledby'), 'adminServerUsageInstructionsLabel');
    assert.strictEqual(usageEditor.innerHTML, '<p>查询工单时<strong>优先使用准确条件</strong>。</p>');
    const usageCounter = document.getElementById('adminUsageInstructionsCount');
    assert.strictEqual(usageCounter.textContent, '14/4000');
    usageEditor.innerHTML = '<p>先查<strong>任务号</strong>，再决定是否查询状态。</p>';
    usageEditor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.strictEqual(usageCounter.textContent, '16/4000', 'usage instructions counter must follow plain text extracted from rich HTML');
    const usageToolbar = usageEditor.closest('.admin-rich-editor').querySelector('.admin-rich-toolbar');
    assert.ok(usageToolbar, 'usage instructions must retain the shared rich-text toolbar');
    assert.strictEqual(usageToolbar.getAttribute('aria-label'), '使用规范格式');
    const richToolbar = richEditor.closest('.admin-rich-editor').querySelector('.admin-rich-toolbar');
    assert.ok(richToolbar, 'business description must retain the rich-text toolbar');
    assert.strictEqual(richToolbar.getAttribute('aria-label'), '业务说明格式');
    richEditor.innerHTML = '<p>工单管理</p><p>项目管理</p><p>审批</p>';
    richEditor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.strictEqual(businessCounter.textContent, '12/2000', 'business description counter must follow plain text extracted from rich HTML');
    assert.deepStrictEqual(
      [...richToolbar.querySelectorAll('[data-rich-command]')].map(button => button.dataset.richCommand),
      ['bold', 'italic', 'underline', 'strikeThrough', 'insertUnorderedList', 'insertOrderedList', 'removeFormat'],
    );

    const originalExecCommand = document.execCommand;
    const execCalls = [];
    document.execCommand = (command, showUi, value) => {
      execCalls.push([command, showUi, value]);
      return true;
    };
    const boldButton = richToolbar.querySelector('[data-rich-command="bold"]');
    const toolbarMouseDown = new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true });
    boldButton.dispatchEvent(toolbarMouseDown);
    assert.strictEqual(toolbarMouseDown.defaultPrevented, true, 'toolbar clicks must preserve the editor selection');
    boldButton.click();
    assert.deepStrictEqual(execCalls, [['styleWithCSS', false, false], ['bold', false, null]]);

    execCalls.length = 0;
    const pasteEvent = new dom.window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        getData(type) {
          return type === 'text/html'
            ? '<p onclick="x">粘贴 <strong>内容</strong><script>alert(1)</script><img src=x onerror=x></p>'
            : '';
        },
      },
    });
    richEditor.dispatchEvent(pasteEvent);
    assert.strictEqual(pasteEvent.defaultPrevented, true);
    assert.deepStrictEqual(execCalls, [['insertHTML', false, '<p>粘贴 <strong>内容</strong></p>']]);
    execCalls.length = 0;
    const longPaste = new dom.window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(longPaste, 'clipboardData', {
      value: {
        getData(type) {
          return type === 'text/plain' ? '长'.repeat(2200) : '';
        },
      },
    });
    richEditor.dispatchEvent(longPaste);
    assert.strictEqual(longPaste.defaultPrevented, true);
    assert.strictEqual(execCalls.length, 1);
    assert.strictEqual(execCalls[0][0], 'insertText');
    assert.strictEqual(execCalls[0][2].length, 2000, 'large pastes must be limited to 2000 plain-text characters');
    execCalls.length = 0;
    const usagePaste = new dom.window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(usagePaste, 'clipboardData', {
      value: {
        getData(type) {
          return type === 'text/html'
            ? '<p onclick="x">使用 <strong>规范</strong><script>alert(1)</script></p>'
            : '';
        },
      },
    });
    usageEditor.dispatchEvent(usagePaste);
    assert.strictEqual(usagePaste.defaultPrevented, true);
    assert.deepStrictEqual(execCalls, [['insertHTML', false, '<p>使用 <strong>规范</strong></p>']],
      'usage instructions must use the rich-text paste sanitizer');
    document.execCommand = originalExecCommand;

    assert.ok(document.querySelector('.admin-editor-bar .admin-editor-switch #adminServerEnabled'));
    assert.match(document.querySelector('.admin-editor-bar .admin-editor-status-note').textContent, /普通用户不可见/);
    assert.match(document.querySelector('#adminServerId').closest('.admin-field').querySelector('.admin-field-hint').textContent, /mcpServers/);
    assert.match(document.querySelector('#adminServerUrl').closest('.admin-field').querySelector('.admin-field-hint').textContent, /HTTPS/);
    const hintedFields = [...form.querySelectorAll('.admin-field')]
      .filter(field => field.querySelector('.admin-field-hint'));
    assert.ok(hintedFields.length >= 4, 'labeled fields must keep concise field hints');
    for (const field of hintedFields) {
      const head = field.querySelector('.admin-field-head');
      const hint = field.querySelector('.admin-field-hint');
      assert.ok(head && hint, 'each description must stay inside its field header');
      assert.strictEqual(head.firstElementChild?.tagName, 'SPAN', 'field label must lead the shared row');
      assert.ok([...head.children].includes(hint), 'field hint must sit inline with its label');
      assert.strictEqual(field.firstElementChild, head, 'field hint must not create a separate row below the input label');
    }
    assert.ok(document.querySelector('.admin-editor-bar #adminEditorSaveBtn'));
    assert.ok(document.querySelector('.admin-editor-bar [data-admin-action="editor-cancel"]'));
    assert.strictEqual(document.querySelector('#adminBody [data-admin-tools-default-toggle]'), null, 'editor must not repeat the default-enabled switch');
    assert.strictEqual(document.getElementById('adminBody').textContent.includes('默认开启'), false, 'editor must not carry redundant default-setting copy');
    const editorDetailsButton = document.getElementById('adminEditorTestBtn');
    assert.strictEqual(editorDetailsButton.textContent.trim(), '工具详情');
    assert.strictEqual(
      [...document.querySelectorAll('button')].some(button => ['测试连接', '查看工具'].includes(button.textContent.trim())),
      false,
      'editor must expose only one tool-details entry',
    );
    assert.strictEqual(document.getElementById('adminEditorTestResult').innerHTML, '', 'editor test summary must stay hidden until a connection test runs');

    const token = document.getElementById('adminServerToken');
    const toggle = document.querySelector('[data-admin-action="toggle-token"]');
    assert.strictEqual(token.type, 'password');
    assert.strictEqual(token.value, '', 'stored server token must not be echoed');
    assert.strictEqual(toggle.disabled, true, 'toggle must be disabled until a new token is entered');
    assert.match(toggle.getAttribute('title'), /不回显/);
    toggle.click();
    assert.strictEqual(token.type, 'password', 'empty input must not pretend to reveal a stored token');
    token.value = 'new-server-token';
    token.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.strictEqual(toggle.disabled, false);
    toggle.click();
    assert.strictEqual(token.type, 'text');
    assert.strictEqual(toggle.textContent, '隐藏');
    toggle.click();
    assert.strictEqual(token.type, 'password');
    assert.strictEqual(toggle.textContent, '显示');
    token.value = '';
    token.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.strictEqual(toggle.disabled, true);
    assert.strictEqual(toggle.textContent, '显示');

    const authMode = document.getElementById('adminServerAuthMode');
    authMode.value = 'none';
    authMode.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.strictEqual(document.getElementById('adminServerTokenField').hidden, true);
    assert.ok(document.getElementById('adminAuthGrid').classList.contains('is-single'));
    authMode.value = 'client';
    authMode.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.strictEqual(document.getElementById('adminServerTokenField').hidden, false);
    assert.strictEqual(document.getElementById('adminAuthGrid').classList.contains('is-single'), false);
    assert.strictEqual(document.getElementById('adminServerTokenLabel').textContent, '客户端测试 Token');
    assert.match(document.getElementById('adminServerTokenHint').textContent, /仅用于工具发现/);

    editorDetailsButton.click();
    const drawer = document.getElementById('adminToolDrawer');
    await waitFor(() => !drawer.hidden && document.querySelectorAll('.admin-tool-card').length === 2);
    assert.strictEqual(state.testedServers.length, 1);
    const testSummary = document.querySelector('#adminEditorTestResult .admin-editor-test-status.is-success');
    assert.ok(testSummary, 'editor must show the latest connection test summary');
    assert.match(testSummary.textContent, /连接成功/);
    assert.match(testSummary.textContent, /发现 2 个工具/);
    document.querySelector('[data-admin-drawer-close]').click();
    assert.strictEqual(drawer.hidden, true);
    const restoredDetailsButton = document.getElementById('adminEditorTestBtn');
    assert.strictEqual(restoredDetailsButton.textContent.trim(), '工具详情');
    assert.strictEqual(restoredDetailsButton.disabled, false);
    restoredDetailsButton.click();
    assert.strictEqual(drawer.hidden, false);
    assert.strictEqual(state.testedServers.length, 1, 'cached details should reopen without retesting');
  } finally {
    dom.window.close();
  }
}
async function testAdminMcpEditorUsesSingleSpaciousSurface() {
  const fixture = createWorkflowFixture({
    initialSession: {
      authenticated: true,
      user: { id: 'u-admin', username: 'admin', role: 'admin' },
      setupRequired: false,
    },
    servers: [{
      id: 'authinex',
      label: 'Authinex',
      url: 'https://mcp.example.com/authinex',
      authMode: 'server',
      enabled: true,
      hasToken: true,
    }],
  });
  const { dom, document, workflow } = fixture;
  try {
    workflow.init();
    await waitFor(() => workflow.getState().view === 'mcp');
    document.querySelector('[data-admin-action="add"]').click();
    const form = document.getElementById('adminMcpForm');
    assert.ok(form, 'editor must render one form container');
    assert.strictEqual(document.getElementById('adminEditorSaveBtn').textContent.trim(), '保存');
    assert.strictEqual(document.getElementById('adminBody').textContent.includes('草稿'), false);
    assert.deepStrictEqual(
      [...form.children].map(element => element.className),
      ['admin-editor-bar', 'admin-editor-test-result', 'admin-editor-body'],
      'single editor must keep the utility bar, test result slot, and adaptive form body in one card',
    );
    const bar = form.querySelector('.admin-editor-bar');
    const body = form.querySelector('.admin-editor-body');
    assert.ok(bar && body, 'editor must render the utility bar and one adaptive form body');
    assert.ok(bar.querySelector('.admin-editor-switch #adminServerEnabled'), 'utility bar must own the enabled switch');
    assert.ok(bar.querySelector('#adminEditorTestBtn'), 'utility bar must keep the single tool-details entry');
    assert.ok(bar.querySelector('[data-admin-action="editor-cancel"]'), 'utility bar must keep cancel');
    assert.ok(bar.querySelector('#adminEditorSaveBtn'), 'utility bar must keep save');
    assert.strictEqual(form.querySelector('.admin-editor-aside'), null, 'editor must not keep a separate side rail');
    const groups = [...body.children].filter(element => element.classList.contains('admin-editor-group'));
    assert.strictEqual(groups.length, 4, 'editor body must contain four field groups');
    assert.deepStrictEqual(
      groups.map(group => group.querySelector('.admin-editor-group-title')?.textContent.trim()),
      ['基本信息', '连接与鉴权', '业务说明 可选', '使用规范 可选'],
      'field groups must follow the basic, connection, business-description, and usage-instructions order',
    );
    const basicGrid = groups[0].querySelector('.admin-editor-basic-grid');
    assert.ok(basicGrid?.querySelector('#adminServerId') && basicGrid.querySelector('#adminServerLabel'));
    const connectGrid = groups[1].querySelector('.admin-editor-connect-grid');
    assert.ok(connectGrid?.querySelector('#adminServerUrl') && connectGrid.querySelector('#adminAuthGrid'), 'connection row must keep URL and auth controls in one adaptive grid');
    const businessTitle = groups[2].querySelector('.admin-editor-group-head .admin-editor-group-title');
    assert.strictEqual(businessTitle?.tagName, 'H2', 'business description must lead the group as a single heading');
    assert.strictEqual(businessTitle.id, 'adminServerBusinessDescriptionLabel');
    assert.strictEqual(businessTitle.textContent.replace(/\s+/g, ' ').trim(), '业务说明 可选');
    assert.strictEqual(groups[2].querySelector('.admin-field-head'), null,
      'business description must not repeat a field-level title below the group heading');
    assert.ok(groups[2].querySelector('.admin-editor-group-head #adminBusinessDescriptionCount'),
      'business description character count must sit in the unified group heading');
    const routingGrid = groups[2].querySelector('.admin-editor-routing-grid');
    assert.ok(routingGrid?.querySelector('#adminServerBusinessDescription'), 'business description group must render the unified rich-text editor');
    assert.strictEqual(routingGrid.querySelector('#adminServerBusinessScope'), null, 'business scope editor must be removed');
    const usageTitle = groups[3].querySelector('.admin-editor-group-head .admin-editor-group-title');
    assert.strictEqual(usageTitle?.id, 'adminServerUsageInstructionsLabel');
    assert.strictEqual(usageTitle?.textContent.replace(/\s+/g, ' ').trim(), '使用规范 可选');
    assert.ok(groups[3].querySelector('#adminServerUsageInstructions'), 'usage instructions group must render the host usage editor');
    assert.strictEqual(document.getElementById('adminBody').textContent.includes('业务范围'), false);
    assert.strictEqual(form.querySelectorAll('textarea').length, 0, 'editor must not keep a plain textarea');
    assert.strictEqual(form.querySelectorAll('.admin-editor-routing-grid .admin-rich-editor .admin-rich-content[contenteditable="true"]').length, 2, 'routing must render two rich-text editors');
    assert.strictEqual(form.querySelectorAll('.admin-editor-routing-grid .admin-rich-toolbar').length, 2, 'both rich-text editors must expose one toolbar');
    assert.strictEqual(form.querySelectorAll('.admin-form-section, .admin-editor-side-card').length, 0);

    const adminCss = fs.readFileSync(path.join(__dirname, '../../styles/admin.css'), 'utf8');
    const formRule = adminCss.match(/\.admin-mcp-form\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(formRule, /overflow:\s*hidden/, 'the single form container must own the unified surface clipping');
    assert.match(formRule, /border:\s*1px solid #e2e7ef/, 'the form container must carry the single outer border');
    assert.match(adminCss, /\.admin-editor-view\s*\{[^}]*max-width:\s*1760px/s, 'editor must use the available wide workspace instead of leaving large side voids');
    assert.match(adminCss, /\.admin-editor-view\s*\{[^}]*container-type:\s*inline-size/s, 'editor width must drive the adaptive form grid');
    const subpageHeadRule = adminCss.match(/^\.admin-subpage-head\s*\{([^}]*)\}/ms)?.[1] || '';
    assert.match(subpageHeadRule, /align-items:\s*flex-start/, 'subpage header must top-align its heading and return action');
    assert.match(subpageHeadRule, /flex-wrap:\s*nowrap/, 'return action must stay beside the heading instead of creating a new row');
    const editorHeadRule = adminCss.match(/^\.admin-editor-head\s*\{([^}]*)\}/ms)?.[1] || '';
    assert.match(editorHeadRule, /align-items:\s*center/, 'desktop editor heading and return action must share one vertically centered row');
    const editorHeadingRule = adminCss.match(/^\.admin-editor-head \.admin-page-heading\s*\{([^}]*)\}/ms)?.[1] || '';
    assert.match(editorHeadingRule, /display:\s*flex/, 'editor title and subtitle must share one compact heading line');
    assert.match(editorHeadingRule, /align-items:\s*baseline/, 'editor subtitle must align with the title baseline');
    assert.match(editorHeadingRule, /flex-wrap:\s*wrap/, 'editor title and subtitle must wrap safely when space is tight');
    assert.match(editorHeadingRule, /gap:\s*3px 12px/, 'editor title and subtitle must stay separated without adding a second row');
    const editorHeadingTextRule = adminCss.match(/^\.admin-editor-head \.admin-page-heading p\s*\{([^}]*)\}/ms)?.[1] || '';
    assert.match(editorHeadingTextRule, /margin:\s*0/, 'inline editor subtitle must not reserve a separate row');
    assert.strictEqual(adminCss.includes('.admin-page-head-stacked'), false, 'editor header must not stack the return button on its own row');
    const backButtonRule = [...adminCss.matchAll(/^\.admin-back-btn\s*\{([^}]*)\}/gms)]
      .map(match => match[1])
      .find(rule => /border:/.test(rule)) || '';
    assert.match(backButtonRule, /border:\s*1px solid var\(--admin-border-strong\)/, 'return control must render as a secondary button instead of a bare link');
    assert.match(backButtonRule, /background:\s*var\(--admin-surface\)/);
    assert.match(backButtonRule, /border-radius:\s*8px/);
    assert.match(adminCss, /\.admin-back-btn svg\s*\{[^}]*stroke:\s*currentColor/s, 'return button must use a line icon');
    const groupHeadRule = adminCss.match(/^\.admin-editor-group-head\s*\{([^}]*)\}/ms)?.[1] || '';
    const groupMetaRule = adminCss.match(/^\.admin-editor-group-meta\s*\{([^}]*)\}/ms)?.[1] || '';
    assert.match(groupHeadRule, /justify-content:\s*space-between/, 'business title and metadata must share one header row');
    assert.match(groupHeadRule, /flex-wrap:\s*wrap/, 'business heading metadata must wrap on narrow widths');
    assert.match(groupMetaRule, /margin-left:\s*auto/, 'business metadata must align to the right of its heading');
    assert.match(adminCss, /\.admin-editor-bar\s*\{[^}]*justify-content:\s*space-between[^}]*padding:\s*11px 20px/s, 'utility bar must stay compact and keep actions apart');
    assert.match(adminCss, /\.admin-editor-body\s*\{[^}]*gap:\s*18px/s, 'editor groups must keep balanced vertical spacing');
    assert.match(adminCss, /\.admin-editor-body\s*\{[^}]*padding:\s*22px 28px 26px/s, 'editor body must keep spacious but compact padding');
    assert.match(adminCss, /\.admin-editor-group\s*\{[^}]*gap:\s*12px/s, 'fields inside each group must stay readable');
    assert.match(adminCss, /\.admin-editor-group \+ \.admin-editor-group\s*\{[^}]*padding-top:\s*18px[^}]*border-top:\s*1px solid #edf0f4/s, 'editor groups must be separated by one subtle rule');
    assert.match(adminCss, /\.admin-form-grid\s*\{[^}]*gap:\s*20px/s, 'editor grids must retain generous spacing');
    assert.match(adminCss, /\.admin-editor-auth-grid\s*\{[^}]*grid-template-columns:\s*minmax\(180px, \.68fr\) minmax\(0, 1\.32fr\)/s);
    assert.match(adminCss, /\.admin-editor-auth-grid\s*\{[^}]*gap:\s*16px/s);
    const adaptiveGridRule = adminCss.match(/\.admin-editor-connect-grid,\s*\.admin-editor-routing-grid\s*\{([^}]*)\}/s)?.[1] || '';
    assert.match(adaptiveGridRule, /grid-template-columns:\s*minmax\(0, 1fr\)/, 'adaptive editor grids must stack by default for narrow containers');
    const containerBlock = adminCss.match(/@container \(min-width: 901px\)\s*\{([\s\S]*?)\n\}/)?.[1] || '';
    assert.ok(containerBlock, 'editor must enable horizontal rows only when the card is wide enough');
    assert.match(containerBlock, /\.admin-editor-connect-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1\.08fr\) minmax\(0, 1\.12fr\)/s);
    assert.strictEqual(containerBlock.includes('.admin-editor-routing-grid'), false,
      'single business description editor must stay full-width at every card width');
    assert.match(adminCss, /\.admin-editor-routing-grid > \.admin-field\s*\{[^}]*min-width:\s*0/s,
      'single routing field must shrink safely');
    assert.strictEqual(adminCss.includes('.88fr'), false, 'legacy dual-column routing width must be removed');
    assert.strictEqual(/\.admin-editor-routing-grid > \.admin-field\s*\{[^}]*height:\s*100%/s.test(adminCss), false,
      'single routing field must not stretch to match a removed second column');
    assert.strictEqual(adminCss.includes('.admin-table-scope'), false, 'retired business scope column styles must be removed');
    assert.strictEqual(adminCss.includes('.admin-mcp-scope'), false, 'retired business scope cell styles must be removed');
    assert.match(adminCss, /\.admin-table \.admin-table-business\s*\{[^}]*width:\s*14%/s,
      'unified business description column must use the reclaimed column width');
    assert.match(adminCss, /\.admin-field-head\s*\{[^}]*display:\s*flex[^}]*align-items:\s*center[^}]*justify-content:\s*space-between/s, 'field hint must share one row with its label');
    assert.match(adminCss, /\.admin-field-head \.admin-field-hint\s*\{[^}]*white-space:\s*nowrap/s, 'inline field hints must stay on the label row');
    assert.strictEqual(adminCss.includes('.admin-editor-routing-grid .admin-field-hint'), false, 'routing hints must not reserve a separate block row');
    assert.strictEqual(adminCss.includes('.admin-editor-top'), false, 'legacy top workspace styles must be removed');
    assert.strictEqual(adminCss.includes('.admin-editor-aside'), false, 'legacy side rail styles must be removed');
    assert.strictEqual(adminCss.includes('.admin-editor-route'), false, 'legacy bottom routing styles must be removed');
    assert.strictEqual(adminCss.includes('.admin-editor-route-grid'), false, 'legacy routing grid styles must be removed');
    assert.strictEqual(adminCss.includes('.admin-editor-actions'), false, 'legacy footer action styles must be removed');
    assert.strictEqual(adminCss.includes('.admin-editor-layout'), false, 'legacy editor layout styles must be removed');
    assert.strictEqual(adminCss.includes('.admin-form-section'), false, 'section card styles must be removed');
    assert.strictEqual(adminCss.includes('.admin-editor-scope-field textarea'), false, 'legacy scope textarea styles must be removed');
    assert.match(adminCss, /\.admin-rich-toolbar\s*\{[^}]*gap:\s*3px[^}]*padding:\s*6px 8px/s, 'both rich-text toolbars must stay compact enough for one row');
    assert.match(adminCss, /\.admin-rich-editor\s*\{/, 'rich-text editor styles must remain');
    assert.match(adminCss, /\.admin-rich-toolbar\s*\{/, 'rich-text toolbar styles must remain');
    const richContentRule = adminCss.match(/^\.admin-rich-content\s*\{([^}]*)\}/m)?.[1] || '';
    assert.match(richContentRule, /min-height:\s*240px/, 'rich-text editor must retain generous writing space');
    assert.match(richContentRule, /overflow:\s*visible/, 'rich-text content must expand instead of clipping inside a scroll box');
    assert.strictEqual(/max-height/.test(richContentRule), false, 'rich-text content must not be capped by an internal max height');
    const mobileStart = adminCss.indexOf('@media (max-width: 760px)');
    const mobileCss = mobileStart >= 0 ? adminCss.slice(mobileStart) : '';
    assert.ok(mobileStart >= 0, 'editor must provide a tablet/mobile responsive layout');
    assert.match(mobileCss, /\.admin-subpage-head\s*\{[^}]*flex-direction:\s*row/s,
      'mobile subpage header must keep the return action beside the heading instead of creating a new row');
    assert.match(mobileCss, /\.admin-editor-head\s*\{[^}]*align-items:\s*flex-start/s,
      'mobile editor heading and return action must stay top-aligned in one compact header');
    assert.match(mobileCss, /\.admin-editor-head \.admin-page-heading\s*\{[^}]*flex-direction:\s*column/s,
      'mobile editor title and subtitle must stack beside the return button');
    assert.match(mobileCss, /\.admin-editor-head \.admin-back-btn\s*\{[^}]*align-self:\s*flex-start/s,
      'mobile return button must remain at the end of the compact header row');
    assert.match(mobileCss, /\.admin-editor-group-head\s*\{[^}]*align-items:\s*flex-start/s,
      'business heading must stack cleanly on narrow screens');
    assert.match(mobileCss, /\.admin-editor-group-meta\s*\{[^}]*width:\s*100%[^}]*margin-left:\s*0/s,
      'business metadata must occupy its own row on narrow screens');
    assert.match(mobileCss, /\.admin-editor-bar\s*\{[^}]*flex-direction:\s*column/s);
    assert.match(mobileCss, /\.admin-editor-bar-actions/);
    assert.match(mobileCss, /\.admin-editor-body\s*\{[^}]*padding:\s*20px 20px 24px/s);
    assert.match(mobileCss, /\.admin-editor-auth-grid/);
    assert.match(mobileCss, /\.admin-rich-content\s*\{[^}]*min-height:\s*200px/s);
    assert.match(mobileCss, /\.admin-table-business::before\s*\{[^}]*content:\s*attr\(data-label\)/s);
    assert.strictEqual(mobileCss.includes('.admin-table-scope'), false);
    assert.strictEqual(mobileCss.includes('.admin-mcp-scope'), false);
    const compactStart = adminCss.indexOf('@media (max-width: 520px)');
    const compactCss = compactStart >= 0 ? adminCss.slice(compactStart) : '';
    assert.match(compactCss, /\.admin-editor-bar-actions\s*\{[^}]*grid-template-columns/s);
    assert.ok(!/\.admin-editor-bar\s*\{[^}]*position:\s*(sticky|fixed)/s.test(adminCss), 'editor utility bar must stay in normal flow instead of covering fields');
  } finally {
    dom.window.close();
  }
}
async function testAdminMcpSubpageHeadersUseCompactBackButtonsAndSingleBusinessHeading() {
  const fixture = createWorkflowFixture({
    initialSession: {
      authenticated: true,
      user: { id: 'u-admin', username: 'admin', role: 'admin' },
      setupRequired: false,
    },
    servers: [{
      id: 'authinex',
      label: 'Authinex',
      businessDescription: '<p>查询工单</p>',
      url: 'https://mcp.example.com/authinex',
      authMode: 'server',
      enabled: true,
      hasToken: true,
    }],
  });
  const { dom, document, workflow } = fixture;
  try {
    workflow.init();
    await waitFor(() => workflow.getState().view === 'mcp' && document.querySelector('[data-admin-action="edit"]'));
    document.querySelector('[data-admin-action="edit"]').click();
    await waitFor(() => workflow.getState().view === 'editor' && document.getElementById('adminMcpForm'));

    const editorHeader = document.querySelector('.admin-editor-head');
    assert.ok(editorHeader?.classList.contains('admin-subpage-head'), 'editor header must use the compact subpage layout');
    assert.strictEqual(editorHeader.children.length, 2, 'editor header must contain only the heading block and return action');
    const editorHeading = editorHeader.firstElementChild;
    assert.ok(editorHeading?.matches('.admin-page-heading'), 'editor heading must lead the compact header row');
    assert.strictEqual(editorHeading.querySelector('h1')?.textContent.trim(), '编辑 MCP 服务');
    assert.strictEqual(editorHeading.querySelector('p')?.textContent.trim(), '修改服务配置，保存后立即生效。');
    const editorBack = editorHeader.lastElementChild;
    assert.ok(editorBack?.matches('.admin-back-btn[data-admin-action="editor-back"]'),
      'editor return action must sit beside the page heading instead of inside the title block');
    assert.strictEqual(editorBack.closest('.admin-page-heading'), null);
    assert.strictEqual(editorBack.previousElementSibling, editorHeading,
      'editor return button must follow the heading in the same compact header row');
    assert.strictEqual(editorBack.getAttribute('type'), 'button');
    assert.strictEqual(editorBack.textContent.trim(), '返回服务列表');
    const editorBackIcon = editorBack.querySelector('svg');
    assert.ok(editorBackIcon, 'return button must render a line icon instead of a text arrow');
    assert.strictEqual(editorBackIcon.getAttribute('aria-hidden'), 'true');

    const descriptionGroup = [...document.querySelectorAll('.admin-editor-group')]
      .find(group => group.querySelector('#adminServerBusinessDescription'));
    assert.ok(descriptionGroup, 'business description group must render');
    const groupHead = descriptionGroup.querySelector('.admin-editor-group-head');
    assert.ok(groupHead, 'business description must expose one shared group header');
    const title = groupHead.querySelector('.admin-editor-group-title');
    assert.strictEqual(title?.tagName, 'H2');
    assert.strictEqual(title?.id, 'adminServerBusinessDescriptionLabel');
    assert.strictEqual(title?.textContent.replace(/\s+/g, ' ').trim(), '业务说明 可选');
    assert.strictEqual(descriptionGroup.querySelector('.admin-field-head'), null,
      'business description must not repeat a field-level title under the group heading');
    assert.strictEqual(descriptionGroup.textContent.includes('业务路由'), false);
    const richEditor = descriptionGroup.querySelector('#adminServerBusinessDescription');
    assert.strictEqual(richEditor.getAttribute('aria-labelledby'), title.id);
    assert.ok(groupHead.querySelector('.admin-editor-group-hint')?.textContent.includes('Agent 选择服务'));
    assert.strictEqual(groupHead.querySelector('#adminBusinessDescriptionCount')?.textContent, '4/2000');

    editorBack.click();
    await waitFor(() => workflow.getState().view === 'mcp' && document.querySelector('[data-admin-action="import"]'));
    document.querySelector('[data-admin-action="import"]').click();
    await waitFor(() => workflow.getState().view === 'import' && document.getElementById('adminImportJson'));
    const importHeader = document.querySelector('.admin-import-view > .admin-page-head');
    assert.ok(importHeader?.classList.contains('admin-subpage-head'), 'import header must share the compact subpage layout');
    const importHeading = importHeader.firstElementChild;
    assert.ok(importHeading?.matches('.admin-page-heading'), 'import heading must lead the compact header row');
    const importBack = importHeader.lastElementChild;
    assert.ok(importBack?.matches('.admin-back-btn[data-admin-action="import-back"]'),
      'import return action must sit beside the page heading');
    assert.strictEqual(importBack.closest('.admin-page-heading'), null);
    assert.strictEqual(importBack.previousElementSibling, importHeading,
      'import return button must share the compact header row with its heading');
    assert.strictEqual(importBack.querySelector('svg')?.getAttribute('aria-hidden'), 'true');
    assert.strictEqual(importBack.textContent.trim(), '返回服务列表');
    importBack.click();
    await waitFor(() => workflow.getState().view === 'mcp');
  } finally {
    dom.window.close();
  }
}

async function testAdminMcpToolDrawerUsesReloadCopy() {
  const fixture = createWorkflowFixture({
    initialSession: {
      authenticated: true,
      user: { id: 'u-admin', username: 'admin', role: 'admin' },
      setupRequired: false,
    },
    servers: [{
      id: 'authinex',
      label: 'Authinex',
      url: 'https://mcp.example.com/mcp',
      authMode: 'server',
      enabled: true,
      hasToken: true,
    }],
    testConnected: false,
  });
  const { dom, document, state, workflow } = fixture;
  try {
    workflow.init();
    await waitFor(() => workflow.getState().view === 'mcp' && document.querySelector('[data-admin-action="test"]'));
    document.querySelector('[data-admin-action="test"]').click();
    const drawer = document.getElementById('adminToolDrawer');
    await waitFor(() => !drawer.hidden && drawer.querySelector('.admin-drawer-state.is-error'));
    const reload = drawer.querySelector('[data-admin-drawer-retest]');
    assert.ok(reload, 'failed detail state must expose a reload action');
    assert.strictEqual(reload.textContent.trim(), '重新加载');
    assert.strictEqual(drawer.textContent.includes('重新测试'), false);
    assert.strictEqual(state.testedServers.length, 1);
    reload.click();
    await waitFor(() => state.testedServers.length === 2 && drawer.querySelector('.admin-drawer-state.is-error'));
    assert.strictEqual(drawer.querySelector('[data-admin-drawer-retest]').textContent.trim(), '重新加载');
  } finally {
    dom.window.close();
  }
}
async function testAdminMcpEmptyStateExposesWorkingActions() {
  const fixture = createWorkflowFixture({
    initialSession: {
      authenticated: true,
      user: { id: 'u-admin', username: 'admin', role: 'admin' },
      setupRequired: false,
    },
    servers: [],
  });
  const { dom, document, workflow } = fixture;
  try {
    workflow.init();
    await waitFor(() => workflow.getState().view === 'mcp' && document.querySelector('.admin-empty-actions'));
    const empty = document.querySelector('.admin-empty');
    assert.ok(empty);
    assert.match(empty.textContent, /还没有 MCP 服务/);
    const emptyIcon = empty.querySelector('.admin-empty-icon');
    const mcpLogo = emptyIcon?.querySelector('.admin-mcp-logo');
    assert.ok(mcpLogo, 'empty state must render the MCP logo instead of a generic plus glyph');
    assert.strictEqual(mcpLogo.getAttribute('aria-hidden'), 'true');
    assert.strictEqual(mcpLogo.querySelectorAll('path').length, 3, 'empty state must use the official three-stroke MCP mark');
    assert.strictEqual(emptyIcon.textContent.trim(), '', 'empty state icon must not retain the generic plus text');
    const addButton = empty.querySelector('[data-admin-action="add"]');
    const importButton = empty.querySelector('[data-admin-action="import"]');
    assert.ok(addButton, 'empty state must expose a working add button');
    assert.ok(importButton, 'empty state must expose a working import button');
    assert.match(addButton.textContent, /新增 MCP 服务/);
    assert.match(importButton.textContent, /导入 JSON/);

    addButton.click();
    assert.strictEqual(workflow.getState().view, 'editor');
    document.querySelector('[data-admin-action="editor-cancel"]').click();
    assert.strictEqual(workflow.getState().view, 'mcp');
    document.querySelector('.admin-empty-actions [data-admin-action="import"]').click();
    assert.strictEqual(workflow.getState().view, 'import');
  } finally {
    dom.window.close();
  }
}

function testAdminMcpUiAndDeploymentWiring() {
  const indexHtml = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
  const indexDom = new JSDOM(indexHtml, { url: 'http://localhost/' });
  const indexDocument = indexDom.window.document;
  const entry = indexDocument.querySelector('.session-plugin-entry');
  const pluginButton = indexDocument.getElementById('pluginBtn');
  const configButton = indexDocument.querySelector('.composer-action-left #mcpConfigBtn');
  assert.strictEqual(entry, null, 'the sidebar MCP plugin entry must be removed');
  assert.strictEqual(pluginButton, null, 'the old sidebar plugin button must be removed');
  assert.ok(configButton, 'the composer toolbar must expose the MCP configuration entry');
  assert.strictEqual(indexDocument.querySelector('#accountAdminBtn'), null, 'chat UI must not expose an admin entry');
  assert.strictEqual(indexHtml.includes('accountAdminBtn'), false);
  assert.strictEqual(indexHtml.includes('accountModal'), false);
  assert.strictEqual(indexHtml.includes('client/services/admin-service.js'), false);
  assert.strictEqual(indexHtml.includes('client/features/admin/workflow.js'), false);
  assert.strictEqual(indexHtml.includes('styles/admin.css'), false);

  const adminHtml = fs.readFileSync(path.join(__dirname, '../../client/admin.html'), 'utf8');
  const adminDom = new JSDOM(adminHtml, { url: 'http://localhost/admin' });
  const adminDocument = adminDom.window.document;
  assert.ok(adminDocument.getElementById('adminBody'));
  assert.ok(adminDocument.querySelector('body.admin-page'));
  assert.strictEqual(adminHtml.includes('/styles/plugins.css'), false, 'admin page must not inherit chat/plugin modal styles');
  assert.ok(adminHtml.includes('/styles/admin.css'));
  assert.ok(adminHtml.includes('class="admin-shell"'));
  assert.ok(adminHtml.includes('id="adminPage"'));
  assert.ok(adminHtml.includes('/shared/rich-text.js'));
  assert.ok(adminHtml.includes('/client/services/admin-service.js'));
  assert.ok(adminHtml.includes('/client/features/admin/workflow.js'));
  const adminRichTextScript = adminHtml.indexOf('/shared/rich-text.js');
  const adminWorkflowScript = adminHtml.indexOf('/client/features/admin/workflow.js');
  assert.ok(adminRichTextScript > 0 && adminRichTextScript < adminWorkflowScript,
    'rich text sanitizer must load before the admin workflow');
  assert.ok(adminHtml.includes('返回聊天'));
  assert.strictEqual(adminDocument.title, 'ChatUI 管理后台');
  assert.strictEqual(adminDocument.querySelector('#adminPageTitle')?.textContent.trim(), '管理后台');
  assert.strictEqual(adminDocument.querySelector('#adminTopbarTitle')?.textContent.trim(), 'MCP 服务');
  assert.strictEqual(adminDocument.querySelector('.admin-topbar-badge')?.textContent.trim(), '管理员');
  assert.ok(adminDocument.querySelector('.admin-topbar-badge svg'));
  assert.ok(adminDocument.querySelector('.admin-topbar-divider'), 'topbar role and return link must be separated cleanly');
  assert.ok(adminDocument.querySelector('.admin-toplink svg'));
  assert.ok(adminDocument.querySelector('aside.admin-sidebar'), 'admin console must use a standard sidebar shell');
  assert.ok(adminDocument.querySelector('header.admin-topbar'), 'admin console must use a standard top bar');
  assert.ok(adminDocument.querySelector('main.admin-main'));
  assert.strictEqual(adminDocument.querySelectorAll('.admin-nav-item').length, 2);
  assert.deepStrictEqual(
    [...adminDocument.querySelectorAll('.admin-nav-item')].map(item => item.textContent.trim()),
    ['MCP 服务', '联网搜索'],
  );
  assert.strictEqual(adminDocument.querySelector('[data-admin-nav="web-search"]')?.getAttribute('href'), '/admin?view=web-search');
  assert.ok(adminDocument.querySelector('.admin-sidebar-account'));
  assert.ok(adminDocument.getElementById('adminSidebarUser'));
  assert.ok(adminDocument.getElementById('adminSidebarLogout'));
  assert.ok(adminDocument.querySelector('#adminSidebarLogout svg'));
  assert.ok(adminDocument.getElementById('adminToolDrawer'));
  assert.strictEqual(adminDocument.getElementById('adminToolDrawer').hidden, true);
  assert.strictEqual(adminDocument.querySelector('#adminToolDrawer .admin-drawer-panel')?.getAttribute('role'), 'dialog');
  assert.strictEqual(adminDocument.querySelector('.admin-footer')?.textContent.trim(), 'ChatUI 管理后台');
  assert.strictEqual(adminHtml.includes('MCP ADMIN'), false, 'admin shell must not brand the whole console as MCP-only');
  assert.strictEqual(adminHtml.includes('MCP 管理后台'), false, 'admin shell must not brand the whole console as MCP-only');

  const adminCss = fs.readFileSync(path.join(__dirname, '../../styles/admin.css'), 'utf8');
  assert.match(adminCss, /\.admin-sidebar/);
  assert.match(adminCss, /\.admin-topbar/);
  assert.match(adminCss, /\.admin-dashboard-head/);
  assert.match(adminCss, /\.admin-stat-grid/);
  assert.match(adminCss, /\.admin-stat-copy/);
  assert.match(adminCss, /\.admin-url-host/);
  assert.match(adminCss, /\.admin-url-path/);
  assert.match(adminCss, /\.admin-action-with-icon/);
  assert.match(adminCss, /\.admin-action-btn\.is-quiet/);
  assert.strictEqual(adminCss.includes('.admin-action-btn.is-accent'), false, 'connected details action must not keep a separate accent pill style');
  assert.match(adminCss, /@media \(min-width: 1001px\) and \(max-width: 1180px\)/);
  assert.match(adminCss, /@media \(max-width: 760px\)/);
  assert.match(adminCss, /\.admin-table/);
  assert.match(adminCss, /\.admin-panel/);
  assert.match(adminCss, /\.admin-auth-view/);
  assert.match(adminCss, /\.admin-mcp-actions/);
  assert.match(adminCss, /\.admin-empty-actions/);
  assert.match(adminCss, /\.admin-empty-icon \.admin-mcp-logo/);
  assert.match(adminCss, /\.admin-editor-view/);
  assert.match(adminCss, /\.admin-web-search-view/);
  assert.match(adminCss, /\.admin-web-search-form/);
  assert.match(adminCss, /\.admin-web-search-fields\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/s,
    'web search fields must keep URL, API Key, and model in one compact row');
  assert.match(adminCss, /\.admin-editor-bar/);
  assert.match(adminCss, /\.admin-editor-body/);
  assert.match(adminCss, /\.admin-editor-group/);
  assert.match(adminCss, /\.admin-editor-connect-grid/);
  assert.match(adminCss, /\.admin-editor-routing-grid/);
  assert.strictEqual(adminCss.includes('.admin-table-scope'), false, 'retired business scope column styles must be removed');
  assert.strictEqual(adminCss.includes('.admin-mcp-scope'), false, 'retired business scope cell styles must be removed');
  assert.match(adminCss, /\.admin-table-business/);
  assert.match(adminCss, /\.admin-mcp-business-desc/);
  assert.match(adminCss, /\.admin-table-enabled/);
  assert.match(adminCss, /\.admin-table-default/);
  assert.strictEqual(adminCss.includes('.admin-status-stack'), false, 'enabled and default switches must each stay on one line');
  assert.match(adminCss, /\.admin-badges-inline/);
  assert.match(adminCss, /\.admin-table\s*\{[^}]*table-layout:\s*fixed/s);
  assert.match(adminCss, /\.admin-table\s*\{[^}]*min-width:\s*1120px/s);
  assert.match(adminCss, /\.admin-table td\s*\{[^}]*padding:\s*10px/s);
  assert.match(adminCss, /\.admin-mcp-title\s*\{[^}]*white-space:\s*nowrap/s);
  assert.match(adminCss, /\.admin-mcp-url\s*\{[^}]*display:\s*flex/s);
  const endpointColumnRule = adminCss.match(/\.admin-table \.admin-table-endpoint\s*\{([^}]*)\}/s)?.[1] || '';
  assert.match(endpointColumnRule, /width:\s*24%/, 'endpoint column must reserve enough width for complete MCP URLs');
  assert.match(endpointColumnRule, /overflow:\s*visible/);
  assert.match(endpointColumnRule, /text-overflow:\s*clip/);
  assert.match(endpointColumnRule, /white-space:\s*normal/);
  const endpointUrlRule = adminCss.match(/\.admin-mcp-url\s*\{([^}]*)\}/s)?.[1] || '';
  assert.match(endpointUrlRule, /flex-wrap:\s*wrap/, 'MCP URL must wrap instead of truncating when space is tight');
  assert.match(endpointUrlRule, /font-size:\s*10\.5px/);
  assert.strictEqual(/overflow:\s*hidden/.test(endpointUrlRule), false, 'MCP URL must not clip host or path');
  const endpointUrlPartRule = adminCss.match(/\.admin-mcp-url > span\s*\{([^}]*)\}/s)?.[1] || '';
  assert.match(endpointUrlPartRule, /overflow-wrap:\s*anywhere/);
  assert.strictEqual(/text-overflow:\s*ellipsis/.test(endpointUrlPartRule), false, 'MCP URL segments must not use ellipsis truncation');
  assert.match(adminCss, /\.admin-url-protocol/);
  assert.strictEqual(adminCss.includes('.admin-mcp-routing'), false, 'legacy stacked routing block styles must be removed');
  assert.strictEqual(adminCss.includes('.admin-badges-stack'), false, 'legacy stacked auth badge styles must be removed');
  assert.match(adminCss, /\.admin-form-grid\s*\{[^}]*gap:\s*20px/s, 'editor grids must retain generous spacing');
  assert.match(adminCss, /\.admin-editor-auth-grid\s*\{[^}]*grid-template-columns:\s*minmax\(180px, \.68fr\) minmax\(0, 1\.32fr\)/s);
  assert.match(adminCss, /\.admin-switch-card/);
  assert.match(adminCss, /\.admin-editor-switch/);
  assert.match(adminCss, /\.admin-input-inline-btn/);
  assert.match(adminCss, /\.admin-editor-bar/);
  assert.match(adminCss, /\.admin-editor-body\s*\{[^}]*gap:\s*18px/s, 'editor body must keep balanced spacing');
  assert.match(adminCss, /\.admin-editor-body\s*\{[^}]*padding:\s*22px 28px 26px/s, 'editor body must keep spacious but compact padding');
  assert.match(adminCss, /\.admin-editor-group \+ \.admin-editor-group\s*\{[^}]*padding-top:\s*18px[^}]*border-top:\s*1px solid #edf0f4/s, 'editor groups must be separated by one subtle rule');
  assert.match(adminCss, /\.admin-editor-view\s*\{[^}]*max-width:\s*1760px/s, 'editor must use the available wide workspace');
  assert.match(adminCss, /\.admin-editor-view\s*\{[^}]*container-type:\s*inline-size/s, 'editor width must drive adaptive form rows');
  assert.match(adminCss, /@container \(min-width: 901px\)/);
  const containerBlock = adminCss.match(/@container \(min-width: 901px\)\s*\{([\s\S]*?)\n\}/)?.[1] || '';
  assert.ok(containerBlock, 'editor must keep a container-query block for adaptive connection fields');
  assert.match(containerBlock, /grid-template-columns:\s*minmax\(0, 1\.08fr\) minmax\(0, 1\.12fr\)/);
  assert.strictEqual(containerBlock.includes('.admin-editor-routing-grid'), false,
    'single business description editor must stay full-width inside wide containers');
  assert.match(adminCss, /\.admin-editor-routing-grid > \.admin-field\s*\{[^}]*min-width:\s*0/s);
  assert.strictEqual(adminCss.includes('.88fr'), false, 'legacy two-column routing width must be removed');
  assert.strictEqual(adminCss.includes('.admin-editor-routing-grid > .admin-field {\n    height: 100%'), false);
  const businessColumnRule = adminCss.match(/\.admin-table \.admin-table-business\s*\{([^}]*)\}/s)?.[1] || '';
  assert.match(businessColumnRule, /width:\s*14%/, 'unified business description column must use the reclaimed width');
  assert.match(adminCss, /\.admin-field-head\s*\{[^}]*display:\s*flex[^}]*align-items:\s*center[^}]*justify-content:\s*space-between/s, 'field labels and hints must share one row');
  assert.match(adminCss, /\.admin-field-head \.admin-field-hint\s*\{[^}]*white-space:\s*nowrap/s, 'inline field hints must not wrap under labels');
  assert.strictEqual(adminCss.includes('.admin-editor-routing-grid .admin-field-hint'), false, 'routing hints must not reserve a separate block row');
  assert.match(adminCss, /\.admin-rich-editor\s*\{/, 'rich-text editor styles must remain');
  assert.match(adminCss, /\.admin-rich-toolbar\s*\{/, 'rich-text toolbar styles must remain');
  assert.match(adminCss, /\.admin-rich-content\s*\{[^}]*min-height:\s*240px/s, 'rich-text editor must retain ample writing space');
  assert.strictEqual(adminCss.includes('.admin-editor-scope-field textarea'), false, 'legacy scope textarea styles must be removed');
  assert.match(adminCss, /\.admin-char-count/);
  assert.match(adminCss, /@media \(max-width: 760px\)/);
  assert.strictEqual(adminCss.includes('.admin-header-chips'), false, 'editor must not keep the removed extra-header field');
  assert.strictEqual(adminCss.includes('.admin-tip-list'), false, 'editor must not keep the removed verbose tip list');
  assert.strictEqual(adminCss.includes('.admin-editor-layout'), false, 'legacy editor layout styles must be removed');
  assert.strictEqual(adminCss.includes('.admin-editor-side-card'), false, 'nested editor side card styles must be removed');
  assert.strictEqual(adminCss.includes('.admin-editor-top'), false, 'legacy top workspace styles must be removed');
  assert.strictEqual(adminCss.includes('.admin-editor-aside'), false, 'legacy side rail styles must be removed');
  assert.strictEqual(adminCss.includes('.admin-editor-route'), false, 'legacy routing section styles must be removed');
  assert.strictEqual(adminCss.includes('.admin-editor-actions'), false, 'legacy footer action styles must be removed');
  assert.strictEqual(adminCss.includes('.admin-form-section'), false, 'editor section card styles must be removed');
  assert.strictEqual(adminCss.includes('@media (max-width: 1160px)'), false, 'legacy medium-width rail breakpoint must be removed');
  assert.ok(!/\.admin-editor-bar\s*\{[^}]*position:\s*(sticky|fixed)/s.test(adminCss), 'editor utility bar must stay in normal flow instead of covering fields');
  assert.match(adminCss, /\.admin-drawer/);
  assert.match(adminCss, /\.admin-tool-search/);
  assert.match(adminCss, /\.admin-risk-badge/);
  assert.match(adminCss, /\.admin-tool-grid/);
  assert.match(adminCss, /\.admin-drawer\s*\{[^}]*color-scheme:\s*light/s, 'tool drawer must use a light color scheme');
  assert.strictEqual(adminCss.includes('color-scheme: dark'), false, 'dark console drawer styles must be removed');
  assert.strictEqual(adminCss.includes('admin-drawer-scan'), false, 'scan-line drawer animation must be removed');
  assert.strictEqual(adminCss.includes('.admin-tool-column'), false, 'tool drawer must rely on CSS masonry columns instead of manual columns');
  const noticeRule = adminCss.match(/^\.admin-notice\s*\{([^}]*)\}/m)?.[1] || '';
  assert.strictEqual(adminCss.includes('.admin-mode-auth .admin-notice'), false, 'auth mode must not override the floating notice layout');
  assert.match(noticeRule, /position:\s*fixed/, 'admin notices must overlay the page instead of shifting content');
  assert.match(noticeRule, /right:\s*24px/);
  assert.match(noticeRule, /bottom:\s*24px/);
  assert.match(adminCss, /\.admin-notice-close\s*\{/);
  const toolGridRule = adminCss.match(/\.admin-tool-grid\s*\{([^}]*)\}/s)?.[1] || '';
  const toolCardRule = adminCss.match(/\.admin-tool-card\s*\{([^}]*)\}/s)?.[1] || '';
  const toolCardHoverRule = adminCss.match(/^\.admin-tool-card:hover\s*\{([^}]*)\}/m)?.[1] || '';
  const drawerRule = adminCss.match(/^\.admin-drawer\s*\{([^}]*)\}/m)?.[1] || '';
  const drawerPanelRule = adminCss.match(/^\.admin-drawer-panel\s*\{([^}]*)\}/m)?.[1] || '';
  const drawerBodyRule = adminCss.match(/^\.admin-drawer-body\s*\{([^}]*)\}/m)?.[1] || '';
  const drawerCanvas = drawerRule.match(/--drawer-canvas:\s*([^;]+);/i)?.[1]?.trim().toLowerCase() || '';
  const drawerSurface = drawerRule.match(/--drawer-surface:\s*([^;]+);/i)?.[1]?.trim().toLowerCase() || '';
  const mobileStart = adminCss.indexOf('@media (max-width: 700px)');
  const mobileDrawerCss = mobileStart >= 0 ? adminCss.slice(mobileStart, mobileStart + 1400) : '';
  assert.match(drawerRule, /display:\s*grid/, 'tool details must render as a centered modal layer');
  assert.match(drawerRule, /place-items:\s*center/);
  assert.match(drawerRule, /padding:\s*24px/);
  assert.match(drawerPanelRule, /position:\s*relative/);
  assert.match(drawerPanelRule, /width:\s*min\(880px,\s*100%\)/);
  assert.match(drawerPanelRule, /height:\s*min\(84vh,\s*760px\)/);
  assert.match(drawerPanelRule, /border-radius:\s*16px/);
  assert.match(drawerPanelRule, /animation:\s*admin-modal-in/);
  assert.match(adminCss, /@keyframes admin-modal-in\s*\{/);
  assert.strictEqual(adminCss.includes('admin-drawer-in'), false, 'side-drawer slide animation must be replaced by centered modal motion');
  assert.strictEqual(/\.admin-drawer-panel\s*\{[^}]*border-radius:\s*16px\s+0\s+0\s+16px/s.test(adminCss), false, 'centered modal must not keep the right-edge drawer shape');
  assert.match(mobileDrawerCss, /\.admin-drawer\s*\{[^}]*padding:\s*12px/s, 'narrow screens must keep a centered modal margin');
  assert.match(mobileDrawerCss, /\.admin-drawer-panel\s*\{[^}]*border-radius:\s*14px/s);
  assert.match(toolGridRule, /column-width:\s*260px/, 'tool columns must adapt to the available modal width');
  assert.match(toolGridRule, /column-fill:\s*balance/);
  assert.match(toolCardRule, /break-inside:\s*avoid/, 'variable-height cards must pack without large row gaps or internal splits');
  assert.ok(drawerCanvas && drawerCanvas !== drawerSurface, 'tool card canvas must differ from the white card surface');
  assert.match(drawerBodyRule, /background:\s*var\(--drawer-canvas\)/);
  assert.match(toolCardRule, /border:\s*1px solid var\(--drawer-card-border\)/);
  assert.match(toolCardRule, /box-shadow:\s*var\(--drawer-card-shadow\)/);
  assert.match(toolCardHoverRule, /border-color:\s*var\(--drawer-card-border-hover\)/);
  const toolDescRule = adminCss.match(/\.admin-tool-desc\s*\{([^}]*)\}/s)?.[1] || '';
  assert.match(toolDescRule, /color:\s*var\(--drawer-muted-strong\)/);
  assert.match(toolDescRule, /white-space:\s*pre-wrap/);
  assert.match(toolDescRule, /overflow-wrap:\s*anywhere/);
  assert.strictEqual(/line-clamp|overflow:\s*hidden/.test(toolDescRule), false, 'tool descriptions must stay fully visible');
  assert.match(adminCss, /\.admin-tool-card/);
  assert.ok(!/\.admin-tool-card\s*\{[^}]*height:\s*100%/s.test(adminCss), 'tool cards must size to their own content');
  assert.strictEqual(adminCss.includes('.admin-save-bar'), false, 'direct-save workflow must not keep batch save-bar styles');
  const topbarBadgeRule = adminCss.match(/\.admin-topbar-badge\s*\{([^}]*)\}/)?.[1] || '';
  const topbarLinkRule = adminCss.match(/\.admin-toplink\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(topbarBadgeRule, /height:\s*32px/);
  assert.match(topbarBadgeRule, /border:\s*0/);
  assert.match(topbarBadgeRule, /background:\s*transparent/);
  assert.match(topbarLinkRule, /height:\s*32px/);
  assert.match(topbarLinkRule, /border:\s*0/);
  assert.match(topbarLinkRule, /background:\s*transparent/);
  assert.match(adminCss, /\.admin-topbar-divider\s*\{/);

  const adminWorkflowSource = fs.readFileSync(path.join(__dirname, '../../client/features/admin/workflow.js'), 'utf8');
  assert.strictEqual(adminWorkflowSource.includes('更新草稿'), false, 'editor must not label direct persistence as a draft update');
  assert.strictEqual(adminWorkflowSource.includes('草稿'), false, 'admin MCP workflow must not expose draft terminology');
  assert.strictEqual(adminWorkflowSource.includes('adminServerBusinessScope'), false, 'retired business scope editor must be removed');
  assert.strictEqual(adminWorkflowSource.includes('adminBusinessScopeCount'), false, 'retired business scope counter must be removed');
  assert.ok(adminWorkflowSource.includes('id="adminServerBusinessDescription"'));
  assert.ok(adminWorkflowSource.includes('id="adminServerUsageInstructions"'), 'admin editor must include the host usage instructions field');
  assert.strictEqual((adminWorkflowSource.match(/contenteditable="true"/g) || []).length, 2, 'business description and usage instructions must both use contenteditable rich-text editors');
  assert.ok(adminWorkflowSource.includes("richToolbar('业务说明格式')"), 'business description must render one shared rich-text toolbar');
  assert.ok(adminWorkflowSource.includes("richToolbar('使用规范格式')"), 'usage instructions must render one shared rich-text toolbar');
  assert.strictEqual(adminWorkflowSource.includes('业务范围'), false, 'admin workflow must not expose the retired business scope wording');
  assert.strictEqual(adminWorkflowSource.includes('业务路由'), false, 'editor must not expose a second business-routing heading');
  assert.strictEqual((adminWorkflowSource.match(/admin-subpage-head/g) || []).length, 2,
    'editor and import headers must share the compact subpage header');
  assert.strictEqual(adminWorkflowSource.includes('admin-page-head-stacked'), false,
    'editor and import headers must not stack the return button on a separate row');
  assert.strictEqual((adminWorkflowSource.match(/class="admin-back-btn"/g) || []).length, 2,
    'editor and import must share the styled return button');
  assert.strictEqual((adminWorkflowSource.match(/<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 5-7 7 7 7"\/><path d="M5 12h14"\/><\/svg>/g) || []).length, 2,
    'both return buttons must use the shared arrow icon');
  assert.strictEqual((adminWorkflowSource.match(/admin-editor-group-head/g) || []).length, 2,
    'business description and usage instructions must each render one unified group heading');
  assert.strictEqual(adminWorkflowSource.includes('业务描述'), false, 'admin workflow must use only the unified business description wording');
  assert.strictEqual(adminWorkflowSource.includes('admin-table-scope'), false);
  assert.strictEqual(adminWorkflowSource.includes('admin-mcp-scope'), false);
  assert.ok(adminWorkflowSource.includes('mergeBusinessDescriptions'), 'admin import and load must keep legacy businessScope compatibility');
  assert.ok(adminWorkflowSource.includes('data-admin-action="rich-format"'), 'editor must keep rich-text toolbar actions');
  assert.ok(adminWorkflowSource.includes('class="admin-editor-bar"'), 'editor must keep the unified utility bar');
  assert.ok(adminWorkflowSource.includes('class="admin-editor-body"'), 'editor must keep one full-width field body');
  assert.ok(adminWorkflowSource.includes('class="admin-editor-group"'), 'editor must keep full-width field groups');
  assert.ok(adminWorkflowSource.includes('class="admin-editor-connect-grid"'), 'connection fields must share one compact adaptive row');
  assert.ok(adminWorkflowSource.includes('class="admin-editor-routing-grid"'), 'business description must use one full-width routing grid');
  assert.strictEqual(adminWorkflowSource.includes('autoGrowScopeTextarea'), false, 'legacy textarea auto-grow helper must be removed');
  assert.strictEqual(adminWorkflowSource.includes('admin-editor-aside'), false, 'editor must not render a separate side rail');
  assert.strictEqual(adminWorkflowSource.includes('admin-editor-route'), false, 'editor must not render a separate routing grid');
  assert.strictEqual(adminWorkflowSource.includes('admin-form-section'), false, 'editor must not render section cards');
  assert.strictEqual(adminWorkflowSource.includes('adminServerHeaders'), false, 'editor must not render an extra-headers input');
  assert.strictEqual(adminWorkflowSource.includes('重新测试'), false, 'tool details action copy must use reload terminology');
  assert.ok(adminWorkflowSource.includes('重新加载'));
  assert.ok(adminWorkflowSource.includes('data-admin-enabled-toggle'));
  assert.ok(adminWorkflowSource.includes('data-admin-tools-default-toggle'));

  const pluginWorkflow = fs.readFileSync(path.join(__dirname, '../../client/features/plugins/workflow.js'), 'utf8');
  assert.ok(pluginWorkflow.includes("'chatui:plugins-changed'"));

  const gitignore = fs.readFileSync(path.join(__dirname, '../../.gitignore'), 'utf8');
  const dockerignore = fs.readFileSync(path.join(__dirname, '../../.dockerignore'), 'utf8');
  assert.ok(gitignore.includes('data/chatui.sqlite'));
  assert.ok(dockerignore.includes('data/chatui.sqlite'));
  const dockerfile = fs.readFileSync(path.join(__dirname, '../../Dockerfile'), 'utf8');
  assert.ok(dockerfile.includes('COPY client ./client'));
  assert.ok(dockerfile.includes('chown -R node:node /app/data'));
  const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8'));
  assert.ok(packageJson.dependencies['sql.js']);
}

async function testAdminPageAutoInitializesFromModuleRegistry() {
  const html = fs.readFileSync(path.join(__dirname, '../../client/admin.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/admin', runScripts: 'outside-only' });
  try {
    dom.window.fetch = async url => {
      if (url === '/api/auth/session') {
        return jsonResponse({ authenticated: false, user: null, setupRequired: true });
      }
      return jsonResponse({ error: { code: 'AUTH_REQUIRED', message: '请先登录管理员账号' } }, 401);
    };
    dom.window.eval(fs.readFileSync(path.join(__dirname, '../../client/runtime/module-registry.js'), 'utf8'));
    dom.window.eval(fs.readFileSync(path.join(__dirname, '../../shared/rich-text.js'), 'utf8'));
    const registry = dom.window[Symbol.for('chatui.module-registry.v1')];
    assert.strictEqual(typeof registry?.get?.('richText')?.sanitizeRichText, 'function');
    dom.window.eval(fs.readFileSync(path.join(__dirname, '../../client/services/admin-service.js'), 'utf8'));
    dom.window.eval(fs.readFileSync(path.join(__dirname, '../../client/features/admin/workflow.js'), 'utf8'));
    await waitFor(() => !!dom.window.document.getElementById('adminAuthForm'));
    assert.ok(dom.window.document.getElementById('adminBody').textContent.includes('创建管理员账号'));
    assert.strictEqual(dom.window.document.getElementById('accountAdminBtn'), null);
    assert.strictEqual(dom.window.document.querySelector('.sr-only'), null, 'auth form must not render an unexplained hidden input');
    assert.strictEqual(dom.window.document.querySelectorAll('#adminAuthForm input').length, 3);
    assert.strictEqual(dom.window.document.querySelector('[data-admin-action="auth-tab"]'), null);
    assert.strictEqual(dom.window.document.querySelector('[data-tab="register"]'), null);
  } finally {
    dom.window.close();
  }
}

async function testAdminWorkflowHidesRegistrationAfterAdminExists() {
  const fixture = createWorkflowFixture({
    initialSession: { authenticated: false, user: null, setupRequired: false },
  });
  const { dom, document, workflow } = fixture;
  try {
    workflow.init();
    await waitFor(() => workflow.getState().view === 'auth');
    assert.strictEqual(workflow.getState().authTab, 'login');
    assert.strictEqual(document.querySelector('[data-admin-action="auth-tab"]'), null);
    assert.strictEqual(document.querySelector('[data-tab="register"]'), null);
    assert.strictEqual(document.getElementById('adminPasswordConfirm'), null);
    assert.strictEqual(document.querySelectorAll('#adminAuthForm input').length, 2);
    const copy = document.getElementById('adminBody').textContent;
    assert.ok(copy.includes('登录管理后台'));
    assert.ok(copy.includes('管理 ChatUI 系统配置'));
    assert.strictEqual(copy.includes('注册'), false, 'registration entry must stay hidden after the admin exists');
    assert.strictEqual(copy.includes('配置 MCP 服务'), false, 'auth copy must describe the generic admin console, not its current MCP module');
  } finally {
    dom.window.close();
  }
}

function testAdminPageIsServedAtAdminRoute() {
  const projectRoot = path.join(__dirname, '../..');
  const rootWithSep = projectRoot.endsWith(path.sep) ? projectRoot : projectRoot + path.sep;
  function requestStatic(url, method = 'GET') {
    const response = {
      status: 0,
      headers: {},
      body: '',
      writeHead(status, headers = {}) { this.status = status; this.headers = headers; return this; },
      end(body = '') { this.body = Buffer.isBuffer(body) ? body.toString('utf8') : String(body || ''); },
    };
    serveStatic({ method, url, headers: {} }, response, { root: projectRoot, rootWithSep });
    return response;
  }

  for (const url of ['/admin', '/admin/', '/admin.html']) {
    const response = requestStatic(url);
    assert.strictEqual(response.status, 200, `${url} must serve the admin page`);
    assert.match(response.headers['Content-Type'], /text\/html/);
    assert.strictEqual(response.headers['Cache-Control'], NO_STORE);
    assert.ok(response.body.includes('id="adminBody"'));
    assert.ok(response.body.includes('/shared/rich-text.js'));
    assert.ok(response.body.includes('/client/services/admin-service.js'));
    assert.ok(response.body.includes('/client/features/admin/workflow.js'));
  }

  const head = requestStatic('/admin', 'HEAD');
  assert.strictEqual(head.status, 200);
  assert.strictEqual(head.body, '');

  const index = requestStatic('/');
  assert.strictEqual(index.status, 200);
  assert.ok(index.body.includes('id="mcpConfigBtn"'));
  assert.strictEqual(index.body.includes('id="pluginBtn"'), false);
  assert.strictEqual(index.body.includes('accountAdminBtn'), false);
  assert.strictEqual(index.body.includes('accountModal'), false);
}

async function testAdminWebSearchWorkflowOrdersUrlKeyModelAndSavesSecret() {
  const fixture = createWorkflowFixture({
    url: 'http://localhost/admin?view=web-search',
    initialSession: {
      authenticated: true,
      user: { id: 'u-admin', username: 'admin', role: 'admin' },
      setupRequired: false,
    },
    webSearch: {
      baseUrl: 'https://search.example/v1',
      model: 'deepseek-pro',
      enabledByDefault: true,
      hasApiKey: true,
      configured: true,
    },
  });
  const { dom, document, state, workflow } = fixture;
  try {
    workflow.init();
    await waitFor(() => workflow.getState().view === 'web-search' && workflow.getState().loadingWebSearch === false);

    assert.strictEqual(document.getElementById('adminTopbarTitle')?.textContent, '联网搜索');
    assert.ok(document.querySelector('[data-admin-nav="web-search"]')?.classList.contains('is-active'));
    assert.ok(!document.querySelector('[data-admin-nav="mcp"]')?.classList.contains('is-active'));
    const form = document.getElementById('adminWebSearchForm');
    assert.ok(form, 'web search view must render its admin form');
    const initialKey = document.getElementById('adminWebSearchApiKey');
    const baseUrlInput = document.getElementById('adminWebSearchBaseUrl');
    const modelInput = document.getElementById('adminWebSearchModel');
    assert.strictEqual(baseUrlInput?.value, 'https://search.example/v1');
    assert.strictEqual(modelInput?.value, 'deepseek-pro');
    assert.strictEqual(document.getElementById('adminWebSearchEnabledByDefault')?.checked, true);
    assert.strictEqual(initialKey?.value, '', 'stored API key must not be echoed into the form');
    assert.match(initialKey?.placeholder || '', /已保存，留空保持不变/);
    assert.strictEqual(initialKey?.getAttribute('aria-required'), 'true');
    assert.strictEqual(document.getElementById('adminWebSearchClearApiKey'), null,
      'a required API key must not expose a clear-to-empty action');
    const keyField = initialKey.closest('.admin-field');
    assert.ok(keyField?.textContent.includes('API Key') && keyField?.textContent.includes('必填'));
    assert.strictEqual(keyField?.textContent.includes('可选'), false);
    const fieldOrder = [...form.querySelectorAll('.admin-web-search-fields > .admin-field')]
      .map(field => field.querySelector('input')?.id);
    assert.deepStrictEqual(fieldOrder, ['adminWebSearchBaseUrl', 'adminWebSearchApiKey', 'adminWebSearchModel'],
      'web search fields must follow URL, API Key, model order');
    assert.ok((baseUrlInput.compareDocumentPosition(initialKey) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      'Base URL field must appear before API Key');
    assert.ok((initialKey.compareDocumentPosition(modelInput) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      'API Key field must appear before model');

    initialKey.value = 'sk-new-key';
    initialKey.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const toggle = document.getElementById('adminWebSearchKeyToggle');
    assert.strictEqual(toggle.disabled, false);
    toggle.click();
    assert.strictEqual(initialKey.type, 'text', 'API key visibility toggle must work before saving');
    toggle.click();
    assert.strictEqual(initialKey.type, 'password');

    baseUrlInput.value = 'https://search.example/v2';
    modelInput.value = 'deepseek-v4-pro';
    document.getElementById('adminWebSearchEnabledByDefault').checked = false;
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => state.savedWebSearchPayloads.length === 1);
    assert.deepStrictEqual(state.savedWebSearchPayloads[0], {
      baseUrl: 'https://search.example/v2',
      model: 'deepseek-v4-pro',
      enabledByDefault: false,
      apiKey: 'sk-new-key',
    });
    await waitFor(() => document.getElementById('adminWebSearchSaveBtn')?.disabled === false);
    assert.match(document.getElementById('adminNotice')?.textContent || '', /已保存并立即生效/);
    assert.ok(!document.getElementById('adminBody').innerHTML.includes('sk-new-key'));

    const savedKeyInput = document.getElementById('adminWebSearchApiKey');
    assert.strictEqual(savedKeyInput.value, '');
    assert.match(savedKeyInput.placeholder, /已保存，留空保持不变/);
    assert.strictEqual(document.getElementById('adminWebSearchClearApiKey'), null);
    document.getElementById('adminWebSearchModel').value = 'deepseek-v4';
    document.getElementById('adminWebSearchForm').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => state.savedWebSearchPayloads.length === 2);
    assert.deepStrictEqual(state.savedWebSearchPayloads[1], {
      baseUrl: 'https://search.example/v2',
      model: 'deepseek-v4',
      enabledByDefault: false,
    });
    assert.strictEqual(state.webSearch.hasApiKey, true, 'a blank edit must preserve the stored API key');
  } finally {
    dom.window.close();
  }
}

async function testAdminWebSearchRequiresApiKeyBeforeFirstSave() {
  const fixture = createWorkflowFixture({
    url: 'http://localhost/admin?view=web-search',
    initialSession: {
      authenticated: true,
      user: { id: 'u-admin', username: 'admin', role: 'admin' },
      setupRequired: false,
    },
    webSearch: {
      baseUrl: 'https://search.example/v1',
      model: 'deepseek-pro',
      enabledByDefault: true,
      hasApiKey: false,
      configured: false,
    },
  });
  const { dom, document, state, workflow } = fixture;
  try {
    workflow.init();
    await waitFor(() => workflow.getState().view === 'web-search' && workflow.getState().loadingWebSearch === false);
    const form = document.getElementById('adminWebSearchForm');
    const keyInput = document.getElementById('adminWebSearchApiKey');
    assert.strictEqual(keyInput.required, true, 'a missing API key must be marked required');
    assert.match(keyInput.closest('.admin-field')?.textContent || '', /API Key\s*必填/);
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => (document.getElementById('adminNotice')?.textContent || '').includes('请填写 API Key'));
    assert.strictEqual(state.savedWebSearchPayloads.length, 0);

    keyInput.value = 'sk-first-key';
    keyInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => state.savedWebSearchPayloads.length === 1);
    assert.deepStrictEqual(state.savedWebSearchPayloads[0], {
      baseUrl: 'https://search.example/v1',
      model: 'deepseek-pro',
      enabledByDefault: true,
      apiKey: 'sk-first-key',
    });
  } finally {
    dom.window.close();
  }
}
module.exports = [
  testAdminMcpMenuSeparatesSecretsAndPreservesExistingValues,
  testMcpConnectionTestReusesStoredTokenAndReturnsSafeTools,
  testAdminMcpClientFirstAuthPersistsTestsAndUsesServerToken,
  testMcpDiscoveryUsesRedisCacheAndSkipsDisabledServers,
  testAdminServiceUsesCredentialedJsonEndpoints,
  testAdminMcpWorkflowSupportsRegisterEditTestImportAndDirectSave,
  testAdminMcpClientFirstAuthEditorAndImportWiring,
  testAdminMcpToolsDefaultSwitchPersistsFromList,
  testAdminMcpEnabledSwitchAndToolDefaultAreIndependent,
  testAdminMcpToolDrawerShowsCompleteResponsiveCards,
  testAdminMcpEditorSubmitPersistsServerChangeImmediately,
  testAdminMcpWorkflowShowsAccountViewForNonAdmin,
  testAdminMcpEditorUsesSingleFormAndTokenControls,
  testAdminMcpEditorUsesSingleSpaciousSurface,
  testAdminMcpSubpageHeadersUseCompactBackButtonsAndSingleBusinessHeading,
  testAdminMcpToolDrawerUsesReloadCopy,
  testAdminMcpEmptyStateExposesWorkingActions,
  testAdminMcpUiAndDeploymentWiring,
  testAdminPageAutoInitializesFromModuleRegistry,
  testAdminWorkflowHidesRegistrationAfterAdminExists,
  testAdminPageIsServedAtAdminRoute,
  testAdminWebSearchWorkflowOrdersUrlKeyModelAndSavesSecret,
  testAdminWebSearchRequiresApiKeyBeforeFirstSave,
];
