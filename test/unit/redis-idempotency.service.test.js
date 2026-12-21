'use strict';

const assert = require('assert');
const { createRedisIdempotencyService } = require('../../server/services/redis-idempotency.service');

function makeRedis() {
  const store = new Map();
  return {
    status: 'ready',
    store,
    fail: false,
    async eval(script, keyCount, ...args) {
      if (this.fail) throw Object.assign(new Error('redis unavailable'), { code: 'ECONNREFUSED' });
      assert.strictEqual(keyCount, 2);
      const [key, fingerprintKey] = args;
      if (script.includes('local keyValue')) {
        const raw = args[2];
        const fingerprint = args[3];
        const existing = store.get(key);
        if (existing) {
          const record = JSON.parse(existing);
          return record.fingerprint === fingerprint ? ['consumed', existing, 'key'] : ['conflict', existing, 'key'];
        }
        const content = store.get(fingerprintKey);
        if (content) return ['consumed', content, 'content'];
        store.set(key, raw);
        store.set(fingerprintKey, raw);
        return ['new', raw];
      }
      if (script.includes('local removed = 0')) {
        const fingerprint = args[2];
        const expectedResult = args[3];
        let removed = 0;
        for (const candidate of [key, fingerprintKey]) {
          const rawValue = store.get(candidate);
          if (!rawValue) continue;
          const record = JSON.parse(rawValue);
          if (record.fingerprint !== fingerprint) continue;
          if (expectedResult && String(record.result) !== String(expectedResult)) continue;
          store.delete(candidate);
          removed += 1;
        }
        return removed;
      }
      const raw = args[2];
      store.set(key, raw);
      store.set(fingerprintKey, raw);
      return 1;
    },
    async mget(...keys) {
      return keys.map(key => store.get(key) || null);
    },
  };
}

async function testRedisClaimDeduplicatesAcrossServiceInstances() {
  const redis = makeRedis();
  const first = createRedisIdempotencyService({ client: redis });
  const second = createRedisIdempotencyService({ client: redis });
  const request = { key: 'ep1-key', fingerprint: 'fingerprint-a', scope: 'owner-a:submission-a', result: 'job-a' };

  assert.strictEqual((await first.claim(request)).status, 'new');
  assert.strictEqual((await second.claim(request)).status, 'consumed');
  assert.strictEqual(redis.store.size, 2, 'one logical claim must own one key entry and one fingerprint entry');
}

async function testRedisContentFingerprintDeduplicatesDifferentKeys() {
  const redis = makeRedis();
  const service = createRedisIdempotencyService({ client: redis });
  await service.claim({ key: 'ep1-first', fingerprint: 'same-content', scope: 'owner:submission', result: 'job-1' });
  const replay = await service.claim({ key: 'ep1-second', fingerprint: 'same-content', scope: 'owner:submission', result: 'job-2' });
  assert.strictEqual(replay.status, 'consumed');
  assert.strictEqual(replay.result, 'job-1');
  assert.strictEqual(replay.matchedBy, 'content');
}

async function testRedisReleaseAllowsFailedJobRetryWithoutLeakingRawKeys() {
  const redis = makeRedis();
  const service = createRedisIdempotencyService({ client: redis });
  const request = { key: 'secret-idempotency-key', fingerprint: 'fingerprint-secret', scope: 'owner-secret:submission-secret', result: 'job-1' };
  await service.claim(request);
  await service.consume(request);
  assert.strictEqual(await service.release({ ...request, result: 'different-job' }), false);
  assert.strictEqual(await service.release(request), true);
  assert.strictEqual((await service.claim(request)).status, 'new');
  for (const key of redis.store.keys()) {
    assert.ok(!key.includes('secret-idempotency-key'));
    assert.ok(!key.includes('fingerprint-secret'));
    assert.ok(!key.includes('owner-secret'));
  }
}

async function testRedisFailureFallsBackToLocalPendingClaim() {
  const redis = makeRedis();
  redis.fail = true;
  const service = createRedisIdempotencyService({ client: redis });
  const request = { key: 'ep1-fallback', fingerprint: 'fingerprint', scope: 'owner:submission', result: 'job-a' };
  assert.strictEqual((await service.claim(request)).status, 'new');
  assert.strictEqual((await service.claim(request)).status, 'consumed');
}

module.exports = [
  testRedisClaimDeduplicatesAcrossServiceInstances,
  testRedisContentFingerprintDeduplicatesDifferentKeys,
  testRedisReleaseAllowsFailedJobRetryWithoutLeakingRawKeys,
  testRedisFailureFallsBackToLocalPendingClaim,
];