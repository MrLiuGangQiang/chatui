'use strict';

const assert = require('assert');
const { runImageJob } = require('../../server/jobs/image');
const { createImageCapabilityService } = require('../../server/services/image-capability.service');

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function createMemoryCache() {
  const values = new Map();
  const writes = [];
  return {
    values,
    writes,
    async getJson(key) {
      if (!values.has(key)) return null;
      return JSON.parse(values.get(key));
    },
    async setJson(key, value, ttlSeconds) {
      writes.push({ key, value, ttlSeconds });
      values.set(key, JSON.stringify(value));
      return true;
    },
    async delete(key) {
      return values.delete(key);
    },
  };
}

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload),
  };
}

function makeJob(overrides = {}) {
  const baseUrl = overrides.baseUrl || 'https://api.example.test/v1';
  const mode = overrides.mode || 'image';
  const payload = {
    model: 'gpt-image-2.6',
    prompt: '画一只橘猫',
    size: '1024x1024',
    quality: 'high',
    ...(overrides.payload || {}),
  };
  return {
    id: overrides.id || 'imgjob-format-test',
    kind: 'image',
    status: 'running',
    mode,
    transport: 'image_api',
    baseUrl,
    targetUrl: mode === 'edit_image'
      ? `${baseUrl}/images/edits`
      : `${baseUrl}/images/generations`,
    apiKey: 'sk-test',
    extraHeaders: {},
    payload,
    files: overrides.files || [],
    masks: overrides.masks || [],
    data: null,
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

async function testImageJobProbesCoreFormatOnceAndReusesGlobalCache() {
  const previousFetch = global.fetch;
  const previousAllowPrivate = process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
  process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = '1';
  const cache = createMemoryCache();
  const capability = createImageCapabilityService({ cache });
  const calls = [];
  global.fetch = async (url, init) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url: String(url), body });
    if (calls.length === 1) {
      return jsonResponse(400, { error: { message: 'Unsupported parameter: quality' } });
    }
    return jsonResponse(200, { data: [{ b64_json: PNG_BASE64 }] });
  };
  try {
    const first = makeJob({ id: 'imgjob-format-first' });
    await runImageJob(first, { upstreamTimeoutMs: 1000, imageCapability: capability });
    assert.strictEqual(first.status, 'done');
    assert.strictEqual(calls.length, 2, 'one failed full-format probe should fall back to core parameters');
    assert.strictEqual(calls[0].url, 'https://api.example.test/v1/images/generations');
    assert.strictEqual(calls[0].body.quality, 'high');
    assert.strictEqual(calls[0].body.size, '1024x1024');
    assert.strictEqual(calls[1].url, 'https://api.example.test/v1/images/generations');
    assert.strictEqual(Object.hasOwn(calls[1].body, 'quality'), false);
    assert.strictEqual(Object.hasOwn(calls[1].body, 'size'), false);
    assert.strictEqual(calls[1].body.model, 'gpt-image-2.6');
    assert.strictEqual(calls[1].body.prompt, '画一只橘猫');

    const key = capability.cacheKey({
      baseUrl: 'https://api.example.test/v1',
      model: 'gpt-image-2.6',
      mode: 'image',
    });
    const cached = JSON.parse(cache.values.get(key));
    assert.strictEqual(cached.profile, 'gpt-image-api-core');
    assert.strictEqual(cached.model, 'gpt-image-2.6');
    assert.strictEqual(cached.parameterFormat, 'minimal');

    const second = makeJob({ id: 'imgjob-format-second' });
    await runImageJob(second, { upstreamTimeoutMs: 1000, imageCapability: capability });
    assert.strictEqual(second.status, 'done');
    assert.strictEqual(calls.length, 3, 'the next job must reuse the cached format without another failure');
    assert.strictEqual(Object.hasOwn(calls[2].body, 'quality'), false);
    assert.strictEqual(Object.hasOwn(calls[2].body, 'size'), false);
  } finally {
    global.fetch = previousFetch;
    if (previousAllowPrivate === undefined) delete process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
    else process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = previousAllowPrivate;
  }
}

