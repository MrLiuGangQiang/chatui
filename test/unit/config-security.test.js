'use strict';

const assert = require('assert');
const configModule = require('../../client/app/config-workflow');
const mediaWorkflowModule = require('../../client/app/media-workflow');
const chatService = require('../../client/services/chat-service');

function createStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: key => values.get(key) || null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
}

function createConfigHarness(stored = {}, extraDeps = {}) {
  const storage = createStorage({ config: JSON.stringify(stored) });
  const elements = new Map(['baseUrl', 'apiKey', 'chatModel', 'agentModel', 'searchModel', 'imageModel', 'imageSize', 'systemPrompt', 'imageStylePrompt']
    .map(id => [id, { value: id === 'baseUrl' ? 'https://gateway.example/v1' : '' }]));
  const workflow = configModule.createConfigWorkflow({
    state: { models: [], modelMeta: {}, sessions: [], activeSessionId: '' },
    getElement: id => elements.get(id),
    localStorage: storage,
    sessionStorage: storage,
    document: { body: { classList: { add() {}, remove() {} } } },
    window: { sessionStorage: storage, setTimeout },
    crypto: { getRandomValues() {} },
    CONFIG_KEY: 'config',
    renderModelOptions() {},
    updateCustomSelect() {},
    enhanceConfigSelects() {},
    closeAllCustomSelects() {},
    getActiveSession: () => ({}),
    saveSessionsMeta() {},
    toast() {},
    ...extraDeps,
  });
  return { workflow, storage, elements };
}

function testLegacyDirectModeIsIgnoredAndRemovedFromPersistedConfiguration() {
  const { workflow, storage } = createConfigHarness({ directMode: true });
  assert.strictEqual(Object.hasOwn(workflow.getConfig(), 'directMode'), false);
  workflow.saveConfig(true);
  assert.strictEqual(Object.hasOwn(JSON.parse(storage.getItem('config')), 'directMode'), false);
  assert.strictEqual(Object.hasOwn(configModule.defaults, 'directMode'), false);
}




function testLegacyRouteModelIsRemovedFromPersistedConfiguration() {
  const { workflow, storage } = createConfigHarness({ routeModel: 'legacy-route-model' });
  assert.strictEqual(Object.hasOwn(workflow.getConfig(), 'routeModel'), false);
  workflow.saveConfig(true);
  const persisted = JSON.parse(storage.getItem('config'));
  assert.strictEqual(Object.hasOwn(persisted, 'routeModel'), false, 'retired routeModel must not be written back to configuration');
}

function testAgentModelPersistsIndependentlyFromChatModel() {
  const { workflow, storage, elements } = createConfigHarness({
    chatModel: 'chat-main',
    agentModel: 'agent-main',
  });
  elements.get('chatModel').value = 'chat-main';
  elements.get('agentModel').value = 'agent-main';
  assert.strictEqual(workflow.getConfig().agentModel, 'agent-main');
  workflow.saveConfig(true);
  const persisted = JSON.parse(storage.getItem('config'));
  assert.strictEqual(persisted.chatModel, 'chat-main');
  assert.strictEqual(persisted.agentModel, 'agent-main');
  elements.get('chatModel').value = 'chat-next';
  assert.strictEqual(workflow.getConfig().agentModel, 'agent-main',
    'changing the chat model must not overwrite the dedicated Agent model');
}

function testSearchModelPersistsIndependentlyFromChatAndAgentModels() {
  const { workflow, storage, elements } = createConfigHarness({
    chatModel: 'chat-main',
    agentModel: 'agent-main',
    searchModel: 'search-main',
  });
  elements.get('chatModel').value = 'chat-main';
  elements.get('agentModel').value = 'agent-main';
  elements.get('searchModel').value = 'search-main';
  assert.strictEqual(workflow.getConfig().searchModel, 'search-main');
  workflow.saveConfig(true);
  const persisted = JSON.parse(storage.getItem('config'));
  assert.strictEqual(persisted.searchModel, 'search-main');
  elements.get('chatModel').value = 'chat-next';
  elements.get('agentModel').value = 'agent-next';
  assert.strictEqual(workflow.getConfig().searchModel, 'search-main',
    'changing chat or Agent models must not overwrite the dedicated search model');
}

