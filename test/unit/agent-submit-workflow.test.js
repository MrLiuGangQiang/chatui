'use strict';

const assert = require('assert');
const jobWorkflow = require('../../client/app/job-workflow');
const submitWorkflow = require('../../client/app/submit-workflow');
const { createSessionDisplayWorkflow } = require('../../client/app/session-display');
require('../../client/app/app-context');
require('../../client/features/messages/quote-preview');
const taskState = require('../../client/core/task-state');
const runs = require('../../client/app/runs');

function memoryStorage() {
  const values = new Map();
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
    key(index) { return [...values.keys()][index] ?? null; },
    get length() { return values.size; },
  };
}

function replaceGlobal(key, value) {
  const previous = globalThis[key];
  if (value === undefined) delete globalThis[key];
  else globalThis[key] = value;
  return () => {
    if (previous === undefined) delete globalThis[key];
    else globalThis[key] = previous;
  };
}

function createSubmitFixture({
  agentWorkflow,
  messages,
  editing = false,
  quotedMessage = null,
  restoredQuotedImages = [],
  restoredQuotedFiles = [],
} = {}) {
  const session = {
    id: 'session-agent-submit',
    title: 'Agent submit',
    messages: messages ? messages.map(message => ({ ...message })) : [],
    display: [],
  };
  const state = {
    activeSessionId: session.id,
    sessions: [session],
    messages: session.messages,
    attachments: [],
    disposedSessionIds: new Set(),
    promptDrafts: new Map(),
    autoMode: true,
    mode: 'chat',
    editingIndex: editing ? 0 : null,
    editingNode: editing ? { dataset: {}, classList: { add() {}, remove() {} } } : null,
    editingQuoteContext: '',
  };
  const storage = memoryStorage();
  const prompt = { value: '你好，帮我处理一下', focus() {} };
  const run = {
    sessionId: session.id,
    token: 'run-submit-agent',
    stopped: false,
    abortController: new AbortController(),
    jobIds: new Set(),
  };
  const events = [];
  const captured = {
    agentOptions: null,
    errors: [],
    clearedAgentJobs: [],
    finished: [],
    liveNode: { dataset: {}, isConnected: true, querySelector: () => null, querySelectorAll: () => [] },
    liveItem: null,
  };

  const noop = () => {};
  const deps = {
    state,
    taskEvents: taskState.TASK_EVENTS,
    dispatchTaskEvent: (_sessionId, event) => events.push(event),
    $: id => id === 'prompt' ? prompt : { querySelectorAll: () => [] },
    isSessionBusy: () => false,
    stopActiveRun: async () => {},
    toast: noop,
    hasPendingUploads: () => false,
    updateSendAvailability: noop,
    unlockDoneSound: noop,
    saveConfig: noop,
    ensureActiveRun: () => run,
    prepareUserAttachmentPreviews: async () => {},
    prepareChatImageAttachments: async files => files,
    buildUploadedImageContext: async () => null,
    buildUserAttachmentContext: async () => null,
    renderUserMessageWithAttachments: text => text,
    buildUserMessageContent: text => text,
    buildUserApiContent: text => text,
    addMessage: role => ({ dataset: {}, isConnected: true, role, __displayItem: null }),
    appendSessionDisplayMessage: (_sessionId, role, content, options = {}) => {
      const item = { id: `display-${session.display.length + 1}`, role, content, ...options, html: options.html ? content : '' };
      session.display.push(item);
      if (role === 'assistant') captured.liveItem = item;
      return item;
    },
    persistSessionDisplay: noop,
    cloneMessageList: list => list.map(item => ({ ...item })),
    getActiveSession: () => session,
    saveChatHistory: async () => {},
    saveSessionMessages: async () => {},
    replaceSessionMessages: async () => {},
    clearAttachments: () => { state.attachments = []; },
    clearQuotedMessage: noop,
    getQuotedMessage: () => quotedMessage,
    scheduleAutoResize: noop,
    setSessionBusy: noop,
    prepareReplacementResponse: () => {
      captured.liveItem = { id: 'display-replacement', role: 'assistant', pending: '1', responseIndex: '1' };
      session.display.push(captured.liveItem);
      return { node: captured.liveNode, liveItem: captured.liveItem };
    },
    pendingFeedbackHtml: text => `<div class="pending-feedback">${text}</div>`,
    hasImageAttachments: () => false,
    updateModeUi: noop,
    warnMissingModel: () => false,
    updateMessage: noop,
    showRunError: (_sessionId, error) => captured.errors.push(error),
    updateSessionDisplayItem: noop,
    getLatestUploadedImageContext: () => null,
    getUploadedImageContext: () => null,
    getPreviousImageAttachments: async () => [],
    restoreImageAttachmentsFromContext: async () => restoredQuotedImages,
    restoreUserAttachmentsFromContext: async context => {
      if (context === '__quote__' || context === quotedMessage?.attachmentContext) return restoredQuotedFiles;
      return [];
    },
    getConfig: () => ({ baseUrl: 'https://upstream.test/v1', apiKey: 'test-key', chatModel: 'chat-model' }),
    clearActiveRun: noop,
    finishSessionTask: (_sessionId, options) => captured.finished.push(options),
    resumeSessionJobs: noop,
    makeClientAgentJobId: () => 'agentjob-submit-test',
    clearAgentJob: (_sessionId, jobId) => { captured.clearedAgentJobs.push(jobId); return true; },
    addActiveRunJob: (_sessionId, kind, jobId) => run.jobIds.add(`${kind}:${jobId}`),
    findMessageNodeByDisplayItem: () => captured.liveNode,
    insertMessageNodeAtDisplayPosition: noop,
    saveSessionsMeta: noop,
    clearReasoning: noop,
    clearPendingFeedback: noop,
    applyPendingEdit: editing ? (text, options) => ({
      index: 0,
      responseIndex: 1,
      node: options.node,
      promptText: text,
    }) : undefined,
    agentWorkflow,
  };

  return { session, state, storage, prompt, run, events, captured, deps };
}

