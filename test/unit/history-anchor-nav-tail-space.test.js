'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const historyAnchorNav = require('../../client/features/history-anchor-nav');

function defineLayout(element, top, height) {
  element.getBoundingClientRect = () => ({
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 800,
    width: 800,
    x: 0,
    y: top,
  });
}

function testHistoryAnchorJumpKeepsTailSpaceOutOfMessageOrder() {
  const dom = new JSDOM(`
    <div id="historyAnchorNav"></div>
    <main id="messages">
      <article class="message user" data-message-index="0" data-raw-text="问题一"><div class="content">问题一</div></article>
      <article class="message assistant" data-response-index="1"><div class="content">回答一</div></article>
      <article class="message user" data-message-index="2" data-raw-text="问题二"><div class="content">问题二</div></article>
      <article class="message assistant" data-response-index="3"><div class="content">回答二</div></article>
      <article class="message user" data-message-index="4" data-raw-text="问题三"><div class="content">问题三</div></article>
    </main>
  `);
  const { document } = dom.window;
  const messages = document.getElementById('messages');
  const nav = document.getElementById('historyAnchorNav');
  const users = [...messages.querySelectorAll('.message.user')];
  const lastUser = users.at(-1);
  Object.defineProperty(messages, 'clientHeight', { configurable: true, value: 800 });
  defineLayout(messages, 0, 800);
  users.forEach((node, index) => defineLayout(node, index * 100, 80));

  const workflow = historyAnchorNav.createHistoryAnchorNav({
    messages,
    nav,
    document,
    markManualScroll: () => {},
  });
  workflow.render();
  const buttons = [...nav.querySelectorAll('.history-anchor-item')];
  assert.strictEqual(buttons.length, 3, 'three questions must populate the history directory');

  const originalRaf = globalThis.requestAnimationFrame;
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.requestAnimationFrame = callback => { callback(); return 0; };
  globalThis.setTimeout = callback => { callback(); return 0; };
  try {
    buttons.at(-1).click();
  } finally {
    if (originalRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = originalRaf;
    if (originalSetTimeout === undefined) delete globalThis.setTimeout;
    else globalThis.setTimeout = originalSetTimeout;
  }

  assert.strictEqual(messages.querySelector('.history-anchor-scroll-spacer'), null,
    'history jump space must not be inserted as a DOM sibling between messages');
  assert.strictEqual(messages.classList.contains('has-history-anchor-scroll-space'), true,
    'the scroll container must own the history-jump tail space');
  assert.strictEqual(messages.style.getPropertyValue('--history-anchor-scroll-space'), '684px',
    'the tail space must fill the viewport below the pinned last question');

  const assistant = document.createElement('article');
  assistant.className = 'message assistant';
  assistant.dataset.responseIndex = '5';
  assistant.innerHTML = '<div class="content">后续回答</div>';
  messages.appendChild(assistant);

  const children = [...messages.children];
  const lastUserIndex = children.indexOf(lastUser);
  const assistantIndex = children.indexOf(assistant);
  assert.strictEqual(assistantIndex, lastUserIndex + 1,
    'a later assistant reply must appear directly after the question, never after a hidden spacer');
  assert.strictEqual(children.slice(lastUserIndex + 1, assistantIndex).length, 0,
    'no presentation node may sit between the last question and its reply');

  workflow.cancelPendingJump({ clearSpacer: true });
  assert.strictEqual(messages.classList.contains('has-history-anchor-scroll-space'), false,
    'submitting or jumping elsewhere must clear the tail-space state');
  assert.strictEqual(messages.style.getPropertyValue('--history-anchor-scroll-space'), '',
    'clearing the tail space must remove its scroll-space variable');
  dom.window.close();
}

function testHistoryAnchorTailSpaceUsesScrollContainerPseudoElement() {
  const css = fs.readFileSync(path.join(__dirname, '../../styles/flat-theme.css'), 'utf8');
  assert.match(css, /\.messages\.has-history-anchor-scroll-space::after\{[\s\S]*?height:var\(--history-anchor-scroll-space,0px\);/,
    'history-jump tail space must be rendered by the scroll container itself, not by a message child');
}

module.exports = [
  testHistoryAnchorJumpKeepsTailSpaceOutOfMessageOrder,
  testHistoryAnchorTailSpaceUsesScrollContainerPseudoElement,
];
