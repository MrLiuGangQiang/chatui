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
  now: nowRef = typeof windowRef?.performance?.now === 'function'
    ? windowRef.performance.now.bind(windowRef.performance)
    : () => Date.now(),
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
  const currentTime = () => {
    const value = Number(nowRef?.());
    return Number.isFinite(value) ? value : 0;
  };
  const isMobileLayout = () => {
    if (typeof windowRef?.matchMedia === 'function') {
      return Boolean(windowRef.matchMedia('(max-width: 640px)')?.matches);
    }
    const width = Number(windowRef?.innerWidth || 0);
    return width > 0 && width <= 640;
  };
  let lastSignature = '';
  let scheduled = false;
  let frameId = 0;
  let observer = null;
  let touchSwipe = null;
  let activeTouch = null;
  let touchClickAt = -Infinity;
  let suppressTapUntil = -Infinity;
  let lastMobileTap = null;
  const SEND_TIP = '点击直接发送';
  const MOBILE_SEND_TIP = '单击展开，双击发送';
  const EDIT_TIP = '点击编辑任务';
  const MOBILE_DOUBLE_TAP_MS = 320;
  const SWIPE_DISTANCE_PX = 10;
  const SWIPE_SUPPRESS_MS = 400;

  function hide() {
    resetTouchSwipe();
    activeTouch = null;
    touchClickAt = -Infinity;
    suppressTapUntil = -Infinity;
    lastMobileTap = null;
    if (!container.hidden) container.hidden = true;
    if (lastSignature) {
      if (typeof container.replaceChildren === 'function') container.replaceChildren();
      else container.textContent = '';
      lastSignature = '';
    }
  }

  function collapseExpandedCards(except = null) {
    const cards = container.querySelectorAll?.('.follow-up-card.is-expanded') || [];
    for (const card of cards) {
      if (card !== except) card.classList?.remove?.('is-expanded');
    }
  }

  function toggleMobileExpansion(card) {
    const expanded = !card.classList?.contains?.('is-expanded');
    collapseExpandedCards(card);
    card.classList?.toggle?.('is-expanded', expanded);
  }

  function resetTouchSwipe() {
    touchSwipe = null;
    container.classList?.remove?.('is-touch-dragging');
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

  const FOLLOW_UP_ICON_PATHS = Object.freeze({
    lightbulb: [
      { d: 'M12 0.9v1.2M5.6 3.1l.8.8M18.4 3.1l-.8.8M1.8 9.4h1.3M20.9 9.4h1.3M5.7 15.2l.8-.8M18.3 15.2l-.8-.8', fill: 'none', stroke: 'currentColor', width: '1.35' },
      { d: 'M12 2.5C8.2 2.5 5.1 5.6 5.1 9.4c0 2.1.9 4 2.5 5.3.9.7 1.5 1.7 1.7 2.8h5.4c.2-1.1.8-2.1 1.7-2.8 1.6-1.3 2.5-3.2 2.5-5.3 0-3.8-3.1-6.9-6.9-6.9Z', fill: '#F6DB78', stroke: 'currentColor', width: '1.6' },
      { d: 'M9.8 4.4C7.5 5.7 6.1 7.4 6.1 9.4c0 1.9.8 3.6 2.2 4.8.8.7 1.5 1.5 1.9 2.5V13.6c-1.2-.8-2-2.1-2.1-3.7-.1-1.6.5-3.1 1.7-5.5Z', fill: '#D5BF60', stroke: 'none', width: '1' },
      { d: 'M14.5 5.2c1.3.5 2 1.6 1.8 2.9-.2 1.4-1.2 2.5-2.7 3-.9-.8-1.2-2-.8-3.4.4-1.1 1-1.9 1.7-2.5Z', fill: '#FFF8D8', stroke: 'none', width: '1', opacity: '0.95' },
      { d: 'M10 11.4c.5 1 1.2 1.3 2 .6.8.7 1.5.4 2-.6M12 12v4.2', fill: 'none', stroke: 'currentColor', width: '1.35' },
      { d: 'M9.2 17.7h5.6c.7 0 1.2.5 1.2 1.2v1a2.8 2.8 0 0 1-2.8 2.8h-2.4a2.8 2.8 0 0 1-2.8-2.8v-1c0-.7.5-1.2 1.2-1.2Z', fill: '#C0CAD5', stroke: 'currentColor', width: '1.45' },
      { d: 'M9.3 19.6h5.4M9.7 21.2h4.6', fill: 'none', stroke: 'currentColor', width: '1.05' },
      { d: 'M10.1 22.6a1.9 1.7 0 0 0 3.8 0Z', fill: '#94A3B5', stroke: 'currentColor', width: '1.15' },
    ],
    input: [
      { d: 'M6 4h8.2a2.4 2.4 0 0 1 2.4 2.4v9.4l-4.3 4.3H6A2.4 2.4 0 0 1 3.6 17.7V6.4A2.4 2.4 0 0 1 6 4Z', fill: '#B9DDFF', stroke: '#1677FF', width: '1.7' },
      { d: 'M12.5 19.8v-3.4a.7.7 0 0 1 .7-.7h3.3Z', fill: '#7EBEFF', stroke: '#1677FF', width: '1.35' },
      { d: 'M7 9h5M7 12h3.2', fill: 'none', stroke: '#1677FF', width: '1.8' },
      { d: 'M18.9 2.9a2.4 2.4 0 0 1 3.4 3.4L10.5 18.1 7.3 19.1l1-3.2L18.9 2.9Z', fill: '#7EBEFF', stroke: '#1677FF', width: '1.7' },
      { d: 'M18.1 3.7l3.1 3.1', fill: 'none', stroke: '#1677FF', width: '1.4' },
      { d: 'M9.7 17.2l1.8 1.8-2.9.8.5-2.8Z', fill: '#FFFFFF', stroke: 'none', width: '1' },
    ],
  });

  function followUpIcon(kind) {
    const icon = kind === 'input' ? 'input' : 'lightbulb';
    const svg = documentRef.createElementNS?.('http://www.w3.org/2000/svg', 'svg');
    if (!svg) {
      const fallback = documentRef.createElement('span');
      fallback.textContent = icon === 'input' ? '↓' : '💡';
      return fallback;
    }
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('data-icon', icon);
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    for (const spec of FOLLOW_UP_ICON_PATHS[icon]) {
      const path = documentRef.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('fill', spec.fill);
      path.setAttribute('stroke', spec.stroke);
      path.setAttribute('stroke-width', spec.width);
      if (spec.opacity !== undefined) path.setAttribute('opacity', spec.opacity);
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      path.setAttribute('d', spec.d);
      svg.appendChild(path);
    }
    return svg;
  }

  function updateTruncatedCards(cards = null) {
    const list = cards || container.querySelectorAll?.('.follow-up-card') || [];
    for (const card of list) {
      const label = card?.querySelector?.('.follow-up-card-text');
      if (!label) continue;
      card.classList?.remove?.('is-measuring');
      const collapsedHeight = Number(card.getBoundingClientRect?.().height || 0)
        || (windowRef?.matchMedia?.('(max-width: 640px)')?.matches ? 40 : 44);
      const truncated = Number(label.scrollWidth || 0) > Number(label.clientWidth || 0) + 1;
      card.style?.setProperty?.('--follow-up-card-collapsed-height', `${Math.round(collapsedHeight)}px`);
      if (truncated) {
        card.classList?.add?.('is-measuring');
        const expandedHeight = Number(card.getBoundingClientRect?.().height || 0);
        card.classList?.remove?.('is-measuring');
        if (expandedHeight > collapsedHeight) {
          card.style?.setProperty?.('--follow-up-card-expanded-height', `${Math.ceil(expandedHeight)}px`);
        } else {
          card.style?.removeProperty?.('--follow-up-card-expanded-height');
        }
      } else {
        card.style?.removeProperty?.('--follow-up-card-expanded-height');
      }
      card.classList?.toggle?.('is-truncated', truncated);
    }
  }

  function makeTip(className, text) {
    const tip = documentRef.createElement('span');
    tip.className = 'follow-up-card-tip ' + className;
    tip.textContent = text;
    tip.setAttribute('aria-hidden', 'true');
    return tip;
  }

  function render(suggestions) {
    const signature = suggestions.join('\u0001');
    if (signature === lastSignature && !container.hidden) return;
    resetTouchSwipe();
    activeTouch = null;
    touchClickAt = -Infinity;
    suppressTapUntil = -Infinity;
    lastMobileTap = null;
    const cards = [];
    const wrappers = suggestions.map(promptText => {
      const wrapper = documentRef.createElement('div');
      wrapper.className = 'follow-up-card-wrap';
      const card = documentRef.createElement('div');
      card.className = 'follow-up-card';
      card.dataset.followUpPrompt = promptText;
      const sendButton = documentRef.createElement('button');
      sendButton.type = 'button';
      sendButton.className = 'follow-up-card-main';
      sendButton.dataset.tooltip = SEND_TIP;
      sendButton.setAttribute('aria-label', '发送：' + promptText);
      const leading = documentRef.createElement('span');
      leading.className = 'follow-up-card-icon';
      leading.setAttribute('aria-hidden', 'true');
      leading.appendChild(followUpIcon('lightbulb'));
      const text = documentRef.createElement('span');
      text.className = 'follow-up-card-text';
      text.textContent = promptText;
      sendButton.appendChild(leading);
      sendButton.appendChild(text);
      const fillButton = documentRef.createElement('button');
      fillButton.type = 'button';
      fillButton.className = 'follow-up-card-arrow';
      fillButton.dataset.tooltip = EDIT_TIP;
      fillButton.setAttribute('aria-label', '填入输入框编辑：' + promptText);
      fillButton.appendChild(followUpIcon('input'));
      card.appendChild(sendButton);
      card.appendChild(fillButton);
      wrapper.appendChild(card);
      wrapper.appendChild(makeTip('follow-up-card-tip-send', SEND_TIP));
      wrapper.appendChild(makeTip('follow-up-card-tip-mobile-send', MOBILE_SEND_TIP));
      wrapper.appendChild(makeTip('follow-up-card-tip-edit', EDIT_TIP));
      cards.push(card);
      return wrapper;
    });
    if (typeof container.replaceChildren === 'function') container.replaceChildren(...wrappers);
    else {
      container.textContent = '';
      wrappers.forEach(wrapper => container.appendChild(wrapper));
    }
    lastSignature = signature;
    container.hidden = false;
    if (Number(container.scrollLeft || 0) !== 0) container.scrollLeft = 0;
    updateTruncatedCards(cards);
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

  function dispatchSubmit(promptText) {
    if (!composer || !promptText || typeof composer.dispatchEvent !== 'function' || !eventCtor) return false;
    const submitEvent = new eventCtor('submit', { bubbles: true, cancelable: true });
    submitEvent.__chatuiPromptOverride = promptText;
    composer.dispatchEvent(submitEvent);
    return true;
  }

  function sendSuggestion(promptText) {
    const text = String(promptText || '').trim();
    if (!text || isBusy() || hasDraft() || !prompt || !composer) return false;
    hide();
    const sent = dispatchSubmit(text);
    if (!sent) scheduleSync();
    return sent;
  }

  function fillSuggestionForEditing(promptText) {
    const text = String(promptText || '').trim();
    if (!text || isBusy() || hasDraft() || !prompt) return false;
    hide();
    prompt.value = text;
    if (typeof prompt.dispatchEvent === 'function' && eventCtor) {
      prompt.dispatchEvent(new eventCtor('input', { bubbles: true }));
    }
    try { prompt.focus?.({ preventScroll: true }); } catch { try { prompt.focus?.(); } catch {} }
    try { prompt.setSelectionRange?.(text.length, text.length); } catch {}
    return true;
  }

  function targetCard(target) {
    const card = target?.closest?.('.follow-up-card');
    return card && container.contains?.(card) ? card : null;
  }

  function clearTouchTips() {
    const wrappers = container.querySelectorAll?.('.is-touch-tip-send, .is-touch-tip-edit') || [];
    for (const wrapper of wrappers) wrapper.classList?.remove?.('is-touch-tip-send', 'is-touch-tip-edit');
  }

  function suppressTapAfterSwipe() {
    activeTouch = null;
    touchClickAt = -Infinity;
    suppressTapUntil = currentTime() + SWIPE_SUPPRESS_MS;
    lastMobileTap = null;
    collapseExpandedCards();
  }

  function readTouchPoint(event, preferChanged = false) {
    const primary = preferChanged ? event?.changedTouches : event?.touches;
    const fallback = preferChanged ? event?.touches : event?.changedTouches;
    const touch = primary?.[0] || fallback?.[0];
    if (!touch) return null;
    return { x: Number(touch.clientX || 0), y: Number(touch.clientY || 0) };
  }

  function mobileStripMaxScroll() {
    return Math.max(0, Number(container.scrollWidth || 0) - Number(container.clientWidth || 0));
  }

  function mobileSnapOffsets() {
    const maxScroll = mobileStripMaxScroll();
    const wrappers = Array.from(container.querySelectorAll?.('.follow-up-card-wrap') || []);
    if (!wrappers.length) return [0];
    const containerRect = container.getBoundingClientRect?.();
    const containerLeft = Number(containerRect?.left || 0);
    const scrollLeft = Number(container.scrollLeft || 0);
    const offsets = wrappers.map((wrapper, index) => {
      if (index === 0) return 0;
      const rect = wrapper.getBoundingClientRect?.();
      const left = Number(rect?.left || 0) - containerLeft + scrollLeft;
      return Math.max(0, Math.min(maxScroll, left));
    });
    offsets[offsets.length - 1] = maxScroll;
    return [...new Set(offsets.map(value => Math.round(value)))].sort((left, right) => left - right);
  }

  function nearestSnapIndex(offsets, value) {
    let bestIndex = 0;
    let bestDistance = Infinity;
    for (let index = 0; index < offsets.length; index += 1) {
      const distance = Math.abs(Number(offsets[index] || 0) - Number(value || 0));
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = index;
      }
    }
    return bestIndex;
  }

  function scrollMobileStripTo(target) {
    const left = Math.max(0, Math.min(mobileStripMaxScroll(), Number(target || 0)));
    container.classList?.remove?.('is-touch-dragging');
    if (typeof container.scrollTo === 'function') {
      try {
        const reducedMotion = Boolean(windowRef?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
        container.scrollTo({ left, top: 0, behavior: reducedMotion ? 'auto' : 'smooth' });
        return;
      } catch {}
    }
    container.scrollLeft = left;
  }

  function snapMobileStrip(state, direction = 0) {
    if (!state) return;
    const offsets = state.snapOffsets?.length ? state.snapOffsets : [0];
    const startIndex = nearestSnapIndex(offsets, state.startScrollLeft);
    const targetIndex = direction
      ? Math.max(0, Math.min(offsets.length - 1, startIndex + direction))
      : nearestSnapIndex(offsets, Number(container.scrollLeft || 0));
    scrollMobileStripTo(offsets[targetIndex]);
  }

  function handleTouchStart(event) {
    if (!isMobileLayout()) return;
    resetTouchSwipe();
    if (Number(event?.touches?.length || 0) > 1) return;
    const card = targetCard(event?.target);
    const point = readTouchPoint(event);
    const maxScroll = mobileStripMaxScroll();
    if (!card || !point || !(maxScroll > 0)) return;
    touchSwipe = {
      startX: point.x,
      startY: point.y,
      lastX: point.x,
      lastTime: currentTime(),
      startScrollLeft: Math.max(0, Math.min(maxScroll, Number(container.scrollLeft || 0))),
      maxScroll,
      snapOffsets: mobileSnapOffsets(),
      locked: false,
      velocity: 0,
    };
  }

  function handleTouchMove(event) {
    if (!touchSwipe) return;
    if (Number(event?.touches?.length || 0) > 1) {
      resetTouchSwipe();
      return;
    }
    const point = readTouchPoint(event);
    if (!point) return;
    const dx = point.x - touchSwipe.startX;
    const dy = point.y - touchSwipe.startY;
    if (!touchSwipe.locked) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_DISTANCE_PX) return;
      if (Math.abs(dx) <= Math.abs(dy)) {
        resetTouchSwipe();
        return;
      }
      touchSwipe.locked = true;
      container.classList?.add?.('is-touch-dragging');
      suppressTapAfterSwipe();
    }
    event.preventDefault?.();
    const time = currentTime();
    const elapsed = time - touchSwipe.lastTime;
    if (elapsed > 0) touchSwipe.velocity = (point.x - touchSwipe.lastX) / elapsed;
    touchSwipe.lastX = point.x;
    touchSwipe.lastTime = time;
    const nextLeft = Math.max(0, Math.min(touchSwipe.maxScroll, touchSwipe.startScrollLeft - dx));
    if (Number(container.scrollLeft || 0) !== nextLeft) container.scrollLeft = nextLeft;
  }

  function handleTouchEnd(event) {
    if (!touchSwipe) return;
    const state = touchSwipe;
    resetTouchSwipe();
    if (!state.locked) return;
    event.preventDefault?.();
    const point = readTouchPoint(event, true) || { x: state.lastX, y: state.startY };
    const dx = point.x - state.startX;
    let direction = 0;
    if (Math.abs(state.velocity) >= 0.18) direction = state.velocity < 0 ? 1 : -1;
    else if (dx <= -32) direction = 1;
    else if (dx >= 32) direction = -1;
    snapMobileStrip(state, direction);
    suppressTapAfterSwipe();
  }

  function handleTouchCancel() {
    if (!touchSwipe) return;
    const state = touchSwipe;
    resetTouchSwipe();
    if (!state.locked) return;
    snapMobileStrip(state, 0);
    suppressTapAfterSwipe();
  }

  function handlePointerStart(event) {
    if (event?.pointerType === 'mouse') return;
    const card = targetCard(event?.target);
    if (!card) return;
    touchClickAt = currentTime();
    activeTouch = {
      pointerId: event?.pointerId,
      x: Number(event?.clientX || 0),
      y: Number(event?.clientY || 0),
    };
    const target = event?.target?.closest?.('.follow-up-card-main, .follow-up-card-arrow');
    if (!target) return;
    const wrapper = target.closest?.('.follow-up-card-wrap');
    if (!wrapper) return;
    wrapper.classList?.remove?.('is-touch-tip-send', 'is-touch-tip-edit');
    wrapper.classList?.add?.(target.classList?.contains?.('follow-up-card-arrow') ? 'is-touch-tip-edit' : 'is-touch-tip-send');
  }

  function pointerMovedBeyondThreshold(event, point) {
    if (!point) return false;
    const clientX = Number(event?.clientX);
    const clientY = Number(event?.clientY);
    if (!Number.isFinite(clientX) && !Number.isFinite(clientY)) return false;
    const dx = (Number.isFinite(clientX) ? clientX : point.x) - point.x;
    const dy = (Number.isFinite(clientY) ? clientY : point.y) - point.y;
    return Math.abs(dx) >= SWIPE_DISTANCE_PX || Math.abs(dy) >= SWIPE_DISTANCE_PX;
  }

  function handlePointerMove(event) {
    if (!activeTouch) return;
    if (activeTouch.pointerId !== undefined && event?.pointerId !== undefined && activeTouch.pointerId !== event.pointerId) return;
    if (pointerMovedBeyondThreshold(event, activeTouch)) suppressTapAfterSwipe();
  }

  function handlePointerEnd(event) {
    if (activeTouch && activeTouch.pointerId !== undefined && event?.pointerId !== undefined && activeTouch.pointerId !== event.pointerId) return;
    if (activeTouch && (event?.type === 'pointercancel' || pointerMovedBeyondThreshold(event, activeTouch))) {
      suppressTapAfterSwipe();
    } else {
      activeTouch = null;
    }
    clearTouchTips();
  }

  function handleScroll() {
    if (!isMobileLayout()) return;
    lastMobileTap = null;
    collapseExpandedCards();
  }

  const handleClick = event => {
    const card = targetCard(event?.target);
    if (!card) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    const clickTime = currentTime();
    if (clickTime <= suppressTapUntil) return;
    const recentTouch = clickTime - touchClickAt >= 0 && clickTime - touchClickAt <= 800;
    if (recentTouch) touchClickAt = -Infinity;
    const fillButton = event?.target?.closest?.('.follow-up-card-arrow');
    if (fillButton && card.contains?.(fillButton)) {
      fillSuggestionForEditing(card.dataset?.followUpPrompt || '');
      return;
    }
    if (isMobileLayout() && (Number(event?.detail || 0) > 0 || recentTouch)) {
      const previousTap = lastMobileTap;
      if (previousTap && previousTap.card === card
        && clickTime - previousTap.at >= 0 && clickTime - previousTap.at <= MOBILE_DOUBLE_TAP_MS) {
        lastMobileTap = null;
        sendSuggestion(card.dataset?.followUpPrompt || '');
        return;
      }
      lastMobileTap = { card, at: clickTime };
      toggleMobileExpansion(card);
      return;
    }
    lastMobileTap = null;
    sendSuggestion(card.dataset?.followUpPrompt || '');
  };
  const handleInput = () => scheduleSync();
  const handleSubmit = () => hide();

  container.addEventListener?.('click', handleClick);
  container.addEventListener?.('touchstart', handleTouchStart, { passive: true });
  container.addEventListener?.('touchmove', handleTouchMove, { passive: false });
  container.addEventListener?.('touchend', handleTouchEnd, { passive: false });
  container.addEventListener?.('touchcancel', handleTouchCancel, { passive: true });
  container.addEventListener?.('pointerdown', handlePointerStart);
  container.addEventListener?.('scroll', handleScroll);
  documentRef.addEventListener?.('pointermove', handlePointerMove);
  documentRef.addEventListener?.('pointerup', handlePointerEnd);
  documentRef.addEventListener?.('pointercancel', handlePointerEnd);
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
      clearTouchTips();
      resetTouchSwipe();
      container.removeEventListener?.('click', handleClick);
      container.removeEventListener?.('touchstart', handleTouchStart);
      container.removeEventListener?.('touchmove', handleTouchMove);
      container.removeEventListener?.('touchend', handleTouchEnd);
      container.removeEventListener?.('touchcancel', handleTouchCancel);
      container.removeEventListener?.('pointerdown', handlePointerStart);
      container.removeEventListener?.('scroll', handleScroll);
      documentRef.removeEventListener?.('pointermove', handlePointerMove);
      documentRef.removeEventListener?.('pointerup', handlePointerEnd);
      documentRef.removeEventListener?.('pointercancel', handlePointerEnd);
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
