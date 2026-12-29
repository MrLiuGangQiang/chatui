'use strict';

const assert = require('assert');
const {
  IMAGE_CAPABILITY_CACHE_PREFIX,
  IMAGE_CAPABILITY_CACHE_TTL_SECONDS,
  IMAGE_CAPABILITY_CACHE_VERSION,
  imageCapabilityCacheKey,
  imageFormatProfiles,
  createImageCapabilityService,
} = require('../../server/services/image-capability.service');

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

async function testImageCapabilityDefaultsToGptImageFormatAndSharesCache() {
  const cache = createMemoryCache();
  const first = createImageCapabilityService({ cache, now: () => 1700000000000 });
  const initial = await first.resolve({
    baseUrl: 'https://ENDPOINT.example/v1/',
    model: 'gpt-image-2.6',
    mode: 'image',
  });
  assert.strictEqual(initial.cacheHit, false);
  assert.strictEqual(initial.profile, 'gpt-image-api');
  assert.strictEqual(initial.transport, 'image_api');
  assert.strictEqual(initial.parameterFormat, 'gpt-image');
  assert.deepStrictEqual(initial.profiles.map(item => item.id), [
    'gpt-image-api',
    'gpt-image-api-core',
  ]);
  assert.deepStrictEqual(initial.profiles.map(item => item.transport), [
    'image_api',
    'image_api',
  ]);

  assert.strictEqual(await first.remember({
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-image-2.6',
    mode: 'image',
    transport: 'image_api',
    profile: 'gpt-image-api-core',
  }), true);
  assert.strictEqual(cache.writes.length, 1);
  assert.strictEqual(cache.writes[0].ttlSeconds, IMAGE_CAPABILITY_CACHE_TTL_SECONDS);
  assert.deepStrictEqual(cache.writes[0].value, {
    version: IMAGE_CAPABILITY_CACHE_VERSION,
    profile: 'gpt-image-api-core',
    model: 'gpt-image-2.6',
    mode: 'image',
    transport: 'image_api',
    parameterFormat: 'minimal',
    updatedAt: 1700000000000,
  });

  const second = createImageCapabilityService({ cache });
  const shared = await second.resolve({
    baseUrl: 'https://endpoint.example/v1/',
    model: 'gpt-image-2.6',
    mode: 'image',
  });
  assert.strictEqual(shared.cacheHit, true);
  assert.strictEqual(shared.profile, 'gpt-image-api-core');
  assert.strictEqual(shared.parameterFormat, 'minimal');
  assert.deepStrictEqual(shared.profiles.map(item => item.id), [
    'gpt-image-api-core',
    'gpt-image-api',
  ]);

  const otherModel = await second.resolve({
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-image-2.5',
    mode: 'image',
  });
  assert.strictEqual(otherModel.cacheHit, false, 'cache must stay isolated by model');
  const otherEndpoint = await second.resolve({
    baseUrl: 'https://other.example/v1',
    model: 'gpt-image-2.6',
    mode: 'image',
  });
  assert.strictEqual(otherEndpoint.cacheHit, false, 'cache must stay isolated by endpoint');

  await second.forget({ baseUrl: 'https://endpoint.example/v1', model: 'gpt-image-2.6', mode: 'image' });
  const afterForget = await first.resolve({
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-image-2.6',
    mode: 'image',
  });
  assert.strictEqual(afterForget.cacheHit, false);
  assert.strictEqual(afterForget.profile, 'gpt-image-api');
}

