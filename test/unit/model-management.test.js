'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const modelService = require('../../client/services/model-service');
const modelUi = require('../../client/app/model-ui');
const modelCore = require('../../client/core/models');
const customSelect = require('../../client/app/custom-select-workflow');

async function testModelServiceBuildsCanonicalProxyRequest() {
  const calls = [];
  const payload = { data: [{ id: 'gpt-5', type: 'chat' }] };
  const result = await modelService.requestModels({
    baseUrl: 'https://example.test/v1',
    apiKey: 'sk-test',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, text: async () => JSON.stringify(payload) };
    },
    parseResponseJson: async response => JSON.parse(await response.text()),
    normalizeError: () => 'unexpected',
  });
  assert.deepStrictEqual(result, payload);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, '/api/models');
  assert.strictEqual(calls[0].init.method, 'POST');
  assert.deepStrictEqual(JSON.parse(calls[0].init.body), {
    baseUrl: 'https://example.test/v1',
    apiKey: 'sk-test',
    query: {},
    payload: {},
    method: 'GET',
  });
}

async function testModelServiceReportsConfigurationNetworkAndUpstreamFailures() {
  const deps = {
    parseResponseJson: async response => response.payload,
    normalizeError: (_error, payload) => payload.error.message,
  };
  await assert.rejects(modelService.requestModels({ ...deps, baseUrl: '' }), /请先配置 Endpoint Base URL/);
  await assert.rejects(
    modelService.requestModels({ ...deps, baseUrl: 'https://example.test/v1', fetchImpl: async () => { throw new Error('offline'); } }),
    /连接接口失败：offline/,
  );
  await assert.rejects(
    modelService.requestModels({
      ...deps,
      baseUrl: 'https://example.test/v1',
      fetchImpl: async () => ({ ok: false, payload: { error: { message: 'denied' } } }),
    }),
    /denied/,
  );
}

function testModelUiRendersTypedDeduplicatedOptionsAndSelections() {
  const dom = new JSDOM('<select id="chatModel"></select><select id="agentModel"></select><select id="imageModel"></select>');
  const updates = [];
  const refreshes = [];
  const getElement = id => dom.window.document.getElementById(id);
  const result = modelUi.renderModelOptions({
    models: ['chat-main', 'chat-alt', 'image-main', 'chat-main', '', 'unknown-model'],
    modelMeta: {
      'chat-main': { type: 'chat' },
      'chat-alt': { type: 'chat' },
      'image-main': { type: 'image' },
      'unknown-model': { unrecognized: true },
    },
    values: { chatModel: 'chat-main', agentModel: 'chat-alt', imageModel: 'image-main' },
    getElement,
    isModelAllowedFor: (id, type) => {
      const actual = id.startsWith('chat') ? 'chat' : id.startsWith('image') ? 'image' : '';
      return !actual || actual === type;
    },
    escapeHtml: value => String(value).replace(/</g, '&lt;'),
    updateCustomSelect: select => updates.push(select.id),
    refreshCustomSelectOptions: select => refreshes.push(select.id),
  });
  assert.deepStrictEqual(result, {
    chatModels: ['chat-main', 'chat-alt', 'unknown-model'],
    imageModels: ['image-main', 'unknown-model'],
  });
  assert.strictEqual(getElement('chatModel').value, 'chat-main');
  assert.strictEqual(getElement('agentModel').value, 'chat-alt');
  assert.strictEqual(getElement('imageModel').value, 'image-main');
  assert.ok(getElement('chatModel').textContent.includes('unknown-model（未知类型）'));
  assert.strictEqual(getElement('agentModel').options[0].textContent, '跟随聊天模型');
  assert.ok(getElement('agentModel').textContent.includes('chat-alt'));
  assert.ok(!getElement('agentModel').textContent.includes('image-main'));
  assert.strictEqual(getElement('searchModel'), null, 'search model is configured in the admin console, not the local model selector');
  assert.deepStrictEqual(updates, ['chatModel', 'agentModel', 'imageModel']);
  assert.deepStrictEqual(refreshes, ['chatModel', 'agentModel', 'imageModel']);
}

