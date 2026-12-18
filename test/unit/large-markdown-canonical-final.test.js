'use strict';

const assert = require('assert');
const { JSDOM } = require('jsdom');
const markdownEngine = require('../../client/app/markdown/markdown-engine');
const finalRendererFeature = require('../../client/features/messages/markdown-final-renderer');
const displayItems = require('../../client/app/display-items');
const messageWorkflow = require('../../client/app/message-workflow');
const markdownLiveStream = require('../../client/features/messages/markdown-live-stream');

async function drainScheduled(queue) {
  let guard = 0;
  while (queue.length || guard < 3) {
    while (queue.length) {
      const callback = queue.shift();
      callback({ timeRemaining: () => 50 });
      await Promise.resolve();
    }
    await Promise.resolve();
    guard += 1;
  }
}

function parsedInnerHtml(document, html) {
  const template = document.createElement('template');
  template.innerHTML = String(html || '');
  return template.innerHTML;
}

async function testLargeMarkdownUsesOneCanonicalParseAndOffscreenMount() {
  const previousWindow = global.window;
  const previousDocument = global.document;
  const dom = new JSDOM('<!doctype html><body><main id="messages"><article class="message assistant"><div class="content"><div data-live-preview="1">Streaming preview</div></div></article></main></body>');
  global.window = dom.window;
  global.document = dom.window.document;
  try {
    const document = dom.window.document;
    const message = document.querySelector('.message');
    const content = message.querySelector('.content');
    const preview = content.firstElementChild;
    const scheduled = [];
    const rows = Array.from({ length: 220 }, (_, index) => `| Row ${index + 1} | **${index + 1}** |`).join('\n');
    const source = `Intro line one\nIntro line two\n\n| Name | Value |\n| --- | ---: |\n${rows}\n\nAfter line one\nAfter line two`;
    let renderCount = 0;
    let renderedSource = '';
    const renderer = finalRendererFeature.createMarkdownFinalRenderer({
      state: { userScrollLocked: true },
      document,
      requestIdleCallback: callback => { scheduled.push(callback); return scheduled.length; },
      setTimeout: callback => { scheduled.push(callback); return scheduled.length; },
      renderMarkdown: value => { renderCount += 1; renderedSource = value; return markdownEngine.renderMarkdown(value); },
      enhanceRenderedMarkdown: () => Promise.resolve([]),
      resetMessageActionStates: () => {},
      bindInlineCopyButtons: () => {},
      hydrateMessageMedia: () => {},
      cleanupGeneratedImageNumberArtifacts: () => {},
      getMessagesRoot: () => document.getElementById('messages'),
    });

    assert.strictEqual(renderer.renderProgressively(message, source, 'large-hash'), true);
    assert.strictEqual(content.firstElementChild, preview, 'the visible streaming preview should remain until the canonical offscreen tree is ready');
    assert.strictEqual(renderCount, 0, 'large canonical parsing should begin on the scheduled path rather than block stream completion');

    await drainScheduled(scheduled);

    const canonical = parsedInnerHtml(document, markdownEngine.renderMarkdown(source));
    assert.strictEqual(renderCount, 1, 'the complete large Markdown source must be parsed exactly once');
    assert.strictEqual(renderedSource, source);
    assert.strictEqual(content.innerHTML, canonical, 'the progressively mounted result must equal a refresh-time canonical render');
    assert.strictEqual(message.dataset.renderedHash, 'large-hash');
    assert.ok(!message.dataset.progressiveRendering);
    assert.ok(!document.querySelector('[data-progressive-stage]'), 'the offscreen stage should be removed after the atomic swap');
  } finally {
    global.window = previousWindow;
    global.document = previousDocument;
  }
}

function testLargeMarkdownParserUnitIsNeverSplitBySourceBoundaries() {
  const source = 'Paragraph one\nparagraph continuation\n\n- item one\n- item two\n\n| A | B |\n| --- | --- |\n| 1 | 2 |';
  assert.deepStrictEqual(finalRendererFeature.splitMarkdownRenderChunks(source), [source], 'source chunks must not be parsed independently because Markdown context crosses line and block boundaries');
}


