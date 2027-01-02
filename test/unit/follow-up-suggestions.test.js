'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const contract = require('../../shared/agent-contract');
const messageActions = require('../../client/ui/message-actions');

const ROOT = path.join(__dirname, '..', '..');
const SUGGESTIONS = [
  '查一下任务 dive:u23-t848a69f12491 的结果',
  '分析当前任务的失败原因',
  '列出下一步需要确认的配置',
  '继续检查问题',
];

function createControllerFixture({ mobile = false } = {}) {
  const dom = new JSDOM(`<!doctype html>
    <html><body>
      <main id="messages"></main>
      <form id="composer">
        <div id="followUpSuggestions" hidden></div>
        <div class="input-stack">
          <div id="uploadProgress"></div>
          <div id="attachmentBar"></div>
          <div id="quoteBar" hidden></div>
          <textarea id="prompt"></textarea>
          <button id="sendBtn" type="submit"></button>
        </div>
      </form>
    </body></html>`);
  const { window } = dom;
  const document = window.document;
  const messages = document.getElementById('messages');
  const container = document.getElementById('followUpSuggestions');
  const composer = document.getElementById('composer');
  const prompt = document.getElementById('prompt');
  const sendButton = document.getElementById('sendBtn');
  const attachmentBar = document.getElementById('attachmentBar');
  const uploadProgress = document.getElementById('uploadProgress');
  const quoteBar = document.getElementById('quoteBar');
  let inputEvents = 0;
  let submitCalls = 0;
  let lastSubmitEvent = null;
  let currentTime = 1000;
  window.matchMedia = query => ({
    matches: mobile && query === '(max-width: 640px)',
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return false; },
  });

  prompt.addEventListener('input', () => { inputEvents += 1; });
  composer.addEventListener('submit', event => {
    submitCalls += 1;
    lastSubmitEvent = event;
  });
  const controller = messageActions.createFollowUpActionsController({
    document,
    window,
    container,
    messages,
    prompt,
    composer,
    sendButton,
    attachmentBar,
    uploadProgress,
    quoteBar,
    MutationObserver: window.MutationObserver,
    requestAnimationFrame: callback => { callback(); return 0; },
    cancelAnimationFrame: () => {},
    Event: window.Event,
    now: () => currentTime,
  });
  assert.ok(controller, 'controller should bind when its DOM and contract are available');

  return {
    dom,
    window,
    document,
    messages,
    container,
    composer,
    prompt,
    sendButton,
    attachmentBar,
    uploadProgress,
    quoteBar,
    controller,
    advanceTime(ms) {
      currentTime += Number(ms || 0);
    },
    counts: () => ({ inputEvents, submitCalls }),
    lastSubmitEvent: () => lastSubmitEvent,
    dispose() {
      controller.dispose();
      window.close();
    },
  };
}

function setAssistantMessage(fixture, options = {}) {
  const {
    text = '助手回复正文',
    state = 'ready',
    streaming = false,
    persist = '',
    pendingFeedback = false,
    pendingOrb = false,
    suggestions = null,
    datasetOnly = false,
  } = options;
  fixture.messages.replaceChildren();
  const node = fixture.document.createElement('article');
  node.className = 'message assistant';
  if (state) node.dataset.actionsState = state;
  if (streaming) node.dataset.streaming = '1';
  if (persist) node.dataset.persist = persist;
  if (pendingFeedback) node.dataset.pendingFeedback = '1';
  if (pendingOrb) {
    const orb = fixture.document.createElement('div');
    orb.className = 'pending-orb';
    node.appendChild(orb);
  }
  if (text !== null) node.dataset.rawText = text;
  if (Array.isArray(suggestions)) {
    if (datasetOnly) node.dataset.followUpSuggestions = JSON.stringify(suggestions);
    else node.__chatuiFollowUpSuggestions = suggestions.slice();
  }
  fixture.messages.appendChild(node);
  return node;
}

function mockFollowUpTextMetrics(fixture, { truncated = true, collapsedHeight = 44, expandedHeight = 62 } = {}) {
  const prototype = fixture.window.HTMLElement.prototype;
  Object.defineProperty(prototype, 'clientWidth', { configurable: true, get: () => (truncated ? 120 : 220) });
  Object.defineProperty(prototype, 'scrollWidth', { configurable: true, get: () => 220 });
  Object.defineProperty(prototype, 'getBoundingClientRect', {
    configurable: true,
    value() {
      const height = this.classList?.contains?.('is-measuring') ? expandedHeight : collapsedHeight;
      return { left: 0, top: 0, right: 300, bottom: height, width: 300, height };
    },
  });
}

