(function initChatUIAppMessageWorkflow(root) {
  // Intentionally not strict: message rendering bodies are migrated from app.js and resolved through a deps scope.

  const textHash = root?.[Symbol.for('chatui.module-registry.v1')]?.get('textHash')
    || (typeof require === 'function' ? require('../core/text-hash') : {});
  const fallbackContentHash = textHash.contentHash || (value => `${String(value || '').length}:0`);
  const MESSAGE_ACTION_STATES = Object.freeze({ PENDING: 'pending', READY: 'ready' });

  function messageActionRole(node) {
    return node?.classList?.contains('user') ? 'user' : node?.classList?.contains('error') ? 'error' : 'assistant';
  }

  function resolveMessageActionState(node, requestedState = '') {
    const role = messageActionRole(node);
    if (role === 'user' || role === 'error') return MESSAGE_ACTION_STATES.READY;
    if (requestedState === MESSAGE_ACTION_STATES.PENDING || requestedState === MESSAGE_ACTION_STATES.READY) return requestedState;
    if (node?.dataset?.actionsState === MESSAGE_ACTION_STATES.READY) return MESSAGE_ACTION_STATES.READY;
    if (node?.dataset?.streaming === '1' || node?.dataset?.persist === '0' || node?.dataset?.pendingFeedback === '1' || node?.dataset?.actionsState === MESSAGE_ACTION_STATES.PENDING) return MESSAGE_ACTION_STATES.PENDING;
    return MESSAGE_ACTION_STATES.READY;
  }

  function applyMessageActionLifecycle(node, requestedState = '', resetMessageActionStates = () => {}, options = {}) {
    if (!node?.dataset) return null;
    const state = resolveMessageActionState(node, requestedState);
    node.dataset.actionsState = state;
    if (state === MESSAGE_ACTION_STATES.READY) {
      delete node.dataset.streaming;
      delete node.dataset.streamKind;
      delete node.dataset.streamRunToken;
      delete node.dataset.streamTailLock;
      delete node.dataset.pendingFeedback;
      delete node.dataset.jobId;
      if (!options.preservePersist) delete node.dataset.persist;
      delete node.dataset.sessionId;
      if (node.__displayItem) {
        node.__displayItem.pending = '';
        node.__displayItem.jobId = '';
      }
    } else {
      node.dataset.persist = '0';
    }
    const actions = node.querySelector?.('.msg-actions');
    if (actions) {
      actions.hidden = false;
      if (state === MESSAGE_ACTION_STATES.PENDING) actions.setAttribute('aria-hidden', 'true');
      else actions.removeAttribute('aria-hidden');
    }
    resetMessageActionStates(node);
    return state;
  }

  // Compatibility facade for callers that only need the terminal transition.
  function reconcileCompletedMessageUi(node, resetMessageActionStates = () => {}) {
    return applyMessageActionLifecycle(node, MESSAGE_ACTION_STATES.READY, resetMessageActionStates);
  }

  function copyComparableText(text = '') {
    return String(text || '')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]*\n[ \t]*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function getNodeRawText(node) {
    return String(node?.__chatuiRawText ?? node?.dataset?.rawText ?? '');
  }

  function setNodeRawText(node, value, { persistDataset = true } = {}) {
    if (!node) return;
    const rawText = String(value ?? '');
    node.__chatuiRawText = rawText;
    if (persistDataset && node.dataset && node.dataset.rawText !== rawText) node.dataset.rawText = rawText;
  }

  function selectedUserMessageRawText(selection) {
    if (!selection?.rangeCount || !String(selection.toString?.() || '').trim()) return '';
    const range = selection.getRangeAt(0);
    const asElement = node => node?.nodeType === 1 ? node : node?.parentElement || null;
    const start = asElement(range.startContainer)?.closest?.('.message.user .content') || null;
    const end = asElement(range.endContainer)?.closest?.('.message.user .content') || null;
    if (!start || start !== end) return '';
    const message = start.closest?.('.message.user');
    if (!message || message.querySelector('.user-attachment-preview-grid,.sent-quote-preview')) return '';
    const rawText = getNodeRawText(message);
    return rawText && copyComparableText(selection.toString()) === copyComparableText(rawText)
      ? rawText.replace(/\r\n?/g, '\n')
      : '';
  }

  function createMessageWorkflow(deps = {}) {
    if (!deps.state) throw new Error('state is required');

    // Finalization can still change layout after a historical stream receives its
    // last token. Use the same output-end anchor as live updates so completion
    // cannot reintroduce a second, conflicting scroll position.
    const pinActiveOutputToAnchor = deps.pinActiveOutputToAnchor || deps.pinNodeBottomToTarget || (() => {});
    const commitStreamingOutput = deps.commitStreamingOutput || pinActiveOutputToAnchor;
    const commitLiveOutput = (node, options = {}) => commitStreamingOutput(node, {
      margin: 72,
      tailLock: options.tailLock === true,
      sessionId: options.sessionId || node?.dataset?.sessionId || state.activeSessionId,
      requireActive: options.requireActive === true,
      requireFollow: options.requireFollow === true,
    });
    const setDatasetValue = (node, key, value) => {
      if (!node?.dataset) return;
      const normalized = String(value ?? '');
      if (node.dataset[key] !== normalized) node.dataset[key] = normalized;
    };
    const documentRef = deps.document || root.document;
    if (typeof documentRef?.addEventListener === 'function' && !documentRef.__chatuiUserRawCopyBound) {
      documentRef.__chatuiUserRawCopyBound = true;
      documentRef.addEventListener('copy', event => {
        if (event.defaultPrevented || typeof event.clipboardData?.setData !== 'function') return;
        const rawText = selectedUserMessageRawText(documentRef.getSelection?.() || root.getSelection?.());
        if (!rawText) return;
        event.clipboardData.setData('text/plain', rawText);
        event.preventDefault();
      });
    }

    const stripTransientBlobUrls = value => {
      if (typeof deps.stripTransientBlobUrlsFromHtml === 'function') return deps.stripTransientBlobUrlsFromHtml(value);
      if (typeof root?.stripTransientBlobUrlsFromHtml === 'function') return root.stripTransientBlobUrlsFromHtml(value);
      if (typeof stripTransientBlobUrlsFromHtml === 'function') return stripTransientBlobUrlsFromHtml(value);
      return String(value || '');
    };

    const STREAM_BOUNDARY_ATTR = 'data-markdown-stream-boundary';
    const isStreamBoundaryNode = node => node?.nodeType === 1 && node.hasAttribute?.(STREAM_BOUNDARY_ATTR);
    const streamBoundaryFor = contentNode => {
      for (const child of contentNode?.childNodes || []) {
        if (isStreamBoundaryNode(child)) return child;
      }
      return null;
    };
    const nonBoundaryMarkup = contentNode => [...(contentNode?.childNodes || [])]
      .filter(child => !isStreamBoundaryNode(child))
      .map(child => child.nodeType === 1 ? child.outerHTML : child.nodeValue || '')
      .join('');
    const replaceMessageContentHtml = (contentNode, html = '', options = {}) => {
      if (!contentNode) return false;
      const nextHtml = String(html ?? '');
      const preserveBoundary = options.preserveBoundary !== false;
      const boundary = preserveBoundary ? streamBoundaryFor(contentNode) : null;
      if (!boundary) {
        if (contentNode.innerHTML === nextHtml) return false;
        contentNode.innerHTML = nextHtml;
        return true;
      }
      const doc = contentNode.ownerDocument || documentRef;
      if (!doc?.createElement) return false;
      const template = doc.createElement('template');
      template.innerHTML = nextHtml;
      const normalizedHtml = template.innerHTML;
      const incomingHasBoundary = [...(template.content?.children || [])].some(isStreamBoundaryNode);
      if (incomingHasBoundary) {
        if (contentNode.innerHTML === normalizedHtml) return false;
        contentNode.innerHTML = normalizedHtml;
        return true;
      }
      if (nonBoundaryMarkup(contentNode) === normalizedHtml) return false;
      [...contentNode.childNodes].forEach(child => {
        if (child !== boundary) child.remove?.();
      });
      if (normalizedHtml) {
        if (template.content) contentNode.insertBefore(template.content, boundary);
        else boundary.insertAdjacentHTML?.('beforebegin', normalizedHtml);
      }
      if (contentNode.lastChild !== boundary) contentNode.appendChild(boundary);
      return true;
    };
    const replaceMessagePlainTextContent = (contentNode, text = '') => {
      if (!contentNode) return false;
      const nextText = String(text ?? '');
      const boundary = streamBoundaryFor(contentNode);
      if (!boundary) {
        if (contentNode.textContent === nextText) return false;
        contentNode.textContent = nextText;
        return true;
      }
      const doc = contentNode.ownerDocument || documentRef;
      [...contentNode.childNodes].forEach(child => {
        if (child !== boundary) child.remove?.();
      });
      const textNode = doc?.createTextNode?.(nextText);
      if (textNode) contentNode.insertBefore(textNode, boundary);
      if (contentNode.lastChild !== boundary) contentNode.appendChild(boundary);
      return true;
    };
    const clearMessageTextContent = contentNode => replaceMessageContentHtml(contentNode, '', { preserveBoundary: true });
    const disposeMessageStreamRenderers = messageNode => {
      try { messageNode?.__markdownLiveStream?.dispose?.(); } catch {}
      try { messageNode?.__markdownStreamingRenderer?.dispose?.(); } catch {}
      if (messageNode) {
        delete messageNode.__markdownLiveStream;
        delete messageNode.__markdownStreamingRenderer;
      }
    };

    function cleanupGeneratedImageNumberArtifacts(root) {
      const scopeRoot = root?.querySelectorAll ? root : null;
      if (!scopeRoot) return;
      scopeRoot.querySelectorAll('.generated-image-item').forEach(item => {
        item.querySelectorAll(':scope > .generated-image-index').forEach(badge => badge.remove());
      });
      scopeRoot.querySelectorAll('.generated-image-index').forEach(badge => {
        badge.remove();
      });
    }

    function shouldProgressiveRenderMarkdown(text = '') {
      const raw = String(text || '');
      return raw.length > 8000 || raw.split('\n').length > 180;
    }

    const getWorkflowModule = name => root?.ChatUIApp?.appContext?.getWorkflowModule?.(name) || null;
    const messageDomain = getWorkflowModule('messageDomain') || {};
    const messageModel = getWorkflowModule('messageModel') || messageDomain;
    const messageRoleLabel = messageDomain.messageRoleLabel || (role => role === 'user' ? '我' : role === 'assistant' ? 'AI' : '消息');
    const messageRoleFromNode = messageDomain.messageRoleFromNode || (node => node?.classList?.contains('assistant') ? 'assistant' : node?.classList?.contains('user') ? 'user' : 'error');
    const normalizeQuoteText = messageDomain.normalizeQuoteText || ((text = '', limit = 1200) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, limit));
    const escapeHtmlLocal = messageDomain.escapeHtmlLocal || (value => String(value ?? '').replace(/[&<>\"'`]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', "'": '&#39;', '`': '&#96;' }[ch])));
    const readQuoteContext = messageDomain.readQuoteContext || (value => messageModel.normalizeQuoteContext?.(value, { normalizeQuoteText }) || null);
    const quoteContextJson = messageDomain.quoteContextJson || (value => messageModel.quoteContextJson?.(value, { normalizeQuoteText }) || '');

    const quotePreview = (getWorkflowModule('quotePreview')?.createQuotePreview || (() => ({ renderSentQuotePreview: () => '', withSentQuotePreview: html => String(html || '') })))({
      readQuoteContext,
      normalizeQuoteText,
      escapeHtml: escapeHtmlLocal,
    });
    const renderSentQuotePreview = quotePreview.renderSentQuotePreview;
    const withSentQuotePreview = quotePreview.withSentQuotePreview;

    function findQuotedMessageNode(quote) {
      const ctx = readQuoteContext(quote);
      if (!ctx) return null;
      if (ctx.sessionId && deps.state?.activeSessionId && ctx.sessionId !== deps.state.activeSessionId) return null;
      const root = deps.$?.('messages') || deps.document;
      if (!root?.querySelectorAll) return null;
      const nodes = [...root.querySelectorAll('.message')];
      if (ctx.displayItemId) {
        const byDisplay = nodes.find(node => node.dataset.displayItemId === ctx.displayItemId);
        if (byDisplay) return byDisplay;
      }
      if (ctx.role === 'assistant' && ctx.responseIndex !== undefined) {
        const byResponse = nodes.find(node => node.classList.contains('assistant') && String(node.dataset.responseIndex || '') === String(ctx.responseIndex));
        if (byResponse) return byResponse;
      }
      if (ctx.role === 'user' && ctx.messageIndex !== undefined) {
        const byMessage = nodes.find(node => node.classList.contains('user') && String(node.dataset.messageIndex || '') === String(ctx.messageIndex));
        if (byMessage) return byMessage;
      }
      return nodes.find(node => messageRoleFromNode(node) === ctx.role && normalizeQuoteText(getNodeRawText(node) || node.textContent || '', 1200) === ctx.content) || null;
    }

    let quoteJumpSequence = 0;
    let quoteFlashSequence = 0;
    let activeQuoteFlashCleanup = null;
    let activeQuoteScrollCancel = null;

    function prefersReducedMotion() {
      try {
        const media = root.matchMedia?.('(prefers-reduced-motion: reduce)')
          || documentRef?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)');
        return !!media?.matches;
      } catch {
        return false;
      }
    }

    function clearQuoteTargetFlash() {
      const cleanup = activeQuoteFlashCleanup;
      activeQuoteFlashCleanup = null;
      cleanup?.();
    }

    function flashQuoteTarget(target) {
      if (!target?.classList) return;
      clearQuoteTargetFlash();
      target.classList.remove('quote-target-flash');
      if (target.dataset) delete target.dataset.quoteFlash;
      void target.offsetWidth;
      const token = String(++quoteFlashSequence);
      target.classList.add('quote-target-flash');
      if (target.dataset) target.dataset.quoteFlash = token;
      let timer = 0;
      let cleaned = false;
      let cleanup = () => {};
      const onAnimationEnd = event => {
        if (event?.target !== target) return;
        if (event?.animationName && !event.animationName.startsWith('quoteTarget')) return;
        cleanup();
      };
      cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (timer) root.clearTimeout?.(timer);
        target.removeEventListener?.('animationend', onAnimationEnd);
        target.classList.remove('quote-target-flash');
        if (target.dataset?.quoteFlash === token) delete target.dataset.quoteFlash;
        if (activeQuoteFlashCleanup === cleanup) activeQuoteFlashCleanup = null;
      };
      activeQuoteFlashCleanup = cleanup;
      target.addEventListener?.('animationend', onAnimationEnd);
      timer = root.setTimeout?.(cleanup, prefersReducedMotion() ? 1800 : 2400) || 0;
    }

    function scrollQuotedMessageToStart(target, margin = 18) {
      if (!target?.isConnected) return false;
      // A quote jump is an explicit user navigation action. Cancel every pending
      // tail/output-focus writer before changing scrollTop, otherwise a queued
      // layout settle can immediately pull the viewport back to the newest reply.
      try { deps.markManualMessageScroll?.({ type: 'quote-jump' }); } catch {}
      try { root.markManualMessageScroll?.({ type: 'quote-jump' }); } catch {}
      try { root.cancelSessionTailFocusAfterLayout?.(); } catch {}
      try { deps.cancelScrollTimer?.(); } catch {}
      try { root.ChatUIScrollDebug?.releaseBottomScrollLock?.({ bumpVersion: true, suppressMs: 2600 }); } catch {}
      try { root.ChatUIScrollDebug?.cleanupBottomScrollLock?.(); } catch {}
      const messages = deps.$?.('messages') || target.closest?.('#messages,.messages');
      const jumpId = ++quoteJumpSequence;
      activeQuoteScrollCancel?.();
      activeQuoteScrollCancel = null;
      const smooth = typeof messages?.scrollTo === 'function' && !prefersReducedMotion();
      if (!messages?.getBoundingClientRect) {
        target.scrollIntoView?.({ block: 'start', behavior: smooth ? 'smooth' : 'auto' });
        return true;
      }
      const computeTop = () => {
        if (!target.isConnected) return null;
        const messagesRect = messages.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        if (!Number.isFinite(targetRect?.top) || !Number.isFinite(messagesRect?.top)) return null;
        return Math.max(0, (Number(messages.scrollTop) || 0) + targetRect.top - messagesRect.top - margin);
      };
      const applyScroll = (behavior = 'auto') => {
        if (jumpId !== quoteJumpSequence) return;
        const top = computeTop();
        if (top === null) return;
        try {
          if (typeof messages.scrollTo === 'function') messages.scrollTo({ top, behavior });
          else messages.scrollTop = top;
        } catch {
          messages.scrollTop = top;
        }
      };
      const initialTop = computeTop();
      if (initialTop !== null && Math.abs(initialTop - (Number(messages.scrollTop) || 0)) < 2) return true;
      if (!smooth) {
        applyScroll('auto');
        root.requestAnimationFrame?.(() => {
          applyScroll('auto');
          root.requestAnimationFrame?.(() => applyScroll('auto'));
        });
        [80, 180, 360].forEach(ms => root.setTimeout?.(() => applyScroll('auto'), ms));
        return true;
      }
      const userScrollEvents = ['wheel', 'touchstart', 'pointerdown'];
      let fallbackTimer = 0;
      let settled = false;
      let cancel = () => {};
      const cancelOnUserScroll = () => cancel();
      const settle = () => {
        if (settled || jumpId !== quoteJumpSequence) return;
        settled = true;
        cancel();
        applyScroll('auto');
        root.requestAnimationFrame?.(() => applyScroll('auto'));
      };
      const onScrollEnd = () => settle();
      cancel = () => {
        if (fallbackTimer) root.clearTimeout?.(fallbackTimer);
        fallbackTimer = 0;
        messages.removeEventListener?.('scrollend', onScrollEnd);
        userScrollEvents.forEach(type => messages.removeEventListener?.(type, cancelOnUserScroll));
        if (activeQuoteScrollCancel === cancel) activeQuoteScrollCancel = null;
      };
      activeQuoteScrollCancel = cancel;
      messages.addEventListener?.('scrollend', onScrollEnd, { once: true });
      userScrollEvents.forEach(type => messages.addEventListener?.(type, cancelOnUserScroll, { passive: true }));
      applyScroll('smooth');
      fallbackTimer = root.setTimeout?.(settle, 700) || 0;
      return true;
    }

    function jumpToQuotedMessage(quote) {
      const target = findQuotedMessageNode(quote);
      if (!target) return false;
      scrollQuotedMessageToStart(target, 18);
      flashQuoteTarget(target);
      return true;
    }

    const quoteJumpOwner = Symbol('quoteJumpOwner');
    function bindSentQuotePreviews(root) {
      const container = deps.$?.('messages')
        || documentRef?.getElementById?.('messages')
        || (root?.classList?.contains('messages') ? root : null)
        || root?.closest?.('#messages,.messages');
      if (container?.addEventListener && container.__chatuiQuoteJumpOwner !== quoteJumpOwner) {
        if (container.__chatuiQuoteJumpHandler) container.removeEventListener('click', container.__chatuiQuoteJumpHandler);
        const handler = event => {
          if (event.defaultPrevented) return;
          const button = event.target?.closest?.('.sent-quote-preview');
          if (!button || button.classList?.contains('sent-quote-preview--pending')) return;
          event.preventDefault();
          event.stopPropagation();
          jumpToQuotedMessage(button.dataset.quoteContext || '');
        };
        container.__chatuiQuoteJumpOwner = quoteJumpOwner;
        container.__chatuiQuoteJumpHandler = handler;
        container.addEventListener('click', handler);
      }
      root?.querySelectorAll?.('.sent-quote-preview').forEach(button => {
        if (button.classList?.contains('sent-quote-preview--pending') || button.dataset.quoteJumpBound === '1') return;
        button.dataset.quoteJumpBound = '1';
        button.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          jumpToQuotedMessage(button.dataset.quoteContext || '');
        });
      });
    }

    // Keep unsent quotes out of persisted history and tied to one session's lifetime.
    const quoteDrafts = new WeakMap();
    function getQuotedMessage() {
      return quoteDrafts.get(activeSession()) || null;
    }

    function renderComposerQuote() {
      const bar = deps.$?.('quoteBar');
      if (!bar) return;
      const quote = getQuotedMessage();
      if (!quote) {
        bar.hidden = true;
        bar.replaceChildren?.();
        if (!bar.replaceChildren) bar.innerHTML = '';
        return;
      }
      const label = deps.document?.createElement ? deps.document.createElement('span') : document.createElement('span');
      const text = deps.document?.createElement ? deps.document.createElement('span') : document.createElement('span');
      const close = deps.document?.createElement ? deps.document.createElement('button') : document.createElement('button');
      label.className = 'quote-preview-label';
      label.textContent = `引用 ${messageRoleLabel(quote.role)}`;
      text.className = 'quote-preview-text';
      text.textContent = normalizeQuoteText(quote.content, 180);
      close.className = 'quote-preview-close';
      close.type = 'button';
      close.title = '取消引用';
      close.setAttribute('aria-label', '取消引用');
      close.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
      close.addEventListener('click', () => clearQuotedMessage());
      bar.replaceChildren?.(label, text, close);
      if (!bar.replaceChildren) {
        bar.innerHTML = '';
        bar.append(label, text, close);
      }
      bar.hidden = false;
    }

    function clearQuotedMessage(sessionId = deps.state.activeSessionId, expected = null) {
      const session = deps.state.sessions?.find(item => item.id === sessionId);
      if (!session || (expected && quoteDrafts.get(session) !== expected)) return;
      quoteDrafts.delete(session);
      if (session === activeSession()) renderComposerQuote();
    }

    function activeSession() {
      const id = deps.state?.activeSessionId || '';
      return (deps.state?.sessions || []).find(session => session?.id === id) || null;
    }

    function displayItemForNode(node) {
      const session = activeSession();
      const display = Array.isArray(session?.display) ? session.display : [];
      const { displayItemId, responseIndex, messageIndex } = messageModel.resolveDisplayItemKey?.(node) || {
        displayItemId: node?.dataset?.displayItemId || node?.__displayItem?.id || '',
        responseIndex: node?.dataset?.responseIndex || node?.__displayItem?.responseIndex || '',
        messageIndex: node?.dataset?.messageIndex || node?.__displayItem?.messageIndex || '',
      };
      return node?.__displayItem
        || (displayItemId ? display.find(item => item?.id === displayItemId) : null)
        || (responseIndex !== '' ? display.find(item => item?.role === 'assistant' && String(item.responseIndex || '') === String(responseIndex)) : null)
        || (messageIndex !== '' ? display.find(item => item?.role === 'user' && String(item.messageIndex || '') === String(messageIndex)) : null)
        || null;
    }

    function canonicalMessageForNode(node, role = '') {
      const session = activeSession();
      const messages = Array.isArray(session?.messages) ? session.messages : Array.isArray(deps.state?.messages) ? deps.state.messages : [];
      const responseIndex = node?.dataset?.responseIndex || node?.__displayItem?.responseIndex || '';
      const messageIndex = node?.dataset?.messageIndex || node?.__displayItem?.messageIndex || '';
      if (role === 'assistant' && responseIndex !== '') {
        const message = messages[Number(responseIndex)];
        if (message?.role === 'assistant') return message;
      }
      if (role === 'user' && messageIndex !== '') {
        const message = messages[Number(messageIndex)];
        if (message?.role === 'user') return message;
      }
      return null;
    }

    const hasUsableImageContext = messageModel.hasUsableImageContext || (value => {
      if (!value) return false;
      try {
        const context = typeof value === 'string' ? JSON.parse(value) : value;
        return !!(context && typeof context === 'object' && Array.isArray(context.attachments) && context.attachments.length);
      } catch { return false; }
    });

    function quoteContentTextFromNode(node, displayItem, canonical) {
      const raw = getNodeRawText(node) || displayItem?.rawText || canonical?.rawText || canonical?.content || '';
      if (String(raw || '').trim()) return raw;
      const contentNode = node?.querySelector?.('.content');
      if (contentNode) return contentNode.innerText || contentNode.textContent || '';
      const clone = node?.cloneNode?.(true);
      clone?.querySelectorAll?.('.reasoning-panel,.reasoning-head,.reasoning-content').forEach(item => item.remove());
      return clone?.textContent || '';
    }

    function resolveQuoteContextForNode(node) {
      if (!node) return null;
      const role = messageRoleFromNode(node);
      const displayItem = displayItemForNode(node);
      const canonical = canonicalMessageForNode(node, role);
      let imageContext = node.dataset.imageContext || displayItem?.imageContext || canonical?.imageContext || '';
      if (imageContext && !hasUsableImageContext(imageContext)) imageContext = '';
      if (!imageContext && typeof deps.getAssistantImageContext === 'function') {
        try {
          const assistantImageContext = deps.getAssistantImageContext(node);
          if (assistantImageContext) imageContext = typeof assistantImageContext === 'string' ? assistantImageContext : JSON.stringify(assistantImageContext);
        } catch {}
      }
      let attachmentContext = node.dataset.attachmentContext || displayItem?.attachmentContext || canonical?.attachmentContext || '';
      const content = role === 'assistant' && imageContext
        ? '[\u56fe\u7247\u6d88\u606f]'
        : normalizeQuoteText(quoteContentTextFromNode(node, displayItem, canonical));
      const quoteContent = content || (imageContext ? '[\u56fe\u7247\u6d88\u606f]' : attachmentContext ? '[\u9644\u4ef6\u6d88\u606f]' : '');
      if (!quoteContent && !imageContext && !attachmentContext) return null;
      if (imageContext && !node.dataset.imageContext) node.dataset.imageContext = imageContext;
      if (attachmentContext && !node.dataset.attachmentContext) node.dataset.attachmentContext = attachmentContext;
      const quote = { role: messageModel.normalizeRole?.(role, 'user') || (role === 'assistant' ? 'assistant' : 'user'), content: quoteContent, sessionId: deps.state.activeSessionId || '' };
      const displayItemId = node.dataset.displayItemId || displayItem?.id || canonical?.displayItemId || '';
      const messageIndex = node.dataset.messageIndex || displayItem?.messageIndex || canonical?.messageIndex || '';
      const responseIndex = node.dataset.responseIndex || displayItem?.responseIndex || canonical?.responseIndex || '';
      const canonicalId = String(canonical?.id || canonical?.messageId || canonical?.message_id || displayItem?.messageId || displayItem?.message_id || '');
      const indexedIdentity = role === 'assistant'
        ? (responseIndex !== '' ? `assistant:${responseIndex}` : '')
        : (messageIndex !== '' ? `user:${messageIndex}` : '');
      const quoteIdentity = String(displayItemId || canonicalId || indexedIdentity || '');
      if (displayItemId) quote.displayItemId = String(displayItemId);
      if (quoteIdentity) quote.id = quoteIdentity;
      if (canonicalId) quote.messageId = canonicalId;
      for (const key of ['turnId', 'replyToMessageId']) {
        const value = canonical?.[key] || displayItem?.[key] || node.dataset[key];
        if (value) quote[key] = String(value);
      }
      if (messageIndex !== '') quote.messageIndex = String(messageIndex);
      if (responseIndex !== '') quote.responseIndex = String(responseIndex);
      if (imageContext) quote.imageContext = imageContext;
      if (attachmentContext) quote.attachmentContext = attachmentContext;
      return quote;
    }

    function selectQuotedMessage(node) {
      const quote = resolveQuoteContextForNode(node);
      const session = activeSession();
      if (!quote || !session) return;
      quoteDrafts.set(session, quote);
      renderComposerQuote();
      deps.$?.('prompt')?.focus?.();
    }

    let markdownFinalRenderer = null;

    function getMarkdownFinalRenderer() {
      if (markdownFinalRenderer) return markdownFinalRenderer;
      const factory = getWorkflowModule('markdownFinalRenderer')?.createMarkdownFinalRenderer;
      if (!factory) throw new Error('markdownFinalRenderer 未加载');
      markdownFinalRenderer = factory({
        state: deps.state,
        document: deps.document || root.document,
        performance: root.performance,
        requestIdleCallback: root.requestIdleCallback?.bind?.(root),
        requestAnimationFrame: root.requestAnimationFrame?.bind?.(root),
        setTimeout: root.setTimeout?.bind?.(root),
        $: deps.$,
        getMessagesRoot: () => deps.$?.('messages'),
        renderMarkdown: deps.renderMarkdown,
        resetMessageActionStates: deps.resetMessageActionStates,
        bindInlineCopyButtons: deps.bindInlineCopyButtons,
        enhanceRenderedMarkdown: deps.enhanceRenderedMarkdown,
        hydrateMessageMedia: deps.hydrateMessageMedia,
        syncWebPreviews,
        cleanupGeneratedImageNumberArtifacts,
        shouldFollowScroll: deps.shouldFollowScroll,
        focusSessionTail: deps.focusSessionTail,
        preserveMessageBottomAnchor: deps.preserveMessageBottomAnchor,
      });
      return markdownFinalRenderer;
    }

    function renderMarkdownProgressively(messageNode, text = '', hash = chatuiContentHash(text)) {
      return getMarkdownFinalRenderer().renderProgressively(messageNode, text, hash);
    }

    function syncWebPreviews(messageNode, rawText = '') {
      if (!messageNode?.classList?.contains('assistant')) return 0;
      try {
        const preview = deps.webPreview || root?.ChatUIApp?.appContext?.getWorkflowModule?.('webPreview');
        return preview?.syncMessagePreviews?.(messageNode, rawText) || 0;
      } catch (err) {
        console.warn('[chatui] web preview sync failed', err);
        return 0;
      }
    }

    function messageContentHash(value = '') {
      return typeof deps.chatuiContentHash === 'function'
        ? deps.chatuiContentHash(value)
        : fallbackContentHash(value);
    }

    function cancelProgressiveMessageRender(messageNode) {
      try { messageNode?.__progressiveCleanup?.(); } catch {}
      if (typeof messageNode?.__progressiveCleanup === 'function') delete messageNode.__progressiveCleanup;
      if (!messageNode?.dataset) return;
      delete messageNode.dataset.progressiveRendering;
      delete messageNode.dataset.progressiveOffscreen;
      delete messageNode.dataset.progressiveRenderToken;
    }

    function clearScreenshotMarkdownState(messageNode) {
      cancelProgressiveMessageRender(messageNode);
      messageNode?.querySelector?.('.content')?.classList?.remove('markdown-stream-fallback-text');
      if (!messageNode?.dataset) return;
      delete messageNode.dataset.streamingMarkdownMode;
      delete messageNode.dataset.streamingMarkdownConsumed;
      delete messageNode.dataset.streamingMarkdownTail;
      delete messageNode.dataset.deferEnhance;
    }

    // Screenshot clones the live DOM, so converge preview/lazy/streaming projections
    // to the same final Markdown DOM before capture.
    async function ensureMessageScreenshotReady(messageNode) {
      const content = messageNode?.querySelector?.('.content');
      if (!content) return;
      const rawText = getNodeRawText(messageNode);
      const rawHash = rawText ? messageContentHash(rawText) : String(messageNode.dataset.rawHash || '');
      const streamingPreviewSelector = '.markdown-preview-lite, .markdown-stream-fallback-text, [data-markdown-streaming-tail], [data-markdown-streaming-code], [data-markdown-streaming-table]';
      const hasProgressive = messageNode.dataset.progressiveRendering === '1'
        || typeof messageNode.__progressiveCleanup === 'function';
      const hasLazyPlaceholder = messageNode.dataset.lazyMarkdown === '1'
        || !!content.querySelector?.('.markdown-lazy-placeholder');
      const hasDeferredContent = messageNode.dataset.deferEnhance === '1';
      const hasStreamingPreview = !!messageNode.dataset.streamingMarkdownMode
        || content.classList?.contains('markdown-stream-fallback-text')
        || !!content.querySelector?.(streamingPreviewSelector);
      const hasRichMedia = !!content.querySelector?.('.generated-image-item, .generated-image-grid, img.generated-thumb, .user-attachment-preview-grid');
      const hashOutdated = !!rawText && !hasRichMedia && messageNode.dataset.renderedHash !== rawHash;
      const hasActiveStreamRenderer = !!(messageNode.__markdownLiveStream || messageNode.__markdownStreamingRenderer);
      const needsMarkdownFinalization = hasProgressive || hasLazyPlaceholder || hasDeferredContent
        || hasStreamingPreview || hashOutdated || hasActiveStreamRenderer;

      if (hasProgressive) cancelProgressiveMessageRender(messageNode);

      let finalRendered = !needsMarkdownFinalization;
      let wroteFinalContent = false;
      const activeStream = typeof messageNode.__markdownLiveStream?.final === 'function'
        ? messageNode.__markdownLiveStream
        : typeof messageNode.__markdownStreamingRenderer?.final === 'function'
          ? messageNode.__markdownStreamingRenderer
          : null;
      if (activeStream) {
        try {
          const result = await activeStream.final(content, rawText);
          const mode = String(result?.mode || '');
          finalRendered = !!result && mode !== 'missing-renderer' && mode !== 'no-container' && mode !== 'noop';
          wroteFinalContent = finalRendered;
        } catch (error) {
          console.warn('[chatui] screenshot stream finalization failed', error);
          finalRendered = false;
        } finally {
          disposeMessageStreamRenderers(messageNode);
        }
        if (finalRendered && content.querySelector?.(streamingPreviewSelector)) finalRendered = false;
      } else if (hasActiveStreamRenderer) {
        disposeMessageStreamRenderers(messageNode);
        finalRendered = false;
      }

      if (!finalRendered) {
        cancelProgressiveMessageRender(messageNode);
        disposeMessageStreamRenderers(messageNode);
        let renderedByLazyHelper = false;
        if (hasLazyPlaceholder && typeof deps.chatuiRenderLazyMessage === 'function' && rawText) {
          if (rawHash) messageNode.dataset.rawHash = rawHash;
          try {
            deps.chatuiRenderLazyMessage(messageNode, { force: true });
            renderedByLazyHelper = messageNode.dataset.lazyMarkdown !== '1'
              && !content.querySelector?.('.markdown-lazy-placeholder');
          } catch (error) {
            console.warn('[chatui] screenshot lazy markdown render failed', error);
          }
        }
        if (!renderedByLazyHelper) {
          if (typeof deps.renderMarkdown !== 'function') throw new Error('renderMarkdown is required for message screenshots');
          content.style.minHeight = '';
          replaceMessageContentHtml(content, deps.renderMarkdown(rawText), { preserveBoundary: true });
        }
        messageNode.dataset.lazyMarkdown = '0';
        delete messageNode.dataset.enhancedHash;
        wroteFinalContent = true;
      }

      clearScreenshotMarkdownState(messageNode);
      if (wroteFinalContent && rawHash) {
        messageNode.dataset.rawHash = rawHash;
        messageNode.dataset.renderedHash = rawHash;
      }
      cleanupGeneratedImageNumberArtifacts(messageNode);
      if (typeof deps.bindInlineCopyButtons === 'function') deps.bindInlineCopyButtons(messageNode);
      // Normal rendering starts enhancement without awaiting it; capture needs the final pass.
      if (typeof deps.enhanceRenderedMarkdown === 'function') {
        try {
          await Promise.resolve(deps.enhanceRenderedMarkdown(messageNode, {
            deferMermaid: false,
            allowResourceLoad: true,
            autoRenderMermaid: true,
            forceMermaid: true,
          }));
        } catch (error) {
          console.warn('[chatui] screenshot markdown enhancement failed', error);
        }
      }
      cleanupGeneratedImageNumberArtifacts(messageNode);
      if (typeof deps.hydrateMessageMedia === 'function') deps.hydrateMessageMedia(messageNode, { save: false });
      if (rawText) syncWebPreviews(messageNode, rawText);
      bindSentQuotePreviews(messageNode);
      if (rawHash && (wroteFinalContent || messageNode.dataset.renderedHash === rawHash)) messageNode.dataset.enhancedHash = rawHash;
    }

    function createLiveMarkdownStream(messageNode, options = {}) {
      const factory = getWorkflowModule('markdownLiveStream')?.createMarkdownLiveStream;
      if (factory) return factory({
        renderMarkdown: deps.renderMarkdown,
        createStreamingRenderer: root.ChatUIApp?.markdown?.createStreamingRenderer,
        bindInlineCopyButtons: deps.bindInlineCopyButtons,
        enhanceRenderedMarkdown: deps.enhanceRenderedMarkdown,
        now: () => chatuiPerfNow(),
        onLayoutChange: () => commitLiveOutput(messageNode, { ...options, requireActive: true, requireFollow: true }),
      });
      return null;
    }

    function renderMarkdownPreviewSnapshot(contentNode, rawValue = '') {
      if (!contentNode) return false;
      const preview = getWorkflowModule('markdownPreview')?.renderMarkdownPreview;
      if (!preview) return renderPlainMarkdownSnapshot(contentNode, rawValue);
      replaceMessageContentHtml(contentNode, preview(String(rawValue || '')), { preserveBoundary: true });
      contentNode.classList?.remove('markdown-stream-fallback-text');
      return true;
    }

    function renderPlainMarkdownSnapshot(contentNode, rawValue = '') {
      if (!contentNode) return false;
      const doc = deps.document || root.document;
      replaceMessagePlainTextContent(contentNode, rawValue);
      contentNode.classList?.add('markdown-stream-fallback-text');
      return !!doc;
    }

    function updateLiveMarkdownStream(messageNode, contentNode, rawValue = '', incoming = '', options = {}) {
      if (!messageNode || !contentNode) return false;
      let liveStream = messageNode.__markdownLiveStream;
      if (!liveStream) {
        liveStream = createLiveMarkdownStream(messageNode, options);
        messageNode.__markdownLiveStream = liveStream;
      }
      const next = String(rawValue || '');
      if (!liveStream) {
        contentNode.textContent = next || String(incoming || '');
        messageNode.dataset.streamingMarkdownMode = 'text-fallback';
        return false;
      }
      const result = liveStream.append(contentNode, next, { force: !messageNode.dataset.streamingMarkdownMode });
      messageNode.dataset.streamingMarkdownMode = 'incremental';
      messageNode.dataset.streamingMarkdownConsumed = String(result?.consumed ?? '');
      messageNode.dataset.streamingMarkdownTail = String(result?.tail?.length ?? 0);
      return true;
    }

    function updateMessage(e, t, s = {}) {
      with (deps) {
        if (void 0 !== s.messageIndex && null !== s.messageIndex) setDatasetValue(e, 'messageIndex', s.messageIndex);
        if (void 0 !== s.responseIndex && null !== s.responseIndex) setDatasetValue(e, 'responseIndex', s.responseIndex);
        const displayApi = root?.ChatUIAppDisplayItems || {};
        const canonicalRole = e.classList?.contains('user') ? 'user' : e.classList?.contains('assistant') || e.classList?.contains('error') ? 'assistant' : '';
        const canonicalIndex = canonicalRole === 'user' ? e.dataset.messageIndex : e.dataset.responseIndex;
        e = displayApi.reconcileCanonicalMessageNode?.($("messages"), e, { role: canonicalRole, index: canonicalIndex }) || e;
        const contentNode = e.querySelector(".content");
        const restore = s.noScroll ? (state.userScrollLocked ? preserveMessageViewport(e) : preserveMessageBottomAnchor(e, 72)) : null;
        const rawValue = String(s.rawText ?? t ?? "");
        const rawHash = chatuiContentHash(rawValue);
        const streamingFinalShouldPin = e === state.activeOutputNode && !state.userScrollLocked;
        const reconcileActionState = () => reconcileMessageActions(e, {
          state: s.actionState || (s.skipSave ? MESSAGE_ACTION_STATES.PENDING : MESSAGE_ACTION_STATES.READY),
          preservePersist: s.skipSave === true,
        });
        const canAutoFollowNow = () => !state.userScrollLocked && shouldFollowScroll();
        if (e.dataset.rawHash === rawHash && e.dataset.renderedHash === rawHash && e.dataset.enhancedHash === rawHash && !s.html && !s.metaText && s.settleScroll !== true) {
          syncWebPreviews(e, rawValue);
          cleanupGeneratedImageNumberArtifacts(e);
          reconcileActionState();
          return;
        }

        let rendered = false;
        const hasLiveMediaBoundary = !!streamBoundaryFor(contentNode);
        const largeAssistantMarkdown = !s.html && !e.classList?.contains("user") && !hasLiveMediaBoundary && shouldProgressiveRenderMarkdown(rawValue);
        if ((e.__markdownLiveStream?.final || e.__markdownStreamingRenderer?.final) && !s.html && !e.classList?.contains("user")) {
          try {
            if (e.__markdownLiveStream?.final) {
              const liveStream = e.__markdownLiveStream;
              const staleRenderer = e.__markdownStreamingRenderer;
              const result = liveStream.final(contentNode, rawValue);
              rendered = !!result;
              e.dataset.renderedHash = rawHash;
              if (result?.enhanced) e.dataset.enhancedHash = rawHash;
              e.dataset.markdownFinalEnhanced = result?.enhanced ? "1" : "";
              e.dataset.markdownFinalMode = result?.mode || "incremental-final";
              if (result?.reason) e.dataset.markdownFinalReason = result.reason;
              staleRenderer?.dispose?.();
            } else {
              const streamRenderer = e.__markdownStreamingRenderer;
              const staleLiveStream = e.__markdownLiveStream;
              const result = streamRenderer.final(contentNode, rawValue);
              rendered = !!result;
              e.dataset.renderedHash = rawHash;
              if (result?.enhanced) e.dataset.enhancedHash = rawHash;
              e.dataset.markdownFinalEnhanced = result?.enhanced ? "1" : "";
              e.dataset.markdownFinalMode = result?.mode || "final";
              if (result?.reason) e.dataset.markdownFinalReason = result.reason;
              staleLiveStream?.dispose?.();
            }
          } catch {}
          delete e.__markdownLiveStream;
          delete e.__markdownStreamingRenderer;
        } else if (s.html) {
          disposeMessageStreamRenderers(e);
        }
        if (!rendered && !s.html && (e.__markdownLiveStream || e.__markdownStreamingRenderer)) {
          disposeMessageStreamRenderers(e);
        }
        if (!rendered && e.dataset.streamingMarkdownMode === "text-fallback" && largeAssistantMarkdown) {
          renderMarkdownProgressively(e, rawValue, rawHash);
          rendered = true;
          e.dataset.markdownFinalMode = "progressive-final";
        }
        delete e.dataset.streamingMarkdownMode;
        delete e.dataset.streamingMarkdownConsumed;
        delete e.dataset.streamingMarkdownTail;
        delete e.__lastStreamingRaw;
        delete e.dataset.lastStreamingRaw;
        delete e.__streamCanonicalPlacement;

        if (e === state.activeOutputNode && !s.skipSave) state.streamFocusLocked = false;
        setNodeRawText(e, rawValue);
        e.dataset.rawHash = rawHash;
        if (void 0 !== s.messageIndex && null !== s.messageIndex) setDatasetValue(e, 'messageIndex', s.messageIndex);
        if (void 0 !== s.responseIndex && null !== s.responseIndex) setDatasetValue(e, 'responseIndex', s.responseIndex);

        if (!rendered) {
          if (s.html) {
            const nextHtml = s.preserveLiveMedia ? String(t || "") : stripTransientBlobUrls(t);
            replaceMessageContentHtml(contentNode, nextHtml, { preserveBoundary: true });
            e.dataset.renderedHash = rawHash;
            delete e.dataset.enhancedHash;
          } else if (!hasLiveMediaBoundary && chatuiShouldLazyRender(e.classList?.contains("user") ? "user" : "assistant", rawValue, { ...s, final: true }) && !chatuiIsNearViewport(e)) {
            chatuiQueueLazyMessage(e, rawValue);
          } else {
            const started = chatuiPerfNow();
            if (largeAssistantMarkdown) {
              renderMarkdownProgressively(e, rawValue, rawHash);
              rendered = true;
            } else {
              const nextHtml = e.classList?.contains("user") ? renderUserMessageContent(String(t || "")) : renderMarkdown(String(t || ""));
              replaceMessageContentHtml(contentNode, nextHtml, { preserveBoundary: true });
              e.dataset.renderedHash = rawHash;
            }
            delete e.dataset.enhancedHash;
            e.dataset.lazyMarkdown = "0";
            chatuiLogLongTask("message.update.renderMarkdown", chatuiPerfNow() - started, { chars: rawValue.length });
          }
        }

        cleanupGeneratedImageNumberArtifacts(e);
        if (void 0 !== s.metaText) setMessageMetaText(e, s.metaText);
        if ("1" !== e.dataset.markdownFinalEnhanced && e.dataset.lazyMarkdown !== "1" && e.dataset.enhancedHash !== rawHash && e.dataset.progressiveRendering !== "1") {
          bindInlineCopyButtons(e);
          enhanceRenderedMarkdown(e, { deferMermaid: true, allowResourceLoad: true, autoRenderMermaid: true, forceMermaid: true });
          cleanupGeneratedImageNumberArtifacts(e);
          hydrateMessageMedia(e, { save: true !== s.skipSave });
          e.dataset.enhancedHash = rawHash;
        }
        if (e.dataset.progressiveRendering !== '1') syncWebPreviews(e, rawValue);
        bindSentQuotePreviews(e);
        reconcileActionState();
        if (e.classList?.contains('assistant')
            && e.querySelector?.('img.generated-thumb')
            && (s.html || s.settleScroll === true)
            && typeof deps.moveImageActionsToMessageActions === 'function') {
          try { deps.moveImageActionsToMessageActions(e); } catch {}
        }
        delete e.dataset.markdownFinalEnhanced;
        if (s.noScroll) {
          state.scrollVersion += 1;
          cancelScrollTimer();
          if (restore) { restore(); requestAnimationFrame(restore); setTimeout(restore, 80); }
          setTimeout(updateResumeStreamButton, 0);
        } else if (streamingFinalShouldPin && canAutoFollowNow()) {
          pinActiveOutputToAnchor(e, { margin: 72 });
        } else if (true === s.followActive || state.activeOutputNode === e) {
          if ((s.forceScroll ?? true === s.followActive) && canAutoFollowNow()) {
            if (false === s.settleScroll) {
              cancelScrollTimer();
              scrollToActiveOutput(e, { force: true, active: true, settle: false });
              cancelScrollTimer();
            } else scrollToActiveOutput(e, { force: true, active: true, settle: true });
          } else {
            state.activeOutputNode = e;
            state.scrollVersion += 1;
            cancelScrollTimer();
          }
        } else scrollToBottom(s.forceScroll ?? false);
      }
    }

    function updateMessageContentLight(e, t, s = {}) {
      with (deps) {
        if (shouldSuppressRunUi(s.sessionId || state.activeSessionId, s.runToken) || !e) return;
        if (void 0 !== s.messageIndex && null !== s.messageIndex) setDatasetValue(e, 'messageIndex', s.messageIndex);
        if (void 0 !== s.responseIndex && null !== s.responseIndex) setDatasetValue(e, 'responseIndex', s.responseIndex);
        const displayApi = root?.ChatUIAppDisplayItems || {};
        const canonicalRole = e?.classList?.contains('user') ? 'user' : e?.classList?.contains('assistant') || e?.classList?.contains('error') ? 'assistant' : '';
        const canonicalIndex = canonicalRole === 'user' ? e?.dataset?.messageIndex : e?.dataset?.responseIndex;
        const chatStream = s.streamKind === 'chat' && !s.html && !e.classList?.contains('user');
        const streamPlacementKey = chatStream && canonicalRole && canonicalIndex !== undefined && canonicalIndex !== null && canonicalIndex !== ''
          ? `${canonicalRole}:${canonicalIndex}`
          : '';
        // Canonical placement is a stream-start concern. Reconciliation walks
        // the whole message list and can move the live node; doing that for
        // every token turns an otherwise local content update into a mutation
        // of the entire history. Keep later deltas inside this message only.
        const alreadyPlaced = !!(streamPlacementKey
          && e.__streamCanonicalPlacement === streamPlacementKey
          && e.parentNode === $("messages"));
        if (!alreadyPlaced) e = displayApi.reconcileCanonicalMessageNode?.($("messages"), e, { role: canonicalRole, index: canonicalIndex }) || e;
        if (streamPlacementKey) e.__streamCanonicalPlacement = streamPlacementKey;
        const contentNode = e?.querySelector('.content');
        if (!contentNode) return;
        const rawValue = String(s.rawText ?? t ?? '');
        const rawHash = chatStream ? '' : chatuiContentHash(rawValue);
        if (!s.html && !chatStream && !e.classList?.contains('user') && e.dataset.rawHash === rawHash && e.dataset.renderedHash === rawHash && e.dataset.enhancedHash === rawHash && !s.forceRender) {
          cleanupGeneratedImageNumberArtifacts(e);
          return;
        }

        setNodeRawText(e, rawValue, { persistDataset: !chatStream });
        if (chatStream) {
          e.__streamingRawLength = rawValue.length;
          if (!e.dataset.rawHash) e.dataset.rawHash = 'streaming';
          if (e.__lastStreamingRaw === rawValue && s.reasoning === undefined) {
            updateResumeStreamButton();
            return;
          }
          e.__lastStreamingRaw = rawValue;
        } else {
          e.dataset.rawHash = rawHash;
          delete e.__streamingRawLength;
          delete e.__lastStreamingRaw;
        }
        const streamSessionId = s.sessionId || state.activeSessionId;
        const managesStreamingOutput = !!(chatStream && streamSessionId);
        if (managesStreamingOutput) {
          if (e.dataset.sessionId !== streamSessionId || state.activeOutputNode !== e) setActiveOutputForSession(streamSessionId, e);
          if (streamSessionId === state.activeSessionId && e.isConnected && !state.userScrollLocked && (!state.streamFocusLocked || s.forceStreamFocus)) {
            // Acquire stream-follow state now, but do not pin yet. The renderer
            // changes this message's height immediately below; pinning its old
            // geometry first and its new geometry in a RAF produces two visible
            // viewport positions and makes following messages flash.
            armStreamingOutputFocus(streamSessionId, e, {
              margin: 72,
              clearStaleFocus: !!s.clearStaleFocus,
              tailLock: s.tailLock === true,
              skipPin: true,
            });
          }
        }
        const restoreViewport = s.noScroll && !managesStreamingOutput ? (state.userScrollLocked ? preserveMessageViewport(e) : preserveMessageBottomAnchor(e, 72)) : null;
        setDatasetValue(e, 'streaming', '1');
        if (void 0 !== s.streamKind) setDatasetValue(e, 'streamKind', s.streamKind || '');
        if (void 0 !== s.runToken) setDatasetValue(e, 'streamRunToken', s.runToken || '');

        if (chatStream && shouldProgressiveRenderMarkdown(rawValue)) {
          if (e.__markdownLiveStream && s.resetStream) {
            try { e.__markdownLiveStream.dispose?.(); } catch {}
            delete e.__markdownLiveStream;
          }
          if (e.__markdownStreamingRenderer) {
            try { e.__markdownStreamingRenderer.dispose?.(); } catch {}
            delete e.__markdownStreamingRenderer;
          }
          delete e.dataset.enhancedHash;
          updateLiveMarkdownStream(e, contentNode, rawValue, t, { sessionId: streamSessionId, tailLock: s.tailLock === true });
        } else if (chatStream) {
          if (e.__markdownLiveStream) {
            try { e.__markdownLiveStream.dispose?.(); } catch {}
            delete e.__markdownLiveStream;
          }
          delete e.dataset.enhancedHash;
          let streamRenderer = e.__markdownStreamingRenderer;
          if (streamRenderer && s.resetStream) {
            try { streamRenderer.dispose?.(); } catch {}
            streamRenderer = null;
          }
          if (!streamRenderer) {
            streamRenderer = window.ChatUIApp?.markdown?.createStreamingRenderer?.({
              renderMarkdown,
              enhance: (scopeRoot, phase = {}) => {
                bindInlineCopyButtons(scopeRoot);
                enhanceRenderedMarkdown(scopeRoot, { streaming: !!phase.streaming, deferMermaid: true, allowResourceLoad: !!phase.final, autoRenderMermaid: !!phase.final, forceMermaid: !!phase.final });
              },
              onLayoutChange: () => commitLiveOutput(e, {
                tailLock: s.tailLock === true,
                sessionId: streamSessionId,
                requireActive: true,
                requireFollow: true,
              }),
            });
            e.__markdownStreamingRenderer = streamRenderer;
            clearMessageTextContent(contentNode);
          }
          if (streamRenderer && s.chunk !== false) {
            streamRenderer.set(rawValue, contentNode);
          } else {
            replaceMessagePlainTextContent(contentNode, rawValue);
          }
        } else {
          const html = s.html ? String(t || '') : e.classList?.contains('user') ? renderUserMessageContent(rawValue) : renderMarkdown(rawValue);
          const replaced = replaceMessageContentHtml(contentNode, html, { preserveBoundary: true });
          if (replaced) {
            e.dataset.renderedHash = rawHash;
            delete e.dataset.enhancedHash;
            cleanupGeneratedImageNumberArtifacts(e);
            if (s.streamKind !== 'chat') {
              bindInlineCopyButtons(e);
              enhanceRenderedMarkdown(e, { allowResourceLoad: false });
              cleanupGeneratedImageNumberArtifacts(e);
              hydrateMessageMedia(e, { save: false });
              e.dataset.enhancedHash = rawHash;
            }
            bindSentQuotePreviews(e);
          }
          cleanupGeneratedImageNumberArtifacts(e);
        }

        if (restoreViewport) restoreViewport();
        else if (managesStreamingOutput) {
          if (!state.userScrollLocked && (s.forceScroll || shouldFollowScroll() || state.activeOutputNode === e)) {
            // This is deliberately synchronous with the stream renderer's DOM
            // mutation. A queued RAF allows the taller live message to paint
            // before compensation, then shifts every later message on the next
            // frame. One post-render end-anchor write keeps the lower history
            // visually stationary and is also the exact geometry used by the
            // “continue viewing output” action.
            commitLiveOutput(e, { tailLock: s.tailLock === true, sessionId: streamSessionId });
          }
        } else if (!s.noScroll && (s.forceScroll || shouldFollowScroll())) scrollToActiveOutput(e, { force: true, active: true, settle: false, margin: 72 });
        reconcileMessageActions(e, { state: MESSAGE_ACTION_STATES.PENDING });
        updateResumeStreamButton();
      }
    }

    function resolveMessageActionHandler(name) {
      if (typeof deps?.[name] === 'function') return deps[name];
      if (typeof root?.[name] === 'function') return root[name];
      return null;
    }

    function bindMessageActions(node, role = 'assistant') {
      if (!node?.querySelector) return node;
      const bind = (selector, handler, keep = true) => {
        const button = node.querySelector(selector);
        if (!button) return null;
        if (!keep) { button.remove(); return null; }
        if (button.dataset.messageActionBound !== '1') {
          button.dataset.messageActionBound = '1';
          button.addEventListener('click', handler);
        }
        return button;
      };
      const editUserMessage = resolveMessageActionHandler('editUserMessage');
      const forceImageFromUserMessage = resolveMessageActionHandler('forceImageFromUserMessage');
      const regenerateAssistantMessage = resolveMessageActionHandler('regenerateAssistantMessage');
      const copyText = resolveMessageActionHandler('copyText');
      const messageCopyText = resolveMessageActionHandler('messageCopyText');
      const showCopySuccess = resolveMessageActionHandler('showCopySuccess');
      const downloadAnswerFile = resolveMessageActionHandler('downloadAnswerFile');
      const hasGeneratedImages = role === 'assistant' && !!node.querySelector?.('img.generated-thumb');
      const screenshotModule = deps.messageScreenshot
        || root?.ChatUIApp?.appContext?.getWorkflowModule?.('messageScreenshot')
        || null;
      const screenshotMessage = typeof deps.captureMessageScreenshot === 'function'
        ? deps.captureMessageScreenshot
        : typeof screenshotModule?.captureMessageScreenshot === 'function'
          ? screenshotModule.captureMessageScreenshot
          : null;
      bind('.quote-btn', () => selectQuotedMessage(node));
      bind('.edit-btn', () => editUserMessage?.(node), role === 'user');
      bind('.force-image-btn', () => forceImageFromUserMessage?.(node), role === 'user');
      bind('.refresh-btn', () => regenerateAssistantMessage?.(node), role === 'assistant' || role === 'error');
      bind('.copy-btn', async () => {
        const content = node.querySelector('.content');
        const text = messageCopyText
          ? messageCopyText(getNodeRawText(node), content?.innerText || content?.textContent || '', content)
          : getNodeRawText(node);
        if (copyText) await copyText(text);
        showCopySuccess?.(node.querySelector('.copy-btn'));
      }, !hasGeneratedImages);
      const screenshotButton = bind('.screenshot-btn', async () => {
        const notify = resolveMessageActionHandler('toast');
        if (!screenshotMessage) {
          notify?.('消息截图暂不可用，请刷新页面后重试');
          return;
        }
        if (resolveMessageActionState(node) !== MESSAGE_ACTION_STATES.READY) {
          notify?.('消息生成完成后再截图');
          return;
        }
        const markBusy = resolveMessageActionHandler('markActionButtonBusy');
        const resetBusy = resolveMessageActionHandler('resetActionButtonState');
        if (screenshotButton && markBusy) markBusy(screenshotButton);
        try {
          await screenshotMessage(node, {
            trigger: screenshotButton,
            notify,
            beforeRender: async () => {
              await ensureMessageScreenshotReady(node);
              if (typeof deps.resolvePersistedImages === 'function') await deps.resolvePersistedImages(node);
            },
          });
        } catch (error) {
          notify?.(error?.message || '截图失败，请重试');
        } finally {
          if (screenshotButton && resetBusy) resetBusy(screenshotButton);
        }
      }, role === 'assistant');
      // Generated-image messages own their download through the image action clone
      // (data-download-all-images); the text-answer download would be a duplicate.
      const download = bind('.download-answer-btn', () => downloadAnswerFile?.(node, download), (role === 'assistant' || role === 'error') && !hasGeneratedImages);
      return node;
    }

    // Every message lifecycle transition goes through this function. It repairs
    // missing action controls, binds them once, and applies the single pending/
    // ready visibility state. Image, chat, error, agent and resume paths
    // must call this instead of mutating action visibility independently.
    function reconcileMessageActions(node, options = {}) {
      if (!node?.dataset) return false;
      const requestedState = options.state || '';
      const resolvedState = resolveMessageActionState(node, requestedState);
      if (!options.force && node.dataset.actionsState === resolvedState) return true;
      if (!node?.querySelector) return false;
      const role = messageActionRole(node);
      const actions = node.querySelector('.msg-actions');
      const template = deps.$ ? deps.$("messageTemplate") : root?.document?.getElementById?.("messageTemplate");
      const templateActions = template?.content?.querySelector?.('.msg-actions');
      const imageDownload = actions?.querySelector?.('[data-download-all-images]');
      if (actions && templateActions) {
        for (const templateButton of [...templateActions.children]) {
          const className = templateButton.classList?.[0];
          if (!className) continue;
          const button = actions.querySelector('.' + className) || templateButton.cloneNode(true);
          actions.appendChild(button);
        }
      }
      bindMessageActions(node, role);
      // Generated-image messages omit copy and keep their image download action
      // last, matching the canonical text-message order after copy is omitted.
      if (imageDownload?.parentElement === actions) {
        const screenshot = actions.querySelector('.screenshot-btn');
        if (screenshot) screenshot.insertAdjacentElement('afterend', imageDownload);
        else actions.appendChild(imageDownload);
      }
      applyMessageActionLifecycle(node, options.state, deps.resetMessageActionStates, options);
      return true;
    }

    // Kept as the historical name for hydration callers; both names resolve to
    // the same reconciliation path above.
    function ensureMessageActions(node) {
      return reconcileMessageActions(node, { force: true });
    }
    function addMessageProgressive(role, text, options = {}) {
      with (deps) {
        clearEmpty();
        const node = $("messageTemplate").content.firstElementChild.cloneNode(true);
        node.classList.add(role);
        node.querySelector(".avatar").textContent = role === "user" ? "我" : role === "error" ? "!" : "AI";
        const content = node.querySelector(".content");
        const rawText = options.rawText ?? text;
        const quote = quoteContextJson(options.quoteContext);
        setNodeRawText(node, rawText);
        node.dataset.rawHash = chatuiContentHash(rawText);
        if (quote) { node.dataset.quoteContext = quote; node.classList.add("has-quote"); }
        if (options.messageIndex !== undefined && options.messageIndex !== null) node.dataset.messageIndex = String(options.messageIndex);
        if (options.responseIndex !== undefined && options.responseIndex !== null) node.dataset.responseIndex = String(options.responseIndex);
        if (options.messageId) node.dataset.messageId = String(options.messageId);
        if (options.turnId) node.dataset.turnId = String(options.turnId);
        if (options.replyToMessageId) node.dataset.replyToMessageId = String(options.replyToMessageId);
        if (options.attachmentContext) node.dataset.attachmentContext = options.attachmentContext;
        if (options.imageContext) node.dataset.imageContext = options.imageContext;

        const lazy = chatuiShouldLazyRender(role, rawText, options);
        const progressive = !options.html && role === "assistant" && shouldProgressiveRenderMarkdown(rawText) && !options.deferEnhance;
        if (options.deferEnhance && role === "assistant" && !options.html) content.innerHTML = "";
        else if (options.html) content.innerHTML = role === "user" ? withSentQuotePreview(stripTransientBlobUrls(text), quote) : stripTransientBlobUrls(text);
        else if (progressive) renderMarkdownPreviewSnapshot(content, rawText);
        else if (lazy) content.innerHTML = chatuiPlainPreview(rawText);
        else content.innerHTML = role === "user" ? withSentQuotePreview(renderUserMessageContent(String(text || "")), quote) : renderMarkdown(String(text || ""));

        cleanupGeneratedImageNumberArtifacts(node);
        bindSentQuotePreviews(node);
        reconcileMessageActions(node, {
          state: role === 'assistant' ? (options.pending === true || options.skipSave === true ? MESSAGE_ACTION_STATES.PENDING : MESSAGE_ACTION_STATES.READY) : MESSAGE_ACTION_STATES.READY,
        });

        const messagesContainer = $("messages");
        const displayApi = root?.ChatUIAppDisplayItems || {};
        const canonicalIndex = role === "user" ? options.messageIndex : options.responseIndex;
        const hasCanonicalIndex = canonicalIndex !== undefined
          && canonicalIndex !== null
          && String(canonicalIndex).trim() !== ""
          && Number.isFinite(Number(canonicalIndex))
          && Number(canonicalIndex) >= 0;
        if (hasCanonicalIndex && typeof displayApi.insertMessageNodeAtDisplayPosition === "function") {
          displayApi.insertMessageNodeAtDisplayPosition(messagesContainer, node, {
            role,
            messageIndex: options.messageIndex,
            responseIndex: options.responseIndex,
          });
        }
        if (node.parentNode !== messagesContainer) messagesContainer.appendChild(node);
        if (progressive) renderMarkdownProgressively(node, String(rawText || ""), node.dataset.rawHash);
        else if (options.deferEnhance) {
          node.dataset.renderedHash = node.dataset.rawHash;
          node.dataset.deferEnhance = "1";
          bindInlineCopyButtons(node);
          cleanupGeneratedImageNumberArtifacts(node);
          hydrateMessageMedia(node, { save: !options.skipSave });
        } else if (lazy) chatuiQueueLazyMessage(node, rawText, { force: options.forceLazy });
        else {
          node.dataset.renderedHash = node.dataset.rawHash;
          bindInlineCopyButtons(node);
          enhanceRenderedMarkdown(node, { autoRenderMermaid: true, forceMermaid: true, deferMermaid: true, allowResourceLoad: true });
          cleanupGeneratedImageNumberArtifacts(node);
          hydrateMessageMedia(node, { save: !options.skipSave });
          bindSentQuotePreviews(node);
          node.dataset.enhancedHash = node.dataset.rawHash;
        }
        syncWebPreviews(node, String(rawText || ""));
        chatuiRefreshVirtualizer();
        setMessageMetaText(node, options.metaText || "");
        if (node.querySelector("img.generated-thumb") && !options.deferEnhance) revealNodeAboveComposer(node);
        if (!options.noScroll && !options.deferSave) scrollToBottom(true);
        if (!options.skipSave && !options.deferSave) saveDisplayHistory();
        return node;
      }
    }

    return Object.freeze({ updateMessage, updateMessageContentLight, addMessage: addMessageProgressive, reconcileMessageActions, ensureMessageActions, getQuotedMessage, clearQuotedMessage, renderComposerQuote, selectQuotedMessage, resolveQuoteContextForNode, readQuoteContext, quoteContextJson, renderSentQuotePreview, withSentQuotePreview, jumpToQuotedMessage });
  }

  const api = Object.freeze({ createMessageWorkflow, reconcileCompletedMessageUi });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) {
    root.ChatUIAppMessageWorkflow = api;
  }
  if (root?.window) root.window.ChatUIAppMessageWorkflow = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
