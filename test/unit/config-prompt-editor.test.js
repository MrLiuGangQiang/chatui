'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const configModule = require('../../client/app/config-workflow');

const CONFIG_KEY = 'config';

function createStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: key => values.get(key) || null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
}

function promptFieldMarkup(id, label) {
  return `
    <div class="config-prompt-field" data-prompt-editor="${id}">
      <div class="config-prompt-field-head">
        <span id="${id}Label" class="config-prompt-field-label">${label}</span>
      </div>
      <div class="config-rich-editor">
        <div class="config-rich-toolbar">
          <button type="button" class="config-rich-tool" data-prompt-command="bold" aria-label="加粗">B</button>
          <button type="button" class="config-rich-tool" data-prompt-command="removeFormat" aria-label="清除格式">清除格式</button>
          <button type="button" class="config-prompt-fullscreen-btn" data-prompt-fullscreen="${id}" aria-label="全屏编辑${label}" title="全屏编辑" aria-pressed="false">
            <svg class="config-prompt-fullscreen-enter-icon" viewBox="0 0 24 24" aria-hidden="true"></svg>
            <svg class="config-prompt-fullscreen-exit-icon" viewBox="0 0 24 24" aria-hidden="true"></svg>
          </button>
        </div>
        <div id="${id}Editor" class="config-rich-content" contenteditable="true" role="textbox" aria-multiline="true" aria-labelledby="${id}Label"></div>
        <textarea id="${id}" class="config-prompt-source" hidden aria-hidden="true" tabindex="-1"></textarea>
      </div>
    </div>`;
}