function testFollowUpContractNormalizesRankedSuggestionsToMaxThree() {
  assert.strictEqual(contract.AGENT_FOLLOW_UP_SUGGESTIONS_MAX, 3);
  assert.strictEqual(contract.AGENT_FOLLOW_UP_SUGGESTION_TARGET_CHARS, 80);
  const longSuggestion = '请继续核对当前任务中段的完整处理结果并确认下一步操作：' + 'dive:u23-t848a69f12491-'.repeat(5);
  assert.ok(longSuggestion.length > 80);
  const normalized = contract.normalizeFollowUpSuggestions([
    '  最相关  ',
    '次相关',
    '最相关',
    '',
    longSuggestion,
    '第三相关',
    '第四相关',
  ]);
  assert.deepStrictEqual(normalized, ['最相关', '次相关', longSuggestion],
    'prompt-guided length must not silently drop a relevant suggestion');
}

function testFollowUpControllerRendersOnlyLlmSuggestionsInOrder() {
  const fixture = createControllerFixture();
  try {
    setAssistantMessage(fixture, {
      text: '后续可以直接对我说「查一下任务 dive:u23-t848a69f12491 的结果」。',
      suggestions: [...SUGGESTIONS, SUGGESTIONS[0]],
    });
    fixture.controller.sync();
    assert.strictEqual(fixture.container.hidden, false);
    const cards = [...fixture.container.querySelectorAll('.follow-up-card')];
    assert.deepStrictEqual(
      cards.map(card => card.dataset.followUpPrompt),
      SUGGESTIONS.slice(0, 3),
      'cards must preserve the LLM relevance order and cap at three',
    );
    assert.ok(cards.every(card => card.querySelector('.follow-up-card-main')?.type === 'button'));
    assert.ok(cards.every(card => card.querySelector('.follow-up-card-arrow')?.type === 'button'));
    assert.strictEqual(cards[0].querySelector('.follow-up-card-text').textContent, SUGGESTIONS[0]);
    assert.strictEqual(cards[0].querySelector('.follow-up-card-icon svg').getAttribute('data-icon'), 'lightbulb');
    assert.ok(cards[0].querySelectorAll('.follow-up-card-icon svg path').length >= 3);
    assert.strictEqual(cards[0].querySelector('.follow-up-card-arrow svg').getAttribute('data-icon'), 'input');
    assert.ok(cards[0].querySelectorAll('.follow-up-card-arrow svg path').length >= 2);
    assert.ok(cards.every(card => !card.hasAttribute('title') && !card.querySelector('[title]')),
      'cards must expand in place instead of relying on native title bubbles');
    assert.strictEqual(fixture.document.getElementById('followUpTooltip'), null,
      'quick card tips must stay scoped to each card instead of a floating overlay');
    assert.ok(cards.every(card => card.parentElement?.classList.contains('follow-up-card-wrap')),
      'each card needs an unclipped wrapper for its hover tips');
    const firstWrapper = cards[0].parentElement;
    assert.strictEqual(cards[0].querySelector('.follow-up-card-main').dataset.tooltip, '点击直接发送');
    assert.strictEqual(cards[0].querySelector('.follow-up-card-arrow').dataset.tooltip, '点击编辑任务');
    const sendTip = firstWrapper.querySelector('.follow-up-card-tip-send');
    const editTip = firstWrapper.querySelector('.follow-up-card-tip-edit');
    assert.strictEqual(firstWrapper.querySelector('.follow-up-card-tip-mobile-send'), null,
      'mobile task cards must not render a dedicated tip element');
    assert.strictEqual(sendTip?.textContent, '点击直接发送');
    assert.strictEqual(editTip?.textContent, '点击编辑任务');
    assert.strictEqual(sendTip?.getAttribute('aria-hidden'), 'true');
    assert.strictEqual(editTip?.getAttribute('aria-hidden'), 'true');
    assert.strictEqual(cards[0].querySelector('.follow-up-card-main').getAttribute('aria-label'), '发送：' + SUGGESTIONS[0]);
    assert.strictEqual(cards[0].querySelector('.follow-up-card-arrow').getAttribute('aria-label'), '填入输入框编辑：' + SUGGESTIONS[0]);

    setAssistantMessage(fixture, { text: '后续可以直接对我说「查一下任务 dive:u23-t848a69f12491 的结果」。' });
    fixture.controller.sync();
    assert.strictEqual(fixture.container.hidden, true,
      'quoted text without LLM-generated suggestions must never produce cards');

    setAssistantMessage(fixture, { suggestions: SUGGESTIONS.slice(0, 2), datasetOnly: true });
    fixture.controller.sync();
    assert.deepStrictEqual(
      [...fixture.container.querySelectorAll('.follow-up-card')].map(card => card.dataset.followUpPrompt),
      SUGGESTIONS.slice(0, 2),
      'restored DOM suggestions may be read from the dataset fallback',
    );

    setAssistantMessage(fixture, { suggestions: SUGGESTIONS, streaming: true, state: 'pending', persist: '0' });
    fixture.controller.sync();
    assert.strictEqual(fixture.container.hidden, true, 'streaming output must not show cards');

    setAssistantMessage(fixture, { suggestions: SUGGESTIONS, state: 'pending' });
    fixture.controller.sync();
    assert.strictEqual(fixture.container.hidden, true, 'pending messages must not show cards');

    setAssistantMessage(fixture, { suggestions: SUGGESTIONS, pendingFeedback: true });
    fixture.controller.sync();
    assert.strictEqual(fixture.container.hidden, true, 'pending feedback must not show cards');

    setAssistantMessage(fixture, { suggestions: SUGGESTIONS });
    fixture.controller.sync();
    const user = fixture.document.createElement('article');
    user.className = 'message user';
    fixture.messages.appendChild(user);
    fixture.controller.sync();
    assert.strictEqual(fixture.container.hidden, true, 'only the last message may drive cards');
    user.remove();
    fixture.controller.sync();
    assert.strictEqual(fixture.container.hidden, false, 'removing the trailing user message restores cards');
  } finally {
    fixture.dispose();
  }
}

