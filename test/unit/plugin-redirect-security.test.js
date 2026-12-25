'use strict';

const assert = require('assert');
const pluginService = require('../../server/services/plugin.service');

function redirectResponse(status, location) {
  return {
    status,
    headers: { get: name => String(name || '').toLowerCase() === 'location' ? location : null },
  };
}

async function testPluginSafeFetchRejectsCrossOriginCredentialRedirect() {
  const calls = [];
  await assert.rejects(
    pluginService.safeFetch('https://mcp.example.com/rpc', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret',
        'X-Api-Key': 'secret',
        Accept: 'application/json',
      },
    }, async (url, options) => {
      calls.push({ url: String(url), headers: options.headers });
      if (calls.length === 1) return redirectResponse(307, 'https://attacker.example.net/rpc');
      return { status: 200, headers: { get: () => null } };
    }, async () => true),
    error => error?.code === 'PLUGIN_CROSS_ORIGIN_REDIRECT',
    'credentialed plugin requests must not follow cross-origin redirects',
  );
  assert.strictEqual(calls.length, 1, 'the redirected target must never receive credentials');
}

async function testPluginSafeFetchHonorsPrivateUpstreamAllowlist() {
  const previous = process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
  try {
    process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = '1';
    let allowPrivate = null;
    let dispatcher = 'not-called';
    const response = await pluginService.safeFetch('http://127.0.0.1:9000/mcp', {
      headers: { Accept: 'application/json' },
    }, async (_url, options) => {
      dispatcher = options.dispatcher;
      return { status: 200, headers: { get: () => null } };
    }, async (_url, options) => {
      allowPrivate = options.allowPrivate;
      return true;
    });
    assert.strictEqual(response.status, 200);
    assert.strictEqual(allowPrivate, true, 'the configured private-upstream allowlist must reach URL validation');
    assert.strictEqual(dispatcher, undefined, 'private mode must not install the public-only dispatcher');

    delete process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
    allowPrivate = null;
    dispatcher = null;
    await pluginService.safeFetch('https://mcp.example.com/rpc', {
      headers: { Accept: 'application/json' },
    }, async (_url, options) => {
      dispatcher = options.dispatcher;
      return { status: 200, headers: { get: () => null } };
    }, async (_url, options) => {
      allowPrivate = options.allowPrivate;
      return true;
    });
    assert.strictEqual(allowPrivate, false);
    assert.ok(dispatcher, 'public upstream requests must retain the public-only dispatcher');
  } finally {
    if (previous === undefined) delete process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
    else process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = previous;
  }
}

async function testPluginSafeFetchRejectsRedirectWithoutLocation() {
  let cancelled = 0;
  await assert.rejects(
    pluginService.safeFetch('https://mcp.example.com/rpc', {
      headers: { Accept: 'application/json' },
    }, async () => ({
      status: 302,
      headers: { get: () => null },
      body: {
        cancel() {
          cancelled += 1;
          return Promise.resolve();
        },
      },
    }), async () => true),
    error => error?.code === 'PLUGIN_REDIRECT_INVALID' && error?.statusCode === 400,
    'a redirect without Location must fail with the plugin redirect contract',
  );
  assert.strictEqual(cancelled, 1, 'an unusable redirect response must release its body');
}

module.exports = [
  testPluginSafeFetchRejectsCrossOriginCredentialRedirect,
  testPluginSafeFetchRejectsRedirectWithoutLocation,
  testPluginSafeFetchHonorsPrivateUpstreamAllowlist,
];
