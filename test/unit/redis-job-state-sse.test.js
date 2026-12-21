'use strict';

const assert = require('assert');
const { createJobEvents } = require('../../server/jobs/events');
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
    status: 0,
    headers: {},
    chunks: [],
    ended: false,
    writeHead(status, headers = {}) { this.status = status; this.headers = headers; },
    write(chunk) { this.chunks.push(String(chunk || '')); return true; },
    flushHeaders() {},
    end(chunk = '') {
      if (chunk) this.chunks.push(String(chunk));
      this.ended = true;
    },
  };
}

function parseEvents(body) {
  return String(body || '').split('\n\n').filter(Boolean).map(block => {
    const data = block.split('\n').find(line => line.startsWith('data: '))?.slice(6) || '{}';
    return JSON.parse(data);
  });
}

function makeRequest(url, principal) {
  return { url, authPrincipal: principal, on() {}, removeListener() {} };
}

async function testRedisStreamUpdateReachesSseSubscriberOnAnotherInstance() {
  const redis = makeRedis();
  const principal = createRequestPrincipalService({ secret: 's'.repeat(32) }).resolveRequest({ headers: {} }).principal;
  const job = {
    id: 'chatjob-cross-sse-12345678',
    kind: 'chat',
    status: 'running',
    createdAt: 1,
    updatedAt: 2,
    compactStream: true,
    streamSeq: 2,
    data: { choices: [{ message: { content: 'a', reasoning_content: '' } }] },
    error: '',
  };
  bindJobOwner(job, principal);
  const origin = createRedisJobStateService({ client: redis, instanceId: 'instance-a' });
  await origin.saveNow(job, { kind: 'chat' });

  const jobSubscribers = new Map();
  let notifyJob = null;
  const remote = createRedisJobStateService({
    client: redis,
    instanceId: 'instance-b',
    onUpdate: (kind, updated) => notifyJob(updated, { remote: true }),
  });
  const events = createJobEvents({ jobSubscribers, loadJob: (kind, id) => remote.load(kind, id) });
  notifyJob = events.notifyJob;
  const res = createSseResponse();
  await events.subscribeJob(makeRequest('/api/chat-jobs/' + job.id + '/events?contentLength=0&reasoningLength=0', principal), res, { name: 'chat', get() { return undefined; } });
  assert.deepStrictEqual(parseEvents(res.chunks.join(''))[0], { d: 'a' });

  job.data.choices[0].message.content = 'ab';
  job.updatedAt = 3;
  await origin.saveNow(job, { kind: 'chat' });
  await remote.handleStreamMessage({ kind: 'chat', jobId: job.id, instanceId: 'instance-a' });
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.deepStrictEqual(parseEvents(res.chunks.at(-1))[0], { d: 'b' });

  job.status = 'done';
  job.durationMs = 9;
  job.updatedAt = 4;
  await origin.saveNow(job, { kind: 'chat' });
  await remote.handleStreamMessage({ kind: 'chat', jobId: job.id, instanceId: 'instance-a' });
  const terminal = parseEvents(res.chunks.at(-1))[0];
  assert.deepStrictEqual(terminal, { done: 1, rt: 9 });
  assert.strictEqual(res.ended, true);
}

module.exports = [testRedisStreamUpdateReachesSseSubscriberOnAnotherInstance];