async function testModelUiControllerCommitsSuccessAndRecoversFailureState() {
  const dom = new JSDOM(`
    <button id="loadModelsBtn"></button><div id="modelLoadStatus"></div>
    <select id="chatModel"><option value="old" selected>old</option></select>
    <select id="agentModel"><option value="chat-main" selected>chat-main</option></select>
    <select id="imageModel"></select>
  `);
  const state = { models: [], modelMeta: {} };
  const calls = [];
  const getElement = id => dom.window.document.getElementById(id);
  const controller = modelUi.createModelUiController({
    getState: () => state,
    getElement,
    requestModels: async () => ({ data: [{ id: 'chat-main', type: 'chat' }, { id: 'mystery' }] }),
    extractModels: payload => ({
      models: payload.data.map(item => item.id),
      meta: { 'chat-main': { type: 'chat' }, mystery: { unrecognized: true } },
    }),
    isModelAllowedFor: () => true,
    renderSessionModelArea: () => calls.push('render-session'),
    saveConfig: silent => calls.push(['save', silent]),
  });
  await controller.loadModels();
  assert.deepStrictEqual(state.models, ['chat-main', 'mystery']);
  assert.strictEqual(state.modelMeta.mystery.unrecognized, true);
  assert.strictEqual(getElement('modelLoadStatus').textContent, '已加载 2 个，1 个未知类型');
  assert.strictEqual(getElement('loadModelsBtn').disabled, false);
  assert.strictEqual(getElement('agentModel').value, 'chat-main', 'loading models must preserve the current Agent model');
  assert.deepStrictEqual(calls, ['render-session', ['save', true]]);

  const failing = modelUi.createModelUiController({
    getState: () => state,
    getElement,
    requestModels: async () => ({ data: [] }),
    extractModels: () => ({ models: [], meta: {} }),
  });
  await failing.loadModels();
  assert.strictEqual(getElement('modelLoadStatus').textContent, '未从 /models 返回中识别到模型列表');
  assert.strictEqual(getElement('loadModelsBtn').disabled, false);
}

function testModelCoreClassifiesExplicitInferredAndUnknownCapabilities() {
  assert.strictEqual(modelCore.normalizeModelType('image_generation'), 'image');
  assert.strictEqual(modelCore.inferModelType({ id: 'text-embedding-3-large' }), 'embedding');
  assert.strictEqual(modelCore.inferModelType({ id: 'gpt-image-1' }), 'image');
  assert.strictEqual(modelCore.inferModelType({ id: 'custom-model' }), '');
  assert.strictEqual(modelCore.inferModelType({ id: 'custom-model', type: 'audio' }), '');
  assert.deepStrictEqual(modelCore.extractModels({ data: ['gpt-5', { id: 'flux-1', type: 'image_generation' }, {}] }), [
    { id: 'gpt-5', type: 'chat', inferred: true, unrecognized: false },
    { id: 'flux-1', type: 'image', inferred: false, unrecognized: false },
  ]);
}

function testBrowserModelFacadeKeepsUnknownModelsAvailableToBothSelectors() {
  const previousModels = global.ChatUICoreModels;
  const previousCore = global.ChatUICore;
  const modulePath = require.resolve('../../client/core/browser');
  delete require.cache[modulePath];
  global.ChatUICoreModels = modelCore;
  try {
    require('../../client/core/browser');
    const extracted = global.ChatUICore.models.extractModels({ data: [
      { id: 'gpt-5' },
      { id: 'gpt-image-1' },
      { id: 'text-embedding-3-large' },
      { id: 'vendor-special-model' },
    ] });
    assert.deepStrictEqual(extracted.models, ['gpt-5', 'gpt-image-1', 'text-embedding-3-large', 'vendor-special-model']);
    assert.deepStrictEqual(extracted.meta['gpt-5'], { id: 'gpt-5', type: 'chat', unrecognized: false, inferred: true });
    assert.deepStrictEqual(extracted.meta['gpt-image-1'], { id: 'gpt-image-1', type: 'image', unrecognized: false, inferred: true });
    assert.deepStrictEqual(extracted.meta['text-embedding-3-large'], { id: 'text-embedding-3-large', type: 'embedding', unrecognized: false, inferred: true });
    assert.deepStrictEqual(extracted.meta['vendor-special-model'], { id: 'vendor-special-model', type: '', unrecognized: true, inferred: false });
    assert.strictEqual(global.ChatUICore.models.isModelAllowedFor('text-embedding-3-large', 'chat', extracted.meta), false);
    assert.strictEqual(global.ChatUICore.models.isModelAllowedFor('text-embedding-3-large', 'image', extracted.meta), false);
    assert.strictEqual(global.ChatUICore.models.isModelAllowedFor('vendor-special-model', 'chat', extracted.meta), true);
    assert.strictEqual(global.ChatUICore.models.isModelAllowedFor('vendor-special-model', 'image', extracted.meta), true);
  } finally {
    delete require.cache[modulePath];
    if (previousModels === undefined) delete global.ChatUICoreModels;
    else global.ChatUICoreModels = previousModels;
    if (previousCore === undefined) delete global.ChatUICore;
    else global.ChatUICore = previousCore;
  }
}

