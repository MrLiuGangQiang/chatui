'use strict';

const assert = require('assert');
const { bindJobOwnerScope, jobOwnerScopeFromJob } = require('../../server/security/job-ownership');
const { createRedisJobStateService } = require('../../server/jobs/redis-state');

function makeRedis() {
  const strings = new Map();
  const ttls = new Map();
  const events = [];
  return {
    status: 'ready',
    strings,
    ttls,
    events,
    async set(key, value, mode, ttl) {
      assert.strictEqual(mode, 'PX');
      strings.set(key, value);
      ttls.set(key, ttl);
      return 'OK';
    },
    async get(key) { return strings.get(key) || null; },
    async del(key) { return strings.delete(key) ? 1 : 0; },
    async xadd(_stream, _maxLenMode, _maxLen, _star, _trimMarker, field, value) {
      assert.strictEqual(field, 'payload');
      events.push(JSON.parse(value));
      return `${events.length}-0`;
    },
  };
}

function sampleJob(ownerScope, overrides = {}) {
  const job = {
    id: 'chatjob-cross-12345678',
    kind: 'chat',
    status: 'running',
    createdAt: 1000,
    updatedAt: 2000,
    apiKey: 'raw-api-key-must-not-persist',
    payload: { messages: [{ role: 'user', content: 'private request' }] },
    data: { choices: [{ message: { content: 'A', reasoning_content: '' } }] },
    error: '',
    compactStream: true,
    streamSeq: 3,
    firstTokenMs: 12,
    durationMs: null,
    ...overrides,
  };
  bindJobOwnerScope(job, ownerScope);
  return job;
}

async function testRedisJobStatePersistsOnlySharedPublicSnapshot() {
  const redis = makeRedis();
  const service = createRedisJobStateService({ client: redis, instanceId: 'instance-a' });
  const ownerScope = Buffer.alloc(32, 1).toString('base64url');
  const job = sampleJob(ownerScope);
  assert.strictEqual(await service.saveNow(job, { kind: 'chat' }), true);
  const raw = redis.strings.get(service.keyFor('chat', job.id));
  assert.ok(raw, 'the job snapshot must be stored under the job key');
  assert.ok(!raw.includes('raw-api-key-must-not-persist'));
  assert.ok(!raw.includes('private request'));
  assert.ok(raw.includes('"kind":"chat"'));
  assert.ok(raw.includes(ownerScope));
  assert.strictEqual(redis.events.length, 1);
  assert.strictEqual(redis.events[0].instanceId, 'instance-a');
}

async function testRedisJobStateLoadHydratesStableOwnedObject() {
  const redis = makeRedis();
  const service = createRedisJobStateService({ client: redis });
  const ownerScope = Buffer.alloc(32, 2).toString('base64url');
  const job = sampleJob(ownerScope);
  await service.saveNow(job, { kind: 'chat' });
  const first = await service.load('chat', job.id);
  assert.strictEqual(jobOwnerScopeFromJob(first), ownerScope);
  job.data.choices[0].message.content = 'AB';
  job.updatedAt = 3000;
  await service.saveNow(job, { kind: 'chat' });
  const second = await service.load('chat', job.id);
  assert.strictEqual(second, first, 'stream updates must reuse one local job object for active SSE bindings');
  assert.strictEqual(second.data.choices[0].message.content, 'AB');
}

async function testExpiredRunningLeaseBecomesTerminalInterruption() {
  let current = 10000;
  const redis = makeRedis();
  const service = createRedisJobStateService({
    client: redis,
    instanceId: 'instance-a',
    now: () => current,
    leaseMs: 60000,
    leaseHeartbeatMs: 5000,
  });
  const ownerScope = Buffer.alloc(32, 6).toString('base64url');
  const job = sampleJob(ownerScope, { id: 'chatjob-interrupt-12345678' });
  await service.saveNow(job, { kind: 'chat' });
  assert.ok(redis.strings.has(service.leaseKeyFor('chat', job.id)), 'a running job must publish a lease');

  await redis.del(service.leaseKeyFor('chat', job.id));
  const interrupted = await service.load('chat', job.id);
  assert.strictEqual(interrupted.status, 'error');
  assert.strictEqual(interrupted.errorCode, 'JOB_INTERRUPTED_BY_RESTART');
  assert.strictEqual(interrupted.error, '\u4efb\u52a1\u56e0\u670d\u52a1\u91cd\u542f\u5df2\u4e2d\u65ad\uff0c\u8bf7\u91cd\u65b0\u53d1\u9001');
  assert.strictEqual(redis.strings.has(service.leaseKeyFor('chat', job.id)), false, 'an interrupted job must release its lease');
  const persisted = JSON.parse(redis.strings.get(service.keyFor('chat', job.id)));
  assert.strictEqual(persisted.status, 'error');
  assert.strictEqual(persisted.errorCode, 'JOB_INTERRUPTED_BY_RESTART');
  assert.strictEqual(redis.events.at(-1).status, 'error');
  await service.stop();
}

