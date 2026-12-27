'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');
const displayHistory = require('../../client/app/display-history-workflow');
const formatting = require('../../client/app/formatting');

function testReasoningOnlyPendingItemRestoresAfterRefresh() {
  const dom = new JSDOM('<!doctype html><div id="messages"></div>');
  const document = dom.window.document;
  const session = { id: 'session-reasoning-refresh', messages: [], display: [] };
  const item = {
    id: 'display-reasoning-refresh',
    role: 'assistant',
    rawText: '',
    html: '',
    reasoningText: 'provider reasoning',
    keepReasoning: true,
    pending: '1',
    jobId: 'chatjob-refresh1',
    responseIndex: '1',
  };
  const activeChatJob = { id: item.jobId, displayItemId: item.id, responseIndex: item.responseIndex };
  const reasoningUpdates = [];
  const workflow = displayHistory.createDisplayHistoryWorkflow({
    state: { activeSessionId: session.id, sessions: [session], disposedSessionIds: new Set(), reasoningMode: false },
    $: id => document.getElementById(id),
    getActiveSession: () => session,
    makeDisplayItemId: () => 'display-created',
    persistSessionDisplay: () => {},
    loadImageJob: () => null,
    loadLatestChatJob: () => activeChatJob,
    loadPendingSubmit: () => null,
    isImagePendingDisplayItem: () => false,
    addDisplayItemNode: value => {
      const node = document.createElement('article');
      node.className = 'message assistant';
      node.dataset.displayItemId = value.id;
      node.dataset.responseIndex = value.responseIndex;
      document.getElementById('messages').appendChild(node);
      return node;
    },
    insertMessageNodeAtDisplayPosition: () => {},
    addMessage: () => null,
    updateMessage: () => {},
    updateMessageContentLight: () => {},
    updateReasoning: (node, text, options = {}) => reasoningUpdates.push({ node, text, options }),
    reconcileMessageActions: () => {},
    pendingFeedbackHtml: value => '<div class="pending-feedback">' + value + '</div>',
    isChatStatusText: () => false,
    isSessionBusy: () => true,
    getActiveRun: () => null,
    readMessageMetaText: () => '',
    sessionHasCompletedAssistantForResponse: () => false,
    clearChatJob: () => {},
    sanitizeStoredDisplayItem: value => value,
    compactDisplayItems: items => items,
    messageRecords: {},
    renderUserMessageWithAttachments: () => '',
    downloadAllImagesButtonHtml: '',
  });

  workflow.restorePendingDisplayItems(session, [item]);

  assert.strictEqual(reasoningUpdates.length, 1, 'a reasoning-only pending item must restore its thought content after refresh');
  assert.strictEqual(reasoningUpdates[0].text, 'provider reasoning');
  assert.strictEqual(reasoningUpdates[0].options.done, false);
  assert.strictEqual(reasoningUpdates[0].options.forceDisplay, true,
    'restored provider reasoning must not be hidden by the current thinking-mode setting');
  assert.strictEqual(session.display[0].jobId, item.jobId, 'the durable chat job must remain bound to the restored pending item');
  dom.window.close();
}

function testAppReasoningWrapperAllowsProviderReturnedThinkingWhenModeIsOff() {
  const app = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');
  const start = app.indexOf('function updateReasoning');
  const end = app.indexOf('function finishReasoning', start);
  assert.ok(start >= 0 && end > start, 'the app reasoning wrapper must exist');
  const source = app.slice(start, end).trim();
  const updates = [];
  const removals = [];
  const context = {
    state: { reasoningMode: false },
    forceRemoveReasoning: node => removals.push(node),
    getReasoningWorkflow: () => ({
      updateReasoning: (...args) => updates.push(args),
    }),
  };
  vm.runInNewContext(source + "; updateReasoning('message-node', 'provider reasoning', { forceDisplay: true });", context);
  assert.strictEqual(removals.length, 0, 'the outer app wrapper must not remove provider reasoning when thinking mode is off');
  assert.strictEqual(updates.length, 1, 'forceDisplay must pass through to the reasoning renderer');
}

