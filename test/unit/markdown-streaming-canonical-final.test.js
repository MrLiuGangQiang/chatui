'use strict';

const assert = require('assert');
const { JSDOM } = require('jsdom');
const markdownEngine = require('../../client/app/markdown/markdown-engine');
const streaming = require('../../client/app/markdown/browser-streaming-renderer');
const liveStreaming = require('../../client/features/messages/markdown-live-stream');

function withDom(run) {
  const previousWindow = global.window;
  const previousDocument = global.document;
  const dom = new JSDOM('<!doctype html><div id="content" class="markdown-body"></div>');
  global.window = dom.window;
  global.document = dom.window.document;
  try {
    return run(dom.window.document.getElementById('content'));
  } finally {
    global.window = previousWindow;
    global.document = previousDocument;
  }
}

function parsedInnerHtml(document, html) {
  const template = document.createElement('template');
  template.innerHTML = String(html || '');
  return template.innerHTML;
}

function testStreamingCompletionMatchesCanonicalRefreshMarkup() {
  withDom(container => {
    const chunks = [
      'Intro line one\n',
      'Intro line two\n\n',
      '| Name | Value |\n',
      '| --- | --- |\n',
      '| **A** | [Docs](https://example.test) |\n\n',
      '- First item\n',
      '- Second item\n\n',
      'After line one\n',
      'After line two',
    ];
    const source = chunks.join('');
    let finalSourceRenderCount = 0;
    let renderCallCount = 0;
    const render = value => {
      renderCallCount += 1;
      if (value === source) finalSourceRenderCount += 1;
      return markdownEngine.renderMarkdown(value);
    };
    const renderer = streaming.createStreamingRenderer({ renderMarkdown: render, enhance: () => {} });
    for (const chunk of chunks) renderer.append(chunk, container);

    const callsBeforeFinal = renderCallCount;
    const result = renderer.final(container, source);
    const canonical = parsedInnerHtml(container.ownerDocument, markdownEngine.renderMarkdown(source));

    assert.strictEqual(result.mode, 'canonical-final');
    assert.strictEqual(container.innerHTML, canonical, 'stream completion must produce the same canonical DOM as rendering the persisted source after refresh');
    assert.strictEqual(finalSourceRenderCount, 1, 'the complete source should be parsed exactly once at completion');
    assert.strictEqual(renderCallCount - callsBeforeFinal, 1, 'canonical reconciliation must use one final render call rather than a compare-then-rerender cycle');
    assert.strictEqual(container.querySelectorAll('p').length, 2, 'multiline paragraphs should not remain split by streaming chunk boundaries');
    assert.strictEqual(container.querySelectorAll('ul').length, 1, 'adjacent streamed list items should share the canonical list container');
    assert.ok(container.querySelector('table strong') && container.querySelector('table a'), 'table inline Markdown should match the canonical renderer');
  });
}

function testCanonicalFinalAvoidsUnneededDomReplacement() {
  withDom(container => {
    const source = 'Already canonical\n\n';
    let renderCallCount = 0;
    const renderer = streaming.createStreamingRenderer({
      renderMarkdown: value => { renderCallCount += 1; return markdownEngine.renderMarkdown(value); },
      enhance: () => {},
    });
    renderer.append(source, container);
    const paragraph = container.querySelector('p');
    const callsBeforeFinal = renderCallCount;

    const result = renderer.final(container, source);

    assert.strictEqual(result.mode, 'canonical-final-unchanged');
    assert.strictEqual(container.querySelector('p'), paragraph, 'already-canonical DOM should retain node identity and avoid layout replacement');
    assert.strictEqual(renderCallCount - callsBeforeFinal, 1, 'completion should perform only the cacheable canonical lookup/render call');
  });
}

