'use strict';

const assert = require('assert');
const { Readable } = require('stream');
const { MockAgent, getGlobalDispatcher, setGlobalDispatcher, fetch: undiciFetch } = require('undici');
const { createIdleTimeoutController, createUpstreamFetch, readUpstreamText, fetchWithValidatedRedirects } = require('../../server/jobs/common');
const { createChatJobHandlers } = require('../../server/jobs/chat');

async function withPrivateFetch(fetchImpl, run) {
  const previousFetch = global.fetch;
  const previousAllowPrivate = process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
  process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = '1';
  global.fetch = fetchImpl;
  try {
    return await run();
  } finally {
    global.fetch = previousFetch;
    if (previousAllowPrivate === undefined) delete process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
    else process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = previousAllowPrivate;
  }
}

function createStreamingResponse(chunks, intervalMs) {
  const body = new Readable({ read() {} });
  let index = 0;
  const timer = setInterval(() => {
    if (index < chunks.length) {
      body.push(chunks[index]);
      index += 1;
      return;
    }
    clearInterval(timer);
    body.push(null);
  }, intervalMs);
  return {
    body,
    stop() {
      clearInterval(timer);
      body.destroy();
    },
    response: {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      body,
    },
  };
}

function createDelayedStreamingResponse(chunks, delays) {
  const body = new Readable({ read() {} });
  const timers = [];
  let elapsed = 0;
  chunks.forEach((chunk, index) => {
    elapsed += Number(delays[index] || 0);
    timers.push(setTimeout(() => body.push(chunk), elapsed));
  });
  timers.push(setTimeout(() => body.push(null), elapsed + 1));
  return {
    body,
    stop() {
      timers.forEach(timer => clearTimeout(timer));
      body.destroy();
    },
    response: {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      body,
    },
  };
}