async function testNormalSubmitUsesAgentOnly() {
  const agentResult = { ok: true, finalText: 'Agent 完成' };
  let calls = 0;
  const fixture = createSubmitFixture({
    agentWorkflow: {
      runAgent: async options => {
        calls += 1;
        fixture.captured.agentOptions = options;
        options.onDurableHandoff?.();
        return agentResult;
      },
    },
  });
  const restore = [
    replaceGlobal('window', globalThis),
    replaceGlobal('localStorage', fixture.storage),
    replaceGlobal('ChatUIAppJobWorkflow', jobWorkflow),
  ];
  try {
    const workflow = submitWorkflow.createSubmitWorkflow(fixture.deps);
    const result = await workflow.onSubmit({ preventDefault() {}, submitter: { id: 'sendBtn' } });

    assert.strictEqual(result, agentResult);
    assert.strictEqual(calls, 1);
    assert.strictEqual(fixture.captured.agentOptions.jobId, 'agentjob-submit-test');
    assert.strictEqual(fixture.captured.agentOptions.promptText, '你好，帮我处理一下');
    assert.strictEqual(fixture.captured.agentOptions.currentUserMessageIndex, 0);
    assert.strictEqual(fixture.captured.agentOptions.replacementIndex, null);
    assert.strictEqual(fixture.captured.agentOptions.responseIndex, 1);
    assert.strictEqual(fixture.session.messages.filter(message => message.role === 'user').length, 1);
    assert.strictEqual(fixture.session.messages.length, 1);
    assert.deepStrictEqual(fixture.events.map(event => event.type), [
      taskState.TASK_EVENTS.TASK_ACCEPTED,
      taskState.TASK_EVENTS.ATTACHMENT_CAPTURE_STARTED,
      taskState.TASK_EVENTS.ATTACHMENT_CAPTURED,
      taskState.TASK_EVENTS.ROUTING_STARTED,
      taskState.TASK_EVENTS.HANDOFF_PREPARED,
      taskState.TASK_EVENTS.HANDOFF_COMMITTED,
      taskState.TASK_EVENTS.JOB_COMPLETED_COMMITTED,
    ]);
    assert.ok(fixture.run.jobIds.has('agent:agentjob-submit-test'));
    assert.deepStrictEqual(fixture.captured.clearedAgentJobs, ['agentjob-submit-test']);
    assert.strictEqual(fixture.storage.getItem(jobWorkflow.pendingSubmitKey(fixture.session.id)), null);
  } finally {
    restore.reverse().forEach(fn => fn());
  }
}

