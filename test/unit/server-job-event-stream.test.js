'use strict';

const assert = require('assert');
const { createJobEvents, closeJobSubscribers } = require('../../server/jobs/events');
const { bindJobOwner } = require('../../server/security/job-ownership');
const { createRequestPrincipalService } = require('../../server/security/request-principal');

function createSseResponse() {
  return {
    status: 0,
    headers: {},
    chunks: [],
    ended: false,
    endCalls: 0,
    writeHead(status, headers = {}) { this.status = status; this.headers = headers; },
    write(chunk) { this.chunks.push(String(chunk || '')); return true; },
    flushHeaders() {},
    end(chunk = '') {
      if (chunk) this.chunks.push(String(chunk));
      this.ended = true;
      this.endCalls += 1;
    },
  };
}

function parseJobEvents(body) {
  return String(body || '').split('\n\n').filter(Boolean).map(block => {
    const event = block.split('\n').find(line => line.startsWith('event: '))?.slice(7) || '';
    const data = block.split('\n').find(line => line.startsWith('data: '))?.slice(6) || '{}';
    return { event, data: JSON.parse(data) };
  });
}

function makeOwnedJob(principal, id, status, content, reasoning = '') {
  const job = {
    id,
    status,
    createdAt: 1,
    updatedAt: 2,
    compactStream: true,
    data: { choices: [{ message: { content, reasoning_content: reasoning } }] },
    error: '',
  };
  bindJobOwner(job, principal);
  return job;
}

function makeRequest(url, principal, onClose = () => {}) {
  return {
    url,
    authPrincipal: principal,
    on(type, handler) { if (type === 'close') onClose(handler); },
  };
}

function jobEventsUrl(jobId, contentLength = 0, reasoningLength = 0) {
  return '/api/chat-jobs/' + encodeURIComponent(jobId) + '/events?contentLength=' + contentLength + '&reasoningLength=' + reasoningLength;
}

async function testChatJobStreamUsesMinimalDefaultMessageFrames() {
  const principal = createRequestPrincipalService({ secret: 's'.repeat(32) }).resolveRequest({ headers: {} }).principal;
  const job = makeOwnedJob(principal, 'chatjob-minimal', 'running', 'a');
  const store = new Map([[job.id, job]]);
  const jobSubscribers = new Map();
  const { notifyJob, subscribeJob } = createJobEvents({ jobSubscribers });
  const res = createSseResponse();
  subscribeJob(makeRequest(jobEventsUrl(job.id), principal), res, store);

  const initial = parseJobEvents(res.chunks.join(''));
  assert.strictEqual(initial.length, 1);
  assert.strictEqual(initial[0].event, '', 'compact chat frames must use the default SSE message event');
  assert.deepStrictEqual(initial[0].data, { d: 'a' }, 'the initial frame must contain content only');

  job.data.choices[0].message.content = 'ab';
  job.streamDelta = { content: 'b', reasoning: '' };
  notifyJob(job);
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.deepStrictEqual(parseJobEvents(res.chunks.at(-1))[0].data, { d: 'b' });

  job.status = 'done';
  job.durationMs = 12;
  notifyJob(job);
  const terminal = parseJobEvents(res.chunks.at(-1))[0].data;
  assert.deepStrictEqual(terminal, { done: 1, rt: 12 });
  assert.strictEqual(res.ended, true);
  assert.strictEqual(jobSubscribers.has(job.id), false);
}

async function testCompactTerminalReplayUsesUtf16OffsetsAndDeliversSuffixBeforeDone() {
  const principal = createRequestPrincipalService({ secret: 's'.repeat(32) }).resolveRequest({ headers: {} }).principal;
  const content = '😀a'.repeat(4500);
  const job = makeOwnedJob(principal, 'chatjob-utf16-replay', 'done', content, '思考');
  const response = createSseResponse();
  const { subscribeJob } = createJobEvents({ jobSubscribers: new Map() });
  subscribeJob(makeRequest(jobEventsUrl(job.id, 1, 1), principal), response, new Map([[job.id, job]]));
  const events = parseJobEvents(response.chunks.join(''));
  assert.strictEqual(events.map(item => item.data.d || '').join(''), content.slice(1));
  assert.strictEqual(events.at(-1).data.done, 1);
  assert.strictEqual(events.slice(0, -1).every(item => item.data.z === undefined), true);
  assert.strictEqual(events.reduce((sum, item) => sum + String(item.data.d || '').length + String(item.data.r || '').length, 0) > 8192, true);
  assert.strictEqual(response.ended, true);
}

function testOffsetPastAggregateLengthUsesCompactResetSnapshot() {
  const principal = createRequestPrincipalService({ secret: 's'.repeat(32) }).resolveRequest({ headers: {} }).principal;
  const job = makeOwnedJob(principal, 'chatjob-overrun-offset', 'done', 'complete', '思考');
  const response = createSseResponse();
  const { subscribeJob } = createJobEvents({ jobSubscribers: new Map() });
  subscribeJob(makeRequest(jobEventsUrl(job.id, 99, 0), principal), response, new Map([[job.id, job]]));
  const frames = parseJobEvents(response.chunks.join(''));
  assert.deepStrictEqual(frames[0].data, { z: 1, d: 'complete', r: '思考', done: 1 });
  assert.strictEqual(frames.length, 1, 'a complete terminal snapshot needs one frame');
}