function testImageCapabilityKeepsGenerationOnImageApiAndAllowsEditResponsesFallback() {
  assert.deepStrictEqual(
    imageFormatProfiles({ mode: 'image', transport: 'responses' }).map(item => item.id),
    ['gpt-image-api', 'gpt-image-api-core'],
    'generation must never switch to the Responses transport',
  );
  assert.deepStrictEqual(
    imageFormatProfiles({ mode: 'edit_image', transport: 'image_api' }).map(item => item.id),
    ['gpt-image-api', 'gpt-image-api-core', 'gpt-image-responses', 'gpt-image-responses-core'],
  );
  assert.deepStrictEqual(
    imageFormatProfiles({ mode: 'edit_image', transport: 'responses' }).map(item => item.id),
    ['gpt-image-responses', 'gpt-image-responses-core', 'gpt-image-api', 'gpt-image-api-core'],
  );
}

async function testImageCapabilityIgnoresInvalidCacheAndFailsOpen() {
  const cache = createMemoryCache();
  const service = createImageCapabilityService({ cache });
  const key = imageCapabilityCacheKey({
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-image-2.6',
    mode: 'image',
  });
  cache.values.set(key, JSON.stringify({
    version: IMAGE_CAPABILITY_CACHE_VERSION,
    profile: 'unknown-profile',
  }));
  const invalidProfile = await service.resolve({
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-image-2.6',
    mode: 'image',
  });
  assert.strictEqual(invalidProfile.cacheHit, false);
  assert.strictEqual(invalidProfile.profile, 'gpt-image-api');

  cache.values.set(key, JSON.stringify({
    version: IMAGE_CAPABILITY_CACHE_VERSION - 1,
    profile: 'gpt-image-api-core',
  }));
  const legacyVersion = await service.resolve({
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-image-2.6',
    mode: 'image',
  });
  assert.strictEqual(legacyVersion.cacheHit, false);

  assert.strictEqual(await service.remember({
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-image-2.6',
    mode: 'image',
    profile: 'not-a-profile',
  }), false);

  const failingCache = {
    async getJson() { throw new Error('redis down'); },
    async setJson() { throw new Error('redis down'); },
    async delete() { throw new Error('redis down'); },
  };
  const failing = createImageCapabilityService({ cache: failingCache });
  const resolved = await failing.resolve({
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-image-2.6',
    mode: 'image',
  });
  assert.strictEqual(resolved.cacheHit, false);
  assert.strictEqual(resolved.profile, 'gpt-image-api');
  assert.strictEqual(await failing.remember({
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-image-2.6',
    mode: 'image',
    profile: 'gpt-image-api',
  }), false);
  assert.strictEqual(await failing.forget({
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-image-2.6',
    mode: 'image',
  }), false);
}

function testImageCapabilityCacheKeyNormalizesEndpointModelAndMode() {
  const key = imageCapabilityCacheKey({
    baseUrl: 'https://ENDPOINT.example/v1/',
    model: 'gpt-image-2.6',
    mode: 'image',
  });
  assert.ok(key.startsWith(IMAGE_CAPABILITY_CACHE_PREFIX));
  assert.match(key.slice(IMAGE_CAPABILITY_CACHE_PREFIX.length), /^[a-f0-9]{64}$/);
  assert.strictEqual(key, imageCapabilityCacheKey({
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-image-2.6',
    mode: 'image',
  }));
  assert.notStrictEqual(key, imageCapabilityCacheKey({
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-image-2.5',
    mode: 'image',
  }));
  assert.notStrictEqual(key, imageCapabilityCacheKey({
    baseUrl: 'https://endpoint.example/v1',
    model: 'gpt-image-2.6',
    mode: 'edit_image',
  }));
  assert.strictEqual(imageCapabilityCacheKey({ baseUrl: '', model: 'gpt-image-2.6' }), '');
  assert.strictEqual(imageCapabilityCacheKey({ baseUrl: 'https://endpoint.example/v1', model: '' }), '');
}

module.exports = [
  testImageCapabilityDefaultsToGptImageFormatAndSharesCache,
  testImageCapabilityKeepsGenerationOnImageApiAndAllowsEditResponsesFallback,
  testImageCapabilityIgnoresInvalidCacheAndFailsOpen,
  testImageCapabilityCacheKeyNormalizesEndpointModelAndMode,
];