function testRapidChunksReuseOneIdleTimer() {
  let now = 0;
  let nextTimerId = 1;
  let scheduled = 0;
  let cleared = 0;
  let timeouts = 0;
  const timers = new Map();
  const controller = createIdleTimeoutController({
    timeoutMs: 100,
    now: () => now,
    setTimer(callback, delay) {
      const id = nextTimerId++;
      scheduled += 1;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimer(id) {
      cleared += 1;
      timers.delete(id);
    },
    onTimeout() {
      timeouts += 1;
    },
  });

  for (let index = 0; index < 1000; index += 1) {
    now += 1;
    controller.touch();
  }

  assert.strictEqual(scheduled, 1, 'fast response chunks must update a timestamp without recreating the timer');
  assert.strictEqual(cleared, 0, 'fast response chunks must not clear and rebuild the idle timer');
  assert.strictEqual(timeouts, 0);
  controller.stop();
  assert.strictEqual(cleared, 1, 'stopping the request must clear the single idle timer');
}

async function testFirstUpstreamContentKeepsIdleTimeoutActive() {
  await withPrivateFetch(() => new Promise((_resolve, reject) => {
    // Keep the request pending; this test observes only its idle timer.
  }), async () => {
    const upstreamRequest = createUpstreamFetch('http://127.0.0.1:65534/v1/chat/completions', {
      method: 'POST',
      upstreamTimeoutMs: 40,
    });
    upstreamRequest.response.catch(() => {});
    try {
      upstreamRequest.touch();
      assert.notStrictEqual(
        upstreamRequest.timer,
        null,
        'response content must reset, not permanently disable, the upstream idle timer',
      );
    } finally {
      upstreamRequest.cleanup();
    }
  });
}
async function testSilentUpstreamStillTimesOut() {
  const body = new Readable({ read() {} });
  let aborted = false;
  const startedAt = Date.now();
  await withPrivateFetch(async (_url, options = {}) => {
    options.signal?.addEventListener('abort', () => {
      aborted = true;
      body.destroy(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    }, { once: true });
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      body,
    };
  }, async () => {
    const upstreamRequest = createUpstreamFetch('http://127.0.0.1:65534/v1/chat/completions', {
      method: 'POST',
      upstreamTimeoutMs: 50,
    });
    const response = await upstreamRequest.response;
    try {
      await assert.rejects(readUpstreamText(response, upstreamRequest.touch), error => error?.name === 'AbortError');
    } finally {
      upstreamRequest.cleanup();
      body.destroy();
    }
  });

  assert.strictEqual(aborted, true, 'an upstream that never returns data must still time out');
  assert.ok(Date.now() - startedAt < 1000, 'the idle timeout must not wait for a total request deadline');
}

async function testResponseHeartbeatsDoNotExtendContentIdleTimeout() {
  const body = new Readable({ read() {} });
  let aborted = false;
  let heartbeatTimer = null;
  const startedAt = Date.now();
  const handlers = createChatJobHandlers({
    chatJobs: new Map(),
    notifyJob() {},
    upstreamTimeoutMs: 50,
    contextWindowTokens: 128000,
    requestTrace: null,
    errorLog: null,
    idempotencyTable: null,
    providerCapabilities: null,
  });
  const job = {
    id: 'chatjob-heartbeat-idle',
    status: 'running',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    api: 'chat',
    targetPath: '/chat/completions',
    targetUrl: 'http://127.0.0.1:65534/v1/chat/completions',
    apiKey: 'test-key',
    extraHeaders: {},
    payload: { model: 'mock-model', stream: true, messages: [{ role: 'user', content: 'hello' }] },
    data: { choices: [{ message: { content: '', reasoning_content: '' } }] },
    error: '',
  };

  await withPrivateFetch(async (_url, options = {}) => {
    options.signal?.addEventListener('abort', () => {
      aborted = true;
      body.destroy(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    }, { once: true });
    body.once('close', () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
    });
    body.push('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
    heartbeatTimer = setInterval(() => {
      if (!aborted && !body.destroyed) body.push(': keepalive\n\n');
    }, 10);
    setTimeout(() => {
      if (!aborted && !body.destroyed) body.push(null);
    }, 180).unref?.();
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/event-stream' },
      body,
    };
  }, async () => {
    await handlers.runChatStreamJob(job);
  });

  assert.strictEqual(aborted, true, 'heartbeat-only chunks must not keep an already-started answer alive forever');
  assert.strictEqual(job.status, 'error');
  assert.match(job.error, /超时/, 'the idle watchdog must terminate the stalled content stream');
  assert.ok(Date.now() - startedAt < 160, 'the content idle timeout must fire before heartbeat-only streaming ends');
}

async function testManagedUpstreamUsesItsIdleBudgetForHeadersAndBodyAcrossRedirects() {
  const calls = [];
  const upstreamTimeoutMs = 614321;
  const original = getGlobalDispatcher();
  const mock = new MockAgent();
  mock.disableNetConnect();
  const upstream = mock.get('https://example.test');
  upstream.intercept({ path: '/v1/responses' }).reply(307, '', { headers: { location: '/v1/next' } });
  upstream.intercept({ path: '/v1/next' }).reply(200, 'ok');
  try {
    setGlobalDispatcher({
      dispatch(options, handler) {
        calls.push([options.path, options.headersTimeout, options.bodyTimeout]);
        return mock.dispatch(options, handler);
      },
    });
    await withPrivateFetch(undiciFetch, async () => {
      const request = createUpstreamFetch('https://example.test/v1/responses', { method: 'GET', upstreamTimeoutMs });
      try {
        assert.strictEqual(await (await request.response).text(), 'ok');
      } finally {
        request.cleanup();
      }
    });
  } finally {
    setGlobalDispatcher(original);
    await mock.close();
  }
  assert.deepStrictEqual(calls, [
    ['/v1/responses', upstreamTimeoutMs, upstreamTimeoutMs],
    ['/v1/next', upstreamTimeoutMs, upstreamTimeoutMs],
  ]);
}

async function testCrossOriginRedirectsRejectCredentialsByDefault() {
  await assert.rejects(
    fetchWithValidatedRedirects('https://api.example.com/image.png', {
      method: 'GET',
      headers: { Authorization: 'Bearer secret', 'X-Custom': 'secret' },
    }, {
      allowPrivate: true,
      fetchImpl: async () => ({
        status: 302,
        headers: { get: name => name.toLowerCase() === 'location' ? 'https://cdn.example.net/image.png' : null },
      }),
    }),
    error => error.code === 'UPSTREAM_CROSS_ORIGIN_REDIRECT',
    'credentialed upstream requests must never follow a cross-origin redirect by default',
  );
}

async function testUncredentialedCrossOriginRedirectsContinueWithSafeHeaders() {
  const calls = [];
  const response = await fetchWithValidatedRedirects('https://api.example.com/image.png', {
    method: 'GET',
    headers: { Accept: 'image/*' },
  }, {
    allowPrivate: true,
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), headers: options.headers });
      if (calls.length === 1) {
        return {
          status: 302,
          headers: { get: name => name.toLowerCase() === 'location' ? 'https://cdn.example.net/image.png' : null },
        };
      }
      return { status: 200, headers: { get: () => 'image/png' } };
    },
  });

  assert.strictEqual(response.status, 200);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[1].headers.Accept, 'image/*');
}

async function testSafeCrossOriginRedirectStripsCredentialHeaders() {
  const calls = [];
  const response = await fetchWithValidatedRedirects('https://api.example.com/image.png', {
    method: 'GET',
    headers: {
      Authorization: 'Bearer secret',
      'X-Custom': 'secret',
      Accept: 'image/*',
      Range: 'bytes=0-1023',
    },
  }, {
    allowPrivate: true,
    crossOriginRedirect: 'safe',
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), headers: options.headers });
      if (calls.length === 1) {
        return {
          status: 302,
          headers: { get: name => name.toLowerCase() === 'location' ? 'https://cdn.example.net/image.png' : null },
        };
      }
      return { status: 200, headers: { get: () => 'image/png' } };
    },
  });

  assert.strictEqual(response.status, 200);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[1].url, 'https://cdn.example.net/image.png');
  assert.strictEqual(calls[1].headers.Authorization, undefined);
  assert.strictEqual(calls[1].headers['X-Custom'], undefined);
  assert.strictEqual(calls[1].headers.Accept, 'image/*');
  assert.strictEqual(calls[1].headers.Range, 'bytes=0-1023');
}

module.exports = [
  testRapidChunksReuseOneIdleTimer,
  testManagedUpstreamUsesItsIdleBudgetForHeadersAndBodyAcrossRedirects,
  testCrossOriginRedirectsRejectCredentialsByDefault,
  testUncredentialedCrossOriginRedirectsContinueWithSafeHeaders,
  testSafeCrossOriginRedirectStripsCredentialHeaders,
  testFirstUpstreamContentKeepsIdleTimeoutActive,
  testResponseHeartbeatsDoNotExtendContentIdleTimeout,
  testSilentUpstreamStillTimesOut,
];