function testAgentModelLoadsAfterModelOptionsRender() {
  const storage = createStorage({
    config: JSON.stringify({
      chatModel: 'chat-main',
      agentModel: 'agent-main',
      searchModel: 'search-main',
      models: ['chat-main', 'agent-main', 'search-main'],
    }),
  });
  const elements = new Map(['baseUrl', 'apiKey', 'chatModel', 'agentModel', 'searchModel', 'imageModel', 'imageSize', 'systemPrompt', 'imageStylePrompt']
    .map(id => [id, { value: id === 'baseUrl' ? 'https://gateway.example/v1' : '' }]));
  const workflow = configModule.createConfigWorkflow({
    state: { models: [], modelMeta: {}, sessions: [], activeSessionId: '' },
    getElement: id => elements.get(id),
    localStorage: storage,
    sessionStorage: storage,
    document: { body: { classList: { add() {}, remove() {} } } },
    window: { sessionStorage: storage, setTimeout },
    CONFIG_KEY: 'config',
    renderModelOptions(chatModel, imageModel) {
      elements.get('chatModel').value = chatModel;
      elements.get('imageModel').value = imageModel;
      elements.get('agentModel').value = '';
      elements.get('searchModel').value = '';
    },
    updateCustomSelect() {},
    enhanceConfigSelects() {},
    closeAllCustomSelects() {},
    saveSessionsMeta() {},
    toast() {},
  });
  workflow.loadConfig();
  assert.strictEqual(elements.get('chatModel').value, 'chat-main');
  assert.strictEqual(elements.get('agentModel').value, 'agent-main',
    'stored Agent model must be restored after model options are rendered');
  assert.strictEqual(elements.get('searchModel').value, 'search-main',
    'stored search model must be restored after model options are rendered');
  assert.strictEqual(workflow.getConfig().agentModel, 'agent-main');
  assert.strictEqual(workflow.getConfig().searchModel, 'search-main');
}

function testBusySessionBlocksAgentModelChange() {
  const { workflow, storage, elements } = createConfigHarness(
    { chatModel: 'chat-main', agentModel: 'agent-main' },
    {
      state: { models: [], modelMeta: {}, sessions: [{ id: 'session-busy' }], activeSessionId: 'session-busy' },
      isSessionBusy: () => true,
    },
  );
  elements.get('chatModel').value = 'chat-main';
  elements.get('agentModel').value = 'agent-next';
  assert.strictEqual(workflow.saveConfig(true), false);
  assert.strictEqual(elements.get('agentModel').value, 'agent-main');
  assert.strictEqual(JSON.parse(storage.getItem('config')).agentModel, 'agent-main');
}

function testBusySessionBlocksSearchModelChange() {
  const { workflow, storage, elements } = createConfigHarness(
    { chatModel: 'chat-main', agentModel: 'agent-main', searchModel: 'search-main' },
    {
      state: { models: [], modelMeta: {}, sessions: [{ id: 'session-busy' }], activeSessionId: 'session-busy' },
      isSessionBusy: () => true,
    },
  );
  elements.get('chatModel').value = 'chat-main';
  elements.get('agentModel').value = 'agent-main';
  elements.get('searchModel').value = 'search-next';
  assert.strictEqual(workflow.saveConfig(true), false);
  assert.strictEqual(elements.get('searchModel').value, 'search-main');
  assert.strictEqual(JSON.parse(storage.getItem('config')).searchModel, 'search-main');
}

function testClearingDefaultSystemPromptPersistsAsEmpty() {
  const { workflow, storage, elements } = createConfigHarness({
    systemPrompt: '你是一个专业、简洁、准确的中文助手。',
    imageStylePrompt: '写实摄影风格，柔和自然光。',
  });
  elements.get('systemPrompt').value = '';
  elements.get('imageStylePrompt').value = '';
  assert.strictEqual(workflow.getConfig().systemPrompt, '', 'an intentionally cleared default prompt must not resurrect the stored value');
  assert.strictEqual(workflow.getConfig().imageStylePrompt, '', 'an intentionally cleared image style prompt must not resurrect the stored value');
  workflow.saveConfig(true);
  const persisted = JSON.parse(storage.getItem('config'));
  assert.strictEqual(persisted.systemPrompt, '', 'save must persist the cleared default prompt');
  assert.strictEqual(persisted.imageStylePrompt, '', 'save must persist the cleared image style prompt');
}

function testClearingApiKeyRemovesThePersistedKey() {
  const storage = createStorage({
    config: JSON.stringify({ systemPrompt: 'x' }),
    'config:api-key': 'sk-stale-secret',
  });
  const elements = new Map(['baseUrl', 'apiKey', 'chatModel', 'agentModel', 'searchModel', 'imageModel', 'imageSize', 'systemPrompt', 'imageStylePrompt']
    .map(id => [id, { value: id === 'baseUrl' ? 'https://gateway.example/v1' : '' }]));
  const workflow = configModule.createConfigWorkflow({
    state: { models: [], modelMeta: {}, sessions: [], activeSessionId: '' },
    getElement: id => elements.get(id),
    localStorage: storage,
    sessionStorage: storage,
    document: { body: { classList: { add() {}, remove() {} } } },
    window: { sessionStorage: storage, setTimeout },
    CONFIG_KEY: 'config',
    renderModelOptions() {},
    updateCustomSelect() {},
    enhanceConfigSelects() {},
    closeAllCustomSelects() {},
    getActiveSession: () => ({}),
    saveSessionsMeta() {},
    toast() {},
  });
  assert.strictEqual(workflow.getConfig().apiKey, '', 'a cleared api key field must not fall back to the persisted key');
  workflow.saveConfig(true);
  assert.strictEqual(storage.getItem('config:api-key'), null, 'saving an empty api key must remove the persisted key');
}

