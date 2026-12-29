'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const configWorkflow = require('../../client/app/config-workflow');

function testConfigDialogKeepsOnlyOperationalCopy() {
  const index = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');

  [
    'Provider Console',
    '配置 Endpoint、密钥和模型',
    'OpenAI 兼容 Endpoint',
    '连接说明',
    '回复质量和自动意图判断',
    '生图/修图模型和输出尺寸',
    '默认提示词用于聊天',
    '将聊天记录、附件图片',
    'backupConfigHint',
    '备份不包含 API Key'
  ].forEach(copy => assert.ok(!index.includes(copy), `config dialog should omit redundant copy: ${copy}`));

  assert.ok(index.includes('id="systemPromptEditor"'));
  assert.ok(index.includes('id="imageStylePromptEditor"'));
  assert.ok(index.includes('contenteditable="true"'));
  assert.ok(index.includes('data-prompt-fullscreen="systemPrompt"'));
  assert.ok(index.includes('data-prompt-fullscreen="imageStylePrompt"'));
  assert.ok(index.includes('flat-theme.css?v=2.2.39-reasoning-image-width'));
  assert.ok(index.includes('config-workflow.js?v=1.3.6-agent-reasoning-follow'));
}

function testBackupActionsLiveInsideConnectionCard() {
  const index = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
  const connectionCardStart = index.indexOf('<section class="config-card connection-config-card">');
  const modelCardStart = index.indexOf('<section class="config-card">', connectionCardStart + 1);
  const exportButton = index.indexOf('id="exportBackupBtn"');
  const importButton = index.indexOf('id="importBackupBtn"');
  const transferStatus = index.indexOf('id="backupTransferStatus"');

  assert.ok(connectionCardStart >= 0, 'connection card should expose a dedicated layout hook');
  assert.ok(modelCardStart > connectionCardStart, 'model card should follow the connection card');
  [exportButton, importButton, transferStatus].forEach(position => {
    assert.ok(position > connectionCardStart && position < modelCardStart, 'backup controls should stay inside the connection card');
  });
  assert.ok(!index.includes('backup-config-card'), 'backup controls should not occupy a separate card');
}

function testConnectionBackupActionsShareTheConnectionHeader() {
  const index = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
  const headerStart = index.indexOf('<div class="config-section-title connection-section-head">');
  const formStart = index.indexOf('<form class="api-key-form"', headerStart);
  const exportButton = index.indexOf('id="exportBackupBtn"');
  const importButton = index.indexOf('id="importBackupBtn"');

  assert.ok(headerStart >= 0 && formStart > headerStart, 'connection header should precede the credential fields');
  assert.ok(exportButton > headerStart && exportButton < formStart,
    'export backup should share the connection header instead of leaving empty space below the fields');
  assert.ok(importButton > headerStart && importButton < formStart,
    'import backup should share the connection header');
}

function testEndpointUrlPrecedesRequiredApiKey() {
  const index = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
  const cardStart = index.indexOf('<section class="config-card connection-config-card">');
  const cardEnd = index.indexOf('</section>', cardStart);
  const card = index.slice(cardStart, cardEnd);
  const headerStart = card.indexOf('<div class="config-section-title connection-section-head">');
  const baseUrlLabelStart = card.indexOf('<span>Endpoint Base URL</span>');
  const baseUrlInputStart = card.indexOf('id="baseUrl"');
  const apiFormStart = card.indexOf('<form class="api-key-form"');
  const apiInputStart = card.indexOf('id="apiKey"');
  const statusStart = card.indexOf('id="backupTransferStatus"');
  const apiInputTag = card.match(/<input\b(?=[^>]*\bid="apiKey")[^>]*>/)?.[0] || '';

  assert.ok(headerStart >= 0 && headerStart < baseUrlLabelStart, 'connection header must stay above the credential fields');
  assert.ok(baseUrlLabelStart < baseUrlInputStart && baseUrlInputStart < apiFormStart && apiFormStart < apiInputStart,
    'Endpoint Base URL must be first and API Key second');
  assert.ok(apiInputStart < statusStart, 'transfer status must remain below both connection fields');
  assert.ok(card.includes('<span>API Key <em class="config-required-mark">必填</em></span>'));
  assert.match(apiInputTag, /\brequired\b/);
  assert.match(apiInputTag, /\baria-required="true"/);
}

function testRootConfigModalControlsDelegateToConfigWorkflow() {
  const app = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');

  assert.ok(app.includes('function openConfigModal(...args){return getConfigWorkflow().openConfigModal(...args)}'),
    'root config modal opening must delegate to the config workflow instead of keeping a stale focus target');
  assert.ok(app.includes('function closeConfigModal(...args){return getConfigWorkflow().closeConfigModal(...args)}'),
    'root config modal closing must delegate to the config workflow');
  assert.ok(!app.includes('setTimeout(()=>$("baseUrl")?.focus(),0)'),
    'opening configuration must not jump focus into Endpoint Base URL or API Key');
}

