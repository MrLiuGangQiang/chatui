'use strict';

const assert = require('assert');
const { bindJobOwnerScope, jobOwnerScopeFromJob } = require('../../server/security/job-ownership');
const { createRedisJobStateService } = require('../../server/jobs/redis-state');
const { makeRedisJobStateFake } = require('../helpers/redis-job-state-fake');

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
  const redis = makeRedisJobStateFake();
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

async function testRedisAgentClaimSurvivesNotificationFailureAfterLeaseCommit() {
  const redis = makeRedisJobStateFake();
  redis.xadd = async () => { throw new Error('notifications unavailable'); };
  const service = createRedisJobStateService({ client: redis, instanceId: 'agent-runner' });
  const job = sampleJob(Buffer.alloc(32, 1).toString('base64url'), { id: 'agentjob-publish-0001', kind: 'agent' });
  try {
    assert.strictEqual(await service.saveNow(job), true, 'a committed lease is not a competing runner');
    assert.strictEqual(await redis.get(service.leaseKeyFor('agent', job.id)), 'agent-runner');
    assert.strictEqual((await service.load('agent', job.id)).status, 'running');
  } finally {
    await service.stop();
  }
}

async function testRedisJobStateLoadHydratesStableOwnedObject() {
  const redis = makeRedisJobStateFake();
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
  const redis = makeRedisJobStateFake();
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
  const redis = makeRedisJobStateFake();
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
  const redis = makeRedisJobStateFake();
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
  const redis = makeRedisJobStateFake();
  const service = createRedisJobStateService({ client: redis });
  const ownerScope = Buffer.alloc(32, 4).toString('base64url');
  const job = sampleJob(ownerScope, { id: 'agentjob-remove-12345678', kind: 'agent' });
  await service.saveNow(job, { kind: 'agent' });
  assert.strictEqual(await service.remove('agent', job.id), true);
  assert.strictEqual(redis.strings.size, 0);
  assert.strictEqual(redis.events.at(-1).deleted, true);
}

async function testRedisJobStateRejectsStaleRunnerAfterLeaseTakeover() {
  const redis = makeRedisJobStateFake();
  const ownerScope = Buffer.alloc(32, 8).toString('base64url');
  const job = sampleJob(ownerScope, { id: 'chatjob-lease-takeover-12345678' });
  const serviceA = createRedisJobStateService({ client: redis, instanceId: 'instance-a' });
  const serviceB = createRedisJobStateService({ client: redis, instanceId: 'instance-b' });
  await serviceA.saveNow(job, { kind: 'chat' });
  const snapshotKey = serviceA.keyFor('chat', job.id);
  const leaseKey = serviceA.leaseKeyFor('chat', job.id);
  const baseline = redis.strings.get(snapshotKey);
  redis.strings.set(leaseKey, 'instance-b');

  job.data.choices[0].message.content = 'STALE_RUNNING_WRITE';
  job.updatedAt = 9000;
  assert.strictEqual(await serviceA.saveNow(job, { kind: 'chat' }), false,
    'a stale runner must not overwrite a snapshot once another instance owns the lease');
  assert.strictEqual(redis.strings.get(snapshotKey), baseline);
  assert.strictEqual(redis.strings.get(leaseKey), 'instance-b');

  job.status = 'done';
  job.durationMs = 1;
  assert.strictEqual(await serviceA.saveNow(job, { kind: 'chat' }), false,
    'a stale runner must not finalize a job owned by another instance');
  assert.strictEqual(redis.strings.get(leaseKey), 'instance-b', 'stale finalization must not delete the new owner lease');
  assert.strictEqual(await serviceA.remove('chat', job.id), false,
    'a stale instance must not delete a job leased by another instance');
  assert.strictEqual(redis.strings.get(snapshotKey), baseline);
  await serviceA.stop();
  await serviceB.stop();
}

async function testRedisJobStateDoesNotReacquireOwnedSnapshotAfterLeaseExpiry() {
  let current = 10000;
  const redis = makeRedisJobStateFake();
  const ownerScope = Buffer.alloc(32, 9).toString('base64url');
  const job = sampleJob(ownerScope, { id: 'chatjob-lease-expired-12345678' });
  const serviceA = createRedisJobStateService({
    client: redis,
    instanceId: 'instance-a',
    now: () => current,
    leaseMs: 60000,
    leaseHeartbeatMs: 5000,
  });
  const serviceB = createRedisJobStateService({
    client: redis,
    instanceId: 'instance-b',
    now: () => current,
    leaseMs: 60000,
    leaseHeartbeatMs: 5000,
  });
  await serviceA.saveNow(job, { kind: 'chat' });
  const snapshotKey = serviceA.keyFor('chat', job.id);
  const leaseKey = serviceA.leaseKeyFor('chat', job.id);
  const baseline = redis.strings.get(snapshotKey);
  await redis.del(leaseKey);

  current += 1000;
  job.data.choices[0].message.content = 'RESURRECTED';
  assert.strictEqual(await serviceA.saveNow(job, { kind: 'chat' }), false,
    'an expired owner must not silently reacquire an existing running snapshot');
  assert.strictEqual(await serviceB.saveNow(job, { kind: 'chat' }), false,
    'another instance must not take over an existing running snapshot without an explicit recovery path');
  assert.strictEqual(redis.strings.get(snapshotKey), baseline);
  assert.strictEqual(redis.strings.has(leaseKey), false);
  const interrupted = await serviceA.load('chat', job.id);
  assert.strictEqual(interrupted.status, 'error');
  assert.strictEqual(interrupted.errorCode, 'JOB_INTERRUPTED_BY_RESTART');
  await serviceA.stop();
  await serviceB.stop();
}

