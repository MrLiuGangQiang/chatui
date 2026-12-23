'use strict';

const assert = require('assert');
const {
  WEB_SEARCH_CACHE_PREFIX,
  WEB_SEARCH_CACHE_TTL_SECONDS,
  WEB_SEARCH_CACHE_VERSION,
  normalizeWebSearchBaseUrl,
  webSearchCacheKey,
  createWebSearchCapabilityService,
} = require('../../server/services/agent/web-search-capability.service');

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

async function testWebSearchCapabilityDefaultsProbeOrderForModel() {
  const service = createWebSearchCapabilityService();
  const deepSeek = await service.resolve({
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-pro',
  });
  assert.strictEqual(deepSeek.method, 'deepseek_web');
  assert.strictEqual(deepSeek.cacheHit, false);
  assert.deepStrictEqual(deepSeek.tools, [
    { type: 'deepseek_web_search' },
    { type: 'deepseek_read_url' },
  ]);
  assert.deepStrictEqual(deepSeek.candidates.map(plan => plan.method), ['deepseek_web', 'web_search']);

  const deepSeekFalsh = await service.resolve({
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-falsh',
  });
  assert.strictEqual(deepSeekFalsh.method, 'deepseek_web');
  assert.deepStrictEqual(deepSeekFalsh.candidates.map(plan => plan.method), ['deepseek_web', 'web_search']);

  const generic = await service.resolve({
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-test',
  });
  assert.strictEqual(generic.method, 'web_search');
  assert.deepStrictEqual(generic.tools, [{ type: 'web_search' }]);
  assert.deepStrictEqual(generic.candidates.map(plan => plan.method), ['web_search', 'deepseek_web']);
}

async function testWebSearchCapabilitySharesSuccessfulMethodGlobally() {
  const cache = createMemoryCache();
  const firstInstance = createWebSearchCapabilityService({
    cache,
    now: () => 1700000000000,
  });
  const secondInstance = createWebSearchCapabilityService({ cache });

  const remembered = await firstInstance.remember({
    baseUrl: 'https://ENDPOINT.example/v1/',
    model: 'deepseek-pro',
    method: 'web_search',
  });
  assert.strictEqual(remembered, true);
  assert.strictEqual(cache.writes.length, 1);
  assert.strictEqual(cache.writes[0].ttlSeconds, WEB_SEARCH_CACHE_TTL_SECONDS);
  assert.deepStrictEqual(cache.writes[0].value, {
    version: WEB_SEARCH_CACHE_VERSION,
    method: 'web_search',
    updatedAt: 1700000000000,
  });

  const sharedHit = await secondInstance.resolve({
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-pro',
  });
  assert.strictEqual(sharedHit.cacheHit, true, 'another instance must reuse the shared Redis result');
  assert.strictEqual(sharedHit.method, 'web_search');
  assert.deepStrictEqual(sharedHit.tools, [{ type: 'web_search' }]);

  const otherEndpoint = await secondInstance.resolve({
    baseUrl: 'https://other.example/v1',
    model: 'deepseek-pro',
  });
  assert.strictEqual(otherEndpoint.cacheHit, false, 'the cache must stay isolated by baseUrl');
  assert.strictEqual(otherEndpoint.method, 'deepseek_web');

  const otherModel = await secondInstance.resolve({
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-v4-pro',
  });
  assert.strictEqual(otherModel.cacheHit, false, 'the cache must stay isolated by model');
  assert.strictEqual(otherModel.method, 'deepseek_web');

  await secondInstance.forget({
    baseUrl: 'https://endpoint.example/v1/',
    model: 'deepseek-pro',
  });
  const afterForget = await firstInstance.resolve({
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-pro',
  });
  assert.strictEqual(afterForget.cacheHit, false, 'an evicted or cleared cache must restart the probe order');
  assert.strictEqual(afterForget.method, 'deepseek_web');
}

async function testWebSearchCapabilityPrefersCachedDeepSeekMethod() {
  const cache = createMemoryCache();
  const service = createWebSearchCapabilityService({ cache });
  assert.strictEqual(await service.remember({
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-pro',
    method: 'deepseek_web',
  }), true);
  const resolved = await service.resolve({
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-pro',
  });
  assert.strictEqual(resolved.cacheHit, true);
  assert.strictEqual(resolved.method, 'deepseek_web');
  assert.deepStrictEqual(resolved.tools, [
    { type: 'deepseek_web_search' },
    { type: 'deepseek_read_url' },
  ]);
}

