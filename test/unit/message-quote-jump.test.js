'use strict';

const assert = require('assert');
const { JSDOM } = require('jsdom');
require('../../client/app/app-context');
require('../../client/features/messages/message-model');
require('../../client/features/messages/message-domain');
require('../../client/features/messages/quote-preview');
const messageWorkflow = require('../../client/app/message-workflow');

function testQuoteJumpCancelsCompetingTailFocusBeforeScrolling() {
  const dom = new JSDOM('<div id="messages"><article class="message assistant" data-response-index="1" data-raw-text="quoted answer"></article></div>');
  const document = dom.window.document;
  const messages = document.getElementById('messages');
  const target = messages.querySelector('.message');
  let manualMarks = 0;
  let tailCancels = 0;
  let timerCancels = 0;
  let releases = 0;
  const scrollBehaviors = [];

  Object.defineProperty(messages, 'scrollTop', { value: 500, writable: true, configurable: true });
  messages.scrollTo = ({ top, behavior }) => { scrollBehaviors.push(behavior); messages.scrollTop = top; };
  messages.getBoundingClientRect = () => ({ top: 100 });
  target.getBoundingClientRect = () => ({ top: 240 });

  const previous = {
    cancelSessionTailFocusAfterLayout: global.cancelSessionTailFocusAfterLayout,
    ChatUIScrollDebug: global.ChatUIScrollDebug,
    requestAnimationFrame: global.requestAnimationFrame,
    setTimeout: global.setTimeout,
  };
  global.cancelSessionTailFocusAfterLayout = () => { tailCancels += 1; };
  global.ChatUIScrollDebug = {
    releaseBottomScrollLock: () => { releases += 1; },
    cleanupBottomScrollLock: () => {},
  };
  global.requestAnimationFrame = () => 0;
  global.setTimeout = () => 0;

  try {
    const workflow = messageWorkflow.createMessageWorkflow({
      state: { activeSessionId: 'session-a' },
      document,
      $: id => id === 'messages' ? messages : null,
      markManualMessageScroll: () => { manualMarks += 1; },
      cancelScrollTimer: () => { timerCancels += 1; },
    });
    assert.strictEqual(workflow.jumpToQuotedMessage({
      sessionId: 'session-a', role: 'assistant', responseIndex: '1', content: 'quoted answer',
    }), true);
    assert.strictEqual(manualMarks, 1, 'quote navigation must mark the scroll as manual');
    assert.strictEqual(tailCancels, 1, 'quote navigation must cancel pending tail-focus layout work');
    assert.strictEqual(timerCancels, 1, 'quote navigation must cancel queued scroll timers');
    assert.strictEqual(releases, 1, 'quote navigation must release the bottom-scroll lock');
    assert.strictEqual(scrollBehaviors[0], 'smooth', 'quote navigation must glide to the target when motion is allowed');
    assert.strictEqual(messages.scrollTop, 622, 'the quoted message must be aligned below the top margin');
    messages.dispatchEvent(new dom.window.Event('wheel'));
    messages.dispatchEvent(new dom.window.Event('scrollend'));
    assert.deepStrictEqual(scrollBehaviors, ['smooth'],
      'manual input must cancel pending quote-jump settlement instead of pulling the viewport back');
    target.dispatchEvent(new dom.window.Event('animationend'));
    assert.ok(!target.classList.contains('quote-target-flash'),
      'the target emphasis must clear after its animation finishes');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete global[key];
      else global[key] = value;
    }
    dom.window.close();
  }
}

