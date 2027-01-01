(function initChatUIMessageActions(root) {
  'use strict';

function copySuccessState(successIconSvg, previousHtml) {
  return { className: 'copied', html: successIconSvg, restoreHtml: previousHtml, timeoutMs: 2000 };
}

function normalizeRenderedCopyText(text = '') {
  const normalized = String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
  const lines = normalized.split('\n');
  const nonEmpty = lines.filter(line => line.trim()).length;
  const blank = lines.length - nonEmpty;
  const mostlyInterleavedBlanks = nonEmpty >= 2 && blank >= nonEmpty - 1 && lines.every((line, index) => line.trim() || index % 2 === 1);
  return mostlyInterleavedBlanks ? lines.filter(line => line.trim()).join('\n') : normalized.replace(/\n{2,}/g, '\n');
}

const BLOCK_TAGS = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DIV', 'DL', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TR', 'UL']);

function normalizeVisibleLines(text = '') {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t]+$/g, ''))
    .filter(line => line.trim())
    .join('\n')
    .trim();
}

function visibleTextFromNode(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.nodeValue || '';
  if (node.nodeType !== 1) return '';
  if (node.dataset?.copyExclude === '1') return '';
  const tag = node.tagName || '';
  if (tag === 'BR') return '\n';
  if (tag === 'IMG') return node.alt || '';
  if (tag === 'PRE') return normalizeVisibleLines(node.innerText || node.textContent || '');
  const text = Array.from(node.childNodes || []).map(visibleTextFromNode).join('');
  return BLOCK_TAGS.has(tag) ? `\n${text.trim()}\n` : text;
}

function visibleCopyTextFromElement(element) {
  return normalizeVisibleLines(visibleTextFromNode(element));
}

function messageCopyText(rawText = '', renderedText = '', element = null) {
  const visible = visibleCopyTextFromElement(element);
  const rendered = visible || normalizeRenderedCopyText(renderedText);
  return rendered || String(rawText || '').trim();
}

async function copyText(text, clipboard, documentRef) {
  const fallbackCopy = () => {
    if (!documentRef?.body) return false;
    const textarea = documentRef.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'readonly');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.top = '0';
    documentRef.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    let copied = false;
    try { copied = !!documentRef.execCommand?.('copy'); }
    finally { textarea.remove(); }
    return copied;
  };

  // Prefer the synchronous legacy path while the trusted click still has user activation.
  // Some Chromium/profile combinations leave navigator.clipboard.writeText() pending
  // instead of rejecting; awaiting it first makes the UI look like the button did nothing.
  if (fallbackCopy()) return true;

  try {
    if (clipboard?.writeText) {
      await Promise.race([
        clipboard.writeText(text),
        new Promise((_, reject) => setTimeout(() => reject(new Error('clipboard write timeout')), 350)),
      ]);
      return true;
    }
  } catch (err) {
    // Headless/HTTP contexts may reject clipboard writes even after a user-like click.
  }
  return fallbackCopy();
}

function followUpNormalizer() {
  const contract = root?.[Symbol.for('chatui.module-registry.v1')]?.get?.('agentContract');
  if (typeof contract?.normalizeFollowUpSuggestions === 'function') return contract.normalizeFollowUpSuggestions;
  if (typeof require === 'function') {
    try {
      const required = require('../../shared/agent-contract');
      if (typeof required?.normalizeFollowUpSuggestions === 'function') return required.normalizeFollowUpSuggestions;
    } catch {}
  }
  return null;
}

