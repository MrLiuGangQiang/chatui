'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const { createScrollFocusWorkflow } = require('../../client/app/scroll-focus-workflow');

function defineMetric(element, name, value) {
  Object.defineProperty(element, name, { configurable: true, get: () => value, set: next => { value = Number(next) || 0; } });
}

function createScrollFixture({ outputRect = { top: 120, bottom: 300 }, later = false, omitDependencyGetComputedStyle = false, welcomeOnly = false } = {}) {
  const laterMarkup = later ? '<article class="message assistant"><div class="content"></div></article>' : '';
  const messageMarkup = welcomeOnly
    ? '<div class="empty-welcome"></div>'
    : `<article class="message assistant" data-streaming="1" data-session-id="session-a"><div class="content"></div></article>${laterMarkup}`;
  const dom = new JSDOM(`
    <main>
      <section id="messages">${messageMarkup}</section>
      <form class="composer"></form>
      <button id="resumeStreamBtn" type="button"></button>
    </main>
  `);
  const { document } = dom.window;
  const messages = document.getElementById('messages');
  const output = messages.querySelector('.message');
  const composer = document.querySelector('.composer');
  const mutationObservers = [];
  const resizeObservers = [];
  const rafCallbacks = new Map();
  let nextRafId = 0;

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      mutationObservers.push(this);
    }
    observe() {}
    disconnect() {}
  }

  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.targets = [];
      this.disconnected = false;
      resizeObservers.push(this);
    }
    observe(target) { this.targets.push(target); }
    disconnect() { this.disconnected = true; }
    trigger() { if (!this.disconnected) this.callback([]); }
  }

  const fakeWindow = {
    MutationObserver: FakeMutationObserver,
    ResizeObserver: FakeResizeObserver,
    requestAnimationFrame(callback) {
      const id = ++nextRafId;
      rafCallbacks.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id) { rafCallbacks.delete(id); },
    innerHeight: 600,
    getComputedStyle: () => ({ overflowY: 'auto', getPropertyValue: () => '168px' }),
  };

  let scrollTop = 0;
  defineMetric(messages, 'scrollTop', scrollTop);
  Object.defineProperty(messages, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: value => { scrollTop = Number(value) || 0; },
  });
  defineMetric(messages, 'scrollHeight', 2_000);
  defineMetric(messages, 'clientHeight', 500);
  messages.getBoundingClientRect = () => ({ top: 0, bottom: 500, left: 0, right: 900, width: 900, height: 500 });
  if (output) output.getBoundingClientRect = () => ({ ...outputRect, left: 80, right: 820, width: 740, height: outputRect.bottom - outputRect.top });
  composer.getBoundingClientRect = () => ({ top: 500, bottom: 580, left: 80, right: 820, width: 740, height: 80 });

  const state = {
    activeSessionId: 'session-a',
    activeOutputSessions: new Map(),
    busySessions: new Set(['session-a']),
    activeOutputNode: null,
    autoScrollLocked: false,
    bottomScrollLocked: false,
    userScrollLocked: false,
    streamFocusLocked: false,
    userScrolledAway: false,
    programmaticScrollUntil: 0,
    lastMessageScrollTop: 0,
    resumeButtonSuppressUntil: 0,
    outputPinSuppressUntil: 0,
    scrollVersion: 0,
  };
  const workflow = createScrollFocusWorkflow({
    state,
    window: fakeWindow,
    document,
    innerHeight: 600,
    ...(omitDependencyGetComputedStyle ? {} : { getComputedStyle: () => ({ overflowY: 'auto', getPropertyValue: () => '168px' }) }),
    getActiveRun: () => ({ token: 'run-a' }),
    $: id => document.getElementById(id),
  });

  const flushRafs = () => {
    const callbacks = [...rafCallbacks.values()];
    rafCallbacks.clear();
    callbacks.forEach(callback => callback());
  };

  const setOutputRect = next => Object.assign(outputRect, next);
  return { dom, document, state, workflow, messages, output, outputRect, setOutputRect, laterNode: messages.querySelectorAll('.message')[1] || null, mutationObservers, resizeObservers, rafCallbacks, flushRafs, fakeWindow };
}

