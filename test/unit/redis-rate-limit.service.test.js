'use strict';

const assert = require('assert');
const { createRedisRateLimitService, rateLimitHeaders } = require('../../server/services/redis-rate-limit.service');

function makeRedis(nowRef) {
  const store = new Map();
  return {
    status: 'ready',
    store,
    fail: false,
    async eval(script, keyCount, key, limit, windowMs) {
      if (this.fail) throw Object.assign(new Error('redis unavailable'), { code: 'ECONNREFUSED' });
      assert.strictEqual(keyCount, 1);
      const now = nowRef.value;
      let entry = store.get(key);
      if (!entry || entry.resetAt <= now) {
        entry = { count: 0, resetAt: now + Number(windowMs) };
        store.set(key, entry);
      }
      entry.count += 1;
      const allowed = entry.count <= Number(limit) ? 1 : 0;
      return [allowed, Math.max(0, Number(limit) - entry.count), Math.max(0, entry.resetAt - now)];
    },
  };
}

async function testRedisRateLimitIsSharedAcrossServiceInstances() {
  const nowRef = { value: 1000 };
  const redis = makeRedis(nowRef);
  const first = createRedisRateLimitService({ client: redis, now: () => nowRef.value });
  const second = createRedisRateLimitService({ client: redis, now: () => nowRef.value });
  const input = { scope: 'job:create:chat', identity: 'principal-secret', limit: 2, windowMs: 60000 };
  assert.strictEqual((await first.check(input)).allowed, true);
  assert.strictEqual((await second.check(input)).allowed, true);
  const blocked = await first.check(input);
  assert.strictEqual(blocked.allowed, false);
  assert.strictEqual(blocked.remaining, 0);
  assert.ok(blocked.resetMs > 0);
}

async function testRedisRateLimitWindowResets() {
  const nowRef = { value: 1000 };
  const redis = makeRedis(nowRef);
  const service = createRedisRateLimitService({ client: redis, now: () => nowRef.value });
  const input = { scope: 'usage:overview', identity: '127.0.0.1', limit: 1, windowMs: 1000 };
  assert.strictEqual((await service.check(input)).allowed, true);
  assert.strictEqual((await service.check(input)).allowed, false);
  nowRef.value = 2001;
  assert.strictEqual((await service.check(input)).allowed, true);
}

async function testRedisRateLimitFailureUsesLocalAtomicFallback() {
  const nowRef = { value: 1000 };
  const redis = makeRedis(nowRef);
  redis.fail = true;
  const service = createRedisRateLimitService({ client: redis, now: () => nowRef.value });
  const input = { scope: 'auth:login', identity: '127.0.0.1', limit: 1, windowMs: 1000 };
  assert.strictEqual((await service.check(input)).allowed, true);
  assert.strictEqual((await service.check(input)).allowed, false);
}

async function testRateLimitKeysAndHeadersDoNotExposeIdentity() {
  const nowRef = { value: 1000 };
  const redis = makeRedis(nowRef);
  const service = createRedisRateLimitService({ client: redis, now: () => nowRef.value });
  const result = await service.check({ scope: 'auth:login-secret', identity: 'raw-client-secret', limit: 5, windowMs: 1000 });
  const keys = [...redis.store.keys()];
  assert.strictEqual(keys.length, 1);
  assert.ok(!keys[0].includes('auth:login-secret'));
  assert.ok(!keys[0].includes('raw-client-secret'));
  assert.deepStrictEqual(rateLimitHeaders(result), {
    'X-RateLimit-Limit': '5',
    'X-RateLimit-Remaining': '4',
    'Retry-After': '1',
  });
}

module.exports = [
  testRedisRateLimitIsSharedAcrossServiceInstances,
  testRedisRateLimitWindowResets,
  testRedisRateLimitFailureUsesLocalAtomicFallback,
  testRateLimitKeysAndHeadersDoNotExposeIdentity,
];