async function testQuotedAndCurrentAttachmentsArePassedToAgent() {
  const quotedMessage = {
    id: 'quoted-1',
    role: 'assistant',
    content: '这是被引用的消息',
    rawText: '这是被引用的消息',
    imageContext: JSON.stringify({
      mode: 'previous',
      attachments: [{ name: 'quoted.png', type: 'image/png', src: 'indexeddb://quoted.png' }],
    }),
    attachmentContext: JSON.stringify({
      attachments: [{
        id: 'att_quoted_txt',
        name: 'quoted.txt',
        type: 'text/plain',
        size: 18,
        src: 'indexeddb://quoted.txt',
      }],
    }),
  };
  let result = null;
  const fixture = createSubmitFixture({
    quotedMessage,
    agentWorkflow: {
      runAgent: async options => {
        result = options;
        options.onDurableHandoff?.();
        return { ok: true };
      },
    },
  });
  let quotedRestoreCalls = 0;
  const restoreImage = fixture.deps.restoreImageAttachmentsFromContext;
  const restoreUser = fixture.deps.restoreUserAttachmentsFromContext;
  fixture.deps.restoreImageAttachmentsFromContext = async (...args) => {
    quotedRestoreCalls += 1;
    return restoreImage(...args);
  };
  fixture.deps.restoreUserAttachmentsFromContext = async (...args) => {
    quotedRestoreCalls += 1;
    return restoreUser(...args);
  };
  fixture.state.attachments = [{ name: 'current.txt', type: 'text/plain', text: '当前文件正文' }];
  const restore = [
    replaceGlobal('window', globalThis),
    replaceGlobal('localStorage', fixture.storage),
    replaceGlobal('ChatUIAppJobWorkflow', jobWorkflow),
  ];
  try {
    const workflow = submitWorkflow.createSubmitWorkflow(fixture.deps);
    await workflow.onSubmit({ preventDefault() {}, submitter: { id: 'sendBtn' } });
    assert.ok(result);
    assert.deepStrictEqual(result.attachments.map(item => item.name), ['current.txt']);
    assert.deepStrictEqual(result.quotedAttachments, [], 'quoted attachments must stay lazy instead of being restored before the Agent request');
    assert.deepStrictEqual(
      result.quotedImageContext.attachments.map(item => item.name),
      ['quoted.png'],
      'quoted image metadata must be forwarded for on-demand loading',
    );
    assert.strictEqual(result.quotedMessage.id, 'quoted-1');
    assert.strictEqual(quotedRestoreCalls, 0, 'submitting a quoted message must not eagerly read attachment blobs');
  } finally {
    restore.reverse().forEach(fn => fn());
  }
}

async function testExplicitQuoteRefreshKeepsVisiblePreview() {
  const quotedMessage = {
    id: 'quoted-visible-1',
    role: 'assistant',
    content: '被引用的回答内容',
    rawText: '被引用的回答内容',
  };
  let agentOptions = null;
  const fixture = createSubmitFixture({
    quotedMessage,
    agentWorkflow: {
      runAgent: async options => {
        agentOptions = options;
        options.onDurableHandoff?.();
        return { ok: true };
      },
    },
  });
  fixture.state.attachments = [{
    name: 'photo.png',
    type: 'image/png',
    dataUrl: 'data:image/png;base64,QUJD',
    src: 'indexeddb://photo.png',
  }];
  const restore = [
    replaceGlobal('window', globalThis),
    replaceGlobal('localStorage', fixture.storage),
    replaceGlobal('ChatUIAppJobWorkflow', jobWorkflow),
  ];
  try {
    const workflow = submitWorkflow.createSubmitWorkflow(fixture.deps);
    await workflow.onSubmit({ preventDefault() {}, submitter: { id: 'sendBtn' } });
    const messageHtml = String(fixture.state.messages.find(message => message.role === 'user')?.html || '');
    const displayHtml = String(fixture.session.display.find(item => item.role === 'user')?.html || '');
    for (const html of [messageHtml, displayHtml]) {
      assert.match(html, /class="sent-quote-preview"/,
        'an explicitly quoted message must keep its visible quote preview after attachment refresh');
      assert.ok(!html.includes('sent-quote-preview--pending'),
        'explicit quotes must not be downgraded to the hidden pending placeholder');
      assert.ok(html.includes('被引用的回答内容'), 'the visible preview must carry the quoted text');
    }
    assert.strictEqual(agentOptions?.quotedMessage?.id, 'quoted-visible-1');
  } finally {
    restore.reverse().forEach(fn => fn());
  }
}

