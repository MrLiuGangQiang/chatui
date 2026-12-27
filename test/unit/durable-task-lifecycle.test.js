'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const chatWorkflow = require('../../client/app/chat-workflow');
const messageWorkflow = require('../../client/app/message-workflow');
const { makeDispatchContract } = require('../helpers/dispatch-contract-fixture');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function testResponsesUsesDurableManagedJobAndCommitBeforeClear() {
  const session = { id: 'session-a', messages: [], display: [], reasoningMode: true, reasoningType: 'high' };
  const state = { sessions: [session], activeSessionId: session.id, messages: session.messages, reasoningMode: true, reasoningType: 'high' };
  const run = { token: 'run-a', stopped: false, abortController: new AbortController() };
  const liveItem = { id: 'display-a', role: 'assistant', pending: '1', responseIndex: '1' };
  const dom = new JSDOM('<main><article class="message assistant"><div class="content"></div></article></main>');
  const assistantNode = dom.window.document.querySelector('.message');
  assistantNode.__displayItem = { id: 'stale-display', role: 'assistant', pending: '1', responseIndex: '1' };
  const completionCommit = deferred();
  const events = [];
  let saveCount = 0;
  let persistedJob = null;
  let managedOptions = null;
  let cleared = false;
  let interfaceCompletion = null;

  const workflow = chatWorkflow.createChatWorkflow({
    state,
    loadPublicContext: async () => {},
    getConfig: () => ({ baseUrl: 'https://api.example.test/v1', apiKey: 'secret' }),
    getSessionChatModel: () => 'gpt-5-mini',
    ensureActiveRun: () => run,
    getActiveSession: () => session,
    ensureChatAttachmentImageDataUrls: async items => items,
    buildChatMessagesWithAttachments: (prompt, attachments, base, systemPrompt) => [
      ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
      ...base,
      { role: 'user', content: prompt },
    ],
    saveChatHistory: () => {
      saveCount += 1;
      events.push(saveCount === 1 ? 'user-committed' : 'assistant-commit-started');
      return saveCount === 1 ? Promise.resolve() : completionCommit.promise.then(() => events.push('assistant-committed'));
    },
    saveSessionMessages: async () => {},
    addMessage: () => ({ isConnected: false, dataset: {} }),
    pendingFeedbackHtml: text => text,
    appendSessionDisplayMessage: () => liveItem,
    persistSessionDisplay: () => Promise.resolve(),
    armStreamingOutputFocus: () => {},
    buildChatPayload: () => { throw new Error('chat/completions payload must not be used for Responses reasoning'); },
    buildResponsesPayload: (model, messages, options) => ({ model, input: messages, ...options, marker: 'responses-payload' }),
    shouldUseResponsesReasoning: () => true,
    makeClientChatJobId: () => 'chatjob-durable123',
    addActiveRunJob: () => {},
    makeDisplayItemId: () => 'display-generated',
    saveChatJobWithMedia: async (sessionId, job) => {
      events.push('job-committed');
      persistedJob = { sessionId, ...job };
      return persistedJob;
    },
    createRealtimeRenderer: callback => ({ set: callback, final: callback }),
    shouldSuppressRunUi: () => false,
    updateLiveDisplay: (sessionId, item, role, content, options = {}) => {
      if (options.pending !== undefined) item.pending = options.pending ? '1' : '';
    },
    shouldFollowScroll: () => false,
    streamManagedChatCompletions: async (payload, config, jobId, onChunk, options) => {
      events.push('managed-stream-started');
      managedOptions = { payload, config, jobId, options };
      onChunk({ reasoning: 'durable reasoning', content: 'durable answer', firstTokenMs: 8 });
      return { reasoning: 'durable reasoning', content: 'durable answer', firstTokenMs: 8, durationMs: 20 };
    },
    streamChatCompletions: async () => { throw new Error('browser-direct Responses stream must not run'); },
    normalizeReasoningText: value => String(value || ''),
    normalizeContentText: value => String(value || ''),
    compactAdjacentDuplicateMessages: items => items,
    cloneMessageList: items => items.map(item => ({ ...item })),
    clearPendingFeedback: () => {},
    clearReasoning: () => {},
    updateReasoning: () => {},
    showReasoningUnavailable: () => {},
    setPendingFeedback: () => {},
    updateMessageContentLight: () => {},
    updateMessage: () => {},
    settleActiveOutput: () => {},
    finishReasoning: () => {},
    firstTokenTimeText: () => '',
    setMessageMetaText: () => {},
    playDoneSound: () => events.push('done-sound'),
    clearChatJob: () => {
      assert.strictEqual(assistantNode.__displayItem, liveItem,
        'the live node must be rebound from a stale pending projection before cleanup');
      assert.strictEqual(liveItem.pending, '', 'the rebound live projection must be completed before cleanup');
      cleared = true;
      events.push('job-cleared');
    },
    isRunStopped: () => false,
    isAbortLikeError: () => false,
    formatElapsed: value => String(value),
  });

  const dispatchContract = makeDispatchContract({ operation: 'plain_chat', prompt: 'Question' });
  const sendPromise = workflow.sendChat('Question', [], assistantNode, {
    sessionId: session.id,
    submissionId: 'submit-a',
    requestPurpose: 'final_execution',
    dispatchContract,
    bindingEvidence: [],
    onDurableHandoff: () => events.push('pending-submit-cleared'),
    onInterfaceCompleted: details => {
      interfaceCompletion = details;
      events.push('interface-completed');
    },
  });

  for (let index = 0; index < 32 && !events.includes('assistant-commit-started'); index += 1) await Promise.resolve();
  assert.strictEqual(cleared, false, 'the durable job must remain until the completed canonical message commits');
  assert.ok(persistedJob, 'a durable local job snapshot must exist before streaming starts');
  assert.strictEqual(persistedJob.api, 'responses');
  assert.strictEqual(persistedJob.payload.marker, 'responses-payload');
  assert.strictEqual(managedOptions.jobId, 'chatjob-durable123');
  assert.strictEqual(managedOptions.options.api, 'responses');
  assert.strictEqual(managedOptions.options.submissionId, 'submit-a');
  assert.ok(events.indexOf('job-committed') < events.indexOf('pending-submit-cleared'));
  assert.ok(events.indexOf('pending-submit-cleared') < events.indexOf('managed-stream-started'));

  completionCommit.resolve();
  await sendPromise;
  assert.strictEqual(cleared, true);
  assert.deepStrictEqual(interfaceCompletion, {
    sessionId: 'session-a',
    submissionId: 'submit-a',
    jobId: 'chatjob-durable123',
    jobKind: 'chat',
  });
  assert.strictEqual(events.filter(event => event === 'interface-completed').length, 1,
    'normal interface completion must be emitted exactly once');
  assert.ok(events.indexOf('assistant-committed') < events.indexOf('job-cleared'));
  assert.ok(events.indexOf('job-cleared') < events.indexOf('interface-completed'));
  assert.ok(events.indexOf('interface-completed') < events.indexOf('done-sound'));
  assert.strictEqual(session.messages.at(-1).content, 'durable answer');
  assert.strictEqual(session.messages.at(-1).reasoning_content, 'durable reasoning', 'reasoning must be stored beside the canonical response so refresh can restore it');
}

