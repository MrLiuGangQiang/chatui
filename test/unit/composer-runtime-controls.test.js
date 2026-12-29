'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { createSessionUiWorkflow } = require('../../client/app/session-ui-workflow');
const { createReasoningWorkflow } = require('../../client/app/reasoning-workflow');
const { createConfigWorkflow } = require('../../client/app/config-workflow');
const { createSession } = require('../../client/app/state');
const { captureReasoningRequestSettings } = require('../../client/app/chat-workflow');
const sessionConfig = require('../../client/app/session-config');
const composerLayout = require('../../client/app/composer-layout-workflow');

const root = path.join(__dirname, '..', '..');

function testComposerShowsRuntimeSwitcherBesideSendButton() {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const dom = new JSDOM(html);
  const document = dom.window.document;
  const right = document.querySelector('#composer .composer-action-right');

  assert.ok(right, 'the composer must expose a right-side action group');
  assert.ok(right.querySelector('#sessionModelBtn'), 'the session model segment must sit beside the send button');
  assert.ok(right.querySelector('#reasoningMenuBtn'), 'the reasoning segment must sit beside the send button');
  assert.ok(right.querySelector('#sendBtn'), 'the send button must belong to the same right-side action group');
  assert.strictEqual(document.querySelector('.composer-action-left #sessionModelBtn'), null, 'the model control must leave the left tool group');
  assert.ok(document.getElementById('sessionModelLabel'), 'the current session model must be visible without opening a menu');
  assert.ok(document.getElementById('reasoningTypeLabel'), 'the current reasoning effort must be visible without opening a menu');
  assert.ok(document.querySelector('[data-reasoning-type="none"]'), 'the reasoning menu must allow turning thinking off');

  const composerCss = fs.readFileSync(path.join(root, 'styles', 'composer.css'), 'utf8');
  assert.ok(composerCss.includes('.composer-action-right'), 'the right-side group must have an explicit layout contract');
  assert.ok(composerCss.includes('.composer-runtime-switch'), 'the model and reasoning segments must render as one visual switch');
}

function testRuntimeControlValueDoesNotClipDescenders() {
  const composerCss = fs.readFileSync(path.join(root, 'styles', 'composer.css'), 'utf8');
  const dom = new JSDOM(`<!doctype html><style>${composerCss}</style>
    <div class="composer-actions">
      <div class="composer-runtime-switch">
        <button class="session-model-btn has-session-model" type="button">
          <span class="runtime-control-kind">Model</span>
          <span id="runtimeValue" class="runtime-control-value session-model-label">qlm-flash</span>
        </button>
      </div>
    </div>`);
  const style = dom.window.getComputedStyle(dom.window.document.getElementById('runtimeValue'));
  const fontSize = Number.parseFloat(style.fontSize);
  const lineHeight = Number.parseFloat(style.lineHeight);
  const lineHeightPx = style.lineHeight.endsWith('px') ? lineHeight : lineHeight * fontSize;

  assert.ok(
    lineHeightPx >= fontSize * 1.2,
    `runtime values must keep enough line-height for descenders; got ${style.lineHeight} at ${style.fontSize}`,
  );
}

function testSessionModelLabelShowsEffectiveModelForCurrentSession() {
  const dom = new JSDOM(`
    <button id="sessionModelBtn"><span id="sessionModelLabel"></span></button>
    <div id="sessionModelPanel"></div>
  `);
  const document = dom.window.document;
  const state = { models: ['gpt-5.2', 'gpt-5-mini'] };
  const session = { chatModel: '' };
  const config = { chatModel: 'gpt-5.2' };
  const workflow = createSessionUiWorkflow({
    getState: () => state,
    getElement: id => document.getElementById(id),
    document,
    getActiveSession: () => session,
    getConfig: () => config,
    isModelAllowedFor: () => true,
    escapeHtml: value => String(value || ''),
    sessionConfig,
  });

  workflow.renderSessionModelArea();
  assert.strictEqual(document.getElementById('sessionModelLabel').textContent, 'gpt-5.2');
  assert.strictEqual(document.getElementById('sessionModelBtn').dataset.modelSource, 'global');

  session.chatModel = 'gpt-5-mini';
  workflow.renderSessionModelArea();
  assert.strictEqual(document.getElementById('sessionModelLabel').textContent, 'gpt-5-mini');
  assert.strictEqual(document.getElementById('sessionModelBtn').dataset.modelSource, 'session');
  assert.match(document.getElementById('sessionModelBtn').title, /gpt-5-mini/);
}

