'use strict';

const assert = require('assert');
const { JSDOM } = require('jsdom');
const contract = require('../../shared/agent-contract');
const agentWorkflow = require('../../client/app/agent-workflow');
const jobWorkflow = require('../../client/app/job-workflow');
const agentService = require('../../client/services/agent-service');
const formatting = require('../../client/app/formatting');
const imageContextWorkflow = require('../../client/app/image-context-workflow');
const reasoningWorkflow = require('../../client/app/reasoning-workflow');
const { captureReasoningRequestSettings } = require('../../client/app/chat-workflow');
const imageResultReconciliation = require('../../client/app/image-result-reconciliation');
const { buildAgentInput } = require('../../server/services/agent/responses-driver.service');

function cloneList(list) {
  return (Array.isArray(list) ? list : []).map(item => ({ ...item }));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, attempts = 30) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return true;
    await new Promise(resolve => setImmediate(resolve));
  }
  return !!predicate();
}

function makeFixture(overrides = {}) {
  const session = overrides.session || {
    id: 'session-agent',
    title: 'Agent test',
    messages: [
      { id: 'user-current', role: 'user', content: '请处理这个任务', rawText: '请处理这个任务', messageIndex: '0' },
    ],
    display: [],
  };
  const liveItem = overrides.liveItem || {
    id: 'display-agent',
    role: 'assistant',
    rawText: '正在处理你的请求',
    html: '',
    pending: '1',
    responseIndex: '1',
    jobId: '',
  };
  session.display ||= [];
  if (liveItem && !session.display.includes(liveItem)) session.display.push(liveItem);
  const node = overrides.node || {
    dataset: {},
    isConnected: true,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const state = overrides.state || {
    activeSessionId: session.id,
    sessions: [session],
    messages: session.messages,
    models: ['gpt-5', 'gpt-5-mini', 'agent-model'],
    activeRuns: new Map(),
    stoppedSessions: new Map(),
    resumingJobs: new Set(),
    followingAgentJobs: new Set(),
    disposedSessionIds: new Set(),
    pageUnloading: false,
    autoMode: true,
    mode: 'auto',
    reasoningMode: false,
    reasoningType: 'none',
  };
  const run = overrides.run || {
    sessionId: session.id,
    token: 'run-agent-test',
    stopped: false,
    abortController: new AbortController(),
    jobIds: new Set(),
  };
  state.activeRuns ||= new Map();
  state.activeRuns.set(session.id, run);

  const calls = {
    handoff: 0,
    displayUpdates: [],
    messageUpdates: [],
    savedMessages: [],
    persistedStorage: new Map(),
    savedSnapshots: [],
    settled: [],
    finished: [],
    traceHtml: [],
    busy: [],
    errors: [],
    persistedImages: [],
    disposedJobs: [],
  };
  let persistedImageCount = 0;

  const deps = {
    state,
    getActiveRun: id => state.activeRuns.get(id) || null,
    ensureActiveRun: id => {
      let current = state.activeRuns.get(id);
      if (!current) {
        current = { sessionId: id, token: 'run-ensured', stopped: false, abortController: new AbortController(), jobIds: new Set() };
        state.activeRuns.set(id, current);
      }
      return current;
    },
    addActiveRunJob: (id, kind, jobId) => state.activeRuns.get(id)?.jobIds.add(`${kind}:${jobId}`),
    setSessionBusy: (id, value) => calls.busy.push([id, value]),
    finishSessionTask: (id, options) => calls.finished.push([id, options]),
    settleSessionTask: (id, options) => calls.settled.push([id, options]),
    sessionHasCompletedAssistantForResponse: (targetSession, responseIndex) => (
      (targetSession?.messages || []).some(message => message?.role === 'assistant' && String(message.responseIndex) === String(responseIndex))
    ),
    getConfig: () => ({
      baseUrl: 'https://upstream.test/v1',
      apiKey: 'test-api-key',
      chatModel: 'gpt-5',
      imageModel: 'gpt-image-1',
      imageSize: '1024x1024',
      imageStylePrompt: '水彩风格',
    }),
    getSessionChatModel: () => 'gpt-5',
    getEffectiveImageStylePrompt: () => '水彩风格',
    captureReasoningRequestSettings: () => ({ enabled: true, effort: 'high' }),
    pluginWorkflow: {
      ensureLoaded: async () => [],
      selectedToolIds: () => [],
    },
    pluginService: { clientTokens: () => ({}) },
    sessionStorage: { getItem: () => null },
    prepareChatAttachments: async list => list,
    imageSrcSize: async () => ({ width: 100, height: 80 }),
    getLatestUploadedImageContext: () => null,
    getPreviousImageAttachments: async () => [],
    restoreImageAttachmentsFromContext: async () => [],
    imageRefToDataUrl: async value => value,
    imageResultToHtml: async () => ({ html: '', imageContext: null, metaText: '' }),
    persistImageBlob: async (blob, filename, options) => {
      persistedImageCount += 1;
      calls.persistedImages.push({ blob, filename, options });
      return {
        persistedSrc: `indexeddb://agent-artifact-${persistedImageCount}`,
        displaySrc: `blob:agent-artifact-${persistedImageCount}`,
        mime: String(blob?.type || 'image/png'),
      };
    },
    renderImageResultHtml: images => `<div class="generated-image-grid">${(Array.isArray(images) ? images : []).map((item, index) => `<img class="generated-thumb" src="${formatting.escapeHtml(item.displaySrc || '')}" data-persisted-src="${formatting.escapeHtml(item.src || '')}" data-image-index="${index + 1}" />`).join('')}</div>`,
    normalizeImageContextForStorage: value => value,
    renderMarkdown: value => `<p class="md">${formatting.escapeHtml(value)}</p>`,
    findMessageNodeByDisplayItem: () => node,
    shouldFollowScroll: () => false,
    pendingFeedbackHtml: formatting.pendingFeedbackHtml,
    intentReasoningHtml: formatting.intentReasoningHtml,
    dismissIntentReasoningTrace: formatting.dismissIntentReasoningTrace,
    isChatStatusText: formatting.isChatStatusText,
    formatElapsed: formatting.formatElapsed,
    clearPendingFeedback: () => {},
    clearReasoning: () => {},
    updateReasoning: () => {},
    settleActiveOutput: () => {},
    forceRenderCanonicalMessages: () => {},
    updateMessage: (target, html, options) => {
      calls.messageUpdates.push({ html, options });
      target.dataset.outputStarted = '1';
    },
    updateMessageContentLight: (target, value, options) => {
      calls.messageUpdates.push({ value, options });
    },
    updateLiveDisplay: (sessionId, item, role, content, options = {}) => {
      item.role = role;
      item.html = options.html ? content : '';
      item.rawText = options.rawText ?? content;
      item.pending = options.pending ? '1' : '';
      if (options.jobId !== undefined) item.jobId = options.jobId;
      if (/intent-reasoning-trace/.test(String(content))) calls.traceHtml.push(String(content));
      calls.displayUpdates.push({ sessionId, content, options });
    },
    updateSessionDisplayItem: (sessionId, item, role, content, options = {}) => {
      item.role = role;
      item.html = options.html ? content : '';
      item.rawText = options.rawText ?? content;
      item.pending = options.pending ? '1' : '';
      item.responseIndex = options.responseIndex ?? item.responseIndex;
      if (options.jobId !== undefined) item.jobId = options.jobId;
      if (options.messageId) item.messageId = options.messageId;
      item.metaText = options.metaText || '';
    },
    appendSessionDisplayMessage: (sessionId, role, content, options = {}) => {
      const item = { role, content, ...options };
      session.display.push(item);
      return item;
    },
    persistSessionDisplay: () => {},
    saveSessionMessages: async (sessionId, messages) => {
      calls.savedMessages.push({ sessionId, messages: cloneList(messages) });
      session.messages = cloneList(messages);
      if (sessionId === state.activeSessionId) state.messages = cloneList(messages);
    },
    cloneMessageList: cloneList,
    sessionPersistence: {
      createMessageTurnIdentity: ({ sessionId, submissionId, role, sequence }) => ({
        id: `message:${sessionId}:${submissionId || sequence}:${role}`,
        turnId: `turn:${sessionId}:${submissionId || sequence}`,
      }),
    },
    generateFollowUpSuggestions: async () => [],
    showRunError: (sessionId, error) => calls.errors.push({ sessionId, error }),
    toast: () => {},
    isRunStopped: id => state.activeRuns.get(id)?.stopped === true,
    playDoneSound: () => {},
    parseResponseJson: async response => response.json(),
    normalizeError: (_error, payload) => payload?.error?.message || '请求失败',
    waitJobEvent: async () => { throw new Error('waitJobEvent fixture not configured'); },
    startAgentJob: async ({ jobId }) => ({ id: jobId, status: 'running', data: { choices: [{ message: { content: '' } }] } }),
    getAgentJob: async ({ jobId }) => ({ id: jobId, status: 'running', data: { choices: [{ message: { content: '' } }] } }),
    getAgentArtifact: async () => ({ type: 'image/png', arrayBuffer: async () => new Uint8Array([1, 2, 3]) }),
    disposeManagedJob: async (kind, jobId) => {
      calls.disposedJobs.push([kind, jobId]);
    },
    saveAgentJob: (sessionId, snapshot) => {
      calls.savedSnapshots.push(snapshot);
      calls.persistedStorage.set(sessionId, snapshot);
      return true;
    },
    loadAgentJob: sessionId => calls.persistedStorage.get(sessionId) || null,
    clearAgentJob: (sessionId, jobId) => {
      const stored = calls.persistedStorage.get(sessionId);
      if (jobId && stored?.id !== jobId) return false;
      calls.persistedStorage.delete(sessionId);
      return true;
    },
    ...overrides.deps,
  };

  return { session, state, run, liveItem, node, deps, calls };
}

async function testBuildAgentRequestIncludesResourcesAndMCPCapabilities() {
  const persistentTokenStorage = { getItem: () => null };
  const session = {
    id: 'session-resources',
    messages: [
      {
        id: 'u1',
        role: 'user',
        content: '第一问',
        rawText: '第一问',
        imageContext: JSON.stringify({
          target: 'uploaded',
          referenceId: 'history-1',
          attachments: [{
            name: 'history.png',
            type: 'image/png',
            src: 'indexeddb://history.png',
            referenceId: 'history-1',
          }],
        }),
      },
      { id: 'a1', role: 'assistant', content: '第一答', rawText: '第一答' },
      { id: 'u2', role: 'user', content: '当前问题', rawText: '当前问题', messageIndex: '2' },
    ],
    display: [],
  };
  const fixture = makeFixture({
    session,
    deps: {
      getConfig: () => ({
        baseUrl: 'https://upstream.test/v1',
        apiKey: 'test-api-key',
        chatModel: 'gpt-5',
        imageModel: 'gpt-image-1',
        imageSize: '1024x1024',
        imageStylePrompt: '水彩风格',
      }),
      getLatestUploadedImageContext: () => ({ attachments: [{ referenceId: 'history-1' }] }),
      restoreImageAttachmentsFromContext: async () => [{
        name: 'history.png', type: 'image/png', dataUrl: 'data:image/png;base64,CCC',
      }],
      pluginWorkflow: {
        ensureLoaded: async () => [],
        selectedToolIds: () => ['mcp-a:query_ticket', 'mcp-a:list_orders'],
        webSearchEnabled: () => true,
      },
      pluginService: {
        clientTokens: storage => {
          assert.strictEqual(storage, persistentTokenStorage, 'Agent requests must read persisted user tokens from localStorage');
          return { connectionA: 'user-secret-token' };
        },
      },
      localStorage: persistentTokenStorage,
      sessionStorage: { getItem: () => null },
    },
  });
  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const prepared = await workflow.buildAgentRequest({
    sessionId: session.id,
    promptText: '当前问题',
    rawPromptText: '当前问题',
    currentUserMessageIndex: 2,
    attachments: [{ name: 'current.png', type: 'image/png', dataUrl: 'data:image/png;base64,AAA' }],
    quotedAttachments: [{ name: 'quote.pdf', type: 'application/pdf', fileData: 'data:application/pdf;base64,BBB' }],
    responseIndex: 3,
  });

  const { request } = prepared;
  assert.strictEqual(request.schema_version, 'agent_run.v1');
  assert.deepStrictEqual(request.model, { chat: 'gpt-5', image: 'gpt-image-1' });
  assert.strictEqual(request.mode, 'auto');
  assert.strictEqual(request.capabilities.webSearch, true);
  assert.strictEqual(request.capabilities.images, true);
  assert.deepStrictEqual(request.capabilities.mcp, {
    enabled: true,
    allowedToolIds: ['mcp-a:query_ticket', 'mcp-a:list_orders'],
    clientTokens: { connectionA: 'user-secret-token' },
  });
  assert.strictEqual(request.options.reasoningEnabled, true);
  assert.strictEqual(request.options.reasoningEffort, 'high');
  assert.strictEqual(request.options.imageSize, '1024x1024');
  assert.strictEqual(request.options.imageStylePrompt, '水彩风格');
  assert.deepStrictEqual(request.messages.map(message => message.role), ['user', 'assistant', 'user']);
  assert.strictEqual(request.messages.at(-1).content, '当前问题');
  assert.deepStrictEqual(request.resources.map(resource => resource.source), ['current', 'quoted', 'history']);
  for (const resource of request.resources) {
    assert.match(resource.id, /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
    assert.strictEqual(resource.deferred, true);
    assert.strictEqual(Object.hasOwn(resource, 'data'), false);
    assert.strictEqual(Object.hasOwn(resource, 'text'), false);
  }
  assert.ok(!JSON.stringify(request).includes('AAA'));
  assert.ok(!JSON.stringify(request).includes('BBB'));
  assert.ok(!JSON.stringify(request).includes('CCC'));
  const loadedResources = new Map();
  for (const resource of request.resources) {
    const loaded = await prepared.resourceLoaders.get(resource.id)();
    const next = { ...resource, ...loaded };
    delete next.deferred;
    loadedResources.set(resource.id, next);
  }
  const loadedRequest = {
    ...request,
    resources: request.resources.map(resource => loadedResources.get(resource.id)),
  };
  const input = buildAgentInput(loadedRequest);
  const historyUser = input.find(message => message.role === 'user');
  const currentUser = input.filter(message => message.role === 'user').at(-1);
  assert.ok(JSON.stringify(historyUser).includes('CCC'), 'historical images stay attached to their original user turn');
  assert.ok(!JSON.stringify(currentUser).includes('CCC'), 'historical images must not be promoted into the current user turn');
  assert.ok(JSON.stringify(currentUser).includes('AAA'), 'current attachments remain the current-turn visual evidence');

  const emptySelection = agentWorkflow.createAgentWorkflow({
    ...fixture.deps,
    pluginWorkflow: {
      ensureLoaded: async () => [],
      selectedToolIds: () => [],
    },
  });
  const emptyPrepared = await emptySelection.buildAgentRequest({
    sessionId: session.id,
    promptText: '当前问题',
    currentUserMessageIndex: 2,
  });
  assert.deepStrictEqual(emptyPrepared.request.capabilities.mcp, {
    enabled: false,
    allowedToolIds: [],
    clientTokens: {},
  }, 'an empty per-connection selection must disable MCP without a global toggle');
}

async function testBuildAgentRequestUsesDedicatedAgentReasoningDefault() {
  const fixture = makeFixture({
    deps: { captureReasoningRequestSettings },
  });
  fixture.state.defaultChatReasoningType = 'xhigh';
  fixture.state.defaultAgentReasoningType = 'follow';
  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);

  const followed = await workflow.buildAgentRequest({
    sessionId: fixture.session.id,
    promptText: '请回答',
    rawPromptText: '请回答',
    currentUserMessageIndex: 0,
    responseIndex: 1,
  });
  assert.strictEqual(followed.request.options.reasoningEnabled, true);
  assert.strictEqual(followed.request.options.reasoningEffort, 'xhigh',
    'Agent follow-chat must resolve to the chat default reasoning effort');

  fixture.state.defaultAgentReasoningType = 'low';
  const prepared = await workflow.buildAgentRequest({
    sessionId: fixture.session.id,
    promptText: '请回答',
    rawPromptText: '请回答',
    currentUserMessageIndex: 0,
    responseIndex: 1,
  });
  assert.strictEqual(prepared.request.options.reasoningEnabled, true);
  assert.strictEqual(prepared.request.options.reasoningEffort, 'low',
    'an explicit Agent default must override follow-chat');

  fixture.session.reasoningMode = false;
  fixture.session.reasoningType = 'none';
  const explicitOff = await workflow.buildAgentRequest({
    sessionId: fixture.session.id,
    promptText: '请回答',
    rawPromptText: '请回答',
    currentUserMessageIndex: 0,
    responseIndex: 1,
  });
  assert.strictEqual(explicitOff.request.options.reasoningEnabled, false,
    'an explicit session choice must override the Agent model default');
  assert.strictEqual(explicitOff.request.options.reasoningEffort, 'none');

  fixture.session.reasoningMode = true;
  fixture.session.reasoningType = 'high';
  const explicitHigh = await workflow.buildAgentRequest({
    sessionId: fixture.session.id,
    promptText: '请回答',
    rawPromptText: '请回答',
    currentUserMessageIndex: 0,
    responseIndex: 1,
  });
  assert.strictEqual(explicitHigh.request.options.reasoningEnabled, true);
  assert.strictEqual(explicitHigh.request.options.reasoningEffort, 'high');
}

async function testBuildAgentRequestUsesDedicatedAgentModelAndPreservesSessionOverride() {
  const fixture = makeFixture({
    deps: {
      getConfig: () => ({
        baseUrl: 'https://upstream.test/v1',
        apiKey: 'test-api-key',
        chatModel: 'gpt-5',
        agentModel: 'agent-model',
        imageModel: 'gpt-image-1',
      }),
      getSessionChatModel: (sessionId, config) => {
        const session = fixture.state.sessions.find(item => item.id === sessionId);
        const selected = String(session?.chatModel || '').trim();
        return selected && fixture.state.models.includes(selected) ? selected : config.chatModel;
      },
    },
  });
  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const prepared = await workflow.buildAgentRequest({
    sessionId: fixture.session.id,
    promptText: '处理请求',
    currentUserMessageIndex: 0,
  });
  assert.strictEqual(prepared.agentModel, 'agent-model');
  assert.strictEqual(Object.hasOwn(prepared, 'searchModel'), false);
  assert.deepStrictEqual(prepared.request.model, {
    chat: 'gpt-5',
    agent: 'agent-model',
    image: 'gpt-image-1',
  });
  assert.strictEqual(Object.hasOwn(prepared.request.model, 'search'), false,
    'search model is resolved on the server from admin configuration, never from the browser request');

  fixture.session.chatModel = 'gpt-5-mini';
  const overridden = await workflow.buildAgentRequest({
    sessionId: fixture.session.id,
    promptText: '处理请求',
    currentUserMessageIndex: 0,
  });
  assert.strictEqual(overridden.agentModel, 'gpt-5-mini', 'explicit session model must override global Agent model');
  assert.deepStrictEqual(overridden.request.model, {
    chat: 'gpt-5-mini',
    agent: 'gpt-5-mini',
    image: 'gpt-image-1',
  });

  const onlyAgent = makeFixture({
    deps: {
      getConfig: () => ({
        baseUrl: 'https://upstream.test/v1',
        apiKey: 'test-api-key',
        chatModel: '',
        agentModel: 'agent-model',
      }),
      getSessionChatModel: () => '',
    },
  });
  const agentOnlyWorkflow = agentWorkflow.createAgentWorkflow(onlyAgent.deps);
  const agentOnly = await agentOnlyWorkflow.buildAgentRequest({
    sessionId: onlyAgent.session.id,
    promptText: '处理请求',
    currentUserMessageIndex: 0,
  });
  assert.deepStrictEqual(agentOnly.request.model, { agent: 'agent-model' });
}

async function testBuildAgentRequestKeepsMoreThanLegacyMcpLimits() {
  const selectedToolIds = Array.from({ length: 2050 }, (_, index) => 'bulk:tool_' + String(index + 1).padStart(4, '0'));
  const clientTokens = Object.fromEntries(Array.from({ length: 50 }, (_, index) => [
    'mcp-svc_' + String(index + 1).padStart(2, '0'),
    'token-' + (index + 1),
  ]));
  const fixture = makeFixture({
    deps: {
      pluginWorkflow: {
        ensureLoaded: async () => [],
        selectedToolIds: () => selectedToolIds,
      },
      pluginService: { clientTokens: () => clientTokens },
    },
  });
  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const prepared = await workflow.buildAgentRequest({
    sessionId: fixture.session.id,
    promptText: '处理批量工具请求',
    currentUserMessageIndex: 0,
  });
  const allowed = prepared.request.capabilities.mcp.allowedToolIds;
  assert.strictEqual(prepared.request.capabilities.mcp.enabled, true);
  assert.strictEqual(allowed.length, 2050, 'client and agent contract must not truncate selected tools at 2048');
  assert.strictEqual(allowed[0], selectedToolIds[0]);
  assert.strictEqual(allowed.at(-1), selectedToolIds.at(-1));
  assert.strictEqual(Object.keys(prepared.request.capabilities.mcp.clientTokens).length, 50, 'agent contract must keep tokens for all configured MCP services');
}

async function testBuildAgentRequestNormalizesBearerClientTokens() {
  const selectedToolIds = ['mcp-svc_01:query'];
  const fixture = makeFixture({
    deps: {
      pluginWorkflow: {
        ensureLoaded: async () => [],
        selectedToolIds: () => selectedToolIds,
      },
      pluginService: { clientTokens: () => ({ 'mcp-svc_01': 'Bearer user-secret-token' }) },
    },
  });
  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const prepared = await workflow.buildAgentRequest({
    sessionId: fixture.session.id,
    promptText: '查询待办',
    currentUserMessageIndex: 0,
  });
  assert.deepStrictEqual(
    prepared.request.capabilities.mcp.clientTokens,
    { 'mcp-svc_01': 'user-secret-token' },
    'agent request contract must strip a pasted Bearer prefix from client tokens',
  );
}

function testBuildAgentMessagesTruncatesReplacementHistory() {
  const messages = agentWorkflow.buildAgentMessages({
    session: {
      hasSystemPromptOverride: true,
      systemPrompt: '系统规则',
      messages: [
        { role: 'user', content: '旧问题' },
        { role: 'assistant', content: '旧回答' },
        { role: 'user', content: '需要重答的问题' },
        { role: 'assistant', content: '需要重答的回答' },
      ],
    },
    promptText: '编辑后的单行备注正文',
    replacementIndex: 2,
    quotedMessage: { role: 'assistant', content: '被引用的内容' },
    attachmentNotes: ['image.png：示例'],
  }, { isChatStatusText: formatting.isChatStatusText });

  assert.deepStrictEqual(messages.map(message => message.role), ['system', 'user', 'assistant', 'user']);
  assert.strictEqual(messages[0].content, '系统规则');
  assert.strictEqual(messages[1].content, '旧问题');
  assert.strictEqual(messages[2].content, '旧回答');
  assert.ok(messages[3].content.includes('编辑后的单行备注正文'));
  assert.ok(messages[3].content.includes('引用消息'));
  assert.ok(messages[3].content.includes('附件说明'));
  assert.ok(!messages.some(message => message.content === '需要重答的问题'));
  assert.ok(!messages.some(message => message.content === '需要重答的回答'));
}

function testBuildAgentMessagesPreservesQuotePriorityWithinCurrentMessageBudget() {
  const { MAX_USER_MESSAGE_CHARS, validateMessageSize } = require('../../client/core/preflight-guards');
  const tail = '只分析，不要执行';
  for (const size of [23998, 24008, MAX_USER_MESSAGE_CHARS]) {
    const promptText = 'P'.repeat(size - tail.length) + tail;
    assert.ok(validateMessageSize(promptText).ok);
    const messages = agentWorkflow.buildAgentMessages({
      session: { messages: [] }, promptText,
      quotedMessage: { role: 'assistant', content: '关键引用内容' },
      attachmentNotes: ['文件说明'],
    });
    assert.ok(messages.at(-1).content.startsWith(promptText), 'quotes must never displace the user’s final instruction');
    assert.match(messages.at(-1).content, /引用消息：\n> 关键引用内容/);
  }
}

function testEmptyBackgroundSessionNeverBorrowsActiveHistory() {
  const state = { activeSessionId: 'other', messages: [
    { role: 'user', content: 'previous' }, { role: 'assistant', content: 'foreign data' }, { role: 'user', content: 'later' },
  ] };
  const messages = agentWorkflow.buildAgentMessages({ session: { id: 'target', messages: [] }, state, promptText: 'hello' });
  assert.deepStrictEqual(messages, [{ role: 'user', content: 'hello' }]);
}

function testBuildAgentMessagesPreservesWholeHistoryWhenItFits() {
  const history = Array.from({ length: 104 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'turn ' + i }));
  history[1].content = 'x'.repeat(170000) + 'end of answer';
  const messages = agentWorkflow.buildAgentMessages({ session: { messages: history }, replacementIndex: history.length,
    promptText: 'hello', config: { context: { windowTokens: 262144, summarizeOmitted: true } } });
  assert.deepStrictEqual(messages.slice(0, -1), history);
}

