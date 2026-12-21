'use strict';

const assert = require('assert');
const { JSDOM } = require('jsdom');
const { compactDisplayItems } = require('../../client/app/session-persistence');
const displayHistory = require('../../client/app/display-history-workflow');
const messageRecords = require('../../client/app/message-records');

function testCompactDisplayItemsPreservesOutputStartedAcrossDuplicates() {
  const agentTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在处理你的请求',
    steps: [{ id: 'tool-1', stage: 'execute_capability', status: 'running', summary: '正在查询工单' }],
  };
  const result = compactDisplayItems([
    { id: 'short', role: 'assistant', responseIndex: '1', rawText: '已输出', pending: '1', outputStarted: true, agentTrace },
    { id: 'long', role: 'assistant', responseIndex: '1', rawText: '已输出更多内容', pending: '1' },
  ]);
  assert.strictEqual(result.length, 1);
  assert.strictEqual(result[0].id, 'long', 'the richer duplicate should still win');
  assert.strictEqual(result[0].outputStarted, true,
    'outputStarted must survive identity compaction even when the selected duplicate lacks the field');
  assert.deepStrictEqual(result[0].agentTrace, agentTrace,
    'the live agent trace must survive identity compaction');

  const adjacent = compactDisplayItems([
    { role: 'assistant', responseIndex: '2', rawText: 'same', pending: '1' },
    { role: 'assistant', responseIndex: '2', rawText: 'same', pending: '1', outputStarted: true, agentTrace },
  ]);
  assert.strictEqual(adjacent[0].outputStarted, true,
    'outputStarted must also survive adjacent duplicate merging');
  assert.deepStrictEqual(adjacent[0].agentTrace, agentTrace,
    'the live agent trace must also survive adjacent duplicate merging');
}

function testCompactDisplayItemsKeepsNewestAgentTrace() {
  const staleTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在理解你的需求',
    updatedAt: 100,
    steps: [{ id: 'understand', stage: 'understand', status: 'running', summary: '理解需求' }],
  };
  const currentTrace = {
    ...staleTrace,
    updatedAt: 200,
    steps: [
      { id: 'understand', stage: 'understand', status: 'completed', summary: '理解需求' },
      { id: 'prepare', stage: 'prepare', status: 'running', summary: '准备请求' },
    ],
  };
  const result = compactDisplayItems([
    { id: 'rich-stale', role: 'assistant', responseIndex: '3', rawText: '短', html: '<div>stale</div>', pending: '1', agentTrace: staleTrace },
    { id: 'plain-current', role: 'assistant', responseIndex: '3', rawText: '更完整但较短的显示文本', pending: '1', agentTrace: currentTrace },
  ]);

  assert.strictEqual(result.length, 1);
  assert.strictEqual(result[0].agentTrace.updatedAt, 200,
    'a stale rich DOM projection must not overwrite a newer live agent trace');
  assert.strictEqual(result[0].agentTrace.steps.length, 2);
}

function createDisplayHistoryFixture({ item, node, sessionDisplay = [item], persistSessionDisplay = () => {}, addDisplayItemNode = () => { throw new Error('test expected the cached node to be reused'); } }) {
  const dom = new JSDOM('<!doctype html><main id="messages"></main>');
  const document = dom.window.document;
  const messages = document.getElementById('messages');
  if (node) messages.appendChild(node);
  const session = {
    id: 'session-output-started',
    messages: [],
    display: sessionDisplay,
  };
  const activeJob = item?.jobId
    ? { id: item.jobId, displayItemId: item.id, responseIndex: item.responseIndex }
    : null;
  const workflow = displayHistory.createDisplayHistoryWorkflow({
    state: {
      activeSessionId: session.id,
      sessions: [session],
      disposedSessionIds: new Set(),
      reasoningMode: false,
    },
    document,
    $: id => id === 'messages' ? messages : null,
    getActiveSession: () => session,
    loadImageJob: () => null,
    loadLatestChatJob: () => activeJob,
    loadPendingSubmit: () => null,
    isSessionBusy: () => true,
    getActiveRun: () => ({ stopped: false }),
    isImagePendingDisplayItem: () => false,
    sessionHasCompletedAssistantForResponse: () => false,
    clearChatJob: () => {},
    compactDisplayItems: items => items,
    persistSessionDisplay,
    makeDisplayItemId: () => 'display-generated',
    pendingFeedbackHtml: value => `<div class="pending-feedback">${value}</div>`,
    readMessageMetaText: () => '',
    sanitizeStoredDisplayItem: value => value,
    addDisplayItemNode,
    insertMessageNodeAtDisplayPosition: () => {},
    updateMessage: (target, html, options = {}) => {
      target.innerHTML = String(html || '');
      if (options.rawText !== undefined) target.dataset.rawText = String(options.rawText);
    },
    updateMessageContentLight: (target, text, options = {}) => {
      target.textContent = String(text || '');
      if (options.rawText !== undefined) target.dataset.rawText = String(options.rawText);
    },
    updateReasoning: () => {},
    reconcileMessageActions: () => {},
    addMessage: () => null,
    messageRecords,
    renderUserMessageWithAttachments: () => '',
    downloadAllImagesButtonHtml: '',
  });
  return { dom, session, messages, workflow };
}

