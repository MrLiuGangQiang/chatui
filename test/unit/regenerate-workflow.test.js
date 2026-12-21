'use strict';

const assert = require('assert');
const taskState = require('../../client/core/task-state');
// Keep the production non-writable global registry descriptor in play so the
// fixture cannot rely on assigning over a plain global property.
require('../../client/runtime/module-registry');
const regenerateWorkflow = require('../../client/app/regenerate-workflow');
const MODULE_REGISTRY_SYMBOL = Symbol.for('chatui.module-registry.v1');

function makeUserNode(overrides = {}) {
  const button = { disabled: false, classList: { add() {}, remove() {} } };
  return {
    dataset: { rawText: 'draw a fox', messageIndex: '0', displayItemId: 'user-a', quoteContext: '' },
    nextElementSibling: null,
    classList: { add() {}, remove() {} },
    querySelector(selector) { return selector === '.force-image-btn' ? button : null; },
    button,
    __chatuiRawText: 'draw a fox',
    ...overrides,
  };
}

function createForceImageFixture({ sendImageImpl, attachButton = false, ensureRuntimeCurrent = async () => true } = {}) {
  const events = [];
  const pending = [];
  const calls = [];
  const run = { stopped: false, abortController: new AbortController(), jobIds: new Set() };
  const state = {
    activeSessionId: 'session-a',
    messages: [{ role: 'user', content: 'draw a fox', rawText: 'draw a fox', messageIndex: 0 }],
    autoMode: true,
    pageUnloading: false,
  };
  const submitWorkflow = {
    savePendingSubmit(sessionId, value) {
      pending.push({ sessionId, ...value });
      calls.push(['save', value.stage]);
      return true;
    },
    clearPendingSubmit(sessionId) { calls.push(['clear', sessionId]); },
  };
  let sentOptions = null;
  const deps = {
    state,
    ensureRuntimeCurrent,
    taskEvents: taskState.TASK_EVENTS,
    jobLifecycle: {
      makeSubmissionId: () => 'submit-regenerate-a',
      shouldPreservePendingSubmitOnError: () => false,
    },
    dispatchTaskEvent: (sessionId, event) => {
      events.push({ sessionId, ...event });
      calls.push(['event', event.type]);
    },
    isSessionBusy: () => false,
    toast: value => calls.push(['toast', value]),
    ensureActiveRun: () => run,
    resetMessageActionStates: () => calls.push(['reset-actions']),
    prepareRegeneratedResponse: () => ({ node: { remove() {} }, liveItem: { id: 'display-a' } }),
    getUserAttachmentContextFromNode: () => '{"attachments":[]}',
    restoreUserAttachmentsFromContext: async () => { calls.push(['restore']); return []; },
    updateModeUi: () => {},
    warnMissingModel: () => false,
    isImageFile: () => false,
    sendImage: async (prompt, options) => {
      sentOptions = options;
      calls.push(['send', prompt]);
      return sendImageImpl ? sendImageImpl(options) : options.onDurableHandoff();
    },
    showRunError: (sessionId, error) => calls.push(['error', sessionId, error.message]),
    resetActionButtonState: () => calls.push(['reset-button']),
    finishSessionTask: (sessionId, options) => calls.push(['finish', sessionId, options.run]),
    updateResumeStreamButton: () => calls.push(['resume-button']),
    getSubmitWorkflow: () => submitWorkflow,
    makeClientImageJobId: () => 'imgjob-regenerate-a',
    resumeSessionJobs: sessionId => calls.push(['resume', sessionId]),
    messageReplacement: {
      resolveUserMessageTurn: () => ({ userIndex: 0, assistantIndex: 1 }),
      ensureAssistantReplacementSlot: (_messages, turn) => ({ ...turn, assistantIndex: 1 }),
    },
  };

  const workflow = regenerateWorkflow.createRegenerateWorkflow(deps);
  return { workflow, state, run, events, pending, calls, getSentOptions: () => sentOptions };
}

function installModuleRegistry(registry) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, MODULE_REGISTRY_SYMBOL);
  Object.defineProperty(globalThis, MODULE_REGISTRY_SYMBOL, {
    configurable: true,
    enumerable: previous?.enumerable ?? false,
    writable: true,
    value: registry,
  });
  return () => {
    if (previous) Object.defineProperty(globalThis, MODULE_REGISTRY_SYMBOL, previous);
    else delete globalThis[MODULE_REGISTRY_SYMBOL];
  };
}

async function withDirectImageRoute(route, run) {
  const restore = route
    ? installModuleRegistry({ get: name => name === 'directImageRoute' ? route : undefined })
    : null;
  try {
    return await run();
  } finally {
    restore?.();
  }
}