function testFollowUpCardClickReusesComposerSubmitFlow() {
  const fixture = createControllerFixture();
  try {
    setAssistantMessage(fixture, { suggestions: [SUGGESTIONS[0]] });
    fixture.controller.sync();
    const card = fixture.container.querySelector('.follow-up-card');
    assert.ok(card);
    card.querySelector('.follow-up-card-main').click();

    assert.strictEqual(fixture.prompt.value, '',
      'direct send must not stage the suggestion in the composer');
    assert.deepStrictEqual(fixture.counts(), { inputEvents: 0, submitCalls: 1 });
    assert.strictEqual(fixture.lastSubmitEvent().__chatuiPromptOverride, SUGGESTIONS[0],
      'the submit event must carry the suggestion as a direct prompt override');
    assert.strictEqual(fixture.container.hidden, true);
    assert.strictEqual(fixture.container.childElementCount, 0);
  } finally {
    fixture.dispose();
  }
}

function testFollowUpCardEditButtonFillsPromptWithoutSubmitting() {
  const fixture = createControllerFixture();
  try {
    setAssistantMessage(fixture, { suggestions: [SUGGESTIONS[0]] });
    fixture.controller.sync();
    const card = fixture.container.querySelector('.follow-up-card');
    assert.ok(card);
    const editButton = card.querySelector('.follow-up-card-arrow');
    assert.ok(editButton);
    editButton.click();

    assert.strictEqual(fixture.prompt.value, SUGGESTIONS[0]);
    assert.deepStrictEqual(fixture.counts(), { inputEvents: 1, submitCalls: 0 },
      'the card action must fill the composer without sending the message');
    assert.strictEqual(fixture.container.hidden, true);
    assert.strictEqual(fixture.container.childElementCount, 0);
    assert.strictEqual(fixture.document.activeElement, fixture.prompt);
    assert.strictEqual(fixture.prompt.selectionStart, SUGGESTIONS[0].length);
    assert.strictEqual(fixture.prompt.selectionEnd, SUGGESTIONS[0].length);
  } finally {
    fixture.dispose();
  }
}