function testReasoningOnlyRestoreRemovesStaleWaitingStatus() {
  const dom = new JSDOM('<!doctype html><div id=messages></div>');
  const document = dom.window.document;
  const session = { id: 'session-reasoning-waiting', messages: [], display: [] };
  const waitText = '正在处理 已等待 18 秒';
  const item = {
    id: 'display-reasoning-waiting',
    role: 'assistant',
    rawText: '',
    html: '<div class=pending-feedback>' + waitText + '</div>',
    reasoningText: 'provider reasoning in progress',
    keepReasoning: true,
    pending: '1',
    jobId: 'chatjob-reasoning-waiting',
    responseIndex: '1',
  };
  const activeChatJob = { id: item.jobId, displayItemId: item.id, responseIndex: item.responseIndex };
  const reasoningUpdates = [];
  const workflow = displayHistory.createDisplayHistoryWorkflow({
    state: { activeSessionId: session.id, sessions: [session], disposedSessionIds: new Set(), reasoningMode: true },
    $: id => document.getElementById(id),
    getActiveSession: () => session,
    makeDisplayItemId: () => 'display-created',
    persistSessionDisplay: () => {},
    loadImageJob: () => null,
    loadLatestChatJob: () => activeChatJob,
    loadPendingSubmit: () => null,
    isImagePendingDisplayItem: () => false,
    addDisplayItemNode: value => {
      const node = document.createElement('article');
      node.className = 'message assistant';
      node.dataset.displayItemId = value.id;
      node.dataset.responseIndex = value.responseIndex;
      node.innerHTML = '<div class=bubble><div class=content>' + value.html + '</div></div>';
      document.getElementById('messages').appendChild(node);
      return node;
    },
    insertMessageNodeAtDisplayPosition: () => {},
    addMessage: () => null,
    updateMessage: (node, html) => {
      node.querySelector('.content').innerHTML = String(html || '');
    },
    updateMessageContentLight: (node, text) => {
      node.querySelector('.content').textContent = String(text || '');
    },
    updateReasoning: (node, text, options = {}) => {
      reasoningUpdates.push({ node, text, options });
      const panel = document.createElement('section');
      panel.className = 'reasoning-panel reasoning-live-panel';
      panel.innerHTML = '<div class=reasoning-content>' + text + '</div>';
      node.querySelector('.bubble').prepend(panel);
    },
    reconcileMessageActions: () => {},
    pendingFeedbackHtml: value => '<div class=pending-feedback>' + value + '</div>',
    isChatStatusText: value => /^正在处理/.test(String(value || '')),
    isSessionBusy: () => true,
    getActiveRun: () => null,
    readMessageMetaText: () => '',
    sessionHasCompletedAssistantForResponse: () => false,
    clearChatJob: () => {},
    sanitizeStoredDisplayItem: value => value,
    compactDisplayItems: items => items,
    messageRecords: {},
    renderUserMessageWithAttachments: () => '',
    downloadAllImagesButtonHtml: '',
  });

  workflow.restorePendingDisplayItems(session, [item]);

  const node = document.getElementById('messages').querySelector('.message.assistant');
  assert.ok(node.querySelector('.reasoning-panel'), 'streaming reasoning must be restored');
  assert.strictEqual(node.querySelector('.pending-feedback'), null,
    'a restored reasoning stream must not keep the stale elapsed-waiting status');
  assert.strictEqual(node.dataset.pendingFeedback, undefined,
    'an output-started pending item must not be marked as waiting again');
  assert.strictEqual(item.html, '', 'stale waiting HTML must be removed from the recoverable display item');
  assert.strictEqual(item.outputStarted, true,
    'reasoning-only snapshots must recover to the output phase even when legacy snapshots omitted outputStarted');
  assert.strictEqual(reasoningUpdates.length, 1);
  dom.window.close();
}

