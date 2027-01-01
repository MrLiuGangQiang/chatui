'use strict';

const assert = require('assert');
const displayHistory = require('../../client/app/display-history-workflow');
const formatting = require('../../client/app/formatting');
const messageRecords = require('../../client/app/message-records');
const jobWorkflow = require('../../client/app/job-workflow');
const sessionPersistence = require('../../client/app/session-persistence');

function makeDisplayFixture({ item, node, activeAgentJob, pendingItems = null, run = { stopped: false }, completedForResponse = false }) {
  const session = {
    id: 'session-agent-display',
    messages: [{ id: 'user-1', role: 'user', content: '请处理', rawText: '请处理', messageIndex: '0' }],
    display: item ? [item] : [],
  };
  const state = {
    activeSessionId: session.id,
    sessions: [session],
    disposedSessionIds: new Set(),
    reasoningMode: false,
  };
  const calls = { added: 0, updated: [], persisted: 0, cleared: [], scrolled: [] };
  const nodeList = node ? [node] : [];
  const workflow = displayHistory.createDisplayHistoryWorkflow({
    state,
    document: { getElementById: () => null },
    $: id => id === 'messages' ? { querySelectorAll: selector => selector === '.message' ? nodeList : [] } : null,
    getActiveSession: () => session,
    loadImageJob: () => null,
    loadLatestChatJob: () => null,
    loadAgentJob: () => activeAgentJob,
    loadPendingSubmit: () => null,
    isSessionBusy: () => true,
    getActiveRun: () => run,
    isImagePendingDisplayItem: () => false,
    isChatStatusText: formatting.isChatStatusText,
    sessionHasCompletedAssistantForResponse: () => completedForResponse,
    clearChatJob: id => calls.cleared.push(id),
    compactDisplayItems: items => items,
    persistSessionDisplay: () => { calls.persisted += 1; },
    pendingFeedbackHtml: formatting.pendingFeedbackHtml,
    scrollIntentReasoningToCurrent: target => {
      calls.scrolled.push(target);
      return true;
    },
    makeDisplayItemId: () => 'display-generated',
    sanitizeStoredDisplayItem: value => value,
    addDisplayItemNode: newItem => {
      calls.added += 1;
      const created = node || { dataset: {}, querySelectorAll: () => [] };
      created.__displayItem = newItem;
      if (!nodeList.includes(created)) nodeList.push(created);
      return created;
    },
    insertMessageNodeAtDisplayPosition: () => {},
    updateMessage: (target, html, options = {}) => {
      calls.updated.push({ target, html, options });
      target.dataset.rawText = options.rawText || '';
    },
    updateMessageContentLight: (target, value, options = {}) => {
      calls.updated.push({ target, value, options });
      target.dataset.rawText = options.rawText || '';
    },
    updateReasoning: (target, value, options) => { calls.reasoning = { target, value, options }; },
    dismissIntentReasoningTrace: target => {
      target.querySelector?.('.intent-reasoning-trace')?.remove();
      return true;
    },
    reconcileMessageActions: () => {},
    readMessageMetaText: () => '',
    addMessage: () => null,
    messageRecords,
    renderMarkdown: value => `<p class="agent-md">${formatting.escapeHtml(value)}</p>`,
    renderUserMessageWithAttachments: value => value,
    downloadAllImagesButtonHtml: '',
    imageResultRenderer: images => `<figure class="generated">${images.map(image => `<img src="${image.src}">`).join('')}</figure>`,
  });
  return { session, state, calls, workflow };
}

function testAgentPendingProjectionPreservesReasoningPhaseAcrossSwitches() {
  for (const done of [true, false]) {
    const item = {
      id: 'display-thinking', jobId: 'agentjob-thinking', role: 'assistant', pending: '1',
      rawText: '', reasoningText: '构思画面', keepReasoning: true, agentReasoningDone: done,
      agentTrace: { status: 'running', steps: [{ id: 'image', stage: 'execute_capability', status: 'completed' }] },
    };
    const node = { dataset: { displayItemId: item.id }, querySelectorAll: () => [] };
    const fixture = makeDisplayFixture({ item, node, activeAgentJob: { id: item.jobId, displayItemId: item.id } });
    fixture.workflow.restorePendingDisplayItems(fixture.session, [item]);
    const options = fixture.calls.reasoning.options;
    assert.strictEqual(options.done, done, 'restoring a pending job must not restart completed thinking');
    if (done) assert.strictEqual(options.allowPendingDone, true);
  }
}