async function testEditResendPassesReplacementIndexToAgent() {
  let agentOptions = null;
  const fixture = createSubmitFixture({
    editing: true,
    messages: [
      { id: 'u0', role: 'user', content: '原问题', rawText: '原问题', messageIndex: '0' },
      { id: 'a1', role: 'assistant', content: '原回答', rawText: '原回答', responseIndex: '1' },
    ],
    agentWorkflow: {
      runAgent: async options => {
        agentOptions = options;
        options.onDurableHandoff?.();
        return { ok: true, finalText: '重答' };
      },
    },
  });
  const restore = [
    replaceGlobal('window', globalThis),
    replaceGlobal('localStorage', fixture.storage),
    replaceGlobal('ChatUIAppJobWorkflow', jobWorkflow),
  ];
  try {
    const workflow = submitWorkflow.createSubmitWorkflow(fixture.deps);
    await workflow.onSubmit({ preventDefault() {}, submitter: { id: 'sendBtn' } });
    assert.ok(agentOptions);
    assert.strictEqual(agentOptions.replacementIndex, 0);
    assert.strictEqual(agentOptions.currentUserMessageIndex, 0);
    assert.strictEqual(agentOptions.responseIndex, 1);
    assert.strictEqual(fixture.state.editingIndex, null);
  } finally {
    restore.reverse().forEach(fn => fn());
  }
}

async function testAgentFailureFailsClosed() {
  const failure = new Error('请先在设置里填写接口地址');
  failure.code = 'AGENT_UPSTREAM_FAILED';
  failure.terminalJob = true;
  let calls = 0;
  const fixture = createSubmitFixture({
    agentWorkflow: {
      runAgent: async options => {
        calls += 1;
        options.onDurableHandoff?.();
        throw failure;
      },
    },
  });
  const restore = [
    replaceGlobal('window', globalThis),
    replaceGlobal('localStorage', fixture.storage),
    replaceGlobal('ChatUIAppJobWorkflow', jobWorkflow),
  ];
  try {
    const workflow = submitWorkflow.createSubmitWorkflow(fixture.deps);
    await workflow.onSubmit({ preventDefault() {}, submitter: { id: 'sendBtn' } });
    assert.strictEqual(calls, 1, 'an Agent failure must not fall back to a second execution path');
    assert.strictEqual(fixture.captured.errors.at(-1), failure);
    assert.ok(fixture.events.some(event => event.type === taskState.TASK_EVENTS.JOB_FAILED));
    assert.ok(!fixture.events.some(event => event.type === taskState.TASK_EVENTS.JOB_COMPLETED_COMMITTED));
  } finally {
    restore.reverse().forEach(fn => fn());
  }
}

async function testHiddenTerminalFailureCannotBeRestoredFromThePendingDisplay() {
  const failure = jobWorkflow.makeTerminalJobError('模型服务响应超时，请稍后重试或检查 Endpoint。');
  const fixture = createSubmitFixture({
    agentWorkflow: {
      async runAgent(options) {
        options.onDurableHandoff();
        fixture.state.pageUnloading = true;
        throw failure;
      },
    },
  });
  const { state, session, storage, deps, captured, events } = fixture;
  const restore = [
    replaceGlobal('window', globalThis),
    replaceGlobal('localStorage', storage),
    replaceGlobal('ChatUIAppJobWorkflow', jobWorkflow),
  ];
  try {
    const display = createSessionDisplayWorkflow({
      getState: () => state,
      getActiveSession: () => session,
      deriveSessionTitle: () => session.title,
      localStorage: storage,
    });
    deps.showRunError = (id, error, item) => {
      captured.errors.push(error);
      display.updateSessionDisplayItem(id, item, 'error', error.message, { pending: false });
    };
    await submitWorkflow.createSubmitWorkflow(deps).onSubmit({ preventDefault() {} });
    state.pageUnloading = false;
    assert.strictEqual(jobWorkflow.loadDisplayAgentJob(session.id, state), null,
      'returning to the page must not query a job already disposed after a terminal failure');
    assert.deepStrictEqual(captured.errors, [failure]);
    assert.strictEqual(events.at(-1).type, taskState.TASK_EVENTS.JOB_FAILED);
    assert.strictEqual(captured.liveItem.pending, '');
    assert.strictEqual(captured.liveItem.jobId, '');
  } finally {
    restore.reverse().forEach(fn => fn());
  }
}