function testStreamFollowCanAcquireBeforeRenderWithoutPinningStaleGeometry() {
  const { state, workflow, messages, output } = createScrollFixture({ outputRect: { top: 220, bottom: 420 } });
  messages.scrollTop = 140;

  workflow.armStreamingOutputFocus('session-a', output, {
    clearStaleFocus: true,
    tailLock: false,
  });

  assert.strictEqual(state.streamFocusLocked, true);
  assert.strictEqual(state.activeOutputNode, output);
  assert.strictEqual(messages.scrollTop, 140,
    'stream focus acquisition must not scroll using the pre-render message height');
}

function testHistoricalStreamDoesNotRaceTheSessionTailLock() {
  const { document, state, workflow, messages, output, mutationObservers } = createScrollFixture();
  workflow.activateBottomScrollLock();
  assert.strictEqual(mutationObservers.length, 1, 'the normal tail lock must have installed its mutation observer');

  messages.scrollTop = 220;
  workflow.armStreamingOutputFocus('session-a', output, { clearStaleFocus: true, tailLock: false });
  assert.strictEqual(state.streamFocusLocked, true);
  assert.strictEqual(state.bottomScrollLocked, false, 'a historical replacement must not retain a competing session-tail lock');
  assert.strictEqual(output.dataset.streamTailLock, '0');
  const outputAnchorScrollTop = messages.scrollTop;

  mutationObservers[0].callback([{ type: 'childList', addedNodes: [document.createElement('span')], removedNodes: [] }]);
  assert.strictEqual(messages.scrollTop, outputAnchorScrollTop,
    'stream growth in a historical replacement must not snap the viewport to the unrelated session tail');
}

function testNormalStreamingOutputDoesNotRaceTheSessionTailLock() {
  const { document, state, workflow, messages, output, mutationObservers } = createScrollFixture();
  workflow.activateBottomScrollLock();
  messages.scrollTop = 220;

  workflow.armStreamingOutputFocus('session-a', output, { clearStaleFocus: true });

  assert.strictEqual(state.bottomScrollLocked, false,
    'a normal streaming response must use the live-output anchor as its only scroll writer');
  assert.strictEqual(output.dataset.streamTailLock, '0');
  const outputAnchorScrollTop = messages.scrollTop;
  mutationObservers[0].callback([{ type: 'childList', addedNodes: [document.createElement('span')], removedNodes: [] }]);
  assert.strictEqual(messages.scrollTop, outputAnchorScrollTop,
    'a tail stream must not let the session-tail observer pull every visible message after a token update');
}

function testRecoveredHistoricalStreamInfersItsNonTailPlacement() {
  const { state, workflow, output } = createScrollFixture({ later: true });
  workflow.armStreamingOutputFocus('session-a', output, { clearStaleFocus: true });
  assert.strictEqual(state.bottomScrollLocked, false,
    'recovered streams with later message nodes must infer historical placement instead of restoring a conflicting tail lock');
  assert.strictEqual(output.dataset.streamTailLock, '0');
}

function testResumeOutputAnchorsToHistoricalStreamingMessage() {
  const { state, workflow, messages, output } = createScrollFixture({ outputRect: { top: 900, bottom: 1_100 }, later: true });
  workflow.armStreamingOutputFocus('session-a', output, { clearStaleFocus: true, tailLock: false });
  state.userScrollLocked = true;
  messages.scrollTop = 200;

  workflow.resumeActiveOutputFocus();

  assert.strictEqual(messages.scrollTop, 872,
    'continue output must align the historical streaming message end with the output target in one movement instead of stopping at an intermediate viewport position');
  assert.strictEqual(state.bottomScrollLocked, false, 'resuming a historical stream must preserve its no-tail-lock policy');
  assert.strictEqual(state.userScrollLocked, false);
}

function testResumeOutputAnchorsPartiallyVisibleStreamingMessageOnFirstClick() {
  const { state, workflow, messages, output } = createScrollFixture({ later: true });
  workflow.armStreamingOutputFocus('session-a', output, { clearStaleFocus: true, tailLock: false });
  output.getBoundingClientRect = () => {
    const top = 80 - messages.scrollTop;
    return { top, bottom: top + 380, left: 80, right: 820, width: 740, height: 380 };
  };
  state.userScrollLocked = true;
  messages.scrollTop = 200;

  workflow.resumeActiveOutputFocus();

  assert.strictEqual(messages.scrollTop, 32,
    'continue output must anchor the visible historical stream end on the first click rather than treating overlap as already focused');
}