function createLiveMessageFixture() {
  const dom = new JSDOM('<!doctype html><html><body><main id="messages"><article id="live-output" class="message assistant" data-session-id="session-a" data-response-index="1"><div class="bubble"><div class="content markdown-body"><p data-live-preview="1">Streaming preview</p></div></div></article></main></body></html>');
  const { document } = dom.window;
  const messages = document.getElementById('messages');
  const output = document.getElementById('live-output');
  const content = output.querySelector('.content');
  const state = {
    activeSessionId: 'session-a',
    activeOutputNode: output,
    activeOutputSessions: new Map([['session-a', output]]),
    userScrollLocked: false,
    streamFocusLocked: false,
  };
  const progressiveCalls = [];
  const streamRenderer = {
    raw: '',
    finalCalls: 0,
    disposed: false,
    set(value, container) {
      this.raw = String(value || '');
      if (container && !container.querySelector('[data-live-sentinel]')) {
        const sentinel = container.ownerDocument.createElement('p');
        sentinel.dataset.liveSentinel = '1';
        sentinel.textContent = 'stable block';
        const boundary = [...container.childNodes].find(child => child.nodeType === 1 && child.hasAttribute?.('data-markdown-stream-boundary'));
        if (boundary) container.replaceChildren(sentinel, boundary);
        else container.replaceChildren(sentinel);
      }
      return { raw: this.raw, consumed: this.raw.length, tail: '' };
    },
    final(container, value) {
      this.finalCalls += 1;
      this.raw = String(value || '');
      if (container && !container.querySelector('[data-live-sentinel]')) {
        const sentinel = container.ownerDocument.createElement('p');
        sentinel.dataset.liveSentinel = '1';
        sentinel.textContent = 'stable block';
        const boundary = [...container.childNodes].find(child => child.nodeType === 1 && child.hasAttribute?.('data-markdown-stream-boundary'));
        if (boundary) container.insertBefore(sentinel, boundary);
        else container.appendChild(sentinel);
      }
      return { raw: this.raw, mode: 'canonical-final', enhanced: true };
    },
    dispose() { this.disposed = true; },
    getRaw() { return this.raw; },
  };
  const workflow = messageWorkflow.createMessageWorkflow({
    state,
    document,
    window: dom.window,
    $: id => id === 'messages' ? messages : null,
    shouldSuppressRunUi: () => false,
    setActiveOutputForSession: (sessionId, node) => {
      state.activeOutputNode = node;
      state.activeOutputSessions.set(sessionId, node);
    },
    armStreamingOutputFocus: (_sessionId, node) => {
      state.streamFocusLocked = true;
      state.activeOutputNode = node;
    },
    commitStreamingOutput: () => true,
    pinActiveOutputToAnchor: () => true,
    scrollToActiveOutput: () => {},
    shouldFollowScroll: () => true,
    updateResumeStreamButton: () => {},
    renderMarkdown: value => '<p>' + String(value || '') + '</p>',
    chatuiContentHash: value => 'hash:' + String(value || '').length,
    chatuiLogLongTask: () => {},
    requestAnimationFrame: () => {},
    cancelScrollTimer: () => {},
    chatuiShouldLazyRender: () => false,
    chatuiIsNearViewport: () => true,
    setMessageMetaText: () => {},
    reconcileMessageActions: () => {},
    moveImageActionsToMessageActions: () => {},
    bindInlineCopyButtons: () => {},
    enhanceRenderedMarkdown: () => {},
    hydrateMessageMedia: () => {},
    resetMessageActionStates: () => {},
    cleanupGeneratedImageNumberArtifacts: () => {},
    syncWebPreviews: () => {},
  });
  const previous = {
    window: global.window,
    document: global.document,
    ChatUIApp: global.ChatUIApp,
    ChatUIAppDisplayItems: global.ChatUIAppDisplayItems,
    chatuiPerfNow: global.chatuiPerfNow,
  };
  global.window = dom.window;
  global.document = document;
  global.ChatUIAppDisplayItems = displayItems;
  global.chatuiPerfNow = () => 0;
  global.ChatUIApp = {
    markdown: { createStreamingRenderer: () => streamRenderer },
    appContext: {
      getWorkflowModule: name => {
        if (name === 'markdownLiveStream') return markdownLiveStream;
        if (name !== 'markdownFinalRenderer') return null;
        return {
          createMarkdownFinalRenderer: () => ({
            renderProgressively() {
              progressiveCalls.push('render');
              content.replaceChildren(document.createElement('p'));
              return true;
            },
          }),
        };
      },
    },
  };
  dom.window.ChatUIApp = global.ChatUIApp;
  const restore = () => {
    if (previous.window === undefined) delete global.window; else global.window = previous.window;
    if (previous.document === undefined) delete global.document; else global.document = previous.document;
    if (previous.ChatUIApp === undefined) delete global.ChatUIApp; else global.ChatUIApp = previous.ChatUIApp;
    if (previous.ChatUIAppDisplayItems === undefined) delete global.ChatUIAppDisplayItems; else global.ChatUIAppDisplayItems = previous.ChatUIAppDisplayItems;
    if (previous.chatuiPerfNow === undefined) delete global.chatuiPerfNow; else global.chatuiPerfNow = previous.chatuiPerfNow;
    dom.window.close();
  };
  return { dom, document, output, content, state, workflow, streamRenderer, progressiveCalls, restore };
}

