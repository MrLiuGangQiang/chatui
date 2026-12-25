'use strict';

const assert = require('assert');
const jobService = require('../../client/services/job-service');
const jobEventAggregate = require('../../client/core/job-event-aggregate');

function sseBody(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function fakeClock() {
  let nextId = 1;
  let now = 0;
  const timers = new Map();
  return {
    setTimeout(callback, delay = 0) {
      const id = nextId++;
      const normalized = Math.max(0, Number(delay) || 0);
      timers.set(id, { id, due: now + normalized, delay: normalized, callback });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    runNext() {
      const next = [...timers.values()].sort((left, right) => left.due - right.due || left.id - right.id)[0];
      if (!next) return false;
      timers.delete(next.id);
      now = next.due;
      next.callback();
      return true;
    },
    pendingDelays() { return [...timers.values()].map(timer => timer.delay); },
  };
}

function waitJob({ chunks, onUpdate }) {
  const updates = [];
  const promise = jobService.waitJobEvent({
    url: '/api/chat-jobs/test/events',
    onUpdate: event => { updates.push(event); onUpdate?.(event); },
    fetchImpl: async () => ({ ok: true, body: sseBody(chunks) }),
    signal: new AbortController().signal,
  });
  return { promise, updates };
}

async function testCompactErrorEventRejectsWithTerminalJobError() {
  const { promise } = waitJob({ chunks: ['event: update\ndata: {"e":"\u4e0a\u6e38 400: unknown variant `image_url`"}\n\n'] });
  await assert.rejects(promise, error => error.terminalJob === true && /unknown variant `image_url`/.test(error.message),
    'compact {e} payloads must reject the chat job wait with the upstream error');
}

async function testCompactDoneEventResolvesWithAggregatedContent() {
  const { promise, updates } = waitJob({
    chunks: [
      'event: update\ndata: {"d":"\u4f60"}\n\n',
      'event: update\ndata: {"done":1}\n\n',
    ],
  });
  const result = await promise;
  assert.strictEqual(result.choices[0].message.content, '\u4f60');
  assert.strictEqual(updates.at(-1).status, 'done');
}

async function testFullStatusPayloadStillRejects() {
  const { promise } = waitJob({ chunks: ['event: update\ndata: {"status":"error","error":{"message":"\u4efb\u52a1\u4e0d\u5b58\u5728"}}\n\n'] });
  await assert.rejects(promise, error => error.terminalJob === true && error.message === '\u4efb\u52a1\u4e0d\u5b58\u5728');
}

async function testAgentFramesWithSameStateSequenceAppendAcrossSseChunks() {
  const { promise } = waitJob({
    chunks: [
      'event: update\ndata: {"id":"agentjob-same-state","status":"running","agentStreamSeq":4,"agentStreamFrameSeq":1,"data":{"choices":[{"message":{"content":"a","reasoning_content":""}}],"artifacts":[]},"metrics":{}}\n\n',
      'event: update\ndata: {"agentStream":1,"agentStreamSeq":4,"agentStreamFrameSeq":2,"status":"running","d":"b"}\n\n',
      'event: update\ndata: {"agentStream":1,"agentStreamSeq":4,"agentStreamFrameSeq":3,"status":"running","d":"c"}\n\n',
      'event: update\ndata: {"agentStream":1,"agentStreamSeq":4,"agentStreamFrameSeq":4,"status":"done","done":1}\n\n',
    ],
  });
  const result = await promise;
  assert.strictEqual(result.choices[0].message.content, 'abc');
}

async function testCompactRunningDeltasDoNotSettleEarly() {
  let settled = false;
  const controller = new AbortController();
  const updates = [];
  const promise = jobService.waitJobEvent({
    url: '/api/chat-jobs/test/events',
    onUpdate: event => { updates.push(event); },
    fetchImpl: async () => ({ ok: true, body: sseBody(['event: update\ndata: {"d":"a"}\n\n', 'event: update\ndata: {"d":"b","ft":12}\n\n']) }),
    signal: controller.signal,
  });
  promise.then(() => { settled = true; }, () => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.strictEqual(settled, false, 'running deltas must not settle the wait');
  assert.strictEqual(updates.at(-1).status, 'running');
  controller.abort();
  await promise.catch(() => {});
}

function testAgentFramesMergeTraceArtifactsAndRejectStaleSequence() {
  const initial = {
    id: 'agentjob-aggregate',
    status: 'running',
    agentStreamSeq: 1,
    agentTextRevision: 0,
    agentTrace: { schema_version: 'agent_trace.v1', status: 'running', title: 'processing', steps: [], updatedAt: 1 },
    data: { choices: [{ message: { content: 'a', reasoning_content: '' } }], artifacts: [] },
    metrics: {},
  };
  let record = { aggregate: initial };
  let result = jobEventAggregate.applyEvent(record, {
    agentStream: 1,
    agentStreamSeq: 2,
    status: 'running',
    d: 'b',
    resourceRequest: { id: 'resource-req-1', resourceIds: ['img_current_1'] },
    agentTrace: { schema_version: 'agent_trace.v1', status: 'running', title: 'processing', steps: [], progressText: 'working', updatedAt: 2 },
    artifacts: [{ id: 'art_img_1', filename: 'one.png', mime: 'image/png', kind: 'image', width: 1, height: 1, byteLength: 4 }],
  });
  assert.strictEqual(result.valid, true);
  assert.strictEqual(result.aggregate.data.choices[0].message.content, 'ab');
  assert.strictEqual(result.aggregate.agentTrace.progressText, 'working');
  assert.strictEqual(result.aggregate.data.artifacts[0].id, 'art_img_1');
  assert.strictEqual(result.aggregate.agentStreamSeq, 2);
  assert.deepStrictEqual(result.aggregate.resourceRequest, { id: 'resource-req-1', resourceIds: ['img_current_1'] });
  assert.ok(!JSON.stringify(result.aggregate).includes('base64'));

  record = { aggregate: result.aggregate };
  result = jobEventAggregate.applyEvent(record, {
    agentStream: 1,
    agentStreamSeq: 3,
    status: 'running',
    resourceRequest: null,
  });
  assert.strictEqual(result.aggregate.resourceRequest, null, 'clearing a completed resource request must survive aggregation');

  record = { aggregate: result.aggregate };
  result = jobEventAggregate.applyEvent(record, {
    agentStream: 1,
    agentStreamSeq: 1,
    status: 'running',
    z: 1,
    d: 'stale',
    resourceRequest: { id: 'resource-req-stale', resourceIds: ['img_stale'] },
  });
  assert.strictEqual(result.changed, false);
  assert.strictEqual(result.aggregate.data.choices[0].message.content, 'ab', 'stale Agent frames must not overwrite newer state');
  assert.strictEqual(result.aggregate.agentTrace.progressText, 'working');
  assert.strictEqual(result.aggregate.data.artifacts[0].id, 'art_img_1');
  assert.strictEqual(result.aggregate.resourceRequest, null, 'stale Agent frames must not resurrect an old resource request');
}

async function testAgentStreamStopsPollingAndResumesAfterStreamEnds() {
  const clock = fakeClock();
  const controller = new AbortController();
  let streamController = null;
  let polls = 0;
  const updates = [];
  const body = new ReadableStream({
    start(nextController) { streamController = nextController; },
  });
  const waiting = jobService.waitJobEvent({
    url: '/api/agent-jobs/agentjob-poll-stop/events',
    onUpdate: event => updates.push(event),
    signal: controller.signal,
    fetchImpl: async () => ({ ok: true, body }),
    pollJob: async () => {
      polls += 1;
      return { id: 'agentjob-poll-stop', status: 'running', agentStreamSeq: polls, data: { choices: [{ message: { content: '', reasoning_content: '' } }], artifacts: [] }, metrics: {} };
    },
    pollIntervalMs: 2500,
    streamIdleTimeoutMs: 60000,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(polls, 1, 'the initial poll is the fallback probe');
    assert.ok(clock.pendingDelays().includes(2500), 'polling must be scheduled while SSE has not delivered a frame');
    streamController.enqueue(new TextEncoder().encode('data: {"id":"agentjob-poll-stop","status":"running","agentStreamSeq":2,"data":{"choices":[{"message":{"content":"","reasoning_content":""}}],"artifacts":[]},"metrics":{}}\n\n'));
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(updates.at(-1)?.agentStreamSeq, 2);
    assert.ok(!clock.pendingDelays().includes(2500), 'a healthy SSE frame must stop the periodic polling loop');
    streamController.close();
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(polls, 2, 'a closed SSE stream must resume the polling fallback immediately');
    assert.ok(clock.pendingDelays().includes(2500), 'the resumed fallback must keep a bounded polling cadence');
  } finally {
    controller.abort();
    await waiting.catch(() => {});
  }
}

function testAgentFramesAcceptSameStateSequenceAcrossBoundedChunks() {
  const initial = {
    id: 'agentjob-chunked',
    status: 'running',
    agentStreamSeq: 4,
    agentStreamFrameSeq: 1,
    data: { choices: [{ message: { content: 'a', reasoning_content: '' } }], artifacts: [] },
    metrics: {},
  };
  const record = { aggregate: initial };
  const result = jobEventAggregate.applyEvent(record, {
    agentStream: 1,
    agentStreamSeq: 4,
    agentStreamFrameSeq: 2,
    status: 'running',
    d: 'b',
  });
  assert.strictEqual(result.changed, true);
  assert.strictEqual(result.aggregate.data.choices[0].message.content, 'ab');
  const stale = jobEventAggregate.applyEvent({ aggregate: result.aggregate }, {
    agentStream: 1,
    agentStreamSeq: 4,
    agentStreamFrameSeq: 1,
    status: 'running',
    d: 'duplicate',
  });
  assert.strictEqual(stale.changed, false);
  assert.strictEqual(stale.aggregate.data.choices[0].message.content, 'ab', 'duplicate bounded chunks must not be appended twice');
}

module.exports = [
  testCompactErrorEventRejectsWithTerminalJobError,
  testCompactDoneEventResolvesWithAggregatedContent,
  testFullStatusPayloadStillRejects,
  testCompactRunningDeltasDoNotSettleEarly,
  testAgentFramesWithSameStateSequenceAppendAcrossSseChunks,
  testAgentFramesMergeTraceArtifactsAndRejectStaleSequence,
  testAgentFramesAcceptSameStateSequenceAcrossBoundedChunks,
  testAgentStreamStopsPollingAndResumesAfterStreamEnds,
];