function testResumeFromAboveViewportTargetsTheOutputEndInOneMove() {
  const { state, workflow, messages, output } = createScrollFixture({ later: true });
  output.getBoundingClientRect = () => {
    const top = 1_000 - messages.scrollTop;
    return { top, bottom: top + 300, left: 80, right: 820, width: 740, height: 300 };
  };
  workflow.armStreamingOutputFocus('session-a', output, { clearStaleFocus: true, tailLock: false });
  state.userScrollLocked = true;
  messages.scrollTop = 1_400;

  workflow.resumeActiveOutputFocus();

  assert.strictEqual(messages.scrollTop, 872,
    'continue output must move an above-viewport historical stream directly to its end target instead of first parking it near the viewport top');
}

function testResumeUsesWindowComputedStyleWhenNoDependencyIsInjected() {
  const previousGetComputedStyle = global.getComputedStyle;
  global.getComputedStyle = () => ({ overflowY: 'auto', getPropertyValue: () => '168px' });
  try {
    const { state, workflow, messages, output } = createScrollFixture({ later: true, omitDependencyGetComputedStyle: true });
    workflow.armStreamingOutputFocus('session-a', output, { clearStaleFocus: true, tailLock: false });
    output.getBoundingClientRect = () => {
      const top = 80 - messages.scrollTop;
      return { top, bottom: top + 380, left: 80, right: 820, width: 740, height: 380 };
    };
    state.userScrollLocked = true;
    messages.scrollTop = 200;

    assert.doesNotThrow(() => workflow.resumeActiveOutputFocus(),
      'the resume path must use the browser getComputedStyle API when the workflow dependency is not injected');
    assert.strictEqual(messages.scrollTop, 32);
  } finally {
    if (previousGetComputedStyle === undefined) delete global.getComputedStyle;
    else global.getComputedStyle = previousGetComputedStyle;
  }
}

function testResumeCancelsQueuedTokenPinBeforeAnchoring() {
  const { state, workflow, messages, output, flushRafs } = createScrollFixture({ later: true });
  workflow.armStreamingOutputFocus('session-a', output, { clearStaleFocus: true, tailLock: false });
  output.getBoundingClientRect = () => {
    const top = 80 - messages.scrollTop;
    return { top, bottom: top + 600, left: 80, right: 820, width: 740, height: 600 };
  };
  workflow.scrollToActiveOutput(output, { force: true, active: true, tailLock: false });
  state.userScrollLocked = true;
  messages.scrollTop = 200;

  workflow.resumeActiveOutputFocus();
  assert.strictEqual(messages.scrollTop, 252, 'the first click must place the historical message end at the output target');
  flushRafs();
  assert.strictEqual(messages.scrollTop, 252,
    'a token pin queued before the click must be cancelled instead of undoing the first-click end anchor');
}

function testHistoricalStreamingKeepsLaterMessagesStableAtTheOutputEnd() {
  const { workflow, messages, output, laterNode, flushRafs } = createScrollFixture({ later: true });
  let height = 600;
  output.getBoundingClientRect = () => {
    const top = 400 - messages.scrollTop;
    return { top, bottom: top + height, left: 80, right: 820, width: 740, height };
  };
  laterNode.getBoundingClientRect = () => {
    const top = 400 + height + 26 - messages.scrollTop;
    return { top, bottom: top + 200, left: 80, right: 820, width: 740, height: 200 };
  };
  workflow.armStreamingOutputFocus('session-a', output, { clearStaleFocus: true, tailLock: false });
  messages.scrollTop = 364;

  workflow.scrollToActiveOutput(output, { force: true, active: true, tailLock: false });
  flushRafs();
  assert.strictEqual(messages.scrollTop, 572,
    'a historical stream must align its latest output end directly with the output target instead of using a separate above-viewport correction');
  const laterMessageTop = laterNode.getBoundingClientRect().top;

  height += 160;
  workflow.scrollToActiveOutput(output, { force: true, active: true, tailLock: false });
  flushRafs();
  assert.strictEqual(messages.scrollTop, 732,
    'each streamed growth frame must advance by the output-end growth only');
  assert.strictEqual(laterNode.getBoundingClientRect().top, laterMessageTop,
    'following an in-place historical stream end must keep later messages at a stable viewport position instead of making them flash');
}