function testFollowUpControllerProtectsDraftsAndBusyState() {
  const fixture = createControllerFixture();
  try {
    setAssistantMessage(fixture, { suggestions: [SUGGESTIONS[0]] });
    fixture.controller.sync();
    const firstCard = fixture.container.querySelector('.follow-up-card');
    assert.ok(firstCard);

    fixture.prompt.value = 'existing draft';
    firstCard.click();
    assert.strictEqual(fixture.prompt.value, 'existing draft');
    assert.strictEqual(fixture.counts().submitCalls, 0, 'clicking must never overwrite a draft');
    fixture.prompt.dispatchEvent(new fixture.window.Event('input', { bubbles: true }));
    assert.strictEqual(fixture.container.hidden, true);
    fixture.prompt.value = '';
    fixture.prompt.dispatchEvent(new fixture.window.Event('input', { bubbles: true }));
    assert.strictEqual(fixture.container.hidden, false);

    fixture.sendButton.classList.add('stop-mode');
    fixture.container.querySelector('.follow-up-card').click();
    assert.strictEqual(fixture.prompt.value, '');
    assert.strictEqual(fixture.counts().submitCalls, 0, 'clicking must not submit while busy');
    fixture.sendButton.classList.remove('stop-mode');
    fixture.controller.sync();
    assert.strictEqual(fixture.container.hidden, false);

    const attachment = fixture.document.createElement('span');
    fixture.attachmentBar.appendChild(attachment);
    fixture.controller.sync();
    assert.strictEqual(fixture.container.hidden, true, 'staged attachments count as draft state');
    attachment.remove();
    fixture.controller.sync();
    assert.strictEqual(fixture.container.hidden, false);

    fixture.quoteBar.hidden = false;
    fixture.controller.sync();
    assert.strictEqual(fixture.container.hidden, true, 'a staged quote counts as draft state');
    fixture.quoteBar.hidden = true;
    fixture.controller.sync();
    assert.strictEqual(fixture.container.hidden, false);

    fixture.uploadProgress.textContent = 'uploading';
    fixture.controller.sync();
    assert.strictEqual(fixture.container.hidden, true, 'active upload feedback counts as draft state');
    fixture.uploadProgress.textContent = '';
    fixture.controller.sync();
    assert.strictEqual(fixture.container.hidden, false);
  } finally {
    fixture.dispose();
  }
}

function testFollowUpCardsOnlyExpandWhenTextIsTruncated() {
  const fixture = createControllerFixture();
  try {
    const prototype = fixture.window.HTMLElement.prototype;
    Object.defineProperty(prototype, 'clientWidth', { configurable: true, get: () => 120 });
    Object.defineProperty(prototype, 'scrollWidth', { configurable: true, get: () => 220 });
    Object.defineProperty(prototype, 'getBoundingClientRect', {
      configurable: true,
      value() {
        const height = this.classList?.contains?.('is-measuring') ? 62 : 44;
        return { left: 0, top: 0, right: 300, bottom: height, width: 300, height };
      },
    });
    setAssistantMessage(fixture, { suggestions: [SUGGESTIONS[0]] });
    fixture.controller.sync();
    let card = fixture.container.querySelector('.follow-up-card');
    assert.ok(card.classList.contains('is-truncated'),
      'overflowing text must opt into hover expansion');
    assert.strictEqual(card.style.getPropertyValue('--follow-up-card-collapsed-height'), '44px');
    assert.strictEqual(card.style.getPropertyValue('--follow-up-card-expanded-height'), '62px');

    fixture.controller.hide();
    Object.defineProperty(prototype, 'scrollWidth', { configurable: true, get: () => 90 });
    setAssistantMessage(fixture, { suggestions: [SUGGESTIONS[0]] });
    fixture.controller.sync();
    card = fixture.container.querySelector('.follow-up-card');
    assert.strictEqual(card.classList.contains('is-truncated'), false,
      'fully visible text must keep its fixed size and only highlight on hover');
    assert.strictEqual(card.style.getPropertyValue('--follow-up-card-expanded-height'), '');
  } finally {
    fixture.dispose();
  }
}

function testFollowUpTouchPressDoesNotShowMobileTips() {
  const fixture = createControllerFixture({ mobile: true });
  try {
    setAssistantMessage(fixture, { suggestions: [SUGGESTIONS[0]] });
    fixture.controller.sync();
    const card = fixture.container.querySelector('.follow-up-card');
    const wrapper = card.parentElement;
    const main = card.querySelector('.follow-up-card-main');
    const edit = card.querySelector('.follow-up-card-arrow');
    const dispatchPointer = (target, type, pointerType = 'touch') => {
      const event = new fixture.window.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'pointerType', { value: pointerType });
      target.dispatchEvent(event);
    };

    dispatchPointer(main, 'pointerdown');
    assert.ok(!wrapper.classList.contains('is-touch-tip-send'));
    assert.ok(!wrapper.classList.contains('is-touch-tip-edit'));
    dispatchPointer(fixture.document, 'pointerup');
    dispatchPointer(edit, 'pointerdown');
    assert.ok(!wrapper.classList.contains('is-touch-tip-edit'));
    dispatchPointer(fixture.document, 'pointercancel');
    dispatchPointer(main, 'pointerdown', 'mouse');
    assert.ok(!wrapper.classList.contains('is-touch-tip-send'));
    assert.strictEqual(wrapper.querySelector('.follow-up-card-tip-mobile-send'), null,
      'touch presses must not create or activate mobile task card tips');
  } finally {
    fixture.dispose();
  }
}