async function testWebSearchCapabilityIgnoresInvalidCachedMethods() {
  const cache = createMemoryCache();
  const service = createWebSearchCapabilityService({ cache });
  const key = webSearchCacheKey({ baseUrl: 'https://endpoint.example/v1', model: 'gpt-test' });
  cache.values.set(key, JSON.stringify({ version: WEB_SEARCH_CACHE_VERSION, method: 'legacy-search' }));
  const resolved = await service.resolve({ baseUrl: 'https://endpoint.example/v1', model: 'gpt-test' });
  assert.strictEqual(resolved.cacheHit, false);
  cache.values.set(key, JSON.stringify({ version: WEB_SEARCH_CACHE_VERSION - 1, method: 'web_search' }));
  const legacyVersion = await service.resolve({ baseUrl: 'https://endpoint.example/v1', model: 'gpt-test' });
  assert.strictEqual(legacyVersion.cacheHit, false, 'cache entries written before native search verification must be ignored');
  assert.strictEqual(legacyVersion.method, 'web_search');
  assert.strictEqual(resolved.method, 'web_search');
  assert.strictEqual(await service.remember({
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-test',
    method: 'legacy-search',
  }), false);
}

async function testWebSearchCapabilityFailsOpenWhenRedisIsUnavailable() {
  const failingCache = {
    async getJson() { throw new Error('redis down'); },
    async setJson() { throw new Error('redis down'); },
    async delete() { throw new Error('redis down'); },
  };
  const service = createWebSearchCapabilityService({ cache: failingCache });
  const resolved = await service.resolve({ baseUrl: 'https://endpoint.example/v1', model: 'deepseek-pro' });
  assert.strictEqual(resolved.method, 'deepseek_web');
  assert.strictEqual(resolved.cacheHit, false);
  assert.strictEqual(await service.remember({
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-pro',
    method: 'web_search',
  }), false);
  assert.strictEqual(await service.forget({
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-pro',
  }), false);
}

async function testWebSearchCapabilityIgnoresLegacyBuiltinCache() {
  const cache = createMemoryCache();
  const service = createWebSearchCapabilityService({ cache });
  const key = webSearchCacheKey({ baseUrl: 'https://endpoint.example/v1', model: 'deepseek-pro' });
  cache.values.set(key, JSON.stringify({ version: WEB_SEARCH_CACHE_VERSION, method: 'builtin' }));
  const resolved = await service.resolve({
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-pro',
  });
  assert.strictEqual(resolved.cacheHit, false, 'legacy builtin entries must be ignored');
  assert.strictEqual(resolved.method, 'deepseek_web');
  assert.deepStrictEqual(resolved.tools, [
    { type: 'deepseek_web_search' },
    { type: 'deepseek_read_url' },
  ]);
  assert.strictEqual(await service.remember({
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-pro',
    method: 'builtin',
  }), false);
}

function testWebSearchCacheKeyNormalizesAndHashesEndpointIdentity() {
  const key = webSearchCacheKey({
    baseUrl: 'https://ENDPOINT.example/v1/',
    model: 'deepseek-pro',
  });
  assert.ok(key.startsWith(WEB_SEARCH_CACHE_PREFIX));
  assert.match(key.slice(WEB_SEARCH_CACHE_PREFIX.length), /^[a-f0-9]{64}$/);
  assert.strictEqual(key, webSearchCacheKey({
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-pro',
  }));
  assert.notStrictEqual(key, webSearchCacheKey({
    baseUrl: 'https://endpoint.example/v2',
    model: 'deepseek-pro',
  }));
  assert.notStrictEqual(key, webSearchCacheKey({
    baseUrl: 'https://endpoint.example/v1',
    model: 'deepseek-v4-pro',
  }));
  assert.ok(!key.includes('endpoint.example'));
  assert.ok(!key.includes('deepseek-pro'));
  assert.strictEqual(normalizeWebSearchBaseUrl('https://endpoint.example/v1///'), 'https://endpoint.example/v1');
  assert.strictEqual(
    normalizeWebSearchBaseUrl('https://endpoint.example/v1///?tenant=one#section'),
    'https://endpoint.example/v1?tenant=one',
  );
  assert.strictEqual(webSearchCacheKey({ baseUrl: '', model: 'gpt-test' }), '');
  assert.strictEqual(webSearchCacheKey({ baseUrl: 'https://endpoint.example/v1', model: '' }), '');
}

module.exports = [
  testWebSearchCapabilityDefaultsProbeOrderForModel,
  testWebSearchCapabilitySharesSuccessfulMethodGlobally,
  testWebSearchCapabilityPrefersCachedDeepSeekMethod,
  testWebSearchCapabilityIgnoresInvalidCachedMethods,
  testWebSearchCapabilityFailsOpenWhenRedisIsUnavailable,
  testWebSearchCapabilityIgnoresLegacyBuiltinCache,
  testWebSearchCacheKeyNormalizesAndHashesEndpointIdentity,
];