async function testIncompleteChatSnapshotPreventsUpstreamHandoff() {
  const session = { id: 'session-a', messages: [], display: [] };
  const state = { sessions: [session], activeSessionId: session.id, messages: session.messages };
  const run = { token: 'run-a', stopped: false, abortController: new AbortController() };
  const liveItem = { id: 'display-a', role: 'assistant', pending: '1', responseIndex: '1' };
  let streamStarts = 0;
  let handoffs = 0;
  let clearCalls = 0;

  const workflow = chatWorkflow.createChatWorkflow({
    state,
    loadPublicContext: async () => {},
    getConfig: () => ({ baseUrl: 'https://api.example.test/v1', apiKey: 'secret' }),
    getSessionChatModel: () => 'gpt-5-mini',
    ensureActiveRun: () => run,
    getActiveSession: () => session,
    ensureChatAttachmentImageDataUrls: async items => items,
    buildChatMessagesWithAttachments: (prompt, attachments, base, systemPrompt) => [
      ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
      ...base,
      { role: 'user', content: prompt },
    ],
    saveChatHistory: async () => {},
    saveSessionMessages: async () => {},
    addMessage: () => ({ isConnected: false, dataset: {} }),
    pendingFeedbackHtml: text => text,
    appendSessionDisplayMessage: () => liveItem,
    persistSessionDisplay: () => Promise.resolve(),
    armStreamingOutputFocus: () => {},
    buildChatPayload: (model, messages) => ({ model, messages, stream: true }),
    buildResponsesPayload: (model, messages) => ({ model, input: messages, stream: true }),
    shouldUseResponsesReasoning: () => false,
    makeClientChatJobId: () => 'chatjob-incomplete',
    addActiveRunJob: () => {},
    saveChatJobWithMedia: async (sessionId, job) => ({ id: job.id, payload: null }),
    createRealtimeRenderer: callback => ({ set: callback, final: callback }),
    shouldSuppressRunUi: () => false,
    updateLiveDisplay: () => {},
    shouldFollowScroll: () => false,
    streamManagedChatCompletions: async () => { streamStarts += 1; return { content: 'must not run' }; },
    normalizeReasoningText: value => String(value || ''),
    compactAdjacentDuplicateMessages: items => items,
    cloneMessageList: items => items.map(item => ({ ...item })),
    clearPendingFeedback: () => {},
    clearChatJob: () => { clearCalls += 1; },
    isRunStopped: () => false,
    isAbortLikeError: () => false,
  });

  await assert.rejects(
    workflow.sendChat('Question', [], null, {
      sessionId: session.id,
      requestPurpose: 'final_execution',
      dispatchContract: makeDispatchContract({ operation: 'plain_chat', prompt: 'Question' }),
      bindingEvidence: [],
      onDurableHandoff: () => { handoffs += 1; },
    }),
    error => error.message.includes('\u6062\u590d\u6570\u636e')
  );
  assert.strictEqual(streamStarts, 0, 'an unrestartable local snapshot must block the upstream request');
  assert.strictEqual(handoffs, 0, 'pending-submit ownership must not be cleared by a failed job snapshot');
  assert.strictEqual(clearCalls, 1, 'the incomplete local job record must be removed');
}