function dispatchTap(fixture, target, { detail = 1 } = {}) {
  const event = new fixture.window.MouseEvent('click', {
    bubbles: true,
    cancelable: true,
    detail,
  });
  target.dispatchEvent(event);
  return event;
}

function dispatchPointer(fixture, target, type, options = {}) {
  const event = new fixture.window.Event(type, { bubbles: true, cancelable: true });
  const properties = {
    pointerType: options.pointerType ?? 'touch',
    pointerId: options.pointerId ?? 7,
    clientX: options.clientX ?? 0,
    clientY: options.clientY ?? 0,
  };
  for (const [key, value] of Object.entries(properties)) {
    Object.defineProperty(event, key, { configurable: true, value });
  }
  target.dispatchEvent(event);
  return event;
}

function dispatchTouch(fixture, target, type, { clientX = 0, clientY = 0 } = {}) {
  const event = new fixture.window.Event(type, { bubbles: true, cancelable: true });
  const point = { identifier: 1, clientX, clientY, pageX: clientX, pageY: clientY };
  const activeTouches = type === 'touchend' || type === 'touchcancel' ? [] : [point];
  Object.defineProperty(event, 'touches', { configurable: true, value: activeTouches });
  Object.defineProperty(event, 'targetTouches', { configurable: true, value: activeTouches });
  Object.defineProperty(event, 'changedTouches', { configurable: true, value: [point] });
  target.dispatchEvent(event);
  return event;
}

function testFollowUpMobileTapExpandsThenSecondTapSends() {
  const fixture = createControllerFixture({ mobile: true });
  try {
    mockFollowUpTextMetrics(fixture, { truncated: true });
    setAssistantMessage(fixture, { suggestions: [SUGGESTIONS[0], SUGGESTIONS[1]] });
    fixture.controller.sync();
    const cards = [...fixture.container.querySelectorAll('.follow-up-card')];
    const firstMain = cards[0].querySelector('.follow-up-card-main');
    const secondMain = cards[1].querySelector('.follow-up-card-main');
    assert.ok(cards.every(card => card.classList.contains('is-truncated')));

    dispatchTap(fixture, firstMain);
    assert.ok(cards[0].classList.contains('is-expanded'),
      'the first tap on truncated content must expand the card instead of sending');
    assert.deepStrictEqual(fixture.counts(), { inputEvents: 0, submitCalls: 0 });

    dispatchTap(fixture, secondMain);
    assert.ok(cards[1].classList.contains('is-expanded'));
    assert.ok(!cards[0].classList.contains('is-expanded'), 'tapping another card moves the expanded state');
    assert.strictEqual(fixture.counts().submitCalls, 0);

    fixture.advanceTime(1000);
    dispatchTap(fixture, secondMain);
    assert.deepStrictEqual(fixture.counts(), { inputEvents: 0, submitCalls: 1 },
      'tapping an expanded card must send directly without a double-tap timing window');
    assert.strictEqual(fixture.prompt.value, '');
    assert.strictEqual(fixture.lastSubmitEvent().__chatuiPromptOverride, SUGGESTIONS[1]);
    assert.strictEqual(fixture.container.hidden, true);
  } finally {
    fixture.dispose();
  }
}

function testFollowUpMobileCompleteCardSendsOnFirstTap() {
  const fixture = createControllerFixture({ mobile: true });
  try {
    mockFollowUpTextMetrics(fixture, { truncated: false });
    setAssistantMessage(fixture, { suggestions: [SUGGESTIONS[0]] });
    fixture.controller.sync();
    const card = fixture.container.querySelector('.follow-up-card');
    const main = card.querySelector('.follow-up-card-main');
    assert.ok(!card.classList.contains('is-truncated'));

    dispatchTap(fixture, main);
    assert.ok(!card.classList.contains('is-expanded'));
    assert.deepStrictEqual(fixture.counts(), { inputEvents: 0, submitCalls: 1 },
      'a card whose full content is already visible must send on the first mobile tap');
    assert.strictEqual(fixture.lastSubmitEvent().__chatuiPromptOverride, SUGGESTIONS[0]);
    assert.strictEqual(fixture.container.hidden, true);
  } finally {
    fixture.dispose();
  }
}