function testRestoreClearsStaleOutputStartedOnReusedNode() {
  const dom = new JSDOM('<!doctype html><article class="message assistant"><div class="content"></div></article>');
  const node = dom.window.document.querySelector('.message');
  node.dataset.displayItemId = 'display-reset';
  node.dataset.jobId = 'chatjob-reset';
  node.dataset.responseIndex = '1';
  node.dataset.outputStarted = '1';
  const item = {
    id: 'display-reset',
    role: 'assistant',
    rawText: '正在处理 已等待 2 秒',
    html: '<div class="pending-feedback">正在处理 已等待 2 秒</div>',
    pending: '1',
    jobId: 'chatjob-reset',
    responseIndex: '1',
    outputStarted: false,
  };
  const fixture = createDisplayHistoryFixture({ item, node });
  try {
    fixture.workflow.restorePendingDisplayItems(fixture.session, [item]);
    assert.strictEqual(node.dataset.outputStarted, undefined,
      'restoring a pre-output item must remove a stale output-started marker from the reused DOM node');
  } finally {
    fixture.dom.window.close();
    dom.window.close();
  }
}

function testRestoreWithoutDomNodeDoesNotCrashOnOutputStartedItem() {
  const item = {
    id: 'display-no-node',
    role: 'assistant',
    rawText: 'partial answer',
    pending: '1',
    responseIndex: '',
    outputStarted: true,
  };
  const fixture = createDisplayHistoryFixture({
    item,
    node: null,
    addDisplayItemNode: () => null,
  });
  try {
    assert.doesNotThrow(() => fixture.workflow.restorePendingDisplayItems(fixture.session, [item]),
      'missing DOM projection must not crash while applying outputStarted state');
  } finally {
    fixture.dom.window.close();
  }
}

function testRestoreDropsBlankPendingItemWithoutAResolvableJob() {
  const item = { id: 'display-empty', role: 'assistant', rawText: '', html: '', pending: '1', responseIndex: '1' };
  const fixture = createDisplayHistoryFixture({
    item,
    node: null,
    addDisplayItemNode: () => { throw new Error('a blank pending item must not be rendered'); },
  });
  try {
    fixture.workflow.restorePendingDisplayItems(fixture.session, [item]);
    assert.strictEqual(fixture.session.display.length, 0, 'a blank pending item without a job must be discarded');
  } finally {
    fixture.dom.window.close();
  }
}

function testSaveDisplayHistoryCapturesOutputStartedFromDom() {
  const dom = new JSDOM('<!doctype html><main id="messages"><article class="message assistant"><div class="content">partial answer</div></article></main>');
  const node = dom.window.document.querySelector('.message');
  node.dataset.displayItemId = 'display-dom';
  node.dataset.jobId = 'chatjob-dom';
  node.dataset.responseIndex = '1';
  node.dataset.rawText = 'partial answer';
  node.dataset.outputStarted = '1';
  const item = {
    id: 'display-dom',
    role: 'assistant',
    rawText: 'partial answer',
    pending: '1',
    jobId: 'chatjob-dom',
    responseIndex: '1',
    outputStarted: true,
  };
  let persisted = 0;
  const fixture = createDisplayHistoryFixture({ item, node, persistSessionDisplay: () => { persisted += 1; } });
  // Force the DOM projection to be the source selected by saveDisplayHistory;
  // otherwise the cached __displayItem would mask a missing DOM field.
  node.__displayItem = null;
  try {
    fixture.workflow.saveDisplayHistory();
    assert.strictEqual(fixture.session.display[0].outputStarted, true,
      'DOM checkpoint serialization must retain the output-started phase');
    assert.strictEqual(persisted, 1);
  } finally {
    fixture.dom.window.close();
    dom.window.close();
  }
}