function testCompletedMessageActionsReconcileWithoutAnimationFrame() {
  const dom = new JSDOM('<article class="message assistant" data-streaming="1" data-stream-kind="chat" data-stream-run-token="run" data-pending-feedback="1" data-job-id="chatjob-a"><div class="msg-actions" aria-hidden="true" hidden></div></article>');
  const node = dom.window.document.querySelector('.message');
  node.__displayItem = { id: 'stale-display', pending: '1', jobId: 'chatjob-a' };
  let resetCalls = 0;
  messageWorkflow.reconcileCompletedMessageUi(node, () => { resetCalls += 1; });
  assert.strictEqual(node.dataset.streaming, undefined);
  assert.strictEqual(node.dataset.streamKind, undefined);
  assert.strictEqual(node.dataset.streamRunToken, undefined);
  assert.strictEqual(node.dataset.pendingFeedback, undefined);
  assert.strictEqual(node.dataset.jobId, undefined);
  assert.strictEqual(node.__displayItem.pending, '', 'completion must synchronously clear stale projection ownership');
  assert.strictEqual(node.__displayItem.jobId, '', 'completion must synchronously clear stale job ownership');
  assert.strictEqual(node.querySelector('.msg-actions').hidden, false);
  assert.strictEqual(node.querySelector('.msg-actions').hasAttribute('aria-hidden'), false);
  assert.strictEqual(resetCalls, 1);
}