async function testAgentFailureBeforeHandoffCommitsTaskFailure() {
  const failure = new Error('无法保存任务恢复状态，请清理浏览器存储空间后重试');
  const fixture = createSubmitFixture({
    agentWorkflow: {
      runAgent: async () => { throw failure; },
    },
  });
  const restore = [
    replaceGlobal('window', globalThis),
    replaceGlobal('localStorage', fixture.storage),
    replaceGlobal('ChatUIAppJobWorkflow', jobWorkflow),
  ];
  try {
    const workflow = submitWorkflow.createSubmitWorkflow(fixture.deps);
    await workflow.onSubmit({ preventDefault() {}, submitter: { id: 'sendBtn' } });
    assert.strictEqual(fixture.captured.errors.at(-1), failure);
    assert.ok(fixture.events.some(event => event.type === taskState.TASK_EVENTS.TASK_FAILED));
    assert.ok(!fixture.events.some(event => event.type === taskState.TASK_EVENTS.JOB_COMPLETED_COMMITTED));
    assert.strictEqual(fixture.storage.getItem(jobWorkflow.pendingSubmitKey(fixture.session.id)), null);
  } finally {
    restore.reverse().forEach(fn => fn());
  }
}

async function testAgentSubmissionCancelledBeforeHandoffDoesNotCreateJob() {
  let agentCalls = 0;
  const fixture = createSubmitFixture({
    agentWorkflow: {
      runAgent: async () => {
        agentCalls += 1;
        throw new Error('cancelled submission must not create an Agent Job');
      },
    },
  });
  fixture.deps.saveChatHistory = async () => {
    fixture.run.stopped = true;
    fixture.run.abortController.abort();
  };
  const restore = [
    replaceGlobal('window', globalThis),
    replaceGlobal('localStorage', fixture.storage),
    replaceGlobal('ChatUIAppJobWorkflow', jobWorkflow),
  ];
  try {
    const workflow = submitWorkflow.createSubmitWorkflow(fixture.deps);
    const result = await workflow.onSubmit({ preventDefault() {}, submitter: { id: 'sendBtn' } });
    assert.strictEqual(result, undefined);
    assert.strictEqual(agentCalls, 0, 'cancellation before handoff must not dispatch an Agent Job');
    assert.strictEqual(fixture.captured.errors.length, 0, 'a user cancellation must not render an error');
    assert.strictEqual(
      fixture.events.filter(event => event.type === taskState.TASK_EVENTS.TASK_STOPPED).length,
      1,
      'cancellation must publish exactly one stopped terminal state',
    );
    assert.ok(!fixture.events.some(event => [
      taskState.TASK_EVENTS.TASK_FAILED,
      taskState.TASK_EVENTS.JOB_FAILED,
      taskState.TASK_EVENTS.JOB_COMPLETED_COMMITTED,
    ].includes(event.type)), 'cancelled work must not publish failure or completion terminal states');
    assert.strictEqual(fixture.storage.getItem(jobWorkflow.pendingSubmitKey(fixture.session.id)), null);
  } finally {
    restore.reverse().forEach(fn => fn());
  }
}

async function testMissingAgentWorkflowFailsClosedWithoutLegacyFallback() {
  const fixture = createSubmitFixture({});
  const restore = [
    replaceGlobal('window', globalThis),
    replaceGlobal('localStorage', fixture.storage),
    replaceGlobal('ChatUIAppJobWorkflow', jobWorkflow),
  ];
  try {
    const workflow = submitWorkflow.createSubmitWorkflow(fixture.deps);
    await workflow.onSubmit({ preventDefault() {}, submitter: { id: 'sendBtn' } });
    assert.strictEqual(fixture.captured.errors.length, 1);
    assert.strictEqual(fixture.captured.errors[0].code, 'AGENT_WORKFLOW_UNAVAILABLE');
    assert.ok(fixture.events.some(event => event.type === taskState.TASK_EVENTS.TASK_FAILED));
    assert.ok(!fixture.events.some(event => event.type === taskState.TASK_EVENTS.JOB_COMPLETED_COMMITTED));
  } finally {
    restore.reverse().forEach(fn => fn());
  }
}