function testResumeFirstClickCommitsPersistentLiveOutputAnchor() {
  const { state, workflow, messages, output } = createScrollFixture({ later: true });
  let height = 600;
  output.getBoundingClientRect = () => {
    const top = 80 - messages.scrollTop;
    return { top, bottom: top + height, left: 80, right: 820, width: 740, height };
  };

  workflow.armStreamingOutputFocus('session-a', output, { clearStaleFocus: true, tailLock: false });
  state.userScrollLocked = true;
  messages.scrollTop = 200;

  workflow.resumeActiveOutputFocus();

  assert.strictEqual(messages.scrollTop, 252,
    'the first continue click must align the live message end immediately');
  assert.strictEqual(state.streamFocusLocked, true,
    'the first continue click must acquire the persistent live-output focus state');
  assert.strictEqual(state.userScrollLocked, false,
    'the first continue click must release manual-scroll suppression for the active stream');
  assert.strictEqual(state.activeOutputNode, output,
    'the anchor must remain the streaming message, not the session tail');

  height += 160;
  workflow.commitStreamingOutput(output, { sessionId: 'session-a', tailLock: false });

  assert.strictEqual(messages.scrollTop, 412,
    'the next token must reuse the first-click live-message-end anchor without requiring a second click');
  assert.strictEqual(state.streamFocusLocked, true,
    'the persistent anchor must survive the next streamed render');
}


function testResumeFirstClickProgrammaticScrollIsNotMisreadAsManualIntent() {
  const { state, workflow, messages, output } = createScrollFixture({ later: true });
  let height = 600;
  output.getBoundingClientRect = () => {
    const top = 80 - messages.scrollTop;
    return { top, bottom: top + height, left: 80, right: 820, width: 740, height };
  };

  workflow.armStreamingOutputFocus('session-a', output, { clearStaleFocus: true, tailLock: false });

  // The user wheels up to read earlier history while the stream follows. The
  // wheel gesture opens the manual-scroll intent window and releases the
  // auto-follow lock, which is what makes the continue-output button appear.
  workflow.markManualMessageScroll({ type: 'wheel', deltaY: -120, target: output, currentTarget: messages });
  messages.scrollTop = 200;
  // The native scroll event that follows the wheel still lands inside the
  // manual-intent window.
  workflow.markManualMessageScroll({ type: 'scroll', target: output, currentTarget: messages });
  assert.strictEqual(state.userScrollLocked, true, 'scrolling away must release the follow lock so the button can show');

  // First click on the continue-output button. It aligns the live message end
  // and opens a programmatic-scroll window for the scroll write it performs.
  workflow.resumeActiveOutputFocus();
  assert.strictEqual(messages.scrollTop, 252, 'the first continue click must align the live message end');

  // The browser reports the click's programmatic scroll event. Even though the
  // earlier wheel gesture is still inside the manual-intent window, this scroll
  // is programmatic and must not be misread as a second manual scroll that
  // releases the just-acquired anchor again.
  workflow.markManualMessageScroll({ type: 'scroll', target: output, currentTarget: messages });
  assert.strictEqual(state.userScrollLocked, false,
    'the first-click programmatic scroll must not be mistaken for a new manual scroll');
  assert.strictEqual(state.streamFocusLocked, true,
    'the first click must keep the persistent live-output focus after its own scroll event');

  height += 160;
  workflow.commitStreamingOutput(output, { sessionId: 'session-a', tailLock: false });
  assert.strictEqual(messages.scrollTop, 412,
    'the next token must keep following the first-click output-end anchor without requiring a second click');
}

function testHistoricalResumeEndAnchorSurvivesTheNextToken() {
  const { state, workflow, messages, output, flushRafs } = createScrollFixture({ later: true });
  output.getBoundingClientRect = () => {
    const top = 80 - messages.scrollTop;
    return { top, bottom: top + 600, left: 80, right: 820, width: 740, height: 600 };
  };
  workflow.armStreamingOutputFocus('session-a', output, { clearStaleFocus: true, tailLock: false });
  state.userScrollLocked = true;
  messages.scrollTop = 200;

  workflow.resumeActiveOutputFocus();
  assert.strictEqual(messages.scrollTop, 252,
    'the first continue-output click must place the historical live message end at the output target');

  workflow.scrollToActiveOutput(output, { force: true, active: true, tailLock: false });
  flushRafs();
  assert.strictEqual(messages.scrollTop, 252,
    'the next token must preserve the first-click output-end anchor instead of replacing it with a second anchor mode');
}