function testFollowUpMobileTouchSwipeMovesAndSnapsStrip() {
  const fixture = createControllerFixture({ mobile: true });
  try {
    setAssistantMessage(fixture, { suggestions: SUGGESTIONS.slice(0, 3) });
    fixture.controller.sync();
    const { container } = fixture;
    Object.defineProperty(container, 'clientWidth', { configurable: true, value: 374 });
    Object.defineProperty(container, 'scrollWidth', { configurable: true, value: 672 });
    container.scrollLeft = 0;
    container.getBoundingClientRect = () => ({
      left: 8, right: 382, top: 0, bottom: 74, width: 374, height: 74, x: 8, y: 0,
      toJSON() { return this; },
    });
    const wrappers = [...container.querySelectorAll('.follow-up-card-wrap')];
    wrappers.forEach((wrapper, index) => {
      wrapper.getBoundingClientRect = () => {
        const left = 8 + index * 226 - Number(container.scrollLeft || 0);
        return {
          left, right: left + 220, top: 34, bottom: 74, width: 220, height: 40, x: left, y: 34,
          toJSON() { return this; },
        };
      };
    });
    const main = wrappers[0].querySelector('.follow-up-card-main');
    const secondMain = wrappers[1].querySelector('.follow-up-card-main');

    dispatchTouch(fixture, main, 'touchstart', { clientX: 220, clientY: 60 });
    fixture.advanceTime(16);
    dispatchTouch(fixture, main, 'touchmove', { clientX: 170, clientY: 61 });
    assert.ok(container.classList.contains('is-touch-dragging'), 'horizontal touch drag must lock the strip');
    assert.ok(container.scrollLeft >= 45 && container.scrollLeft <= 55,
      'dragging left must move the card strip without relying on Safari native overflow scrolling');

    fixture.advanceTime(16);
    dispatchTouch(fixture, main, 'touchmove', { clientX: 70, clientY: 61 });
    assert.ok(container.scrollLeft >= 145 && container.scrollLeft <= 155);

    dispatchTouch(fixture, main, 'touchend', { clientX: 70, clientY: 61 });
    assert.strictEqual(container.scrollLeft, 226, 'releasing the swipe must snap to the next card');
    assert.ok(!container.classList.contains('is-touch-dragging'));

    dispatchTouch(fixture, secondMain, 'touchstart', { clientX: 120, clientY: 60 });
    fixture.advanceTime(16);
    dispatchTouch(fixture, secondMain, 'touchmove', { clientX: 170, clientY: 61 });
    assert.ok(container.scrollLeft >= 171 && container.scrollLeft <= 181);
    dispatchTouch(fixture, secondMain, 'touchend', { clientX: 170, clientY: 61 });
    assert.strictEqual(container.scrollLeft, 0, 'swiping right must return to the previous card');

    dispatchTap(fixture, main);
    assert.deepStrictEqual(fixture.counts(), { inputEvents: 0, submitCalls: 0 });
    assert.ok(!wrappers[0].querySelector('.follow-up-card').classList.contains('is-expanded'));
  } finally {
    fixture.dispose();
  }
}

function testFollowUpMobileSwipeSuppressesTapAndScrollCollapsesExpansion() {
  const fixture = createControllerFixture({ mobile: true });
  try {
    mockFollowUpTextMetrics(fixture, { truncated: true });
    setAssistantMessage(fixture, { suggestions: [SUGGESTIONS[0]] });
    fixture.controller.sync();
    const card = fixture.container.querySelector('.follow-up-card');
    const main = card.querySelector('.follow-up-card-main');

    dispatchTap(fixture, main);
    assert.ok(card.classList.contains('is-expanded'));

    dispatchPointer(fixture, main, 'pointerdown', { clientX: 220, clientY: 100 });
    dispatchPointer(fixture, fixture.document, 'pointermove', { clientX: 160, clientY: 102 });
    assert.ok(!card.classList.contains('is-expanded'), 'a horizontal swipe must collapse the expanded card');
    dispatchPointer(fixture, fixture.document, 'pointerup', { clientX: 150, clientY: 102 });
    dispatchTap(fixture, main);
    assert.ok(!card.classList.contains('is-expanded'),
      'the synthetic click after a swipe must not expand or send the card');
    assert.deepStrictEqual(fixture.counts(), { inputEvents: 0, submitCalls: 0 });

    fixture.advanceTime(450);
    dispatchTap(fixture, main);
    assert.ok(card.classList.contains('is-expanded'));
    fixture.container.dispatchEvent(new fixture.window.Event('scroll'));
    assert.ok(!card.classList.contains('is-expanded'), 'scrolling the mobile card strip must clear expansion');
  } finally {
    fixture.dispose();
  }
}