function testAgentTraceRestoresWithReasoningAfterSessionSwitch() {
  const dom = new JSDOM('<!doctype html><div id="messages"></div>');
  const document = dom.window.document;
  const session = { id: 'session-agent-switch', messages: [], display: [] };
  const item = {
    id: 'display-agent-switch',
    role: 'assistant',
    rawText: '',
    html: '',
    reasoningText: '正在检查相关单据',
    keepReasoning: true,
    pending: '1',
    jobId: 'agentjob-switch',
    responseIndex: '1',
    agentTrace: {
      schema_version: 'agent_trace.v1',
      status: 'running',
      title: '正在处理你的请求',
      steps: [{ id: 'tool-1', stage: 'execute_capability', status: 'running', capability: 'mcp', summary: '正在查询工单' }],
    },
  };
  const workflow = displayHistory.createDisplayHistoryWorkflow({
    state: { activeSessionId: session.id, sessions: [session], disposedSessionIds: new Set(), reasoningMode: true },
    $: id => document.getElementById(id),
    getActiveSession: () => session,
    makeDisplayItemId: () => 'display-created',
    persistSessionDisplay: () => {},
    loadImageJob: () => null,
    loadLatestChatJob: () => null,
    loadAgentJob: () => ({ id: item.jobId, kind: 'agent', displayItemId: item.id, responseIndex: item.responseIndex }),
    loadPendingSubmit: () => null,
    isImagePendingDisplayItem: () => false,
    addDisplayItemNode: value => {
      const node = document.createElement('article');
      node.className = 'message assistant';
      node.dataset.displayItemId = value.id;
      node.dataset.responseIndex = value.responseIndex;
      node.innerHTML = '<div class="bubble"><div class="content"></div></div>';
      document.getElementById('messages').appendChild(node);
      return node;
    },
    insertMessageNodeAtDisplayPosition: () => {},
    addMessage: () => null,
    updateMessage: (node, html, options = {}) => {
      node.querySelector('.content').innerHTML = String(html || '');
      node.dataset.rawText = options.rawText || '';
    },
    updateMessageContentLight: (node, value, options = {}) => {
      node.querySelector('.content').textContent = String(value || '');
      node.dataset.rawText = options.rawText || '';
    },
    updateReasoning: (node, value) => {
      const panel = document.createElement('section');
      panel.className = 'reasoning-panel';
      panel.textContent = value;
      node.querySelector('.bubble').prepend(panel);
    },
    dismissIntentReasoningTrace: node => {
      node.querySelector('.intent-reasoning-trace')?.remove();
      return true;
    },
    reconcileMessageActions: () => {},
    pendingFeedbackHtml: value => '<div class="pending-feedback">' + value + '</div>',
    isChatStatusText: () => false,
    isSessionBusy: () => true,
    getActiveRun: () => ({ stopped: false, jobIds: new Set(['agent:' + item.jobId]) }),
    readMessageMetaText: () => '',
    sessionHasCompletedAssistantForResponse: () => false,
    clearChatJob: () => {},
    sanitizeStoredDisplayItem: value => value,
    compactDisplayItems: items => items,
    messageRecords: {},
    renderUserMessageWithAttachments: () => '',
    downloadAllImagesButtonHtml: '',
  });

  workflow.restorePendingDisplayItems(session, [item]);

  const node = document.getElementById('messages').querySelector('.message.assistant');
  assert.ok(node.querySelector('.agent-live-trace'), 'an active agent tool trace must be restored after session switching');
  assert.ok(node.querySelector('.intent-reasoning-trace'), 'the restored trace must retain its structured waiting panel');
  assert.ok(node.querySelector('.reasoning-panel'), 'restored reasoning content must remain visible beside the trace');
  dom.window.close();
}

