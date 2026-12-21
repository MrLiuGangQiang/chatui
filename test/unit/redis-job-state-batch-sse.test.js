'use strict';

const assert = require('assert');
const { JobStore } = require('../../server/jobs/store');
const { createImageBatchJobHandlers } = require('../../server/jobs/image-batch');
const { createRedisJobStateService } = require('../../server/jobs/redis-state');
const { bindJobOwner } = require('../../server/security/job-ownership');
const { createRequestPrincipalService } = require('../../server/security/request-principal');

function makeRedis() {
  const strings = new Map();
  return {
    status: 'ready',
    async set(key, value) { strings.set(key, value); return 'OK'; },
    async get(key) { return strings.get(key) || null; },
    async del(key) { return strings.delete(key) ? 1 : 0; },
    async xadd() { return '1-0'; },
  };
}

function createSseResponse() {
  return {
    chunks: [],
    ended: false,
    writeHead() {},
    write(chunk) { this.chunks.push(String(chunk || '')); return true; },
    flushHeaders() {},
    end(chunk = '') { if (chunk) this.chunks.push(String(chunk)); this.ended = true; },
  };
}

function eventPayloads(response) {
  return response.chunks.join('').split('\n\n').filter(Boolean).map(block => JSON.parse(block.split('\n').find(line => line.startsWith('data: '))?.slice(6) || '{}'));
}

async function testRemoteImageBatchUpdateReachesSseSubscriber() {
  const redis = makeRedis();
  const principal = createRequestPrincipalService({ secret: 's'.repeat(32) }).resolveRequest({ headers: {} }).principal;
  const parent = {
    id: 'imgbatch-cross-12345678',
    kind: 'image_batch',
    status: 'running',
    createdAt: 1,
    updatedAt: 2,
    tasks: [{ id: 'imgjob-child-12345678', status: 'running', data: null, error: null }],
    childIds: ['imgjob-child-12345678'],
    error: '',
  };
  bindJobOwner(parent, principal);
  const origin = createRedisJobStateService({ client: redis, instanceId: 'instance-a' });
  await origin.saveNow(parent, { kind: 'image_batch' });

  const jobSubscribers = new Map();
  const imageBatchJobs = new JobStore('image_batch');
  let notifyImageBatchJob = null;
  const remote = createRedisJobStateService({
    client: redis,
    instanceId: 'instance-b',
    onUpdate: (kind, job) => notifyImageBatchJob(job, { remote: true }),
  });
  const handlers = createImageBatchJobHandlers({
    imageJobs: new JobStore('image'),
    imageBatchJobs,
    jobSubscribers,
    loadJob: (kind, id) => remote.load(kind, id),
    notifyJob() {},
  });
  notifyImageBatchJob = handlers.notifyImageBatchJob;
  const res = createSseResponse();
  await handlers.subscribeImageBatchJob({
    url: '/api/image-batches/' + parent.id + '/events',
    authPrincipal: principal,
    on() {},
  }, res);
  assert.strictEqual(eventPayloads(res)[0].status, 'running');

  parent.tasks[0] = { id: 'imgjob-child-12345678', status: 'done', data: { data: [{ url: 'https://example.invalid/image.png' }] }, error: null };
  parent.status = 'done';
  parent.updatedAt = 3;
  await origin.saveNow(parent, { kind: 'image_batch' });
  await remote.handleStreamMessage({ kind: 'image_batch', jobId: parent.id, instanceId: 'instance-a' });
  const updates = eventPayloads(res);
  assert.strictEqual(updates.at(-1).status, 'done');
  assert.strictEqual(updates.at(-1).data.tasks[0].status, 'done');
  assert.strictEqual(res.ended, true);
}

module.exports = [testRemoteImageBatchUpdateReachesSseSubscriber];