function testFollowUpMobileKeyboardActivationAndEditStayAvailable() {
  const fixture = createControllerFixture({ mobile: true });
  try {
    setAssistantMessage(fixture, { suggestions: [SUGGESTIONS[0]] });
    fixture.controller.sync();
    let card = fixture.container.querySelector('.follow-up-card');
    const editButton = card.querySelector('.follow-up-card-arrow');
    dispatchTap(fixture, editButton);
    assert.strictEqual(fixture.prompt.value, SUGGESTIONS[0]);
    assert.deepStrictEqual(fixture.counts(), { inputEvents: 1, submitCalls: 0 });
    assert.strictEqual(fixture.document.activeElement, fixture.prompt);

    fixture.prompt.value = '';
    fixture.prompt.dispatchEvent(new fixture.window.Event('input', { bubbles: true }));
    card = fixture.container.querySelector('.follow-up-card');
    assert.ok(card, 'clearing the draft must restore the mobile cards');
    const main = card.querySelector('.follow-up-card-main');
    dispatchTap(fixture, main, { detail: 0 });
    assert.deepStrictEqual(fixture.counts(), { inputEvents: 2, submitCalls: 1 },
      'keyboard or assistive activation must keep the direct-send action available');
    assert.strictEqual(fixture.lastSubmitEvent().__chatuiPromptOverride, SUGGESTIONS[0]);
    assert.strictEqual(fixture.container.hidden, true);
  } finally {
    fixture.dispose();
  }
}