function testReturningToRunningAgentShowsPersistedImagesBeforeNextBatch() {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM(`<article class='message assistant'><div class='bubble'><div class='content'></div></div></article>`);
  try {
    const node = dom.window.document.querySelector('article');
    const item = { id: 'return-images', role: 'assistant', pending: '1', responseIndex: '1', jobId: 'agentjob-return-images', rawText: '正在处理你的请求' };
    node.dataset.displayItemId = item.id;
    node.dataset.rawText = item.rawText;
    const activeAgentJob = {
      id: item.jobId, displayItemId: item.id, responseIndex: 1,
      images: [{ src: 'indexeddb://poster-1', artifactId: 'art_img_1', mime: 'image/png' }],
      agentTrace: { status: 'running', steps: [{
        id: 'img', stage: 'execute_capability', capability: 'image', status: 'running',
        requestedCount: 4, requestedTotal: 16, taskLimit: 16, label: '生成图片（本次 4 张）',
      }] },
    };
    const fixture = makeDisplayFixture({ item, node, activeAgentJob });
    fixture.workflow.restorePendingDisplayItems(fixture.session, [item]);
    assert.match(fixture.calls.updated.at(-1)?.html || '', /indexeddb:\/\/poster-1/);
    assert.match(node.querySelector('.intent-reasoning-title')?.textContent || '', /1\/16/);
    assert.strictEqual(item.pending, '1');
  } finally {
    dom.window.close();
  }
}

function testAgentPendingProjectionUsesSafeStatusAndKeepsTrace() {
  const traceHtml = '<details class="intent-reasoning-trace" open><summary>正在处理你的请求</summary></details>';
  const item = {
    id: 'display-agent',
    role: 'assistant',
    rawText: '正在处理你的请求',
    html: traceHtml,
    pending: '1',
    responseIndex: '1',
    jobId: 'agentjob-display',
    outputStarted: false,
  };
  const node = {
    dataset: {
      displayItemId: item.id,
      jobId: item.jobId,
      responseIndex: item.responseIndex,
      rawText: item.rawText,
    },
    querySelectorAll: () => [],
  };
  const fixture = makeDisplayFixture({
    item,
    node,
    activeAgentJob: {
      id: 'agentjob-display',
      displayItemId: item.id,
      responseIndex: '1',
      startedAt: Date.now() - 4000,
    },
  });

  fixture.workflow.restorePendingDisplayItems(fixture.session, [item]);

  assert.strictEqual(fixture.session.display.length, 1);
  assert.strictEqual(item.jobId, 'agentjob-display');
  assert.strictEqual(item.rawText, '正在处理你的请求');
  assert.strictEqual(item.html, traceHtml);
  assert.strictEqual(node.dataset.streamKind, 'chat');
  assert.strictEqual(node.dataset.outputStarted, undefined);
  assert.ok(!fixture.calls.updated.some(call => String(call.value || call.html || '').includes('已等待')));
  assert.ok(fixture.calls.scrolled.includes(node), 'restored pending traces must reveal the current step');
}

function testLiveAgentRunKeepsPendingProjectionWhenCompletionHeuristicIsStale() {
  const item = {
    id: 'display-agent-live',
    role: 'assistant',
    rawText: '正在处理你的请求',
    html: '',
    reasoningText: '',
    keepReasoning: false,
    pending: '1',
    responseIndex: '1',
    jobId: 'agentjob-live',
    outputStarted: false,
  };
  const fixture = makeDisplayFixture({
    item,
    activeAgentJob: null,
    run: { stopped: false, jobIds: new Set(['agent:agentjob-live']) },
    completedForResponse: true,
    pendingItems: [item],
  });

  fixture.workflow.restorePendingDisplayItems(fixture.session, [item]);

  assert.strictEqual(
    fixture.session.display.length,
    1,
    'an active run must retain its owned pending projection even when a stale completion heuristic says the response is complete',
  );
  assert.strictEqual(fixture.session.display[0].jobId, item.jobId, 'the live run identity must remain bound to the pending projection');
}