function testAgentModelDropdownFloatsWithoutExpandingConfigGridOverflow() {
  const dom = new JSDOM(`
    <div id="configModal" class="modal show">
      <div class="config-dialog">
        <div class="config-grid">
          <section class="config-card connection-config-card">连接信息</section>
          <section class="config-card">
            <label>
              <span>Agent 模型</span>
              <select id="agentModel"><option value="chat-main">chat-main</option></select>
            </label>
          </section>
        </div>
      </div>
    </div>
  `);
  const { window } = dom;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1366 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
  const workflow = customSelect.createCustomSelectWorkflow({
    getElement: id => window.document.getElementById(id),
    document: window.document,
    window,
  });
  workflow.enhanceConfigSelects();
  const select = window.document.getElementById('agentModel');
  const wrapper = select.closest('.custom-select');
  const trigger = wrapper.querySelector('.custom-select-trigger');
  const menu = wrapper.querySelector('.custom-select-menu');
  trigger.getBoundingClientRect = () => {
    // Simulate the real grid scrollbar squeeze if the menu is still in-flow when opened.
    const squeezed = wrapper.classList.contains('open') && menu.style.position !== 'fixed';
    return {
      left: squeezed ? 787.4 : 790,
      right: squeezed ? 1019.6 : 1024,
      top: 419,
      bottom: 457,
      width: squeezed ? 232.2 : 234,
      height: 38,
    };
  };
  menu.getBoundingClientRect = () => ({
    left: 790,
    right: 1024,
    top: 465,
    bottom: 695,
    width: 234,
    height: 230,
  });

  trigger.dispatchEvent(new window.Event('pointerdown', { bubbles: true, cancelable: true }));

  assert.ok(wrapper.classList.contains('open'), 'Agent model dropdown should open');
  assert.strictEqual(menu.style.position, 'fixed',
    'Agent model menu must leave the config grid scroll flow so opening it cannot squeeze the connection card');
  assert.strictEqual(menu.style.left, '790px');
  assert.strictEqual(menu.style.top, '465px');
  assert.strictEqual(menu.style.width, '234px');
  assert.strictEqual(menu.style.right, 'auto');
  assert.strictEqual(menu.style.bottom, 'auto');

  workflow.closeAllCustomSelects();
  assert.ok(!wrapper.classList.contains('open'), 'Agent model dropdown should close');
  assert.strictEqual(menu.getAttribute('style'), null,
    'closing the selector must restore the menu to its normal layout state');
}

function testConfigSelectPortalsMenuAndCommitsFirstOptionActivation() {
  const dom = new JSDOM(`
    <div id="configModal" class="modal show">
      <div class="config-dialog">
        <div class="config-grid">
          <label>
            <span>聊天模型</span>
            <select id="chatModel">
              <option value="">请选择模型</option>
              <option value="chat-a">chat-a</option>
              <option value="chat-b">chat-b</option>
            </select>
          </label>
        </div>
      </div>
    </div>
  `, { url: 'https://chatui.example/' });
  const { window } = dom;
  const document = window.document;
  try {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1366 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
    const changes = [];
    const workflow = customSelect.createCustomSelectWorkflow({
      getElement: id => document.getElementById(id),
      document,
      window,
    });
    workflow.enhanceConfigSelects(['chatModel']);
    const select = document.getElementById('chatModel');
    const wrapper = select.closest('.custom-select');
    const trigger = wrapper.querySelector('.custom-select-trigger');
    const menu = wrapper.querySelector('.custom-select-menu');
    trigger.getBoundingClientRect = () => ({ left: 120, right: 380, top: 162, bottom: 200, width: 260, height: 38 });
    menu.getBoundingClientRect = () => ({ left: 120, right: 380, top: 208, bottom: 408, width: 260, height: 200 });
    select.addEventListener('change', () => changes.push(select.value));

    trigger.dispatchEvent(new window.Event('pointerdown', { bubbles: true, cancelable: true }));
    assert.strictEqual(wrapper.classList.contains('open'), true);
    assert.strictEqual(menu.parentNode, document.body,
      'the scrollable config dialog menu must be portaled to body before options can receive focus');
    assert.strictEqual(document.querySelector('.config-grid').contains(menu), false);
    assert.strictEqual(menu.classList.contains('portal-menu'), true);
    assert.strictEqual(menu.style.position, 'fixed');
    assert.strictEqual(menu.style.maxHeight, '250px', 'the portaled menu must keep its bounded scroll height');

    const option = menu.querySelector('[data-value="chat-b"]');
    option.dispatchEvent(new window.Event('pointerdown', { bubbles: true, cancelable: true }));
    option.focus();
    assert.strictEqual(wrapper.classList.contains('open'), true,
      'moving focus into the portaled option must not close the menu');
    option.dispatchEvent(new window.Event('pointerup', { bubbles: true, cancelable: true }));

    assert.strictEqual(select.value, 'chat-b', 'the first option activation must commit immediately');
    assert.deepStrictEqual(changes, ['chat-b']);
    assert.strictEqual(wrapper.classList.contains('open'), false);
    assert.strictEqual(menu.parentNode, wrapper, 'closing must restore the menu into the selector wrapper');
    assert.strictEqual(menu.getAttribute('style'), null);

    trigger.dispatchEvent(new window.Event('pointerdown', { bubbles: true, cancelable: true }));
    menu.dispatchEvent(new window.Event('scroll'));
    assert.strictEqual(wrapper.classList.contains('open'), true,
      'scrolling the portaled option list itself must not trigger the document scroll-close guard');

    select.innerHTML = '<option value="chat-a">chat-a</option><option value="chat-c">chat-c</option>';
    workflow.refreshCustomSelectOptions(select);
    assert.strictEqual(menu.querySelectorAll('.custom-select-option').length, 2,
      'option refreshes must still reach a menu that is currently portaled to body');
    select.value = 'chat-c';
    workflow.updateCustomSelect(select);
    assert.strictEqual(menu.querySelector('[data-value="chat-c"]').classList.contains('selected'), true,
      'selection state updates must reach the portaled menu');

    workflow.closeAllCustomSelects();
    assert.strictEqual(menu.parentNode, wrapper);
    assert.strictEqual(wrapper.classList.contains('open'), false);
  } finally {
    dom.window.close();
  }
}