async function testChatJsonRequestsAlwaysUseTheValidatedLocalProxy() {
  const calls = [];
  const payload = await chatService.requestJson({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, body: { ok: true } };
    },
    url: 'https://gateway.example/v1/chat/completions',
    payload: { model: 'gpt-5' },
    apiKey: 'sk-secret',
    directMode: true,
    baseUrl: 'https://gateway.example/v1',
    headers: { 'X-Trace': 'trace-1' },
    submissionId: 'submit-route-1',
    toProxyUrl: () => '/api/chat/completions',
    parseResponseJson: async response => response.body,
    normalizeError: () => 'unexpected',
  });
  assert.deepStrictEqual(payload, { ok: true });
  assert.strictEqual(calls[0].url, '/api/chat/completions');
  assert.strictEqual(calls[0].init.headers.Authorization, undefined);
  assert.strictEqual(calls[0].init.headers['X-Trace'], undefined);
  assert.deepStrictEqual(JSON.parse(calls[0].init.body), {
    baseUrl: 'https://gateway.example/v1',
    apiKey: 'sk-secret',
    payload: { model: 'gpt-5' },
    method: 'POST',
    headers: { 'X-Trace': 'trace-1' },
    submissionId: 'submit-route-1',
  });
}

async function testImageDownloadsNeverSendApiKeysFromTheBrowserToReturnedUrls() {
  const calls = [];
  const expectedBlob = { type: 'image/png', size: 4 };
  const workflow = mediaWorkflowModule.createMediaWorkflow({
    IMAGE_DB: 'test-db',
    IMAGE_STORE: 'images',
    TRANSPARENT_PIXEL: 'data:image/gif;base64,AAAA',
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    state: { sessions: [], attachments: [], activeRuns: new Map(), liveRuns: new Map(), attachmentDrafts: new Map() },
    localStorage: { getItem: () => null },
    imageStoreHelpers: {
      createImageStore: () => ({
        openImageDb: async () => ({}),
        putImageBlob: async () => {},
        getImageBlob: async () => null,
        clearImageDb: async () => {},
        deleteImageDbKeys: async () => {},
        getImageDbKeys: async () => [],
      }),
      collectIndexedDbKeys: (_value, keys) => keys,
      dataUrlToBlob: async () => expectedBlob,
      imageBlobSize: async () => null,
      fitImageThumb: () => ({ width: 1, height: 1 }),
    },
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (url === '/api/image') return { ok: true, blob: async () => expectedBlob };
      return {
        ok: false,
        headers: { get: () => 'text/plain' },
        blob: async () => { throw new Error('unexpected direct blob'); },
      };
    },
    parseResponseJson: async () => ({}),
    normalizeError: () => 'unexpected',
  });

  const result = await workflow.fetchImageBlob('https://cdn.example.test/result.png', {
    baseUrl: 'https://gateway.example/v1',
    apiKey: 'sk-secret',
    directMode: true,
  });
  assert.strictEqual(result, expectedBlob);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0].url, 'https://cdn.example.test/result.png');
  assert.strictEqual(calls[0].init.headers.Authorization, undefined);
  assert.deepStrictEqual(calls[0].init.headers, {}, 'the browser may try a public image URL only without credentials');
  assert.strictEqual(calls[1].url, '/api/image');
  assert.strictEqual(calls[1].init.headers.Authorization, undefined);
  assert.deepStrictEqual(JSON.parse(calls[1].init.body), {
    baseUrl: 'https://gateway.example/v1',
    apiKey: 'sk-secret',
    url: 'https://cdn.example.test/result.png',
  });
}

module.exports = [
  testLegacyDirectModeIsIgnoredAndRemovedFromPersistedConfiguration,
  testLegacyRouteModelIsRemovedFromPersistedConfiguration,
  testAgentModelPersistsIndependentlyFromChatModel,
  testSearchModelPersistsIndependentlyFromChatAndAgentModels,
  testAgentModelLoadsAfterModelOptionsRender,
  testBusySessionBlocksAgentModelChange,
  testBusySessionBlocksSearchModelChange,
  testClearingDefaultSystemPromptPersistsAsEmpty,
  testClearingApiKeyRemovesThePersistedKey,

  testChatJsonRequestsAlwaysUseTheValidatedLocalProxy,
  testImageDownloadsNeverSendApiKeysFromTheBrowserToReturnedUrls,
];