function testQuoteJumpUsesInstantScrollWhenMotionIsReduced() {
  const dom = new JSDOM('<div id="messages"><article class="message assistant" data-response-index="1" data-raw-text="quoted answer"></article></div>');
  const document = dom.window.document;
  const messages = document.getElementById('messages');
  const target = messages.querySelector('.message');
  const scrollBehaviors = [];

  Object.defineProperty(messages, 'scrollTop', { value: 500, writable: true, configurable: true });
  messages.scrollTo = ({ top, behavior }) => { scrollBehaviors.push(behavior); messages.scrollTop = top; };
  messages.getBoundingClientRect = () => ({ top: 100 });
  target.getBoundingClientRect = () => ({ top: 240 });

  const previous = {
    cancelSessionTailFocusAfterLayout: global.cancelSessionTailFocusAfterLayout,
    ChatUIScrollDebug: global.ChatUIScrollDebug,
    matchMedia: global.matchMedia,
    requestAnimationFrame: global.requestAnimationFrame,
    setTimeout: global.setTimeout,
  };
  global.cancelSessionTailFocusAfterLayout = () => {};
  global.ChatUIScrollDebug = { releaseBottomScrollLock: () => {}, cleanupBottomScrollLock: () => {} };
  global.matchMedia = query => ({ matches: query === '(prefers-reduced-motion: reduce)' });
  global.requestAnimationFrame = () => 0;
  global.setTimeout = () => 0;

  try {
    const workflow = messageWorkflow.createMessageWorkflow({
      state: { activeSessionId: 'session-a' },
      document,
      $: id => id === 'messages' ? messages : null,
    });
    assert.strictEqual(workflow.jumpToQuotedMessage({
      sessionId: 'session-a', role: 'assistant', responseIndex: '1', content: 'quoted answer',
    }), true);
    assert.deepStrictEqual(scrollBehaviors, ['auto'], 'reduced-motion quote navigation must move immediately');
    assert.strictEqual(messages.scrollTop, 622, 'reduced-motion navigation must still align the target');
    assert.ok(target.classList.contains('quote-target-flash'), 'reduced-motion navigation must keep the static emphasis');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete global[key];
      else global[key] = value;
    }
    dom.window.close();
  }
}

function createQuoteRefreshFixture() {
  const dom = new JSDOM(`
    <main id="messages">
      <article class="message assistant" data-display-item-id="assistant-display-1" data-response-index="1" data-raw-text="quoted answer">
        <div class="bubble-wrap">
          <div class="bubble"><div class="content markdown-body">quoted answer</div></div>
          <div class="msg-actions">
            <button class="quote-btn"></button>
            <button class="edit-btn"></button>
            <button class="force-image-btn"></button>
            <button class="refresh-btn"></button>
            <button class="copy-btn"></button>
            <button class="download-answer-btn"></button>
          </div>
        </div>
      </article>
    </main>
    <template id="messageTemplate">
      <article class="message">
        <div class="avatar"></div>
        <div class="bubble-wrap">
          <div class="bubble"><div class="content markdown-body"></div></div>
          <div class="msg-actions">
            <button class="quote-btn"></button>
            <button class="edit-btn"></button>
            <button class="force-image-btn"></button>
            <button class="refresh-btn"></button>
            <button class="copy-btn"></button>
            <button class="download-answer-btn"></button>
          </div>
        </div>
      </article>
    </template>
  `);
  const document = dom.window.document;
  const messages = document.getElementById('messages');
  const target = messages.querySelector('.message.assistant');
  Object.defineProperty(messages, 'scrollTop', { value: 500, writable: true, configurable: true });
  messages.scrollTo = ({ top }) => { messages.scrollTop = top; };
  messages.getBoundingClientRect = () => ({ top: 100 });
  target.getBoundingClientRect = () => ({ top: 240 });
  const noop = () => {};
  let manualMarks = 0;
  const workflow = messageWorkflow.createMessageWorkflow({
    state: { userScrollLocked: true, activeSessionId: 'session-a' },
    document,
    $: id => document.getElementById(id),
    clearEmpty: noop,
    chatuiContentHash: value => `hash:${String(value)}`,
    chatuiShouldLazyRender: () => false,
    shouldProgressiveRenderMarkdown: () => false,
    renderUserMessageContent: value => String(value || ''),
    renderMarkdown: value => String(value || ''),
    stripTransientBlobUrlsFromHtml: value => String(value || ''),
    cleanupGeneratedImageNumberArtifacts: noop,
    bindInlineCopyButtons: noop,
    enhanceRenderedMarkdown: noop,
    hydrateMessageMedia: noop,
    syncWebPreviews: noop,
    chatuiRefreshVirtualizer: noop,
    setMessageMetaText: noop,
    scrollToBottom: noop,
    saveDisplayHistory: noop,
    resetMessageActionStates: noop,
    preserveMessageViewport: noop,
    preserveMessageBottomAnchor: noop,
    scrollToActiveOutput: noop,
    cancelScrollTimer: noop,
    updateResumeStreamButton: noop,
    shouldFollowScroll: () => false,
    markManualMessageScroll: () => { manualMarks += 1; },
  });
  return { dom, document, messages, target, workflow, manualMarks: () => manualMarks };
}