async function testStaleRuntimeBlocksAgentSubmitBeforeUiMutationOrDispatch() {
  let agentCalls = 0;
  const fixture = createSubmitFixture({
    agentWorkflow: {
      runAgent: async options => {
        agentCalls += 1;
        options.onDurableHandoff?.();
        return { ok: true };
      },
    },
  });
  const runtimeDecisions = [false, true];
  let runtimeChecks = 0;
  fixture.deps.ensureRuntimeCurrent = async () => {
    runtimeChecks += 1;
    return runtimeDecisions.shift();
  };
  const restore = [
    replaceGlobal('window', globalThis),
    replaceGlobal('localStorage', fixture.storage),
    replaceGlobal('ChatUIAppJobWorkflow', jobWorkflow),
  ];
  try {
    const workflow = submitWorkflow.createSubmitWorkflow(fixture.deps);
    const skipped = await workflow.onSubmit({ preventDefault() {}, submitter: { id: 'sendBtn' } });

    assert.strictEqual(skipped, undefined, 'a stale page must abort submit while reloading');
    assert.strictEqual(runtimeChecks, 1);
    assert.strictEqual(agentCalls, 0, 'a stale page must not create an Agent Job');
    assert.strictEqual(fixture.session.messages.length, 0, 'a stale page must not append user or assistant messages');
    assert.strictEqual(fixture.session.display.length, 0, 'a stale page must not create a pending display item');
    assert.strictEqual(fixture.events.length, 0, 'a stale page must not publish task lifecycle events');
    assert.strictEqual(fixture.captured.errors.length, 0, 'runtime reload must not surface an error bubble');
    assert.strictEqual(fixture.run.jobIds.size, 0);
    assert.strictEqual(fixture.storage.getItem(jobWorkflow.pendingSubmitKey(fixture.session.id)), null);

    const result = await workflow.onSubmit({ preventDefault() {}, submitter: { id: 'sendBtn' } });
    assert.deepStrictEqual(result, { ok: true });
    assert.strictEqual(agentCalls, 1, 'the submit claim must be released after a stale-runtime abort');
  } finally {
    restore.reverse().forEach(fn => fn());
  }
}

async function testAgentSubmitDoesNotPublishJobIdBeforeDurableHandoff() {
  let beforeHandoff = null;
  let afterHandoff = null;
  const fixture = createSubmitFixture({
    agentWorkflow: {
      runAgent: async options => {
        beforeHandoff = {
          liveJobId: options.liveItem?.jobId || '',
          nodeJobId: options.assistantNode?.dataset?.jobId || '',
        };
        options.onDurableHandoff?.();
        afterHandoff = {
          liveJobId: options.liveItem?.jobId || '',
          nodeJobId: options.assistantNode?.dataset?.jobId || '',
        };
        return { ok: true };
      },
    },
  });
  const restore = [
    replaceGlobal('window', globalThis),
    replaceGlobal('localStorage', fixture.storage),
    replaceGlobal('ChatUIAppJobWorkflow', jobWorkflow),
  ];
  try {
    const workflow = submitWorkflow.createSubmitWorkflow(fixture.deps);
    await workflow.onSubmit({ preventDefault() {}, submitter: { id: 'sendBtn' } });

    assert.deepStrictEqual(beforeHandoff, { liveJobId: '', nodeJobId: '' },
      'submit must not publish an agentjob id to the display or DOM before the server confirms ownership');
    assert.deepStrictEqual(afterHandoff, { liveJobId: 'agentjob-submit-test', nodeJobId: 'agentjob-submit-test' },
      'durable handoff must attach the accepted job id before pending ownership is released');
  } finally {
    restore.reverse().forEach(fn => fn());
  }
}