function nodeFollowUpSuggestions(node) {
  if (!node) return [];
  if (Array.isArray(node.__chatuiFollowUpSuggestions)) return node.__chatuiFollowUpSuggestions;
  const raw = node.dataset?.followUpSuggestions;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const followUpControllers = typeof WeakMap === 'function' ? new WeakMap() : null;

function createFollowUpActionsController({
  document: documentRef = root?.document,
  window: windowRef = root?.window || root,
  container = documentRef?.getElementById?.('followUpSuggestions'),
  messages = documentRef?.getElementById?.('messages'),
  prompt = documentRef?.getElementById?.('prompt'),
  composer = documentRef?.getElementById?.('composer'),
  sendButton = documentRef?.getElementById?.('sendBtn'),
  attachmentBar = documentRef?.getElementById?.('attachmentBar'),
  uploadProgress = documentRef?.getElementById?.('uploadProgress'),
  quoteBar = documentRef?.getElementById?.('quoteBar'),
  MutationObserver: MutationObserverRef = windowRef?.MutationObserver || root?.MutationObserver,
  requestAnimationFrame: requestAnimationFrameRef = windowRef?.requestAnimationFrame,
  cancelAnimationFrame: cancelAnimationFrameRef = windowRef?.cancelAnimationFrame,
  Event: EventCtor = windowRef?.Event || root?.Event,
} = {}) {
  const normalize = followUpNormalizer();
  if (!documentRef || !container || !messages || !normalize) return null;
  const requestFrame = typeof requestAnimationFrameRef === 'function'
    ? requestAnimationFrameRef.bind(windowRef)
    : callback => setTimeout(callback, 50);
  const cancelFrame = typeof cancelAnimationFrameRef === 'function'
    ? cancelAnimationFrameRef.bind(windowRef)
    : id => clearTimeout(id);
  const eventCtor = EventCtor || root?.Event;
  let lastSignature = '';
  let scheduled = false;
  let frameId = 0;
  let observer = null;

  function hide() {
    if (!container.hidden) container.hidden = true;
    if (lastSignature) {
      if (typeof container.replaceChildren === 'function') container.replaceChildren();
      else container.textContent = '';
      lastSignature = '';
    }
  }

  function hasDraft() {
    if (String(prompt?.value || '').trim()) return true;
    if (Number(attachmentBar?.childElementCount || attachmentBar?.children?.length || 0) > 0) return true;
    if (String(uploadProgress?.textContent || '').trim()) return true;
    return Boolean(quoteBar && quoteBar.hidden === false);
  }

  function isBusy() {
    return Boolean(sendButton?.classList?.contains?.('stop-mode'));
  }

  function isPendingAssistant(node) {
    if (!node) return true;
    if (node.dataset?.streaming === '1'
      || node.dataset?.actionsState === 'pending'
      || node.dataset?.persist === '0'
      || node.dataset?.pendingFeedback === '1'
      || node.dataset?.pending === '1') return true;
    return Boolean(node.querySelector?.('.pending-feedback, .pending-orb'));
  }

  function lastAssistantSuggestions() {
    const nodes = messages.querySelectorAll?.('.message') || [];
    const last = nodes[nodes.length - 1];
    if (!last?.classList?.contains?.('assistant') || isPendingAssistant(last)) return [];
    return normalize(nodeFollowUpSuggestions(last));
  }

  function followUpIcon(kind) {
    const svg = documentRef.createElementNS?.('http://www.w3.org/2000/svg', 'svg');
    if (!svg) {
      const fallback = documentRef.createElement('span');
      fallback.textContent = kind === 'send' ? '→' : '✦';
      return fallback;
    }
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const path = documentRef.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.8');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    path.setAttribute('d', kind === 'send'
      ? 'M3.8 11.2 20 4l-4.6 16-3.4-6.4L3.8 11.2Zm8.2 2.4L20 4'
      : 'M11 3.8c.5 3.1 2.1 4.7 5.2 5.2-3.1.5-4.7 2.1-5.2 5.2-.5-3.1-2.1-4.7-5.2-5.2 3.1-.5 4.7-2.1 5.2-5.2Zm6.2 8.1c.3 1.5 1.1 2.3 2.6 2.6-1.5.3-2.3 1.1-2.6 2.6-.3-1.5-1.1-2.3-2.6-2.6 1.5-.3 2.3-1.1 2.6-2.6Z');
    svg.appendChild(path);
    return svg;
  }

  function updateTruncatedCards(buttons = null) {
    const list = buttons || container.querySelectorAll?.('.follow-up-card') || [];
    for (const button of list) {
      const label = button?.querySelector?.('.follow-up-card-text');
      if (!label) continue;
      button.classList?.remove?.('is-measuring');
      const collapsedHeight = Number(button.getBoundingClientRect?.().height || 0)
        || (windowRef?.matchMedia?.('(max-width: 640px)')?.matches ? 40 : 44);
      const truncated = Number(label.scrollWidth || 0) > Number(label.clientWidth || 0) + 1;
      button.style?.setProperty?.('--follow-up-card-collapsed-height', `${Math.round(collapsedHeight)}px`);
      if (truncated) {
        button.classList?.add?.('is-measuring');
        const expandedHeight = Number(button.getBoundingClientRect?.().height || 0);
        button.classList?.remove?.('is-measuring');
        if (expandedHeight > collapsedHeight) {
          button.style?.setProperty?.('--follow-up-card-expanded-height', `${Math.ceil(expandedHeight)}px`);
        } else {
          button.style?.removeProperty?.('--follow-up-card-expanded-height');
        }
      } else {
        button.style?.removeProperty?.('--follow-up-card-expanded-height');
      }
      button.classList?.toggle?.('is-truncated', truncated);
    }
  }

  function render(suggestions) {
    const signature = suggestions.join('\u0001');
    if (signature === lastSignature && !container.hidden) return;
    const buttons = suggestions.map(promptText => {
      const button = documentRef.createElement('button');
      button.type = 'button';
      button.className = 'follow-up-card';
      button.dataset.followUpPrompt = promptText;
      button.setAttribute('aria-label', '发送：' + promptText);
      const leading = documentRef.createElement('span');
      leading.className = 'follow-up-card-icon';
      leading.setAttribute('aria-hidden', 'true');
      leading.appendChild(followUpIcon('spark'));
      const text = documentRef.createElement('span');
      text.className = 'follow-up-card-text';
      text.textContent = promptText;
      const arrow = documentRef.createElement('span');
      arrow.className = 'follow-up-card-arrow';
      arrow.setAttribute('aria-hidden', 'true');
      arrow.appendChild(followUpIcon('send'));
      button.appendChild(leading);
      button.appendChild(text);
      button.appendChild(arrow);
      return button;
    });
    if (typeof container.replaceChildren === 'function') container.replaceChildren(...buttons);
    else {
      container.textContent = '';
      buttons.forEach(button => container.appendChild(button));
    }
    lastSignature = signature;
    container.style?.setProperty?.('--follow-up-count', String(suggestions.length || 1));
    container.hidden = false;
    updateTruncatedCards(buttons);
  }

  function sync() {
    scheduled = false;
    if (isBusy() || hasDraft()) {
      hide();
      return;
    }
    const suggestions = lastAssistantSuggestions();
    if (!suggestions.length) {
      hide();
      return;
    }
    render(suggestions);
  }

  function scheduleSync() {
    if (scheduled) return;
    scheduled = true;
    frameId = requestFrame(() => {
      frameId = 0;
      sync();
    });
  }

  function dispatchSubmit() {
    if (!composer) return false;
    if (typeof composer.requestSubmit === 'function') {
      try {
        composer.requestSubmit();
        return true;
      } catch {
        return false;
      }
    }
    if (typeof composer.dispatchEvent === 'function' && eventCtor) {
      composer.dispatchEvent(new eventCtor('submit', { bubbles: true, cancelable: true }));
      return true;
    }
    return false;
  }

  function sendSuggestion(promptText) {
    const text = String(promptText || '').trim();
    if (!text || isBusy() || hasDraft() || !prompt || !composer) return false;
    hide();
    prompt.value = text;
    if (typeof prompt.dispatchEvent === 'function' && eventCtor) {
      prompt.dispatchEvent(new eventCtor('input', { bubbles: true }));
    }
    const sent = dispatchSubmit();
    if (!sent) scheduleSync();
    return sent;
  }

  const handleClick = event => {
    const button = event?.target?.closest?.('.follow-up-card');
    if (!button || !container.contains?.(button)) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    sendSuggestion(button.dataset?.followUpPrompt || '');
  };
  const handleInput = () => scheduleSync();
  const handleSubmit = () => hide();

  container.addEventListener?.('click', handleClick);
  prompt?.addEventListener?.('input', handleInput);
  composer?.addEventListener?.('submit', handleSubmit);
  if (typeof MutationObserverRef === 'function') {
    try {
      observer = new MutationObserverRef(scheduleSync);
      observer.observe(messages, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'data-streaming', 'data-actions-state', 'data-persist', 'data-pending-feedback', 'data-pending', 'data-follow-up-suggestions'],
      });
      if (sendButton) observer.observe(sendButton, { attributes: true, attributeFilter: ['class'] });
      [attachmentBar, uploadProgress, quoteBar].filter(Boolean).forEach(node => {
        observer.observe(node, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
      });
    } catch {
      observer = null;
    }
  }

  sync();
  const controller = Object.freeze({
    sync,
    scheduleSync,
    hide,
    dispose() {
      observer?.disconnect?.();
      observer = null;
      scheduled = false;
      if (frameId) cancelFrame?.(frameId);
      frameId = 0;
      container.removeEventListener?.('click', handleClick);
      prompt?.removeEventListener?.('input', handleInput);
      composer?.removeEventListener?.('submit', handleSubmit);
      if (followUpControllers?.get?.(container) === controller) followUpControllers.delete(container);
    },
  });
  return controller;
}