function testSessionModelLabelFollowsConfiguredAgentModelUntilSessionOverride() {
  const dom = new JSDOM(`
    <button id="sessionModelBtn"><span id="sessionModelLabel"></span></button>
    <div id="sessionModelPanel"></div>
  `);
  const document = dom.window.document;
  const state = { models: ['chat-main', 'agent-main', 'session-main'] };
  const session = { chatModel: '' };
  const config = { chatModel: 'chat-main', agentModel: 'agent-main' };
  const workflow = createSessionUiWorkflow({
    getState: () => state,
    getElement: id => document.getElementById(id),
    document,
    getActiveSession: () => session,
    getConfig: () => config,
    isModelAllowedFor: () => true,
    escapeHtml: value => String(value || ''),
    sessionConfig,
  });

  workflow.renderSessionModelArea();
  assert.strictEqual(document.getElementById('sessionModelLabel').textContent, 'agent-main');
  assert.strictEqual(document.getElementById('sessionModelBtn').dataset.modelSource, 'global');
  assert.ok(document.getElementById('sessionModelPanel').textContent.includes('跟随全局 · agent-main'));

  session.chatModel = 'session-main';
  workflow.renderSessionModelArea();
  assert.strictEqual(document.getElementById('sessionModelLabel').textContent, 'session-main');
  assert.strictEqual(document.getElementById('sessionModelBtn').dataset.modelSource, 'session');
}

function testReasoningLabelShowsCurrentEffortAndSupportsOff() {
  const dom = new JSDOM(`
    <button id="reasoningMenuBtn"><span id="reasoningTypeLabel"></span></button>
    <div id="reasoningMenu">
      <button data-reasoning-type="none"></button>
      <button data-reasoning-type="low"></button>
      <button data-reasoning-type="medium"></button>
      <button data-reasoning-type="high"></button>
      <button data-reasoning-type="xhigh"></button>
      <button data-reasoning-type="max"></button>
    </div>
  `);
  const document = dom.window.document;
  const state = { activeSessionId: 'session-a', reasoningMode: true, reasoningType: 'max' };
  const session = { id: 'session-a', reasoningMode: true, reasoningType: 'max' };
  const storage = new Map();
  const workflow = createReasoningWorkflow({
    state,
    $: id => document.getElementById(id),
    document,
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) },
    getActiveSession: () => session,
    saveSessionsMeta: () => {},
    isSessionBusy: () => false,
  });

  workflow.updateReasoningControls();
  assert.strictEqual(document.getElementById('reasoningTypeLabel').textContent, '最高');
  assert.match(document.getElementById('reasoningMenuBtn').title, /max/);

  workflow.setReasoningType('none');
  assert.strictEqual(state.reasoningMode, false);
  assert.strictEqual(state.reasoningType, 'none');
  assert.strictEqual(document.getElementById('reasoningTypeLabel').textContent, '不思考');
  assert.strictEqual(document.querySelector('[data-reasoning-type="none"]').getAttribute('aria-checked'), 'true');
  assert.strictEqual(document.getElementById('reasoningMenuBtn').disabled, false);

  workflow.openReasoningMenu();
  assert.strictEqual(document.getElementById('reasoningMenu').classList.contains('show'), true, 'the effort menu must still open while thinking is off');
  assert.strictEqual(document.getElementById('reasoningMenu').getAttribute('aria-hidden'), 'false');
}