async function testCompactStreamEmitsClearFrameWhenBodyBecomesEmpty() {
  const principal = createRequestPrincipalService({ secret: 's'.repeat(32) }).resolveRequest({ headers: {} }).principal;
  const job = makeOwnedJob(principal, 'chatjob-clear-provisional', 'running', 'provisional');
  const store = new Map([[job.id, job]]);
  const jobSubscribers = new Map();
  const { notifyJob, subscribeJob } = createJobEvents({ jobSubscribers });
  const response = createSseResponse();
  subscribeJob(makeRequest(jobEventsUrl(job.id), principal), response, store);

  job.data.choices[0].message.content = '';
  notifyJob(job);
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.deepStrictEqual(parseJobEvents(response.chunks.at(-1))[0].data, { z: 1 },
    'shrinking the body to empty must clear the client aggregate');

  job.data.choices[0].message.content = 'final';
  notifyJob(job);
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.deepStrictEqual(parseJobEvents(response.chunks.at(-1))[0].data, { d: 'final' });
  closeJobSubscribers(jobSubscribers);
}

function testStaleObjectNotificationCannotTouchReplacementBinding() {
  const principal = createRequestPrincipalService({ secret: 's'.repeat(32) }).resolveRequest({ headers: {} }).principal;
  const id = 'chatjob-reused-binding';
  const oldJob = makeOwnedJob(principal, id, 'running', 'old');
  const replacement = makeOwnedJob(principal, id, 'running', 'new');
  const subscribers = new Map();
  const { subscribeJob, notifyJob } = createJobEvents({ jobSubscribers: subscribers });
  const oldResponse = createSseResponse();
  let oldClose = null;
  subscribeJob(makeRequest(jobEventsUrl(id), principal, handler => { oldClose = handler; }), oldResponse, new Map([[id, oldJob]]));
  oldClose();
  const replacementResponse = createSseResponse();
  subscribeJob(makeRequest(jobEventsUrl(id), principal), replacementResponse, new Map([[id, replacement]]));
  const before = replacementResponse.chunks.join('');
  oldJob.status = 'error';
  oldJob.error = 'old object error';
  notifyJob(oldJob);
  assert.strictEqual(replacementResponse.chunks.join(''), before);
  assert.strictEqual(replacementResponse.ended, false);
}

function testShutdownClosesSingleJobSubscriberOnce() {
  const principal = createRequestPrincipalService({ secret: 's'.repeat(32) }).resolveRequest({ headers: {} }).principal;
  const job = makeOwnedJob(principal, 'chatjob-shutdown', 'running', 'answer');
  const subscribers = new Map();
  const { subscribeJob } = createJobEvents({ jobSubscribers: subscribers });
  const response = createSseResponse();
  subscribeJob(makeRequest(jobEventsUrl(job.id), principal), response, new Map([[job.id, job]]));
  assert.strictEqual(closeJobSubscribers(subscribers), 1);
  assert.strictEqual(response.endCalls, 1);
  assert.strictEqual(subscribers.size, 0);
}

function makeAgentJob(principal, id, content = 'a') {
  const job = {
    id,
    kind: 'agent',
    status: 'running',
    createdAt: 1,
    updatedAt: 2,
    compactStream: false,
    streamMode: 'agent',
    agentStreamSeq: 1,
    agentStreamFrameSeq: 0,
    agentTextRevision: 0,
    data: {
      choices: [{ message: { content, reasoning_content: '' } }],
      artifacts: [],
    },
    agentTrace: {
      schema_version: 'agent_trace.v1',
      status: 'running',
      title: 'processing',
      steps: [],
      progressText: '',
      updatedAt: 1,
    },
    firstTokenMs: 5,
    durationMs: null,
    error: '',
  };
  bindJobOwner(job, principal);
  return job;
}