async function testForceImageUsesDirectContractAndCanonicalDurableChain() {
  const fixture = await withDirectImageRoute(require('../../client/core/direct-image-route'), createForceImageFixture);
  const node = makeUserNode();
  await fixture.workflow.forceImageFromUserMessage(node);

  assert.deepStrictEqual(fixture.events.map(event => event.type), [
    taskState.TASK_EVENTS.TASK_ACCEPTED,
    taskState.TASK_EVENTS.ATTACHMENT_CAPTURE_STARTED,
    taskState.TASK_EVENTS.ATTACHMENT_CAPTURED,
    taskState.TASK_EVENTS.ROUTING_STARTED,
    taskState.TASK_EVENTS.HANDOFF_PREPARED,
    taskState.TASK_EVENTS.HANDOFF_COMMITTED,
    taskState.TASK_EVENTS.JOB_COMPLETED_COMMITTED,
  ]);
  assert.strictEqual(fixture.pending[0].stage, 'accepted');
  assert.strictEqual(fixture.pending[0].submissionId, 'submit-regenerate-a');
  assert.strictEqual(fixture.pending.at(-1).stage, 'handoff');
  assert.strictEqual(fixture.pending.at(-1).jobId, 'imgjob-regenerate-a');
  assert.strictEqual(fixture.calls.some(call => call[0] === 'restore'), false,
    'explicit text-to-image must not restore or leak attachments from the historical message');
  const options = fixture.getSentOptions();
  assert.strictEqual(options.submissionId, 'submit-regenerate-a');
  assert.strictEqual(options.clientJobId, 'imgjob-regenerate-a');
  assert.strictEqual(options.executionMedia.version, 'execution_resources.v2');
  assert.strictEqual(options.dispatchContract.schema_version, 'dispatch_contract.v1');
  assert.strictEqual(options.dispatchContract.operation, 'text_to_image');
  assert.strictEqual(options.routePrompt, 'draw a fox');
  assert.strictEqual(options.originalPrompt, 'draw a fox');
  assert.strictEqual(options.taskState.schema_version, 'task_continuity.v1');
}

async function testForceImageUsesDirectImageRouteWithoutIntentDependency() {
  const fixture = await withDirectImageRoute(require('../../client/core/direct-image-route'), createForceImageFixture);
  const node = makeUserNode();
  await fixture.workflow.forceImageFromUserMessage(node);
  const options = fixture.getSentOptions();
  assert.strictEqual(options.dispatchContract.operation, 'text_to_image');
  assert.strictEqual(options.dispatchContract.relation, 'new');
  assert.strictEqual(fixture.calls.some(call => call[0] === 'error'), false);
}

async function testForceImageFailsClosedWhenDirectRouteIsUnavailable() {
  const unavailableRoute = {
    createExplicitTextToImageRoute: () => null,
    isRouteDispatchable: () => false,
  };
  const fixture = await withDirectImageRoute(unavailableRoute, createForceImageFixture);
  const node = makeUserNode();
  await fixture.workflow.forceImageFromUserMessage(node);

  assert.strictEqual(fixture.getSentOptions(), null, 'an invalid explicit route must never dispatch an image job');
  const errorCall = fixture.calls.find(call => call[0] === 'error');
  assert.ok(errorCall, 'an invalid explicit route must surface a plain error');
  assert.match(errorCall[2], /强制生图失败/);
  assert.ok(fixture.events.some(event => event.type === taskState.TASK_EVENTS.TASK_FAILED));
  assert.ok(!fixture.events.some(event => event.type === taskState.TASK_EVENTS.JOB_COMPLETED_COMMITTED));
}

async function testForceImagePostHandoffFailureEntersRecovery() {
  const fixture = await withDirectImageRoute(require('../../client/core/direct-image-route'), () => createForceImageFixture({
    sendImageImpl: async options => {
      options.onDurableHandoff();
      const failure = new Error('transport failed after handoff');
      failure.terminalJob = false;
      throw failure;
    },
  }));
  await fixture.workflow.forceImageFromUserMessage(makeUserNode());
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.ok(fixture.events.some(event => event.type === taskState.TASK_EVENTS.JOB_RECOVERY_STARTED));
  assert.ok(fixture.calls.some(call => call[0] === 'resume' && call[1] === 'session-a'));
  assert.ok(!fixture.events.some(event => event.type === taskState.TASK_EVENTS.JOB_COMPLETED_COMMITTED));
}