function testChatAndAgentDefaultReasoningStayScopedToModelRowsAndSessionOverrides() {
  const dom = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), { url: 'https://example.test/' });
  try {
    const { document, localStorage } = dom.window;
    const $ = id => document.getElementById(id);
    const chatDefault = $('defaultChatReasoningType');
    const agentDefault = $('defaultAgentReasoningType');
    assert.ok(chatDefault, 'chat model must expose its own default reasoning selector');
    assert.ok(agentDefault, 'Agent model must expose its own default reasoning selector');
    assert.strictEqual($('defaultReasoningType'), null, 'there must not be a separate default reasoning row');
    assert.strictEqual(agentDefault.value, 'follow', 'Agent reasoning must default to following chat');
    assert.strictEqual(agentDefault.selectedOptions[0]?.textContent, '跟随聊天');
    const chatRow = chatDefault.closest('.model-config-row');
    const agentRow = agentDefault.closest('.model-config-row');
    assert.ok(chatRow?.closest('.chat-model-group'), 'chat default must sit in the conversation model group');
    assert.ok(chatRow?.contains($('chatModel')), 'chat default must share the chat model row');
    assert.ok(agentRow?.contains($('agentModel')), 'Agent default must share the Agent model row');
    assert.notStrictEqual(chatRow, agentRow, 'chat and Agent defaults must be independent controls');
    const menuValues = [...document.querySelectorAll('[data-reasoning-type]')].map(item => item.dataset.reasoningType);
    assert.deepStrictEqual([...chatDefault.options].map(option => option.value), menuValues);
    assert.deepStrictEqual([...chatDefault.options].map(option => option.dataset.level), menuValues,
      'chat levels must retain their real English effort identifiers');
    assert.deepStrictEqual([...agentDefault.options].map(option => option.value), ['follow', ...menuValues]);
    assert.deepStrictEqual([...agentDefault.options].map(option => option.dataset.level), ['follow', ...menuValues],
      'Agent levels must include follow and the real English effort identifiers');
    assert.strictEqual(chatDefault.dataset.menuTitle, '思考强度');
    assert.strictEqual(agentDefault.dataset.menuTitle, '思考强度');
    assert.strictEqual(chatDefault.getAttribute('aria-label'), '聊天模型默认思考强度');
    assert.strictEqual(agentDefault.getAttribute('aria-label'), 'Agent 模型默认思考强度');

    assert.deepStrictEqual(
      captureReasoningRequestSettings({}, { reasoningMode: true, reasoningType: 'high' }),
      { enabled: true, effort: 'high' },
      'callers without the new defaults must keep the legacy state fallback',
    );

    const state = { sessions: [], models: [] };
    let session = createSession();
    let refreshCount = 0;
    let reasoning = null;
    const config = createConfigWorkflow({
      state, getElement: $, document, localStorage, window: dom.window, CONFIG_KEY: 'test-config',
      renderModelOptions() {}, updateCustomSelect() {}, closeAllCustomSelects() {},
      refreshReasoningPreference: () => { refreshCount += 1; reasoning?.loadReasoningPreference(); },
    });
    reasoning = createReasoningWorkflow({
      state, $, document, localStorage, getActiveSession: () => session, isSessionBusy: () => false,
    });
    const readChat = () => captureReasoningRequestSettings(session, state, { target: 'chat' });
    const readAgent = () => captureReasoningRequestSettings(session, state, { target: 'agent' });
    config.loadConfig();
    reasoning.loadReasoningPreference();
    assert.strictEqual(chatDefault.value, 'none');
    assert.strictEqual(agentDefault.value, 'follow');
    assert.strictEqual(session.reasoningMode, undefined, 'an unset session must keep following configured defaults');
    assert.strictEqual(session.reasoningType, '', 'loading defaults must not persist an explicit session choice');
    assert.deepStrictEqual(readChat(), { enabled: false, effort: 'none' });
    assert.deepStrictEqual(readAgent(), { enabled: false, effort: 'none' },
      'Agent follow-chat must inherit a disabled chat default');

    $('apiKey').value = 'test-key';
    chatDefault.value = 'xhigh';
    assert.strictEqual(config.saveConfig(true), true);
    const followed = JSON.parse(localStorage.getItem('test-config'));
    assert.strictEqual(followed.defaultChatReasoningType, 'xhigh');
    assert.strictEqual(followed.defaultAgentReasoningType, 'follow');
    assert.strictEqual(followed.reasoningDefaultsVersion, 2);
    assert.strictEqual(Object.hasOwn(followed, 'defaultReasoningType'), false);
    assert.strictEqual(refreshCount, 1, 'saving defaults must refresh an unset session control');
    assert.strictEqual($('reasoningTypeLabel').textContent, '超高');
    assert.deepStrictEqual(readChat(), { enabled: true, effort: 'xhigh' });
    assert.deepStrictEqual(readAgent(), { enabled: true, effort: 'xhigh' },
      'Agent follow-chat must resolve to the current chat default');
    assert.strictEqual(captureReasoningRequestSettings(session, state).effort, 'xhigh',
      'the chat target must remain the default when no target is provided');

    chatDefault.value = 'high';
    assert.strictEqual(config.saveConfig(true), true);
    assert.strictEqual(refreshCount, 2);
    assert.deepStrictEqual(readAgent(), { enabled: true, effort: 'high' },
      'changing the chat default must immediately change Agent follow-chat');

    agentDefault.value = 'low';
    assert.strictEqual(config.saveConfig(true), true);
    assert.strictEqual(refreshCount, 3);
    assert.deepStrictEqual(readChat(), { enabled: true, effort: 'high' });
    assert.deepStrictEqual(readAgent(), { enabled: true, effort: 'low' },
      'an explicit Agent effort must stop following chat');

    chatDefault.value = 'none';
    agentDefault.value = 'max';
    config.loadConfig();
    assert.strictEqual(chatDefault.value, 'high');
    assert.strictEqual(agentDefault.value, 'low');

    session = createSession();
    reasoning.loadReasoningPreference();
    assert.strictEqual($('reasoningTypeLabel').textContent, '高');
    assert.deepStrictEqual(readChat(), { enabled: true, effort: 'high' });
    assert.deepStrictEqual(readAgent(), { enabled: true, effort: 'low' });
    assert.strictEqual(session.reasoningMode, undefined);
    assert.strictEqual(session.reasoningType, '');

    reasoning.setReasoningType('none');
    const explicitOff = session;
    assert.strictEqual(explicitOff.reasoningMode, false);
    assert.strictEqual(explicitOff.reasoningType, 'none');
    session = createSession();
    reasoning.loadReasoningPreference();
    reasoning.setReasoningType('low');
    const explicitLow = session;

    chatDefault.value = 'max';
    agentDefault.value = 'follow';
    assert.strictEqual(config.saveConfig(true), true);
    assert.strictEqual(refreshCount, 4);
    session = createSession();
    reasoning.loadReasoningPreference();
    assert.strictEqual($('reasoningTypeLabel').textContent, '最高');
    assert.deepStrictEqual(readChat(), { enabled: true, effort: 'max' });
    assert.deepStrictEqual(readAgent(), { enabled: true, effort: 'max' });

    for (const [current, expectedChat, expectedAgent] of [
      [explicitOff, { enabled: false, effort: 'none' }, { enabled: false, effort: 'none' }],
      [explicitLow, { enabled: true, effort: 'low' }, { enabled: true, effort: 'low' }],
      [{ ...createSession(), reasoningMode: true, reasoningType: 'high' }, { enabled: true, effort: 'high' }, { enabled: true, effort: 'high' }],
      [{ ...createSession(), reasoningMode: false, reasoningType: 'high' }, { enabled: false, effort: 'none' }, { enabled: false, effort: 'none' }],
    ]) {
      session = current;
      reasoning.loadReasoningPreference();
      assert.deepStrictEqual(readChat(), expectedChat);
      assert.deepStrictEqual(readAgent(), expectedAgent);
    }

    localStorage.setItem('test-config', JSON.stringify({
      reasoningDefaultsVersion: 2,
      defaultChatReasoningType: 'invalid',
      defaultAgentReasoningType: 'bogus',
    }));
    config.loadConfig();
    assert.strictEqual(chatDefault.value, 'none');
    assert.strictEqual(agentDefault.value, 'follow');
    session = createSession();
    reasoning.loadReasoningPreference();
    assert.deepStrictEqual(readChat(), { enabled: false, effort: 'none' });
    assert.deepStrictEqual(readAgent(), { enabled: false, effort: 'none' });
  } finally {
    dom.window.close();
  }
}