function testCompletedAnswerDoesNotRestoreStaleAgentTrace() {
  const dom = new JSDOM('<!doctype html><div id=messages></div>');
  const document = dom.window.document;
  const session = { id: 'session-agent-answer', messages: [], display: [] };
  const item = {
    id: 'display-agent-answer',
    role: 'assistant',
    rawText: '\u6700\u7ec8\u56de\u7b54\u5df2\u7ecf\u5b8c\u6210',
    html: '<p>\u6700\u7ec8\u56de\u7b54\u5df2\u7ecf\u5b8c\u6210</p>',
    pending: '1',
    jobId: 'agentjob-answer',
    responseIndex: '1',
    agentTrace: {
      schema_version: 'agent_trace.v1',
      status: 'running',
      title: '\u6b63\u5728\u5904\u7406\u4f60\u7684\u8bf7\u6c42',
      steps: [{ id: 'tool-1', stage: 'execute_capability', status: 'done', capability: 'mcp', summary: '\u67e5\u8be2\u5b8c\u6210' }],
    },
  };
  const workflow = displayHistory.createDisplayHistoryWorkflow({
    state: { activeSessionId: session.id, sessions: [session], disposedSessionIds: new Set(), reasoningMode: true },
    $: id => document.getElementById(id),
    getActiveSession: () => session,
    makeDisplayItemId: () => 'display-created',
    persistSessionDisplay: () => {},
    loadImageJob: () => null,
    loadLatestChatJob: () => null,
    loadAgentJob: () => ({ id: item.jobId, kind: 'agent', displayItemId: item.id, responseIndex: item.responseIndex }),
    loadPendingSubmit: () => null,
    isImagePendingDisplayItem: () => false,
    addDisplayItemNode: value => {
      const node = document.createElement('article');
      node.className = 'message assistant';
      node.dataset.displayItemId = value.id;
      node.dataset.responseIndex = value.responseIndex;
      node.innerHTML = '<div class=bubble><div class=content></div></div>';
      document.getElementById('messages').appendChild(node);
      return node;
    },
    insertMessageNodeAtDisplayPosition: () => {},
    addMessage: () => null,
    updateMessage: (node, html, options = {}) => {
      node.querySelector('.content').innerHTML = String(html || '');
      node.dataset.rawText = options.rawText || '';
    },
    updateMessageContentLight: (node, value, options = {}) => {
      node.querySelector('.content').textContent = String(value || '');
      node.dataset.rawText = options.rawText || '';
    },
    updateReasoning: () => {},
    dismissIntentReasoningTrace: node => {
      node.querySelector('.intent-reasoning-trace')?.remove();
      return true;
    },
    reconcileMessageActions: () => {},
    pendingFeedbackHtml: value => '<div class=pending-feedback>' + value + '</div>',
    isChatStatusText: formatting.isChatStatusText,
    isSessionBusy: () => true,
    getActiveRun: () => ({ stopped: false, jobIds: new Set(['agent:' + item.jobId]) }),
    readMessageMetaText: () => '',
    sessionHasCompletedAssistantForResponse: () => false,
    clearChatJob: () => {},
    sanitizeStoredDisplayItem: value => value,
    compactDisplayItems: items => items,
    messageRecords: {},
    renderUserMessageWithAttachments: () => '',
    downloadAllImagesButtonHtml: '',
  });

  workflow.restorePendingDisplayItems(session, [item]);

  const node = document.getElementById('messages').querySelector('.message.assistant');
  assert.strictEqual(node.querySelector('.agent-live-trace'), null,
    'a completed answer must not resurrect an old running agent trace after session switching');
  dom.window.close();
}