async function testOpeningConfigModalFocusesDialogInsteadOfApiKey() {
  const dom = new JSDOM(`
    <button id="sidebarConfigBtn" type="button">设置</button>
    <div id="configModal" class="modal" aria-hidden="true">
      <section class="config-dialog" role="dialog" aria-modal="true" tabindex="-1">
        <input id="apiKey" type="password" />
      </section>
    </div>
  `, { url: 'https://chatui.example/' });
  const { window } = dom;
  const document = window.document;
  let customSelectCloses = 0;
  try {
    const workflow = configWorkflow.createConfigWorkflow({
      state: { sessions: [], models: [], modelMeta: {}, activeSessionId: '' },
      getElement: id => document.getElementById(id),
      localStorage: window.localStorage,
      sessionStorage: window.sessionStorage,
      document,
      window,
      setTimeout: window.setTimeout.bind(window),
      CONFIG_KEY: 'config',
      renderModelOptions() {},
      updateCustomSelect() {},
      enhanceConfigSelects() {},
      closeAllCustomSelects() { customSelectCloses += 1; },
      getActiveSession: () => ({}),
      saveSessionsMeta() {},
      toast() {},
      isSessionBusy: () => false,
      renderSessionModelArea() {},
    });

    workflow.openConfigModal();
    await new Promise(resolve => window.setTimeout(resolve, 10));
    const modal = document.getElementById('configModal');
    const dialog = modal.querySelector('.config-dialog');
    const apiKey = document.getElementById('apiKey');
    assert.ok(modal.classList.contains('show'));
    assert.strictEqual(document.activeElement, dialog,
      'opening configuration should focus the dialog container, not the API Key input');
    assert.notStrictEqual(document.activeElement, apiKey,
      'opening configuration must not focus the API Key and trigger the mobile keyboard');
    assert.strictEqual(customSelectCloses, 1, 'opening the modal should clear stale custom select menus');

    workflow.closeConfigModal();
    assert.strictEqual(customSelectCloses, 2, 'closing the modal should restore any portaled custom select menu');
    assert.strictEqual(document.activeElement, document.getElementById('sidebarConfigBtn'),
      'closing should return focus to the settings trigger');
    assert.strictEqual(modal.classList.contains('show'), false);
  } finally {
    dom.window.close();
  }
}

function testConfigDialogUsesCompactResponsiveLayout() {
  // The repository canonicalizes source to LF, but editors can leave CRLF in
  // the working tree. Normalize before asserting exact selector formatting so
  // the layout contract remains cross-platform deterministic.
  const css = fs.readFileSync(path.join(__dirname, '../../styles/flat-theme.css'), 'utf8').replace(/\r\n?/g, '\n');

  assert.ok(css.includes('#configModal .config-dialog{'));
  assert.ok(css.includes('min-height:auto!important'));
  assert.ok(css.includes('#configModal .config-grid{\n  grid-template-columns:minmax(0,1fr)!important'));
  assert.ok(css.includes('container-type:inline-size!important'));
  assert.ok(css.includes('#configModal .config-primary-grid{\n  display:grid!important'));
  assert.ok(css.includes('#configModal .config-primary-grid{\n  display:grid!important;\n  grid-template-columns:minmax(0,.88fr) minmax(0,1.12fr)!important'));
  assert.ok(css.includes('#configModal .connection-config-card{\n  display:grid!important'));
  assert.ok(css.includes('#configModal .config-primary-grid>.config-card:not(.connection-config-card),'),
    'generic primary-card flex styling must not override the connection card grid');
  assert.ok(css.includes('grid-template-areas:"head" "url" "key"!important'));
  assert.ok(css.includes('grid-template-areas:"head head" "url key"!important'));
  assert.ok((css.match(/grid-template-areas:"head" "url" "key"!important/g) || []).length >= 3,
    'all single-column breakpoints must keep Endpoint Base URL above API Key');
  assert.ok(!css.includes('grid-template-areas:"head" "key" "url"!important'));
  assert.ok(!css.includes('grid-template-areas:"head head" "key url"!important'));
  assert.ok(css.includes('#configModal .config-required-mark{'));
  assert.ok(css.includes('#configModal #apiKey[aria-invalid="true"]{'));
  assert.ok(css.includes('#configModal .config-dialog input.sr-only{'),
    'hidden accessibility inputs must not create horizontal overflow in the config grid');
  assert.ok(css.includes('#configModal .connection-backup-actions{\n  display:flex!important'));
  assert.ok(css.includes('#configModal .model-config-layout{\n  display:grid!important'));
  assert.ok(css.includes('#configModal .model-config-layout{\n  display:grid!important;\n  grid-template-columns:minmax(0,1.12fr) minmax(0,.88fr)!important'));
  assert.ok(css.includes('#configModal .model-config-group{\n  display:grid!important'));
  assert.ok(css.includes('grid-template-columns:minmax(0,1fr)!important'));
  assert.ok(!/#configModal \.model-config-group\{[^}]*grid-template-columns:repeat\(3,/.test(css));
  assert.ok(css.includes('@container (max-width:800px)'));
  assert.ok(css.includes('@container (max-width:560px)'));
  assert.ok(css.includes('.config-prompt-field .config-rich-content{\n  box-sizing:border-box!important'));
  assert.ok(css.includes('height:148px!important'));
  assert.ok(css.includes('min-height:148px!important'));
  assert.ok(css.includes('.config-prompt-field.is-fullscreen{\n  position:fixed!important'));
  assert.ok(css.includes('height:100dvh!important'));
}

module.exports = [
  testConfigDialogKeepsOnlyOperationalCopy,
  testBackupActionsLiveInsideConnectionCard,
  testConnectionBackupActionsShareTheConnectionHeader,
  testEndpointUrlPrecedesRequiredApiKey,
  testRootConfigModalControlsDelegateToConfigWorkflow,
  testOpeningConfigModalFocusesDialogInsteadOfApiKey,
  testConfigDialogUsesCompactResponsiveLayout
];