function testLegacyDefaultReasoningMigratesToChatAndAgentFollowsChat() {
  const dom = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), { url: 'https://example.test/' });
  try {
    const { document, localStorage } = dom.window;
    const $ = id => document.getElementById(id);
    localStorage.setItem('test-config', JSON.stringify({ defaultReasoningType: 'high' }));
    const state = { sessions: [], models: [] };
    const config = createConfigWorkflow({
      state, getElement: $, document, localStorage, window: dom.window, CONFIG_KEY: 'test-config',
      renderModelOptions() {}, updateCustomSelect() {}, closeAllCustomSelects() {},
    });
    config.loadConfig();
    assert.strictEqual($('defaultChatReasoningType').value, 'high');
    assert.strictEqual($('defaultAgentReasoningType').value, 'follow');
    assert.strictEqual(state.defaultChatReasoningType, 'high');
    assert.strictEqual(state.defaultAgentReasoningType, 'follow');
    $('apiKey').value = 'test-key';
    config.saveConfig(true);
    const persisted = JSON.parse(localStorage.getItem('test-config'));
    assert.strictEqual(persisted.defaultChatReasoningType, 'high');
    assert.strictEqual(persisted.defaultAgentReasoningType, 'follow');
    assert.strictEqual(persisted.reasoningDefaultsVersion, 2);
    assert.strictEqual(Object.hasOwn(persisted, 'defaultReasoningType'), false);
  } finally {
    dom.window.close();
  }
}

