'use strict';

const assert = require('assert');
const { createJobEventStream, jobIdFromEventUrl } = require('../../client/app/job-event-stream');
const jobWorkflow = require('../../client/app/job-workflow');
const jobService = require('../../client/services/job-service');

function fakeEventSource() {
  const instances = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      this.listeners = new Map();
      this.onmessage = null;
      instances.push(this);
    }

    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(listener);
    }

    emit(type, payload) {
      const event = { data: JSON.stringify(payload) };
      if (type === 'message') this.onmessage?.(event);
      for (const listener of this.listeners.get(type) || []) listener(event);
    }

    close() {
      this.closed = true;
    }
  }
  return { FakeEventSource, instances };
}

function nextTurn() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

function fakeClock() {
  let nextId = 1;
  let now = 0;
  const timers = new Map();
  function setTimeoutRef(callback, delay = 0) {
    const id = nextId++;
    const normalized = Math.max(0, Number(delay) || 0);
    timers.set(id, { callback, due: now + normalized, delay: normalized });
    return id;
  }
  function clearTimeoutRef(id) {
    timers.delete(id);
  }
  function runNext() {
    if (!timers.size) return false;
    const [id, timer] = [...timers.entries()].sort((left, right) => left[1].due - right[1].due || left[0] - right[0])[0];
    timers.delete(id);
    now = timer.due;
    timer.callback();
    return true;
  }
  return {
    setTimeout: setTimeoutRef,
    clearTimeout: clearTimeoutRef,
    runNext,
    pending: () => timers.size,
    pendingDelays: () => [...timers.values()].map(timer => timer.delay),
  };
}

function fakePageTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    emit(type) {
      for (const listener of listeners.get(type) || []) listener();
    },
  };
}

async function testDifferentSessionsUseDedicatedEventSources() {
  assert.strictEqual(jobIdFromEventUrl('/api/chat-jobs/chatjob-a/events?contentLength=4'), 'chatjob-a');
  const { FakeEventSource, instances } = fakeEventSource();
  const stream = createJobEventStream({ EventSource: FakeEventSource });
  const first = stream.subscribe('chatjob-session-a', () => {}, { sessionId: 'session-a' });
  const second = stream.subscribe('chatjob-session-b', () => {}, { sessionId: 'session-b' });

  await nextTurn();
  assert.strictEqual(instances.length, 2, 'each active session must own a dedicated Chat Job EventSource');
  assert.match(instances[0].url, /^\/api\/chat-jobs\/chatjob-session-a\/events\?contentLength=0&reasoningLength=0$/);
  assert.match(instances[1].url, /^\/api\/chat-jobs\/chatjob-session-b\/events\?contentLength=0&reasoningLength=0$/);
  assert.ok(!instances[0].url.includes('ids='), 'a session stream must not multiplex task ids');
  instances[0].emit('message', { d: 'a' });
  instances[0].emit('message', { done: 1 });
  instances[1].emit('message', { d: 'b' });
  instances[1].emit('message', { done: 1 });
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.strictEqual(firstResult.choices[0].message.content, 'a');
  assert.strictEqual(secondResult.choices[0].message.content, 'b');
}

async function testSameSessionJobReusesOneEventSource() {
  const { FakeEventSource, instances } = fakeEventSource();
  const stream = createJobEventStream({ EventSource: FakeEventSource });
  const first = stream.subscribe('chatjob-shared', () => {}, { sessionId: 'session-a' });
  const second = stream.subscribe('chatjob-shared', () => {}, { sessionId: 'session-a' });

  await nextTurn();
  assert.strictEqual(instances.length, 1, 'multiple waiters for one session/job must share its dedicated stream');
  instances[0].emit('message', { d: 'answer' });
  instances[0].emit('message', { r: 'thought' });
  instances[0].emit('message', { done: 1, rt: 12 });
  const results = await Promise.all([first, second]);
  assert.strictEqual(results[0].choices[0].message.content, 'answer');
  assert.strictEqual(results[0].choices[0].message.reasoning_content, 'thought');
  assert.strictEqual(results[0].metrics.durationMs, 12);
}

async function testJobWorkflowRoutesChatWaiterToItsSessionStream() {
  const { FakeEventSource, instances } = fakeEventSource();
  const updates = [];
  const waiting = jobWorkflow.waitJobEvent('/api/chat-jobs/chatjob-route/events', event => updates.push(event), {
    EventSource: FakeEventSource,
    sessionId: 'session-route',
    resumeOffsets: { baseContent: 'a:', baseReasoning: '' },
  });

  await nextTurn();
  assert.strictEqual(instances.length, 1);
  assert.match(instances[0].url, /^\/api\/chat-jobs\/chatjob-route\/events\?contentLength=2&reasoningLength=0$/);
  instances[0].emit('message', { d: '1' });
  instances[0].emit('message', { done: 1 });
  const result = await waiting;
  assert.strictEqual(result.choices[0].message.content, 'a:1');
  assert.strictEqual(updates.length, 2);
}