function testLargeUnclosedStreamingTailUsesBoundedPreview() {
  withDom(container => {
    const source = '```text\n' + 'x'.repeat(180000);
    const renderer = streaming.createStreamingRenderer({ renderMarkdown: markdownEngine.renderMarkdown, enhance: () => {} });

    renderer.append(source, container);

    const preview = container.textContent;
    assert.ok(preview.includes('流式预览仅显示最后'), 'an oversized unfinished tail should disclose that its preview is bounded');
    assert.ok(preview.length < 70000, 'the live DOM preview must stay bounded even when the raw stream is much larger');
    assert.strictEqual(renderer.getRaw(), source, 'bounding the preview must not discard canonical source text');
  });
}

function testLargeLiveStreamMountKeepsCollapsedCodeAtTheLatestLine() {
  withDom(container => {
    const previousEnhancer = global.ChatUIMarkdownEnhancer;
    global.ChatUIMarkdownEnhancer = { enhanceCodeExpansion: require('../../client/app/markdown/enhancer').enhanceCodeExpansion };
    Object.defineProperty(container.ownerDocument.defaultView.HTMLPreElement.prototype, 'scrollHeight', { configurable: true, get() { return this.isConnected ? 1000 : 0; } });
    const live = liveStreaming.createMarkdownLiveStream({
      renderMarkdown: markdownEngine.renderMarkdown,
      createStreamingRenderer: streaming.createStreamingRenderer,
    });
    const code = Array.from({ length: 40 }, (_, index) => 'line ' + index).join('\n');
    live.append(container, '```js\n' + code, { force: true });
    const pre = container.querySelector('.code-block pre');
    assert.ok(container.querySelector('.code-block-collapsed'));
    assert.strictEqual(pre.scrollTop, 1000,
      'mounting a large live stream must preserve the collapsed code tail after staging DOM is attached');
    if (previousEnhancer === undefined) delete global.ChatUIMarkdownEnhancer;
    else global.ChatUIMarkdownEnhancer = previousEnhancer;
  });
}
function testDocumentSizedLiveStreamUsesAdaptiveRenderBudget() {
  let now = 0;
  let setCount = 0;
  let previewCount = 0;
  const live = liveStreaming.createMarkdownLiveStream({
    now: () => now,
    createStreamingRenderer: () => ({
      set: value => { setCount += 1; return { raw: value, consumed: 0, tail: '' }; },
      preview: value => { previewCount += 1; return { raw: value, consumed: 0, tail: '' }; },
      final: () => ({}),
    }),
  });
  const large = 'x'.repeat(70000);

  live.append(null, large, { force: true });
  now = 100;
  const deferred = live.append(null, large + 'y');
  now = 120;
  live.append(null, large + 'yz');

  assert.strictEqual(deferred.deferredPreview, true, 'document-sized output should not repaint inside its adaptive budget');
  assert.strictEqual(previewCount, 0, 'deferred document-sized output should avoid preview work entirely');
  assert.strictEqual(setCount, 2, 'the next adaptive cadence boundary should still repaint the latest content');
}

function testStreamingFinalFallsBackWhenReplaceChildrenIsUnavailable() {
  withDom(container => {
    const source = 'Thinking **Markdown**';
    const renderer = streaming.createStreamingRenderer({ renderMarkdown: markdownEngine.renderMarkdown, enhance: () => {} });
    const originalReplaceChildren = container.replaceChildren;
    Object.defineProperty(container, 'replaceChildren', { configurable: true, value: undefined });
    try {
      renderer.final(container, source);
      assert.ok(container.querySelector('strong'), 'final Markdown should render even in webviews without Element.replaceChildren');
      assert.strictEqual(container.textContent.trim(), 'Thinking Markdown');
    } finally {
      Object.defineProperty(container, 'replaceChildren', { configurable: true, value: originalReplaceChildren });
    }
  });
}