async function testResumePendingSubmitReusesCommittedUserAndAgentJob() {
  let resumedOptions = null;
  const fixture = createSubmitFixture({
    agentWorkflow: {
      runAgent: async options => {
        resumedOptions = options;
        options.onDurableHandoff?.();
        return { ok: true, finalText: '恢复完成' };
      },
    },
  });
  const session = fixture.session;
  session.messages = [{
    id: 'user-refresh', turnId: 'turn-refresh', role: 'user',
    content: '刷新前的问题', rawText: '刷新前的问题', messageIndex: '0', submissionId: 'submit-refresh',
  }];
  fixture.state.messages = session.messages;
  const liveItem = {
    id: 'pending-submit-submit-refresh', role: 'assistant', content: '',
    rawText: '正在处理', html: '', pending: '1', responseIndex: '1',
  };
  session.display = [liveItem];
  const restore = [
    replaceGlobal('window', globalThis),
    replaceGlobal('localStorage', fixture.storage),
    replaceGlobal('ChatUIAppJobWorkflow', jobWorkflow),
    replaceGlobal('ChatUIApp', { runs }),
  ];
  try {
    jobWorkflow.savePendingSubmit(session.id, {
      submissionId: 'submit-refresh', jobKind: 'agent', stage: 'handoff', jobId: 'agentjob-refresh',
      promptText: '刷新前的问题', rawPromptText: '刷新前的问题', messageIndex: 0, responseIndex: 1,
      userCommitted: true, attachmentCount: 0, liveItemId: liveItem.id,
      userDisplayItemId: 'display-user-refresh', startedAt: Date.now(),
    }, { storage: fixture.storage });
    const workflow = submitWorkflow.createSubmitWorkflow(fixture.deps);
    const resumed = await workflow.resumePendingSubmit(session.id);
    assert.strictEqual(resumed, true);
    assert.strictEqual(resumedOptions?.jobId, 'agentjob-refresh',
      'resume must reuse the pending job id so the server can deduplicate the handoff');
    assert.strictEqual(resumedOptions?.submissionId, 'submit-refresh');
    assert.strictEqual(session.messages.filter(message => message.role === 'user').length, 1,
      'a committed user message must not be duplicated by refresh recovery');
    assert.strictEqual(session.display.filter(item => item.role === 'assistant').length, 1,
      'refresh recovery must reuse the pending assistant display item');
    assert.strictEqual(jobWorkflow.loadPendingSubmit(session.id, { storage: fixture.storage }), null,
      'pending ownership must clear after the server confirms the replayed handoff');
    assert.ok(fixture.events.some(event => event.type === taskState.TASK_EVENTS.HANDOFF_COMMITTED));
  } finally {
    restore.reverse().forEach(fn => fn());
  }
}

async function testAgentSubmitMarksEveryPendingStageAsAgentOwned() {
  const writes = [];
  const trackingJobWorkflow = {
    ...jobWorkflow,
    savePendingSubmit(sessionId, value, deps) {
      writes.push({ ...value });
      return jobWorkflow.savePendingSubmit(sessionId, value, deps);
    },
  };
  const fixture = createSubmitFixture({
    agentWorkflow: {
      runAgent: async options => {
        options.onDurableHandoff?.();
        return { ok: true };
      },
    },
  });
  const restore = [
    replaceGlobal('window', globalThis),
    replaceGlobal('localStorage', fixture.storage),
    replaceGlobal('ChatUIAppJobWorkflow', trackingJobWorkflow),
  ];
  try {
    const workflow = submitWorkflow.createSubmitWorkflow(fixture.deps);
    await workflow.onSubmit({ preventDefault() {}, submitter: { id: 'sendBtn' } });
    const stages = writes.map(item => item.stage);
    for (const stage of ['accepted', 'captured', 'preparing', 'handoff']) {
      assert.ok(stages.includes(stage), `the ${stage} pending snapshot must be persisted`);
    }
    assert.ok(writes.every(item => item.jobKind === 'agent'),
      'every pre-handoff pending snapshot must carry Agent ownership so an early refresh can replay safely');
    assert.strictEqual(jobWorkflow.loadPendingSubmit(fixture.session.id, { storage: fixture.storage }), null);
  } finally {
    restore.reverse().forEach(fn => fn());
  }
}

async function testEventPromptOverrideSendsDirectlyWithoutComposerDraft() {
  let capturedOptions = null;
  const fixture = createSubmitFixture({
    agentWorkflow: {
      runAgent: async options => {
        capturedOptions = options;
        options.onDurableHandoff?.();
        return { ok: true };
      },
    },
  });
  fixture.prompt.value = '';
  const directPrompt = '查一下任务 dive:u23-t848a69f12491 的结果';
  const restore = [
    replaceGlobal('window', globalThis),
    replaceGlobal('localStorage', fixture.storage),
    replaceGlobal('ChatUIAppJobWorkflow', jobWorkflow),
  ];
  try {
    const workflow = submitWorkflow.createSubmitWorkflow(fixture.deps);
    await workflow.onSubmit({ preventDefault() {}, __chatuiPromptOverride: directPrompt });

    assert.strictEqual(capturedOptions?.promptText, directPrompt);
    assert.strictEqual(capturedOptions?.rawPromptText, directPrompt);
    assert.strictEqual(fixture.prompt.value, '', 'direct send must not mutate the composer');
    assert.strictEqual(fixture.session.messages[0]?.role, 'user');
    assert.strictEqual(fixture.session.messages[0]?.rawText, directPrompt);
  } finally {
    restore.reverse().forEach(fn => fn());
  }
}

