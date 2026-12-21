'use strict';

const assert = require('assert');
const { sendJson } = require('../../server/http/response');
const { createAuthRoutes } = require('../../server/api/routes/auth');
const { createJobRouteHandler } = require('../../server/api/routes/jobs');

function makeResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    writeHead(statusCode, headers = {}) {
      this.statusCode = statusCode;
      this.headers = headers;
      return this;
    },
    end(body = '') {
      this.body = String(body);
      return this;
    },
  };
}

function deniedRateLimiter(calls) {
  return {
    async check(input) {
      calls.push(input);
      return { allowed: false, limit: input.limit, remaining: 0, resetMs: input.windowMs };
    },
  };
}

async function testAuthLoginIsRateLimitedBeforeBodyProcessing() {
  const calls = [];
  const routes = createAuthRoutes({
    accountService: {
      async getSessionInfo() { throw new Error('must not be called'); },
      async login() { throw new Error('must not be called'); },
    },
    rateLimiter: deniedRateLimiter(calls),
  });
  const req = {
    url: '/api/auth/login',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': '2' },
    socket: { remoteAddress: '127.0.0.1' },
  };
  const res = makeResponse();
  await routes.routeAuth(req, res);
  assert.strictEqual(res.statusCode, 429);
  assert.strictEqual(JSON.parse(res.body).error.code, 'RATE_LIMITED');
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].scope, 'auth:login');
  assert.strictEqual(calls[0].identity, '127.0.0.1');
}

async function testJobCreationIsRateLimitedBeforeStartingWork() {
  const calls = [];
  let starts = 0;
  const route = createJobRouteHandler({
    basePath: '/api/chat-jobs',
    store: new Map(),
    sendJson,
    sendMethodNotAllowed() { throw new Error('unexpected method'); },
    abortJob() {},
    disposeJob() {},
    publicJob: value => value,
    subscribeJob() {},
    startJob() { starts += 1; return sendJson({ writeHead() {}, end() {} }, 202, {}); },
    getJob() {},
    rateLimiter: deniedRateLimiter(calls),
    rateLimitScope: 'chat',
  });
  const req = {
    url: '/api/chat-jobs',
    pathname: '/api/chat-jobs',
    method: 'POST',
    authPrincipal: null,
    socket: { remoteAddress: '127.0.0.1' },
  };
  const res = makeResponse();
  await route(req, res);
  assert.strictEqual(starts, 0, 'a denied request must not begin job parsing or upstream work');
  assert.strictEqual(res.statusCode, 429);
  assert.strictEqual(JSON.parse(res.body).error.code, 'RATE_LIMITED');
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].scope, 'job:create:chat');
}

module.exports = [
  testAuthLoginIsRateLimitedBeforeBodyProcessing,
  testJobCreationIsRateLimitedBeforeStartingWork,
];