async function testForceImageCompletionCallbacksPublishOneHandoffAndOneCompletion() {
  const fixture = await withDirectImageRoute(require('../../client/core/direct-image-route'), () => createForceImageFixture({
    sendImageImpl: async options => {
      options.onDurableHandoff();
      options.onInterfaceCompleted({
        sessionId: 'session-a',
        submissionId: 'submit-regenerate-a',
        jobId: 'imgjob-regenerate-a',
        jobKind: 'image',
      });
    },
  }));
  await fixture.workflow.forceImageFromUserMessage(makeUserNode());

  assert.strictEqual(
    fixture.events.filter(event => event.type === taskState.TASK_EVENTS.HANDOFF_COMMITTED).length,
    1,
    'handoff completion must be idempotent',
  );
  assert.strictEqual(
    fixture.events.filter(event => event.type === taskState.TASK_EVENTS.JOB_COMPLETED_COMMITTED).length,
    1,
    'completion callbacks must commit exactly one terminal event',
  );
}

async function testForceImageRejectsUntrustedCompletionIdentity() {
  let completionEventsDuringCallback = -1;
  const fixture = await withDirectImageRoute(require('../../client/core/direct-image-route'), () => createForceImageFixture({
    sendImageImpl: async options => {
      options.onDurableHandoff();
      options.onInterfaceCompleted({
        sessionId: 'other-session',
        submissionId: 'submit-regenerate-a',
        jobId: 'imgjob-regenerate-a',
        jobKind: 'image',
      });
      completionEventsDuringCallback = fixture.events
        .filter(event => event.type === taskState.TASK_EVENTS.JOB_COMPLETED_COMMITTED).length;
    },
  }));
  await fixture.workflow.forceImageFromUserMessage(makeUserNode());

  assert.strictEqual(completionEventsDuringCallback, 0,
    'a completion callback for another session must not commit this task');
  assert.strictEqual(
    fixture.events.filter(event => event.type === taskState.TASK_EVENTS.JOB_COMPLETED_COMMITTED).length,
    1,
    'the owning workflow still completes the task exactly once after sendImage resolves',
  );
}

function createUnifiedRegenerateFixture({
  onSubmitImpl,
  attachmentContext = '{"attachments":[]}',
  restoredAttachments = [],
  quoteContext = '',
  isSessionBusy = () => false,
  taskStates = new Map(),
  ensureRuntimeCurrent = async () => true,
} = {}) {
  const session = {
    id: 'session-unified',
    messages: [
      { id: 'user-a', role: 'user', content: 'draw a fox', rawText: 'draw a fox', messageIndex: 0, quoteContext },
      { id: 'assistant-a', role: 'assistant', content: 'old answer', rawText: 'old answer', responseIndex: 1 },
    ],
    display: [],
  };
  const state = {
    activeSessionId: session.id,
    messages: session.messages,
    sessions: [session],
    attachments: [],
    editingIndex: null,
    editingNode: null,
    editingQuoteContext: '',
    taskStates,
  };
  const userNode = {
    dataset: { rawText: 'draw a fox', messageIndex: '0', quoteContext },
    classList: { add() {}, remove() {} },
  };
  const toasts = [];
  const submitCalls = [];
  const run = { token: 'run-unified', stopped: false, abortController: new AbortController() };
  const workflow = regenerateWorkflow.createRegenerateWorkflow({
    state,
    ensureRuntimeCurrent,
    taskEvents: taskState.TASK_EVENTS,
    messageReplacement: require('../../client/app/session-persistence'),
    isSessionBusy,
    findPreviousUserMessageNode: () => userNode,
    toast: value => toasts.push(value),
    resetMessageActionStates: () => {},
    getUserAttachmentContextFromNode: () => attachmentContext,
    restoreUserAttachmentsFromContext: async () => restoredAttachments,
    getSubmitWorkflow: () => ({
      onSubmit: async (event, options) => {
        submitCalls.push({ event, options });
        if (typeof onSubmitImpl === 'function') await onSubmitImpl({ event, options });
      },
    }),
    regenerateStopWaitMs: 200,
    regenerateWaitPollMs: 5,
  });
  return { workflow, state, userNode, submitCalls, toasts, run };
}

async function testRegenerateDelegatesToUnifiedAgentSubmitPipeline() {
  const fixture = createUnifiedRegenerateFixture();
  await fixture.workflow.regenerateAssistantMessage({});

  assert.strictEqual(fixture.submitCalls.length, 1, 'regeneration must delegate exactly once to submit');
  assert.strictEqual(fixture.submitCalls[0].options.promptOverride, 'draw a fox');
  assert.strictEqual(fixture.state.editingIndex, 0);
  assert.strictEqual(fixture.state.editingNode, fixture.userNode);
  assert.strictEqual(fixture.state.editingQuoteContext, '');
}

async function testRegeneratePreservesObjectQuoteContextForUnifiedSubmit() {
  const fixture = createUnifiedRegenerateFixture({
    quoteContext: { role: 'assistant', content: 'quoted answer' },
  });
  await fixture.workflow.regenerateAssistantMessage({});
  assert.strictEqual(fixture.submitCalls.length, 1);
  assert.deepStrictEqual(JSON.parse(fixture.state.editingQuoteContext), {
    role: 'assistant',
    content: 'quoted answer',
  });
}