function testLiveLargeMarkdownFinalizesThroughItsStreamRendererInsteadOfOffscreenReplacement() {
  const fixture = createLiveMessageFixture();
  try {
    const largeSource = 'line\n'.repeat(2000);
    fixture.workflow.updateMessageContentLight(fixture.output, largeSource, {
      streamKind: 'chat',
      sessionId: 'session-a',
      rawText: largeSource,
      chunk: true,
      tailLock: false,
    });
    const sentinel = fixture.content.querySelector('[data-live-sentinel]');
    assert.ok(sentinel, 'streaming should establish a live DOM block');
    assert.ok(fixture.output.__markdownLiveStream || fixture.output.__markdownStreamingRenderer, 'large live output must be owned by the shared streaming renderer');

    fixture.workflow.updateMessage(fixture.output, largeSource, {
      rawText: largeSource,
      responseIndex: 1,
      metaText: 'RT 1.0s',
      followActive: true,
      settleScroll: false,
    });

    assert.strictEqual(fixture.progressiveCalls.length, 0,
      'completing a live large stream must not swap the whole message through the offscreen replacement renderer');
    assert.strictEqual(fixture.streamRenderer.finalCalls, 1,
      'completion must finalize the renderer that already owns the live DOM');
    assert.strictEqual(fixture.content.querySelector('[data-live-sentinel]'), sentinel,
      'the live block must remain in place across completion');
    assert.strictEqual(fixture.output.__markdownStreamingRenderer, undefined,
      'completed messages must release their streaming renderer');
    assert.ok(!fixture.document.querySelector('[data-progressive-stage]'),
      'live completion must not create an offscreen progressive stage');
  } finally {
    fixture.restore();
  }
}

function testMessageTextUpdatesPreserveLiveMediaBoundary() {
  const fixture = createLiveMessageFixture();
  try {
    const media = fixture.document.createElement('div');
    media.className = 'agent-live-media';
    media.dataset.markdownStreamBoundary = '1';
    media.innerHTML = '<img class="generated-thumb" src="indexeddb://one" />';
    const image = media.querySelector('img');
    fixture.content.replaceChildren(media);

    fixture.workflow.updateMessage(fixture.output, '最终文本', {
      rawText: '最终文本',
      responseIndex: 1,
      metaText: 'RT 1.0s',
    });
    assert.strictEqual(fixture.content.querySelector('[data-markdown-stream-boundary]'), media,
      'a direct final text render must preserve the live media boundary');
    assert.strictEqual(media.querySelector('img'), image, 'the image node must remain untouched');
    assert.strictEqual(fixture.content.lastElementChild, media,
      'rendered text must be inserted before the live media host');

    fixture.workflow.updateMessageContentLight(fixture.output, '下一段文本', {
      streamKind: 'chat',
      sessionId: 'session-a',
      rawText: '下一段文本',
      chunk: true,
      tailLock: false,
    });
    assert.strictEqual(fixture.content.querySelector('[data-markdown-stream-boundary]'), media,
      'starting a streaming renderer must not clear the live media boundary');
    assert.strictEqual(media.querySelector('img'), image, 'starting a text stream must not rebuild delivered images');

    const largeSource = 'line\n'.repeat(2000);
    fixture.workflow.updateMessageContentLight(fixture.output, largeSource, {
      streamKind: 'chat',
      sessionId: 'session-a',
      rawText: largeSource,
      chunk: true,
      tailLock: false,
    });
    assert.strictEqual(fixture.content.querySelector('[data-markdown-stream-boundary]'), media,
      'mounting a large staged live stream must preserve the persistent media boundary');
    assert.strictEqual(media.querySelector('img'), image,
      'large text streaming must keep the delivered image node intact');
  } finally {
    fixture.restore();
  }
}

function testHtmlReplacementDisposesAnyStaleStreamRenderer() {
  const fixture = createLiveMessageFixture();
  try {
    let disposed = 0;
    fixture.output.__markdownStreamingRenderer = { dispose() { disposed += 1; } };
    fixture.output.__markdownLiveStream = { dispose() { disposed += 1; } };

    fixture.workflow.updateMessage(fixture.output, '<p>final html</p>', {
      html: true,
      rawText: 'final html',
      responseIndex: 1,
    });

    assert.strictEqual(disposed, 2,
      'a terminal HTML replacement must dispose both stale streaming renderers');
    assert.strictEqual(fixture.output.__markdownStreamingRenderer, undefined);
    assert.strictEqual(fixture.output.__markdownLiveStream, undefined);
  } finally {
    fixture.restore();
  }
}

module.exports = [
  testLargeMarkdownUsesOneCanonicalParseAndOffscreenMount,
  testLargeMarkdownParserUnitIsNeverSplitBySourceBoundaries,
  testLiveLargeMarkdownFinalizesThroughItsStreamRendererInsteadOfOffscreenReplacement,
  testMessageTextUpdatesPreserveLiveMediaBoundary,
  testHtmlReplacementDisposesAnyStaleStreamRenderer,
];