function testAgentToJobHandoffHasNoUnownedRefreshWindow() {
  const submit = fs.readFileSync(path.join(__dirname, '../../client/app/submit-workflow.js'), 'utf8');
  const submitCompact = submit.replace(/\s+/g, '');
  const image = fs.readFileSync(path.join(__dirname, '../../client/app/image-workflow.js'), 'utf8');
  const imageCompact = image.replace(/\s+/g, '');
  const chat = fs.readFileSync(path.join(__dirname, '../../client/app/chat-workflow.js'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');
  assert.ok(!submit.includes('clearPendingSubmit(sessionId);const replacementResponseIndex='), 'pending submit must not be cleared before dispatch owns a durable job');
  assert.ok(submit.includes('stage:"accepted"') && submit.includes('stage:"captured"') && submit.includes('stage:"preparing"') && submit.includes('stage:"handoff"'), 'submission ownership must be explicit across every pre-job phase');
  assert.ok(!submit.includes('stage:"routing"'), 'the retired route phase must not remain');
  const handoffStart = submitCompact.indexOf('constcompleteAgentDurableHandoff=()=>{');
  const handoffEnd = submitCompact.indexOf('};', handoffStart);
  const handoffBlock = handoffStart >= 0 && handoffEnd > handoffStart
    ? submitCompact.slice(handoffStart, handoffEnd + 2)
    : '';
  assert.ok(handoffBlock.includes('if(handoffCommitted)returnfalse;handoffCommitted=!0;'),
    'durable Agent handoff must be idempotent before clearing pending ownership');
  assert.ok(handoffBlock.includes('liveItem.jobId=activeJobId')
      && handoffBlock.indexOf('liveItem.jobId=activeJobId') < handoffBlock.indexOf('clearPendingSubmit(sessionId)'),
    'durable Agent handoff must publish the accepted job id before clearing pending ownership');
  assert.ok(handoffBlock.includes('taskEvents.HANDOFF_COMMITTED')
      && handoffBlock.indexOf('taskEvents.HANDOFF_COMMITTED') < handoffBlock.indexOf('clearPendingSubmit(sessionId)'),
    'durable Agent handoff must commit the pending owner before releasing it');
  assert.ok(submit.includes('commitTerminalEvent(taskEvents.JOB_COMPLETED_COMMITTED'), 'job completion must pass through the single terminal-event guard');
  assert.ok(submit.includes('onDurableHandoff:completeAgentDurableHandoff'), 'submit must wire Agent durable handoff to the pending owner');
  assert.ok(submit.includes('const completeAgentInterfaceTask=()=>{') && submit.includes('commitTerminalEvent(taskEvents.JOB_COMPLETED_COMMITTED'), 'submit must pass Agent completion through the canonical terminal-event guard');
  assert.ok(imageCompact.includes('notifyInterfaceCompleted()') && imageCompact.includes('jobKind:"image"'), 'image success must publish its interface completion identity after canonical persistence');
  assert.ok(chat.includes('notifyInterfaceCompleted()') && chat.includes('jobKind:"chat"'), 'chat success must publish its interface completion identity after canonical persistence');
  assert.ok(!submit.includes('saveChatJob(sessionId,{id:preparedChatJobId'), 'routing must not create an incomplete chat job that can outrank pending-submit recovery');
  assert.ok(imageCompact.includes('savedImageJob=t.skipDurableSnapshot?durableImageJob:saveDurableImageJob(durableImageJob)') && imageCompact.includes('isRecoverableJobSnapshot(savedImageJob,durableImageJob)') && imageCompact.includes('completeDurableHandoff();T=performance.now()'), 'single image dispatch must still verify a restartable local owner before clearing pending-submit; batch children must opt out explicitly');
  assert.ok(app.includes('setSessionBusy(e.id,!0),e.id!==t&&resumeSessionJobs(e.id,{runtimeChecked:!0})'), 'active task evidence must mark the session busy before first render');
  assert.ok(app.includes('flushSessionSnapshots()'), 'page leave must flush every session snapshot, including background tasks');
}

module.exports = [
  testResponsesUsesDurableManagedJobAndCommitBeforeClear,
  testIncompleteChatSnapshotPreventsUpstreamHandoff,
  testCompletedMessageActionsReconcileWithoutAnimationFrame,
  testAgentToJobHandoffHasNoUnownedRefreshWindow,
];
