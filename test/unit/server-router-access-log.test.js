'use strict';

const assert = require('assert');
const { Readable } = require('stream');
const { createRouter } = require('../../server/api/router');
const { send, sendJson, sendMethodNotAllowed } = require('../../server/http/response');
const { principalService } = require('../helpers/request-principal-fixture');

function response() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    writeHead(statusCode, headers = {}) {
      this.statusCode = statusCode;
      this.headers = headers;
      return this;
    },
    end(body = '') { this.body += String(body || ''); },
  };
}

function createTestRouter({
  proxy = async (_req, res) => sendJson(res, 200, { ok: true }),
  serveStatic = async (_req, res) => send(res, 200, 'static'),
  accessLog = null,
  errorLog = null,
  accountService = null,
  pluginService = null,
  requestPrincipal = null,
} = {}) {
  const records = [];
  const route = createRouter({
    appVersion: '1.0.0',
    buildIdentity: { version: '1.0.0', git_sha: 'abc' },
    readPublicConfig: () => ({}),
    readChangelog: () => [],
    readAnnouncements: () => [],
    send,
    sendJson,
    sendMethodNotAllowed,
    serveStatic,
    root: process.cwd(),
    rootWithSep: `${process.cwd()}\\`,
    proxy,
    proxyImage: async (_req, res) => sendJson(res, 200, { image: true }),
    imageJobs: new Map(),
    chatJobs: new Map(),
    abortJob: () => null,
    disposeJob: () => null,
    publicJob: value => value,
    subscribeJob: () => {},
    startImageJob: async (_req, res) => sendJson(res, 202, { id: 'image-job' }),
    getImageJob: async (_req, res) => sendJson(res, 404, { error: {} }),
    registerChatStreamJob: async (_req, res) => sendJson(res, 202, { id: 'chat-stream-job' }),
    startChatJob: async (_req, res) => sendJson(res, 202, { id: 'chat-job' }),
    getChatJob: async (_req, res) => sendJson(res, 404, { error: {} }),
    usageStats: {},
    presence: {
      snapshot() { return { count: 0, timestamp: 0 }; },
      normalizeClientId(value) { return String(value || '').trim() || null; },
      join() { return { joined: true, count: 1 }; },
      leave() { return true; },
      touch() { return true; },
    },
    usageAccessValidator: { async validate() { return { ok: true }; } },
    feedbackReviewer: { async review() { return { accepted: true }; } },
    feedbackSender: { async send() { return true; } },
    accessLog: accessLog || { log: (_req, _res, record) => records.push(record) },
    errorLog,
    pluginService: pluginService || {
      adminServers: () => [],
      saveMcpServers: async () => [],
      testMcpServer: async () => ({ connected: true, toolCount: 0, tools: [] }),
    },
    accountService: accountService || {
      getSessionInfo: async () => ({ authenticated: false, user: null, setupRequired: true }),
      session: async () => null,
    },
    requestPrincipal: requestPrincipal || principalService,
  });
  return { route, records };
}

async function testRouterLogsCoreOptionsAndStaticRoutesExactlyOnce() {
  const { route, records } = createTestRouter();
  await route({ method: 'GET', url: '/api/version', headers: {} }, response());
  await route({ method: 'OPTIONS', url: '/api/chat/completions', headers: {} }, response());
  await route({ method: 'GET', url: '/index.html', headers: {} }, response());
  assert.strictEqual(records.length, 3);
  assert.deepStrictEqual(records.map(record => record.statusCode), [200, 204, 200]);
  assert.deepStrictEqual(records.map(record => record.route), ['core', 'options', 'static']);
}

async function testRouterLogsThrownApiFailuresExactlyOnce() {
  const upstreamError = new Error('proxy failed');
  const { route, records } = createTestRouter({ proxy: async () => { throw upstreamError; } });
  await assert.rejects(
    route({ method: 'POST', url: '/api/chat/completions', headers: {} }, response()),
    error => error === upstreamError,
  );
  assert.strictEqual(records.length, 1);
  assert.strictEqual(records[0].route, 'proxy');
  assert.strictEqual(records[0].statusCode, 500);
}



