'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');

const { createAccountService } = require('../../server/services/account.service');
const { createRedisCacheService } = require('../../server/services/redis-cache.service');
const { createAuthRoutes } = require('../../server/api/routes/auth');
const { createAdminRoutes } = require('../../server/api/routes/admin');

function tempDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-admin-auth-'));
  return {
    directory,
    filePath: path.join(directory, 'chatui.sqlite'),
    cleanup() { fs.rmSync(directory, { recursive: true, force: true }); },
  };
}

function createFakeCache() {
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

function createResponse() {
  const headers = {};
  return {
    statusCode: 200,
    body: '',
    headers,
    writeHead(statusCode, responseHeaders = {}) {
      this.statusCode = statusCode;
      Object.assign(headers, responseHeaders);
      return this;
    },
    end(body = '') { this.body = String(body || ''); },
  };
}

function header(headers, name) {
  const key = Object.keys(headers || {}).find(item => item.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key] ?? '') : '';
}

function createRequest({ method = 'GET', url = '/', headers = {}, body = '' } = {}) {
  const req = Readable.from(body ? [Buffer.from(String(body), 'utf8')] : []);
  req.method = method;
  req.url = url;
  req.headers = { ...headers };
  return req;
}

async function invoke(route, options = {}) {
  const req = createRequest(options);
  const res = createResponse();
  await route(req, res);
  let json = null;
  try { json = res.body ? JSON.parse(res.body) : null; } catch {}
  return {
    status: res.statusCode,
    headers: res.headers,
    body: res.body,
    json,
    setCookie: header(res.headers, 'set-cookie'),
  };
}

function sessionCookie(response) {
  const match = String(response.setCookie || '').match(/chatui_session=([^;]*)/);
  if (!match || !match[1]) return '';
  return `chatui_session=${match[1]}`;
}

async function testFirstRegisteredUserBecomesAdminAndPersistsInSqlite() {
  const temp = tempDirectory();
  const cache = createFakeCache();
  const service = createAccountService({ filePath: temp.filePath, cache });
  try {
    assert.strictEqual(await service.isSetupRequired(), true);
    const first = await service.register({ username: 'Admin', password: '123456' });
    assert.strictEqual(first.user.role, 'admin');
    assert.strictEqual(first.user.username, 'Admin');
    assert.ok(first.token.length >= 32);
    assert.ok(fs.existsSync(temp.filePath));
    const rawBytes = fs.readFileSync(temp.filePath);
    assert.ok(rawBytes.subarray(0, 15).toString('latin1').startsWith('SQLite format 3'));
    assert.ok(!rawBytes.toString('latin1').includes('123456'), 'password must not be stored in plaintext');
    assert.ok(!rawBytes.toString('latin1').includes(first.token), 'raw session token must not be stored');

    assert.strictEqual(await service.isSetupRequired(), false);
    await assert.rejects(
      () => service.register({ username: 'user1', password: 'abcdef' }),
      error => error.code === 'REGISTRATION_CLOSED' && error.statusCode === 403,
    );
    assert.strictEqual(await service.isSetupRequired(), false);
    await assert.rejects(
      () => service.login({ username: 'user1', password: 'abcdef' }),
      error => error.code === 'INVALID_CREDENTIALS' && error.statusCode === 401,
    );
    await assert.rejects(
      () => service.login({ username: 'admin', password: 'badpass' }),
      error => error.code === 'INVALID_CREDENTIALS' && error.statusCode === 401,
    );

    assert.ok(cache.store.size >= 1, 'sessions should be cached in Redis-compatible cache');
    assert.ok([...cache.store.keys()].every(key => key.startsWith('chatui:auth:session:')));
    const adminCacheEntry = [...cache.store.entries()]
      .map(([key, raw]) => ({ key, raw, value: JSON.parse(raw) }))
      .find(entry => entry.value?.user?.id === first.user.id);
    assert.ok(adminCacheEntry, 'admin session should be cached with expiry metadata');
    assert.ok(Number(adminCacheEntry.value.expiresAt) > Date.now());
    assert.ok(!adminCacheEntry.raw.includes(first.token), 'raw session token must not be cached');
    cache.store.set(adminCacheEntry.key, JSON.stringify({
      user: adminCacheEntry.value.user,
      expiresAt: Date.now() - 1,
    }));
    const callsBeforeLookup = cache.calls.length;
    const fromDatabase = await service.session(first.token);
    assert.strictEqual(fromDatabase.role, 'admin');
    assert.deepStrictEqual(
      cache.calls.slice(callsBeforeLookup).map(call => call[0]),
      ['get', 'delete', 'set'],
      'expired cached session must be removed and refreshed from SQLite',
    );
    assert.ok(cache.store.size >= 1, 'session lookup should repopulate cache');

    await service.close();
    const restarted = createAccountService({ filePath: temp.filePath });
    try {
      assert.strictEqual(await restarted.isSetupRequired(), false);
      const persisted = await restarted.session(first.token);
      assert.strictEqual(persisted.username, 'Admin');
      assert.strictEqual(persisted.role, 'admin');
      const login = await restarted.login({ username: 'admin', password: '123456' });
      assert.strictEqual(login.user.id, first.user.id);
      assert.strictEqual(login.user.role, 'admin');
      await assert.rejects(
        () => restarted.register({ username: 'second', password: 'abcdef' }),
        error => error.code === 'REGISTRATION_CLOSED' && error.statusCode === 403,
      );
    } finally {
      await restarted.close();
    }
  } finally {
    await service.close().catch(() => {});
    temp.cleanup();
  }
}