function testBuildAgentMessagesRecallsOmittedSecondPlanAndSummarizesOlderHistory() {
  const history = [
    { role: 'user', content: '给我几个迁移方案' },
    {
      role: 'assistant',
      content: '有三种方案：\n1. 停机迁移\n2. 增量同步并保留回滚记录\n3. 双写迁移',
    },
  ];
  for (let index = 0; index < contract.AGENT_MAX_MESSAGES; index += 1) {
    history.push({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `历史填充 ${index}`,
    });
  }
  const current = { role: 'user', content: '继续改之前说的第二种方案' };
  const session = { messages: [...history, current] };

  const messages = agentWorkflow.buildAgentMessages({
    session,
    promptText: current.content,
    currentUserMessageIndex: history.length,
    config: { context: { summarizeOmitted: true } },
  }, { isChatStatusText: formatting.isChatStatusText });

  assert.strictEqual(messages[0].role, 'system');
  assert.match(messages[0].content, /\[较早历史结构化摘要\]/);
  assert.match(messages[0].content, /增量同步并保留回滚记录/);
  const currentMessage = messages.at(-1);
  assert.strictEqual(currentMessage.role, 'user');
  assert.match(currentMessage.content, /继续改之前说的第二种方案/);
  assert.match(currentMessage.content, /\[历史指代承接/);
  assert.match(currentMessage.content, /增量同步并保留回滚记录/);
  assert.ok(messages.length <= contract.AGENT_MAX_MESSAGES);
  assert.strictEqual(messages[1].role, 'user');
  assert.ok(messages.some(message => message.content === '历史填充 ' + (contract.AGENT_MAX_MESSAGES - 1)));
  assert.strictEqual(session.messages.length, contract.AGENT_MAX_MESSAGES + 3);
}

function testAgentSummarizesOnlyOmittedHistoryWhenEnabled() {
  const history = [
    { role: 'user', content: '必须保留本地降级路径' }, { role: 'assistant', content: 'x'.repeat(24000) },
    { role: 'user', content: '新问题' }, { role: 'assistant', content: '新回答' },
  ];
  for (const summarizeOmitted of [true, false]) {
    const messages = agentWorkflow.buildAgentMessages({ session: { messages: history }, replacementIndex: history.length,
      promptText: '继续', config: { context: { windowTokens: 4096, summarizeOmitted } } });
    const summary = messages.find(item => item.role === 'system');
    assert.strictEqual(!!summary, summarizeOmitted);
    if (summary) {
      assert.match(summary.content, /必须保留本地降级路径/);
      assert.doesNotMatch(summary.content, /新回答/);
    }
    assert.deepStrictEqual(messages.slice(-3, -1), history.slice(-2));
  }
}

async function testBuildAgentRequestKeepsTrimmedHistoryResourceAnchor() {
  const historyMessages = [{
    id: 'u-history-image',
    role: 'user',
    content: '这是我上传的原图',
    rawText: '这是我上传的原图',
    imageContext: JSON.stringify({
      target: 'uploaded',
      referenceId: 'history-trim',
      attachments: [{
        name: 'trim.png',
        type: 'image/png',
        src: 'indexeddb://history-trim.png',
        referenceId: 'history-trim',
      }],
    }),
  }];
  for (let index = 0; index < 10; index += 1) {
    historyMessages.push({
      role: index % 2 === 0 ? 'assistant' : 'user',
      content: `历史填充 ${index} ${'长内容'.repeat(8000)}`,
    });
  }
  const current = { id: 'u-current', role: 'user', content: '最后一张图是什么？', rawText: '最后一张图是什么？' };
  const session = {
    id: 'session-history-resource-trim',
    messages: [...historyMessages, current],
    display: [],
  };
  const fixture = makeFixture({
    session,
    deps: {
      getConfig: () => ({
        baseUrl: 'https://upstream.test/v1',
        apiKey: 'test-api-key',
        chatModel: 'gpt-5',
        imageModel: 'gpt-image-1',
        context: { windowTokens: 8192 },
      }),
      restoreImageAttachmentsFromContext: async () => [{
        name: 'trim.png',
        type: 'image/png',
        dataUrl: 'data:image/png;base64,TRIM',
      }],
    },
  });
  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const prepared = await workflow.buildAgentRequest({
    sessionId: session.id,
    promptText: current.content,
    rawPromptText: current.content,
    currentUserMessageIndex: historyMessages.length,
    responseIndex: historyMessages.length + 1,
  });

  const historyResource = prepared.request.resources.find(resource => resource.source === 'history');
  assert.ok(historyResource, 'the history image must remain in the deferred resource manifest');
  const marker = contract.createHistoryResourceMarker(historyResource.id);
  const markerMessage = prepared.request.messages.find(message => (
    message.role === 'user' && JSON.stringify(message.content).includes(marker)
  ));
  assert.ok(markerMessage, 'history trimming must retain an original user-turn anchor for every kept history resource');
  assert.notStrictEqual(markerMessage, prepared.request.messages.at(-1),
    'the retained history anchor must stay historical rather than moving into the current turn');

  const loader = prepared.resourceLoaders.get(historyResource.id);
  assert.strictEqual(typeof loader, 'function', 'the retained history resource must remain loadable on demand');
  const loaded = await loader();
  const loadedRequest = {
    ...prepared.request,
    resources: prepared.request.resources.map(resource => {
      if (resource.id !== historyResource.id) return resource;
      const next = { ...resource, ...loaded };
      delete next.deferred;
      return next;
    }),
  };
  const input = buildAgentInput(loadedRequest);
  const evidenceUser = input.find(message => message.role === 'user' && JSON.stringify(message.content).includes('TRIM'));
  assert.ok(evidenceUser, 'a loaded history image must reach the model as evidence on its historical user turn');
  assert.ok(!JSON.stringify(input.at(-1)?.content || '').includes('TRIM'),
    'loaded history image bytes must not be promoted into the current user turn');
}

function testBuildAgentMessagesSkipsRecentReferenceAndManualQuoteAutoRecall() {
  const recentMessages = agentWorkflow.buildAgentMessages({
    session: {
      messages: [
        { role: 'user', content: '给我几个缓存方案' },
        { role: 'assistant', content: '方案一：本地缓存\n方案二：Redis 缓存' },
        { role: 'user', content: '继续改之前说的第二种方案' },
      ],
    },
    promptText: '继续改之前说的第二种方案',
    currentUserMessageIndex: 2,
    config: {},
  }, { isChatStatusText: formatting.isChatStatusText });
  assert.ok(!recentMessages.some(message => message.role === 'system'), 'short sessions must not gain a summary message');
  assert.ok(!recentMessages.at(-1).content.includes('[历史指代承接'),
    'a unique candidate already present in recent history must not be duplicated');

  const history = [
    { role: 'user', content: '给我几个缓存方案' },
    { role: 'assistant', content: '方案一：本地缓存\n方案二：Redis 缓存' },
  ];
  for (let index = 0; index < 100; index += 1) {
    history.push({ role: index % 2 === 0 ? 'user' : 'assistant', content: `历史填充 ${index}` });
  }
  const currentIndex = history.length;
  const quotedMessages = agentWorkflow.buildAgentMessages({
    session: { messages: [...history, { role: 'user', content: '继续改之前说的第二种方案' }] },
    promptText: '继续改之前说的第二种方案',
    currentUserMessageIndex: currentIndex,
    quotedMessage: { role: 'assistant', content: '用户明确引用的消息' },
    config: {},
  }, { isChatStatusText: formatting.isChatStatusText });
  const current = quotedMessages.at(-1);
  assert.match(current.content, /引用消息：\n> 用户明确引用的消息/);
  assert.ok(!current.content.includes('[历史指代承接'), 'manual quotes must take precedence over automatic history recall');
}

function testBuildAgentMessagesRecallRespectsReplacementCutoff() {
  const sessionMessages = [
    { role: 'user', content: '给我几个方案' },
    { role: 'assistant', content: '方案一：旧方案\n方案二：增量同步旧版' },
  ];
  for (let index = 0; index < 102; index += 1) {
    sessionMessages.push({ role: index % 2 === 0 ? 'user' : 'assistant', content: `重答前历史 ${index}` });
  }
  sessionMessages.push(
    { role: 'user', content: '需要重答的问题' },
    { role: 'assistant', content: '需要重答的回答' },
    { role: 'user', content: '未来问题' },
    { role: 'assistant', content: '未来方案：\n1. 无关\n2. FUTURE_SECOND_PLAN' },
  );
  const replacementIndex = 104;
  const messages = agentWorkflow.buildAgentMessages({
    session: { messages: sessionMessages },
    promptText: '继续改之前说的第二种方案',
    replacementIndex,
    config: { context: { windowTokens: 256, summarizeOmitted: true } },
  }, { isChatStatusText: formatting.isChatStatusText });

  assert.match(messages[0].content, /\[较早历史结构化摘要\]/);
  assert.match(messages.at(-1).content, /增量同步旧版/);
  const serialized = JSON.stringify(messages);
  assert.ok(!serialized.includes('需要重答的回答'), 'the replaced answer must not enter recall context');
  assert.ok(!serialized.includes('FUTURE_SECOND_PLAN'), 'future turns must not enter recall context');
}

function testBuildAgentMessagesClosesSupersededUserRequestBeforeNewQuestion() {
  const histories = [
    [
      { role: 'user', content: '做一张宝宝周岁邀请函', rawText: '做一张宝宝周岁邀请函' },
      { role: 'assistant', content: '已生成宝宝周岁邀请函，采用暖色插画风格。', rawText: '已生成宝宝周岁邀请函，采用暖色插画风格。' },
      { role: 'user', content: '多做几版各种风格的', rawText: '多做几版各种风格的' },
      { role: 'assistant', content: '用户停止', rawText: '用户停止' },
    ],
    [
      { role: 'user', content: '做一张宝宝周岁邀请函', rawText: '做一张宝宝周岁邀请函' },
      { role: 'assistant', content: '已生成宝宝周岁邀请函，采用暖色插画风格。', rawText: '已生成宝宝周岁邀请函，采用暖色插画风格。' },
      { role: 'user', content: '多做几版各种风格的', rawText: '多做几版各种风格的' },
    ],
  ];
  for (const history of histories) {
    const current = { role: 'user', content: '最近油价变化', rawText: '最近油价变化' };
    const messages = agentWorkflow.buildAgentMessages({
      session: { messages: [...history, current] },
      promptText: current.content,
      rawPromptText: current.content,
      currentUserMessageIndex: history.length,
      config: {},
    }, { isChatStatusText: formatting.isChatStatusText });

    assert.ok(!messages.some(message => message.role === 'assistant' && message.content === '用户停止'),
      'stop placeholders must not be sent to the model as normal assistant replies');
    const oldRequestIndex = messages.findIndex(message => message.content === '多做几版各种风格的');
    assert.ok(oldRequestIndex >= 0);
    assert.strictEqual(messages[oldRequestIndex + 1]?.role, 'assistant');
    assert.match(String(messages[oldRequestIndex + 1]?.content || ''), /中断|取代/,
      'a superseded user request must be closed by an explicit interruption turn');
    assert.ok(!messages.some((message, index) => message.role === 'user' && messages[index + 1]?.role === 'user'),
      'outbound history must not leave two user instructions open in a row');

    const input = buildAgentInput({ messages, resources: [] });
    assert.ok(!input.some((message, index) => message.role === 'user' && input[index + 1]?.role === 'user'),
      'the final model input must keep a strict boundary between superseded and current user requests');
    const currentInput = input.at(-1);
    const currentText = typeof currentInput.content === 'string'
      ? currentInput.content
      : currentInput.content.filter(part => part.type === 'input_text').map(part => part.text).join('\n');
    assert.match(currentText, /最近油价变化/);
    assert.match(currentText, /中断|取代/,
      'the current user turn must state that the previous unfinished request is not part of this task');
  }
}

async function testRunAgentStreamsTraceAndCommitsFinalText() {
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble-wrap"><div class="bubble"><div class="content markdown-body"></div></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const fixture = makeFixture({ node });
  fixture.deps.intentReasoningHtml = (trace, options) => {
    const rendered = formatting.intentReasoningHtml(trace, options);
    fixture.calls.traceHtml.push(String(rendered?.html || ''));
    return rendered;
  };
  const traceRunning = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在处理你的请求',
    steps: [
      { id: 'stage-prepare', stage: 'prepare', status: 'completed', summary: '已理解需求' },
      { id: 'select', stage: 'select_capability', status: 'running', summary: '选择能力：AuthineX', token: 'must-not-leak' },
    ],
    secretField: 'raw-secret',
  };
  const traceReady = {
    ...traceRunning,
    status: 'ready',
    steps: [
      ...traceRunning.steps.map(step => ({ ...step, status: 'completed' })),
      { id: 'compose', stage: 'compose', status: 'completed', summary: '整理回答' },
    ],
  };
  const finalJob = {
    id: 'agentjob-stream-test',
    status: 'done',
    agentTrace: traceReady,
    data: { choices: [{ message: { content: '最终回答' } }] },
    metrics: { durationMs: 1200 },
  };
  let startPayload = null;
  let followUpRequest = null;
  let followUpCalls = 0;
  let markFollowUpStarted;
  const followUpStarted = new Promise(resolve => { markFollowUpStarted = resolve; });
  let resolveFollowUp;
  const followUpResult = new Promise(resolve => { resolveFollowUp = resolve; });
  fixture.deps.generateFollowUpSuggestions = options => {
    followUpCalls += 1;
    followUpRequest = options;
    markFollowUpStarted();
    return followUpResult;
  };
  fixture.deps.startAgentJob = async options => {
    startPayload = options;
    return { id: options.jobId, status: 'running', agentTrace: traceRunning, data: { choices: [{ message: { content: '' } }] } };
  };
  fixture.deps.waitJobEvent = async options => {
    assert.strictEqual(options.url, '/api/agent-jobs/agentjob-stream-test/events');
    options.onUpdate({ id: 'agentjob-stream-test', status: 'running', agentTrace: traceRunning, data: { choices: [{ message: { content: '' } }] } });
    options.onUpdate({ id: 'agentjob-stream-test', status: 'running', agentTrace: traceRunning, data: { choices: [{ message: { content: '临时文本' } }] } });
    options.onUpdate({ id: 'agentjob-stream-test', status: 'running', agentTrace: traceRunning, data: { choices: [{ message: { content: '' } }] } });
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.runAgent({
    sessionId: fixture.session.id,
    jobId: 'agentjob-stream-test',
    submissionId: 'submit-stream',
    promptText: '请处理这个任务',
    rawPromptText: '请处理这个任务',
    attachments: [],
    quotedAttachments: [],
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: fixture.node,
    userMessageId: 'user-current',
    turnId: 'turn-1',
    onDurableHandoff: () => { fixture.calls.handoff += 1; },
  });

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.jobId, 'agentjob-stream-test');
  assert.strictEqual(result.finalText, finalJob.data.choices[0].message.content);
  assert.strictEqual(startPayload.request.messages.at(-1).content, '请处理这个任务');
  assert.strictEqual(fixture.calls.handoff, 1);
  assert.ok(fixture.calls.traceHtml.length >= 1, 'agent trace must render into the existing reasoning surface');
  assert.ok(fixture.calls.traceHtml.some(html => html.includes('intent-reasoning-trace')));
  assert.ok(fixture.calls.traceHtml.some(html => html.includes('>选择能力<') && html.includes('>AuthineX<')));
  assert.ok(!fixture.calls.traceHtml.join('\n').includes('must-not-leak'));
  assert.ok(!fixture.calls.traceHtml.join('\n').includes('raw-secret'));
  const finalDisplay = fixture.calls.displayUpdates.find(item => item.options.rawText === '最终回答');
  assert.ok(finalDisplay, 'streamed final text should be rendered in the live item');
  const saved = fixture.calls.savedMessages.at(-1).messages;
  const assistant = saved.find(message => message.role === 'assistant');
  assert.ok(assistant);
  assert.strictEqual(assistant.agentText, '最终回答');
  assert.strictEqual(assistant.content, '最终回答');
  assert.strictEqual(Object.hasOwn(result, 'followUpSuggestions'), false,
    'main completion must resolve without waiting for quick suggestions');
  assert.strictEqual(Object.hasOwn(assistant, 'followUpSuggestions'), false);
  assert.strictEqual(node.__chatuiFollowUpSuggestions, undefined);
  await followUpStarted;
  assert.strictEqual(followUpCalls, 1);
  assert.strictEqual(followUpRequest.model, startPayload.request.model.agent || startPayload.request.model.chat);
  assert.strictEqual(followUpRequest.reasoningEnabled, true);
  assert.strictEqual(followUpRequest.reasoningEffort, 'high');
  assert.ok(followUpRequest.messages.some(message => message.role === 'user' && message.content.includes('请处理这个任务')));
  assert.ok(!followUpRequest.messages.some(message => message.role === 'assistant' && message.content === '最终回答'));
  resolveFollowUp(['最相关', '次相关', '第三相关', '第四相关']);
  for (let attempt = 0; attempt < 20 && !node.__chatuiFollowUpSuggestions?.length; attempt += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  const savedAfterFollowUp = fixture.calls.savedMessages.at(-1).messages;
  const assistantAfterFollowUp = savedAfterFollowUp.find(message => message.role === 'assistant');
  assert.deepStrictEqual(assistantAfterFollowUp.followUpSuggestions, ['最相关', '次相关', '第三相关']);
  assert.deepStrictEqual(node.__chatuiFollowUpSuggestions, ['最相关', '次相关', '第三相关']);
  assert.strictEqual(node.dataset.followUpSuggestions, JSON.stringify(['最相关', '次相关', '第三相关']));
  const finalMessageUpdate = [...fixture.calls.messageUpdates].reverse().find(item => item.options?.rawText === '最终回答');
  assert.ok(finalMessageUpdate, 'final answer should reach the DOM update path');
  assert.strictEqual(finalMessageUpdate.html, '最终回答',
    'text-only completion must pass raw text into the owning Markdown renderer instead of pre-rendered HTML');
  assert.notStrictEqual(finalMessageUpdate.options.html, true,
    'text-only completion must not force an innerHTML replacement that bypasses the live stream renderer');
  assert.notStrictEqual(finalMessageUpdate.options.skipSave, true, 'completed assistant messages must not remain in the pending action state');
  assert.strictEqual(assistant.responseIndex, '1');
  assert.strictEqual(fixture.liveItem.pending, '');
  assert.strictEqual(fixture.liveItem.jobId, '');
  assert.strictEqual(fixture.calls.persistedStorage.has(fixture.session.id), false);
  assert.strictEqual(fixture.state.followingAgentJobs.size, 0);
}

async function testAsyncFollowUpFailureIsSilent() {
  const fixture = makeFixture();
  let calls = 0;
  fixture.deps.generateFollowUpSuggestions = async () => {
    calls += 1;
    await new Promise(resolve => setImmediate(resolve));
    throw new Error('follow-up upstream unavailable');
  };
  fixture.deps.startAgentJob = async ({ jobId }) => ({ id: jobId, status: 'running', data: { choices: [{ message: { content: '' } }] } });
  fixture.deps.waitJobEvent = async ({ onUpdate }) => {
    const finalJob = {
      id: 'agentjob-followup-fail',
      status: 'done',
      data: { choices: [{ message: { content: '主回答仍然成功' } }] },
    };
    onUpdate(finalJob);
    return finalJob;
  };

  const result = await agentWorkflow.createAgentWorkflow(fixture.deps).runAgent({
    sessionId: fixture.session.id,
    jobId: 'agentjob-followup-fail',
    promptText: '请处理这个任务',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: fixture.node,
  });
  await waitFor(() => calls === 1);
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.finalText, '主回答仍然成功');
  const assistant = fixture.session.messages.find(message => message.role === 'assistant');
  assert.ok(assistant);
  assert.strictEqual(Object.hasOwn(assistant, 'followUpSuggestions'), false);
  assert.strictEqual(fixture.calls.errors.length, 0);
}

async function testAsyncFollowUpsBindToOriginalAssistantAfterLaterTurn() {
  const fixture = makeFixture();
  const pending = deferred();
  let resolved = false;
  fixture.deps.generateFollowUpSuggestions = () => pending.promise.then(value => {
    resolved = true;
    return value;
  });
  fixture.deps.startAgentJob = async ({ jobId }) => ({ id: jobId, status: 'running', data: { choices: [{ message: { content: '' } }] } });
  fixture.deps.waitJobEvent = async ({ onUpdate }) => {
    const finalJob = {
      id: 'agentjob-followup-later',
      status: 'done',
      data: { choices: [{ message: { content: '第一轮回答' } }] },
    };
    onUpdate(finalJob);
    return finalJob;
  };

  await agentWorkflow.createAgentWorkflow(fixture.deps).runAgent({
    sessionId: fixture.session.id,
    jobId: 'agentjob-followup-later',
    promptText: '请处理这个任务',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: fixture.node,
  });
  assert.strictEqual(resolved, false, 'primary answer must complete before the suggestion request resolves');
  const originalAssistant = fixture.session.messages.find(message => message.role === 'assistant');
  assert.ok(originalAssistant?.id);
  fixture.session.messages.push(
    { id: 'later-user', role: 'user', content: '下一问', rawText: '下一问', messageIndex: '2' },
    { id: 'later-assistant', role: 'assistant', content: '下一答', rawText: '下一答', responseIndex: '3' },
  );
  pending.resolve(['查原任务详情', '对比原任务结果']);

  assert.ok(await waitFor(() => (fixture.session.messages.find(message => message.id === originalAssistant.id)?.followUpSuggestions || []).length === 2));
  const updatedOriginal = fixture.session.messages.find(message => message.id === originalAssistant.id);
  const laterAssistant = fixture.session.messages.find(message => message.id === 'later-assistant');
  assert.deepStrictEqual(updatedOriginal.followUpSuggestions, ['查原任务详情', '对比原任务结果']);
  assert.strictEqual(Object.hasOwn(laterAssistant, 'followUpSuggestions'), false);
  assert.strictEqual(laterAssistant.content, '下一答');
}

async function testStaleAsyncFollowUpsDoNotReplaceRegeneratedAnswer() {
  const fixture = makeFixture();
  const pending = deferred();
  fixture.deps.generateFollowUpSuggestions = () => pending.promise;
  fixture.deps.startAgentJob = async ({ jobId }) => ({ id: jobId, status: 'running', data: { choices: [{ message: { content: '' } }] } });
  fixture.deps.waitJobEvent = async ({ onUpdate }) => {
    const finalJob = {
      id: 'agentjob-followup-stale',
      status: 'done',
      data: { choices: [{ message: { content: '旧回答' } }] },
    };
    onUpdate(finalJob);
    return finalJob;
  };

  await agentWorkflow.createAgentWorkflow(fixture.deps).runAgent({
    sessionId: fixture.session.id,
    jobId: 'agentjob-followup-stale',
    promptText: '请处理这个任务',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: fixture.node,
  });
  const assistant = fixture.session.messages.find(message => message.role === 'assistant');
  assistant.content = '重新生成的回答';
  assistant.agentText = '重新生成的回答';
  pending.resolve(['旧回答的建议']);
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.strictEqual(Object.hasOwn(assistant, 'followUpSuggestions'), false);
  assert.strictEqual(fixture.node.__chatuiFollowUpSuggestions, undefined);
  assert.strictEqual(assistant.agentText, '重新生成的回答');
}