async function testRouterRejectsInvalidUtf8AndLogsTheHttp400() {
  const { route, records } = createTestRouter();
  const req = Readable.from([Buffer.from([0xc3]), Buffer.from([0x28])]);
  req.method = 'POST';
  req.url = '/api/client-execution-trace';
  req.headers = {};
  const res = response();
  await route(req, res);
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(JSON.parse(res.body).error.code, 'INVALID_UTF8');
  assert.strictEqual(records.length, 1);
  assert.strictEqual(records[0].statusCode, 400);
  assert.strictEqual(records[0].route, 'core');
}

async function testRouterReportsAccessLogWriteFailureWithoutChangingResponse() {
  const errors = [];
  const res = response();
  const { route } = createTestRouter({
    accessLog: { enabled: true, log: () => false },
    errorLog: { log: (error, details) => errors.push({ error, details }) },
  });
  await route({ method: 'GET', url: '/index.html', headers: {} }, res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(errors.length, 1);
  assert.strictEqual(errors[0].error?.code, 'ACCESS_LOG_WRITE_FAILED');
  assert.strictEqual(errors[0].details?.source, 'access-log');
}


async function testRouterLogsImplicitResponseStatus() {
  const { route, records } = createTestRouter({
    serveStatic: async (_req, res) => {
      res.statusCode = 404;
      res.end('missing');
    },
  });
  await route({ method: 'GET', url: '/missing', headers: {} }, response());
  assert.strictEqual(records.length, 1);
  assert.strictEqual(records[0].statusCode, 404);
}

async function testRouterLogsPresenceSnapshotAsItsOwnRoute() {
  const { route, records } = createTestRouter();
  await route({ method: 'GET', url: '/api/presence', headers: {} }, response());
  assert.strictEqual(records.length, 1);
  assert.strictEqual(records[0].statusCode, 200);
  assert.strictEqual(records[0].route, 'presence');
}

async function testRouterDispatchesAuthAndAdminRoutesBeforeProxy() {
  let proxyCalled = false;
  const { route, records } = createTestRouter({
    proxy: async (_req, res) => {
      proxyCalled = true;
      sendJson(res, 200, { proxied: true });
    },
  });
  await route({ method: 'GET', url: '/api/auth/session', headers: {} }, response());
  assert.strictEqual(proxyCalled, false);
  assert.strictEqual(records[0].route, 'auth');
  assert.strictEqual(records[0].statusCode, 200);

  await route({ method: 'GET', url: '/api/admin/mcp-servers', headers: {} }, response());
  assert.strictEqual(proxyCalled, false);
  assert.strictEqual(records[1].route, 'admin');
  assert.strictEqual(records[1].statusCode, 401);
}

async function testRouterKeepsAccountRoutesFreeOfCorsAndAnonymousPrincipal() {
  let attachCalls = 0;
  const scopedPrincipal = {
    attach(...args) {
      attachCalls += 1;
      return principalService.attach(...args);
    },
  };
  const { route, records } = createTestRouter({ requestPrincipal: scopedPrincipal });

  const accountPreflight = response();
  await route({ method: 'OPTIONS', url: '/api/auth/login', headers: {} }, accountPreflight);
  assert.strictEqual(accountPreflight.statusCode, 204);
  assert.strictEqual(accountPreflight.headers['Access-Control-Allow-Origin'], undefined);
  assert.strictEqual(accountPreflight.headers['Cache-Control'], 'no-store');
  assert.strictEqual(attachCalls, 0);

  await route({ method: 'GET', url: '/api/auth/session', headers: {} }, response());
  await route({ method: 'GET', url: '/api/admin/mcp-servers', headers: {} }, response());
  await route({ method: 'GET', url: '/admin', headers: {} }, response());
  assert.strictEqual(attachCalls, 0);

  const proxyPreflight = response();
  await route({ method: 'OPTIONS', url: '/api/chat/completions', headers: {} }, proxyPreflight);
  assert.strictEqual(proxyPreflight.headers['Access-Control-Allow-Origin'], '*');
  assert.strictEqual(records.length, 5);
}

module.exports = [
  testRouterLogsCoreOptionsAndStaticRoutesExactlyOnce,
  testRouterLogsThrownApiFailuresExactlyOnce,
  testRouterRejectsInvalidUtf8AndLogsTheHttp400,
  testRouterReportsAccessLogWriteFailureWithoutChangingResponse,
  testRouterLogsImplicitResponseStatus,
  testRouterLogsPresenceSnapshotAsItsOwnRoute,
  testRouterDispatchesAuthAndAdminRoutesBeforeProxy,
  testRouterKeepsAccountRoutesFreeOfCorsAndAnonymousPrincipal,
];