function testAgentPendingProjectionStartsWithSafeWaitingStatus() {
  const activeAgentJob = {
    id: 'agentjob-new',
    displayItemId: 'display-new',
    responseIndex: '1',
    startedAt: Date.now() - 3000,
  };
  const fixture = makeDisplayFixture({ item: null, node: null, activeAgentJob });

  fixture.workflow.restorePendingDisplayItems(fixture.session, []);

  assert.strictEqual(fixture.session.display.length, 1);
  const projected = fixture.session.display[0];
  assert.strictEqual(projected.jobId, 'agentjob-new');
  assert.strictEqual(projected.rawText, '正在处理你的请求');
  assert.match(String(projected.html), /pending-feedback/);
  assert.ok(!String(projected.rawText).includes('已等待'));
  assert.strictEqual(fixture.calls.added, 1);
}

function testAgentTextRendersBeforePersistedImageResult() {
  const imageContext = JSON.stringify({
    mode: 'image',
    prompt: '生成一张产品图',
    referenceId: 'imgref_from_agent',
    images: [{ src: 'indexeddb://agent-image-1', filename: 'agent.png', referenceId: 'imgref_from_agent' }],
  });
  let rendered = null;
  const session = { id: 'session-render', messages: [], display: [] };
  const workflow = displayHistory.createDisplayHistoryWorkflow({
    state: { activeSessionId: session.id, sessions: [session], reasoningMode: false },
    document: { getElementById: () => null },
    $: () => ({ querySelectorAll: () => [] }),
    getActiveSession: () => session,
    loadImageJob: () => null,
    loadLatestChatJob: () => null,
    loadAgentJob: () => null,
    compactDisplayItems: items => items,
    persistSessionDisplay: () => {},
    pendingFeedbackHtml: formatting.pendingFeedbackHtml,
    makeDisplayItemId: () => 'display-id',
    messageRecords,
    renderMarkdown: value => `<p class="agent-md">${formatting.escapeHtml(value)}</p>`,
    imageResultRenderer: images => `<figure class="generated">${images.map(image => `<img src="${image.src}">`).join('')}</figure>`,
    addMessage: (role, html, options) => {
      rendered = { role, html, options };
      return { dataset: {}, isConnected: false };
    },
    updateReasoning: () => {},
    sanitizeStoredDisplayItem: value => value,
    displayItemHasRichMedia: item => /<(?:img|figure)/i.test(String(item?.html || item || '')),
    renderUserMessageWithAttachments: value => value,
    downloadAllImagesButtonHtml: '',
    insertMessageNodeAtDisplayPosition: () => {},
  });

  const message = {
    id: 'assistant-agent-image',
    role: 'assistant',
    agentText: '已根据要求生成图片。',
    content: '已根据要求生成图片。',
    rawText: '已根据要求生成图片。',
    responseIndex: '1',
    imageContext,
    displayItemId: 'display-agent-image',
  };
  workflow.renderMessageFromCanonical(session, message, 1);

  assert.ok(rendered);
  assert.ok(rendered.html.includes('<p class="agent-md">已根据要求生成图片。</p>'));
  assert.ok(rendered.html.includes('<figure class="generated"><img src="indexeddb://agent-image-1"></figure>'));
  assert.ok(rendered.options.html);
}