function testAppForwardsReasoningTargetAndRefreshesUnsetSessions() {
  const appSource = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.ok(appSource.includes('captureReasoningRequestSettings?.(session,runState,options)'),
    'the root entry must forward the Agent reasoning target through the chat workflow helper');
  assert.ok(appSource.includes('refreshReasoningPreference:loadReasoningPreference'),
    'saving reasoning defaults must refresh an unset active session without overwriting explicit choices');
}

function testSavingGlobalModelRefreshesVisibleSessionModel() {
  const values = {
    baseUrl: 'https://example.test/v1',
    apiKey: 'sk-test-key',
    chatModel: 'gpt-5.2',
    imageModel: '',
    imageSize: 'auto',
    systemPrompt: '',
    imageStylePrompt: '',
  };
  const storage = new Map();
  const document = { activeElement: null };
  const localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key),
  };
  let refreshCount = 0;
  const workflow = createConfigWorkflow({
    state: { models: ['gpt-5.2'], modelMeta: {} },
    CONFIG_KEY: 'test-config',
    getElement: id => id === 'configModal' ? { classList: { remove() {} }, setAttribute() {} } : (values[id] !== undefined ? { value: values[id] } : null),
    localStorage,
    sessionStorage: localStorage,
    document,
    window: { setTimeout: () => 0 },
    setTimeout: () => 0,
    renderModelOptions: () => {},
    updateCustomSelect: () => {},
    enhanceConfigSelects: () => {},
    closeAllCustomSelects: () => {},
    saveSessionsMeta: () => {},
    toast: () => {},
    renderSessionModelArea: () => { refreshCount += 1; },
  });

  assert.strictEqual(workflow.saveConfig(true), true);
  assert.strictEqual(refreshCount, 1, 'saving the global chat model must refresh the visible session model label');
}

function compactCss(css) {
  return String(css)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{}:;,])\s*/g, '$1')
    .trim();
}