async function testRedisJobStateAllowsOwnerToFinalizeIdempotently() {
  const redis = makeRedisJobStateFake();
  const ownerScope = Buffer.alloc(32, 10).toString('base64url');
  const job = sampleJob(ownerScope, { id: 'chatjob-lease-terminal-12345678' });
  const service = createRedisJobStateService({ client: redis, instanceId: 'instance-a' });
  await service.saveNow(job, { kind: 'chat' });
  job.status = 'done';
  job.durationMs = 7;
  job.updatedAt = 3000;
  assert.strictEqual(await service.saveNow(job, { kind: 'chat' }), true);
  assert.strictEqual(redis.strings.has(service.leaseKeyFor('chat', job.id)), false);
  job.durationMs = 8;
  job.updatedAt = 4000;
  assert.strictEqual(await service.saveNow(job, { kind: 'chat' }), true,
    'the owning instance may update its own terminal snapshot without resurrecting a lease');
  const persisted = JSON.parse(redis.strings.get(service.keyFor('chat', job.id)));
  assert.strictEqual(persisted.status, 'done');
  assert.strictEqual(persisted.durationMs, 8);
}

async function testRedisJobStatePersistsAgentResourceRequestMetadata() {
  const redis = makeRedisJobStateFake();
  const service = createRedisJobStateService({ client: redis, instanceId: 'instance-a' });
  const ownerScope = Buffer.alloc(32, 11).toString('base64url');
  const resourceRequest = { id: 'resource-req-cross-1', resourceIds: ['img_current_1'], createdAt: 1234 };
  const job = sampleJob(ownerScope, {
    id: 'agentjob-cross-resource',
    kind: 'agent',
    resourceRequest,
  });

  assert.strictEqual(await service.saveNow(job, { kind: 'agent' }), true);
  const raw = redis.strings.get(service.keyFor('agent', job.id));
  const snapshot = JSON.parse(raw);
  assert.deepStrictEqual(snapshot.resourceRequest, resourceRequest,
    'the shared snapshot must expose only the pending resource request metadata needed by any instance');
  const loaded = await service.load('agent', job.id);
  assert.deepStrictEqual(loaded.resourceRequest, resourceRequest);
}

async function testRedisJobStateRoutesRunnerCommandsAcrossInstances() {
  const redis = makeRedisJobStateFake();
  const commands = [];
  const serviceA = createRedisJobStateService({ client: redis, instanceId: 'instance-a' });
  const serviceB = createRedisJobStateService({
    client: redis,
    instanceId: 'instance-b',
    onCommand: async (name, payload) => {
      commands.push({ name, payload });
      if (name === 'echo') return { value: payload.value };
      const error = new Error('跨实例命令失败');
      error.code = 'TEST_COMMAND_FAILED';
      error.statusCode = 409;
      throw error;
    },
  });
  const waitForEvents = async count => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (redis.events.length >= count) return;
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    throw new Error(`expected ${count} redis stream events`);
  };

  const pending = serviceA.command('instance-b', 'echo', { value: 42 });
  await waitForEvents(1);
  await serviceB.handleStreamMessage(redis.events.at(-1));
  await serviceA.handleStreamMessage(redis.events.at(-1));
  assert.deepStrictEqual(await pending, { value: 42 });
  assert.deepStrictEqual(commands, [{ name: 'echo', payload: { value: 42 } }]);

  const failed = serviceA.command('instance-b', 'fail', {});
  await waitForEvents(3);
  await serviceB.handleStreamMessage(redis.events.at(-1));
  await serviceA.handleStreamMessage(redis.events.at(-1));
  await assert.rejects(
    failed,
    error => error.code === 'TEST_COMMAND_FAILED' && error.statusCode === 409,
  );

  await serviceA.stop();
  await serviceB.stop();
}

module.exports = [
  testRedisJobStatePersistsOnlySharedPublicSnapshot,
  testRedisAgentClaimSurvivesNotificationFailureAfterLeaseCommit,
  testRedisJobStateLoadHydratesStableOwnedObject,
  testExpiredRunningLeaseBecomesTerminalInterruption,
  testRedisJobStreamDispatchIgnoresOriginAndUpdatesRemoteInstance,
  testSnapshotKeepsNullableMetricsNull,
  testRemoteSnapshotCacheIsBounded,
  testRedisJobRemoveDeletesSnapshotAndPublishesDeletion,
  testRedisJobStateRejectsStaleRunnerAfterLeaseTakeover,
  testRedisJobStateDoesNotReacquireOwnedSnapshotAfterLeaseExpiry,
  testRedisJobStateAllowsOwnerToFinalizeIdempotently,
  testRedisJobStatePersistsAgentResourceRequestMetadata,
  testRedisJobStateRoutesRunnerCommandsAcrossInstances,
];