function testIndexConfigExposesDedicatedAgentModelSelector() {
  const root = path.join(__dirname, '..', '..');
  const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(index, /<span>Agent 模型<\/span>\s*<select id="agentModel"><\/select>/);
  assert.ok(!index.includes('id="searchModel"'), 'local search model selector must stay removed');
  assert.ok(!index.includes('搜索模型'), 'search model must be configured in the admin console');
  const flatTheme = fs.readFileSync(path.join(root, 'styles/flat-theme.css'), 'utf8');
  assert.match(flatTheme, /#configModal \.model-config-layout\{[^}]*grid-template-columns:repeat\(2,minmax\(0,1fr\)\)!important/,
    'the conversation and image model groups should sit side by side');
  assert.match(flatTheme, /#configModal \.model-config-group\{[^}]*grid-template-columns:minmax\(0,1fr\)!important/,
    'chat and Agent selectors should stack without an empty third column');
  assert.ok(!/#configModal \.model-config-layout\{[^}]*grid-template-columns:repeat\(3,/.test(flatTheme));
  assert.ok(!/#configModal \.model-config-group\{[^}]*grid-template-columns:repeat\(3,/.test(flatTheme));
  assert.ok(index.includes('id="chatModel"'), 'chat model selector must remain available as the Agent fallback');
  assert.ok(!index.includes('id="routeModel"'), 'legacy route model control must stay removed');
}

function testConfigCustomSelectEnhancesAgentModelControl() {
  const dom = new JSDOM(`
    <select id="chatModel"><option value="chat-main">chat-main</option></select>
    <select id="agentModel"><option value="chat-main">chat-main</option></select>
  `);
  const workflow = customSelect.createCustomSelectWorkflow({
    getElement: id => dom.window.document.getElementById(id),
    document: dom.window.document,
    window: dom.window,
  });
  workflow.enhanceConfigSelects();
  assert.ok(dom.window.document.getElementById('agentModel').closest('.custom-select'),
    'Agent model selector must use the same custom select treatment as chat and image models');
  assert.strictEqual(dom.window.document.getElementById('searchModel'), null);
}

module.exports = [
  testModelServiceBuildsCanonicalProxyRequest,
  testModelServiceReportsConfigurationNetworkAndUpstreamFailures,
  testModelUiRendersTypedDeduplicatedOptionsAndSelections,
  testModelUiControllerCommitsSuccessAndRecoversFailureState,
  testModelCoreClassifiesExplicitInferredAndUnknownCapabilities,
  testBrowserModelFacadeKeepsUnknownModelsAvailableToBothSelectors,
  testConfigSelectPortalsMenuAndCommitsFirstOptionActivation,
  testIndexConfigExposesDedicatedAgentModelSelector,
  testConfigCustomSelectEnhancesAgentModelControl,
  testAgentModelDropdownFloatsWithoutExpandingConfigGridOverflow,
];