function testStreamingBoundaryKeepsParagraphWholeUntilBlankLine() {
  withDom(container => {
    const renderer = streaming.createStreamingRenderer({
      renderMarkdown: markdownEngine.renderMarkdown,
      enhance: () => {},
    });

    renderer.append('第一行\n', container);
    assert.strictEqual(container.querySelectorAll('p').length, 0,
      'a single newline must keep the open paragraph in the streaming tail instead of creating a premature block');
    assert.ok(container.querySelector('.markdown-stream-tail')?.textContent.includes('第一行'),
      'the open paragraph must stay visible while it is streaming');

    renderer.append('第二行\n\n', container);
    assert.strictEqual(container.querySelectorAll('p').length, 1,
      'the blank line must commit the completed paragraph as one canonical block');
    assert.strictEqual(container.querySelectorAll('p br').length, 1,
      'single line breaks inside the completed paragraph must remain visible');
    assert.strictEqual(container.querySelector('.markdown-stream-tail'), null,
      'closing the paragraph must remove the temporary tail node');
  });
}

function testCanonicalFinalPreservesCompletedBlocksAndBoundaryMedia() {
  const previousWindow = global.window;
  const previousDocument = global.document;
  const dom = new JSDOM('<!doctype html><div id="content" class="markdown-body"><div class="agent-live-media" data-markdown-stream-boundary="1"><img class="generated-thumb" src="indexeddb://one"></div></div>');
  global.window = dom.window;
  global.document = dom.window.document;
  try {
    const container = dom.window.document.getElementById('content');
    const media = container.querySelector('[data-markdown-stream-boundary]');
    const mediaImage = media.querySelector('img');
    const renderer = streaming.createStreamingRenderer({
      renderMarkdown: markdownEngine.renderMarkdown,
      enhance: () => {},
    });
    const chunks = [
      '## Heading\n\n',
      'Paragraph one\n',
      'Paragraph two\n\n',
      '| Name | Value |\n| --- | --- |\n| A | 1 |\n\n',
      '~~~js\nconst value = 1;\n~~~\n\n',
      'Tail line',
    ];
    const source = chunks.join('');
    for (const chunk of chunks) renderer.append(chunk, container);

    const heading = container.querySelector('h2');
    const table = container.querySelector('table');
    const codeBlock = container.querySelector('.code-block');
    assert.ok(heading && table && codeBlock, 'completed blocks should exist before finalization');
    const removed = [];
    const observer = new dom.window.MutationObserver(records => {
      for (const record of records) removed.push(...record.removedNodes);
    });
    observer.observe(container, { childList: true, subtree: true });

    const result = renderer.final(container, source);
    observer.disconnect();

    assert.match(result.mode, /^canonical-final/);
    assert.strictEqual(container.querySelector('h2'), heading, 'an unchanged completed heading must keep its DOM node');
    assert.strictEqual(container.querySelector('table'), table, 'an unchanged completed table must keep its DOM node');
    assert.strictEqual(container.querySelector('.code-block'), codeBlock, 'an unchanged completed code block must keep its wrapper and controls');
    assert.ok(!removed.includes(heading), 'finalization must not remove unchanged completed blocks');
    assert.ok(!removed.includes(table), 'finalization must not replace an unchanged table subtree');
    assert.ok(!removed.includes(codeBlock), 'finalization must not rebuild an unchanged enhanced code block');
    assert.strictEqual(container.querySelector('[data-markdown-stream-boundary]'), media,
      'the live media boundary must survive text finalization');
    assert.strictEqual(media.querySelector('img'), mediaImage,
      'the delivered image node must not be recreated at completion');
    assert.strictEqual(container.lastElementChild, media,
      'finalized text blocks must stay before the persistent live media host');
  } finally {
    global.window = previousWindow;
    global.document = previousDocument;
  }
}

module.exports = [
  testStreamingCompletionMatchesCanonicalRefreshMarkup,
  testCanonicalFinalAvoidsUnneededDomReplacement,
  testStreamingBoundaryKeepsParagraphWholeUntilBlankLine,
  testCanonicalFinalPreservesCompletedBlocksAndBoundaryMedia,
  testLargeUnclosedStreamingTailUsesBoundedPreview,
  testDocumentSizedLiveStreamUsesAdaptiveRenderBudget,
  testLargeLiveStreamMountKeepsCollapsedCodeAtTheLatestLine,
  testStreamingFinalFallsBackWhenReplaceChildrenIsUnavailable,
];