function testPendingAgentTraceRestoresOnceAtTheLatestStep() {
  const dom = new JSDOM('<!doctype html><div id=messages></div>');
  const document = dom.window.document;
  const session = { id: 'session-agent-latest-trace', messages: [], display: [] };
  const staleTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在理解你的需求',
    updatedAt: 100,
    steps: [{ id: 'understand', stage: 'understand', status: 'completed', summary: '理解需求' }],
  };
  const currentTrace = {
    ...staleTrace,
    updatedAt: 200,
    steps: [
      ...staleTrace.steps,
      { id: 'prepare', stage: 'prepare', status: 'running', summary: '准备请求' },
    ],
  };
  const item = {
    id: 'display-agent-latest-trace',
    role: 'assistant',
    rawText: '正在处理你的请求 已等待 999 秒',
    html: formatting.pendingFeedbackHtml('正在处理你的请求') + formatting.intentReasoningHtml(staleTrace).html,
    pending: '1',
    jobId: 'agentjob-latest-trace',
    responseIndex: '1',
    outputStarted: false,
    agentTrace: staleTrace,
  };
  const workflow = displayHistory.createDisplayHistoryWorkflow({
    state: { activeSessionId: session.id, sessions: [session], disposedSessionIds: new Set(), reasoningMode: false },
    $: id => document.getElementById(id),
    getActiveSession: () => session,
    makeDisplayItemId: () => 'display-created',
    persistSessionDisplay: () => {},
    loadImageJob: () => null,
    loadLatestChatJob: () => null,
    loadAgentJob: () => ({
      id: item.jobId,
      kind: 'agent',
      displayItemId: item.id,
      responseIndex: item.responseIndex,
      startedAt: Date.now() - 1000,
      agentTrace: currentTrace,
    }),
    loadPendingSubmit: () => null,
    isImagePendingDisplayItem: () => false,
    addDisplayItemNode: value => {
      const node = document.createElement('article');
      node.className = 'message assistant';
      node.dataset.displayItemId = value.id;
      node.dataset.responseIndex = value.responseIndex;
      node.innerHTML = '<div class=bubble><div class=content></div></div>';
      node.querySelector('.content').innerHTML = String(value.html || '');
      document.getElementById('messages').appendChild(node);
      return node;
    },
    insertMessageNodeAtDisplayPosition: () => {},
    addMessage: () => null,
    updateMessage: (node, html, options = {}) => {
      node.querySelector('.content').innerHTML = String(html || '');
      node.dataset.rawText = options.rawText || '';
    },
    updateMessageContentLight: (node, value, options = {}) => {
      node.querySelector('.content').textContent = String(value || '');
      node.dataset.rawText = options.rawText || '';
    },
    updateReasoning: () => {},
    dismissIntentReasoningTrace: node => {
      node.querySelectorAll('.intent-reasoning-trace').forEach(trace => trace.remove());
      return true;
    },
    reconcileMessageActions: () => {},
    pendingFeedbackHtml: value => '<div class=pending-feedback>' + value + '</div>',
    isChatStatusText: formatting.isChatStatusText,
    isSessionBusy: () => true,
    getActiveRun: () => ({ stopped: false, jobIds: new Set(['agent:' + item.jobId]) }),
    readMessageMetaText: () => '',
    sessionHasCompletedAssistantForResponse: () => false,
    clearChatJob: () => {},
    sanitizeStoredDisplayItem: value => value,
    compactDisplayItems: items => items,
    messageRecords: {},
    renderUserMessageWithAttachments: () => '',
    downloadAllImagesButtonHtml: '',
  });

  workflow.restorePendingDisplayItems(session, [item]);

  const node = document.getElementById('messages').querySelector('.message.assistant');
  const traces = [...node.querySelectorAll('.intent-reasoning-trace')];
  assert.strictEqual(traces.length, 1, 'session switching must render exactly one progress panel');
  assert.strictEqual(traces[0].dataset.stepCount, '2',
    'session switching must restore the latest trace instead of the stale first-step HTML');
  assert.strictEqual(node.querySelector('.pending-feedback'), null,
    'an active agent trace must replace the stale waiting line');
  assert.strictEqual(node.dataset.pendingFeedback, undefined,
    'the restored node must not remain marked as a pending-feedback surface');
  dom.window.close();
}

