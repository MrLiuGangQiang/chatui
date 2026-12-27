'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { createSessionPanelWorkflow } = require('../../client/app/session-panel-workflow');
const sessionConfig = require('../../client/app/session-config');

const ROOT = path.resolve(__dirname, '../..');
const INDEX_PATH = path.join(ROOT, 'index.html');
const INDEX_HTML = fs.readFileSync(INDEX_PATH, 'utf8');

function createWorkflowHarness({ session = {}, config = {}, globalHtml = {} } = {}) {
  const dom = new JSDOM(INDEX_HTML, { url: 'http://localhost/' });
  const { window } = dom;
  const { document } = window;
  const active = { session };
  const calls = { saveMeta: 0, renderModel: 0, setModel: [], timers: [] };
  window.setTimeout = function setTimeoutForTest(callback, delay) {
    assert.strictEqual(this, window, 'timer must retain its browser receiver');
    calls.timers.push(delay);
    callback();
    return calls.timers.length;
  };
  const workflow = createSessionPanelWorkflow({
    $: id => document.getElementById(id),
    document,
    window,
    getActiveSession: () => active.session,
    getConfig: () => ({ systemPrompt: '全局提示词', imageStylePrompt: '全局生图', ...config }),
    getConfigPromptHtml: id => globalHtml[id] || '',
    getSessionUiWorkflow: () => ({ renderSessionModelArea: () => { calls.renderModel += 1; } }),
    saveSessionsMeta: () => { calls.saveMeta += 1; },
    setSessionChatModel: value => { calls.setModel.push(value); },
    sessionConfig,
  });
  return {
    dom,
    window,
    document,
    workflow,
    calls,
    getSession: () => active.session,
    setSession: next => { active.session = next; },
  };
}

function dispatchInput(window, element) {
  element.dispatchEvent(new window.Event('input', { bubbles: true }));
}