function createPromptHarness(stored = {}, extraDeps = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>
    <button id="sidebarConfigBtn" type="button">设置</button>
    <div id="configModal" class="modal" aria-hidden="true">
      <div class="config-dialog">
        <div class="config-grid">
          <input id="baseUrl" value="https://gateway.example/v1" />
          <input id="apiKey" />
          <select id="chatModel"></select>
          <select id="agentModel"></select>
          <select id="imageModel"></select>
          <select id="imageSize"><option value="auto">auto</option></select>
          <section class="config-card prompt-config-card">
            <div class="prompt-config-layout">
              ${promptFieldMarkup('systemPrompt', '默认提示词')}
              ${promptFieldMarkup('imageStylePrompt', '生图样式提示词')}
            </div>
          </section>
        </div>
        <button id="closeConfigBtn" type="button">×</button>
        <button id="saveConfigBtn" type="button">保存配置</button>
      </div>
    </div>
  </body></html>`, { url: 'http://localhost/' });
  const { window } = dom;
  const { document } = window;
  const localStorage = createStorage({ [`${CONFIG_KEY}:api-key`]: 'sk-test-key' });
  if (Object.keys(stored).length) localStorage.setItem(CONFIG_KEY, JSON.stringify(stored));
  const state = { models: [], modelMeta: {}, sessions: [], activeSessionId: '' };
  const workflow = configModule.createConfigWorkflow({
    state,
    getElement: id => document.getElementById(id),
    localStorage,
    sessionStorage: localStorage,
    document,
    window,
    setTimeout: () => 0,
    CONFIG_KEY,
    renderModelOptions() {},
    updateCustomSelect() {},
    enhanceConfigSelects() {},
    closeAllCustomSelects() {},
    getActiveSession: () => ({}),
    saveSessionsMeta() {},
    toast() {},
    ...extraDeps,
  });
  return { dom, window, document, localStorage, state, workflow };
}

function testConfigPromptMarkupAndStylesExposeRichEditorAndFullscreen() {
  const root = path.join(__dirname, '../..');
  const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'styles/flat-theme.css'), 'utf8').replace(/\r\n?/g, '\n');

  assert.ok(index.includes('id="systemPromptEditor"'));
  assert.ok(index.includes('id="imageStylePromptEditor"'));
  assert.ok(index.includes('contenteditable="true"'));
  assert.ok(index.includes('data-prompt-fullscreen="systemPrompt"'));
  assert.ok(index.includes('data-prompt-fullscreen="imageStylePrompt"'));
  ['bold', 'italic', 'underline', 'strikeThrough', 'insertUnorderedList', 'insertOrderedList', 'removeFormat'].forEach(command => {
    assert.ok(index.includes(`data-prompt-command="${command}"`), `toolbar must expose ${command}`);
  });
  const toolbarSlice = label => {
    const start = index.indexOf(`aria-label="${label}"`);
    const end = index.indexOf('</div>', start);
    return index.slice(start, end);
  };
  const systemToolbar = toolbarSlice('默认提示词格式');
  const imageToolbar = toolbarSlice('生图样式提示词格式');
  assert.ok(systemToolbar.indexOf('data-prompt-command="removeFormat"') < systemToolbar.indexOf('data-prompt-fullscreen="systemPrompt"'),
    'default prompt fullscreen control must live at the right end of the toolbar');
  assert.ok(imageToolbar.indexOf('data-prompt-command="removeFormat"') < imageToolbar.indexOf('data-prompt-fullscreen="imageStylePrompt"'),
    'image prompt fullscreen control must live at the right end of the toolbar');
  for (const id of ['systemPrompt', 'imageStylePrompt']) {
    const button = index.match(new RegExp(`<button[^>]*data-prompt-fullscreen="${id}"[^>]*>[\\s\\S]*?</button>`))?.[0] || '';
    assert.ok(button, `${id} fullscreen button must exist`);
    assert.strictEqual(button.replace(/<[^>]+>/g, '').trim(), '', 'fullscreen control must be icon-only');
    assert.strictEqual((button.match(/<svg\b/g) || []).length, 2, 'fullscreen control must expose enter and exit icons');
  }
  assert.ok(!index.includes('config-prompt-fullscreen-label'));
  assert.ok(!index.includes('config-prompt-fullscreen-hint'));
  assert.ok(!index.includes('config-prompt-field-actions'));
  const richTextScript = index.indexOf('./shared/rich-text.js');
  const configScript = index.indexOf('./client/app/config-workflow.js');
  assert.ok(richTextScript > 0 && configScript > richTextScript, 'shared rich-text sanitizer must load before config workflow');
  assert.ok(css.includes('.config-prompt-fullscreen-btn{\n  display:inline-flex!important'));
  assert.ok(css.includes('margin:0 0 0 auto!important'));
  assert.ok(css.includes('width:28px!important'));
  assert.ok(css.includes('.config-prompt-field .config-prompt-fullscreen-btn .config-prompt-fullscreen-exit-icon{display:none!important;}'),
    'the fullscreen button must render only the enter icon outside fullscreen mode');
  assert.ok(css.includes('.config-prompt-field.is-fullscreen .config-prompt-fullscreen-btn .config-prompt-fullscreen-enter-icon{display:none!important;}'),
    'fullscreen mode must hide the enter icon');
  assert.ok(css.includes('.config-prompt-field.is-fullscreen .config-prompt-fullscreen-btn .config-prompt-fullscreen-exit-icon{display:block!important;}'),
    'fullscreen mode must render only the exit icon');
  assert.ok(!css.includes('.config-prompt-fullscreen-hint'));
  assert.ok(css.includes('.config-prompt-field .config-rich-content{\n  box-sizing:border-box!important'));
  assert.ok(css.includes('height:148px!important'));
  assert.ok(css.includes('min-height:148px!important'));
  assert.ok(css.includes('.config-prompt-field.is-fullscreen{\n  position:fixed!important'));
  assert.ok(css.includes('inset:0!important'));
  assert.ok(css.includes('height:100dvh!important'));
  assert.ok(css.includes('.config-prompt-field.is-fullscreen .config-rich-content{\n  flex:1 1 auto!important'));
}

function testLoadConfigRendersSanitizedRichPromptAndProjectsPlainText() {
  const harness = createPromptHarness({
    systemPrompt: '<p><strong>系统</strong><script>alert(1)</script><img src=x onerror=alert(2)></p>',
    imageStylePrompt: '',
    promptFormat: 'rich-html-v1',
  });
  try {
    const { document, workflow } = harness;
    workflow.loadConfig();
    const editor = document.getElementById('systemPromptEditor');
    assert.strictEqual(editor.innerHTML, '<p><strong>系统</strong></p>');
    assert.strictEqual(document.getElementById('systemPrompt').value, '系统');
    assert.strictEqual(workflow.getConfig().systemPrompt, '系统');
    assert.ok(!editor.innerHTML.includes('script'));
    assert.ok(!editor.innerHTML.includes('onerror'));
  } finally {
    harness.dom.window.close();
  }
}

function testLegacyPlainPromptIsEscapedBeforeEnteringEditor() {
  const legacySystem = '规则 <不要执行> & 保留\n第二行';
  const legacyStyle = '写实 <风格>';
  const harness = createPromptHarness({
    systemPrompt: legacySystem,
    imageStylePrompt: legacyStyle,
  });
  try {
    const { document, workflow } = harness;
    workflow.loadConfig();
    const systemEditor = document.getElementById('systemPromptEditor');
    const styleEditor = document.getElementById('imageStylePromptEditor');
    assert.strictEqual(systemEditor.innerHTML, '<p>规则 &lt;不要执行&gt; &amp; 保留<br>第二行</p>');
    assert.strictEqual(styleEditor.innerHTML, '<p>写实 &lt;风格&gt;</p>');
    assert.strictEqual(systemEditor.querySelectorAll('不要执行').length, 0);
    assert.strictEqual(workflow.getConfig().systemPrompt, legacySystem);
    assert.strictEqual(workflow.getConfig().imageStylePrompt, legacyStyle);
  } finally {
    harness.dom.window.close();
  }
}

function testSaveConfigPersistsSanitizedRichHtmlAndPlainProjection() {
  const harness = createPromptHarness();
  try {
    const { document, localStorage, workflow } = harness;
    workflow.loadConfig();
    const editor = document.getElementById('systemPromptEditor');
    editor.innerHTML = '<p><strong>规则</strong><img src=x onerror="evil()"><script>alert(1)</script></p><ul><li>第一项</li></ul>';
    editor.dispatchEvent(new harness.window.Event('input', { bubbles: true }));

    assert.strictEqual(document.getElementById('systemPrompt').value, '规则\n第一项');
    assert.strictEqual(workflow.getConfig().systemPrompt, '规则\n第一项');
    assert.strictEqual(workflow.saveConfig(true), true);

    const persisted = JSON.parse(localStorage.getItem(CONFIG_KEY));
    assert.strictEqual(persisted.promptFormat, 'rich-html-v1');
    assert.strictEqual(persisted.systemPrompt, '<p><strong>规则</strong></p><ul><li>第一项</li></ul>');
    assert.strictEqual(persisted.imageStylePrompt, '');
    assert.ok(!persisted.systemPrompt.includes('script'));
    assert.ok(!persisted.systemPrompt.includes('onerror'));

    editor.innerHTML = '';
    editor.dispatchEvent(new harness.window.Event('input', { bubbles: true }));
    assert.strictEqual(workflow.getConfig().systemPrompt, '');
    workflow.saveConfig(true);
    assert.strictEqual(JSON.parse(localStorage.getItem(CONFIG_KEY)).systemPrompt, '');
  } finally {
    harness.dom.window.close();
  }
}

function testPromptToolbarAndPasteUseSanitizedRichText() {
  const harness = createPromptHarness();
  try {
    const { document, window, workflow } = harness;
    workflow.loadConfig();
    const commands = [];
    document.execCommand = (command, ui, value) => {
      commands.push([command, ui, value]);
      if (command === 'insertText') document.getElementById('systemPromptEditor').textContent += value;
      return true;
    };

    const boldButton = document.querySelector('[data-prompt-editor="systemPrompt"] [data-prompt-command="bold"]');
    boldButton.click();
    assert.deepStrictEqual(commands.slice(0, 2), [
      ['styleWithCSS', false, false],
      ['bold', false, null],
    ]);

    delete document.execCommand;
    const editor = document.getElementById('systemPromptEditor');
    const pasteEvent = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        getData(type) {
          return type === 'text/html'
            ? '<p onclick="evil()"><strong>粘贴</strong><script>alert(1)</script></p>'
            : '粘贴';
        },
      },
    });
    editor.dispatchEvent(pasteEvent);

    assert.strictEqual(pasteEvent.defaultPrevented, true);
    assert.strictEqual(editor.innerHTML, '<p><strong>粘贴</strong></p>');
    assert.strictEqual(document.getElementById('systemPrompt').value, '粘贴');
    assert.ok(!editor.innerHTML.includes('onclick'));
    assert.ok(!editor.innerHTML.includes('script'));
  } finally {
    harness.dom.window.close();
  }
}

function testPromptFullscreenMovesFieldToBodyAndEscapeRestoresItWithoutClosingModal() {
  const harness = createPromptHarness();
  try {
    const { document, window, workflow } = harness;
    workflow.loadConfig();
    const layout = document.querySelector('.prompt-config-layout');
    const field = document.querySelector('[data-prompt-editor="systemPrompt"]');
    const toolbar = field.querySelector('.config-rich-toolbar');
    const button = field.querySelector('[data-prompt-fullscreen="systemPrompt"]');
    assert.strictEqual(button.parentNode, toolbar, 'fullscreen control must sit inside the rich-text toolbar');
    assert.strictEqual(button.getAttribute('aria-label'), '全屏编辑默认提示词');
    assert.strictEqual(button.getAttribute('title'), '全屏编辑');

    button.click();
    assert.strictEqual(field.parentNode, document.body);
    assert.strictEqual(field.classList.contains('is-fullscreen'), true);
    assert.strictEqual(document.body.classList.contains('config-prompt-fullscreen-open'), true);
    assert.strictEqual(button.getAttribute('aria-pressed'), 'true');
    assert.strictEqual(button.getAttribute('aria-label'), '退出全屏编辑默认提示词');
    assert.strictEqual(button.getAttribute('title'), '退出全屏（Esc）');
    assert.strictEqual(field.getAttribute('role'), 'dialog');

    let bubbleEscapeCount = 0;
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') bubbleEscapeCount += 1;
    });
    const escapeEvent = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.getElementById('systemPromptEditor').dispatchEvent(escapeEvent);

    assert.strictEqual(escapeEvent.defaultPrevented, true);
    assert.strictEqual(bubbleEscapeCount, 0, 'Escape should exit fullscreen before any modal close handler runs');
    assert.strictEqual(field.parentNode, layout);
    assert.strictEqual(layout.children[0], field);
    assert.strictEqual(field.classList.contains('is-fullscreen'), false);
    assert.strictEqual(document.body.classList.contains('config-prompt-fullscreen-open'), false);
    assert.strictEqual(button.getAttribute('aria-pressed'), 'false');
    assert.strictEqual(button.getAttribute('aria-label'), '全屏编辑默认提示词');
    assert.strictEqual(button.getAttribute('title'), '全屏编辑');

    button.click();
    assert.strictEqual(field.parentNode, document.body);
    field.querySelector('[data-prompt-fullscreen="systemPrompt"]').click();
    assert.strictEqual(field.parentNode, layout);
    assert.strictEqual(layout.children[0], field);

    field.querySelector('[data-prompt-fullscreen="systemPrompt"]').click();
    assert.strictEqual(field.parentNode, document.body);
    workflow.closeConfigModal();
    assert.strictEqual(field.parentNode, layout);
    assert.strictEqual(document.body.classList.contains('config-prompt-fullscreen-open'), false);
  } finally {
    harness.dom.window.close();
  }
}

module.exports = [
  testConfigPromptMarkupAndStylesExposeRichEditorAndFullscreen,
  testLoadConfigRendersSanitizedRichPromptAndProjectsPlainText,
  testLegacyPlainPromptIsEscapedBeforeEnteringEditor,
  testSaveConfigPersistsSanitizedRichHtmlAndPlainProjection,
  testPromptToolbarAndPasteUseSanitizedRichText,
  testPromptFullscreenMovesFieldToBodyAndEscapeRestoresItWithoutClosingModal,
];