async function testConcurrentRegistrationsCreateExactlyOneAdministratorAndCloseRegistration() {
  const temp = tempDirectory();
  const service = createAccountService({ filePath: temp.filePath });
  try {
    const settled = await Promise.allSettled([
      service.register({ username: 'alpha', password: '123456' }),
      service.register({ username: 'beta', password: '123456' }),
    ]);
    const fulfilled = settled.filter(result => result.status === 'fulfilled');
    const rejected = settled.filter(result => result.status === 'rejected');
    assert.strictEqual(fulfilled.length, 1);
    assert.strictEqual(rejected.length, 1);
    assert.strictEqual(fulfilled[0].value.user.role, 'admin');
    assert.strictEqual(rejected[0].reason.code, 'REGISTRATION_CLOSED');
    assert.strictEqual(rejected[0].reason.statusCode, 403);
    assert.strictEqual(await service.isSetupRequired(), false);
  } finally {
    await service.close();
    temp.cleanup();
  }
}

async function testAuthRoutesIssueSessionCookieAndAdminRoutesEnforceRole() {
  const temp = tempDirectory();
  const accountService = createAccountService({ filePath: temp.filePath });
  const pluginCalls = [];
  let storedWebSearch = {
    baseUrl: 'https://search.example/v1',
    model: 'deepseek-pro',
    enabledByDefault: true,
    hasApiKey: true,
    configured: true,
  };
  const pluginService = {
    adminServers: () => [{ id: 'demo', label: 'Demo', url: 'https://mcp.example.com/mcp', authMode: 'server', enabled: true, hasToken: true, extraHeaderNames: [] }],
    adminWebSearchConfig: () => ({ ...storedWebSearch }),
    async saveWebSearchConfig(input) {
      pluginCalls.push({ type: 'save-web-search', input });
      storedWebSearch = {
        baseUrl: String(input.baseUrl || storedWebSearch.baseUrl || ''),
        model: String(input.model || storedWebSearch.model || ''),
        enabledByDefault: input.enabledByDefault !== false,
        hasApiKey: input.clearApiKey === true ? false : (!!input.apiKey || storedWebSearch.hasApiKey === true),
        configured: Boolean(input.baseUrl && input.model),
      };
      return { ...storedWebSearch };
    },
    async saveMcpServers(servers, options) {
      pluginCalls.push({ type: 'save', servers, options });
      return servers;
    },
    async testMcpServer(server) {
      pluginCalls.push({ type: 'test', server });
      return { connected: true, toolCount: 1, tools: [{ name: 'search', description: '搜索', risk: 'read', requiresApproval: false }] };
    },
  };
  const { routeAuth } = createAuthRoutes({ accountService });
  const { routeAdmin } = createAdminRoutes({ accountService, pluginService });
  try {
    const initial = await invoke(routeAuth, { url: '/api/auth/session' });
    assert.strictEqual(initial.status, 200);
    assert.deepStrictEqual(initial.json, { authenticated: false, user: null, setupRequired: true });
    assert.match(header(initial.headers, 'cache-control'), /private, no-store/);

    const missingJson = await invoke(routeAuth, {
      method: 'POST',
      url: '/api/auth/register',
      body: JSON.stringify({ username: 'admin', password: '123456' }),
    });
    assert.strictEqual(missingJson.status, 415);

    const registered = await invoke(routeAuth, {
      method: 'POST',
      url: '/api/auth/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: '123456' }),
    });
    assert.strictEqual(registered.status, 201);
    assert.strictEqual(registered.json.user.role, 'admin');
    assert.match(registered.setCookie, /^chatui_session=[A-Za-z0-9_-]+;/);
    assert.match(registered.setCookie, /HttpOnly/);
    assert.match(registered.setCookie, /SameSite=Strict/);
    assert.match(registered.setCookie, /Path=\//);
    assert.match(header(registered.headers, 'cache-control'), /private, no-store/);
    assert.ok(!registered.body.includes('123456'));
    const adminCookie = sessionCookie(registered);
    assert.ok(adminCookie);

    const session = await invoke(routeAuth, { url: '/api/auth/session', headers: { cookie: adminCookie } });
    assert.strictEqual(session.json.authenticated, true);
    assert.strictEqual(session.json.user.role, 'admin');

    const unauthenticatedList = await invoke(routeAdmin, { url: '/api/admin/mcp-servers' });
    assert.strictEqual(unauthenticatedList.status, 401);
    assert.strictEqual(unauthenticatedList.json.error.code, 'AUTH_REQUIRED');

    const unauthenticatedWebSearch = await invoke(routeAdmin, { url: '/api/admin/web-search' });
    assert.strictEqual(unauthenticatedWebSearch.status, 401);
    assert.strictEqual(unauthenticatedWebSearch.json.error.code, 'AUTH_REQUIRED');

    const adminList = await invoke(routeAdmin, { url: '/api/admin/mcp-servers', headers: { cookie: adminCookie } });
    assert.strictEqual(adminList.status, 200);
    assert.strictEqual(adminList.json.servers.length, 1);
    assert.strictEqual(header(adminList.headers, 'cache-control'), 'private, no-store, no-cache, max-age=0, must-revalidate');
    assert.strictEqual(header(adminList.headers, 'access-control-allow-origin'), '');

    const saved = await invoke(routeAdmin, {
      method: 'PUT',
      url: '/api/admin/mcp-servers',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ servers: [], replaceInvalid: true }),
    });
    assert.strictEqual(saved.status, 200);
    assert.strictEqual(pluginCalls[0].options.replaceInvalid, true);

    const tested = await invoke(routeAdmin, {
      method: 'POST',
      url: '/api/admin/mcp-servers/test',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ server: { id: 'demo', url: 'https://mcp.example.com/mcp', authMode: 'none' } }),
    });
    assert.strictEqual(tested.status, 200);
    assert.strictEqual(tested.json.connected, true);
    assert.strictEqual(pluginCalls[1].type, 'test');

    const adminWebSearch = await invoke(routeAdmin, { url: '/api/admin/web-search', headers: { cookie: adminCookie } });
    assert.strictEqual(adminWebSearch.status, 200);
    assert.deepStrictEqual(adminWebSearch.json, { webSearch: storedWebSearch });
    assert.ok(!adminWebSearch.body.includes('sk-'), 'admin config response must not echo API keys');
    assert.strictEqual(header(adminWebSearch.headers, 'cache-control'), 'private, no-store, no-cache, max-age=0, must-revalidate');
    assert.strictEqual(header(adminWebSearch.headers, 'access-control-allow-origin'), '');

    const savedWebSearch = await invoke(routeAdmin, {
      method: 'PUT',
      url: '/api/admin/web-search',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        baseUrl: 'https://search.example/v2',
        model: 'deepseek-v4-pro',
        apiKey: 'sk-secret-new',
        enabledByDefault: false,
      }),
    });
    assert.strictEqual(savedWebSearch.status, 200);
    assert.strictEqual(savedWebSearch.json.webSearch.baseUrl, 'https://search.example/v2');
    assert.strictEqual(savedWebSearch.json.webSearch.hasApiKey, true);
    assert.strictEqual(Object.hasOwn(savedWebSearch.json.webSearch, 'apiKey'), false);
    assert.ok(!savedWebSearch.body.includes('sk-secret-new'));
    const webSearchCall = pluginCalls.find(call => call.type === 'save-web-search');
    assert.strictEqual(webSearchCall.input.apiKey, 'sk-secret-new');

    const closedRegister = await invoke(routeAuth, {
      method: 'POST',
      url: '/api/auth/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'user1', password: 'abcdef' }),
    });
    assert.strictEqual(closedRegister.status, 403);
    assert.strictEqual(closedRegister.json.error.code, 'REGISTRATION_CLOSED');
    assert.strictEqual(closedRegister.setCookie, '');
    const afterSetup = await invoke(routeAuth, { url: '/api/auth/session' });
    assert.deepStrictEqual(afterSetup.json, { authenticated: false, user: null, setupRequired: false });

    const legacyUserAdminRoutes = createAdminRoutes({
      accountService: {
        async session(token) {
          return token ? { id: 'u-legacy', username: 'legacy', role: 'user' } : null;
        },
      },
      pluginService,
    });
    const userList = await invoke(legacyUserAdminRoutes.routeAdmin, {
      url: '/api/admin/mcp-servers',
      headers: { cookie: 'chatui_session=legacy-user-session-token-123456' },
    });
    assert.strictEqual(userList.status, 403);
    assert.strictEqual(userList.json.error.code, 'ADMIN_REQUIRED');
    const userWebSearch = await invoke(legacyUserAdminRoutes.routeAdmin, {
      url: '/api/admin/web-search',
      headers: { cookie: 'chatui_session=legacy-user-session-token-123456' },
    });
    assert.strictEqual(userWebSearch.status, 403);
    assert.strictEqual(userWebSearch.json.error.code, 'ADMIN_REQUIRED');

    const logout = await invoke(routeAuth, {
      method: 'POST',
      url: '/api/auth/logout',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: '{}',
    });
    assert.strictEqual(logout.status, 200);
    assert.match(logout.setCookie, /Max-Age=0/);
    const afterLogout = await invoke(routeAuth, { url: '/api/auth/session', headers: { cookie: adminCookie } });
    assert.strictEqual(afterLogout.json.authenticated, false);
    const loggedInAgain = await invoke(routeAuth, {
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: '123456' }),
    });
    assert.strictEqual(loggedInAgain.status, 200);
    assert.strictEqual(loggedInAgain.json.user.role, 'admin');
  } finally {
    await accountService.close();
    temp.cleanup();
  }
}