function testSaveDisplayHistoryPersistsOutputStartedOnlyStateChanges() {
  const dom = new JSDOM('<!doctype html><main id="messages"><article class="message assistant"><div class="content">partial answer</div></article></main>');
  const node = dom.window.document.querySelector('.message');
  node.dataset.displayItemId = 'display-dom-toggle';
  node.dataset.jobId = 'chatjob-dom-toggle';
  node.dataset.responseIndex = '1';
  node.dataset.rawText = 'partial answer';
  const item = {
    id: 'display-dom-toggle',
    role: 'assistant',
    rawText: 'partial answer',
    pending: '1',
    jobId: 'chatjob-dom-toggle',
    responseIndex: '1',
    outputStarted: false,
  };
  let persisted = 0;
  const fixture = createDisplayHistoryFixture({ item, node, persistSessionDisplay: () => { persisted += 1; } });
  node.__displayItem = null;
  try {
    fixture.workflow.saveDisplayHistory();
    node.dataset.outputStarted = '1';
    fixture.workflow.saveDisplayHistory();
    assert.strictEqual(fixture.session.display[0].outputStarted, true,
      'a DOM-only output phase transition must update the persisted display item');
    assert.strictEqual(persisted, 2,
      'the display snapshot key must include outputStarted so a phase-only change is not skipped');
  } finally {
    fixture.dom.window.close();
    dom.window.close();
  }
}

function testSaveDisplayHistoryPersistsAgentTraceOnlyStateChanges() {
  const dom = new JSDOM('<!doctype html><main id="messages"><article class="message assistant"><div class="bubble"><div class="content">working</div></div></article></main>');
  const node = dom.window.document.querySelector('.message');
  node.dataset.displayItemId = 'display-agent-trace';
  node.dataset.jobId = 'agentjob-trace';
  node.dataset.responseIndex = '1';
  node.dataset.rawText = 'working';
  const item = {
    id: 'display-agent-trace',
    role: 'assistant',
    rawText: 'working',
    html: '<div class="intent-reasoning-trace">step</div>',
    pending: '1',
    jobId: 'agentjob-trace',
    responseIndex: '1',
    agentTrace: { status: 'running', updatedAt: 100, steps: [{ id: 'a', stage: 'understand', status: 'running', summary: 'a' }] },
  };
  let persisted = 0;
  const fixture = createDisplayHistoryFixture({ item, node, persistSessionDisplay: () => { persisted += 1; } });
  try {
    fixture.workflow.saveDisplayHistory();
    fixture.session.display[0].agentTrace = { status: 'running', updatedAt: 200, steps: [{ id: 'a', stage: 'understand', status: 'completed', summary: 'a' }, { id: 'b', stage: 'prepare', status: 'running', summary: 'b' }] };
    fixture.workflow.saveDisplayHistory();
    assert.strictEqual(persisted, 2, 'trace-only progress changes must persist');
    assert.strictEqual(fixture.session.display[0].agentTrace.updatedAt, 200);
  } finally {
    fixture.dom.window.close();
    dom.window.close();
  }
}

module.exports = [
  testRestoreWithoutDomNodeDoesNotCrashOnOutputStartedItem,
  testCompactDisplayItemsPreservesOutputStartedAcrossDuplicates,
  testCompactDisplayItemsKeepsNewestAgentTrace,
  testRestoreClearsStaleOutputStartedOnReusedNode,
  testRestoreDropsBlankPendingItemWithoutAResolvableJob,
  testSaveDisplayHistoryCapturesOutputStartedFromDom,
  testSaveDisplayHistoryPersistsOutputStartedOnlyStateChanges,
  testSaveDisplayHistoryPersistsAgentTraceOnlyStateChanges,
];