async function testMissingJobRejectsOnlyItsSessionStream() {
  const { FakeEventSource, instances } = fakeEventSource();
  const stream = createJobEventStream({ EventSource: FakeEventSource });
  const missing = stream.subscribe('chatjob-missing', () => {}, { sessionId: 'session-missing' });
  const healthy = stream.subscribe('chatjob-healthy', () => {}, { sessionId: 'session-healthy' });
  await nextTurn();

  instances[0].emit('message', { e: '任务不存在' });
  await assert.rejects(missing, error => error.terminalJob === true && error.message === '任务不存在');
  instances[1].emit('message', { d: 'ok' });
  instances[1].emit('message', { done: 1 });
  const result = await healthy;
  assert.strictEqual(result.choices[0].message.content, 'ok');
}

async function testSessionCannotOwnTwoLiveJobs() {
  const { FakeEventSource } = fakeEventSource();
  const stream = createJobEventStream({ EventSource: FakeEventSource });
  const first = stream.subscribe('chatjob-a', () => {}, { sessionId: 'session-a' });
  await assert.rejects(
    stream.subscribe('chatjob-b', () => {}, { sessionId: 'session-a' }),
    error => error.code === 'JOB_SESSION_CONFLICT',
  );
  stream.close();
  await assert.rejects(first, error => error.name === 'AbortError');
}

async function testResetFrameReplacesStaleResumeContent() {
  const { FakeEventSource, instances } = fakeEventSource();
  const stream = createJobEventStream({ EventSource: FakeEventSource });
  const waiting = stream.subscribe('chatjob-reset', () => {}, {
    sessionId: 'session-reset',
    resumeOffsets: { baseContent: 'stale', baseReasoning: 'old' },
  });
  await nextTurn();
  instances[0].emit('message', { z: 1, d: 'fresh', r: 'new', done: 1 });
  const result = await waiting;
  assert.strictEqual(result.choices[0].message.content, 'fresh');
  assert.strictEqual(result.choices[0].message.reasoning_content, 'new');
}

async function testReconnectUsesLatestCanonicalOffsets() {
  const { FakeEventSource, instances } = fakeEventSource();
  const clock = fakeClock();
  const stream = createJobEventStream({
    EventSource: FakeEventSource,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    random: () => 0.5,
  });
  const waiting = stream.subscribe('chatjob-reconnect', () => {}, { sessionId: 'session-reconnect' });
  await nextTurn();
  instances[0].emit('message', { d: 'a' });
  instances[0].onerror();
  assert.ok(clock.runNext(), 'a failed session stream must schedule one reconnect');
  assert.strictEqual(instances.length, 2);
  assert.match(instances[1].url, /contentLength=1&reasoningLength=0/);
  instances[1].emit('message', { d: 'b' });
  instances[1].emit('message', { done: 1 });
  const result = await waiting;
  assert.strictEqual(result.choices[0].message.content, 'ab');
}

async function testImageStreamStopsPollingAndResumesAfterStreamFailure() {
  const { FakeEventSource, instances } = fakeEventSource();
  const clock = fakeClock();
  const controller = new AbortController();
  let polls = 0;
  const waiting = jobWorkflow.waitJobEvent('/api/image-jobs/imgjob-poll-stop/events', () => {}, {
    EventSource: FakeEventSource,
    signal: controller.signal,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    streamIdleTimeoutMs: 60000,
    pollJob: async () => {
      polls += 1;
      return { id: 'imgjob-poll-stop', status: 'running', data: null };
    },
  });
  try {
    await nextTurn();
    assert.strictEqual(polls, 1, 'the initial poll is the fallback probe');
    assert.ok(clock.pendingDelays().includes(2500), 'polling must be scheduled while the stream has no frame');
    instances[0].emit('update', { id: 'imgjob-poll-stop', status: 'running', data: null, metrics: {} });
    await nextTurn();
    assert.ok(!clock.pendingDelays().includes(2500), 'a healthy stream frame must stop periodic polling');
    instances[0].onerror();
    await nextTurn();
    assert.strictEqual(polls, 2, 'a stream failure must resume the polling fallback');
    assert.ok(clock.pendingDelays().includes(2500), 'the resumed fallback must keep a bounded polling cadence');
  } finally {
    controller.abort();
    await waiting.catch(() => {});
  }
}