function ruleBodies(css, selector) {
  const source = compactCss(css);
  const target = compactCss(selector);
  const bodies = [];
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(',').map(part => part.trim());
    if (selectors.includes(target)) bodies.push(match[2]);
  }
  return bodies;
}

function testSendButtonUsesCircularUpArrowAndMutedDisabledState() {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const sendMarkup = html.match(/<button id="sendBtn"[\s\S]*?<\/button>/)?.[0] || '';
  assert.ok(sendMarkup, 'the composer send button must remain in index.html');
  assert.match(sendMarkup, /class="send-icon"[\s\S]*?<path d="M12 19V5"/, 'send icon must use an upward arrow stem');
  assert.match(sendMarkup, /class="send-icon"[\s\S]*?<path d="m5\.5 11\.5 6\.5-6\.5 6\.5 6\.5"/, 'send icon must use an upward arrow head');
  assert.ok(!sendMarkup.includes('M4 12 20 4'), 'the old paper-plane send icon must be removed');
  assert.match(sendMarkup, /class="stop-icon"/, 'streaming must retain the square stop icon');

  const composerCss = fs.readFileSync(path.join(root, 'styles', 'composer.css'), 'utf8');
  for (const selector of [
    '.composer-actions .composer-action-right #sendBtn',
    '.composer-actions .composer-action-right button[type=submit]',
  ]) {
    assert.ok(
      ruleBodies(composerCss, selector).some(body => /border-radius:999px!important/.test(body)),
      selector + ' must render as a circle at every composer size tier',
    );
  }
  for (const selector of [
    '.composer-actions .composer-action-right #sendBtn .send-icon path',
    '.composer-actions .composer-action-right button[type=submit] .send-icon path',
  ]) {
    assert.ok(
      ruleBodies(composerCss, selector).some(body => (
        /fill:none!important/.test(body)
        && /stroke:currentColor!important/.test(body)
        && /stroke-width:2\.2!important/.test(body)
        && /stroke-linecap:round!important/.test(body)
        && /stroke-linejoin:round!important/.test(body)
      )),
      selector + ' must keep the crisp rounded up-arrow stroke',
    );
  }
  for (const selector of [
    '.composer-actions .composer-action-right #sendBtn:disabled:not(.stop-mode)',
    '.composer-actions .composer-action-right button[type=submit]:disabled:not(.stop-mode)',
  ]) {
    const disabledBody = ruleBodies(composerCss, selector).find(body => /opacity:1!important/.test(body));
    assert.ok(disabledBody, selector + ' must define the unavailable send-button appearance');
    assert.match(disabledBody, /background:color-mix\([^;]*46%[^;]*\)!important/,
      selector + ' must keep an explicit pale accent tint instead of relying on opacity');
    assert.match(disabledBody, /color:var\(--skin-accent-contrast,#fff\)!important/,
      selector + ' must retain a light arrow on the muted circle');
    assert.match(disabledBody, /border-color:transparent!important/,
      selector + ' must remove the competing border on the disabled circle');
    assert.match(disabledBody, /box-shadow:none!important/,
      selector + ' must stay flat while unavailable');
  }
}

function testComposerSendAvailabilityTracksPromptAndAttachments() {
  assert.strictEqual(composerLayout.hasSendableComposerContent('', []), false);
  assert.strictEqual(composerLayout.hasSendableComposerContent('   \n', []), false);
  assert.strictEqual(composerLayout.hasSendableComposerContent('hello', []), true);
  assert.strictEqual(composerLayout.hasSendableComposerContent('', [{ name: 'a.png' }]), true);

  const state = { activeSessionId: 'session-a', attachments: [], busy: false };
  const classes = new Set();
  const sendButton = {
    disabled: false,
    type: '',
    title: '',
    classList: {
      toggle(name, force) {
        if (force) classes.add(name);
        else classes.delete(name);
      },
    },
    setAttribute(name, value) { this[name] = value; },
  };
  const prompt = { value: '' };
  let controls = null;
  let pendingUploads = false;
  const workflow = composerLayout.createComposerLayoutWorkflow({
    getElement: id => ({ prompt, sendBtn: sendButton }[id]),
    window: { innerHeight: 800, matchMedia: () => ({ matches: false }) },
    document: { documentElement: { clientHeight: 800, style: { setProperty() {} } } },
    requestAnimationFrame: callback => { callback(); return 1; },
    getState: () => state,
    getTaskControls: () => controls,
    isSessionBusy: () => false,
    hasPendingUploads: () => pendingUploads,
  });

  workflow.updateSendAvailability();
  assert.strictEqual(sendButton.disabled, true, 'an empty composer must disable send');
  assert.strictEqual(sendButton.title, '发送');

  prompt.value = '   \n\t ';
  workflow.updateSendAvailability();
  assert.strictEqual(sendButton.disabled, true, 'whitespace-only input must stay disabled');

  prompt.value = '你好';
  workflow.updateSendAvailability();
  assert.strictEqual(sendButton.disabled, false, 'text input must enable send');

  prompt.value = '';
  state.attachments = [{ name: 'image.png' }];
  workflow.updateSendAvailability();
  assert.strictEqual(sendButton.disabled, false, 'attachment-only content must enable send');
  state.attachments = [];

  pendingUploads = true;
  workflow.updateSendAvailability();
  assert.strictEqual(sendButton.disabled, true, 'pending uploads must keep send unavailable');
  assert.strictEqual(sendButton.title, '文件处理中，请稍等');
  pendingUploads = false;

  controls = { isBusy: true, sendAction: 'stop' };
  workflow.updateSendAvailability();
  assert.strictEqual(sendButton.disabled, false, 'a busy session must keep the stop action clickable');
  assert.strictEqual(classes.has('stop-mode'), true);
  assert.strictEqual(sendButton.title, '停止');
  assert.strictEqual(state.busy, true);

  controls = { isBusy: true, sendAction: 'wait' };
  workflow.updateSendAvailability();
  assert.strictEqual(sendButton.disabled, true, 'the wait-for-stop state must disable the button');
  assert.strictEqual(sendButton.title, '正在停止');

  controls = null;
  workflow.updateSendAvailability();
  assert.strictEqual(sendButton.disabled, true);
  assert.strictEqual(classes.has('stop-mode'), false);

  const bootstrap = fs.readFileSync(path.join(root, 'client/app/bootstrap-workflow.js'), 'utf8');
  assert.ok(bootstrap.includes('deps.updateSendAvailability?.();'),
    'prompt input must refresh the composer send availability');
  const attachmentsWorkflow = fs.readFileSync(path.join(root, 'client/app/attachments-workflow.js'), 'utf8');
  assert.match(attachmentsWorkflow, /attachments\.splice\([\s\S]*?updateSendAvailability\(\);/,
    'removing an attachment must refresh the composer send availability');
  const appSource = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.ok(appSource.includes('function updateSendAvailability(){return getComposerLayoutWorkflow().updateSendAvailability()}'),
    'the root entry must delegate send availability to the composer workflow');
}

module.exports = [
  testComposerShowsRuntimeSwitcherBesideSendButton,
  testRuntimeControlValueDoesNotClipDescenders,
  testSessionModelLabelShowsEffectiveModelForCurrentSession,
  testSessionModelLabelFollowsConfiguredAgentModelUntilSessionOverride,
  testReasoningLabelShowsCurrentEffortAndSupportsOff,
  testChatAndAgentDefaultReasoningStayScopedToModelRowsAndSessionOverrides,
  testLegacyDefaultReasoningMigratesToChatAndAgentFollowsChat,
  testAppForwardsReasoningTargetAndRefreshesUnsetSessions,
  testSavingGlobalModelRefreshesVisibleSessionModel,
  testSendButtonUsesCircularUpArrowAndMutedDisabledState,
  testComposerSendAvailabilityTracksPromptAndAttachments,
];