async function testImageJobDoesNotRetryNonFormatFailures() {
  const previousFetch = global.fetch;
  const previousAllowPrivate = process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
  process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = '1';
  const cache = createMemoryCache();
  const capability = createImageCapabilityService({ cache });
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    return jsonResponse(500, { error: { message: 'upstream exploded' } });
  };
  try {
    const job = makeJob({ id: 'imgjob-format-500' });
    await runImageJob(job, { upstreamTimeoutMs: 1000, imageCapability: capability });
    assert.strictEqual(job.status, 'error');
    assert.strictEqual(calls, 1, '5xx failures must not be replayed against a second billable format');
    assert.strictEqual(cache.writes.length, 0);
  } finally {
    global.fetch = previousFetch;
    if (previousAllowPrivate === undefined) delete process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
    else process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = previousAllowPrivate;
  }
}

async function testImageEditFallsBackToResponsesAndReusesCachedFormat() {
  const previousFetch = global.fetch;
  const previousAllowPrivate = process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
  process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = '1';
  const cache = createMemoryCache();
  const capability = createImageCapabilityService({ cache });
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (calls.length === 1) return jsonResponse(404, { error: { message: 'Not Found' } });
    return jsonResponse(200, {
      id: 'resp_edit_1',
      output: [{ type: 'image_generation_call', result: PNG_BASE64 }],
    });
  };
  try {
    const first = makeJob({
      id: 'imgjob-format-edit-1',
      mode: 'edit_image',
      payload: { model: 'gpt-image-2.6', prompt: '把背景改成蓝色', size: '1024x1024' },
      files: [{ name: 'cat.png', type: 'image/png', data: PNG_BASE64 }],
    });
    await runImageJob(first, { upstreamTimeoutMs: 1000, imageCapability: capability });
    assert.strictEqual(first.status, 'done');
    assert.strictEqual(calls.length, 2, 'unsupported Image API edits should fall back to the Responses image tool');
    assert.strictEqual(calls[0].url, 'https://api.example.test/v1/images/edits');
    assert.strictEqual(calls[1].url, 'https://api.example.test/v1/responses');
    const responsesBody = JSON.parse(String(calls[1].init.body));
    assert.strictEqual(responsesBody.tools[0].type, 'image_generation');
    assert.strictEqual(responsesBody.tools[0].action, 'edit');
    assert.strictEqual(responsesBody.tools[0].model, 'gpt-image-2.6');

    const key = capability.cacheKey({
      baseUrl: 'https://api.example.test/v1',
      model: 'gpt-image-2.6',
      mode: 'edit_image',
    });
    assert.strictEqual(JSON.parse(cache.values.get(key)).profile, 'gpt-image-responses');

    const second = makeJob({
      id: 'imgjob-format-edit-2',
      mode: 'edit_image',
      payload: { model: 'gpt-image-2.6', prompt: '把天空改成晚霞' },
      files: [{ name: 'cat.png', type: 'image/png', data: PNG_BASE64 }],
    });
    await runImageJob(second, { upstreamTimeoutMs: 1000, imageCapability: capability });
    assert.strictEqual(second.status, 'done');
    assert.strictEqual(calls.length, 3, 'the cached Responses edit format must be used directly next time');
    assert.strictEqual(calls[2].url, 'https://api.example.test/v1/responses');
  } finally {
    global.fetch = previousFetch;
    if (previousAllowPrivate === undefined) delete process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
    else process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = previousAllowPrivate;
  }
}

module.exports = [
  testImageJobProbesCoreFormatOnceAndReusesGlobalCache,
  testImageJobDoesNotRetryNonFormatFailures,
  testImageEditFallsBackToResponsesAndReusesCachedFormat,
];