async function testSubmitKeepsItsSessionDraftAcrossAsyncPreparation() {
  for (const stage of ['ensureRuntimeCurrent', 'prepareUserAttachmentPreviews']) {
    let sent;
    const fixture = createSubmitFixture({ agentWorkflow: {
      async runAgent(options) { sent = options; options.onDurableHandoff(); return { ok: true }; },
    } });
    const { state, session, deps, prompt, storage } = fixture;
    const other = { id: 'other', messages: [{ role: 'user', content: 'other question' }], display: [] };
    state.sessions.push(other);
    state.attachments = [{ name: 'a.txt', text: 'A' }];
    state.quotedMessage = { sessionId: session.id, role: 'user', content: 'quote A' };
    deps.getQuotedMessage = () => state.quotedMessage;
    deps.getActiveSession = () => state.sessions.find(item => item.id === state.activeSessionId);
    deps.applyPendingEdit = () => null;
    deps[stage] = async () => {
      state.activeSessionId = other.id;
      state.messages = other.messages;
      state.attachments = [{ name: 'b.txt', text: 'B' }];
      state.quotedMessage = { sessionId: other.id, role: 'user', content: 'quote B' };
      state.editingIndex = 0;
      prompt.value = 'other draft';
      return true;
    };
    const restore = [replaceGlobal('window', globalThis), replaceGlobal('localStorage', storage),
      replaceGlobal('ChatUIAppJobWorkflow', jobWorkflow)];
    try {
      await submitWorkflow.createSubmitWorkflow(deps).onSubmit({ preventDefault() {} });
      assert.strictEqual(sent?.sessionId, session.id, stage);
      assert.strictEqual(sent.currentUserMessageIndex, 0);
      assert.strictEqual(sent.quotedMessage.content, 'quote A');
      assert.deepStrictEqual(sent.attachments.map(file => file.name), ['a.txt']);
      assert.strictEqual(prompt.value, 'other draft');
      assert.strictEqual(state.attachments[0].name, 'b.txt');
      assert.strictEqual(state.editingIndex, 0);
      assert.strictEqual(other.messages.length, 1);
    } finally { restore.reverse().forEach(fn => fn()); }
  }
}

async function testEditHandsCapturedAttachmentSetToReplacement() {
  for (const name of ['new.txt', '']) {
    const fixture = createSubmitFixture({ editing: true, messages: [{ role: 'user', content: 'old' }],
      agentWorkflow: { async runAgent(options) { options.onDurableHandoff(); return { ok: true }; } } });
    const { deps, state, storage } = fixture;
    const capture = name ? { attachments: [{ name, id: 'new' }] } : null;
    if (name) state.attachments.push({ name, text: 'new file' });
    deps.buildUserAttachmentContext = async () => capture;
    const replace = deps.applyPendingEdit;
    let edited;
    deps.applyPendingEdit = (text, options) => { edited = options; return replace(text, options); };
    const restore = [replaceGlobal('window', globalThis), replaceGlobal('localStorage', storage),
      replaceGlobal('ChatUIAppJobWorkflow', jobWorkflow)];
    try {
      await submitWorkflow.createSubmitWorkflow(deps).onSubmit({ preventDefault() {} });
      assert.strictEqual(edited.attachmentContext, capture ? JSON.stringify(capture) : '');
      assert.strictEqual(edited.imageContext, '');
    } finally { restore.reverse().forEach(fn => fn()); }
  }
}

module.exports = [
  testEventPromptOverrideSendsDirectlyWithoutComposerDraft,
  testSubmitKeepsItsSessionDraftAcrossAsyncPreparation,
  testEditHandsCapturedAttachmentSetToReplacement,
  testNormalSubmitUsesAgentOnly,
  testQuotedAndCurrentAttachmentsArePassedToAgent,
  testExplicitQuoteRefreshKeepsVisiblePreview,
  testEditResendPassesReplacementIndexToAgent,
  testAgentFailureFailsClosed,
  testHiddenTerminalFailureCannotBeRestoredFromThePendingDisplay,
  testAgentFailureBeforeHandoffCommitsTaskFailure,
  testAgentSubmissionCancelledBeforeHandoffDoesNotCreateJob,
  testMissingAgentWorkflowFailsClosedWithoutLegacyFallback,
  testStaleRuntimeBlocksAgentSubmitBeforeUiMutationOrDispatch,
  testAgentSubmitDoesNotPublishJobIdBeforeDurableHandoff,
  testResumePendingSubmitReusesCommittedUserAndAgentJob,
  testAgentSubmitMarksEveryPendingStageAsAgentOwned,
];