async function testRedisCacheErrorsFailOpen() {
  let disconnected = false;
  const client = {
    status: 'ready',
    on() {},
    async connect() {},
    async get() { throw Object.assign(new Error('unavailable'), { code: 'ECONNREFUSED' }); },
    async set() { throw Object.assign(new Error('unavailable'), { code: 'ECONNREFUSED' }); },
    async del() { throw Object.assign(new Error('unavailable'), { code: 'ECONNREFUSED' }); },
    disconnect() { disconnected = true; },
  };
  const cache = createRedisCacheService({
    url: 'redis://cache.example.invalid:6379/3',
    clientFactory: () => client,
  });
  assert.strictEqual(cache.enabled, true);
  assert.strictEqual(await cache.getJson('chatui:test'), null);
  assert.strictEqual(await cache.setJson('chatui:test', { ok: true }, 30), false);
  assert.strictEqual(await cache.delete('chatui:test'), false);
  await cache.close();
  assert.strictEqual(disconnected, true);

  const temp = tempDirectory();
  const throwingCache = {
    enabled: true,
    async getJson() { throw new Error('cache down'); },
    async setJson() { throw new Error('cache down'); },
    async delete() { throw new Error('cache down'); },
  };
  const service = createAccountService({ filePath: temp.filePath, cache: throwingCache });
  try {
    const registered = await service.register({ username: 'admin', password: '123456' });
    assert.strictEqual(registered.user.role, 'admin');
    assert.strictEqual((await service.session(registered.token)).role, 'admin');
    await service.logout(registered.token);
    assert.strictEqual(await service.session(registered.token), null);
  } finally {
    await service.close();
    temp.cleanup();
  }
}

module.exports = [
  testFirstRegisteredUserBecomesAdminAndPersistsInSqlite,
  testConcurrentRegistrationsCreateExactlyOneAdministratorAndCloseRegistration,
  testAuthRoutesIssueSessionCookieAndAdminRoutesEnforceRole,
  testRedisCacheErrorsFailOpen,
];