function testCheckpointAgentRestoreClearsWaitingStatusFromBody() {
  const dom = new JSDOM('<!doctype html><div id=messages></div>');
  const document = dom.window.document;
  const readingText = '\u6b63\u5728\u8bfb\u53d6\u5f53\u524d\u5bf9\u8bdd\u4e0a\u4e0b\u6587';
  const waitingText = '\u6b63\u5728\u5904\u7406\u4f60\u7684\u8bf7\u6c42';
  const progressText = '\u6b63\u5728\u7406\u89e3\u9700\u6c42';
  const trace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: waitingText,
    progressText,
    updatedAt: 200,
    steps: [],
  };

  function restore(rawText, activeAgentJob) {
    const session = { id: 'session-agent-status', messages: [], display: [] };
    const item = {
      id: 'display-agent-status',
      role: 'assistant',
      rawText,
      html: '',
      pending: '1',
      jobId: 'agentjob-status',
      responseIndex: '1',
      outputStarted: false,
      agentTrace: trace,
    };
    session.display.push(item);
    const workflow = displayHistory.createDisplayHistoryWorkflow({
      state: { activeSessionId: session.id, sessions: [session], disposedSessionIds: new Set(), reasoningMode: false },
      $: id => document.getElementById(id),
      getActiveSession: () => session,
      makeDisplayItemId: () => 'display-created',
      persistSessionDisplay: () => {},
      loadImageJob: () => null,
      loadLatestChatJob: () => null,
      loadAgentJob: () => activeAgentJob,
      loadPendingSubmit: () => null,
      isImagePendingDisplayItem: () => false,
      addDisplayItemNode: value => {
        const node = document.createElement('article');
        node.className = 'message assistant';
        node.innerHTML = '<div class=bubble><div class=content></div></div>';
        node.dataset.displayItemId = value.id;
        node.dataset.responseIndex = value.responseIndex;
        const content = node.querySelector('.content');
        if (value.html) content.innerHTML = String(value.html);
        else if (value.rawText) content.textContent = String(value.rawText);
        document.getElementById('messages').appendChild(node);
        return node;
      },
      insertMessageNodeAtDisplayPosition: () => {},
      addMessage: () => null,
      updateMessage: (node, html, options = {}) => {
        node.querySelector('.content').innerHTML = String(html || '');
        node.dataset.rawText = options.rawText || '';
      },
      updateMessageContentLight: (node, value, options = {}) => {
        node.querySelector('.content').textContent = String(value || '');
        node.dataset.rawText = options.rawText || '';
      },
      updateReasoning: () => {},
      dismissIntentReasoningTrace: node => {
        node.querySelectorAll('.intent-reasoning-trace').forEach(trace => trace.remove());
        return true;
      },
      reconcileMessageActions: () => {},
      pendingFeedbackHtml: value => '<div class=pending-feedback>' + value + '</div>',
      isChatStatusText: formatting.isChatStatusText,
      isSessionBusy: () => true,
      getActiveRun: () => ({ stopped: false, jobIds: new Set(['agent:agentjob-status']) }),
      readMessageMetaText: () => '',
      sessionHasCompletedAssistantForResponse: () => false,
      clearChatJob: () => {},
      sanitizeStoredDisplayItem: value => value,
      compactDisplayItems: items => items,
      messageRecords: {},
      renderUserMessageWithAttachments: () => '',
      downloadAllImagesButtonHtml: '',
    });
    workflow.restorePendingDisplayItems(session, [item]);
    return document.getElementById('messages').querySelector('.message.assistant');
  }

  const waitingNode = restore(waitingText, {
    id: 'agentjob-status',
    kind: 'agent',
    displayItemId: 'display-agent-status',
    responseIndex: '1',
    agentTrace: trace,
  });
  assert.strictEqual(waitingNode.querySelector('.content').textContent.trim(), '',
    'a checkpoint restore with a live trace must not leave waiting text in the answer body');
  assert.ok(waitingNode.querySelector('.agent-live-trace .intent-reasoning-trace'),
    'the live trace must remain visible');

  document.getElementById('messages').replaceChildren();
  const readingNode = restore(readingText, null);
  assert.strictEqual(readingNode.querySelector('.content').textContent.trim(), '',
    'an early context-reading status must not remain in the answer body when a live trace is restored');
  assert.ok(readingNode.querySelector('.agent-live-trace .intent-reasoning-trace'),
    'the live trace must remain visible for a display-only recovery');
  dom.window.close();
}

module.exports = [
  testReasoningOnlyPendingItemRestoresAfterRefresh,
  testAppReasoningWrapperAllowsProviderReturnedThinkingWhenModeIsOff,
  testReasoningOnlyRestoreRemovesStaleWaitingStatus,
  testAgentTraceRestoresWithReasoningAfterSessionSwitch,
  testCompletedAnswerDoesNotRestoreStaleAgentTrace,
  testPendingAgentTraceRestoresOnceAtTheLatestStep,
  testCheckpointAgentRestoreClearsWaitingStatusFromBody,
];