function testAgentProcessSummaryIsStrippedFromPersistedAssistantHtml() {
  let rendered = null;
  const session = { id: 'session-process-summary', messages: [], display: [] };
  const workflow = displayHistory.createDisplayHistoryWorkflow({
    state: { activeSessionId: session.id, sessions: [session], reasoningMode: false },
    document: { getElementById: () => null },
    $: () => ({ querySelectorAll: () => [] }),
    getActiveSession: () => session,
    loadImageJob: () => null,
    loadLatestChatJob: () => null,
    loadAgentJob: () => null,
    compactDisplayItems: items => items,
    persistSessionDisplay: () => {},
    pendingFeedbackHtml: formatting.pendingFeedbackHtml,
    makeDisplayItemId: () => 'display-id',
    messageRecords,
    renderMarkdown: value => `<p class="agent-md">${formatting.escapeHtml(value)}</p>`,
    imageResultRenderer: images => `<figure class="generated">${images.map(image => `<img src="${image.src}">`).join('')}</figure>`,
    addMessage: (role, html, options) => {
      rendered = { role, html, options };
      return { dataset: {}, isConnected: false };
    },
    updateReasoning: () => {},
    sanitizeStoredDisplayItem: value => value,
    displayItemHasRichMedia: item => /<(?:img|figure)/i.test(String(item?.html || item || '')),
    renderUserMessageWithAttachments: value => value,
    downloadAllImagesButtonHtml: '',
    insertMessageNodeAtDisplayPosition: () => {},
  });
  const processSummary = '<details class="intent-reasoning-trace agent-process-summary is-terminal" data-intent-reasoning="true"><summary>已完成处理</summary><div class="intent-reasoning-steps"></div></details>';
  const message = {
    id: 'assistant-process-summary',
    role: 'assistant',
    content: '最终回答。',
    rawText: '最终回答。',
    html: `${processSummary}<p class="agent-md">最终回答。</p><figure class="generated"><img src="indexeddb://agent-existing"></figure>`,
    responseIndex: '1',
  };

  workflow.renderMessageFromCanonical(session, message, 1);

  assert.ok(rendered);
  assert.strictEqual(rendered.options.html, true, 'rich media must still render from sanitized canonical HTML');
  assert.ok(!rendered.html.includes('agent-process-summary'), 'legacy process summaries must not render from persisted HTML');
  assert.ok(rendered.html.includes('最终回答。'));
  assert.ok(rendered.html.includes('indexeddb://agent-existing'));
  assert.strictEqual(rendered.options.rawText, '最终回答。', 'copy and raw text must stay limited to the final answer');
}
function testImageCompletionMarkerIsStrippedFromCanonicalHistory() {
  let rendered = null;
  const session = { id: 'session-image-completion', messages: [], display: [] };
  const workflow = displayHistory.createDisplayHistoryWorkflow({
    state: { activeSessionId: session.id, sessions: [session], reasoningMode: false },
    document: { getElementById: () => null },
    $: () => ({ querySelectorAll: () => [] }),
    getActiveSession: () => session,
    loadImageJob: () => null,
    loadLatestChatJob: () => null,
    loadAgentJob: () => null,
    compactDisplayItems: items => items,
    persistSessionDisplay: () => {},
    pendingFeedbackHtml: formatting.pendingFeedbackHtml,
    makeDisplayItemId: () => 'display-id',
    messageRecords,
    renderMarkdown: value => `<p class="agent-md">${formatting.escapeHtml(value)}</p>`,
    imageResultRenderer: images => `<figure class="generated">${images.map(image => `<img class="generated-thumb" src="${image.src}">`).join('')}</figure>`,
    addMessage: (role, html, options) => {
      rendered = { role, html, options };
      return { dataset: {}, isConnected: false };
    },
    updateReasoning: () => {},
    sanitizeStoredDisplayItem: value => value,
    displayItemHasRichMedia: item => /<(?:img|figure)/i.test(String(item?.html || item || '')),
    renderUserMessageWithAttachments: value => value,
    downloadAllImagesButtonHtml: '',
    insertMessageNodeAtDisplayPosition: () => {},
  });
  const message = {
    id: 'assistant-image-completion',
    role: 'assistant',
    content: '[图片生成完成] 水彩风格的小猫',
    rawText: '[图片生成完成] 水彩风格的小猫',
    html: '<p>[图片生成完成] 水彩风格的小猫</p><figure class="generated"><img class="generated-thumb" src="indexeddb://cat" /></figure>',
    responseIndex: '1',
  };

  workflow.renderMessageFromCanonical(session, message, 1);

  assert.ok(rendered);
  assert.ok(!rendered.html.includes('[图片生成完成]'), 'persisted completion marker must not be rendered');
  assert.ok(rendered.html.includes('水彩风格的小猫'), 'the descriptive suffix must remain visible');
  assert.ok(rendered.html.includes('generated-thumb'), 'the image must remain visible');
  assert.strictEqual(rendered.options.rawText, '水彩风格的小猫', 'copy text must not include the marker');
}

