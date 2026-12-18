'use strict';

const assert = require('assert');
const jobWorkflow = require('../../client/app/job-workflow');
const submitWorkflow = require('../../client/app/submit-workflow');
const taskState = require('../../client/core/task-state');

function memoryStorage() {
  const values = new Map();
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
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

async function testCancelledAgentRunPublishesOnlyOneStoppedTerminalState() {
  const session = { id: 'session-agent-cancel', messages: [], display: [] };
  const state = {
    activeSessionId: session.id,
    sessions: [session],
    messages: session.messages,
    attachments: [],
    disposedSessionIds: new Set(),
    promptDrafts: new Map(),
    autoMode: true,
    mode: 'chat',
    editingIndex: null,
    editingNode: null,
  };
  const prompt = { value: 'cancel this agent run', focus() {} };
  const run = { token: 'run-agent-cancel', stopped: false, abortController: new AbortController(), jobIds: new Set() };
  const events = [];
  const errorsShown = [];
  const restore = [
    replaceGlobal('window', globalThis),
    replaceGlobal('localStorage', memoryStorage()),
    replaceGlobal('ChatUIAppJobWorkflow', jobWorkflow),
  ];

  try {
    const workflow = submitWorkflow.createSubmitWorkflow({
      state,
      taskEvents: taskState.TASK_EVENTS,
      dispatchTaskEvent: (_sessionId, event) => events.push(event),
      $: id => id === 'prompt' ? prompt : { querySelectorAll: () => [] },
      isSessionBusy: () => false,
      stopActiveRun: async () => {},
      toast: () => {},
      hasPendingUploads: () => false,
      updateSendAvailability: () => {},
      unlockDoneSound: () => {},
      saveConfig: () => {},
      ensureActiveRun: () => run,
      prepareUserAttachmentPreviews: async () => {},
      prepareChatImageAttachments: async files => files,
      buildUploadedImageContext: async () => null,
      buildUserAttachmentContext: async () => null,
      renderUserMessageWithAttachments: text => text,
      buildUserMessageContent: text => text,
      buildUserApiContent: text => text,
      addMessage: role => ({ dataset: {}, isConnected: true, role }),
      appendSessionDisplayMessage: (_sessionId, role, content, options = {}) => {
        const item = { id: `display-${session.display.length + 1}`, role, content, ...options };
        session.display.push(item);
        return item;
      },
      persistSessionDisplay: () => {},
      cloneMessageList: list => list.map(item => ({ ...item })),
      getActiveSession: () => session,
      saveChatHistory: async () => {},
      saveSessionMessages: async () => {},
      replaceSessionMessages: async () => {},
      clearAttachments: () => {},
      clearQuotedMessage: () => {},
      getQuotedMessage: () => null,
      scheduleAutoResize: () => {},
      setSessionBusy: () => {},
      prepareReplacementResponse: () => null,
      pendingFeedbackHtml: text => text,
      hasImageAttachments: () => false,
      updateModeUi: () => {},
      warnMissingModel: () => false,
      updateMessage: () => {},
      showRunError: (_sessionId, error) => errorsShown.push(error),
      updateSessionDisplayItem: () => {},
      getPreviousImageAttachments: async () => [],
      restoreImageAttachmentsFromContext: async () => [],
      restoreUserAttachmentsFromContext: async () => [],
      getConfig: () => ({ baseUrl: 'https://example.test/v1', apiKey: 'test-key', chatModel: 'chat-model' }),
      clearActiveRun: () => {},
      finishSessionTask: () => {},
      resumeSessionJobs: () => {},
      makeClientAgentJobId: () => 'agentjob-cancel-test',
      clearAgentJob: () => {},
      addActiveRunJob: () => {},
      findMessageNodeByDisplayItem: () => null,
      insertMessageNodeAtDisplayPosition: () => {},
      saveSessionsMeta: () => {},
      clearReasoning: () => {},
      clearPendingFeedback: () => {},
      agentWorkflow: {
        runAgent: async options => {
          options.onDurableHandoff?.();
          run.stopped = true;
          run.abortController.abort();
          throw new DOMException('Aborted', 'AbortError');
        },
      },
    });

    await workflow.onSubmit({ preventDefault() {}, submitter: { id: 'sendBtn' } });

    assert.strictEqual(
      events.filter(event => event.type === taskState.TASK_EVENTS.TASK_STOPPED).length,
      1,
      'a cancelled Agent run must publish exactly one stopped terminal state',
    );
    assert.ok(!events.some(event => event.type === taskState.TASK_EVENTS.JOB_COMPLETED_COMMITTED),
      'cancelled work must never commit a completed terminal state');
    assert.ok(!events.some(event => event.type === taskState.TASK_EVENTS.JOB_FAILED
      || event.type === taskState.TASK_EVENTS.TASK_FAILED),
    'a user cancellation must not publish failure terminal states');
    assert.deepStrictEqual(errorsShown, [], 'a user cancellation must not render an error');
    assert.strictEqual(jobWorkflow.loadPendingSubmit(session.id, { storage: globalThis.localStorage }), null);
  } finally {
    restore.reverse().forEach(fn => fn());
  }
}

module.exports = [
  testCancelledAgentRunPublishesOnlyOneStoppedTerminalState,
];