async function testRegenerateRestoresOriginalAttachmentsForAgentSubmit() {
  const restored = [{ name: 'cat.png', type: 'image/png' }];
  const fixture = createUnifiedRegenerateFixture({
    attachmentContext: '{"attachments":[{"name":"cat.png"}]}',
    restoredAttachments: restored,
  });
  await fixture.workflow.regenerateAssistantMessage({});

  assert.deepStrictEqual(fixture.state.attachments, restored);
  assert.strictEqual(fixture.submitCalls.length, 1);
}

async function testRegenerateFailsClosedWhenOriginalAttachmentsCannotBeRestored() {
  const fixture = createUnifiedRegenerateFixture({
    attachmentContext: '{\"attachments\":[{\"name\":\"cat.png\"}]}',
    restoredAttachments: [],
  });
  await fixture.workflow.regenerateAssistantMessage({});

  assert.strictEqual(fixture.submitCalls.length, 0, 'an attachment-backed retry must not dispatch after losing its evidence');
  assert.match(fixture.toasts[0] || '', /\u9644\u4ef6\u5f53\u524d\u65e0\u6cd5\u5b8c\u6574\u6062\u590d/);
  assert.strictEqual(fixture.state.editingIndex, null, 'failed attachment restoration must clear the edit target');
  assert.strictEqual(fixture.state.editingNode, null);
  assert.deepStrictEqual(fixture.state.attachments, []);
}

async function testRegenerateWaitsForStoppingTaskThenContinues() {
  const taskStates = new Map([['session-unified', { phase: 'stopping' }]]);
  let busy = true;
  const fixture = createUnifiedRegenerateFixture({
    isSessionBusy: () => busy,
    taskStates,
  });
  setTimeout(() => {
    busy = false;
    taskStates.set('session-unified', { phase: 'stopped' });
  }, 10);
  await fixture.workflow.regenerateAssistantMessage({});

  assert.strictEqual(fixture.submitCalls.length, 1);
  assert.deepStrictEqual(fixture.toasts, []);
}

async function testRegenerateExplainsWhenAnotherTaskStillOwnsTheSession() {
  const taskStates = new Map([['session-unified', { phase: 'running' }]]);
  const fixture = createUnifiedRegenerateFixture({
    isSessionBusy: () => true,
    taskStates,
  });
  await fixture.workflow.regenerateAssistantMessage({});

  assert.strictEqual(fixture.submitCalls.length, 0);
  assert.match(fixture.toasts[0] || '', /当前任务仍在运行/);
}


async function testStaleRuntimeBlocksRegenerateAndForceImageBeforeTaskSideEffects() {
  const forceFixture = await withDirectImageRoute(
    require('../../client/core/direct-image-route'),
    () => createForceImageFixture({ ensureRuntimeCurrent: async () => false }),
  );
  const node = makeUserNode();
  await forceFixture.workflow.forceImageFromUserMessage(node);
  assert.strictEqual(forceFixture.calls.length, 0, 'a stale page must not prepare or dispatch forced image generation');
  assert.strictEqual(forceFixture.events.length, 0, 'a stale page must not publish forced-image task events');
  assert.strictEqual(node.button.disabled, false, 'a stale page must not leave a disabled force-image action before reload');

  const unifiedFixture = createUnifiedRegenerateFixture({ ensureRuntimeCurrent: async () => false });
  await unifiedFixture.workflow.regenerateAssistantMessage({});
  assert.strictEqual(unifiedFixture.submitCalls.length, 0, 'a stale page must not delegate regeneration into Agent submit');
  assert.strictEqual(unifiedFixture.state.editingIndex, null, 'a stale page must not mutate editing state before reload');
  assert.strictEqual(unifiedFixture.state.editingNode, null);
}

module.exports = [
  testForceImageUsesDirectContractAndCanonicalDurableChain,
  testForceImageUsesDirectImageRouteWithoutIntentDependency,
  testForceImageFailsClosedWhenDirectRouteIsUnavailable,
  testForceImagePostHandoffFailureEntersRecovery,
  testForceImageCompletionCallbacksPublishOneHandoffAndOneCompletion,
  testForceImageRejectsUntrustedCompletionIdentity,
  testRegenerateDelegatesToUnifiedAgentSubmitPipeline,
  testRegeneratePreservesObjectQuoteContextForUnifiedSubmit,
  testRegenerateRestoresOriginalAttachmentsForAgentSubmit,
  testRegenerateFailsClosedWhenOriginalAttachmentsCannotBeRestored,
  testRegenerateWaitsForStoppingTaskThenContinues,
  testRegenerateExplainsWhenAnotherTaskStillOwnsTheSession,
  testStaleRuntimeBlocksRegenerateAndForceImageBeforeTaskSideEffects,
];