function testHistoricalEndAnchorKeepsContinueButtonFocused() {
  const { workflow, messages, output } = createScrollFixture({ later: true });
  output.getBoundingClientRect = () => {
    const top = 400 - messages.scrollTop;
    return { top, bottom: top + 600, left: 80, right: 820, width: 740, height: 600 };
  };
  messages.scrollTop = 572;

  assert.strictEqual(workflow.isNodeAwayFromOutputFocus(output), false,
    'a historical live message whose end is at the output target is already focused even when its top is above the viewport');
}

function testTailStreamingStillPinsTheOutputBottom() {
  const { workflow, messages, output, flushRafs } = createScrollFixture();
  output.getBoundingClientRect = () => {
    const top = 80 - messages.scrollTop;
    return { top, bottom: top + 600, left: 80, right: 820, width: 740, height: 600 };
  };
  workflow.armStreamingOutputFocus('session-a', output, { clearStaleFocus: true, tailLock: false });
  messages.scrollTop = 44;

  workflow.scrollToActiveOutput(output, { force: true, active: true, tailLock: false });
  flushRafs();

  assert.strictEqual(messages.scrollTop, 252,
    'a normal tail stream must continue to follow its latest output at the bottom target');
}

function testProgrammaticStreamScrollNeverRearmsTailLock() {
  const { state, workflow, messages, output } = createScrollFixture();
  workflow.armStreamingOutputFocus('session-a', output, { clearStaleFocus: true, tailLock: false });
  workflow.setMessagesProgrammaticScroll(1_000);
  messages.scrollTop = 1_500;

  workflow.markManualMessageScroll({ type: 'scroll', target: messages, currentTarget: messages });

  assert.strictEqual(state.bottomScrollLocked, false,
    'a programmatic stream scroll at the physical bottom must not resurrect the competing tail observer');
}