async function testRedisJobStreamDispatchIgnoresOriginAndUpdatesRemoteInstance() {
  const redis = makeRedis();
  const updates = [];
  const service = createRedisJobStateService({
    client: redis,
    instanceId: 'instance-b',
    onUpdate: (kind, job) => updates.push({ kind, content: job.data.choices[0].message.content }),
  });
  const ownerScope = Buffer.alloc(32, 3).toString('base64url');
  const job = sampleJob(ownerScope, { id: 'chatjob-remote-12345678' });
  await service.saveNow(job, { kind: 'chat' });

  await service.handleStreamMessage({ kind: 'chat', jobId: job.id, instanceId: 'instance-b' });
  assert.strictEqual(updates.length, 0, 'the origin instance must not echo its own Redis event into SSE');
  await service.handleStreamMessage({ kind: 'chat', jobId: job.id, instanceId: 'instance-a' });
  assert.deepStrictEqual(updates, [{ kind: 'chat', content: 'A' }]);
}

async function testSnapshotKeepsNullableMetricsNull() {
  const snapshot = createRedisJobStateService({}).buildSnapshot({
    id: 'chatjob-null-12345678',
    kind: 'chat',
    status: 'running',
    createdAt: 1,
    updatedAt: 2,
    firstTokenMs: null,
    durationMs: null,
  });
  assert.strictEqual(snapshot.firstTokenMs, null);
  assert.strictEqual(snapshot.durationMs, null);
}

async function testRemoteSnapshotCacheIsBounded() {
  const redis = makeRedis();
  const service = createRedisJobStateService({ client: redis, snapshotCacheMaxEntries: 1 });
  const ownerScope = Buffer.alloc(32, 5).toString('base64url');
  const first = sampleJob(ownerScope, { id: 'chatjob-cache-first-12345678' });
  const second = sampleJob(ownerScope, { id: 'chatjob-cache-second-12345678' });
  await service.saveNow(first, { kind: 'chat' });
  await service.saveNow(second, { kind: 'chat' });
  const firstLoaded = await service.load('chat', first.id);
  await service.load('chat', second.id);
  first.data.choices[0].message.content = 'reloaded';
  await service.saveNow(first, { kind: 'chat' });
  const firstReloaded = await service.load('chat', first.id);
  assert.notStrictEqual(firstReloaded, firstLoaded, 'the least-recently-used remote snapshot must be evicted');
  assert.strictEqual(firstReloaded.data.choices[0].message.content, 'reloaded');
}

async function testRedisJobRemoveDeletesSnapshotAndPublishesDeletion() {
  const redis = makeRedis();
  const service = createRedisJobStateService({ client: redis });
  const ownerScope = Buffer.alloc(32, 4).toString('base64url');
  const job = sampleJob(ownerScope, { id: 'agentjob-remove-12345678', kind: 'agent' });
  await service.saveNow(job, { kind: 'agent' });
  assert.strictEqual(await service.remove('agent', job.id), true);
  assert.strictEqual(redis.strings.size, 0);
  assert.strictEqual(redis.events.at(-1).deleted, true);
}

module.exports = [
  testRedisJobStatePersistsOnlySharedPublicSnapshot,
  testRedisJobStateLoadHydratesStableOwnedObject,
  testExpiredRunningLeaseBecomesTerminalInterruption,
  testRedisJobStreamDispatchIgnoresOriginAndUpdatesRemoteInstance,
  testSnapshotKeepsNullableMetricsNull,
  testRemoteSnapshotCacheIsBounded,
  testRedisJobRemoveDeletesSnapshotAndPublishesDeletion,
];