function testImageCompletionMarkerOnlyLeavesTheImage() {
  let rendered = null;
  const session = { id: 'session-image-completion-only', messages: [], display: [] };
  const workflow = displayHistory.createDisplayHistoryWorkflow({
    state: { activeSessionId: session.id, sessions: [session], reasoningMode: false },
    document: { getElementById: () => null },
    $: () => ({ querySelectorAll: () => [] }),
    getActiveSession: () => session,
    loadImageJob: () => null,
    loadLatestChatJob: () => null,
    loadAgentJob: () => null,
    compactDisplayItems: items => items,
    persistSessionDisplay: () => {},
    pendingFeedbackHtml: formatting.pendingFeedbackHtml,
    makeDisplayItemId: () => 'display-id',
    messageRecords,
    renderMarkdown: value => `<p class="agent-md">${formatting.escapeHtml(value)}</p>`,
    imageResultRenderer: images => `<figure class="generated">${images.map(image => `<img class="generated-thumb" src="${image.src}">`).join('')}</figure>`,
    addMessage: (role, html, options) => {
      rendered = { role, html, options };
      return { dataset: {}, isConnected: false };
    },
    updateReasoning: () => {},
    sanitizeStoredDisplayItem: value => value,
    displayItemHasRichMedia: item => /<(?:img|figure)/i.test(String(item?.html || item || '')),
    renderUserMessageWithAttachments: value => value,
    downloadAllImagesButtonHtml: '',
    insertMessageNodeAtDisplayPosition: () => {},
  });
  const message = {
    id: 'assistant-image-completion-only',
    role: 'assistant',
    content: '[图片生成完成]',
    rawText: '[图片生成完成]',
    html: '<p>[图片生成完成]</p><figure class="generated"><img class="generated-thumb" src="indexeddb://cat-only" /></figure>',
    responseIndex: '1',
  };

  workflow.renderMessageFromCanonical(session, message, 1);

  assert.ok(rendered);
  assert.ok(!rendered.html.includes('[图片生成完成]'));
  assert.ok(rendered.html.includes('generated-thumb'));
  assert.strictEqual(rendered.options.rawText, '');
}