function testStreamingHoverKeepsScrollerWidthStable() {
  const css = fs.readFileSync(path.join(__dirname, '../../styles/flat-theme.css'), 'utf8');
  assert.match(css, /\.messages\{[\s\S]{0,500}scrollbar-gutter:stable!important;[\s\S]{0,500}overflow-anchor:none!important;/,
    'the streaming message scroller must reserve its scrollbar gutter so hover-revealed scrollbars cannot rewrap live text and cause a render/scroll flicker loop');
}

function testMessageViewportStopsAboveComposerAndScrollsAtLimit() {
  const css = fs.readFileSync(path.join(__dirname, '../../styles/flat-theme.css'), 'utf8');
  const scrollerRule = css.match(/\.messages\{([^{}]*scrollbar-gutter:stable!important;[^{}]*)\}/);
  assert.ok(scrollerRule, 'the final message scroller rule must remain present');
  const body = scrollerRule[1].replace(/\s+/g, '');
  assert.ok(
    body.includes('height:calc(100%-var(--composer-safe-bottom,168px))!important;')
      && body.includes('max-height:calc(100%-var(--composer-safe-bottom,168px))!important;'),
    'the message scroller must end above the fixed composer using the runtime measured safe-area variable',
  );
  assert.ok(
    body.includes('padding-bottom:44px!important;')
      && body.includes('scroll-padding-bottom:44px!important;'),
    'the message scroller must reserve only the final output breathing gap instead of the composer height as bottom padding',
  );
  assert.ok(!body.includes('height:100%!important;'), 'the message scroller must not keep full-viewport height');
}

function testConnectedOutputCannotBeClaimedByBackgroundSession() {
  const { state, workflow, output } = createScrollFixture();
  workflow.setActiveOutputForSession('session-background', output);
  assert.strictEqual(output.dataset.sessionId, 'session-a', 'a live DOM node must keep its owning session identity');
  assert.strictEqual(state.activeOutputSessions.has('session-background'), false, 'a background session must not claim the active DOM node');
  assert.strictEqual(state.activeOutputNode, null, 'a rejected background claim must not replace the active output node');
}

function testStaleAsyncLayoutCannotClaimAnotherLiveOutput() {
  const { document, state, workflow, messages, output } = createScrollFixture();
  const active = document.createElement('article');
  active.className = 'message assistant';
  active.dataset.streaming = '1';
  active.dataset.sessionId = 'session-a';
  active.innerHTML = '<div class="content"></div>';
  messages.appendChild(active);
  active.getBoundingClientRect = () => ({ top: 320, bottom: 460, left: 80, right: 820, width: 740, height: 140 });
  workflow.setActiveOutputForSession('session-a', active);
  state.streamFocusLocked = true;
  messages.scrollTop = 250;
  const scrollTopBeforeStaleLayout = messages.scrollTop;

  const pinned = workflow.commitStreamingOutput(output, {
    margin: 72,
    sessionId: 'session-a',
    requireActive: true,
    requireFollow: true,
  });

  assert.strictEqual(pinned, false, 'a stale renderer layout callback must not write the active output anchor');
  assert.strictEqual(state.activeOutputNode, active, 'a stale callback must not replace the current live output owner');
  assert.strictEqual(messages.scrollTop, scrollTopBeforeStaleLayout, 'a stale callback must not move the viewport');
}

function testChatStreamingUsesTheLiveOutputAnchorInsteadOfTailLock() {
  const chatSource = fs.readFileSync(path.join(__dirname, '../../client/app/chat-workflow.js'), 'utf8');
  const messageSource = fs.readFileSync(path.join(__dirname, '../../client/app/message-workflow.js'), 'utf8');
  const appSource = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');
  const resumeSource = fs.readFileSync(path.join(__dirname, '../../client/app/job-resume-workflow.js'), 'utf8');
  assert.ok(chatSource.includes('streamTailLock=!1'),
    'chat streams must opt out of the competing session-tail lock from their first frame');
  assert.ok(chatSource.includes('tailLock:streamTailLock'),
    'the chat workflow must pass the live-output scroll policy into the shared scroll focus workflow');
  assert.ok(messageSource.includes('const commitLiveOutput = (node, options = {}) => commitStreamingOutput(node, {'),
    'every chat streaming path must converge on the shared live-output commit helper');
  assert.ok(messageSource.includes('tailLock: options.tailLock === true'),
    'stream updates without an explicit tail-lock opt-in must keep the live output as the only scroll writer');
  assert.ok(messageSource.includes('requireActive: options.requireActive === true') && messageSource.includes('requireFollow: options.requireFollow === true'),
    'async layout commits must retain the current output owner and respect manual scrolling');
  assert.ok(messageSource.includes('commitLiveOutput(e, { tailLock: s.tailLock === true, sessionId: streamSessionId })'),
    'new, regenerated, and edited chat streams must commit the same live-message-end anchor after local rendering');
  assert.ok(messageSource.includes('!state.streamFocusLocked || s.forceStreamFocus'),
    'regenerated and edited streams must reacquire the output anchor even when the same node was already marked active before rendering');
  assert.ok(messageSource.includes('e.__streamCanonicalPlacement'),
    'canonical message placement must be private stream state rather than a per-token list mutation');
  assert.strictEqual((messageSource.match(/pinActiveOutputToAnchor\(e, \{ margin: 72 \}\)/g) || []).length, 1,
    'stream completion must commit the placement-aware anchor exactly once instead of pinning frame by frame');
  assert.ok(!messageSource.includes('requestAnimationFrame?.(pinFinal)'),
    'completion must not schedule a second delayed anchor correction');
  assert.ok(appSource.includes('function pinActiveOutputToAnchor(e,t={}){return getScrollFocusWorkflow().pinActiveOutputToAnchor(e,t)}'),
    'the browser entry point must inject the placement-aware output anchor into message finalization');
  assert.ok(appSource.includes('function commitStreamingOutput(e,t={}){return getScrollFocusWorkflow().commitStreamingOutput(e,t)}'),
    'the browser entry point must expose the same streaming commit path to every renderer');
  assert.strictEqual((resumeSource.match(/tailLock: !1/g) || []).length, 3,
    'recovered image and chat streams must also disable the competing session-tail lock');
}

function testEmptyWelcomeNeverAdoptsSessionTailBottomLock() {
  const { workflow, messages, state, flushRafs } = createScrollFixture({ welcomeOnly: true });
  state.bottomScrollLocked = true;

  workflow.scheduleSessionTailFocusAfterLayout({ instantBottom: true });
  flushRafs();
  flushRafs();
  flushRafs();

  assert.strictEqual(state.bottomScrollLocked, false,
    'an empty welcome must release a stale session-tail lock instead of auto-following its overflow');
  assert.strictEqual(messages.scrollTop, 0,
    'an empty welcome must stay anchored at the top when its content is taller than the tablet viewport');

  workflow.scheduleSessionTailFocus({ instantBottom: true });
  flushRafs();
  assert.strictEqual(messages.scrollTop, 0,
    'direct session-tail focus must not pull an empty welcome to its bottom');
}

function testActiveOutputSettlementStopsFramePollingAndReactsToLateResize() {
  const fixture = createScrollFixture({ outputRect: { top: 120, bottom: 420 } });
  const { workflow, output, state, messages, rafCallbacks, resizeObservers, setOutputRect, flushRafs, fakeWindow } = fixture;
  const previousWindow = global.window;
  global.window = fakeWindow;
  try {
    messages.scrollTop = 100;
    workflow.settleActiveOutput(output, { margin: 72, timeoutMs: 1000 });

    assert.strictEqual(resizeObservers.length, 1, 'terminal settlement must observe late layout growth');
    flushRafs();
    flushRafs();
    flushRafs();
    assert.strictEqual(rafCallbacks.size, 0,
      'stable layout must not keep scheduling scroll pins for the entire settlement window');

    const beforeLateResize = messages.scrollTop;
    setOutputRect({ bottom: 500 });
    resizeObservers[0].trigger();
    assert.strictEqual(rafCallbacks.size, 1, 'a late resize must coalesce into one follow-up pin');
    flushRafs();
    assert.ok(messages.scrollTop > beforeLateResize,
      'a late height change must still re-anchor the live output end');

    const settledScrollTop = messages.scrollTop;
    state.userScrollLocked = true;
    setOutputRect({ bottom: 650 });
    resizeObservers[0].trigger();
    flushRafs();
    assert.strictEqual(messages.scrollTop, settledScrollTop,
      'a late resize must never pull back a user who scrolled away');
  } finally {
    if (previousWindow === undefined) delete global.window;
    else global.window = previousWindow;
  }
}

module.exports = [
  testStreamFollowCanAcquireBeforeRenderWithoutPinningStaleGeometry,
  testHistoricalStreamDoesNotRaceTheSessionTailLock,
  testNormalStreamingOutputDoesNotRaceTheSessionTailLock,
  testRecoveredHistoricalStreamInfersItsNonTailPlacement,
  testResumeOutputAnchorsToHistoricalStreamingMessage,
  testResumeOutputAnchorsPartiallyVisibleStreamingMessageOnFirstClick,
  testResumeFromAboveViewportTargetsTheOutputEndInOneMove,
  testResumeUsesWindowComputedStyleWhenNoDependencyIsInjected,
  testResumeCancelsQueuedTokenPinBeforeAnchoring,
  testResumeFirstClickCommitsPersistentLiveOutputAnchor,
  testResumeFirstClickProgrammaticScrollIsNotMisreadAsManualIntent,
  testHistoricalStreamingKeepsLaterMessagesStableAtTheOutputEnd,
  testHistoricalResumeEndAnchorSurvivesTheNextToken,
  testHistoricalEndAnchorKeepsContinueButtonFocused,
  testTailStreamingStillPinsTheOutputBottom,
  testProgrammaticStreamScrollNeverRearmsTailLock,
  testStreamingHoverKeepsScrollerWidthStable,
  testMessageViewportStopsAboveComposerAndScrollsAtLimit,
  testConnectedOutputCannotBeClaimedByBackgroundSession,
  testStaleAsyncLayoutCannotClaimAnotherLiveOutput,
  testChatStreamingUsesTheLiveOutputAnchorInsteadOfTailLock,
  testEmptyWelcomeNeverAdoptsSessionTailBottomLock,
  testActiveOutputSettlementStopsFramePollingAndReactsToLateResize,
];