function testRefreshedQuotePreviewStillJumpsAndHighlightsTarget() {
  const fixture = createQuoteRefreshFixture();
  const previous = {
    cancelSessionTailFocusAfterLayout: global.cancelSessionTailFocusAfterLayout,
    ChatUIScrollDebug: global.ChatUIScrollDebug,
    requestAnimationFrame: global.requestAnimationFrame,
    setTimeout: global.setTimeout,
  };
  global.cancelSessionTailFocusAfterLayout = () => {};
  global.ChatUIScrollDebug = { releaseBottomScrollLock: () => {}, cleanupBottomScrollLock: () => {} };
  global.requestAnimationFrame = () => 0;
  global.setTimeout = () => 0;
  try {
    const quoteContext = JSON.stringify({
      role: 'assistant',
      displayItemId: 'assistant-display-1',
      responseIndex: '1',
      sessionId: 'session-a',
      content: 'quoted answer',
    });
    const userNode = fixture.workflow.addMessage('user', 'follow up', {
      html: true,
      rawText: 'follow up',
      messageIndex: 2,
      quoteContext,
      skipSave: true,
      noScroll: true,
    });
    const refreshedHtml = fixture.workflow.withSentQuotePreview('<p>follow up</p>', quoteContext);
    fixture.workflow.updateMessage(userNode, refreshedHtml, {
      html: true,
      rawText: 'follow up',
      messageIndex: 2,
      quoteContext,
      skipSave: true,
      noScroll: true,
    });
    const button = userNode.querySelector('.sent-quote-preview');
    assert.ok(button, 'the refreshed user message must keep its visible quote preview');
    button.dispatchEvent(new fixture.dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    assert.ok(fixture.target.classList.contains('quote-target-flash'),
      'clicking a refreshed quote preview must highlight the quoted message');
    assert.strictEqual(fixture.messages.scrollTop, 622,
      'clicking a refreshed quote preview must scroll to the quoted message');
    assert.strictEqual(fixture.manualMarks(), 1, 'clicking a refreshed quote preview must mark manual navigation');

    fixture.target.classList.remove('quote-target-flash');
    fixture.messages.scrollTop = 500;
    userNode.querySelector('.content').innerHTML = refreshedHtml;
    const replacedButton = userNode.querySelector('.sent-quote-preview');
    replacedButton.dispatchEvent(new fixture.dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    assert.ok(fixture.target.classList.contains('quote-target-flash'),
      'a directly replaced quote preview must still highlight the quoted message');
    assert.strictEqual(fixture.messages.scrollTop, 622,
      'a directly replaced quote preview must still scroll to the quoted message');
    assert.strictEqual(fixture.manualMarks(), 2, 'a directly replaced quote preview must still mark manual navigation');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete global[key];
      else global[key] = value;
    }
    fixture.dom.window.close();
  }
}
function testQuoteStaysInItsSessionAndRetainsOriginalTurnAfterRestore() {
  const dom = new JSDOM('<article class="message assistant" data-response-index="1" data-raw-text="answer"></article>');
  const { document } = dom.window;
  const helpers = require('../../client/app/submit-workflow.helpers');
  const messages = [
    { role: 'user', id: 'user-a', turnId: 'turn-a', imageContext: JSON.stringify({ attachments: [{ id: 'photo' }] }) },
    { role: 'assistant', id: 'answer-a', turnId: 'turn-a', replyToMessageId: 'user-a', content: 'answer' },
  ];
  const state = { activeSessionId: 'a', sessions: [{ id: 'a', messages }, { id: 'b', messages: [] }] };
  try {
    const workflow = messageWorkflow.createMessageWorkflow({ state, document });
    workflow.selectQuotedMessage(document.querySelector('article'));
    state.activeSessionId = 'b';
    assert.strictEqual(workflow.getQuotedMessage(), null);
    state.activeSessionId = 'a';
    const quote = helpers.parseContextValue(helpers.quoteContextJson(workflow.getQuotedMessage()));
    const inherited = helpers.inheritQuotedImageContext({ quotedMessage: quote, sessionMessages: messages,
      parseContextValue: helpers.parseContextValue });
    assert.strictEqual(inherited?.attachments[0].id, 'photo');
  } finally { dom.window.close(); }
}

module.exports = [
  testQuoteStaysInItsSessionAndRetainsOriginalTurnAfterRestore,
  testQuoteJumpCancelsCompetingTailFocusBeforeScrolling,
  testQuoteJumpUsesInstantScrollWhenMotionIsReduced,
  testRefreshedQuotePreviewStillJumpsAndHighlightsTarget,
];