async function testAgentTraceKeepsPrepareRowWhenUnderstandingStarts() {
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble-wrap"><div class="bubble"><div class="content markdown-body"></div></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const fixture = makeFixture({ node });
  const traceUnderstanding = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在理解你的需求',
    steps: [{ id: 'stage-understand', stage: 'understand', status: 'running', summary: '理解你的需求' }],
  };
  fixture.deps.startAgentJob = async options => ({
    id: options.jobId,
    status: 'running',
    agentTrace: traceUnderstanding,
    data: { choices: [{ message: { content: '' } }] },
  });
  fixture.deps.waitJobEvent = async options => {
    const finalJob = {
      id: options.url.split('/').filter(Boolean).at(-2),
      status: 'done',
      agentTrace: {
        ...traceUnderstanding,
        status: 'ready',
        steps: [{ ...traceUnderstanding.steps[0], status: 'completed' }],
      },
      data: { choices: [{ message: { content: '完成' } }] },
      metrics: { durationMs: 100 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.runAgent({
    sessionId: fixture.session.id,
    jobId: 'agentjob-prepare-understand',
    promptText: '请处理这个任务',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: fixture.node,
  });

  assert.strictEqual(result.ok, true);
  const mergedHtml = fixture.calls.traceHtml.find(html => html.includes('理解你的需求'));
  assert.ok(mergedHtml, 'the understanding stage must render into the waiting trace');
  assert.ok(mergedHtml.includes('准备上下文'), 'the synthetic prepare row must survive the first server trace');
  const traceDom = new JSDOM(mergedHtml);
  assert.deepStrictEqual(
    [...traceDom.window.document.querySelectorAll('.intent-reasoning-step-title')].map(item => item.textContent),
    ['准备上下文', '理解需求'],
    'prepare must stay before understanding instead of disappearing and being reinserted',
  );
  traceDom.window.close();
  dom.window.close();
}

async function testAgentWorkflowStreamsNarrationIntoCardThenHidesCardForFinalAnswer() {
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble-wrap"><div class="bubble"><div class="content markdown-body"></div></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const bubble = node.querySelector('.bubble');
  const contentNode = node.querySelector('.content');
  const fixture = makeFixture({
    node,
    deps: {
      textThrottleMs: 0,
      updateLiveDisplay: (sessionId, item, role, content, options = {}) => {
        item.role = role;
        item.rawText = options.rawText ?? content;
        item.pending = options.pending ? '1' : '';
        if (options.deferDomUpdate) return;
        if (options.html) contentNode.innerHTML = String(content || '');
        else contentNode.textContent = String(content || '');
      },
      updateMessageContentLight: (target, value, options = {}) => {
        if (options.streamKind === 'chat') target.dataset.streaming = '1';
        contentNode.textContent = String(value || '');
      },
      updateMessage: (target, value, options = {}) => {
        if (options.html) contentNode.innerHTML = String(value || '');
        else contentNode.textContent = String(value || '');
      },
    },
  });
  const understandTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在处理你的请求',
    steps: [{ id: 'stage-understand', stage: 'understand', status: 'running', summary: '理解你的需求' }],
  };
  const firstNarration = '我先查询一下。';
  const secondNarration = '第 1 张单已查到。';
  const firstToolTrace = {
    ...understandTrace,
    progressText: firstNarration,
    steps: [
      { id: 'stage-understand', stage: 'understand', status: 'completed', summary: '已完成理解' },
      {
        id: 'tool-call_1',
        stage: 'execute_capability',
        status: 'running',
        capability: 'mcp',
        label: '查询订单',
        serverName: '订单服务',
        toolName: 'query',
        summary: '正在调用能力：查询订单',
      },
    ],
  };
  const firstToolCompletedTrace = {
    ...firstToolTrace,
    steps: firstToolTrace.steps.map(step => step.id === 'tool-call_1'
      ? { ...step, status: 'completed', summary: '已完成能力调用：查询订单' }
      : step),
  };
  const secondNarrationTrace = {
    ...firstToolCompletedTrace,
    progressText: firstNarration + '\n' + secondNarration,
  };
  const secondToolTrace = {
    ...secondNarrationTrace,
    steps: [
      ...secondNarrationTrace.steps,
      {
        id: 'tool-call_2',
        stage: 'execute_capability',
        status: 'running',
        capability: 'mcp',
        label: '查询第二张单',
        serverName: '订单服务',
        toolName: 'query_next',
        summary: '正在调用能力：查询第二张单',
      },
    ],
  };
  const secondToolCompletedTrace = {
    ...secondToolTrace,
    steps: secondToolTrace.steps.map(step => ({ ...step, status: 'completed' })),
  };
  const readyTrace = {
    ...secondToolCompletedTrace,
    status: 'ready',
  };
  const jobId = 'agentjob-trace-stream';
  fixture.deps.startAgentJob = async options => ({
    id: options.jobId,
    status: 'running',
    agentTrace: understandTrace,
    data: { choices: [{ message: { content: '' } }] },
  });
  fixture.deps.waitJobEvent = async options => {
    const snapshot = (trace, text, status = 'running') => ({
      id: jobId,
      status,
      agentTrace: trace,
      data: { choices: [{ message: { content: text } }] },
    });
    options.onUpdate(snapshot(understandTrace, ''));
    assert.ok(contentNode.querySelector('.intent-waiting-surface'), 'the initial waiting panel belongs inside content before any output');
    assert.strictEqual(bubble.querySelector('.agent-live-trace'), null, 'tool progress must not appear before any process output');
    const syntheticReasoning = node.ownerDocument.createElement('section');
    syntheticReasoning.className = 'reasoning-panel';
    bubble.insertBefore(syntheticReasoning, contentNode);

    options.onUpdate(snapshot({ ...understandTrace, progressText: firstNarration }, ''));
    assert.strictEqual(contentNode.textContent, '', 'process narration must not enter the message body');
    assert.strictEqual(contentNode.querySelector('.pending-feedback,.intent-waiting-surface'), null, 'process output must hide the waiting panel');
    let liveCard = bubble.querySelector('.agent-live-trace');
    assert.ok(liveCard, 'process narration must render inside an execution card');
    assert.ok(liveCard.querySelector('.agent-tool-progress'), 'the live execution card must not use the waiting-surface variant');
    assert.ok(liveCard.textContent.includes(firstNarration), 'process narration must stay inside the execution card');
    const narrationRow = liveCard.querySelector('.intent-reasoning-step.has-progress');
    assert.ok(narrationRow, 'narration must be owned by the understand step');
    assert.strictEqual(narrationRow.querySelector('.intent-reasoning-step-title').textContent, '理解需求');
    assert.strictEqual(narrationRow.querySelector('.intent-reasoning-progress-text').textContent, firstNarration);
    assert.deepStrictEqual(
      [...liveCard.querySelectorAll('.intent-reasoning-step-title')].map(node => node.textContent),
      ['准备上下文', '理解需求'],
      'nesting narration must not add or reorder timeline rows',
    );
    assert.ok([...bubble.children].indexOf(liveCard) < [...bubble.children].indexOf(contentNode), 'the execution card must appear above the answer body');
    assert.ok([...bubble.children].indexOf(syntheticReasoning) < [...bubble.children].indexOf(liveCard), 'streaming reasoning must keep its original position before the execution card');

    options.onUpdate(snapshot(firstToolTrace, ''));
    liveCard = bubble.querySelector('.agent-live-trace');
    assert.ok(liveCard, 'running tool metadata must keep the execution card visible');
    assert.ok(liveCard.textContent.includes('查询订单'));
    assert.ok(liveCard.textContent.includes(firstNarration));
    assert.strictEqual(contentNode.textContent, '', 'tool progress must not put process narration into the message body');
    assert.strictEqual(contentNode.querySelector('.intent-waiting-surface,.pending-feedback'), null, 'waiting surface must stay hidden once output started');

    options.onUpdate(snapshot(firstToolCompletedTrace, ''));
    assert.ok(bubble.querySelector('.agent-live-trace'), 'completed tool step must remain visible while the next model round runs');
    assert.strictEqual(contentNode.textContent, '');
    const stableDetails = bubble.querySelector('.agent-live-trace details');
    const stableProgressText = bubble.querySelector('.intent-reasoning-progress-text');

    options.onUpdate(snapshot(secondNarrationTrace, ''));
    liveCard = bubble.querySelector('.agent-live-trace');
    assert.ok(liveCard.textContent.includes(secondNarration), 'a later model round must stream its narration into the same execution card');
    assert.strictEqual(liveCard.querySelector('details'), stableDetails,
      'progress-only narration updates must patch text instead of replacing the timeline DOM');
    assert.strictEqual(liveCard.querySelector('.intent-reasoning-progress-text'), stableProgressText,
      'the progress viewport must keep its identity and scroll position while narration streams');
    const patchedNarrationRow = liveCard.querySelector('.intent-reasoning-step.has-progress');
    assert.ok(patchedNarrationRow, 'patched narration must remain inside the understand step');
    assert.strictEqual(patchedNarrationRow.querySelector('.intent-reasoning-step-title').textContent, '理解需求');
    assert.strictEqual(patchedNarrationRow.querySelector('.intent-reasoning-progress-text'), stableProgressText);
    assert.deepStrictEqual(
      [...liveCard.querySelectorAll('.intent-reasoning-step-title')].map(node => node.textContent),
      ['准备上下文', '理解需求', '查询订单'],
      'streaming narration must not duplicate or drop timeline rows',
    );
    assert.strictEqual(contentNode.textContent, '', 'second-round narration must not enter the message body');

    options.onUpdate(snapshot(secondToolTrace, ''));
    liveCard = bubble.querySelector('.agent-live-trace');
    assert.ok(liveCard.textContent.includes('查询第二张单'));
    assert.ok(liveCard.textContent.includes(firstNarration));
    assert.ok(liveCard.textContent.includes(secondNarration));
    assert.strictEqual(contentNode.textContent, '');

    options.onUpdate(snapshot(secondToolCompletedTrace, '最终'));
    assert.strictEqual(contentNode.textContent, '最终', 'final answer must stream into the message body');
    assert.strictEqual(bubble.querySelector('.agent-live-trace'), null, 'the waiting/process card must hide as soon as final output starts');
    assert.strictEqual(contentNode.querySelector('.intent-waiting-surface,.pending-feedback'), null);

    options.onUpdate(snapshot(secondToolCompletedTrace, '最终回答。'));
    assert.strictEqual(contentNode.textContent, '最终回答。', 'final answer must keep streaming after it starts');
    assert.strictEqual(bubble.querySelector('.agent-live-trace'), null, 'the process card must not reappear during final streaming');

    const lateToolTrace = {
      ...secondToolCompletedTrace,
      steps: [
        ...secondToolCompletedTrace.steps,
        {
          id: 'tool-call_late',
          stage: 'execute_capability',
          status: 'running',
          capability: 'mcp',
          label: '刷新订单',
          summary: '正在调用能力：刷新订单',
        },
      ],
    };
    options.onUpdate(snapshot(lateToolTrace, '最终回答。'));
    assert.strictEqual(bubble.querySelector('.agent-live-trace'), null, 'a late tool trace must not resurrect the process card after answer text starts');

    options.onUpdate(snapshot(lateToolTrace, ''));
    assert.strictEqual(contentNode.querySelector('.intent-waiting-surface,.pending-feedback'), null, 'the waiting surface must not return when answer text clears');
    assert.strictEqual(bubble.querySelector('.agent-live-trace'), null, 'a running tool must not resurrect the process card after answer text started');

    options.onUpdate(snapshot(secondToolCompletedTrace, '最终回答。'));
    assert.strictEqual(contentNode.textContent, '最终回答。', 'final answer must resume after an empty streaming projection');
    assert.strictEqual(bubble.querySelector('.agent-live-trace'), null, 'the process card must stay hidden for the rest of the task');

    const finalJob = {
      ...snapshot(readyTrace, '最终回答。', 'done'),
      metrics: { durationMs: 120 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.runAgent({
    sessionId: fixture.session.id,
    jobId,
    promptText: '查询订单',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: node,
    userMessageId: 'user-current',
  });

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.finalText, '最终回答。');
  const savedAssistant = fixture.calls.savedMessages.at(-1).messages.find(message => message.role === 'assistant');
  assert.strictEqual(savedAssistant.content, '最终回答。', 'canonical assistant content must contain only the final answer');
  assert.strictEqual(savedAssistant.rawText, '最终回答。');
  assert.strictEqual(savedAssistant.html, '<p class="md">最终回答。</p>', 'completed messages must keep only the final answer');
  assert.strictEqual(contentNode.querySelector('details.agent-process-summary'), null, 'the process card must not reappear after final output starts');
  assert.strictEqual(contentNode.textContent.trim(), '最终回答。', 'final body must contain only the final answer');
  assert.strictEqual(
    bubble.querySelector('.agent-live-trace,.pending-feedback,.intent-reasoning-trace'),
    null,
    'finalization must keep every process surface hidden',
  );
}

async function testAgentWorkflowClearsProvisionalTextAfterTextResetRevision() {
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble-wrap"><div class="bubble"><div class="content markdown-body"></div></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const bubble = node.querySelector('.bubble');
  const contentNode = node.querySelector('.content');
  const fixture = makeFixture({
    node,
    deps: {
      textThrottleMs: 0,
      updateLiveDisplay: (sessionId, item, role, content, options = {}) => {
        item.role = role;
        item.rawText = options.rawText ?? content;
        item.pending = options.pending ? '1' : '';
        if (options.deferDomUpdate) return;
        if (options.html) contentNode.innerHTML = String(content || '');
        else contentNode.textContent = String(content || '');
      },
      updateMessageContentLight: (target, value, options = {}) => {
        if (options.streamKind === 'chat') target.dataset.streaming = '1';
        contentNode.textContent = String(value || '');
      },
      updateMessage: (target, value, options = {}) => {
        if (options.html) contentNode.innerHTML = String(value || '');
        else contentNode.textContent = String(value || '');
      },
    },
  });
  const understandTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在处理你的请求',
    steps: [{ id: 'stage-understand', stage: 'understand', status: 'completed', summary: '已完成理解' }],
  };
  const processTrace = {
    ...understandTrace,
    progressText: '我先查询。',
    steps: [
      ...understandTrace.steps,
      { id: 'tool-query', stage: 'execute_capability', status: 'running', capability: 'mcp', label: '查询订单', summary: '正在调用能力：查询订单' },
    ],
  };
  const readyTrace = { ...processTrace, status: 'ready', steps: processTrace.steps.map(step => ({ ...step, status: 'completed' })) };
  const jobId = 'agentjob-reset-revision';
  fixture.deps.startAgentJob = async options => ({
    id: options.jobId,
    status: 'running',
    agentTextRevision: 0,
    agentTrace: understandTrace,
    data: { choices: [{ message: { content: '' } }] },
  });
  fixture.deps.waitJobEvent = async options => {
    const snapshot = (revision, trace, content, status = 'running') => ({
      id: jobId,
      status,
      agentTextRevision: revision,
      agentTrace: trace,
      data: { choices: [{ message: { content } }] },
    });
    options.onUpdate(snapshot(0, understandTrace, ''));
    options.onUpdate(snapshot(0, understandTrace, '我先查询。'));
    assert.strictEqual(contentNode.textContent, '我先查询。', 'unphased tool narration may stream provisionally');
    assert.strictEqual(bubble.querySelector('.agent-live-trace'), null, 'provisional text temporarily owns the body');
    options.onUpdate(snapshot(1, processTrace, ''));
    assert.strictEqual(contentNode.textContent, '', 'the reset revision must clear provisional body text');
    assert.ok(bubble.querySelector('.agent-live-trace')?.textContent.includes('我先查询。'), 'the reset must restore the process card');
    options.onUpdate(snapshot(1, processTrace, '最终回答。'));
    assert.strictEqual(contentNode.textContent, '最终回答。');
    const finalJob = { ...snapshot(1, readyTrace, '最终回答。', 'done'), metrics: { durationMs: 10 } };
    options.onUpdate(finalJob);
    return finalJob;
  };
  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.runAgent({
    sessionId: fixture.session.id,
    jobId,
    promptText: '查订单',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: node,
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.finalText, '最终回答。');
}

async function testAgentWorkflowKeepsProcessNarrationInCardAndNeverResurrectsWaitingSurface() {
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble-wrap"><div class="bubble"><div class="content markdown-body"></div></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const bubble = node.querySelector('.bubble');
  const contentNode = node.querySelector('.content');
  const fixture = makeFixture({
    node,
    deps: {
      textThrottleMs: 0,
      updateLiveDisplay: (sessionId, item, role, content, options = {}) => {
        item.role = role;
        item.rawText = options.rawText ?? content;
        item.pending = options.pending ? '1' : '';
        if (options.deferDomUpdate) return;
        if (options.html) contentNode.innerHTML = String(content || '');
        else contentNode.textContent = String(content || '');
      },
      updateMessageContentLight: (target, value) => {
        target.dataset.streaming = '1';
        contentNode.textContent = String(value || '');
      },
      updateMessage: (target, value, options = {}) => {
        if (options.html) contentNode.innerHTML = String(value || '');
        else contentNode.textContent = String(value || '');
      },
    },
  });
  const narration = '我来查这几张单子的创建人。';
  const finalText = '这几张单子的创建人是张三。';
  const understandTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在处理你的请求',
    steps: [{ id: 'stage-understand', stage: 'understand', status: 'running', summary: '理解你的需求' }],
  };
  const progressTrace = {
    ...understandTrace,
    progressText: narration,
  };
  const selectTrace = {
    ...progressTrace,
    steps: [
      { ...understandTrace.steps[0], status: 'completed', summary: '已完成理解' },
      {
        id: 'tool-select',
        stage: 'select_capability',
        status: 'running',
        capability: 'mcp',
        label: '选择 MCP 服务',
        summary: '正在选择 MCP 服务',
      },
    ],
  };
  const readyTrace = {
    ...selectTrace,
    status: 'ready',
    steps: [
      ...selectTrace.steps.map(step => ({ ...step, status: 'completed' })),
      {
        id: 'tool-query',
        stage: 'execute_capability',
        status: 'completed',
        capability: 'mcp',
        label: '查询订单',
        serverName: '订单服务',
        toolName: 'query',
        summary: '已完成能力调用：查询订单',
      },
    ],
  };
  const jobId = 'agentjob-mcp-selector';
  fixture.deps.startAgentJob = async options => ({
    id: options.jobId,
    status: 'running',
    agentTrace: understandTrace,
    data: { choices: [{ message: { content: '' } }] },
  });
  fixture.deps.waitJobEvent = async options => {
    const snapshot = (trace, text, status = 'running') => ({
      id: jobId,
      status,
      agentTrace: trace,
      data: { choices: [{ message: { content: text } }] },
    });
    options.onUpdate(snapshot(understandTrace, ''));
    assert.ok(contentNode.querySelector('.intent-waiting-surface'), 'a fresh task may show the initial waiting card');

    options.onUpdate(snapshot(progressTrace, ''));
    assert.strictEqual(contentNode.textContent, '', 'narration must not enter the message body before the tool call is known');
    assert.strictEqual(contentNode.querySelector('.pending-feedback,.intent-waiting-surface'), null, 'task output must hide the waiting card immediately');
    assert.ok(bubble.querySelector('.agent-live-trace .agent-tool-progress')?.textContent.includes(narration), 'narration must render in the execution card');

    options.onUpdate(snapshot(selectTrace, ''));
    assert.strictEqual(contentNode.textContent, '', 'MCP server selection must keep narration out of the message body');
    assert.strictEqual(contentNode.querySelector('.pending-feedback,.intent-waiting-surface'), null, 'waiting card must never reappear once output has started');
    const selectionCard = bubble.querySelector('.agent-live-trace');
    assert.ok(selectionCard, 'a running MCP selection must stay in the execution card above the body');
    assert.ok(selectionCard.textContent.includes('选择 MCP 服务'));
    assert.ok(selectionCard.textContent.includes(narration));

    options.onUpdate(snapshot(progressTrace, '这几张'));
    assert.strictEqual(contentNode.textContent, '这几张', 'final answer must stream into the body when it starts');
    assert.strictEqual(bubble.querySelector('.agent-live-trace'), null, 'the waiting/process card must hide when final output starts');
    assert.strictEqual(contentNode.querySelector('.intent-waiting-surface,.pending-feedback'), null);

    options.onUpdate(snapshot({ ...progressTrace, steps: selectTrace.steps.map(step => ({ ...step, status: 'completed' })) }, '这几张'));
    assert.strictEqual(contentNode.textContent, '这几张', 'a process trace update must not clear or replace streaming final text');
    assert.strictEqual(contentNode.querySelector('.intent-waiting-surface,.pending-feedback'), null, 'waiting card must stay hidden during final streaming');

    const finalJob = {
      ...snapshot(readyTrace, finalText, 'done'),
      metrics: { durationMs: 120 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.runAgent({
    sessionId: fixture.session.id,
    jobId,
    promptText: '查一下这几张单子的创建人',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: node,
    userMessageId: 'user-current',
  });

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.finalText, finalText);
  const savedAssistant = fixture.calls.savedMessages.at(-1).messages.find(message => message.role === 'assistant');
  assert.strictEqual(savedAssistant.content, finalText, 'canonical assistant content must not retain process narration');
  assert.strictEqual(savedAssistant.html, `<p class="md">${finalText}</p>`, 'completed messages must keep only the final answer');
  assert.strictEqual(contentNode.querySelector('details.agent-process-summary'), null, 'the process card must not reappear after final output starts');
  assert.strictEqual(contentNode.textContent.trim(), finalText, 'final message body must not begin with process narration');
  assert.strictEqual(bubble.querySelector('.agent-live-trace,.pending-feedback,.intent-reasoning-trace'), null, 'final message must not contain a process card');
}

async function testAgentStreamsReasoningAndDoesNotReinsertItAtCompletion() {
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble"><div class="content markdown-body"></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const bubble = node.querySelector('.bubble');
  const contentNode = node.querySelector('.content');
  const fixture = makeFixture({ node });
  const state = fixture.state;
  state.reasoningMode = true;
  const reasoning = reasoningWorkflow.createReasoningWorkflow({
    state,
    document: dom.window.document,
    renderMarkdown: value => '<p>' + formatting.escapeHtml(String(value || '')) + '</p>',
    bindInlineCopyButtons: () => {},
    commitStreamingOutput: () => true,
    scrollToActiveOutput: () => {},
  });
  fixture.deps.textThrottleMs = 0;
  const reasoningScrollOptions = [];
  fixture.deps.updateReasoning = (target, value, options = {}) => {
    reasoningScrollOptions.push(options.skipScroll);
    return reasoning.updateReasoning(target, value, options);
  };
  fixture.deps.clearPendingFeedback = target => {
    target.querySelectorAll?.('.pending-feedback').forEach(element => element.remove());
    target.querySelector?.('.intent-reasoning-trace')?.remove();
  };
  fixture.deps.updateLiveDisplay = (sessionId, item, role, content, options = {}) => {
    item.role = role;
    item.rawText = options.rawText ?? content;
    item.pending = options.pending ? '1' : '';
    fixture.calls.displayUpdates.push({ sessionId, content, options });
    if (!options.pending) return;
    if (options.html) contentNode.innerHTML = String(content || '');
    else {
      node.dataset.streaming = '1';
      node.dataset.sessionId = sessionId;
      contentNode.textContent = String(options.rawText ?? content ?? '');
    }
  };
  fixture.deps.updateMessageContentLight = (target, value, options = {}) => {
    fixture.calls.messageUpdates.push({ value, options });
    if (options.streamKind === 'chat') target.dataset.streaming = '1';
    contentNode.textContent = String(value || '');
  };
  fixture.deps.updateMessage = (target, value, options = {}) => {
    fixture.calls.messageUpdates.push({ html: value, options });
    if (options.html) contentNode.innerHTML = String(value || '');
    else contentNode.textContent = String(value || '');
    target.dataset.outputStarted = '1';
  };
  const runningTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在处理你的请求',
    steps: [{ id: 'stage-understand', stage: 'understand', status: 'running', summary: '理解你的需求' }],
  };
  const snapshot = (message, trace = runningTrace) => ({
    id: 'agentjob-reasoning-stream',
    status: 'running',
    agentTrace: trace,
    data: { choices: [{ message }] },
  });
  const observed = {};
  fixture.deps.startAgentJob = async options => snapshot({ content: '', reasoning_content: '' });
  fixture.deps.waitJobEvent = async options => {
    options.onUpdate(snapshot({ content: '', reasoning_content: '先分析问题' }));
    observed.afterReasoning = {
      panel: node.querySelector('.reasoning-panel'),
      trace: node.querySelector('.intent-reasoning-trace'),
      pending: node.querySelector('.pending-feedback'),
      collapsed: node.querySelector('.reasoning-panel')?.dataset?.collapsed || '',
    };
    const imageTrace = status => ({
      ...runningTrace,
      steps: [
        { ...runningTrace.steps[0], status: 'completed' },
        { id: 'tool-img', stage: 'execute_capability', capability: 'image', toolName: 'image_generate', status },
      ],
    });
    const panel = observed.afterReasoning.panel;
    options.onUpdate(snapshot({ content: '', reasoning_content: '先分析问题' }, imageTrace('running')));
    observed.duringImage = [panel.dataset.collapsed, panel.querySelector('.reasoning-label').textContent];
    observed.storedDuringImage = fixture.liveItem.agentReasoningDone;
    options.onUpdate(snapshot({ content: '', reasoning_content: '先分析问题' }, imageTrace('completed')));
    observed.afterImage = panel.classList.contains('reasoning-done');
    const nextReasoning = '先分析问题\n再准备配文';
    options.onUpdate(snapshot({ content: '', reasoning_content: nextReasoning }, imageTrace('completed')));
    options.onUpdate(snapshot({ content: '', reasoning_content: nextReasoning }, imageTrace('completed')));
    observed.nextRound = [panel.dataset.collapsed, panel.querySelector('.reasoning-label').textContent];
    observed.storedNextRound = fixture.liveItem.agentReasoningDone;
    options.onUpdate(snapshot({ content: '开始回答', reasoning_content: nextReasoning }, imageTrace('completed')));
    const panelAfterText = node.querySelector('.reasoning-panel');
    observed.afterText = {
      panel: panelAfterText,
      samePanel: panelAfterText === observed.afterReasoning.panel,
      done: panelAfterText?.classList?.contains('reasoning-done') === true,
      collapsed: panelAfterText?.dataset?.collapsed || '',
    };
    const finalJob = {
      ...snapshot({ content: '最终回答', reasoning_content: nextReasoning }, { ...runningTrace, status: 'ready', steps: [] }),
      status: 'done',
      metrics: { durationMs: 120 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.runAgent({
    sessionId: fixture.session.id,
    jobId: 'agentjob-reasoning-stream',
    promptText: '请处理这个任务',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: node,
  });

  assert.strictEqual(result.ok, true);
  assert.ok(observed.afterReasoning.panel, 'the first reasoning delta must render the thinking panel while the job is still running');
  assert.strictEqual(observed.afterReasoning.collapsed, '0', 'live reasoning must remain expanded while reasoning streams');
  assert.ok(observed.afterReasoning.trace, 'reasoning deltas must not dismiss the live waiting trace');
  assert.ok(reasoningScrollOptions.length > 0 && reasoningScrollOptions.every(value => value === true),
    'live reasoning must scroll inside its own viewport without moving the waiting panel');
  assert.strictEqual(observed.afterReasoning.pending, null, 'the first reasoning delta must clear pending feedback');
  assert.deepStrictEqual(observed.duringImage, ['0', '正在思考'], 'tool execution must not mark reasoning complete while the job is still running');
  assert.strictEqual(observed.storedDuringImage, false);
  assert.strictEqual(observed.storedNextRound, false);
  assert.strictEqual(observed.afterImage, false, 'a completed tool must not complete the overall reasoning phase');
  assert.deepStrictEqual(observed.nextRound, ['0', '正在思考'], 'reasoning stays active until the final answer starts');
  assert.strictEqual(observed.afterText.samePanel, true, 'the reasoning panel node must survive answer streaming');
  assert.strictEqual(observed.afterText.done, true, 'reasoning must be marked done when the answer starts');
  assert.strictEqual(observed.afterText.collapsed, '1', 'completed reasoning must collapse before the answer finishes');
  assert.strictEqual(node.querySelector('.reasoning-panel'), observed.afterReasoning.panel,
    'finalization must reuse the completed reasoning panel instead of re-inserting it');
  assert.strictEqual(node.querySelector('.reasoning-panel')?.dataset?.collapsed, '1',
    'completion must not reopen or re-collapse the reasoning panel');
  assert.strictEqual(bubble.querySelector('.intent-reasoning-trace'), null);
}

async function testAgentReasoningStartsWhenFirstDeltaFollowsToolExecution() {
  const fixture = makeFixture();
  const updates = [];
  fixture.deps.updateReasoning = (_node, _text, options) => updates.push(options.done);
  fixture.deps.waitJobEvent = async ({ onUpdate }) => {
    const image = { id: 'first-image', stage: 'execute_capability', capability: 'image', status: 'completed' };
    const afterImage = { status: 'running', steps: [image] };
    onUpdate({ status: 'running', agentTrace: afterImage });
    onUpdate({ status: 'running', agentTrace: afterImage, data: { choices: [{ message: { reasoning_content: '准备下一步' } }] } });
    onUpdate({ status: 'running', agentTrace: { ...afterImage, steps: [image, { ...image, id: 'second-image' }] } });
    assert.strictEqual(fixture.liveItem.agentReasoningDone, false, 'tool progress must not complete reasoning while the job is still running');
    onUpdate({ status: 'done', data: { choices: [{ message: { content: '已处理' } }] } });
    assert.strictEqual(fixture.liveItem.agentReasoningDone, true, 'terminal job completion must complete reasoning');
  };
  const result = await agentWorkflow.createAgentWorkflow(fixture.deps).runAgent({
    sessionId: fixture.session.id, liveItem: fixture.liveItem, assistantNode: fixture.node,
    jobId: 'agentjob-first-reasoning-after-tool', promptText: '请处理', responseIndex: 1,
  });
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(updates, [false, true], 'reasoning closes only when the terminal job or final answer ends it');
}

async function testAgentReasoningChunksKeepWaitingTraceDomStable() {
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble"><div class="content markdown-body"></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const contentNode = node.querySelector('.content');
  const fixture = makeFixture({ node });
  const state = fixture.state;
  state.reasoningMode = true;
  const reasoning = reasoningWorkflow.createReasoningWorkflow({
    state,
    document: dom.window.document,
    renderMarkdown: value => '<p>' + formatting.escapeHtml(String(value || '')) + '</p>',
    bindInlineCopyButtons: () => {},
    commitStreamingOutput: () => true,
    scrollToActiveOutput: () => {},
  });
  fixture.deps.textThrottleMs = 0;
  fixture.deps.updateReasoning = reasoning.updateReasoning;
  fixture.deps.clearPendingFeedback = target => {
    target.querySelectorAll?.('.pending-feedback').forEach(element => element.remove());
    target.querySelector?.('.intent-reasoning-trace')?.remove();
  };
  const waitingTraceUpdates = [];
  fixture.deps.updateLiveDisplay = (sessionId, item, role, content, options = {}) => {
    item.role = role;
    item.rawText = options.rawText ?? content;
    item.pending = options.pending ? '1' : '';
    if (!options.pending) return;
    if (options.html) {
      waitingTraceUpdates.push(String(content || ''));
      contentNode.innerHTML = String(content || '');
    } else {
      contentNode.textContent = String(options.rawText ?? content ?? '');
    }
  };
  fixture.deps.updateMessageContentLight = (target, value, options = {}) => {
    if (options.streamKind === 'chat') target.dataset.streaming = '1';
    contentNode.textContent = String(value || '');
  };
  fixture.deps.updateMessage = (target, value, options = {}) => {
    if (options.html) contentNode.innerHTML = String(value || '');
    else contentNode.textContent = String(value || '');
  };
  const runningTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在处理你的请求',
    steps: [{ id: 'stage-understand', stage: 'understand', status: 'running', summary: '理解你的需求' }],
  };
  const snapshot = (message, trace = runningTrace, status = 'running') => ({
    id: 'agentjob-reasoning-stable-trace',
    status,
    agentTrace: trace,
    data: { choices: [{ message }] },
  });
  const observed = {};
  fixture.deps.startAgentJob = async () => snapshot({ content: '', reasoning_content: '' });
  fixture.deps.waitJobEvent = async options => {
    options.onUpdate(snapshot({ content: '', reasoning_content: '第一段思考' }));
    observed.firstTrace = contentNode.querySelector('.intent-reasoning-trace');
    observed.firstTraceTitle = observed.firstTrace?.querySelector('.intent-reasoning-title');
    observed.firstPanel = node.querySelector('.reasoning-panel');
    observed.updatesAfterFirst = waitingTraceUpdates.length;

    options.onUpdate(snapshot({ content: '', reasoning_content: '第一段思考\n第二段思考' }));
    observed.secondTrace = contentNode.querySelector('.intent-reasoning-trace');
    observed.secondTraceTitle = observed.secondTrace?.querySelector('.intent-reasoning-title');
    observed.secondPanel = node.querySelector('.reasoning-panel');
    observed.updatesAfterSecond = waitingTraceUpdates.length;
    observed.reasoningText = observed.secondPanel?.querySelector('.reasoning-content')?.textContent || '';

    const finalJob = {
      ...snapshot(
        { content: '最终回答', reasoning_content: '第一段思考\n第二段思考' },
        { ...runningTrace, status: 'ready' },
        'done',
      ),
      metrics: { durationMs: 120 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.runAgent({
    sessionId: fixture.session.id,
    jobId: 'agentjob-reasoning-stable-trace',
    promptText: '请处理这个任务',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: node,
  });

  assert.strictEqual(result.ok, true);
  assert.ok(observed.firstTrace, 'the waiting trace should remain visible during reasoning');
  assert.strictEqual(observed.secondTrace, observed.firstTrace,
    'reasoning-only deltas must not replace the waiting trace DOM');
  assert.strictEqual(observed.secondTraceTitle, observed.firstTraceTitle,
    'the waiting trace title node must keep its identity while thinking streams');
  assert.strictEqual(observed.updatesAfterSecond, observed.updatesAfterFirst,
    'unchanged waiting trace state must not trigger redundant DOM updates');
  assert.strictEqual(observed.secondPanel, observed.firstPanel,
    'reasoning must keep updating inside the same thinking panel');
  assert.match(observed.reasoningText, /第二段思考/,
    'the second reasoning chunk must still render in the thinking panel');
  dom.window.close();
}

async function testAgentLiveImageHostSurvivesTextStreamingAndCompletion() {
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble"><div class="content markdown-body"></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const contentNode = node.querySelector('.content');
  const fixture = makeFixture({ node });
  const hydratedLiveImages = [];
  fixture.deps.hydrateMessageMedia = target => {
    const image = target?.querySelector?.('img.generated-thumb');
    if (image) hydratedLiveImages.push(image);
  };
  let resolveLiveRendered;
  const liveRendered = new Promise(resolve => { resolveLiveRendered = resolve; });
  let artifactFetches = 0;
  fixture.deps.textThrottleMs = 0;
  fixture.deps.getAgentArtifact = async () => {
    artifactFetches += 1;
    return { type: 'image/png', size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]) };
  };
  const liveImageHtml = images => '<div class="generated-image-grid">' + images.map(item => '<img class="generated-thumb" src="' + formatting.escapeHtml(item.displaySrc || '') + '" data-persisted-src="' + formatting.escapeHtml(item.src || '') + '" />').join('') + '</div>';
  fixture.deps.renderImageResultHtml = images => {
    const html = liveImageHtml(Array.isArray(images) ? images : []);
    if (Array.isArray(images) && images.length) resolveLiveRendered?.();
    return html;
  };
  fixture.deps.imageResultToHtml = async result => ({
    html: liveImageHtml(result.images),
    imageContext: {
      mode: 'image',
      attachments: result.images.map((item, index) => ({ imageId: 'img_' + (index + 1), src: item.src })),
    },
    metaText: '',
  });
  const updateTextWithoutReplacingMedia = (value, pending) => {
    if (pending) node.dataset.streaming = '1';
    let textHost = contentNode.querySelector(':scope > .agent-test-text');
    if (!textHost) {
      textHost = dom.window.document.createElement('div');
      textHost.className = 'agent-test-text';
      const boundary = contentNode.querySelector(':scope > [data-markdown-stream-boundary]');
      contentNode.insertBefore(textHost, boundary);
    }
    textHost.textContent = String(value || '');
  };
  fixture.deps.updateLiveDisplay = (sessionId, item, role, content, options = {}) => {
    item.role = role;
    item.rawText = options.rawText ?? content;
    item.pending = options.pending ? '1' : '';
    fixture.calls.displayUpdates.push({ sessionId, content, options });
    if (!options.pending || options.deferDomUpdate) return;
    if (options.html) contentNode.innerHTML = String(content || '');
    else updateTextWithoutReplacingMedia(options.rawText ?? content, true);
  };
  fixture.deps.updateMessageContentLight = (target, value, options = {}) => {
    fixture.calls.messageUpdates.push({ value, options });
    updateTextWithoutReplacingMedia(value, true);
  };
  fixture.deps.updateMessage = (target, value, options = {}) => {
    fixture.calls.messageUpdates.push({ html: value, options });
    if (options.html) contentNode.innerHTML = String(value || '');
    else {
      [...contentNode.childNodes].forEach(child => {
        if (!child.matches?.('[data-markdown-stream-boundary]')) child.remove();
      });
      const paragraph = dom.window.document.createElement('p');
      paragraph.textContent = String(value || '');
      contentNode.insertBefore(paragraph, contentNode.querySelector(':scope > [data-markdown-stream-boundary]'));
    }
    target.dataset.outputStarted = '1';
  };
  const runningTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在处理你的请求',
    steps: [{ id: 'tool-1', stage: 'execute_capability', status: 'running', summary: '正在生成图片' }],
  };
  const runningJob = {
    id: 'agentjob-image-stream-stable',
    status: 'running',
    agentTrace: runningTrace,
    data: {
      choices: [{ message: { content: '' } }],
      artifacts: [{ id: 'art_img_1', filename: 'live.png', mime: 'image/png', kind: 'image', width: 64, height: 64, byteLength: 3 }],
    },
  };
  const observed = {};
  fixture.deps.startAgentJob = async options => ({
    id: options.jobId,
    status: 'running',
    agentTrace: runningTrace,
    data: { choices: [{ message: { content: '' } }] },
  });
  fixture.deps.waitJobEvent = async options => {
    assert.ok(
      node.querySelector('.intent-reasoning-trace,.pending-feedback'),
      'the waiting surface may be shown before the first image is delivered',
    );
    options.onUpdate(runningJob);
    await liveRendered;
    observed.imageAfterDelivery = contentNode.querySelector('img.generated-thumb');
    assert.ok(observed.imageAfterDelivery, 'the delivered image must render immediately');
    assert.ok(
      hydratedLiveImages.includes(observed.imageAfterDelivery),
      'the delivered image must be hydrated for preview immediately instead of waiting for a page refresh',
    );
    observed.progressAfterDelivery = node.querySelector('.agent-live-trace');
    assert.ok(
      observed.progressAfterDelivery,
      'the live progress card must stay visible while the image task is still running',
    );
    assert.notStrictEqual(fixture.liveItem.outputStarted, true,
      'delivering an intermediate image must not mark the final answer as started');
    options.onUpdate(runningJob);
    assert.strictEqual(node.querySelector('.agent-live-trace'), observed.progressAfterDelivery,
      'later tool progress must update the existing card instead of removing it after an image arrives');
    options.onUpdate({
      ...runningJob,
      data: {
        ...runningJob.data,
        choices: [{ message: { content: '图片说明' } }],
      },
    });
    observed.progressAfterText = node.querySelector('.agent-live-trace');
    assert.strictEqual(observed.progressAfterText, null,
      'the progress card must hide as soon as final answer text starts');
    options.onUpdate({
      ...runningJob,
      data: {
        ...runningJob.data,
        choices: [{ message: { content: '图片说明' } }],
      },
    });
    assert.strictEqual(node.querySelector('.agent-live-trace'), null,
      'late tool progress must not resurrect the card after final answer text started');
    observed.imageAfterText = contentNode.querySelector('img.generated-thumb');
    const finalJob = {
      ...runningJob,
      status: 'done',
      agentTrace: { ...runningTrace, status: 'ready', steps: [] },
      data: {
        choices: [{ message: { content: '图片说明' } }],
        artifacts: runningJob.data.artifacts,
      },
      metrics: { durationMs: 1200 },
    };
    options.onUpdate(finalJob);
    observed.imageAfterFinalUpdate = contentNode.querySelector('img.generated-thumb');
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.runAgent({
    sessionId: fixture.session.id,
    jobId: 'agentjob-image-stream-stable',
    promptText: '画一只猫',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: node,
  });

  assert.strictEqual(result.ok, true);
  assert.strictEqual(artifactFetches, 1);
  assert.strictEqual(observed.imageAfterText, observed.imageAfterDelivery,
    'streaming answer text must update beside the live image without replacing the image node');
  assert.strictEqual(contentNode.querySelector('img.generated-thumb'), observed.imageAfterDelivery,
    'finalization must preserve the already delivered image DOM node');
  assert.ok(contentNode.textContent.includes('图片说明'), 'final answer text must appear with the preserved image');
}

async function testAgentLiveProgressPersistsAcrossMultipleImagesUntilFinalTextStarts() {
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble"><div class="content markdown-body"></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const bubble = node.querySelector('.bubble');
  const contentNode = node.querySelector('.content');
  const fixture = makeFixture({ node });
  fixture.deps.textThrottleMs = 0;
  const firstArtifact = { id: 'art_batch_1', filename: 'batch-1.png', mime: 'image/png', kind: 'image', width: 64, height: 64, byteLength: 3 };
  const secondArtifact = { id: 'art_batch_2', filename: 'batch-2.png', mime: 'image/png', kind: 'image', width: 64, height: 64, byteLength: 3 };
  let resolveFirstRendered;
  let resolveSecondRendered;
  const firstRendered = new Promise(resolve => { resolveFirstRendered = resolve; });
  const secondRendered = new Promise(resolve => { resolveSecondRendered = resolve; });
  let renderOptions = null;
  const renderBase = fixture.deps.renderImageResultHtml;
  fixture.deps.renderImageResultHtml = (images, options = {}) => {
    renderOptions = options;
    const html = renderBase(images);
    if (images.length === 1) resolveFirstRendered?.();
    if (images.length >= 2) resolveSecondRendered?.();
    return html;
  };
  const trace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在生成图片',
    steps: [{
      id: 'tool-image',
      stage: 'execute_capability',
      status: 'running',
      capability: 'image',
      label: '生成图片（本次 2 张）',
      summary: '正在生成 2 张图片',
      requestedCount: 2,
      requestedTotal: 2,
      taskLimit: 16,
    }],
  };
  const baseJob = {
    id: 'agentjob-image-batch-progress',
    status: 'running',
    agentTrace: trace,
    data: { choices: [{ message: { content: '' } }], artifacts: [] },
  };
  const observed = {};
  fixture.deps.startAgentJob = async options => ({ ...baseJob, id: options.jobId });
  fixture.deps.waitJobEvent = async options => {
    const initialTitle = bubble.querySelector('.agent-live-trace .intent-reasoning-title')?.textContent || '';
    assert.strictEqual(initialTitle, '正在生成图片(0/2)', 'the waiting panel must use the requested image count before any image arrives');
    options.onUpdate({ ...baseJob, data: { ...baseJob.data, artifacts: [firstArtifact] } });
    await firstRendered;
    observed.cardAfterFirst = bubble.querySelector('.agent-live-trace');
    observed.titleAfterFirst = bubble.querySelector('.agent-live-trace .intent-reasoning-title')?.textContent || '';
    observed.imageAfterFirst = contentNode.querySelector('img.generated-thumb');
    assert.ok(observed.cardAfterFirst?.querySelector('.agent-tool-progress'),
      'progress card must remain visible after the first image arrives');
    assert.ok(observed.imageAfterFirst, 'first image must render immediately');
    assert.notStrictEqual(fixture.liveItem.outputStarted, true);

    options.onUpdate({
      ...baseJob,
      agentTrace: { ...trace, progressText: '第 1 张已完成，继续生成下一张' },
      data: { ...baseJob.data, artifacts: [firstArtifact, secondArtifact] },
    });
    await secondRendered;
    observed.cardAfterSecond = bubble.querySelector('.agent-live-trace');
    observed.titleAfterSecond = bubble.querySelector('.agent-live-trace .intent-reasoning-title')?.textContent || '';
    observed.imagesAfterSecond = [...contentNode.querySelectorAll('img.generated-thumb')];
    assert.strictEqual(observed.cardAfterSecond, observed.cardAfterFirst,
      'the existing progress card must be updated in place while more images arrive');
    assert.strictEqual(observed.imagesAfterSecond.length, 2, 'both delivered images must remain visible');
    assert.strictEqual(observed.imagesAfterSecond[0], observed.imageAfterFirst,
      'delivering a second image must not replace the first image node');

    options.onUpdate({
      ...baseJob,
      agentTrace: { ...trace, steps: [{ ...trace.steps[0], summary: '继续生成第 2 张图片' }] },
      data: { ...baseJob.data, artifacts: [firstArtifact, secondArtifact] },
    });
    assert.ok(bubble.querySelector('.agent-live-trace'),
      'a later running trace must keep the progress card visible while images are still in flight');

    options.onUpdate({
      ...baseJob,
      data: { ...baseJob.data, choices: [{ message: { content: '两张图片已生成。' } }] },
    });
    observed.cardAfterText = bubble.querySelector('.agent-live-trace');
    assert.strictEqual(observed.cardAfterText, null,
      'real final-answer text must hide the progress card immediately');

    const finalJob = {
      ...baseJob,
      status: 'done',
      agentTrace: { ...trace, status: 'ready', steps: trace.steps.map(step => ({ ...step, status: 'completed' })) },
      data: {
        choices: [{ message: { content: '两张图片已生成。' } }],
        artifacts: [firstArtifact, secondArtifact],
      },
      metrics: { durationMs: 1500 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.runAgent({
    sessionId: fixture.session.id,
    jobId: 'agentjob-image-batch-progress',
    promptText: '生成两张图片',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: node,
  });

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.images, 2);
  assert.strictEqual(observed.cardAfterText, null);
  assert.strictEqual(observed.titleAfterFirst, '正在生成图片(1/2)',
    'the waiting panel title must include the live generated-count progress');
  assert.strictEqual(observed.titleAfterSecond, '正在生成图片(2/2)');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(renderOptions || {}, 'taskLimit'), false,
    'live Agent images must not render a separate progress bar outside the waiting panel');
}

async function testResumeAgentJobShowsRestoredImagesWithProgressWhileRunning() {
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble"><div class="content markdown-body"></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const bubble = node.querySelector('.bubble');
  const contentNode = node.querySelector('.content');
  const artifacts = [
    { id: 'art_resume_progress_1', filename: 'resume-1.png', mime: 'image/png', kind: 'image', width: 64, height: 64, byteLength: 3 },
    { id: 'art_resume_progress_2', filename: 'resume-2.png', mime: 'image/png', kind: 'image', width: 64, height: 64, byteLength: 3 },
  ];
  const liveItem = {
    id: 'display-resume-progress',
    role: 'assistant',
    rawText: '正在处理你的请求',
    html: '',
    pending: '1',
    responseIndex: '1',
    jobId: 'agentjob-resume-progress',
    outputStarted: false,
  };
  const session = {
    id: 'session-resume-progress',
    messages: [{ id: 'user-resume-progress', role: 'user', content: '生成两张图片', rawText: '生成两张图片', messageIndex: '0' }],
    display: [liveItem],
  };
  const fixture = makeFixture({ session, liveItem, node });
  const runningTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在生成图片',
    steps: [{
      id: 'tool-resume-image',
      stage: 'execute_capability',
      status: 'running',
      capability: 'image',
      label: '生成图片（本次 2 张）',
      summary: '正在生成 2 张图片',
      requestedCount: 2,
      requestedTotal: 2,
      taskLimit: 16,
    }],
  };
  fixture.calls.persistedStorage.set(session.id, {
    id: liveItem.jobId,
    kind: 'agent',
    prompt: '生成两张图片',
    startedAt: Date.now() - 1500,
    displayItemId: liveItem.id,
    responseIndex: 1,
    submissionId: 'submit-resume-progress',
    agentTrace: runningTrace,
    artifacts,
    images: artifacts.map((artifact, index) => ({
      artifactId: artifact.id,
      src: 'indexeddb://resume-progress-' + (index + 1),
      filename: artifact.filename,
      name: artifact.filename,
      type: artifact.mime,
      mime: artifact.mime,
      kind: artifact.kind,
      ordinal: index + 1,
      width: artifact.width,
      height: artifact.height,
      updatedAt: 1000 + index,
    })),
  });
  fixture.state.activeRuns.clear();
  let resolveImageRendered;
  const imageRendered = new Promise(resolve => { resolveImageRendered = resolve; });
  const renderBase = fixture.deps.renderImageResultHtml;
  fixture.deps.renderImageResultHtml = images => {
    const html = renderBase(images);
    if (images.length === 2) resolveImageRendered?.();
    return html;
  };
  fixture.deps.textThrottleMs = 0;
  let releaseJob;
  const jobGate = new Promise(resolve => { releaseJob = resolve; });
  const runningJob = {
    id: liveItem.jobId,
    status: 'running',
    agentTrace: runningTrace,
    data: { choices: [{ message: { content: '' } }], artifacts },
  };
  fixture.deps.getAgentJob = async () => {
    await jobGate;
    return runningJob;
  };
  fixture.deps.waitJobEvent = async options => {
    const finalJob = {
      ...runningJob,
      status: 'done',
      agentTrace: { ...runningTrace, status: 'ready', steps: runningTrace.steps.map(step => ({ ...step, status: 'completed' })) },
      data: { choices: [{ message: { content: '' } }], artifacts },
      metrics: { durationMs: 1200 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const resumePromise = workflow.resumeAgentJob(session.id);
  await imageRendered;
  await new Promise(resolve => setImmediate(resolve));
  const observed = {
    imagesBeforeServer: contentNode.querySelectorAll('img.generated-thumb').length,
    cardBeforeServer: bubble.querySelector('.agent-live-trace'),
    titleBeforeServer: bubble.querySelector('.agent-live-trace .intent-reasoning-title')?.textContent || '',
    outputStarted: fixture.liveItem.outputStarted,
    datasetOutputStarted: node.dataset.outputStarted,
  };
  assert.strictEqual(observed.imagesBeforeServer, 2, 'restored snapshot images must render immediately');
  assert.ok(observed.cardBeforeServer?.querySelector('.agent-tool-progress'),
    'restored running image tasks must keep a visible progress card');
  assert.strictEqual(observed.titleBeforeServer, '正在生成图片(2/2)',
    'restored image counts must use the requested image total in the waiting panel title');
  assert.notStrictEqual(observed.outputStarted, true);
  assert.notStrictEqual(observed.datasetOutputStarted, '1');

  releaseJob();
  const result = await resumePromise;
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.images, 2);
}

async function testAgentWorkflowNeverResurrectsLiveTraceAfterTextStarts() {
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble-wrap"><div class="bubble"><div class="content markdown-body"></div></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const bubble = node.querySelector('.bubble');
  const contentNode = node.querySelector('.content');
  const fixture = makeFixture({
    node,
    deps: {
      textThrottleMs: 0,
      scrollIntentReasoningToCurrent: () => true,
      updateLiveDisplay: (sessionId, item, role, content, options = {}) => {
        item.role = role;
        item.rawText = options.rawText ?? content;
        item.pending = options.pending ? '1' : '';
        if (options.html) contentNode.innerHTML = String(content || '');
        else contentNode.textContent = String(content || '');
      },
      updateMessageContentLight: (target, value) => {
        contentNode.textContent = String(value || '');
      },
      updateMessage: (target, value, options = {}) => {
        if (options.html) contentNode.innerHTML = String(value || '');
        else contentNode.textContent = String(value || '');
      },
    },
  });
  const runningTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在处理你的请求',
    steps: [{ id: 'stage-understand', stage: 'understand', status: 'running', summary: '理解你的需求' }],
  };
  const toolTrace = {
    ...runningTrace,
    steps: [
      { id: 'stage-understand', stage: 'understand', status: 'completed', summary: '已完成理解' },
      {
        id: 'tool-call_fail',
        stage: 'execute_capability',
        status: 'running',
        capability: 'mcp',
        label: '查询订单',
        summary: '正在调用能力：查询订单',
      },
    ],
  };
  const jobId = 'agentjob-trace-fail';
  fixture.deps.startAgentJob = async options => ({
    id: options.jobId,
    status: 'running',
    agentTrace: runningTrace,
    data: { choices: [{ message: { content: '' } }] },
  });
  fixture.deps.waitJobEvent = async options => {
    const snapshot = (trace, content, status = 'running') => ({
      id: jobId,
      status,
      agentTrace: trace,
      data: { choices: [{ message: { content } }] },
    });
    options.onUpdate(snapshot(runningTrace, ''));
    options.onUpdate(snapshot(toolTrace, '处理中'));
    assert.strictEqual(
      contentNode.querySelector('.intent-waiting-surface,.pending-feedback'),
      null,
      'running tool metadata must not keep the waiting panel inside text that has already started',
    );
    assert.strictEqual(
      bubble.querySelector('.agent-live-trace'),
      null,
      'a running tool after streamed text must not resurrect the execution card',
    );
    const failed = {
      ...snapshot({ ...toolTrace, status: 'failed' }, '处理中', 'error'),
      error: { message: '模型服务暂时不可用，请稍后重试。' },
    };
    options.onUpdate(failed);
    return failed;
  };
  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);

  await assert.rejects(
    workflow.runAgent({
      sessionId: fixture.session.id,
      jobId,
      promptText: '查询订单',
      responseIndex: 1,
      liveItem: fixture.liveItem,
      assistantNode: node,
      userMessageId: 'user-current',
    }),
    error => error?.terminalJob === true,
  );
  assert.strictEqual(bubble.querySelector('.agent-live-trace'), null, 'terminal failure must clear the live trace host');
}

async function testRunAgentScrollsLongWaitingTraceToCurrentStep() {
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble-wrap"><div class="bubble"><div class="content markdown-body"></div></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const fixture = makeFixture({ node });
  fixture.deps.intentReasoningHtml = (trace, options) => {
    const rendered = formatting.intentReasoningHtml(trace, options);
    fixture.calls.traceHtml.push(String(rendered?.html || ''));
    return rendered;
  };
  const scrollCalls = [];
  fixture.deps.scrollIntentReasoningToCurrent = node => {
    scrollCalls.push(node);
    return true;
  };
  const steps = Array.from({ length: 7 }, (_, index) => ({
    id: 'scroll-step-' + index,
    stage: index === 6 ? 'execute_capability' : 'understand',
    status: index === 6 ? 'running' : 'completed',
    capability: index === 6 ? 'mcp' : '',
    serverName: index === 6 ? 'AuthineX 工单' : '',
    label: index === 6 ? '查询工单' : '',
    toolName: index === 6 ? 'query' : '',
    summary: index === 6 ? '正在调用能力：查询工单' : '已完成理解',
  }));
  const runningTrace = { schema_version: 'agent_trace.v1', status: 'running', title: '正在处理你的请求', steps };
  const readyTrace = { ...runningTrace, status: 'ready', steps: steps.map(step => ({ ...step, status: 'completed' })) };
  const finalJob = {
    id: 'agentjob-scroll-test',
    status: 'done',
    agentTrace: readyTrace,
    data: { choices: [{ message: { content: '处理完成' } }] },
    metrics: { durationMs: 800 },
  };
  fixture.deps.startAgentJob = async options => ({
    id: options.jobId,
    status: 'running',
    agentTrace: runningTrace,
    data: { choices: [{ message: { content: '' } }] },
  });
  fixture.deps.waitJobEvent = async options => {
    const liveHost = node.querySelector('.agent-live-trace');
    assert.ok(liveHost, 'the tool trace must render into the execution card host');
    assert.ok(fixture.calls.traceHtml.some(html => html.includes('is-scrollable')));
    assert.ok(fixture.calls.traceHtml.some(html => html.includes('MCP · AuthineX 工单 · 工具：query')));
    assert.ok(scrollCalls.length >= 1, 'every waiting trace render must ask the scroll helper to reveal the current step');
    assert.ok(scrollCalls.every(target => target === node || target === liveHost));
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  await workflow.runAgent({
    sessionId: fixture.session.id,
    jobId: 'agentjob-scroll-test',
    promptText: '查询工单',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: fixture.node,
    userMessageId: 'user-current',
  });


}

async function testFinalizeArtifactCombinesAgentTextAndImage() {
  const fixture = makeFixture();
  let imageInput = null;
  fixture.deps.imageResultToHtml = async (result, elapsedText, options) => {
    imageInput = { result, elapsedText, options };
    return {
      html: '<figure class="generated-image"><img src="indexeddb://img-1"></figure>',
      imageContext: { mode: 'image', images: [{ src: 'indexeddb://img-1' }] },
      metaText: `RT ${elapsedText}`,
    };
  };
  fixture.deps.startAgentJob = async options => ({
    id: options.jobId,
    status: 'running',
    data: { choices: [{ message: { content: '' } }] },
    agentTrace: agentWorkflow.createInitialTrace(),
  });
  fixture.deps.waitJobEvent = async options => {
    const finalJob = {
      id: 'agentjob-image-test',
      status: 'done',
      agentTrace: { status: 'ready', title: '正在处理你的请求', steps: [{ id: 'compose', stage: 'compose', status: 'completed', summary: '整理回答' }] },
      data: {
        choices: [{ message: { content: '图片已经生成。' } }],
        artifacts: [{ id: 'artifact-1', filename: 'result.png', mime: 'image/png', kind: 'image', width: 512, height: 512 }],
      },
      metrics: { durationMs: 1500 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.runAgent({
    sessionId: fixture.session.id,
    jobId: 'agentjob-image-test',
    submissionId: 'submit-image',
    promptText: '生成一张图',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: fixture.node,
    onDurableHandoff: () => {},
  });

  assert.strictEqual(result.images, 1);
  assert.ok(imageInput);
  assert.strictEqual(imageInput.options.imageTaskLimit, contract.AGENT_IMAGE_TASK_MAX,
    'completed Agent image results must persist the per-task image limit');
  assert.strictEqual(imageInput.result.images[0].src, 'indexeddb://agent-artifact-1');
  assert.strictEqual(imageInput.result.images[0].persistedSrc, 'indexeddb://agent-artifact-1');
  assert.ok(fixture.calls.displayUpdates.some(item => String(item.content || '').includes('generated-image-grid')), 'image must be rendered live as soon as it is delivered');
  assert.ok(fixture.calls.savedSnapshots.some(snapshot => snapshot?.images?.length === 1), 'delivered image identity must be persisted before the job completes');
  const assistant = fixture.calls.savedMessages.at(-1).messages.find(message => message.role === 'assistant');
  assert.strictEqual(assistant.agentText, '图片已经生成。');
  const finalMessageUpdate = [...fixture.calls.messageUpdates].reverse().find(item => item.options?.rawText === '图片已经生成。');
  assert.ok(finalMessageUpdate, 'final image answer should reach the DOM update path');
  assert.notStrictEqual(finalMessageUpdate.options.skipSave, true, 'completed image text messages must enable message actions');
  assert.ok(assistant.html.includes('<p class="md">图片已经生成。</p>'));
  assert.ok(assistant.html.includes('<figure class="generated-image">'));
  assert.ok(assistant.imageContext.includes('indexeddb://img-1'));
  assert.ok(!assistant.html.includes('base64'));
  assert.ok(!JSON.stringify(result.snapshot.agentTrace).includes('data:image/'));
  assert.strictEqual(fixture.calls.persistedImages.length, 1, 'a live image must be persisted exactly once');
  assert.deepStrictEqual(
    fixture.calls.disposedJobs,
    [['agent', 'agentjob-image-test']],
    'the consumed server Agent job must be disposed immediately after local commit',
  );
}

async function testAgentDisplaysGeneratedImageBeforeJobCompletes() {
  const fixture = makeFixture();
  let resolveLiveRendered = null;
  const liveRendered = new Promise(resolve => { resolveLiveRendered = resolve; });
  let artifactFetches = 0;
  fixture.deps.getAgentArtifact = async () => {
    artifactFetches += 1;
    return { type: 'image/png', size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]) };
  };
  fixture.deps.renderImageResultHtml = images => {
    const html = `<div class="generated-image-grid">${(Array.isArray(images) ? images : []).map(item => `<img class="generated-thumb" src="${formatting.escapeHtml(item.displaySrc || '')}" data-persisted-src="${formatting.escapeHtml(item.src || '')}" />`).join('')}</div>`;
    if (Array.isArray(images) && images.length) resolveLiveRendered?.();
    return html;
  };
  fixture.deps.imageResultToHtml = async result => ({
    html: `<div class="final-image">${result.images.map(item => `<img src="${item.src}" />`).join('')}</div>`,
    imageContext: {
      mode: 'image',
      attachments: result.images.map((item, index) => ({ imageId: `img_${index + 1}`, src: item.src })),
    },
    metaText: '',
  });
  const runningTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在处理你的请求',
    steps: [{ id: 'tool-1', stage: 'execute_capability', status: 'running', summary: '正在生成图片' }],
  };
  const runningJob = {
    id: 'agentjob-live-image',
    status: 'running',
    agentTrace: runningTrace,
    data: {
      choices: [{ message: { content: '' } }],
      artifacts: [{ id: 'art_img_1', filename: 'live.png', mime: 'image/png', kind: 'image', width: 64, height: 64, byteLength: 3 }],
    },
  };
  fixture.deps.startAgentJob = async options => ({
    id: options.jobId,
    status: 'running',
    agentTrace: runningTrace,
    data: { choices: [{ message: { content: '' } }] },
  });
  fixture.deps.waitJobEvent = async options => {
    options.onUpdate(runningJob);
    await liveRendered;
    assert.ok(
      fixture.calls.displayUpdates.some(item => String(item.content || '').includes('generated-image-grid')),
      'generated image must be persisted and rendered while the job is still running',
    );
    assert.strictEqual(fixture.liveItem.pending, '1');
    const finalJob = {
      ...runningJob,
      status: 'done',
      agentTrace: { ...runningTrace, status: 'ready', steps: [] },
      data: {
        choices: [{ message: { content: '图片已经生成。' } }],
        artifacts: runningJob.data.artifacts,
      },
      metrics: { durationMs: 1200 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.runAgent({
    sessionId: fixture.session.id,
    jobId: 'agentjob-live-image',
    promptText: '画一只猫',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: fixture.node,
  });

  assert.strictEqual(artifactFetches, 1);
  assert.strictEqual(result.images, 1);
  assert.strictEqual(fixture.calls.persistedImages.length, 1, 'the live Blob must not be downloaded or persisted twice');
  const assistant = fixture.calls.savedMessages.at(-1).messages.find(message => message.role === 'assistant');
  assert.ok(assistant.imageContext.includes('indexeddb://agent-artifact-1'));
  assert.deepStrictEqual(
    fixture.calls.disposedJobs,
    [['agent', 'agentjob-live-image']],
    'terminal finalization must dispose the consumed Agent job',
  );
}

async function testResumeAgentJobFinalizesWithoutRestarting() {
  const session = {
    id: 'session-resume',
    messages: [{ id: 'user-resume', role: 'user', content: '请继续', rawText: '请继续', messageIndex: '0' }],
    display: [{ id: 'display-resume', role: 'assistant', rawText: '正在处理你的请求', pending: '1', responseIndex: '1', jobId: 'agentjob-resume-test' }],
  };
  const fixture = makeFixture({ session });
  fixture.calls.persistedStorage.set(session.id, {
    id: 'agentjob-resume-test',
    kind: 'agent',
    prompt: '请继续',
    startedAt: Date.now() - 1000,
    displayItemId: 'display-resume',
    responseIndex: 1,
    submissionId: 'submit-resume',
    userMessageId: 'user-resume',
    turnId: 'turn-resume',
  });
  fixture.state.activeRuns.clear();
  let startCalls = 0;
  let getCalls = 0;
  fixture.deps.startAgentJob = async () => { startCalls += 1; throw new Error('resume must not restart'); };
  fixture.deps.getAgentJob = async () => {
    getCalls += 1;
    return {
      id: 'agentjob-resume-test',
      status: 'done',
      agentTrace: { status: 'ready', title: '正在处理你的请求', steps: [{ id: 'compose', stage: 'compose', status: 'completed', summary: '整理回答' }] },
      data: { choices: [{ message: { content: '恢复后的回答' } }] },
      metrics: { durationMs: 800 },
    };
  };
  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.resumeAgentJob(session.id);

  assert.strictEqual(result.finalText, '恢复后的回答');
  assert.strictEqual(startCalls, 0);
  assert.strictEqual(getCalls, 1);
  const settled = fixture.calls.settled.at(-1);
  assert.ok(settled);
  assert.strictEqual(settled[1].outcome, 'completed');
  assert.strictEqual(settled[1].jobKind, 'agent');
  assert.strictEqual(settled[1].jobId, 'agentjob-resume-test');
  assert.strictEqual(fixture.calls.persistedStorage.has(session.id), false);
  assert.strictEqual(fixture.state.followingAgentJobs.size, 0);
  assert.deepStrictEqual(fixture.calls.disposedJobs, [['agent', 'agentjob-resume-test']]);
  const assistant = fixture.calls.savedMessages.at(-1).messages.find(message => message.role === 'assistant');
  assert.strictEqual(assistant.agentText, '恢复后的回答');

  fixture.calls.persistedStorage.set(session.id, {
    id: 'agentjob-resume-test',
    kind: 'agent',
    prompt: '请继续',
    displayItemId: 'display-resume',
    responseIndex: 1,
  });
  fixture.state.followingAgentJobs.add('agentjob-resume-test');
  const duplicate = await workflow.resumeAgentJob(session.id);
  assert.strictEqual(duplicate, false);
  assert.strictEqual(getCalls, 1, 'a live follower must not open a duplicate recovery stream');
}

async function testResumeAgentJobChecksTheSameJobWhenTheEventStreamFailsToOpen() {
  const jobId = 'agentjob-resume-disconnected';
  const requests = [];
  let disconnected = false;
  class DisconnectedEventSource {
    constructor() {
      queueMicrotask(() => {
        disconnected = true;
        this.onerror();
      });
    }
    addEventListener() {}
    close() {}
  }
  const fixture = makeFixture({ deps: {
    // Browser composition supplies the service, not a standalone getAgentJob.
    getAgentJob: undefined,
    agentService,
    agentPollIntervalMs: 0,
    startAgentJob: () => assert.fail('recovery must never restart an accepted task'),
    fetchImpl: async (url, options) => {
      requests.push([options.method, url]);
      return Response.json({
        id: jobId,
        status: disconnected ? 'done' : 'running',
        data: { choices: [{ message: { content: disconnected ? '恢复后的回答' : '' } }] },
      });
    },
    waitJobEvent: ({ url, onUpdate, ...options }) => jobWorkflow.waitJobEvent(url, onUpdate, {
      ...options, EventSource: DisconnectedEventSource,
    }),
  } });
  const { session, state, liveItem, calls } = fixture;
  state.activeRuns.clear();
  calls.persistedStorage.set(session.id, {
    id: jobId, kind: 'agent', handoffAccepted: true, displayItemId: liveItem.id, responseIndex: 1,
  });
  const result = await agentWorkflow.createAgentWorkflow(fixture.deps).resumeAgentJob(session.id);
  assert.deepStrictEqual(calls.errors.map(entry => entry.error.message), []);
  assert.strictEqual(result.finalText, '恢复后的回答');
  assert.ok(requests.length >= 2);
  for (const request of requests) assert.deepStrictEqual(request, ['GET', '/api/agent-jobs/' + jobId]);
  assert.strictEqual(calls.settled.at(-1)[1].outcome, 'completed');
  assert.strictEqual(session.messages[1].content, result.finalText);
  assert.strictEqual(calls.persistedStorage.has(session.id), false);
  assert.deepStrictEqual(calls.disposedJobs, [['agent', jobId]]);
}

async function testResumeAgentJobPreservesStreamedOutput() {
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble"><div class="content markdown-body"></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const bubble = node.querySelector('.bubble');
  const contentNode = node.querySelector('.content');
  const liveItem = {
    id: 'display-resume-streamed',
    role: 'assistant',
    rawText: 'streamed partial answer',
    html: '',
    pending: '1',
    responseIndex: '1',
    jobId: 'agentjob-resume-streamed',
  };
  const session = {
    id: 'session-resume-streamed',
    messages: [{ id: 'user-resume-streamed', role: 'user', content: 'continue', rawText: 'continue', messageIndex: '0' }],
    display: [liveItem],
  };
  const fixture = makeFixture({
    session,
    liveItem,
    node,
    deps: {
      textThrottleMs: 0,
      updateLiveDisplay: (sessionId, item, role, content, options = {}) => {
        item.role = role;
        item.rawText = options.rawText ?? content;
        item.pending = options.pending ? '1' : '';
        if (options.deferDomUpdate) return;
        if (options.html) contentNode.innerHTML = String(content || '');
        else contentNode.textContent = String(options.rawText ?? content ?? '');
      },
    },
  });
  contentNode.textContent = 'streamed partial answer';
  fixture.calls.persistedStorage.set(session.id, {
    id: liveItem.jobId,
    kind: 'agent',
    prompt: 'continue',
    startedAt: Date.now() - 500,
    displayItemId: liveItem.id,
    responseIndex: 1,
    submissionId: 'submit-resume-streamed',
  });
  fixture.state.activeRuns.clear();
  let startCalls = 0;
  fixture.deps.startAgentJob = async () => { startCalls += 1; throw new Error('resume must not restart'); };
  fixture.deps.getAgentJob = async () => ({
    id: liveItem.jobId,
    status: 'running',
    agentTrace: {
      status: 'running',
      title: 'working',
      steps: [{ id: 'running', stage: 'compose', status: 'running', summary: 'working' }],
    },
    data: { choices: [{ message: { content: 'streamed partial answer' } }] },
  });
  const observed = {};
  fixture.deps.waitJobEvent = async options => {
    observed.rawText = liveItem.rawText;
    observed.outputStarted = liveItem.outputStarted;
    observed.waiting = bubble.querySelector('.intent-reasoning-trace,.pending-feedback,.agent-live-trace');
    observed.visibleText = contentNode.textContent;
    const finalJob = {
      id: liveItem.jobId,
      status: 'done',
      agentTrace: { status: 'ready', title: 'done', steps: [] },
      data: { choices: [{ message: { content: 'completed answer' } }] },
      metrics: { durationMs: 100 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };
  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.resumeAgentJob(session.id);

  assert.strictEqual(result.ok, true);
  assert.strictEqual(startCalls, 0);
  assert.strictEqual(observed.rawText, 'streamed partial answer',
    'recovery must preserve text that already streamed instead of replacing it with a waiting state');
  assert.strictEqual(observed.outputStarted, true,
    'recovery must retain the output-started state for an already visible answer');
  assert.strictEqual(observed.waiting, null,
    'recovery must not reinsert a waiting panel once output is visible');
  assert.strictEqual(observed.visibleText, 'streamed partial answer');
}

async function testRunAgentTerminalFailureDisposesConsumedServerJob() {
  const fixture = makeFixture();
  fixture.deps.startAgentJob = async ({ jobId }) => ({
    id: jobId,
    status: 'running',
    data: { choices: [{ message: { content: '' } }] },
    agentTrace: agentWorkflow.createInitialTrace(),
  });
  fixture.deps.waitJobEvent = async options => {
    const failed = {
      id: 'agentjob-terminal-fail',
      status: 'error',
      error: { message: '模型服务暂时不可用，请稍后重试。' },
      data: { choices: [{ message: { content: '' } }] },
    };
    options.onUpdate(failed);
    return failed;
  };
  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);

  await assert.rejects(
    workflow.runAgent({
      sessionId: fixture.session.id,
      jobId: 'agentjob-terminal-fail',
      promptText: '普通问题',
      responseIndex: 1,
      liveItem: fixture.liveItem,
      assistantNode: fixture.node,
    }),
    error => error?.terminalJob === true,
  );
  assert.deepStrictEqual(
    fixture.calls.disposedJobs,
    [['agent', 'agentjob-terminal-fail']],
    'a terminal Agent failure must release the server job instead of leaving it for TTL cleanup',
  );
}

function testTraceProjectionStripsSensitiveFields() {
  const html = agentWorkflow.traceToHtml({
    status: 'running',
    title: '正在处理你的请求',
    steps: [{
      stage: 'execute_capability',
      status: 'running',
      summary: '正在调用能力：查询工单',
      token: 'ahx_secret_token_value',
      url: 'https://secret.example.test/mcp',
      rawArgs: { ticket: 'secret-argument' },
      rawResult: 'secret-tool-output',
    }],
    extra: 'secret-extra',
  }, { intentReasoningHtml: formatting.intentReasoningHtml });

  assert.ok(html.includes('intent-reasoning-trace'));
  assert.ok(html.includes('查询工单'));
  assert.ok(!html.includes('正在调用能力：'));
  assert.ok(!html.includes('ahx_secret_token_value'));
  assert.ok(!html.includes('secret.example.test'));
  assert.ok(!html.includes('secret-argument'));
  assert.ok(!html.includes('secret-tool-output'));
  assert.ok(!html.includes('secret-extra'));
}

function testTraceToHtmlShowsDynamicStatusAndMcpIdentityWithoutSensitiveData() {
  const trace = {
    status: 'running',
    title: '正在处理你的请求',
    steps: [{
      id: 'tool-1',
      stage: 'execute_capability',
      status: 'running',
      capability: 'mcp',
      label: '查询工单',
      serverName: 'AuthineX 工单',
      toolName: 'query',
      summary: '正在调用能力：查询工单',
      token: 'ahx_secret_token_value',
      rawArgs: { ticket: 'secret-argument' },
    }],
  };
  const html = agentWorkflow.traceToHtml(trace, { intentReasoningHtml: formatting.intentReasoningHtml });
  assert.ok(/<details[^>]*\bopen\b/.test(html), 'live waiting traces must start expanded');
  assert.ok(html.includes('正在调用 MCP 工具'));
  assert.ok(html.includes('MCP · AuthineX 工单 · 工具：query'));
  assert.ok(html.includes('>查询工单<'));
  assert.ok(!html.includes('MCP：AuthineX 工单'));
  assert.ok(!html.includes('正在调用能力：查询工单'));
  assert.ok(html.includes('进行中'));
  assert.ok(html.includes('MCP'));
  assert.ok(!html.includes('ahx_secret_token_value'));
  assert.ok(!html.includes('secret-argument'));
  assert.strictEqual(agentWorkflow.traceDisplayTitle(trace), '正在调用 MCP 工具');
  assert.strictEqual(agentWorkflow.traceDisplayTitle({ ...trace, status: 'ready' }), '已完成处理');
  assert.strictEqual(agentWorkflow.traceDisplayTitle({ ...trace, status: 'failed' }), '处理未完成');
  assert.strictEqual(agentWorkflow.traceDisplayTitle({ ...trace, status: 'cancelled' }), '任务已停止');
  const summaryHtml = agentWorkflow.traceToHtml(
    { ...trace, status: 'ready', steps: trace.steps.map(step => ({ ...step, status: 'completed' })) },
    { intentReasoningHtml: formatting.intentReasoningHtml },
    { collapsed: true, variant: 'summary' },
  );
  assert.ok(summaryHtml.includes('agent-process-summary'));
  assert.ok(!/<details[^>]*\bopen\b/.test(summaryHtml), 'completed process summaries must start collapsed');
  assert.ok(summaryHtml.includes('已完成处理'));
}


function testAgentTraceTitleUsesRequestedImageCountAcrossCalls() {
  const oneImage = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在生成图片',
    steps: [{
      id: 'tool-image-one',
      stage: 'execute_capability',
      status: 'running',
      capability: 'image',
      label: '生成图片（本次 1 张）',
      summary: '正在生成 1 张图片',
      requestedCount: 1,
      requestedTotal: 1,
      taskLimit: 16,
    }],
  };
  assert.strictEqual(
    agentWorkflow.traceDisplayTitle(oneImage, { imageProgress: { generated: 0, limit: 16 } }),
    '正在生成图片(0/1)',
    'a one-image request must show one instead of the 16-image task cap',
  );
  assert.strictEqual(
    agentWorkflow.traceDisplayTitle(oneImage, { imageProgress: { generated: 1, limit: 16 } }),
    '正在生成图片(1/1)',
  );
  const multiCall = {
    ...oneImage,
    steps: [
      {
        id: 'tool-image-first',
        stage: 'execute_capability',
        status: 'completed',
        capability: 'image',
        label: '生成图片（本次 4 张）',
        summary: '本次生成 4 张，任务累计已生成 4 / 16 张',
        requestedCount: 4,
        requestedTotal: 6,
        generatedCount: 4,
        taskLimit: 16,
      },
      {
        id: 'tool-image-next',
        stage: 'execute_capability',
        status: 'running',
        capability: 'image',
        label: '生成图片（本次 2 张）',
        summary: '正在生成 2 张图片',
        requestedCount: 2,
        requestedTotal: 6,
        taskLimit: 16,
      },
    ],
  };
  assert.strictEqual(
    agentWorkflow.traceDisplayTitle(multiCall, { imageProgress: { generated: 4, limit: 16 } }),
    '正在生成图片(4/6)',
    'multi-call progress must accumulate completed images and the current call target',
  );
  const overLimit = {
    ...oneImage,
    steps: [{
      ...oneImage.steps[0],
      label: '生成图片（本次 4 张）',
      summary: '正在生成 4 张图片',
      requestedCount: 4,
      requestedTotal: 16,
      taskLimit: 16,
    }],
  };
  assert.strictEqual(
    agentWorkflow.traceDisplayTitle(overLimit, { imageProgress: { generated: 0, limit: 16 } }),
    '正在生成图片(0/16)',
    'requests at or above the task limit must display the cap from the first call',
  );
  assert.strictEqual(
    agentWorkflow.traceDisplayTitle(overLimit, { imageProgress: { generated: 16, limit: 16 } }),
    '正在生成图片(16/16)',
  );
  const limitGuidance = '单条消息最多生成 16 张，我先按 16 张处理。';
  const limitHtml = agentWorkflow.traceToHtml({
    ...overLimit,
    progressText: limitGuidance,
    steps: [
      { id: 'stage-prepare', stage: 'prepare', status: 'completed', summary: '准备上下文' },
      { id: 'stage-understand', stage: 'understand', status: 'completed', summary: '已完成理解' },
      overLimit.steps[0],
    ],
  }, { intentReasoningHtml: formatting.intentReasoningHtml }, {
    variant: 'tool',
    imageProgress: { generated: 0, limit: 16 },
  });
  assert.ok(limitHtml.includes('正在生成图片(0/16)'));
  assert.ok(limitHtml.includes(limitGuidance), 'the cap guidance must stay under understanding');
  assert.ok(!limitHtml.includes('单次上限只能 16 张'),
    'image steps must not repeat the cap already shown under understanding');
}

async function testAgentRequestKeepsFiveGeneratedHistoryImagesAheadOfFourOldUploads() {
  const imageDataUrl = index => 'data:image/png;base64,iVBORw0KGgo' + Buffer.from('image-' + index).toString('base64');
  const generated = Array.from({ length: 5 }, (_, index) => ({
    attachmentId: 'att_generated_' + (index + 1),
    imageId: 'img_imgref_generated5_' + (index + 1),
    referenceId: 'imgref_generated5',
    sourceIndex: index + 1,
    name: 'dog-' + (index + 1) + '.png',
    type: 'image/png',
    dataUrl: imageDataUrl('generated-' + (index + 1)),
    src: imageDataUrl('generated-' + (index + 1)),
    updatedAt: 2000,
  }));
  const uploaded = Array.from({ length: 4 }, (_, index) => ({
    attachmentId: 'att_uploaded_' + (index + 1),
    referenceId: 'imgref_uploaded4',
    sourceIndex: index + 1,
    name: 'old-' + (index + 1) + '.png',
    type: 'image/png',
    dataUrl: imageDataUrl('uploaded-' + (index + 1)),
    src: imageDataUrl('uploaded-' + (index + 1)),
    updatedAt: 1000,
  }));
  const session = {
    id: 'session-history-images',
    messages: [
      {
        id: 'u-history',
        role: 'user',
        content: '先上传这些图片',
        rawText: '先上传这些图片',
        messageIndex: '0',
        imageContext: JSON.stringify({
          target: 'uploaded',
          referenceId: 'imgref_uploaded4',
          updatedAt: 1000,
          attachments: uploaded,
        }),
      },
      {
        id: 'a-history',
        role: 'assistant',
        content: '已生成五张图片',
        rawText: '已生成五张图片',
        responseIndex: '1',
        imageContext: JSON.stringify({
          target: 'previous',
          referenceId: 'imgref_generated5',
          updatedAt: 2000,
          attachments: generated,
        }),
      },
      {
        id: 'u-current',
        role: 'user',
        content: '第二张图的背景给我详细描述一下',
        rawText: '第二张图的背景给我详细描述一下',
        messageIndex: '2',
      },
    ],
    display: [],
  };
  const fixture = makeFixture({
    session,
    deps: {
      restoreImageAttachmentsFromContext: async context => {
        const source = context?.referenceId === 'imgref_generated5' ? generated : uploaded;
        const requested = Array.isArray(context?.attachments) ? context.attachments : source;
        return requested.map(item => source.find(candidate => (
          candidate.attachmentId === item.attachmentId || candidate.name === item.name
        )) || item);
      },
    },
  });
  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const prepared = await workflow.buildAgentRequest({
    sessionId: fixture.session.id,
    promptText: '第二张图的背景给我详细描述一下',
    rawPromptText: '第二张图的背景给我详细描述一下',
    currentUserMessageIndex: 2,
  });
  const { request } = prepared;

  assert.strictEqual(request.resources.length, 9, 'all 5 recent generated images and 4 old uploads must stay anchored in bounded history');
  assert.deepStrictEqual(request.resources.map(item => item.source), new Array(9).fill('history'));
  const generatedResources = request.resources.slice(0, 5);
  assert.deepStrictEqual(
    generatedResources.map(item => item.sourceIndex),
    [1, 2, 3, 4, 5],
    'recent generated images must keep their batch indexes and rank before older uploads',
  );
  assert.ok(generatedResources.every(item => item.referenceId === 'imgref_generated5'));
  assert.ok(generatedResources.every(item => item.mime === 'image/png'));
  assert.deepStrictEqual(
    generatedResources.map(item => item.name),
    ['dog-1.png', 'dog-2.png', 'dog-3.png', 'dog-4.png', 'dog-5.png'],
  );
  const uploadedResources = request.resources.slice(5);
  assert.ok(uploadedResources.every(item => item.referenceId === 'imgref_uploaded4'));
  assert.ok(request.resources.every(item => item.deferred === true && !item.data && !item.text));
  assert.ok(!JSON.stringify(request).includes('data:image/png;base64'),
    'historical image bytes must stay out of the intent request');

  const loadedResources = await Promise.all(request.resources.map(async resource => {
    const loaded = { ...resource, ...(await prepared.resourceLoaders.get(resource.id)()) };
    delete loaded.deferred;
    return loaded;
  }));
  const input = buildAgentInput({ ...request, resources: loadedResources });
  const historyUser = input.filter(message => message.role === 'user')[0];
  const lastUser = input.filter(message => message.role === 'user').at(-1);
  assert.ok(Array.isArray(historyUser.content), 'historical images must be attached to their original user turn');
  const imageParts = historyUser.content.filter(part => part.type === 'input_image');
  assert.strictEqual(imageParts.length, 9);
  assert.deepStrictEqual(
    imageParts.slice(0, 5).map(part => part.image_url),
    generated.map(item => item.dataUrl),
    'the first 5 historical visual evidence parts must be the generated batch in order',
  );
  const evidenceText = historyUser.content
    .filter(part => part.type === 'input_text')
    .map(part => part.text)
    .join('\n');
  assert.ok(evidenceText.includes('第 2 张'));
  assert.ok(evidenceText.includes('imgref_generated5'));
  assert.ok(evidenceText.includes('仅属于历史对话，不是本轮附件'));
  assert.ok(!Array.isArray(lastUser.content) || lastUser.content.every(part => part.type !== 'input_image'),
    'historical images must not be promoted into the current user turn');
  const currentText = Array.isArray(lastUser.content)
    ? lastUser.content.filter(part => part.type === 'input_text').map(part => part.text).join('\n')
    : String(lastUser.content || '');
  assert.ok(currentText.includes('第二张图的背景给我详细描述一下'));
  assert.ok(currentText.includes('当前消息没有新增附件'));
  assert.strictEqual(request.mode, 'auto', 'a visual follow-up must not become an automatic image generation/edit instruction');
}

async function testRunAgentFinalizesAllDeliveredImagesAfterJobDisappears() {
  const fixture = makeFixture();
  const artifacts = [
    { id: 'art_cat_1', filename: 'cat-1.png', mime: 'image/png', kind: 'image', width: 64, height: 64, byteLength: 3 },
    { id: 'art_cat_2', filename: 'cat-2.png', mime: 'image/png', kind: 'image', width: 64, height: 64, byteLength: 3 },
  ];
  let resolveAllRendered;
  const allRendered = new Promise(resolve => { resolveAllRendered = resolve; });
  const baseUpdateLiveDisplay = fixture.deps.updateLiveDisplay;
  fixture.deps.updateLiveDisplay = (sessionId, item, role, content, options = {}) => {
    baseUpdateLiveDisplay(sessionId, item, role, content, options);
    const rendered = (String(content || '').match(/class="generated-thumb"/g) || []).length;
    if (role === 'assistant' && rendered >= artifacts.length) resolveAllRendered();
  };
  fixture.deps.imageResultToHtml = async result => ({
    html: '<div class="final-image-grid">' + result.images.map(item => '<img class="final-thumb" src="' + formatting.escapeHtml(item.src) + '" />').join('') + '</div>',
    imageContext: {
      schema_version: 'image_result.v1',
      resultId: 'imgres-agent-restart',
      attachments: result.images.map((item, index) => ({ imageId: 'img_' + (index + 1), src: item.src, ordinal: index + 1 })),
    },
    metaText: 'RT 1.2s',
  });
  const runningJob = {
    id: 'agentjob-restart-images',
    status: 'running',
    agentTrace: agentWorkflow.createInitialTrace(),
    data: { choices: [{ message: { content: '' } }], artifacts },
  };
  fixture.deps.startAgentJob = async ({ jobId }) => ({ ...runningJob, id: jobId });
  fixture.deps.waitJobEvent = async options => {
    options.onUpdate(runningJob);
    await allRendered;
    const error = new Error('任务不存在或服务已重启，请重新发送');
    error.statusCode = 404;
    throw error;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.runAgent({
    sessionId: fixture.session.id,
    jobId: 'agentjob-restart-images',
    promptText: '画两只猫给我两张图',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: fixture.node,
  });

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.images, 2);
  assert.strictEqual(fixture.calls.persistedImages.length, 2, 'each delivered image must be persisted exactly once');
  assert.ok(
    fixture.calls.savedSnapshots.some(snapshot => snapshot?.artifacts?.length === 2 && snapshot?.images?.length === 2),
    'the recovery snapshot must carry the expected artifacts alongside fully delivered images',
  );
  const assistant = fixture.session.messages.find(message => message.role === 'assistant');
  assert.ok(assistant, 'fully delivered images must be committed as a canonical assistant result');
  const imageContext = JSON.parse(assistant.imageContext);
  assert.strictEqual(imageContext.schema_version, 'image_result.v1');
  assert.strictEqual(imageContext.attachments.length, 2);
  assert.ok(imageContext.attachments.every(item => String(item.src).startsWith('indexeddb://')));
  assert.ok(assistant.html.includes('final-image-grid'));
  assert.ok(!assistant.html.includes('任务不存在'));
  assert.strictEqual(fixture.liveItem.role, 'assistant');
  assert.strictEqual(fixture.liveItem.pending, '');
  assert.ok(!fixture.calls.displayUpdates.some(item => /任务不存在|服务已重启/.test(JSON.stringify(item))));
  assert.strictEqual(fixture.calls.persistedStorage.has(fixture.session.id), false);
  assert.deepStrictEqual(fixture.calls.disposedJobs, [['agent', 'agentjob-restart-images']]);
}

async function testResumeAgentJobFinalizesAllDeliveredImagesWhenServerJobIsMissing() {
  const artifacts = [
    { id: 'art_resume_cat_1', filename: 'resume-cat-1.png', mime: 'image/png', kind: 'image', width: 64, height: 64, byteLength: 3 },
    { id: 'art_resume_cat_2', filename: 'resume-cat-2.png', mime: 'image/png', kind: 'image', width: 64, height: 64, byteLength: 3 },
  ];
  const liveItem = {
    id: 'display-resume-cats',
    role: 'assistant',
    rawText: '正在处理你的请求',
    html: '',
    pending: '1',
    responseIndex: '1',
    jobId: 'agentjob-resume-cats',
    outputStarted: true,
  };
  const session = {
    id: 'session-resume-cats',
    messages: [{ id: 'user-resume-cats', role: 'user', content: '画两只猫给我两张图', rawText: '画两只猫给我两张图', messageIndex: '0' }],
    display: [liveItem],
  };
  const fixture = makeFixture({ session, liveItem });
  fixture.calls.persistedStorage.set(session.id, {
    id: 'agentjob-resume-cats',
    kind: 'agent',
    prompt: '画两只猫给我两张图',
    startedAt: Date.now() - 1200,
    displayItemId: liveItem.id,
    responseIndex: 1,
    submissionId: 'submit-resume-cats',
    userMessageId: 'user-resume-cats',
    turnId: 'turn-resume-cats',
    artifacts,
    images: artifacts.map((artifact, index) => ({
      artifactId: artifact.id,
      src: 'indexeddb://resume-cat-' + (index + 1),
      filename: artifact.filename,
      name: artifact.filename,
      type: artifact.mime,
      mime: artifact.mime,
      kind: artifact.kind,
      ordinal: index + 1,
      width: artifact.width,
      height: artifact.height,
      updatedAt: 1000 + index,
    })),
  });
  fixture.state.activeRuns.clear();
  let getCalls = 0;
  fixture.deps.getAgentJob = async () => {
    getCalls += 1;
    const error = new Error('任务不存在或服务已重启，请重新发送');
    error.statusCode = 404;
    throw error;
  };
  fixture.deps.waitJobEvent = async () => { throw new Error('a missing job must not enter the live waiter'); };
  fixture.deps.imageResultToHtml = async result => ({
    html: '<div class="final-image-grid">' + result.images.map(item => '<img src="' + formatting.escapeHtml(item.src) + '" />').join('') + '</div>',
    imageContext: {
      schema_version: 'image_result.v1',
      resultId: 'imgres-resume-cats',
      attachments: result.images.map((item, index) => ({ imageId: 'img_' + (index + 1), src: item.src, ordinal: index + 1 })),
    },
    metaText: 'RT 1.0s',
  });

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.resumeAgentJob(session.id);

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.images, 2);
  assert.strictEqual(getCalls, 1);
  assert.strictEqual(fixture.calls.errors.length, 0, 'missing-job recovery must not display an error over delivered images');
  const assistant = fixture.session.messages.find(message => message.role === 'assistant');
  assert.ok(assistant, 'resumed delivered images must be committed as a canonical assistant result');
  assert.strictEqual(JSON.parse(assistant.imageContext).attachments.length, 2);
  assert.strictEqual(fixture.liveItem.pending, '');
  assert.strictEqual(fixture.calls.settled.at(-1)?.[1]?.outcome, 'completed');
  assert.strictEqual(fixture.calls.persistedStorage.has(session.id), false);
  assert.deepStrictEqual(fixture.calls.disposedJobs, [['agent', 'agentjob-resume-cats']]);
}

async function testRunAgentPreservesDeliveredImagesWhenRestartedJobWasIncomplete() {
  const fixture = makeFixture();
  const artifacts = [
    { id: 'art_partial_1', filename: 'partial-1.png', mime: 'image/png', kind: 'image', width: 64, height: 64, byteLength: 3 },
    { id: 'art_partial_2', filename: 'partial-2.png', mime: 'image/png', kind: 'image', width: 64, height: 64, byteLength: 3 },
  ];
  let resolveFirstRendered;
  const firstRendered = new Promise(resolve => { resolveFirstRendered = resolve; });
  let resolveSecondAttempted;
  const secondAttempted = new Promise(resolve => { resolveSecondAttempted = resolve; });
  const baseUpdateLiveDisplay = fixture.deps.updateLiveDisplay;
  fixture.deps.updateLiveDisplay = (sessionId, item, role, content, options = {}) => {
    baseUpdateLiveDisplay(sessionId, item, role, content, options);
    if (role === 'assistant' && /class="generated-thumb"/.test(String(content || ''))) resolveFirstRendered();
  };
  fixture.deps.getAgentArtifact = async ({ artifactId }) => {
    if (artifactId === 'art_partial_2') {
      resolveSecondAttempted();
      const error = new Error('图片结果不存在');
      error.statusCode = 404;
      throw error;
    }
    return { type: 'image/png', size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]) };
  };
  fixture.deps.imageResultToHtml = async result => ({
    html: '<div class="final-image-grid">' + result.images.map(item => '<img src="' + formatting.escapeHtml(item.src) + '" />').join('') + '</div>',
    imageContext: {
      schema_version: 'image_result.v1',
      resultId: 'imgres-partial-cats',
      attachments: result.images.map((item, index) => ({ imageId: 'img_' + (index + 1), src: item.src, ordinal: index + 1 })),
    },
    metaText: 'RT 1.0s',
  });
  const runningJob = {
    id: 'agentjob-partial-cats',
    status: 'running',
    agentTrace: agentWorkflow.createInitialTrace(),
    data: { choices: [{ message: { content: '' } }], artifacts },
  };
  fixture.deps.startAgentJob = async ({ jobId }) => ({ ...runningJob, id: jobId });
  fixture.deps.waitJobEvent = async options => {
    options.onUpdate(runningJob);
    await Promise.all([firstRendered, secondAttempted]);
    const error = new Error('任务不存在或服务已重启，请重新发送');
    error.statusCode = 404;
    throw error;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  await assert.rejects(
    workflow.runAgent({
      sessionId: fixture.session.id,
      jobId: 'agentjob-partial-cats',
      promptText: '画两只猫给我两张图',
      responseIndex: 1,
      liveItem: fixture.liveItem,
      assistantNode: fixture.node,
    }),
    error => /任务不存在或服务已重启/.test(String(error?.message || '')),
  );

  const assistant = fixture.session.messages.find(message => message.role === 'assistant');
  assert.ok(assistant, 'the delivered subset must survive as a canonical image result');
  const imageContext = JSON.parse(assistant.imageContext);
  assert.strictEqual(imageContext.attachments.length, 1);
  assert.match(assistant.metaText, /已生成 1\/2 张图片/);
  assert.match(assistant.metaText, /任务中断/);
  assert.ok(!assistant.html.includes('任务不存在'));
  assert.strictEqual(fixture.liveItem.role, 'assistant');
  assert.strictEqual(fixture.liveItem.pending, '');
  assert.ok(!fixture.liveItem.rawText.includes('任务不存在'));
  assert.strictEqual(
    imageResultReconciliation.hasSuccessfulImageResult({
      session: fixture.session,
      item: fixture.liveItem,
      job: { id: 'agentjob-partial-cats', displayItemId: fixture.liveItem.id, responseIndex: 1 },
      responseIndex: 1,
    }),
    true,
    'a committed partial image result must prevent a later missing-job error from overwriting the images',
  );
  assert.strictEqual(fixture.calls.persistedStorage.has(fixture.session.id), false);
}

async function testAgentKeepsTheFirstDisplayedImageWhenLaterWorkFails() {
  for (const missing of [false, true]) {
    const fixture = makeFixture();
    const jobId = 'agentjob-one-of-sixteen';
    const artifact = { id: 'art_img_1', filename: 'first.png', mime: 'image/png', kind: 'image', byteLength: 3 };
    fixture.deps.imageResultToHtml = async ({ images }) => ({
      html: '<div class=generated-image-grid></div>', imageContext: { attachments: images },
    });
    fixture.deps.waitJobEvent = async ({ onUpdate }) => {
      onUpdate({
        id: jobId, status: 'running', data: { artifacts: [artifact] },
        agentTrace: { status: 'running', steps: [{
          id: 'image', stage: 'execute_capability', capability: 'image', status: 'running',
          requestedCount: 4, requestedTotal: 16, taskLimit: 16,
        }] },
      });
      await new Promise(resolve => setImmediate(resolve));
      assert.strictEqual(fixture.calls.persistedImages.length, 1);
      throw Object.assign(new Error('后续任务失败'), missing ? { statusCode: 404 } : { terminalJob: true });
    };
    await assert.rejects(agentWorkflow.createAgentWorkflow(fixture.deps).runAgent({
      jobId, sessionId: fixture.session.id, promptText: '生成十六张海报', responseIndex: 1,
      liveItem: fixture.liveItem, assistantNode: fixture.node,
    }), /后续任务失败/);
    const saved = fixture.session.messages.find(message => message.role === 'assistant');
    assert.ok(saved?.imageContext, 'already downloaded images must survive a later error');
    assert.strictEqual(JSON.parse(saved.imageContext).attachments.length, 1);
    assert.match(saved.metaText, /1\/16/);
  }
}

async function testConcurrentAgentSessionsKeepLiveOutputIsolated() {
  const dom = new JSDOM('<!doctype html><div id="messages" data-session-id="session-a"></div>');
  const document = dom.window.document;
  const messagesRoot = document.getElementById('messages');
  const sessionA = {
    id: 'session-a',
    title: 'Session A',
    messages: [{ id: 'user-a', role: 'user', content: '任务 A', rawText: '任务 A', messageIndex: '0' }],
    display: [],
  };
  const liveItemA = {
    id: 'display-a',
    role: 'assistant',
    rawText: '正在处理 A',
    html: '',
    pending: '1',
    responseIndex: '1',
    jobId: '',
  };
  sessionA.display.push(liveItemA);
  const sessionB = {
    id: 'session-b',
    title: 'Session B',
    messages: [{ id: 'user-b', role: 'user', content: '任务 B', rawText: '任务 B', messageIndex: '0' }],
    display: [],
  };
  const liveItemB = {
    id: 'display-b',
    role: 'assistant',
    rawText: '正在处理 B',
    html: '',
    pending: '1',
    responseIndex: '1',
    jobId: '',
  };
  sessionB.display.push(liveItemB);

  function makeMessageNode(item, sessionId, text = '') {
    const node = document.createElement('article');
    node.className = 'message assistant';
    node.dataset.displayItemId = item.id;
    node.dataset.responseIndex = String(item.responseIndex);
    node.dataset.sessionId = sessionId;
    node.innerHTML = '<div class="bubble-wrap"><div class="bubble"><div class="content markdown-body"></div></div></div>';
    node.querySelector('.content').textContent = text;
    node.__displayItem = item;
    return node;
  }

  const nodeA = makeMessageNode(liveItemA, sessionA.id, '');
  const nodeB = makeMessageNode(liveItemB, sessionB.id, 'B 当前气泡');
  messagesRoot.appendChild(nodeA);

  const state = {
    activeSessionId: sessionA.id,
    sessions: [sessionA, sessionB],
    messages: cloneList(sessionA.messages),
    models: ['gpt-5', 'agent-model'],
    activeRuns: new Map(),
    stoppedSessions: new Map(),
    resumingJobs: new Set(),
    followingAgentJobs: new Set(),
    disposedSessionIds: new Set(),
    busySessions: new Set(),
    activeOutputSessions: new Map(),
    activeOutputNode: null,
    pageUnloading: false,
    autoMode: true,
    mode: 'auto',
    reasoningMode: false,
    reasoningType: 'none',
  };
  const runA = { sessionId: sessionA.id, token: 'run-a', stopped: false, abortController: new AbortController(), jobIds: new Set() };
  const runB = { sessionId: sessionB.id, token: 'run-b', stopped: false, abortController: new AbortController(), jobIds: new Set() };
  state.activeRuns.set(sessionA.id, runA);
  state.activeRuns.set(sessionB.id, runB);

  function findMessageNodeByDisplayItem(item) {
    if (!item) return null;
    const nodes = [...messagesRoot.querySelectorAll('.message')];
    return nodes.find(node => node.__displayItem === item)
      || (item.id ? nodes.find(node => node.dataset.displayItemId === item.id) : null)
      || (item.jobId ? nodes.find(node => node.dataset.jobId === item.jobId) : null)
      || (item.role === 'assistant' && item.responseIndex !== undefined && String(item.responseIndex) !== ''
        ? nodes.find(node => node.classList.contains('assistant') && node.dataset.responseIndex === String(item.responseIndex))
        : null)
      || null;
  }
  function updateNodeContent(node, value, options = {}) {
    const content = node?.querySelector?.('.content');
    if (!content) return;
    if (options.html) content.innerHTML = String(value || '');
    else content.textContent = String(value || '');
  }

  const fixture = makeFixture({
    session: sessionA,
    liveItem: liveItemA,
    node: nodeA,
    state,
    run: runA,
    deps: {
      textThrottleMs: 0,
      findMessageNodeByDisplayItem,
      updateReasoning: (node, value) => {
        if (node?.dataset) node.dataset.reasoningText = String(value || '');
      },
      updateMessage: (node, value, options = {}) => {
        updateNodeContent(node, value, options);
        if (node?.dataset) node.dataset.outputStarted = '1';
      },
      updateMessageContentLight: (node, value, options = {}) => {
        updateNodeContent(node, options.rawText ?? value, options);
      },
      updateLiveDisplay: (sessionId, item, role, content, options = {}) => {
        item.role = role;
        item.rawText = options.rawText ?? content;
        item.pending = options.pending ? '1' : '';
        if (options.reasoning !== undefined) {
          item.reasoningText = String(options.reasoning || '');
          item.keepReasoning = !!options.keepReasoning;
        }
        if (sessionId !== state.activeSessionId) return;
        const node = findMessageNodeByDisplayItem(item);
        if (!node) return;
        if (node.dataset) node.dataset.sessionId = sessionId;
        updateNodeContent(node, options.rawText ?? content, options);
      },
      appendSessionDisplayMessage: (sessionId, role, content, options = {}) => {
        const target = state.sessions.find(item => item.id === sessionId);
        if (!target) return null;
        const item = { role, content, ...options };
        target.display.push(item);
        return item;
      },
      saveSessionMessages: async (sessionId, messages) => {
        const target = state.sessions.find(item => item.id === sessionId);
        if (!target) return;
        const copy = cloneList(messages);
        target.messages = copy;
        if (state.activeSessionId === sessionId) state.messages = cloneList(copy);
      },
      persistSessionDisplay: () => {},
    },
  });

  const waiting = new Map();
  let resolveAWaiting;
  let resolveBWaiting;
  const aWaiting = new Promise(resolve => { resolveAWaiting = resolve; });
  const bWaiting = new Promise(resolve => { resolveBWaiting = resolve; });
  const initialTrace = agentWorkflow.createInitialTrace();
  fixture.deps.startAgentJob = async ({ jobId }) => ({
    id: jobId,
    status: 'running',
    agentTrace: initialTrace,
    data: { choices: [{ message: { content: '' } }] },
  });
  fixture.deps.waitJobEvent = options => {
    const match = String(options.url || '').match(/\/api\/agent-jobs\/([^/]+)\/events$/);
    const jobId = decodeURIComponent(match?.[1] || '');
    return new Promise(resolve => {
      waiting.set(jobId, {
        onUpdate: options.onUpdate,
        complete(finalJob) {
          options.onUpdate(finalJob);
          resolve(finalJob);
        },
      });
      if (jobId === 'agentjob-a') resolveAWaiting();
      if (jobId === 'agentjob-b') resolveBWaiting();
    });
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const runAPromise = workflow.runAgent({
    sessionId: sessionA.id,
    jobId: 'agentjob-a',
    submissionId: 'submit-a',
    promptText: '任务 A',
    rawText: '任务 A',
    responseIndex: 1,
    liveItem: liveItemA,
    assistantNode: nodeA,
  });
  await aWaiting;

  const cachedAFragment = document.createDocumentFragment();
  cachedAFragment.appendChild(nodeA);
  state.activeSessionId = sessionB.id;
  state.messages = cloneList(sessionB.messages);
  messagesRoot.dataset.sessionId = sessionB.id;
  messagesRoot.replaceChildren(nodeB);

  const runBPromise = workflow.runAgent({
    sessionId: sessionB.id,
    jobId: 'agentjob-b',
    submissionId: 'submit-b',
    promptText: '任务 B',
    rawText: '任务 B',
    responseIndex: 1,
    liveItem: liveItemB,
    assistantNode: nodeB,
  });
  await bWaiting;

  const traceA = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: 'A 正在处理',
    progressText: 'A 专属过程说明',
    steps: [{ id: 'tool-a', stage: 'execute_capability', status: 'running', capability: 'mcp', label: 'A 专属工具', summary: 'A 专属工具执行中' }],
  };
  waiting.get('agentjob-a').onUpdate({
    id: 'agentjob-a',
    status: 'running',
    agentTrace: traceA,
    data: { choices: [{ message: { content: '', reasoning_content: 'A 专属推理' } }] },
  });

  assert.strictEqual(nodeB.textContent.includes('A 专属'), false, '后台会话 A 的过程不能写入当前会话 B 的气泡');
  assert.strictEqual(String(nodeB.dataset.reasoningText || '').includes('A 专属'), false, '后台会话 A 的推理不能写入当前会话 B');
  assert.strictEqual(nodeB.dataset.outputStarted, undefined, '后台会话 A 不能改变当前会话 B 的输出状态');
  assert.strictEqual(nodeA.textContent.includes('A 专属'), true, '后台会话 A 仍应更新自己的缓存 DOM');
  assert.strictEqual(String(nodeA.dataset.reasoningText || '').includes('A 专属'), true, '后台会话 A 的推理应保留在自己的缓存 DOM');
  assert.strictEqual(nodeA.dataset.outputStarted, '1', '后台会话 A 的输出状态应保留在自己的缓存 DOM');

  const traceB = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: 'B 正在处理',
    progressText: 'B 专属过程说明',
    steps: [{ id: 'tool-b', stage: 'execute_capability', status: 'running', capability: 'mcp', label: 'B 专属工具', summary: 'B 专属工具执行中' }],
  };
  waiting.get('agentjob-b').onUpdate({
    id: 'agentjob-b',
    status: 'running',
    agentTrace: traceB,
    data: { choices: [{ message: { content: '', reasoning_content: 'B 专属推理' } }] },
  });
  assert.ok(nodeB.textContent.includes('B 专属'), '当前会话 B 应收到自己的过程内容');
  assert.strictEqual(String(nodeB.dataset.reasoningText || '').includes('B 专属'), true, '当前会话 B 应收到自己的推理');
  assert.strictEqual(nodeA.textContent.includes('B 专属'), false, '会话 B 的过程不能写入会话 A');
  assert.strictEqual(String(nodeA.dataset.reasoningText || '').includes('B 专属'), false, '会话 B 的推理不能写入会话 A');

  waiting.get('agentjob-a').complete({
    id: 'agentjob-a',
    status: 'done',
    agentTrace: { ...traceA, status: 'ready' },
    data: { choices: [{ message: { content: 'A 最终回答', reasoning_content: 'A 专属推理' } }] },
    metrics: { durationMs: 100 },
  });
  waiting.get('agentjob-b').complete({
    id: 'agentjob-b',
    status: 'done',
    agentTrace: { ...traceB, status: 'ready' },
    data: { choices: [{ message: { content: 'B 最终回答', reasoning_content: 'B 专属推理' } }] },
    metrics: { durationMs: 120 },
  });
  const [resultA, resultB] = await Promise.all([runAPromise, runBPromise]);

  assert.strictEqual(resultA.finalText, 'A 最终回答');
  assert.strictEqual(resultB.finalText, 'B 最终回答');
  assert.strictEqual(sessionA.messages.find(message => message.role === 'assistant')?.content, 'A 最终回答');
  assert.strictEqual(sessionB.messages.find(message => message.role === 'assistant')?.content, 'B 最终回答');
  assert.strictEqual(nodeB.querySelector('.content')?.textContent, 'B 最终回答', '当前会话 B 的最终气泡只能包含 B 的回答');
  assert.ok(!String(nodeB.textContent || '').includes('A 专属'), '会话 A 的内容不能残留到会话 B');
  assert.ok(!String(nodeB.textContent || '').includes('A 最终回答'), '会话 A 的回答不能残留到会话 B');
}

async function testAgentArtifactFailureIsNotRetriedOnProgressSnapshots() {
  const fixture = makeFixture();
  let artifactFetches = 0;
  fixture.deps.getAgentArtifact = async () => {
    artifactFetches += 1;
    const error = new Error('图片结果暂时不可用');
    error.statusCode = 503;
    throw error;
  };
  const artifact = { id: 'art_once', filename: 'once.png', mime: 'image/png', kind: 'image', width: 64, height: 64, byteLength: 3 };
  const runningJob = {
    id: 'agentjob-artifact-once',
    status: 'running',
    agentStreamSeq: 1,
    agentStreamFrameSeq: 1,
    agentTrace: agentWorkflow.createInitialTrace(),
    data: { choices: [{ message: { content: '' } }], artifacts: [artifact] },
  };
  fixture.deps.startAgentJob = async options => ({
    id: options.jobId,
    status: 'running',
    agentStreamSeq: 0,
    agentStreamFrameSeq: 0,
    agentTrace: agentWorkflow.createInitialTrace(),
    data: { choices: [{ message: { content: '' } }] },
  });
  fixture.deps.waitJobEvent = async options => {
    options.onUpdate(runningJob);
    await new Promise(resolve => setImmediate(resolve));
    options.onUpdate({
      ...runningJob,
      agentStreamSeq: 2,
      agentStreamFrameSeq: 2,
      agentTrace: { ...runningJob.agentTrace, progressText: '继续处理' },
    });
    await new Promise(resolve => setImmediate(resolve));
    const finalJob = {
      ...runningJob,
      status: 'done',
      agentStreamSeq: 3,
      agentStreamFrameSeq: 3,
      agentTrace: { ...runningJob.agentTrace, status: 'ready', progressText: '' },
      data: { choices: [{ message: { content: '图片失败' } }], artifacts: [artifact] },
      metrics: { durationMs: 20 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  await assert.rejects(
    workflow.runAgent({
      sessionId: fixture.session.id,
      jobId: 'agentjob-artifact-once',
      promptText: '生成一张图片',
      responseIndex: 1,
      liveItem: fixture.liveItem,
      assistantNode: fixture.node,
    }),
    error => /图片结果暂时不可用/.test(String(error?.message || '')),
  );
  assert.strictEqual(artifactFetches, 1, 'a failed artifact lease must not be retried on every progress snapshot');
}

async function testAgentRequestDefersMcpDirectoryLoadingToBackend() {
  let ensureLoadedCalls = 0;
  const fixture = makeFixture({
    deps: {
      pluginWorkflow: {
        shouldPrefetchForAgent: () => true,
        hasExplicitToolSelection: () => false,
        ensureLoaded: async () => {
          ensureLoadedCalls += 1;
          throw new Error('frontend must not load the MCP directory for an Agent request');
        },
      },
      pluginService: {
        clientTokens: () => ({ 'mcp-auth': 'user-token' }),
      },
    },
  });
  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const prepared = await workflow.buildAgentRequest({
    sessionId: fixture.session.id,
    promptText: '处理任务',
    currentUserMessageIndex: 0,
  });

  assert.strictEqual(ensureLoadedCalls, 0, 'Agent submission must defer MCP catalog loading to the backend');
  assert.deepStrictEqual(prepared.request.capabilities.mcp, {
    enabled: true,
    allowedToolIds: [],
    selectionMode: 'default',
    clientTokens: { 'mcp-auth': 'user-token' },
  });
}

async function testResumeAgentJobPrefersNewerLiveTraceOverStaleSnapshot() {
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble"><div class="content"></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const liveItem = {
    id: 'display-newer-trace',
    role: 'assistant',
    rawText: '正在处理你的请求',
    html: '',
    pending: '1',
    responseIndex: '1',
    jobId: 'agentjob-newer-trace',
    outputStarted: false,
    agentTrace: {
      schema_version: 'agent_trace.v1',
      status: 'running',
      title: '正在准备请求',
      updatedAt: 200,
      steps: [
        { id: 'understand', stage: 'understand', status: 'completed', summary: '理解需求' },
        { id: 'select', stage: 'select_capability', status: 'running', capability: 'mcp', summary: '选择工具' },
      ],
    },
  };
  const session = {
    id: 'session-newer-trace',
    messages: [{ id: 'user-newer-trace', role: 'user', content: '处理任务', rawText: '处理任务', messageIndex: '0' }],
    display: [liveItem],
  };
  const fixture = makeFixture({ session, liveItem, node });
  fixture.calls.persistedStorage.set(session.id, {
    id: liveItem.jobId,
    kind: 'agent',
    prompt: '处理任务',
    startedAt: Date.now() - 2000,
    displayItemId: liveItem.id,
    responseIndex: 1,
    submissionId: 'submit-newer-trace',
    agentTrace: {
      schema_version: 'agent_trace.v1',
      status: 'running',
      title: '正在理解你的需求',
      updatedAt: 100,
      steps: [{ id: 'understand', stage: 'understand', status: 'running', summary: '理解需求' }],
    },
  });
  fixture.state.activeRuns.clear();
  let releaseJob;
  const jobGate = new Promise(resolve => { releaseJob = resolve; });
  fixture.deps.getAgentJob = async () => {
    await jobGate;
    return {
      id: liveItem.jobId,
      status: 'done',
      agentTrace: { ...liveItem.agentTrace, status: 'ready', updatedAt: 300, steps: liveItem.agentTrace.steps.map(step => ({ ...step, status: 'completed' })) },
      data: { choices: [{ message: { content: '完成' } }] },
      metrics: { durationMs: 20 },
    };
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const resumePromise = workflow.resumeAgentJob(session.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(liveItem.agentTrace.updatedAt, 200, 'the newer in-memory trace must win during resume');
  const trace = node.querySelector('.agent-live-trace .intent-reasoning-trace');
  assert.ok(trace, 'resume must render the current live trace before the server poll completes');
  assert.strictEqual(trace.dataset.stepCount, '2', 'a stale snapshot must not reset a running Agent to its first step');

  releaseJob();
  const result = await resumePromise;
  assert.strictEqual(result.ok, true);
  dom.window.close();
}

async function testBuildAgentRequestUsesGlobalWebSearchPreference() {
  const build = async fixture => {
    const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
    const prepared = await workflow.buildAgentRequest({
      sessionId: fixture.session.id,
      promptText: '搜索最新消息',
      rawPromptText: '搜索最新消息',
      currentUserMessageIndex: 0,
      attachments: [],
      responseIndex: 1,
    });
    return prepared.request;
  };

  const defaultFixture = makeFixture();
  assert.strictEqual(
    (await build(defaultFixture)).capabilities.webSearch,
    true,
    'web search must default on without an explicit global preference',
  );

  const disabledFixture = makeFixture({
    deps: {
      pluginWorkflow: {
        ...defaultFixture.deps.pluginWorkflow,
        webSearchEnabled: () => false,
      },
    },
  });
  assert.strictEqual(
    (await build(disabledFixture)).capabilities.webSearch,
    false,
    'the global tools panel preference must control Agent web search',
  );
}

async function testAgentWorkflowStreamsSearchOutputInsideLiveToolCard() {
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble-wrap"><div class="bubble"><div class="content markdown-body"></div></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const bubble = node.querySelector('.bubble');
  const contentNode = node.querySelector('.content');
  const proto = dom.window.HTMLElement.prototype;
  Object.defineProperties(proto, {
    clientHeight: { configurable: true, get() { return this.classList.contains('intent-reasoning-live-text') ? 36 : 0; } },
    scrollHeight: { configurable: true, get() {
      return this.classList.contains('intent-reasoning-live-text') ? this.textContent.length * 24 : 0;
    } },
  });
  const fixture = makeFixture({
    node,
    deps: {
      textThrottleMs: 0,
      updateLiveDisplay: (sessionId, item, role, content, options = {}) => {
        item.role = role;
        item.rawText = options.rawText ?? content;
        item.pending = options.pending ? '1' : '';
        if (options.deferDomUpdate) return;
        if (options.html) contentNode.innerHTML = String(content || '');
        else contentNode.textContent = String(content || '');
      },
      updateMessageContentLight: (target, value, options = {}) => {
        if (options.streamKind === 'chat') target.dataset.streaming = '1';
        contentNode.textContent = String(value || '');
      },
      updateMessage: (target, value, options = {}) => {
        if (options.html) contentNode.innerHTML = String(value || '');
        else contentNode.textContent = String(value || '');
      },
    },
  });
  const understandTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在处理你的请求',
    steps: [{ id: 'stage-understand', stage: 'understand', status: 'running', summary: '理解你的需求' }],
  };
  const searchStep = {
    id: 'tool-search_1',
    stage: 'execute_capability',
    status: 'running',
    capability: 'web_search',
    label: '联网搜索',
    toolName: 'search_web',
    summary: '正在调用能力：联网搜索',
  };
  const liveTrace = {
    ...understandTrace,
    steps: [
      { id: 'stage-understand', stage: 'understand', status: 'completed', summary: '已完成理解' },
      {
        ...searchStep,
        liveReasoning: '先核对来源。',
        liveText: '实时结果',
        liveSourceCount: 1,
      },
    ],
  };
  const nextLiveTrace = {
    ...liveTrace,
    steps: liveTrace.steps.map(step => step.id === searchStep.id
      ? { ...step, liveText: '实时**结果继续**。', liveSourceCount: 2 }
      : step),
  };
  const completedTrace = {
    ...nextLiveTrace,
    steps: nextLiveTrace.steps.map(step => step.id === searchStep.id
      ? {
          ...step,
          status: 'completed',
          label: '联网搜索（2 个来源）',
          summary: '已完成联网搜索，找到 2 个来源',
        }
      : step),
  };
  const readyTrace = { ...completedTrace, status: 'ready' };
  const jobId = 'agentjob-search-live-stream';
  fixture.deps.startAgentJob = async options => ({
    id: options.jobId,
    status: 'running',
    agentTrace: understandTrace,
    data: { choices: [{ message: { content: '' } }] },
  });
  fixture.deps.waitJobEvent = async options => {
    const snapshot = (trace, text, status = 'running') => ({
      id: jobId,
      status,
      agentTrace: trace,
      data: { choices: [{ message: { content: text } }] },
    });
    options.onUpdate(snapshot(understandTrace, ''));
    options.onUpdate(snapshot(liveTrace, ''));
    const liveHost = bubble.querySelector('.agent-live-trace');
    assert.ok(liveHost, 'the first search delta must render the live tool card');
    const details = liveHost.querySelector('details');
    const liveText = liveHost.querySelector('[data-live-field="text"] .intent-reasoning-live-text');
    assert.ok(liveText, 'the live card must contain the streaming search output');
    assert.ok(bubble.querySelector('.intent-reasoning-steps.has-live-output'), 'the live timeline must expand to show streaming search output');
    assert.strictEqual(liveText.textContent, '实时结果');
    assert.strictEqual(liveText.scrollTop, liveText.scrollHeight, 'a long first snapshot must show the newest result');
    const searchToggle = liveText.parentElement.querySelector('button');
    assert.strictEqual(searchToggle.textContent, '展开');
    assert.strictEqual(searchToggle.getAttribute('aria-expanded'), 'false');
    liveText.scrollTop = 0;
    assert.match(liveHost.textContent, /先核对来源/);
    assert.match(liveHost.textContent, /1 个来源/);
    assert.strictEqual(liveHost.querySelectorAll('.intent-reasoning-step').length, 3,
      'prepare, understand, and search must remain the only timeline rows');
    assert.strictEqual(contentNode.textContent, '', 'search sub-response text must stay out of the final answer body');

    options.onUpdate(snapshot(nextLiveTrace, ''));
    const sameHost = bubble.querySelector('.agent-live-trace');
    assert.strictEqual(sameHost, liveHost, 'subsequent search deltas must reuse the live card host');
    assert.strictEqual(sameHost.querySelector('details'), details, 'subsequent search deltas must not rebuild the timeline shell');
    assert.strictEqual(
      sameHost.querySelector('[data-live-field="text"] .intent-reasoning-live-text'),
      liveText,
      'live search text must update in place instead of replacing its node',
    );
    assert.strictEqual(liveText.querySelector('strong')?.textContent, '结果继续');
    assert.strictEqual(liveText.textContent, '实时结果继续。');
    const emphasis = liveText.querySelector('strong');
    options.onUpdate(snapshot(nextLiveTrace, ''));
    assert.strictEqual(liveText.querySelector('strong'), emphasis, 'unchanged Markdown must keep its DOM on repeated snapshots');
    assert.strictEqual(liveText.scrollTop, liveText.scrollHeight, 'a compact preview must follow new chunks');
    assert.match(sameHost.textContent, /2 个来源/);

    options.onUpdate(snapshot(completedTrace, ''));
    assert.ok(bubble.querySelector('.agent-live-trace'), 'completed search output must stay visible while the final answer is being composed');
    const completedOutput = liveHost.querySelector('[data-live-field=text] .intent-reasoning-live-text');
    assert.strictEqual(completedOutput.querySelector('strong')?.textContent, '结果继续');
    assert.strictEqual(completedOutput.scrollTop, completedOutput.scrollHeight, 'completion must not jump back to the first line');
    completedOutput.click();
    const toggle = completedOutput.parentElement.querySelector('button');
    assert.strictEqual(toggle.getAttribute('aria-expanded'), 'true');
    assert.strictEqual(toggle.textContent, '收起');
    assert.strictEqual(completedOutput.scrollTop, completedOutput.scrollHeight, 'opening a long result must reveal the latest lines');
    assert.strictEqual(dom.window.document.querySelector('dialog'), null);
    assert.strictEqual(liveHost.querySelector('[data-live-field=reasoning] button').getAttribute('aria-expanded'), 'false');
    completedOutput.scrollTop = 24;
    completedOutput.dispatchEvent(new dom.window.Event('scroll'));
    options.onUpdate(snapshot({ ...completedTrace, progressText: '正在核对搜索结果。' }, ''));
    const restored = liveHost.querySelector('[data-live-field=text] .intent-reasoning-live-text');
    const restoredToggle = restored.parentElement.querySelector('button');
    assert.strictEqual(restoredToggle.getAttribute('aria-expanded'), 'true');
    assert.strictEqual(restored.scrollTop, 24, 'new steps must not interrupt reading earlier results');
    assert.strictEqual(dom.window.document.activeElement, restoredToggle, 'the active action must keep focus across tool redraws');
    restoredToggle.click();
    assert.strictEqual(restored.scrollTop, restored.scrollHeight, 'collapsing must resume following the latest output');
    assert.strictEqual(contentNode.textContent, '');

    options.onUpdate(snapshot(readyTrace, '最终回答。'));
    assert.strictEqual(bubble.querySelector('.agent-live-trace'), null, 'final answer streaming must replace the live process card');
    assert.strictEqual(contentNode.textContent, '最终回答。');
    assert.ok(!contentNode.textContent.includes('实时结果'), 'search live output must not leak into the final answer body');

    const finalJob = {
      ...snapshot(readyTrace, '最终回答。', 'done'),
      metrics: { durationMs: 120 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.runAgent({
    sessionId: fixture.session.id,
    jobId,
    promptText: '搜索最新消息',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: node,
    userMessageId: 'user-current',
  });

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.finalText, '最终回答。');
  const savedAssistant = fixture.calls.savedMessages.at(-1).messages.find(message => message.role === 'assistant');
  assert.strictEqual(savedAssistant.content, '最终回答。');
  assert.ok(!savedAssistant.rawText.includes('实时结果'), 'persisted assistant content must contain only the final answer');
  dom.window.close();
}


async function testRunAgentLoadsOnlyBrowserRequestedResourceContent() {
  const session = {
    id: 'session-agent-lazy-load',
    messages: [
      {
        id: 'u-history-image',
        role: 'user',
        content: '旧图',
        rawText: '旧图',
        messageIndex: '0',
        imageContext: JSON.stringify({
          referenceId: 'imgref_history',
          attachments: [{
            attachmentId: 'att_history',
            name: 'history.png',
            type: 'image/png',
            src: 'indexeddb://history.png',
          }],
        }),
      },
      { id: 'a-history-image', role: 'assistant', content: '看到旧图了', rawText: '看到旧图了', responseIndex: '1' },
      { id: 'u-current-image', role: 'user', content: '现在看这张图', rawText: '现在看这张图', messageIndex: '2' },
    ],
    display: [],
  };
  const liveItem = {
    id: 'display-agent-lazy',
    role: 'assistant',
    rawText: '正在处理你的请求',
    html: '',
    pending: '1',
    responseIndex: '3',
    jobId: '',
  };
  session.display.push(liveItem);
  const currentImage = {
    attachmentId: 'att_current',
    name: 'current.png',
    type: 'image/png',
    size: 4,
    dataUrl: 'data:image/png;base64,QUJD',
    src: 'data:image/png;base64,QUJD',
  };
  let prepareCalls = 0;
  let historyRestoreCalls = 0;
  let imageRefCalls = 0;
  const fixture = makeFixture({
    session,
    liveItem,
    deps: {
      prepareChatAttachments: async list => {
        prepareCalls += 1;
        return list;
      },
      restoreImageAttachmentsFromContext: async () => {
        historyRestoreCalls += 1;
        return [];
      },
      imageRefToDataUrl: async value => {
        imageRefCalls += 1;
        return value === 'indexeddb://history.png' ? 'data:image/png;base64,SGlTVE9SWQ==' : value;
      },
    },
  });
  let startPayload = null;
  let submitPayload = null;
  let resolveSubmit;
  const submitted = new Promise(resolve => { resolveSubmit = resolve; });
  const runningJob = {
    id: 'agentjob-lazyclient01',
    status: 'running',
    agentTrace: agentWorkflow.createInitialTrace(),
    data: { choices: [{ message: { content: '' } }] },
  };
  fixture.deps.startAgentJob = async options => {
    startPayload = options;
    runningJob.id = options.jobId;
    assert.strictEqual(prepareCalls, 0, 'starting the intent round must not prepare attachment blobs');
    assert.strictEqual(historyRestoreCalls, 0, 'starting the intent round must not open historical images');
    assert.strictEqual(imageRefCalls, 0, 'starting the intent round must not decode durable image references');
    return runningJob;
  };
  fixture.deps.submitAgentResources = async payload => {
    submitPayload = payload;
    resolveSubmit();
    return { accepted: true, requestId: payload.requestId, remainingCount: 0 };
  };
  fixture.deps.waitJobEvent = async options => {
    const currentResource = startPayload.request.resources.find(resource => resource.source === 'current');
    assert.ok(currentResource);
    const resourceRequest = {
      id: 'resource-req-client-1',
      resourceIds: [currentResource.id],
      createdAt: 1,
    };
    options.onUpdate({
      ...runningJob,
      resourceRequest,
      agentStreamSeq: 1,
      agentStreamFrameSeq: 1,
    });
    let timer = null;
    try {
      await Promise.race([
        submitted,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('resource request was not submitted by the browser')), 1000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    const finalJob = {
      ...runningJob,
      status: 'done',
      agentStreamSeq: 2,
      agentStreamFrameSeq: 2,
      agentTrace: {
        schema_version: 'agent_trace.v1',
        status: 'ready',
        title: '正在处理你的请求',
        steps: [],
        updatedAt: Date.now(),
      },
      data: { choices: [{ message: { content: '已看到当前图片' } }] },
      metrics: { durationMs: 20 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.runAgent({
    sessionId: session.id,
    jobId: 'agentjob-lazyclient01',
    promptText: '现在看这张图',
    rawPromptText: '现在看这张图',
    currentUserMessageIndex: 2,
    responseIndex: 3,
    liveItem,
    attachments: [currentImage],
    quotedAttachments: [],
  });

  assert.strictEqual(result.ok, true);
  assert.ok(startPayload, 'the Agent job must still be created');
  assert.deepStrictEqual(startPayload.request.resources.map(resource => resource.source), ['current', 'history']);
  assert.ok(startPayload.request.resources.every(resource => resource.deferred === true
    && !Object.hasOwn(resource, 'data') && !Object.hasOwn(resource, 'text')));
  assert.ok(!JSON.stringify(startPayload.request).includes('QUJD'),
    'starting the intent round must not serialize current image bytes');
  assert.strictEqual(historyRestoreCalls, 0, 'historical images must stay unopened until selected');
  assert.strictEqual(imageRefCalls, 0, 'building the intent request must not decode durable image references');

  const currentResource = startPayload.request.resources.find(resource => resource.source === 'current');
  assert.ok(submitPayload, 'the browser must answer the server resource request');
  assert.strictEqual(submitPayload.jobId, 'agentjob-lazyclient01');
  assert.strictEqual(submitPayload.requestId, 'resource-req-client-1');
  assert.deepStrictEqual(submitPayload.resources.map(resource => resource.id), [currentResource.id],
    'only the resource ID requested by the model may be loaded');
  assert.strictEqual(submitPayload.resources[0].data, currentImage.dataUrl);
  assert.strictEqual(submitPayload.resources[0].width, 100);
  assert.strictEqual(submitPayload.resources[0].height, 80);
  assert.strictEqual(prepareCalls, 1, 'the requested current image must be prepared exactly when loaded');
  assert.strictEqual(historyRestoreCalls, 0, 'unrequested historical attachment blobs must remain unread');
  assert.strictEqual(imageRefCalls, 0);
  assert.ok(fixture.calls.savedSnapshots.some(snapshot => (
    snapshot?.resourceHints?.length === 2
    && !JSON.stringify(snapshot.resourceHints).includes('QUJD')
  )), 'resume snapshots must retain only lightweight resource hints');
}

async function testResumeAgentJobRebuildsLazyResourceLoadersFromSnapshot() {
  const restoredDataUrl = 'data:image/png;base64,UkVTVU1F';
  const session = {
    id: 'session-agent-resume-resource',
    messages: [{
      id: 'u-resume-resource',
      role: 'user',
      content: '描述恢复后的图片',
      rawText: '描述恢复后的图片',
      messageIndex: '0',
      imageContext: JSON.stringify({
        referenceId: 'imgref_resume',
        attachments: [{
          attachmentId: 'att_resume',
          name: 'resume.png',
          type: 'image/png',
          src: 'indexeddb://resume.png',
        }],
      }),
    }],
    display: [{
      id: 'display-resume-resource',
      role: 'assistant',
      rawText: '正在处理你的请求',
      html: '',
      pending: '1',
      responseIndex: '1',
      jobId: '',
    }],
  };
  const liveItem = session.display[0];
  let restoreCalls = 0;
  let prepareCalls = 0;
  const fixture = makeFixture({
    session,
    liveItem,
    deps: {
      restoreImageAttachmentsFromContext: async context => {
        restoreCalls += 1;
        return (context?.attachments || []).map(item => ({
          ...item,
          dataUrl: restoredDataUrl,
          file: null,
        }));
      },
      prepareChatAttachments: async list => {
        prepareCalls += 1;
        return list;
      },
    },
  });
  const currentAttachment = {
    attachmentId: 'att_resume',
    name: 'resume.png',
    type: 'image/png',
    src: 'indexeddb://resume.png',
  };
  const requestWorkflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const prepared = await requestWorkflow.buildAgentRequest({
    sessionId: session.id,
    promptText: '描述恢复后的图片',
    rawPromptText: '描述恢复后的图片',
    currentUserMessageIndex: 0,
    attachments: [currentAttachment],
  });
  assert.strictEqual(restoreCalls, 0, 'metadata-only request assembly must not open persisted image blobs');
  assert.strictEqual(prepareCalls, 0);
  assert.strictEqual(prepared.request.resources.length, 1);
  assert.strictEqual(prepared.request.resources[0].deferred, true);

  fixture.calls.persistedStorage.set(session.id, {
    id: 'agentjob-resumeresource',
    kind: 'agent',
    prompt: '描述恢复后的图片',
    startedAt: Date.now() - 1000,
    displayItemId: liveItem.id,
    responseIndex: 1,
    currentUserMessageIndex: 0,
    agentTextRevision: 0,
    agentTrace: agentWorkflow.createInitialTrace(),
    images: [],
    artifacts: [],
    resourceHints: prepared.resourceHints,
  });
  fixture.state.activeRuns.clear();
  let startCalls = 0;
  let getCalls = 0;
  let submitPayload = null;
  let resolveSubmit;
  const submitted = new Promise(resolve => { resolveSubmit = resolve; });
  fixture.deps.startAgentJob = async () => {
    startCalls += 1;
    throw new Error('resumed jobs must not restart');
  };
  fixture.deps.getAgentJob = async () => {
    getCalls += 1;
    return {
      id: 'agentjob-resumeresource',
      status: 'running',
      agentTrace: agentWorkflow.createInitialTrace(),
      data: { choices: [{ message: { content: '' } }] },
      resourceRequest: {
        id: 'resource-req-resume-1',
        resourceIds: [prepared.request.resources[0].id],
        createdAt: 1,
      },
    };
  };
  fixture.deps.submitAgentResources = async payload => {
    submitPayload = payload;
    resolveSubmit();
    return { accepted: true, requestId: payload.requestId, remainingCount: 0 };
  };
  fixture.deps.waitJobEvent = async options => {
    let timer = null;
    try {
      await Promise.race([
        submitted,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('resumed browser did not rebuild the resource loader')), 1000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    const finalJob = {
      id: 'agentjob-resumeresource',
      status: 'done',
      agentTrace: {
        schema_version: 'agent_trace.v1',
        status: 'ready',
        title: '正在处理你的请求',
        steps: [],
        updatedAt: Date.now(),
      },
      data: { choices: [{ message: { content: '恢复后已看到图片' } }] },
      metrics: { durationMs: 15 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.resumeAgentJob(session.id);
  assert.strictEqual(result.finalText, '恢复后已看到图片');
  assert.strictEqual(startCalls, 0);
  assert.strictEqual(getCalls, 1);
  assert.strictEqual(restoreCalls, 1, 'resume must load only the resource requested after reload');
  assert.strictEqual(prepareCalls, 1);
  assert.ok(submitPayload);
  assert.strictEqual(submitPayload.requestId, 'resource-req-resume-1');
  assert.deepStrictEqual(submitPayload.resources.map(resource => resource.id), [prepared.request.resources[0].id]);
  assert.strictEqual(submitPayload.resources[0].data, restoredDataUrl);
}

async function testBuildAgentRequestLoadsInlineCurrentPhotoWhenPersistedCacheUnavailable() {
  const dataUrl = 'data:image/jpeg;base64,QUJD';
  const indexedRef = 'indexeddb://attachment-user-photo';
  const session = {
    id: 'session-current-photo',
    messages: [{
      id: 'u-current-photo',
      role: 'user',
      content: 'Inspect this photo',
      rawText: 'Inspect this photo',
      messageIndex: '0',
      imageContext: JSON.stringify({
        target: 'uploaded',
        attachments: [{
          id: 'att-user-photo',
          name: 'image.jpg',
          type: 'image/jpeg',
          size: 3,
          src: indexedRef,
        }],
      }),
    }],
    display: [],
  };
  const rawAttachment = {
    attachmentId: 'att-user-photo',
    name: 'image.jpg',
    type: 'image/jpeg',
    size: 3,
    dataUrl,
    previewSrc: indexedRef,
    persistedSrc: indexedRef,
  };
  let prepareCalls = 0;
  const fixture = makeFixture({
    session,
    deps: {
      prepareChatAttachments: async list => {
        prepareCalls += 1;
        return list;
      },
    },
  });
  const persistedReads = [];
  const unavailablePersistedRef = async ref => {
    persistedReads.push(ref);
    throw new Error('persisted cache is unavailable');
  };
  const contextWorkflow = imageContextWorkflow.createImageContextWorkflow({
    getState: () => fixture.state,
    getActiveSession: () => session,
    isImageFile: item => String(item?.type || item?.file?.type || '').startsWith('image/'),
    imageRefToFile: unavailablePersistedRef,
    imageRefToDataUrl: unavailablePersistedRef,
  });
  fixture.deps.restoreImageAttachmentsFromContext = contextWorkflow.restoreImageAttachmentsFromContext;
  fixture.deps.imageRefToDataUrl = unavailablePersistedRef;
  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const prepared = await workflow.buildAgentRequest({
    sessionId: session.id,
    promptText: 'Inspect this photo',
    rawPromptText: 'Inspect this photo',
    currentUserMessageIndex: 0,
    attachments: [rawAttachment],
  });

  assert.strictEqual(prepared.request.resources.length, 1);
  assert.strictEqual(prepared.request.resources[0].deferred, true);
  assert.ok(!JSON.stringify(prepared.request).includes('QUJD'), 'building the request must remain metadata-only');
  assert.strictEqual(prepareCalls, 0, 'the raw upload must not be prepared before the model requests it');

  const loaded = await prepared.resourceLoaders.get(prepared.request.resources[0].id)();
  assert.strictEqual(loaded.data, dataUrl, 'the requested current photo must load through its persisted context source');
  assert.strictEqual(loaded.mime, 'image/jpeg');
  assert.strictEqual(prepareCalls, 1, 'the requested current photo must be prepared exactly once when loaded');
  assert.deepStrictEqual(persistedReads, [], 'an inline current photo must not depend on its IndexedDB copy while chat UI still has the upload');
}

async function testResumeAgentJobClearsBodyStatusBeforeRenderingTrace() {
  const readingText = '\u6b63\u5728\u8bfb\u53d6\u5f53\u524d\u5bf9\u8bdd\u4e0a\u4e0b\u6587';
  const waitingText = '\u6b63\u5728\u5904\u7406\u4f60\u7684\u8bf7\u6c42';
  const progressText = '\u6b63\u5728\u7406\u89e3\u9700\u6c42';
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble"><div class="content"></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const contentNode = node.querySelector('.content');
  contentNode.textContent = readingText;
  const liveItem = {
    id: 'display-resume-status',
    role: 'assistant',
    rawText: readingText,
    html: '',
    pending: '1',
    responseIndex: '1',
    jobId: 'agentjob-resume-status',
    outputStarted: false,
  };
  const session = {
    id: 'session-resume-status',
    messages: [{ id: 'user-resume-status', role: 'user', content: 'continue', rawText: 'continue', messageIndex: '0' }],
    display: [liveItem],
  };
  const runningTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: waitingText,
    progressText,
    updatedAt: 200,
    steps: [],
  };
  const fixture = makeFixture({ session, liveItem, node, deps: { textThrottleMs: 0 } });
  fixture.calls.persistedStorage.set(session.id, {
    id: liveItem.jobId,
    kind: 'agent',
    prompt: 'continue',
    startedAt: Date.now() - 1000,
    displayItemId: liveItem.id,
    responseIndex: 1,
    submissionId: 'submit-resume-status',
    agentTrace: runningTrace,
  });
  fixture.state.activeRuns.clear();
  fixture.deps.getAgentJob = async () => ({
    id: liveItem.jobId,
    status: 'running',
    agentTrace: runningTrace,
    data: { choices: [{ message: { content: '' } }] },
  });
  let observed = null;
  fixture.deps.waitJobEvent = async options => {
    observed = {
      content: contentNode.textContent,
      trace: node.querySelector('.agent-live-trace')?.textContent || '',
    };
    const finalJob = {
      id: liveItem.jobId,
      status: 'done',
      agentTrace: { ...runningTrace, status: 'ready', progressText: '' },
      data: { choices: [{ message: { content: 'completed answer' } }] },
      metrics: { durationMs: 20 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };
  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.resumeAgentJob(session.id);

  assert.strictEqual(result.ok, true);
  assert.ok(observed, 'resumed agent job must enter the live follower');
  assert.strictEqual(observed.content.trim(), '', 'restoring a live agent trace must clear stale status text from the answer body');
  assert.ok(observed.trace.includes(waitingText), 'the live trace must remain visible as the waiting surface');
  dom.window.close();
}

async function testRunAgentMarksResumableSnapshotOnlyAfterServerAccepts() {
  const fixture = makeFixture();
  let releaseStart = () => {};
  let startEnteredResolve = () => {};
  const startEntered = new Promise(resolve => { startEnteredResolve = resolve; });
  const startGate = new Promise(resolve => { releaseStart = resolve; });
  let observedDuringWait = null;
  fixture.deps.startAgentJob = async ({ jobId }) => {
    startEnteredResolve();
    await startGate;
    return {
      id: jobId,
      status: 'running',
      agentTrace: agentWorkflow.createInitialTrace(),
      data: { choices: [{ message: { content: '' } }] },
    };
  };
  fixture.deps.waitJobEvent = async options => {
    observedDuringWait = {
      liveJobId: fixture.liveItem.jobId,
      acceptedSnapshots: fixture.calls.savedSnapshots.filter(snapshot => snapshot?.handoffAccepted === true).length,
    };
    const finalJob = {
      id: 'agentjob-acceptance-gate',
      status: 'done',
      agentTrace: { status: 'ready', title: '正在处理你的请求', steps: [] },
      data: { choices: [{ message: { content: '已完成' } }] },
      metrics: { durationMs: 12 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };
  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const running = workflow.runAgent({
    sessionId: fixture.session.id,
    jobId: 'agentjob-acceptance-gate',
    promptText: '请处理这个任务',
    rawPromptText: '请处理这个任务',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: fixture.node,
  });

  await startEntered;
  const beforeAcceptance = {
    liveJobId: fixture.liveItem.jobId,
    nodeJobId: fixture.node.dataset.jobId,
    snapshotFlags: fixture.calls.savedSnapshots.map(snapshot => snapshot?.handoffAccepted),
  };
  releaseStart();
  const result = await running;

  assert.strictEqual(beforeAcceptance.liveJobId, '',
    'the display projection must not advertise an unaccepted agentjob id to refresh recovery');
  assert.strictEqual(beforeAcceptance.nodeJobId, undefined,
    'the DOM must not advertise an unaccepted agentjob id to refresh recovery');
  assert.ok(beforeAcceptance.snapshotFlags.length > 0,
    'pre-dispatch snapshots may still validate storage before the request leaves the browser');
  assert.ok(beforeAcceptance.snapshotFlags.every(flag => flag === false),
    'a pre-dispatch snapshot must be explicitly marked as not yet accepted by the server');
  assert.strictEqual(observedDuringWait.liveJobId, 'agentjob-acceptance-gate',
    'the accepted job id must be attached before following the server job');
  assert.ok(observedDuringWait.acceptedSnapshots >= 1,
    'server acceptance must persist a resumable handoff snapshot');
  assert.strictEqual(result.finalText, '已完成');
}

async function testResumeAgentJobLabelsPreHandoffMissingJobWithoutFalseTaskLoss() {
  const liveItem = {
    id: 'display-prehandoff',
    role: 'assistant',
    rawText: '正在处理你的请求',
    html: '',
    pending: '1',
    responseIndex: '1',
    jobId: '',
  };
  const session = {
    id: 'session-prehandoff',
    messages: [{ id: 'user-prehandoff', role: 'user', content: '请处理', rawText: '请处理', messageIndex: '0' }],
    display: [liveItem],
  };
  const fixture = makeFixture({ session, liveItem });
  fixture.calls.persistedStorage.set(session.id, {
    id: 'agentjob-prehandoff-missing',
    kind: 'agent',
    handoffAccepted: false,
    prompt: '请处理',
    startedAt: Date.now() - 200,
    displayItemId: liveItem.id,
    responseIndex: 1,
    submissionId: 'submit-prehandoff',
  });
  fixture.state.activeRuns.clear();
  fixture.deps.getAgentJob = async () => {
    const error = new Error('任务不存在或服务已重启，请重新发送');
    error.statusCode = 404;
    throw error;
  };
  fixture.deps.waitJobEvent = async () => {
    throw new Error('an unaccepted handoff must not enter the live follower');
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.resumeAgentJob(session.id);

  assert.strictEqual(result, false);
  const displayed = fixture.calls.errors.at(-1)?.error;
  assert.ok(displayed, 'the stale pre-handoff projection must be settled with an explicit error');
  assert.match(String(displayed.message || ''), /尚未.*服务端/,
    'an unaccepted handoff must be reported as not yet delivered, not as a vanished server task');
  assert.doesNotMatch(String(displayed.message || ''), /恢复任务不存在/);
  assert.strictEqual(fixture.calls.persistedStorage.has(session.id), false,
    'the unaccepted snapshot must be cleared so refresh cannot repeat the false 404');
  assert.strictEqual(fixture.calls.settled.at(-1)?.[1]?.outcome, 'failed');
}

async function testResumeAgentJobAdoptsPreHandoffSnapshotWhenServerHasJob() {
  const liveItem = {
    id: 'display-prehandoff-accepted',
    role: 'assistant',
    rawText: '正在处理你的请求',
    html: '',
    pending: '1',
    responseIndex: '1',
    jobId: '',
  };
  const session = {
    id: 'session-prehandoff-accepted',
    messages: [{ id: 'user-prehandoff-accepted', role: 'user', content: '请处理', rawText: '请处理', messageIndex: '0' }],
    display: [liveItem],
  };
  const fixture = makeFixture({ session, liveItem });
  const jobId = 'agentjob-prehandoff-accepted';
  fixture.calls.persistedStorage.set(session.id, {
    id: jobId,
    kind: 'agent',
    handoffAccepted: false,
    prompt: '请处理',
    startedAt: Date.now() - 200,
    displayItemId: liveItem.id,
    responseIndex: 1,
    submissionId: 'submit-prehandoff-accepted',
  });
  fixture.state.activeRuns.clear();
  fixture.deps.getAgentJob = async () => ({
    id: jobId,
    status: 'running',
    agentTrace: agentWorkflow.createInitialTrace(),
    data: { choices: [{ message: { content: '' } }] },
  });
  let observedAfterAcceptance = null;
  fixture.deps.waitJobEvent = async options => {
    observedAfterAcceptance = {
      liveJobId: fixture.liveItem.jobId,
      nodeJobId: fixture.node.dataset.jobId,
      storedHandoffAccepted: fixture.calls.persistedStorage.get(session.id)?.handoffAccepted,
    };
    const finalJob = {
      id: jobId,
      status: 'done',
      agentTrace: { status: 'ready', title: '正在处理你的请求', steps: [] },
      data: { choices: [{ message: { content: '服务端已完成' } }] },
      metrics: { durationMs: 12 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.resumeAgentJob(session.id);

  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(observedAfterAcceptance, {
    liveJobId: jobId,
    nodeJobId: jobId,
    storedHandoffAccepted: true,
  }, 'a pre-handoff snapshot must adopt a server-confirmed job instead of treating the request as lost');
  assert.strictEqual(result.finalText, '服务端已完成');
  assert.strictEqual(fixture.calls.errors.length, 0);
  assert.strictEqual(fixture.calls.persistedStorage.has(session.id), false,
    'the recovered snapshot must clear after the completed answer commits');
}

async function testAgentWaitingTraceMeasuresStepDurations() {
  const initial = agentWorkflow.createInitialTrace();
  const initialPrepare = initial.steps.find(step => step.id === 'stage-prepare');
  assert.ok(Number.isFinite(initialPrepare?.startedAt) && initialPrepare.startedAt > 0,
    'the client prepare step must record when waiting begins');
  assert.strictEqual(Object.hasOwn(initialPrepare, 'durationMs'), false);

  const fixture = makeFixture();
  const scheduledTimers = [];
  const clearedTimers = [];
  fixture.deps.setTimeout = (callback, delay) => {
    const id = scheduledTimers.length + 1;
    scheduledTimers.push({ id, callback, delay });
    return id;
  };
  fixture.deps.clearTimeout = id => {
    clearedTimers.push(id);
  };
  let understandStartedAt = 0;
  fixture.deps.startAgentJob = async options => {
    const savedTrace = fixture.calls.savedSnapshots.at(-1)?.agentTrace;
    const prepare = savedTrace?.steps?.find(step => step.id === 'stage-prepare');
    assert.ok(prepare?.startedAt, 'the initial prepare timing must be persisted into the recovery snapshot');
    understandStartedAt = prepare.startedAt + 800;
    return {
      id: options.jobId,
      status: 'running',
      agentTrace: {
        schema_version: 'agent_trace.v1',
        status: 'running',
        title: '正在处理你的请求',
        updatedAt: understandStartedAt,
        steps: [{
          id: 'stage-understand',
          stage: 'understand',
          status: 'running',
          summary: '理解需求',
          startedAt: understandStartedAt,
        }],
      },
      data: { choices: [{ message: { content: '' } }] },
    };
  };
  fixture.deps.waitJobEvent = async options => {
    const finalJob = {
      id: options.url.split('/').filter(Boolean).at(-2),
      status: 'done',
      agentTrace: {
        schema_version: 'agent_trace.v1',
        status: 'ready',
        title: '正在处理你的请求',
        updatedAt: understandStartedAt + 450,
        steps: [{
          id: 'stage-understand',
          stage: 'understand',
          status: 'completed',
          summary: '已完成理解',
          startedAt: understandStartedAt,
          durationMs: 450,
        }],
      },
      data: { choices: [{ message: { content: '完成' } }] },
      metrics: { durationMs: 1250 },
    };
    options.onUpdate(finalJob);
    return finalJob;
  };

  const workflow = agentWorkflow.createAgentWorkflow(fixture.deps);
  const result = await workflow.runAgent({
    sessionId: fixture.session.id,
    jobId: 'agentjob-step-duration',
    promptText: '请处理这个任务',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: fixture.node,
  });

  assert.strictEqual(result.ok, true);
  assert.ok(scheduledTimers.some(timer => timer.delay === 250),
    'a running waiting trace must schedule live duration refreshes');
  assert.ok(clearedTimers.length > 0,
    'finishing the job must clear the live duration timer');
  const mergedHtml = fixture.calls.traceHtml.find(html => html.includes('准备上下文') && html.includes('理解需求'));
  assert.ok(mergedHtml, 'the waiting trace must render both the carried prepare step and the active understanding step');
  const traceDom = new JSDOM(mergedHtml);
  try {
    const rows = [...traceDom.window.document.querySelectorAll('.intent-reasoning-step')];
    assert.strictEqual(rows.length, 2);
    const prepare = rows[0];
    assert.strictEqual(prepare.dataset.status, 'completed');
    assert.strictEqual(prepare.querySelector('.intent-reasoning-step-duration')?.textContent, '800ms',
      'the prepare step must close its duration when the first server step arrives');
    assert.match(prepare.getAttribute('aria-label') || '', /耗时 800ms/);
    const understanding = rows[1];
    assert.strictEqual(understanding.dataset.status, 'running');
    assert.strictEqual(understanding.dataset.stepStartedAt, String(understandStartedAt));
    assert.ok(understanding.querySelector('.intent-reasoning-step-duration'),
      'the running server step must render a live duration label');
  } finally {
    traceDom.window.close();
  }
}

async function testAgentFinalizationKeepsStreamedReasoningWhenTerminalSnapshotOmitsIt() {
  const dom = new JSDOM('<!doctype html><div id="messages"><article class="message assistant"><div class="bubble"><div class="content markdown-body"></div></div></article></div>');
  const node = dom.window.document.querySelector('.message');
  const fixture = makeFixture({ node });
  fixture.state.reasoningMode = true;
  const reasoning = reasoningWorkflow.createReasoningWorkflow({
    state: fixture.state,
    document: dom.window.document,
    renderMarkdown: value => '<p>' + formatting.escapeHtml(String(value || '')) + '</p>',
    bindInlineCopyButtons: () => {},
    commitStreamingOutput: () => true,
    scrollToActiveOutput: () => {},
  });
  fixture.deps.updateReasoning = reasoning.updateReasoning;
  fixture.deps.clearReasoning = reasoning.clearReasoning;
  let finalDisplayOptions = null;
  fixture.deps.updateSessionDisplayItem = (sessionId, item, role, content, options = {}) => {
    item.role = role;
    item.rawText = options.rawText ?? content;
    item.pending = options.pending ? '1' : '';
    item.reasoningText = options.reasoning || '';
    item.keepReasoning = !!options.keepReasoning && !!item.reasoningText;
    finalDisplayOptions = { ...options };
  };
  const runningTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在处理你的请求',
    steps: [{ id: 'stage-understand', stage: 'understand', status: 'running', summary: '理解你的需求' }],
  };
  const snapshot = (message, status = 'running', trace = runningTrace) => ({
    id: 'agentjob-reasoning-final',
    status,
    agentTrace: trace,
    data: { choices: [{ message }] },
    metrics: { durationMs: 120 },
  });
  let streamedPanel = null;
  fixture.deps.startAgentJob = async () => snapshot({ content: '', reasoning_content: '' });
  fixture.deps.waitJobEvent = async ({ onUpdate }) => {
    onUpdate(snapshot({ content: '', reasoning_content: '先分析构图' }));
    streamedPanel = node.querySelector('.reasoning-panel');
    assert.ok(streamedPanel, 'streaming reasoning must render before completion');
    const finalJob = snapshot(
      { content: '图片已生成', reasoning_content: '' },
      'done',
      { ...runningTrace, status: 'ready', steps: [] },
    );
    onUpdate(finalJob);
    return finalJob;
  };

  const result = await agentWorkflow.createAgentWorkflow(fixture.deps).runAgent({
    sessionId: fixture.session.id,
    jobId: 'agentjob-reasoning-final',
    promptText: '请处理这个任务',
    responseIndex: 1,
    liveItem: fixture.liveItem,
    assistantNode: node,
  });

  assert.strictEqual(result.ok, true);
  const panel = node.querySelector('.reasoning-panel');
  assert.strictEqual(panel, streamedPanel, 'terminal snapshots without reasoning must keep the streamed reasoning panel');
  assert.strictEqual(panel.dataset.collapsed, '1', 'the preserved reasoning panel must collapse as completed');
  assert.match(panel.querySelector('.reasoning-content')?.textContent || '', /先分析构图/);
  assert.strictEqual(finalDisplayOptions?.reasoning, '先分析构图',
    'canonical display state must retain the streamed reasoning text');
  assert.strictEqual(fixture.liveItem.reasoningText, '先分析构图');
  assert.strictEqual(fixture.liveItem.agentReasoningDone, true);
  dom.window.close();
}

async function testResumeBindsEqualNameFilesByIdentityEvenAfterReordering() {
  const items = ['Alpha', 'Bravo', 'Delta'].map(id => ({ id, name: 'report.txt', type: 'text/plain',
    size: 5, text: id, src: 'indexeddb://' + id }));
  const user = { role: 'user', messageIndex: '0', content: 'compare', attachmentContext: JSON.stringify({ attachments: items }) };
  const liveItem = { id: 'display', role: 'assistant', pending: '1', responseIndex: '1' };
  const session = { id: 'files', messages: [user], display: [liveItem] };
  const { deps, calls, state } = makeFixture({ session, liveItem });
  const prepared = await agentWorkflow.createAgentWorkflow(deps).buildAgentRequest({
    sessionId: session.id, promptText: 'compare', currentUserMessageIndex: 0, attachments: items,
  });
  const snapshot = { id: 'agentjob-equalfiles', kind: 'agent', handoffAccepted: true, displayItemId: 'display',
    prompt: 'compare', responseIndex: 1, currentUserMessageIndex: 0, resourceHints: prepared.resourceHints };
  calls.persistedStorage.set(session.id, snapshot);
  state.activeRuns.clear();
  user.attachmentContext = JSON.stringify({ attachments: [items[1], items[2], items[0]] });
  const resourceIds = prepared.request.resources.map(item => item.id);
  let received;
  const delivered = new Promise(resolve => { received = resolve; });
  deps.getAgentJob = async () => ({ id: snapshot.id, status: 'running', resourceRequest: { id: 'req', resourceIds } });
  deps.submitAgentResources = async ({ resources }) => { received(resources); };
  deps.waitJobEvent = async ({ onUpdate }) => {
    await delivered;
    onUpdate({ status: 'done', id: snapshot.id, data: { choices: [{ message: { content: 'ok' } }] } });
  };
  await agentWorkflow.createAgentWorkflow(deps).resumeAgentJob(session.id);
  assert.deepStrictEqual((await delivered).map(item => item.text), ['Alpha', 'Bravo', 'Delta']);
  assert.deepStrictEqual(prepared.resourceHints.map(hint => hint.itemIndex), [0, 1, 2]);
}

module.exports = [
  testResumeBindsEqualNameFilesByIdentityEvenAfterReordering,
  testConcurrentAgentSessionsKeepLiveOutputIsolated,
  testAgentKeepsTheFirstDisplayedImageWhenLaterWorkFails,
  testAgentWaitingTraceMeasuresStepDurations,
  testBuildAgentRequestIncludesResourcesAndMCPCapabilities,
  testBuildAgentRequestUsesDedicatedAgentReasoningDefault,
  testAgentRequestDefersMcpDirectoryLoadingToBackend,
  testBuildAgentRequestUsesDedicatedAgentModelAndPreservesSessionOverride,
  testBuildAgentRequestKeepsMoreThanLegacyMcpLimits,
  testBuildAgentRequestUsesGlobalWebSearchPreference,
  testBuildAgentRequestNormalizesBearerClientTokens,
  testBuildAgentMessagesTruncatesReplacementHistory,
  testBuildAgentMessagesPreservesQuotePriorityWithinCurrentMessageBudget,
  testEmptyBackgroundSessionNeverBorrowsActiveHistory,
  testBuildAgentMessagesPreservesWholeHistoryWhenItFits,
  testBuildAgentMessagesRecallsOmittedSecondPlanAndSummarizesOlderHistory,
  testAgentSummarizesOnlyOmittedHistoryWhenEnabled,
  testBuildAgentRequestKeepsTrimmedHistoryResourceAnchor,
  testBuildAgentMessagesSkipsRecentReferenceAndManualQuoteAutoRecall,
  testBuildAgentMessagesRecallRespectsReplacementCutoff,
  testBuildAgentMessagesClosesSupersededUserRequestBeforeNewQuestion,
  testRunAgentStreamsTraceAndCommitsFinalText,
  testAsyncFollowUpFailureIsSilent,
  testAsyncFollowUpsBindToOriginalAssistantAfterLaterTurn,
  testStaleAsyncFollowUpsDoNotReplaceRegeneratedAnswer,
  testAgentTraceKeepsPrepareRowWhenUnderstandingStarts,
  testAgentWorkflowStreamsNarrationIntoCardThenHidesCardForFinalAnswer,
  testAgentWorkflowStreamsSearchOutputInsideLiveToolCard,
  testAgentWorkflowClearsProvisionalTextAfterTextResetRevision,
  testAgentWorkflowKeepsProcessNarrationInCardAndNeverResurrectsWaitingSurface,
  testAgentStreamsReasoningAndDoesNotReinsertItAtCompletion,
  testAgentFinalizationKeepsStreamedReasoningWhenTerminalSnapshotOmitsIt,
  testAgentReasoningStartsWhenFirstDeltaFollowsToolExecution,
  testAgentReasoningChunksKeepWaitingTraceDomStable,
  testAgentLiveImageHostSurvivesTextStreamingAndCompletion,
  testAgentLiveProgressPersistsAcrossMultipleImagesUntilFinalTextStarts,
  testResumeAgentJobShowsRestoredImagesWithProgressWhileRunning,
  testResumeAgentJobPrefersNewerLiveTraceOverStaleSnapshot,
  testResumeAgentJobClearsBodyStatusBeforeRenderingTrace,
  testAgentWorkflowNeverResurrectsLiveTraceAfterTextStarts,
  testRunAgentScrollsLongWaitingTraceToCurrentStep,
  testFinalizeArtifactCombinesAgentTextAndImage,
  testAgentDisplaysGeneratedImageBeforeJobCompletes,
  testResumeAgentJobFinalizesWithoutRestarting,
  testResumeAgentJobChecksTheSameJobWhenTheEventStreamFailsToOpen,
  testResumeAgentJobPreservesStreamedOutput,
  testRunAgentTerminalFailureDisposesConsumedServerJob,
  testRunAgentFinalizesAllDeliveredImagesAfterJobDisappears,
  testResumeAgentJobFinalizesAllDeliveredImagesWhenServerJobIsMissing,
  testRunAgentPreservesDeliveredImagesWhenRestartedJobWasIncomplete,
  testAgentArtifactFailureIsNotRetriedOnProgressSnapshots,
  testTraceProjectionStripsSensitiveFields,
  testTraceToHtmlShowsDynamicStatusAndMcpIdentityWithoutSensitiveData,
  testAgentTraceTitleUsesRequestedImageCountAcrossCalls,
  testAgentRequestKeepsFiveGeneratedHistoryImagesAheadOfFourOldUploads,
  testRunAgentLoadsOnlyBrowserRequestedResourceContent,
  testResumeAgentJobRebuildsLazyResourceLoadersFromSnapshot,
  testBuildAgentRequestLoadsInlineCurrentPhotoWhenPersistedCacheUnavailable,
  testRunAgentMarksResumableSnapshotOnlyAfterServerAccepts,
  testResumeAgentJobLabelsPreHandoffMissingJobWithoutFalseTaskLoss,
  testResumeAgentJobAdoptsPreHandoffSnapshotWhenServerHasJob,
];