function testSessionPromptMarkupMergesEntriesIntoSideBySideRichEditors() {
  const dom = new JSDOM(INDEX_HTML, { url: 'http://localhost/' });
  try {
    const { document } = dom.window;
    const button = document.getElementById('sessionPromptBtn');
    const configButton = document.getElementById('mcpConfigBtn');
    const panel = document.getElementById('sessionPromptPanel');
    const grid = panel?.querySelector('.session-prompt-grid');
    const fields = [...(grid?.querySelectorAll('.session-prompt-rich-field') || [])];
    const css = fs.readFileSync(path.join(ROOT, 'styles/flat-theme.css'), 'utf8');

    assert.ok(button, 'the composer must keep one merged session prompt entry');
    assert.strictEqual(document.getElementById('sessionImageStyleBtn'), null,
      'the separate image-style composer button must be removed');
    assert.strictEqual(document.getElementById('sessionImageStylePanel'), null,
      'the separate image-style panel must be removed');
    assert.strictEqual(button.nextElementSibling, configButton,
      'the tools entry must stay directly after the merged prompt entry');
    assert.strictEqual(panel.getAttribute('aria-labelledby'), 'sessionPromptTitle');
    assert.strictEqual(button.getAttribute('aria-controls'), 'sessionPromptPanel');
    assert.ok(grid, 'the merged panel must use the two-column prompt grid');
    assert.deepStrictEqual(fields.map(field => field.getAttribute('data-session-prompt-field')), ['systemPrompt', 'imageStylePrompt']);
    assert.ok(fields.every(field => field.classList.contains('config-prompt-field')),
      'session prompt fields must reuse the settings rich-editor styling');
    assert.ok(fields.every(field => !field.hasAttribute('data-prompt-editor')),
      'session fields must not be captured by the settings modal editor handlers');

    const editorIds = ['sessionPromptEditor', 'sessionImageStyleEditor'];
    for (const id of editorIds) {
      const editor = document.getElementById(id);
      assert.ok(editor, `missing rich editor ${id}`);
      assert.strictEqual(editor.getAttribute('contenteditable'), 'true');
      assert.strictEqual(editor.getAttribute('role'), 'textbox');
    }
    const commands = ['bold', 'italic', 'underline', 'strikeThrough', 'insertUnorderedList', 'insertOrderedList', 'removeFormat'];
    for (const command of commands) {
      assert.strictEqual(
        panel.querySelectorAll(`[data-session-prompt-command="${command}"]`).length,
        2,
        `both session prompt editors must expose ${command}`,
      );
    }
    assert.strictEqual(panel.querySelectorAll('[data-session-prompt-fullscreen]').length, 2,
      'both rich editors must keep the settings-style fullscreen control');
    assert.ok(document.getElementById('sessionPromptInput'));
    assert.ok(document.getElementById('sessionImageStyleInput'));
    assert.ok(document.getElementById('sessionPromptSaveBtn'));
    assert.ok(document.getElementById('sessionPromptCancelBtn'));
    assert.ok(css.includes('.session-prompt-panel.session-prompt-combined-panel'));
    assert.match(css, /\.session-prompt-grid\s*\{[\s\S]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
    assert.match(css, /@media \(max-width: 680px\) \{[\s\S]*\.session-prompt-grid\s*\{[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    assert.match(css, /\.session-prompt-panel \.session-prompt-rich-field \.config-rich-content\s*\{[\s\S]*resize:\s*none !important/);
    assert.match(css, /@media \(max-width: 680px\) \{[\s\S]*height:\s*clamp\(84px,\s*14dvh,\s*118px\) !important/);
    assert.match(css, /@media \(max-width: 380px\) \{[\s\S]*\.config-rich-tool-label-wide\s*\{[\s\S]*display:\s*none !important/);
  } finally {
    dom.window.close();
  }
}

function testSessionPromptMarkupLoadsSharedRichTextBeforeSessionWorkflow() {
  const source = fs.readFileSync(path.join(ROOT, 'client/app/session-panel-workflow.js'), 'utf8');
  assert.ok(!/\bwith\s*\(/.test(source), 'session panel workflow must not use a dynamic with-scope');
  assert.ok(source.includes('sanitizeRichText'), 'session rich prompts must use the shared sanitizer');
  const richTextScript = INDEX_HTML.indexOf('./shared/rich-text.js');
  const sessionScript = INDEX_HTML.indexOf('./client/app/session-panel-workflow.js');
  assert.ok(richTextScript > 0 && sessionScript > richTextScript,
    'shared rich-text sanitizer must load before the session panel workflow');
}

function testSessionPanelRendersSanitizedRichPromptsAndCombinedActiveState() {
  const session = {
    systemPrompt: '第一行\n第二行',
    systemPromptHtml: '<p><strong onclick="evil()">第一行</strong></p><script>alert(1)</script><p>第二行</p>',
    hasSystemPromptOverride: true,
    imageStylePrompt: '水彩',
    imageStylePromptHtml: '<p><em>水彩</em></p>',
    hasImageStylePromptOverride: true,
  };
  const harness = createWorkflowHarness({ session });
  try {
    const { document, workflow } = harness;
    workflow.renderSessionPromptArea();

    const promptEditor = document.getElementById('sessionPromptEditor');
    const styleEditor = document.getElementById('sessionImageStyleEditor');
    assert.strictEqual(promptEditor.innerHTML, '<p><strong>第一行</strong></p><p>第二行</p>');
    assert.strictEqual(styleEditor.innerHTML, '<p><em>水彩</em></p>');
    assert.ok(!promptEditor.innerHTML.includes('onclick'));
    assert.ok(!promptEditor.innerHTML.includes('script'));
    assert.strictEqual(document.getElementById('sessionPromptInput').value, '第一行\n第二行');
    assert.strictEqual(document.getElementById('sessionImageStyleInput').value, '水彩');
    assert.strictEqual(document.getElementById('sessionPromptHint').textContent, '会话自定义');
    assert.strictEqual(document.getElementById('sessionImageStyleHint').textContent, '会话自定义');
    assert.strictEqual(document.getElementById('sessionPromptBtn').classList.contains('has-session-prompt'), true);

    harness.setSession({
      systemPrompt: '',
      systemPromptHtml: '',
      hasSystemPromptOverride: false,
      imageStylePrompt: '仅生图风格',
      imageStylePromptHtml: '<p><strong>仅生图风格</strong></p>',
      hasImageStylePromptOverride: true,
    });
    workflow.renderSessionPromptArea();
    assert.strictEqual(document.getElementById('sessionPromptBtn').classList.contains('has-session-prompt'), true,
      'an image-style override alone must keep the merged prompt button active');
    assert.strictEqual(document.getElementById('sessionPromptHint').textContent, '无 · 未设置');
    assert.strictEqual(document.getElementById('sessionPromptEditor').innerHTML, '');
    assert.strictEqual(document.getElementById('sessionImageStyleHint').textContent, '会话自定义');

    harness.setSession({
      systemPrompt: '<b>普通</b>\n第二行',
      systemPromptHtml: '',
      hasSystemPromptOverride: true,
      imageStylePrompt: '',
      imageStylePromptHtml: '',
      hasImageStylePromptOverride: false,
    });
    workflow.renderSessionPromptArea();
    assert.strictEqual(document.getElementById('sessionPromptEditor').innerHTML,
      '<p>&lt;b&gt;普通&lt;/b&gt;<br>第二行</p>',
      'legacy plain session prompts must be escaped before entering the rich editor');
    assert.strictEqual(document.getElementById('sessionPromptInput').value, '<b>普通</b>\n第二行');
  } finally {
    harness.dom.window.close();
  }
}

function testSessionPanelSavesBothRichPromptsAndPreservesUntouchedFollowGlobalField() {
  const session = {
    id: 'session-rich-save',
    systemPrompt: '',
    systemPromptHtml: '',
    hasSystemPromptOverride: false,
    imageStylePrompt: '',
    imageStylePromptHtml: '',
    hasImageStylePromptOverride: false,
  };
  const harness = createWorkflowHarness({ session });
  try {
    const { document, window, workflow, calls } = harness;
    workflow.openSessionPromptPanel();
    const panel = document.getElementById('sessionPromptPanel');
    const systemEditor = document.getElementById('sessionPromptEditor');
    const styleEditor = document.getElementById('sessionImageStyleEditor');
    assert.strictEqual(panel.classList.contains('show'), true);
    assert.strictEqual(panel.getAttribute('aria-hidden'), 'false');
    assert.strictEqual(document.getElementById('sessionPromptBtn').getAttribute('aria-expanded'), 'true');
    assert.strictEqual(document.activeElement, systemEditor);
    assert.deepStrictEqual(calls.timers, [60]);

    systemEditor.innerHTML = '<p><strong>自定义</strong></p><script>alert(1)</script>';
    dispatchInput(window, systemEditor);
    assert.strictEqual(document.getElementById('sessionPromptInput').value, '自定义');
    workflow.saveSessionPrompt();

    assert.strictEqual(session.systemPrompt, '自定义');
    assert.strictEqual(session.systemPromptHtml, '<p><strong>自定义</strong></p>');
    assert.strictEqual(session.hasSystemPromptOverride, true);
    assert.strictEqual(session.imageStylePrompt, '');
    assert.strictEqual(session.imageStylePromptHtml, '');
    assert.strictEqual(session.hasImageStylePromptOverride, false,
      'saving one edited prompt must not turn an untouched follow-global field into an empty override');
    assert.strictEqual(calls.saveMeta, 1);
    assert.strictEqual(panel.classList.contains('show'), false);
    assert.strictEqual(panel.getAttribute('aria-hidden'), 'true');
    assert.strictEqual(document.getElementById('sessionPromptBtn').getAttribute('aria-expanded'), 'false');

    workflow.openSessionPromptPanel();
    styleEditor.innerHTML = '<p><em>会话水彩</em></p>';
    dispatchInput(window, styleEditor);
    workflow.saveSessionPrompt();
    assert.strictEqual(session.imageStylePrompt, '会话水彩');
    assert.strictEqual(session.imageStylePromptHtml, '<p><em>会话水彩</em></p>');
    assert.strictEqual(session.hasImageStylePromptOverride, true);
    assert.strictEqual(session.systemPromptHtml, '<p><strong>自定义</strong></p>');
    assert.strictEqual(calls.saveMeta, 2);

    workflow.openSessionPromptPanel();
    workflow.clearSessionPromptInput();
    workflow.saveSessionPrompt();
    assert.strictEqual(session.systemPrompt, '');
    assert.strictEqual(session.systemPromptHtml, '');
    assert.strictEqual(session.hasSystemPromptOverride, true,
      'clearing and saving must explicitly disable the global prompt for this session');
    assert.strictEqual(session.imageStylePromptHtml, '<p><em>会话水彩</em></p>');
    assert.strictEqual(session.hasImageStylePromptOverride, true);

    workflow.saveSessionModel();
    assert.deepStrictEqual(calls.setModel, ['']);
  } finally {
    harness.dom.window.close();
  }
}

function testSessionPanelToolbarAndPasteKeepSanitizedRichText() {
  const harness = createWorkflowHarness({ session: {} });
  try {
    const { document, window, workflow } = harness;
    workflow.openSessionPromptPanel();
    const editor = document.getElementById('sessionPromptEditor');
    const commands = [];
    document.execCommand = (command, ui, value) => {
      commands.push([command, ui, value]);
      if (command === 'bold') editor.innerHTML = '<p><b>加粗</b></p>';
      return true;
    };
    document.querySelector('[data-session-prompt-field="systemPrompt"] [data-session-prompt-command="bold"]').click();
    assert.deepStrictEqual(commands, [
      ['styleWithCSS', false, false],
      ['bold', false, null],
    ]);
    assert.strictEqual(document.getElementById('sessionPromptInput').value, '加粗');

    delete document.execCommand;
    editor.innerHTML = '';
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
    assert.strictEqual(document.getElementById('sessionPromptInput').value, '粘贴');
    assert.ok(!editor.innerHTML.includes('onclick'));
    assert.ok(!editor.innerHTML.includes('script'));

    editor.innerHTML = '';
    const plainPaste = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(plainPaste, 'clipboardData', {
      value: {
        getData(type) { return type === 'text/plain' ? '<b>普通</b>' : ''; },
      },
    });
    editor.dispatchEvent(plainPaste);
    assert.strictEqual(editor.innerHTML, '&lt;b&gt;普通&lt;/b&gt;');
    assert.strictEqual(document.getElementById('sessionPromptInput').value, '<b>普通</b>');
  } finally {
    harness.dom.window.close();
  }
}

function testSessionPanelLoadsGlobalRichPromptFullscreenAndEscape() {
  const harness = createWorkflowHarness({
    session: {
      systemPrompt: '',
      systemPromptHtml: '',
      hasSystemPromptOverride: false,
      imageStylePrompt: '',
      imageStylePromptHtml: '',
      hasImageStylePromptOverride: false,
    },
    globalHtml: {
      systemPrompt: '<p><strong>全局提示词</strong></p>',
      imageStylePrompt: '<p><em>全局生图风格</em></p>',
    },
  });
  try {
    const { document, window, workflow } = harness;
    workflow.openSessionPromptPanel();
    const panel = document.getElementById('sessionPromptPanel');
    const systemEditor = document.getElementById('sessionPromptEditor');
    const styleEditor = document.getElementById('sessionImageStyleEditor');
    const systemField = document.querySelector('[data-session-prompt-field="systemPrompt"]');
    const grid = document.querySelector('.session-prompt-grid');

    workflow.loadGlobalPromptToSessionInput();
    assert.strictEqual(systemEditor.innerHTML, '<p><strong>全局提示词</strong></p>');
    assert.strictEqual(document.getElementById('sessionPromptInput').value, '全局提示词');

    const fullscreenButton = systemField.querySelector('[data-session-prompt-fullscreen="systemPrompt"]');
    fullscreenButton.click();
    assert.strictEqual(systemField.parentNode, document.body);
    assert.strictEqual(systemField.classList.contains('is-fullscreen'), true);
    assert.strictEqual(document.body.classList.contains('config-prompt-fullscreen-open'), true);
    assert.strictEqual(fullscreenButton.getAttribute('aria-pressed'), 'true');

    systemEditor.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.strictEqual(systemField.parentNode, grid);
    assert.strictEqual(systemField.classList.contains('is-fullscreen'), false);
    assert.strictEqual(document.body.classList.contains('config-prompt-fullscreen-open'), false);
    assert.strictEqual(panel.classList.contains('show'), true, 'Escape must leave fullscreen before closing the panel');
    assert.strictEqual(fullscreenButton.getAttribute('aria-pressed'), 'false');

    systemField.querySelector('[data-session-prompt-fullscreen="systemPrompt"]').click();
    workflow.closeSessionPromptPanel();
    assert.strictEqual(systemField.parentNode, grid, 'closing the panel must restore a fullscreen field to the grid');
    assert.strictEqual(panel.classList.contains('show'), false);
    assert.strictEqual(document.getElementById('sessionPromptBtn').getAttribute('aria-expanded'), 'false');

    workflow.openSessionImageStylePanel();
    assert.strictEqual(document.activeElement, styleEditor,
      'the compatibility image-style opener must focus the merged image-style editor');
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.strictEqual(panel.classList.contains('show'), false, 'Escape must close an open non-fullscreen prompt panel');

    workflow.openSessionPromptPanel();
    workflow.openSessionModelPanel();
    assert.strictEqual(panel.classList.contains('show'), false);
    assert.strictEqual(document.getElementById('sessionModelPanel').classList.contains('show'), true);
    assert.strictEqual(document.getElementById('sessionModelBtn').getAttribute('aria-expanded'), 'true');
    workflow.closeSessionModelPanel();
    assert.strictEqual(document.getElementById('sessionModelPanel').getAttribute('aria-hidden'), 'true');
    assert.strictEqual(document.getElementById('sessionModelBtn').getAttribute('aria-expanded'), 'false');
  } finally {
    harness.dom.window.close();
  }
}

module.exports = [
  testSessionPromptMarkupMergesEntriesIntoSideBySideRichEditors,
  testSessionPromptMarkupLoadsSharedRichTextBeforeSessionWorkflow,
  testSessionPanelRendersSanitizedRichPromptsAndCombinedActiveState,
  testSessionPanelSavesBothRichPromptsAndPreservesUntouchedFollowGlobalField,
  testSessionPanelToolbarAndPasteKeepSanitizedRichText,
  testSessionPanelLoadsGlobalRichPromptFullscreenAndEscape,
];