function bindFollowUpSuggestions(options = {}) {
  const documentRef = options.document || (typeof document !== 'undefined' ? document : null);
  const container = options.container || documentRef?.getElementById?.('followUpSuggestions');
  if (!container) return null;
  const existing = followUpControllers?.get?.(container);
  if (existing && !options.force) return existing;
  existing?.dispose?.();
  const controller = createFollowUpActionsController({ ...options, document: documentRef, container });
  if (controller) followUpControllers?.set?.(container, controller);
  return controller;
}

const api = Object.freeze({ copySuccessState, copyText, normalizeRenderedCopyText, visibleCopyTextFromElement, messageCopyText, createFollowUpActionsController, bindFollowUpSuggestions });

if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (root) root.ChatUIMessageActions = api;
if (root?.window) root.window.ChatUIMessageActions = api;
let autoBoundFollowUps = null;
function autoBindFollowUpSuggestions() {
  if (autoBoundFollowUps) return autoBoundFollowUps;
  if (typeof document === 'undefined' || !document.getElementById?.('followUpSuggestions')) return null;
  autoBoundFollowUps = bindFollowUpSuggestions({ document, window: root?.window || root });
  return autoBoundFollowUps;
}
if (typeof document !== 'undefined' && document.getElementById?.('followUpSuggestions')) {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', autoBindFollowUpSuggestions, { once: true });
  else autoBindFollowUpSuggestions();
}
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