async function testImagePollingContinuesWhilePageIsMarkedHidden() {
  const { FakeEventSource } = fakeEventSource();
  const clock = fakeClock();
  let polls = 0;
  const waiting = jobWorkflow.waitJobEvent('/api/image-jobs/imgjob-hidden/events', () => {}, {
    EventSource: FakeEventSource,
    isPageUnloading: () => true,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    pollJob: async () => {
      polls += 1;
      return polls === 1
        ? { status: 'running', data: null }
        : { status: 'done', data: { data: [{ url: 'https://img.example/hidden.png' }] } };
    },
  });
  await nextTurn();
  assert.strictEqual(polls, 1, 'a hidden-but-alive page must still perform the first completion poll');
  assert.ok(clock.runNext(), 'the completion poll must schedule its next turn even while hidden');
  await nextTurn();
  const result = await waiting;
  assert.strictEqual(polls, 2);
  assert.strictEqual(result.data[0].url, 'https://img.example/hidden.png');
}

async function testPageUnloadStopsReconnectAndRejectsFollower() {
  const { FakeEventSource, instances } = fakeEventSource();
  const page = fakePageTarget();
  const stream = createJobEventStream({ EventSource: FakeEventSource, pageEventTarget: page });
  const waiter = stream.subscribe('chatjob-page-unload', () => {}, { sessionId: 'session-page' });
  await nextTurn();
  page.emit('pagehide');
  await assert.rejects(waiter, error => error.name === 'AbortError');
  assert.strictEqual(instances[0].closed, true);
  await nextTurn();
  assert.strictEqual(instances.length, 1, 'page unload must stop reconnect timers');
}

async function testDefaultChatJobPollingUsesServiceGet() {
  const signal = new AbortController().signal;
  let request = null;
  const result = await jobService.getChatJob({
    jobId: 'chatjob/service',
    signal,
    fetchImpl: async (...args) => {
      request = args;
      return { ok: true, json: async () => ({ id: 'chatjob/service', status: 'running' }) };
    },
  });
  assert.strictEqual(request[0], '/api/chat-jobs/chatjob%2Fservice');
  assert.strictEqual(request[1].method, 'GET');
  assert.strictEqual(request[1].signal, signal);
  assert.strictEqual(result.status, 'running');
}


async function testAgentRunningArtifactSnapshotUsesUpdateEventBranch() {
  const { FakeEventSource, instances } = fakeEventSource();
  const updates = [];
  const waiting = jobWorkflow.waitJobEvent(
    '/api/agent-jobs/agentjob-live-artifacts/events',
    event => updates.push(event),
    { EventSource: FakeEventSource },
  );
  await nextTurn();
  assert.strictEqual(instances.length, 1, 'Agent Jobs must use the full-snapshot EventSource branch');

  const running = {
    id: 'agentjob-live-artifacts',
    status: 'running',
    agentTrace: { schema_version: 'agent_trace.v1', status: 'running', title: 'processing', steps: [] },
    data: {
      choices: [{ message: { content: '' } }],
      artifacts: [{ id: 'art_img_1', filename: 'live.png', mime: 'image/png', kind: 'image', width: 32, height: 32, byteLength: 3 }],
    },
  };
  instances[0].emit('update', running);
  assert.strictEqual(updates.length, 1);
  assert.strictEqual(updates[0].status, 'running');
  assert.strictEqual(updates[0].data.artifacts[0].id, 'art_img_1', 'running image metadata must reach the Agent workflow before terminal completion');

  const done = { ...running, status: 'done' };
  instances[0].emit('update', done);
  const finalData = await waiting;
  assert.strictEqual(updates.at(-1).status, 'done');
  assert.strictEqual(updates.length, 2);
  assert.strictEqual(finalData.artifacts[0].id, 'art_img_1');
  assert.strictEqual(instances[0].closed, true, 'terminal Agent snapshots must close their EventSource');
}