function testFollowUpCardWiringAndStylesAreBundled() {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'styles', 'composer.css'), 'utf8');
  const script = fs.readFileSync(path.join(ROOT, 'client', 'ui', 'message-actions.js'), 'utf8');
  const composerStart = html.indexOf('<form id="composer"');
  const suggestionsIndex = html.indexOf('id="followUpSuggestions"', composerStart);
  const inputStackIndex = html.indexOf('<div class="input-stack">', composerStart);
  assert.ok(composerStart >= 0 && suggestionsIndex > composerStart && suggestionsIndex < inputStackIndex,
    'quick follow-up cards must sit directly above the composer input stack');
  assert.ok(html.includes('styles/composer.css?v=1.17.19-single-click'));
  assert.ok(html.includes('shared/agent-contract.js?v=1.2.1-complete-follow-up-context'));
  assert.ok(html.includes('client/core/message-primitives.js?v=1.2.1-quote-turn-identity'),
    'the old rule-based message extractor must remain removed from the cache manifest');
  assert.ok(html.includes('client/services/agent-service.js?v=1.1.0-follow-up-suggestions'));
  assert.ok(html.includes('client/app/agent-workflow.js?v=1.4.0-async-follow-up'));
  assert.ok(html.includes('client/app/submit-workflow.js?v=1.5.17-direct-prompt-override'));
  assert.ok(html.includes('client/ui/message-actions.js?v=1.11.17-single-click'));

  assert.ok(css.includes('.follow-up-suggestions{'));
  assert.ok(css.includes('.follow-up-suggestions[hidden]{display:none!important;}'));
  assert.ok(css.includes('.follow-up-card-wrap{'));
  assert.ok(css.includes('.follow-up-card-tip{'));
  assert.ok(css.includes('.follow-up-card-tip-send{'));
  assert.ok(css.includes('.follow-up-card-tip-edit{'));
  assert.ok(css.includes('.follow-up-card-wrap:has(.follow-up-card-arrow:hover) .follow-up-card-tip-edit'));
  assert.ok(css.includes('bottom:calc(100% + 10px)!important;'));
  assert.ok(css.includes('transition-delay:.16s,.16s,0s!important;'));
  assert.ok(!css.includes('.follow-up-card-tip-mobile-send'));
  assert.ok(!css.includes('is-touch-tip-send'));
  assert.ok(css.includes('padding:0!important;'));
  assert.ok(css.includes('scroll-snap-type:x mandatory!important;'));
  assert.ok(css.includes('scroll-snap-align:start!important;'));
  assert.ok(css.includes('scroll-snap-stop:always!important;'));
  assert.ok(css.includes('touch-action:pan-y!important;'));
  assert.ok(css.includes('.follow-up-suggestions.is-touch-dragging{scroll-snap-type:none!important;'));
  assert.ok(css.includes('.follow-up-card-tip{display:none!important;}'));
  assert.ok(!script.includes('MOBILE_DOUBLE_TAP_MS'), 'mobile task cards must not keep double-tap timing state');
  assert.ok(!script.includes('lastMobileTap'), 'mobile task cards must not track double taps');
  assert.ok(css.includes('.composer .follow-up-card,'));
  assert.ok(css.includes('.composer .follow-up-card-main{'));
  assert.ok(css.includes('width:42px!important'));
  assert.ok(css.includes('align-self:stretch!important'));
  assert.ok(css.includes('padding:8px 8px 8px 10px!important'));
  assert.ok(css.includes('.composer .follow-up-card:focus-within'));
  assert.ok(css.includes('grid-template-columns:repeat(3,minmax(0,1fr))!important'),
    'one or two cards must keep the same column width as a three-card row');
  assert.ok(!css.includes('--follow-up-count'));
  assert.ok(css.includes('width:100%!important'));
  assert.ok(css.includes('height:var(--follow-up-card-collapsed-height,44px)!important'));
  assert.ok(css.includes('height:var(--follow-up-card-expanded-height,var(--follow-up-card-collapsed-height,44px))!important'));
  assert.ok(css.includes('height:var(--follow-up-card-expanded-height,var(--follow-up-card-collapsed-height,40px))!important'));
  assert.ok(css.includes('.composer .follow-up-card.is-expanded .follow-up-card-text{'));
  assert.ok(css.includes('@media (min-width:641px){'));
  assert.ok(css.includes('width:220px!important'));
  assert.ok(css.includes('height:var(--follow-up-card-collapsed-height,40px)!important'));
  assert.ok(css.includes('border-radius:12px!important'));
  assert.ok(css.includes('.follow-up-card-icon{'));
  assert.ok(css.includes('cursor:copy!important'));
  assert.ok(!css.includes('data:image/svg+xml;base64,'));
  assert.ok(css.includes('text-overflow:ellipsis!important'));
  assert.ok(css.includes('line-height:22px!important'));
  assert.ok(css.includes('align-self:stretch!important;height:auto!important;min-width:0!important;'));
  assert.ok(css.includes('backdrop-filter:none!important'));
  assert.ok(css.includes('pointer-events:auto!important'));
  assert.ok(css.includes('overflow-x:auto!important'));
  assert.ok(css.includes('.follow-up-card-arrow:hover'));
  assert.ok(css.includes(':focus-visible{outline:'));
  assert.ok(css.includes('align-items:end!important'));
  assert.ok(css.includes('height .36s cubic-bezier(.65,0,.35,1)'));
  assert.ok(css.includes('will-change:transform,opacity!important'));
  assert.ok(css.includes('.composer .follow-up-card.is-measuring{'));
  assert.ok(css.includes('.composer .follow-up-card.is-truncated:hover'));
  assert.ok(css.includes('.composer .follow-up-card.is-truncated:hover .follow-up-card-text'));
  assert.ok(css.includes('.composer .follow-up-card.is-truncated:hover .follow-up-card-icon'));
  assert.ok(css.includes('.composer .follow-up-card.is-truncated:hover .follow-up-card-arrow svg'));
  assert.ok(css.includes('transform:scale(1.1)!important'));
  assert.ok(css.includes('align-items:center!important'));
  assert.ok(css.includes('white-space:normal!important'));
  assert.ok(css.includes('text-overflow:clip!important'));
  assert.ok(css.includes('overflow-wrap:anywhere!important'));
  assert.ok(css.includes('transform-origin:center bottom!important'));
  assert.ok(css.includes('transform:scale(1.04)!important'));
  assert.ok(css.includes('.follow-up-suggestions:has(.follow-up-card.is-truncated:hover)'));
  assert.ok(css.includes('transform:scale(.96)!important'));
  assert.ok(css.includes('opacity:.8!important'));
  assert.ok(!css.includes('transform:translateY(-1px)'));
  assert.ok(!css.includes('.follow-up-tooltip'));
  assert.ok(css.includes('bottom:calc(100% + 8px)!important'));
}

module.exports = [
  testFollowUpContractNormalizesRankedSuggestionsToMaxThree,
  testFollowUpControllerRendersOnlyLlmSuggestionsInOrder,
  testFollowUpCardClickReusesComposerSubmitFlow,
  testFollowUpCardEditButtonFillsPromptWithoutSubmitting,
  testFollowUpControllerProtectsDraftsAndBusyState,
  testFollowUpCardsOnlyExpandWhenTextIsTruncated,
  testFollowUpTouchPressDoesNotShowMobileTips,
  testFollowUpMobileTapExpandsThenSecondTapSends,
  testFollowUpMobileCompleteCardSendsOnFirstTap,
  testFollowUpMobileTouchSwipeMovesAndSnapsStrip,
  testFollowUpMobileSwipeSuppressesTapAndScrollCollapsesExpansion,
  testFollowUpMobileKeyboardActivationAndEditStayAvailable,
  testFollowUpCardWiringAndStylesAreBundled,
];