function testStoredAssistantMessageDropsLegacyAgentProcessSummary() {
  const processSummary = '<details class="intent-reasoning-trace agent-process-summary is-terminal" data-intent-reasoning="true"><summary>已完成处理</summary><div class="intent-reasoning-steps"></div></details>';
  const cleaned = sessionPersistence.sanitizeStoredMessage({
    role: 'assistant',
    content: '最终回答。',
    rawText: '最终回答。',
    html: `${processSummary}<p class="agent-md">最终回答。</p>`,
    presentation: {
      kind: 'text',
      displayText: '最终回答。',
      html: `${processSummary}<p class="agent-md">最终回答。</p>`,
    },
  });
  assert.ok(!cleaned.html.includes('agent-process-summary'), 'stored message HTML must drop legacy process summaries');
  assert.ok(cleaned.html.includes('最终回答。'));
  assert.ok(!cleaned.presentation.html.includes('agent-process-summary'), 'stored presentation HTML must drop legacy process summaries');
  assert.ok(cleaned.presentation.html.includes('最终回答。'));
}
function testAgentDisplayOnlyJobIdentitySupportsRecovery() {
  const values = new Map();
  const storage = {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  const sessions = [{
    id: 'session-recovery',
    messages: [{ id: 'u1', role: 'user', content: '请继续', rawText: '请继续' }],
    display: [{
      id: 'display-agent-recovery',
      role: 'assistant',
      pending: '1',
      jobId: 'agentjob-recovery',
      responseIndex: '1',
      submissionId: 'submit-recovery',
      rawText: '正在处理你的请求',
    }],
  }];
  const deps = {
    storage,
    sessions,
    sessionAgentJobKey: id => 'agent:' + id,
  };

  const recovered = jobWorkflow.loadLatestAgentJob('session-recovery', deps);
  assert.strictEqual(recovered.id, 'agentjob-recovery');
  assert.strictEqual(recovered.kind, 'agent');
  assert.strictEqual(recovered.displayItemId, 'display-agent-recovery');
  assert.strictEqual(String(recovered.responseIndex), '1');
  assert.strictEqual(recovered.submissionId, 'submit-recovery');

  storage.setItem('agent:session-recovery', JSON.stringify({
    id: 'agentjob-recovery',
    kind: 'agent',
    prompt: '请继续',
    startedAt: 123,
    responseIndex: 1,
  }));
  const merged = jobWorkflow.loadLatestAgentJob('session-recovery', deps);
  assert.strictEqual(merged.prompt, '请继续');
  assert.strictEqual(merged.displayItemId, 'display-agent-recovery');
  assert.strictEqual(merged.submissionId, 'submit-recovery');
}

function testCanonicalHistoryRestoresLlmFollowUpSuggestions() {
  const node = { dataset: {}, isConnected: false };
  const session = { id: 'session-follow-up-restore', messages: [], display: [] };
  const workflow = displayHistory.createDisplayHistoryWorkflow({
    state: { activeSessionId: session.id, sessions: [session], reasoningMode: false },
    document: { getElementById: () => null },
    $: () => ({ querySelectorAll: () => [] }),
    getActiveSession: () => session,
    loadImageJob: () => null,
    loadLatestChatJob: () => null,
    loadAgentJob: () => null,
    compactDisplayItems: items => items,
    persistSessionDisplay: () => {},
    pendingFeedbackHtml: formatting.pendingFeedbackHtml,
    makeDisplayItemId: () => 'display-id',
    messageRecords,
    renderMarkdown: value => `<p class="agent-md">${formatting.escapeHtml(value)}</p>`,
    addMessage: () => node,
    updateReasoning: () => {},
    sanitizeStoredDisplayItem: value => value,
    displayItemHasRichMedia: () => false,
    renderUserMessageWithAttachments: value => value,
    downloadAllImagesButtonHtml: '',
    insertMessageNodeAtDisplayPosition: () => {},
  });
  workflow.renderMessageFromCanonical(session, {
    id: 'assistant-followup-restore',
    role: 'assistant',
    content: '可以继续排查。',
    rawText: '可以继续排查。',
    responseIndex: '1',
    followUpSuggestions: ['最相关', '次相关', '次相关', '第三相关', '第四相关'],
  }, 1);
  const expected = ['最相关', '次相关', '第三相关'];
  assert.deepStrictEqual(node.__chatuiFollowUpSuggestions, expected);
  assert.strictEqual(node.dataset.followUpSuggestions, JSON.stringify(expected));
}

module.exports = [
  testAgentDisplayOnlyJobIdentitySupportsRecovery,
  testAgentPendingProjectionUsesSafeStatusAndKeepsTrace,
  testReturningToRunningAgentShowsPersistedImagesBeforeNextBatch,
  testAgentPendingProjectionPreservesReasoningPhaseAcrossSwitches,
  testLiveAgentRunKeepsPendingProjectionWhenCompletionHeuristicIsStale,
  testAgentPendingProjectionStartsWithSafeWaitingStatus,
  testAgentTextRendersBeforePersistedImageResult,
  testAgentProcessSummaryIsStrippedFromPersistedAssistantHtml,
  testImageCompletionMarkerIsStrippedFromCanonicalHistory,
  testImageCompletionMarkerOnlyLeavesTheImage,
  testStoredAssistantMessageDropsLegacyAgentProcessSummary,
  testCanonicalHistoryRestoresLlmFollowUpSuggestions,
];
