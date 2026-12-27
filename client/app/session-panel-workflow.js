(function initChatUIAppSessionPanelWorkflow(root) {
  // Intentionally not strict: migrated current-session prompt/model panel glue from legacy app.js.

  const PROMPT_MAX_HTML_LENGTH = 32000;
  const PROMPT_COMMANDS = new Set([
    'bold',
    'italic',
    'underline',
    'strikeThrough',
    'insertUnorderedList',
    'insertOrderedList',
    'removeFormat',
  ]);
  const PROMPT_FIELDS = Object.freeze({
    systemPrompt: Object.freeze({
      id: 'systemPrompt',
      htmlField: 'systemPromptHtml',
      overrideField: 'hasSystemPromptOverride',
      editorId: 'sessionPromptEditor',
      inputId: 'sessionPromptInput',
      hintId: 'sessionPromptHint',
      contentCheck: 'hasSessionPromptContent',
      label: '会话提示词',
    }),
    imageStylePrompt: Object.freeze({
      id: 'imageStylePrompt',
      htmlField: 'imageStylePromptHtml',
      overrideField: 'hasImageStylePromptOverride',
      editorId: 'sessionImageStyleEditor',
      inputId: 'sessionImageStyleInput',
      hintId: 'sessionImageStyleHint',
      contentCheck: 'hasSessionImageStyleContent',
      label: '生图样式提示词',
    }),
  });

  function createSessionPanelWorkflow(deps = {}) {
    const {
      $,
      getActiveSession,
      getConfig,
      getConfigPromptHtml,
      getSessionUiWorkflow,
      saveSessionsMeta,
      setSessionChatModel,
      window,
    } = deps;
    const documentRef = deps.document || window?.document || root?.document || null;
    const windowRef = window || root?.window || root || null;
    const richText = deps.richText
      || root?.[Symbol.for('chatui.module-registry.v1')]?.get?.('richText')
      || (typeof require === 'function' ? require('../../shared/rich-text') : null);
    const sessionConfig = deps.sessionConfig
      || root?.ChatUIAppSessionConfig
      || root?.ChatUIApp?.sessionConfig
      || (typeof require === 'function' ? require('./session-config') : {});
    let promptEditorsBound = false;
    let activePromptFullscreen = null;
    const dirtyPrompts = new Set();

    function byId(id) {
      try {
        const element = typeof $ === 'function' ? $(id) : null;
        if (element) return element;
      } catch {}
      return documentRef?.getElementById?.(id) || null;
    }

    function promptField(id) {
      return Object.prototype.hasOwnProperty.call(PROMPT_FIELDS, id) ? PROMPT_FIELDS[id] : null;
    }

    function escapePromptText(value) {
      return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }

    function plainTextToRichHtml(value) {
      const normalized = String(value ?? '').replace(/\r\n?/g, '\n');
      if (!normalized.trim()) return '';
      return `<p>${normalized.split('\n').map(escapePromptText).join('<br>')}</p>`;
    }

    function sanitizePromptHtml(value) {
      const source = String(value ?? '').trim();
      if (!source) return '';
      if (typeof richText?.sanitizeRichText === 'function') {
        return richText.sanitizeRichText(source, { maxLength: PROMPT_MAX_HTML_LENGTH });
      }
      return plainTextToRichHtml(source);
    }

    function promptHtmlToPlainText(value) {
      const source = String(value ?? '');
      if (!source.trim()) return '';
      if (typeof richText?.richTextToPlainText === 'function') {
        return richText.richTextToPlainText(source).trim();
      }
      return source.replace(/<[^>]*>/g, '').trim();
    }

    function getPromptEditor(id) {
      const field = promptField(id);
      return field ? byId(field.editorId) : null;
    }

    function getPromptInput(id) {
      const field = promptField(id);
      return field ? byId(field.inputId) : null;
    }

    function getPromptHint(id) {
      const field = promptField(id);
      return field ? byId(field.hintId) : null;
    }

    function getPromptField(id) {
      const field = promptField(id);
      const editor = getPromptEditor(id);
      return editor?.closest?.(`[data-session-prompt-field="${id}"]`)
        || documentRef?.querySelector?.(`[data-session-prompt-field="${id}"]`)
        || null;
    }

    function promptHasContent(session, id) {
      const field = promptField(id);
      if (!field) return false;
      const checker = sessionConfig?.[field.contentCheck];
      if (typeof checker === 'function') return !!checker(session);
      return session?.[field.overrideField] === true && String(session?.[id] || '').trim().length > 0;
    }

    function focusPromptEditor(id, moveToEnd = false) {
      const editor = getPromptEditor(id) || getPromptInput(id);
      if (!editor) return;
      try { editor.focus({ preventScroll: true }); } catch { try { editor.focus?.(); } catch {} }
      if (!moveToEnd) return;
      try {
        const selection = windowRef?.getSelection?.() || documentRef?.getSelection?.();
        if (!selection || typeof documentRef?.createRange !== 'function') return;
        const range = documentRef.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        selection.removeAllRanges?.();
        selection.addRange?.(range);
      } catch {}
    }

    function setPromptEditorHtml(id, html, { markDirty = false } = {}) {
      const field = promptField(id);
      if (!field) return;
      const editor = getPromptEditor(id);
      const source = getPromptInput(id);
      const safeHtml = sanitizePromptHtml(html);
      if (editor) {
        if (editor.innerHTML !== safeHtml) editor.innerHTML = safeHtml;
        if (source) source.value = promptHtmlToPlainText(safeHtml);
      } else if (source) {
        source.value = promptHtmlToPlainText(safeHtml);
      }
      if (markDirty) dirtyPrompts.add(id);
    }

    function syncPromptSource(id, { markDirty = false } = {}) {
      const field = promptField(id);
      if (!field) return;
      const editor = getPromptEditor(id);
      const source = getPromptInput(id);
      if (source) {
        source.value = editor
          ? promptHtmlToPlainText(sanitizePromptHtml(editor.innerHTML || ''))
          : String(source.value || '').trim();
      }
      if (markDirty) dirtyPrompts.add(id);
    }

    function readPromptEditor(id) {
      const field = promptField(id);
      if (!field) return { html: '', plain: '' };
      const editor = getPromptEditor(id);
      const source = getPromptInput(id);
      if (editor) {
        const html = sanitizePromptHtml(editor.innerHTML || '');
        const plain = promptHtmlToPlainText(html);
        if (source) source.value = plain;
        return { html, plain };
      }
      const plain = String(source?.value || '').replace(/\r\n?/g, '\n').trim();
      return {
        html: plain ? sanitizePromptHtml(plainTextToRichHtml(plain)) : '',
        plain,
      };
    }

    function globalPromptHtml(id) {
      const field = promptField(id);
      if (!field) return '';
      let html = '';
      if (typeof getConfigPromptHtml === 'function') {
        try { html = sanitizePromptHtml(getConfigPromptHtml(id) || ''); } catch {}
      }
      if (html) return html;
      const config = typeof getConfig === 'function' ? (getConfig() || {}) : {};
      return sanitizePromptHtml(plainTextToRichHtml(config[id] || ''));
    }

    function renderPromptField(id) {
      const field = promptField(id);
      if (!field) return false;
      const session = getActiveSession?.() || {};
      const hasOverride = session?.[field.overrideField] === true;
      const plain = String(session?.[id] || '');
      let html = '';
      if (hasOverride) {
        html = sanitizePromptHtml(session?.[field.htmlField] || '');
        if (!html && plain.trim()) html = sanitizePromptHtml(plainTextToRichHtml(plain));
      }
      const editor = getPromptEditor(id);
      const source = getPromptInput(id);
      if (editor) {
        if (editor.innerHTML !== html) editor.innerHTML = html;
        if (source) source.value = promptHtmlToPlainText(html) || (hasOverride ? plain : '');
      } else if (source) {
        source.value = hasOverride ? plain : '';
      }
      const hint = getPromptHint(id);
      if (hint) {
        if (hasOverride) {
          hint.textContent = plain.trim() ? '会话自定义' : '会话自定义 · 空';
          hint.className = 'session-prompt-hint-value session-prompt-custom';
        } else {
          hint.textContent = '无 · 未设置';
          hint.className = 'session-prompt-hint-value session-prompt-none';
        }
      }
      return promptHasContent(session, id);
    }

    function updateSessionPromptButton() {
      const session = getActiveSession?.() || {};
      const active = promptHasContent(session, 'systemPrompt') || promptHasContent(session, 'imageStylePrompt');
      const button = byId('sessionPromptBtn');
      button?.classList?.toggle?.('has-session-prompt', active);
      const legacyImageButton = byId('sessionImageStyleBtn');
      legacyImageButton?.classList?.toggle?.('has-session-prompt', promptHasContent(session, 'imageStylePrompt'));
    }

    function renderSessionPromptArea() {
      renderPromptField('systemPrompt');
      renderPromptField('imageStylePrompt');
      updateSessionPromptButton();
      renderSessionModelArea();
    }

    function renderSessionImageStyleArea() {
      renderPromptField('imageStylePrompt');
      updateSessionPromptButton();
    }

    function renderSessionModelArea() {
      return getSessionUiWorkflow?.()?.renderSessionModelArea?.();
    }

    function insertPromptHtml(editor, safeHtml) {
      if (!editor || !safeHtml) return;
      if (typeof documentRef?.execCommand === 'function') {
        try { if (documentRef.execCommand('insertHTML', false, safeHtml)) return; } catch {}
      }
      try {
        const template = documentRef?.createElement?.('template');
        if (template && typeof template.content !== 'undefined') {
          template.innerHTML = safeHtml;
          const selection = windowRef?.getSelection?.() || documentRef?.getSelection?.();
          if (selection?.rangeCount) {
            const range = selection.getRangeAt(0);
            if (editor.contains(range.commonAncestorContainer)) {
              range.deleteContents();
              range.insertNode(template.content);
              return;
            }
          }
          editor.appendChild(template.content);
          return;
        }
      } catch {}
      if (documentRef?.createTextNode) editor.appendChild(documentRef.createTextNode(promptHtmlToPlainText(safeHtml)));
    }

    function insertPromptPlainText(editor, text) {
      if (!editor || !text) return;
      if (typeof documentRef?.execCommand === 'function') {
        try { if (documentRef.execCommand('insertText', false, text)) return; } catch {}
      }
      const node = documentRef?.createTextNode?.(text);
      if (!node) return;
      const selection = windowRef?.getSelection?.() || documentRef?.getSelection?.();
      if (selection?.rangeCount) {
        try {
          const range = selection.getRangeAt(0);
          if (editor.contains(range.commonAncestorContainer)) {
            range.deleteContents();
            range.insertNode(node);
            range.setStartAfter(node);
            range.collapse(true);
            selection.removeAllRanges?.();
            selection.addRange?.(range);
            return;
          }
        } catch {}
      }
      editor.appendChild(node);
    }

    function applyPromptCommand(id, command) {
      if (!promptField(id) || !PROMPT_COMMANDS.has(command)) return;
      const editor = getPromptEditor(id);
      if (!editor) return;
      if (documentRef?.activeElement !== editor) focusPromptEditor(id);
      if (typeof documentRef?.execCommand !== 'function') return;
      try { documentRef.execCommand('styleWithCSS', false, false); } catch {}
      if (command === 'removeFormat') {
        for (const listCommand of ['insertUnorderedList', 'insertOrderedList']) {
          try {
            if (documentRef.queryCommandState?.(listCommand)) documentRef.execCommand(listCommand, false, null);
          } catch {}
        }
      }
      try { documentRef.execCommand(command, false, null); } catch {}
      syncPromptSource(id, { markDirty: true });
    }

    function updatePromptFullscreenButton(field, id, active) {
      const button = field?.querySelector?.('[data-session-prompt-fullscreen]');
      if (!button) return;
      const label = promptField(id)?.label || '提示词';
      button.setAttribute?.('aria-pressed', active ? 'true' : 'false');
      button.setAttribute?.('aria-label', active ? `退出全屏编辑${label}` : `全屏编辑${label}`);
      button.setAttribute?.('title', active ? '退出全屏（Esc）' : '全屏编辑');
    }

    function restorePromptField(field, parent, nextSibling) {
      if (!field) return;
      const fallbackParent = documentRef?.querySelector?.('.session-prompt-grid');
      const targetParent = parent && parent.isConnected !== false && typeof parent.insertBefore === 'function'
        ? parent
        : fallbackParent;
      if (!targetParent) return;
      if (nextSibling && nextSibling.parentNode === targetParent && typeof targetParent.insertBefore === 'function') {
        targetParent.insertBefore(field, nextSibling);
      } else {
        targetParent.appendChild(field);
      }
    }

    function enterPromptFullscreen(id) {
      const field = getPromptField(id);
      const body = documentRef?.body;
      if (!field || !body || typeof body.appendChild !== 'function') return;
      if (activePromptFullscreen?.field === field) return;
      if (activePromptFullscreen) exitPromptFullscreen({ restoreFocus: false });
      const editor = getPromptEditor(id);
      const scrollTop = editor?.scrollTop;
      const parent = field.parentNode;
      const nextSibling = field.nextSibling;
      body.appendChild(field);
      field.classList?.add('is-fullscreen');
      field.setAttribute?.('role', 'dialog');
      field.setAttribute?.('aria-modal', 'true');
      field.setAttribute?.('aria-label', `全屏编辑${promptField(id)?.label || '提示词'}`);
      body.classList?.add('config-prompt-fullscreen-open');
      activePromptFullscreen = { id, field, parent, nextSibling };
      updatePromptFullscreenButton(field, id, true);
      focusPromptEditor(id, true);
      if (editor && Number.isFinite(scrollTop)) editor.scrollTop = scrollTop;
    }

    function exitPromptFullscreen({ restoreFocus = true } = {}) {
      const state = activePromptFullscreen;
      const field = state?.field || documentRef?.querySelector?.('[data-session-prompt-field].is-fullscreen');
      if (!field) {
        activePromptFullscreen = null;
        return false;
      }
      const id = state?.id || field.getAttribute?.('data-session-prompt-field') || 'systemPrompt';
      field.classList?.remove?.('is-fullscreen');
      field.removeAttribute?.('role');
      field.removeAttribute?.('aria-modal');
      field.removeAttribute?.('aria-label');
      if (!documentRef?.querySelector?.('.config-prompt-field.is-fullscreen')) {
        documentRef?.body?.classList?.remove?.('config-prompt-fullscreen-open');
      }
      restorePromptField(field, state?.parent || null, state?.nextSibling || null);
      activePromptFullscreen = null;
      updatePromptFullscreenButton(field, id, false);
      if (restoreFocus) {
        const button = field.querySelector?.('[data-session-prompt-fullscreen]');
        try { button?.focus?.({ preventScroll: true }); } catch { try { button?.focus?.(); } catch {} }
      }
      return true;
    }

    function togglePromptFullscreen(id) {
      if (!promptField(id)) return;
      if (activePromptFullscreen?.id === id && activePromptFullscreen?.field === getPromptField(id)) {
        exitPromptFullscreen();
      } else {
        enterPromptFullscreen(id);
      }
    }

    function handlePromptClick(event) {
      const commandButton = event.target?.closest?.('[data-session-prompt-command]');
      if (commandButton) {
        const field = commandButton.closest?.('[data-session-prompt-field]');
        const id = field?.getAttribute?.('data-session-prompt-field') || '';
        if (!promptField(id)) return;
        event.preventDefault?.();
        applyPromptCommand(id, String(commandButton.getAttribute?.('data-session-prompt-command') || ''));
        return;
      }
      const fullscreenButton = event.target?.closest?.('[data-session-prompt-fullscreen]');
      if (!fullscreenButton) return;
      const field = fullscreenButton.closest?.('[data-session-prompt-field]');
      const id = field?.getAttribute?.('data-session-prompt-field') || String(fullscreenButton.getAttribute?.('data-session-prompt-fullscreen') || '');
      if (!promptField(id)) return;
      event.preventDefault?.();
      togglePromptFullscreen(id);
    }

    function handlePromptMouseDown(event) {
      if (event.target?.closest?.('[data-session-prompt-command]')) event.preventDefault?.();
    }

    function handlePromptInput(event) {
      const editor = event.target?.closest?.('.config-rich-content');
      const field = editor?.closest?.('[data-session-prompt-field]');
      const id = field?.getAttribute?.('data-session-prompt-field') || '';
      if (promptField(id)) syncPromptSource(id, { markDirty: true });
    }

    function handlePromptPaste(event) {
      const editor = event.target?.closest?.('.config-rich-content');
      const field = editor?.closest?.('[data-session-prompt-field]');
      const id = field?.getAttribute?.('data-session-prompt-field') || '';
      if (!editor || !promptField(id)) return;
      const clipboard = event.clipboardData;
      if (!clipboard || typeof clipboard.getData !== 'function') return;
      const html = String(clipboard.getData('text/html') || '');
      const text = String(clipboard.getData('text/plain') || '');
      if (!html && !text) return;
      event.preventDefault?.();
      if (html) {
        const safeHtml = sanitizePromptHtml(html);
        if (safeHtml) {
          insertPromptHtml(editor, safeHtml);
          syncPromptSource(id, { markDirty: true });
          return;
        }
      }
      const normalizedText = text.replace(/\r\n?/g, '\n');
      if (normalizedText) {
        insertPromptPlainText(editor, normalizedText);
        syncPromptSource(id, { markDirty: true });
      }
    }

    function handlePromptKeydownCapture(event) {
      if (event.key !== 'Escape') return;
      if (activePromptFullscreen) {
        event.preventDefault?.();
        event.stopImmediatePropagation?.();
        event.stopPropagation?.();
        exitPromptFullscreen();
        return;
      }
      const panel = byId('sessionPromptPanel');
      if (panel?.classList?.contains?.('show')) {
        event.preventDefault?.();
        event.stopImmediatePropagation?.();
        event.stopPropagation?.();
        closeSessionPromptPanel();
      }
    }

    function bindPromptEditors() {
      if (promptEditorsBound || typeof documentRef?.addEventListener !== 'function') return;
      promptEditorsBound = true;
      documentRef.addEventListener('click', handlePromptClick);
      documentRef.addEventListener('mousedown', handlePromptMouseDown);
      documentRef.addEventListener('input', handlePromptInput);
      documentRef.addEventListener('paste', handlePromptPaste);
      documentRef.addEventListener('keydown', handlePromptKeydownCapture, true);
    }

    function openPanel(panel, closeOtherPanels, render, focusTarget, delay) {
      closeOtherPanels?.();
      if (!panel) return false;
      render?.();
      panel.classList.add('show');
      panel.setAttribute('aria-hidden', 'false');
      if (focusTarget && typeof windowRef?.setTimeout === 'function') {
        const focus = () => {
          if (typeof focusTarget === 'function') focusTarget();
          else focusTarget.focus?.();
        };
        windowRef.setTimeout.call(windowRef, focus, delay || 60);
      }
      return true;
    }

    function closePanel(panel, render) {
      if (!panel) return false;
      exitPromptFullscreen({ restoreFocus: false });
      panel.classList.remove('show');
      panel.setAttribute('aria-hidden', 'true');
      dirtyPrompts.clear();
      render?.();
      return true;
    }

    function openSessionPromptPanel(focusId = 'systemPrompt') {
      const panel = byId('sessionPromptPanel');
      if (!panel) return false;
      dirtyPrompts.clear();
      const opened = openPanel(
        panel,
        closeSessionModelPanel,
        renderSessionPromptArea,
        () => focusPromptEditor(focusId, true),
        60,
      );
      byId('sessionPromptBtn')?.setAttribute?.('aria-expanded', opened ? 'true' : 'false');
      return opened;
    }

    function openSessionImageStylePanel() {
      return openSessionPromptPanel('imageStylePrompt');
    }

    function openSessionModelPanel() {
      const opened = openPanel(
        byId('sessionModelPanel'),
        closeSessionPromptPanel,
        renderSessionModelArea,
        null,
        0,
      );
      byId('sessionModelBtn')?.setAttribute?.('aria-expanded', opened ? 'true' : 'false');
      return opened;
    }

    function closeSessionModelPanel() {
      const closed = closePanel(byId('sessionModelPanel'), renderSessionModelArea);
      byId('sessionModelBtn')?.setAttribute?.('aria-expanded', 'false');
      return closed;
    }

    function closeSessionPromptPanel() {
      const closed = closePanel(byId('sessionPromptPanel'), renderSessionPromptArea);
      byId('sessionPromptBtn')?.setAttribute?.('aria-expanded', 'false');
      return closed;
    }

    function closeSessionImageStylePanel() {
      return closeSessionPromptPanel();
    }

    function savePromptField(session, id) {
      const field = promptField(id);
      if (!field || !session) return false;
      const { html, plain } = readPromptEditor(id);
      session[id] = plain;
      session[field.htmlField] = html;
      session[field.overrideField] = true;
      dirtyPrompts.delete(id);
      return true;
    }

    function saveSessionPrompt() {
      const session = getActiveSession?.();
      if (!session) return false;
      for (const id of Object.keys(PROMPT_FIELDS)) {
        const field = PROMPT_FIELDS[id];
        if (dirtyPrompts.has(id) || session[field.overrideField] === true) savePromptField(session, id);
      }
      saveSessionsMeta?.();
      if (!closeSessionPromptPanel()) renderSessionPromptArea();
      return true;
    }

    function saveSessionImageStyle() {
      const session = getActiveSession?.();
      if (!session) return false;
      dirtyPrompts.add('imageStylePrompt');
      return saveSessionPrompt();
    }

    function saveSessionModel() {
      return setSessionChatModel('');
    }

    function loadGlobalPrompt(id) {
      if (!promptField(id)) return;
      setPromptEditorHtml(id, globalPromptHtml(id), { markDirty: true });
      focusPromptEditor(id, true);
    }

    function loadGlobalPromptToSessionInput() {
      loadGlobalPrompt('systemPrompt');
    }

    function loadGlobalImageStyleToSessionInput() {
      loadGlobalPrompt('imageStylePrompt');
    }

    function clearSessionPromptInput(id = 'systemPrompt') {
      if (!promptField(id)) return;
      setPromptEditorHtml(id, '', { markDirty: true });
      focusPromptEditor(id);
    }

    function clearSessionImageStyleInput() {
      clearSessionPromptInput('imageStylePrompt');
    }

    bindPromptEditors();

    return Object.freeze({
      renderSessionPromptArea,
      renderSessionImageStyleArea,
      renderSessionModelArea,
      saveSessionPrompt,
      saveSessionImageStyle,
      saveSessionModel,
      loadGlobalPromptToSessionInput,
      loadGlobalImageStyleToSessionInput,
      clearSessionPromptInput,
      clearSessionImageStyleInput,
      openSessionPromptPanel,
      openSessionImageStylePanel,
      openSessionModelPanel,
      closeSessionModelPanel,
      closeSessionPromptPanel,
      closeSessionImageStylePanel,
    });
  }

  const api = Object.freeze({ createSessionPanelWorkflow });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChatUIAppSessionPanelWorkflow = api;
  if (root?.window) root.window.ChatUIAppSessionPanelWorkflow = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