async function testHiddenAgentStreamFailureResumesPollingWhenPageReturns() {
  const { FakeEventSource, instances } = fakeEventSource();
  const clock = fakeClock();
  const page = fakePageTarget();
  const controller = new AbortController();
  let hidden = false;
  let polls = 0;
  const running = {
    id: 'agentjob-mobile-return',
    status: 'running',
    data: { choices: [{ message: { content: '' } }] },
    metrics: {},
  };
  const done = {
    ...running,
    status: 'done',
    data: { choices: [{ message: { content: '恢复完成' } }] },
  };
  const waiting = jobWorkflow.waitJobEvent(
    '/api/agent-jobs/agentjob-mobile-return/events',
    () => {},
    {
      EventSource: FakeEventSource,
      signal: controller.signal,
      isPageUnloading: () => hidden,
      pageEventTarget: page,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      pollIntervalMs: 2500,
      pollJob: async () => {
        polls += 1;
        return polls === 1 ? running : done;
      },
    },
  );
  try {
    await nextTurn();
    assert.strictEqual(polls, 1);
    instances[0].emit('update', running);
    await nextTurn();
    assert.ok(!clock.pendingDelays().includes(2500), 'a healthy Agent stream must stop polling');

    hidden = true;
    instances[0].onerror();
    hidden = false;
    page.emit('pageshow');
    await nextTurn();

    assert.strictEqual(polls, 2,
      'a stream failure while hidden must re-arm polling when the mobile page returns to the foreground');
    const result = await waiting;
    assert.strictEqual(result.choices[0].message.content, '恢复完成');
  } finally {
    controller.abort();
    await waiting.catch(() => {});
  }
}

async function testConcurrentAgentWaitersLeaveCapacityForImageDownloads() {
  const { FakeEventSource, instances } = fakeEventSource();
  const clock = fakeClock();
  const controllers = Array.from({ length: 4 }, () => new AbortController());
  const delivered = [];
  const polls = [0, 0, 0, 0];
  const waiters = controllers.map((controller, index) => jobWorkflow.waitJobEvent(
    `/api/agent-jobs/agentjob-images-${index}/events`,
    job => { if (job.data?.artifacts?.length) delivered.push(index); },
    {
      EventSource: FakeEventSource, signal: controller.signal,
      setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      pollJob: async () => ({
        status: 'running', data: { artifacts: ++polls[index] > 1 ? [{ id: 'art_img_1' }] : [] },
      }),
    },
  ).catch(error => { assert.strictEqual(error.name, 'AbortError'); }));
  try {
    await nextTurn();
    const open = () => instances.filter(source => !source.closed);
    assert.strictEqual(open().length, 2, 'two background feeds plus four jobs must not exhaust the six browser connections');
    for (const source of open()) source.emit('update', { status: 'running', data: {} });
    clock.runNext();
    await nextTurn();
    assert.deepStrictEqual(delivered, [2], 'overflow jobs must still get live image metadata via snapshots');
    controllers[0].abort();
    await waiters[0];
    clock.runNext();
    await nextTurn();
    assert.strictEqual(open().length, 2, 'an overflow job takes the released stream slot');
    assert.ok(delivered.includes(3));
  } finally {
    for (const controller of controllers) controller.abort();
    await Promise.all(waiters);
  }
  assert.strictEqual(clock.pending(), 0);
  assert.ok(instances.every(source => source.closed));
}

async function testLateAgentPollCannotReplaceTerminalStreamFailure() {
  const { FakeEventSource, instances } = fakeEventSource();
  const statuses = [];
  let finishPoll;
  const waiting = jobWorkflow.waitJobEvent('/api/agent-jobs/agentjob-late/events', job => statuses.push(job.status), {
    EventSource: FakeEventSource,
    pollJob: () => new Promise(resolve => { finishPoll = resolve; }),
  });
  instances[0].emit('update', { status: 'error', error: { message: '模型服务响应超时' } });
  await assert.rejects(waiting, { terminalJob: true, message: '模型服务响应超时' });
  finishPoll({ status: 'running' });
  await nextTurn();
  assert.deepStrictEqual(statuses, ['error'], 'a stale poll must not restore a disposed job to running');
}

module.exports = [
  testDifferentSessionsUseDedicatedEventSources,
  testSameSessionJobReusesOneEventSource,
  testJobWorkflowRoutesChatWaiterToItsSessionStream,
  testMissingJobRejectsOnlyItsSessionStream,
  testSessionCannotOwnTwoLiveJobs,
  testResetFrameReplacesStaleResumeContent,
  testReconnectUsesLatestCanonicalOffsets,
  testImageStreamStopsPollingAndResumesAfterStreamFailure,
  testImagePollingContinuesWhilePageIsMarkedHidden,
  testPageUnloadStopsReconnectAndRejectsFollower,
  testDefaultChatJobPollingUsesServiceGet,
  testAgentRunningArtifactSnapshotUsesUpdateEventBranch,
  testHiddenAgentStreamFailureResumesPollingWhenPageReturns,
  testConcurrentAgentWaitersLeaveCapacityForImageDownloads,
  testLateAgentPollCannotReplaceTerminalStreamFailure,
];