async function testAgentStreamUsesBoundedIncrementalFrames() {
  const principal = createRequestPrincipalService({ secret: 's'.repeat(32) }).resolveRequest({ headers: {} }).principal;
  const job = makeAgentJob(principal, 'agentjob-incremental');
  const store = new Map([[job.id, job]]);
  const jobSubscribers = new Map();
  const { notifyJob, subscribeJob } = createJobEvents({ jobSubscribers });
  const response = createSseResponse();
  subscribeJob(makeRequest('/api/agent-jobs/' + encodeURIComponent(job.id) + '/events', principal), response, store);

  const initial = parseJobEvents(response.chunks.join(''));
  assert.strictEqual(initial.length, 1);
  assert.strictEqual(initial[0].event, '', 'Agent incremental frames must use the default SSE message event');
  assert.strictEqual(initial[0].data.data.choices[0].message.content, 'a');
  assert.strictEqual(initial[0].data.agentStreamSeq, 1);

  job.resourceRequest = { id: 'resource-req-1', resourceIds: ['img_current_1'], createdAt: 3 };
  notifyJob(job);
  await new Promise(resolve => setTimeout(resolve, 35));
  const afterResourceRequest = parseJobEvents(response.chunks.at(-1))[0].data;
  assert.deepStrictEqual(afterResourceRequest.resourceRequest, job.resourceRequest);
  assert.strictEqual(afterResourceRequest.d, undefined, 'requesting attachment content must not resend text');
  assert.ok(!JSON.stringify(afterResourceRequest).includes('base64'), 'the public request must expose resource IDs only');

  job.resourceRequest = null;
  notifyJob(job);
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.strictEqual(parseJobEvents(response.chunks.at(-1))[0].data.resourceRequest, null,
    'clearing an attachment request must be visible to reconnecting browser tabs');

  job.data.choices[0].message.content += 'b'.repeat(2000);
  notifyJob(job);
  await new Promise(resolve => setTimeout(resolve, 35));
  const afterText = parseJobEvents(response.chunks.at(-1))[0].data;
  assert.strictEqual(afterText.agentStream, 1);
  assert.strictEqual(afterText.d, 'b'.repeat(2000));
  assert.strictEqual(afterText.data, undefined, 'incremental Agent frames must not resend the full job data');
  assert.ok(JSON.stringify(afterText).length < 5000, 'a 2 KB text delta must stay near 2 KB on the wire');

  job.data.artifacts = [{ id: 'art_img_1', filename: 'one.png', mime: 'image/png', kind: 'image', width: 1, height: 1, byteLength: 4 }];
  job.agentTrace = { ...job.agentTrace, progressText: 'working', updatedAt: 2 };
  notifyJob(job);
  await new Promise(resolve => setTimeout(resolve, 35));
  const afterMetadata = parseJobEvents(response.chunks.at(-1))[0].data;
  assert.strictEqual(afterMetadata.agentTrace.progressText, 'working');
  assert.strictEqual(afterMetadata.artifacts[0].id, 'art_img_1');
  assert.strictEqual(afterMetadata.d, undefined);

  job.data.choices[0].message.content = '';
  job.agentTextRevision = 1;
  notifyJob(job);
  await new Promise(resolve => setTimeout(resolve, 35));
  const reset = parseJobEvents(response.chunks.at(-1))[0].data;
  assert.strictEqual(reset.z, 1);
  assert.strictEqual(reset.agentTextRevision, 1);

  job.status = 'done';
  job.durationMs = 25;
  notifyJob(job);
  const terminal = parseJobEvents(response.chunks.at(-1))[0].data;
  assert.strictEqual(terminal.done, 1);
  assert.strictEqual(terminal.rt, 25);
  assert.strictEqual(response.ended, true);
  closeJobSubscribers(jobSubscribers);
}

async function testAgentStreamPreservesEveryBoundedTextChunkWithDistinctFrameSequences() {
  const principal = createRequestPrincipalService({ secret: 's'.repeat(32) }).resolveRequest({ headers: {} }).principal;
  const job = makeAgentJob(principal, 'agentjob-long-text', '');
  const store = new Map([[job.id, job]]);
  const jobSubscribers = new Map();
  const { notifyJob, subscribeJob } = createJobEvents({ jobSubscribers });
  const response = createSseResponse();
  subscribeJob(makeRequest('/api/agent-jobs/' + encodeURIComponent(job.id) + '/events', principal), response, store);
  const initial = parseJobEvents(response.chunks.join(''));
  assert.strictEqual(initial.length, 1);

  const text = 'x'.repeat(17000);
  job.data.choices[0].message.content = text;
  notifyJob(job);
  await new Promise(resolve => setTimeout(resolve, 35));
  const frames = parseJobEvents(response.chunks.join('')).slice(1).map(item => item.data).filter(item => item.agentStream === 1);
  assert.ok(frames.length >= 3, 'a long Agent delta must be split into bounded SSE frames');
  assert.strictEqual(frames.map(item => item.d).join(''), text, 'bounded chunks must reconstruct the complete Agent text');
  const frameSequences = frames.map(item => item.agentStreamFrameSeq);
  assert.deepStrictEqual(frameSequences, [...frameSequences].sort((left, right) => left - right), 'Agent frame sequences must be monotonic');
  assert.strictEqual(new Set(frameSequences).size, frameSequences.length, 'each bounded Agent frame needs a distinct sequence');

  job.status = 'done';
  notifyJob(job);
  closeJobSubscribers(jobSubscribers);
}

module.exports = [
  testChatJobStreamUsesMinimalDefaultMessageFrames,
  testAgentStreamUsesBoundedIncrementalFrames,
  testAgentStreamPreservesEveryBoundedTextChunkWithDistinctFrameSequences,
  testCompactTerminalReplayUsesUtf16OffsetsAndDeliversSuffixBeforeDone,
  testOffsetPastAggregateLengthUsesCompactResetSnapshot,
  testCompactStreamEmitsClearFrameWhenBodyBecomesEmpty,
  testStaleObjectNotificationCannotTouchReplacementBinding,
  testShutdownClosesSingleJobSubscriberOnce,
];
