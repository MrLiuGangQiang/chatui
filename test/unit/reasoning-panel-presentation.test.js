'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const formatting = require('../../client/app/formatting');
const reasoning = require('../../client/app/reasoning-workflow');
const staticBundle = require('../../server/services/static-bundle.service');

const ROOT = path.join(__dirname, '../..');

// jsdom re-parses the whole inline stylesheet on every construction (~1.7 s per
// JSDOM over the full bundle). The checked-in bundle is immutable inside one test
// process, so the suite shares one window and each test gets its own mounted
// .message container, removed again via dispose().
let sharedDom = null;

function getSharedDom() {
  if (!sharedDom) {
    const entries = staticBundle.parseAssetManifest(ROOT, ROOT + path.sep, 'css');
    const css = staticBundle.buildBundleBody(entries, 'css').toString('utf8');
    sharedDom = new JSDOM('<style>' + css + '</style><body></body>', { virtualConsole: new VirtualConsole() });
  }
  return sharedDom;
}

function createReasoningFixture(markup = '<div class="content"></div>') {
  const dom = getSharedDom();
  const mount = dom.window.document.createElement('div');
  mount.innerHTML = '<div class="message assistant"><div class="bubble">' + markup + '</div></div>';
  dom.window.document.body.appendChild(mount);
  const message = mount.querySelector('.message');
  const workflow = reasoning.createReasoningWorkflow({
    state: { reasoningMode: true, reasoningType: 'high', activeSessionId: 'session-1' },
    document: dom.window.document,
    renderMarkdown: value => '<p>' + String(value || '') + '</p>',
    scrollToActiveOutput: () => {},
  });
  return { dom, message, workflow, dispose: () => mount.remove() };
}

function testLiveReasoningPanelUsesADistinctTintedSurface() {
  const fixture = createReasoningFixture();
  fixture.workflow.updateReasoning(fixture.message, 'thinking', { done: false });
  const panel = fixture.message.querySelector('.reasoning-panel');
  const panelStyle = fixture.dom.window.getComputedStyle(panel);
  const headStyle = fixture.dom.window.getComputedStyle(panel.querySelector('.reasoning-head'));

  const calmThemeCss = fs.readFileSync(path.join(ROOT, 'styles/calm-theme.css'), 'utf8');
  assert.ok(calmThemeCss.includes('background: var(--chatui-surface-subtle, #eceef1)'),
    'the live thought area must use a restrained neutral-gray surface');
  assert.strictEqual(panelStyle.borderLeftWidth, '0px',
    'the thought area must stay flat without decorative borders');
  assert.strictEqual(panelStyle.borderRadius, '8px');
  assert.strictEqual(panelStyle.backdropFilter, 'none',
    'the thought surface must not keep a glass blur');
  assert.strictEqual(headStyle.backgroundColor, 'rgba(0, 0, 0, 0)',
    'the thought header must remain visually quiet');
  assert.ok(calmThemeCss.includes('var(--chatui-muted-strong, #555b64)'),
    'thought text must remain distinguishable from the final-answer text color');
  fixture.dispose();
}

function testCompletedReasoningCollapsesAndCanBeReopened() {
  const fixture = createReasoningFixture();
  fixture.workflow.updateReasoning(fixture.message, 'step one', { done: false });
  let panel = fixture.message.querySelector('.reasoning-panel');
  assert.strictEqual(panel.dataset.collapsed, '0', 'reasoning must remain open while it is streaming');

  fixture.workflow.updateReasoning(fixture.message, 'step one', { done: true });
  panel = fixture.message.querySelector('.reasoning-panel');
  assert.strictEqual(panel.dataset.collapsed, '1', 'completed reasoning must collapse by default');
  assert.strictEqual(panel.querySelector('.reasoning-toggle').getAttribute('aria-expanded'), 'false');
  assert.strictEqual(fixture.dom.window.getComputedStyle(panel.querySelector('.reasoning-content')).display, 'none');
  assert.match(panel.querySelector('.reasoning-content').textContent, /step one/,
    'collapsing must retain the reasoning content for later inspection');

  panel.querySelector('.reasoning-toggle').click();
  assert.strictEqual(panel.dataset.collapsed, '0', 'the user must be able to reopen completed reasoning');
  assert.strictEqual(panel.querySelector('.reasoning-toggle').getAttribute('aria-expanded'), 'true');
  fixture.dispose();
}

function testDismissingIntentTraceRemovesTheWaitingSurfaceState() {
  const fixture = createReasoningFixture(
    '<details class="intent-reasoning-trace intent-waiting-surface is-running" open><summary><span class="intent-reasoning-title is-current-status">正在处理 已等待 122 秒</span></summary><div class="intent-reasoning-steps"></div></details>',
  );
  const trace = fixture.message.querySelector('.intent-reasoning-trace');

  assert.strictEqual(formatting.dismissIntentReasoningTrace(fixture.message), true);
  assert.strictEqual(fixture.message.querySelector('.intent-reasoning-trace'), null,
    'the waiting surface must disappear when upstream output starts');
  fixture.dispose();
}

function testStreamingReasoningKeepsFullTextOffDomAttributesUntilDone() {
  const fixture = createReasoningFixture();
  const partial = 'reasoning '.repeat(20000);

  fixture.workflow.updateReasoning(fixture.message, partial, { done: false });
  assert.strictEqual(fixture.message.dataset.reasoningText, undefined,
    'streaming reasoning must not rewrite the complete text into a DOM attribute for every token');
  assert.strictEqual(fixture.message.__chatuiReasoningText, partial,
    'the full live reasoning must remain available in memory');

  fixture.workflow.updateReasoning(fixture.message, partial, { done: true });
  assert.strictEqual(fixture.message.dataset.reasoningText, partial,
    'completed reasoning must publish the final text for durability consumers');
  fixture.dispose();
}

function testUnchangedStreamingReasoningDoesNotRerender() {
  const fixture = createReasoningFixture();
  fixture.workflow.updateReasoning(fixture.message, 'thinking', { done: false });
  const body = fixture.message.querySelector('.reasoning-content');
  const renderer = body.__reasoningStreamingRenderer;
  assert.ok(renderer?.set, "streaming reasoning must retain its renderer");
  let renders = 0;
  const originalSet = renderer.set.bind(renderer);
  renderer.set = (...args) => { renders += 1; return originalSet(...args); };

  fixture.workflow.updateReasoning(fixture.message, 'thinking', { done: false });
  assert.strictEqual(renders, 0,
    "unchanged reasoning must not rerender on every unrelated content token");
  fixture.workflow.updateReasoning(fixture.message, 'thinking more', { done: false });
  assert.strictEqual(renders, 1, "changed reasoning must still render");
  fixture.dispose();
}

function testLivePendingReasoningCompletesOnAnswerStartAndStaysIdempotent() {
  const previousChatUIApp = global.ChatUIApp;
  let finalCalls = 0;
  global.ChatUIApp = {
    markdown: {
      createStreamingRenderer() {
        let raw = '';
        let closed = false;
        return {
          set(value, container) {
            if (closed) return { raw, closed: true };
            raw = String(value || '');
            if (container) container.textContent = raw;
            return { raw, closed: false };
          },
          final(container, value) {
            finalCalls += 1;
            closed = true;
            raw = String(value || '');
            if (container) container.textContent = raw;
            return { raw, closed: true };
          },
          reset(container) {
            closed = false;
            raw = '';
            if (container) container.textContent = '';
          },
          getRaw() { return raw; },
        };
      },
    },
  };
  const fixture = createReasoningFixture();
  fixture.message.dataset.streaming = '1';
  fixture.message.__displayItem = { id: 'live-reasoning', pending: '1' };
  try {
    fixture.workflow.updateReasoning(fixture.message, '可公开的思考摘要', {
      done: false,
      keepReasoning: true,
      forceDisplay: true,
    });
    const panel = fixture.message.querySelector('.reasoning-panel');
    assert.ok(panel, 'the first live reasoning delta must create the thinking panel');
    assert.strictEqual(panel.dataset.collapsed, '0');

    fixture.workflow.updateReasoning(fixture.message, '可公开的思考摘要', {
      done: true,
      keepReasoning: true,
      forceDisplay: true,
      allowPendingDone: true,
    });
    assert.strictEqual(panel.dataset.collapsed, '1',
      'live reasoning must collapse when the answer starts even while the display item is still pending');
    assert.ok(panel.classList.contains('reasoning-done'));
    assert.strictEqual(finalCalls, 1, 'live reasoning must be finalized once when the answer starts');

    fixture.workflow.updateReasoning(fixture.message, '可公开的思考摘要', {
      done: true,
      keepReasoning: true,
      forceDisplay: true,
      allowPendingDone: true,
    });
    assert.strictEqual(fixture.message.querySelector('.reasoning-panel'), panel,
      'terminal reasoning reconciliation must preserve the same panel node');
    assert.strictEqual(finalCalls, 1,
      'repeating the terminal reasoning update must not re-finalize or replace its DOM');
  } finally {
    if (previousChatUIApp === undefined) delete global.ChatUIApp;
    else global.ChatUIApp = previousChatUIApp;
    fixture.dispose();
  }
}

function testEmptyReasoningUpdateRemovesAnExistingPanel() {
  const fixture = createReasoningFixture();
  fixture.workflow.updateReasoning(fixture.message, 'thinking', { done: false });
  assert.ok(fixture.message.querySelector('.reasoning-panel'));

  fixture.workflow.updateReasoning(fixture.message, '', {
    forceDisplay: true,
    keepEmpty: true,
  });

  assert.strictEqual(fixture.message.querySelector('.reasoning-panel'), null,
    'an empty reasoning update must remove an already rendered thinking panel');
  assert.strictEqual(fixture.message.dataset.reasoningText, undefined,
    'empty reasoning must clear the stale reasoning text marker');
  fixture.dispose();
}

function testEmptyReasoningUpdateDoesNotCreateAPanel() {
  const fixture = createReasoningFixture();
  fixture.workflow.updateReasoning(fixture.message, '', {
    forceDisplay: true,
    keepEmpty: true,
  });
  assert.strictEqual(fixture.message.querySelector('.reasoning-panel'), null,
    'an empty reasoning update must not synthesize a thinking panel');
  fixture.dispose();
}

function testPendingHydratedReasoningKeepsStreamingAfterInitialText() {
  const previousChatUIApp = global.ChatUIApp;
  let rendererClosed = false;
  global.ChatUIApp = {
    markdown: {
      createStreamingRenderer() {
        let raw = '';
        return {
          set(value, container) {
            if (rendererClosed) return { raw, closed: true };
            raw = String(value || '');
            if (container) container.textContent = raw;
            return { raw, closed: false };
          },
          final(container, value) {
            rendererClosed = true;
            raw = String(value || '');
            if (container) container.textContent = raw;
            return { raw, closed: true };
          },
          reset(container) {
            rendererClosed = false;
            raw = '';
            if (container) container.textContent = '';
          },
          getRaw() { return raw; },
        };
      },
    },
  };
  const fixture = createReasoningFixture();
  fixture.message.dataset.streaming = '1';
  fixture.message.__displayItem = { id: 'live-reasoning', pending: '1' };

  try {
    // Node hydration historically announces hydrated reasoning as completed.
    // A pending live item must keep its renderer open so later SSE deltas append.
    fixture.workflow.updateReasoning(fixture.message, 'first-chunk', {
      done: true,
      keepReasoning: true,
      forceDisplay: true,
    });
    fixture.workflow.updateReasoning(fixture.message, 'first-chunk-second-chunk', {
      done: false,
      keepReasoning: true,
      forceDisplay: true,
    });

    const panel = fixture.message.querySelector('.reasoning-panel');
    assert.match(panel.querySelector('.reasoning-content').textContent, /first-chunk-second-chunk/,
      'a pending reasoning stream must continue rendering after hydrated initial text');
    assert.strictEqual(panel.dataset.collapsed, '0', 'pending reasoning must remain expanded while the stream is active');
    assert.strictEqual(fixture.message.dataset.reasoningText, undefined,
      'pending hydration must not publish a completed reasoning attribute');
  } finally {
    global.ChatUIApp = previousChatUIApp;
    fixture.dispose();
  }
}
function testWaitingPanelFiveRowScrollWindowSurvivesCssBundle() {
  const steps = Array.from({ length: 7 }, (_, index) => ({
    stage: index === 6 ? 'execute_capability' : 'understand',
    status: index === 6 ? 'running' : 'completed',
    capability: index === 6 ? 'mcp' : '',
    serverName: index === 6 ? '知识库' : '',
    label: index === 6 ? '检索文档' : '',
    toolName: index === 6 ? 'search_docs' : '',
    summary: index === 6 ? '正在调用能力：检索文档' : '已完成理解',
  }));
  const fixture = createReasoningFixture(formatting.intentReasoningHtml({ status: 'running', steps }).html);
  try {
    const list = fixture.message.querySelector('.intent-reasoning-steps');
    const row = fixture.message.querySelector('.intent-reasoning-step');
    assert.ok(list, 'waiting trace keeps the scrollable steps container');
    const listStyle = fixture.dom.window.getComputedStyle(list);
    const rowStyle = fixture.dom.window.getComputedStyle(row);
    assert.strictEqual(listStyle.overflowY, 'auto', 'steps must scroll instead of expanding the panel');
    assert.strictEqual(listStyle.maxHeight, 'calc(var(--intent-reasoning-row-height) * 5 + 12px)',
      'the viewport must be capped to five rows');
    assert.strictEqual(listStyle.scrollbarWidth, 'thin');
    assert.strictEqual(rowStyle.minHeight, 'var(--intent-reasoning-row-height)',
      'row height must stay tied to the five-row viewport contract');
    assert.strictEqual(fixture.message.querySelectorAll('.intent-reasoning-step').length, 7,
      'all completed and active steps must remain available inside the scroll window');
  } finally {
    fixture.dispose();
  }
}

function testWaitingPanelOneLineTimelineAlignmentAndNeutralCurrentRowAcrossSkins() {
  const dom = getSharedDom();
  const document = dom.window.document;
  const previousSkin = document.documentElement.dataset.skin;
  let inkStyle = document.head.querySelector('style[data-test-ink-skin="1"]');
  if (!inkStyle) {
    inkStyle = document.createElement('style');
    inkStyle.dataset.testInkSkin = '1';
    inkStyle.textContent = fs.readFileSync(path.join(ROOT, 'styles/skins/ink/skin.css'), 'utf8');
    document.head.appendChild(inkStyle);
  }
  document.documentElement.dataset.skin = 'ink';
  const fixture = createReasoningFixture(formatting.intentReasoningHtml({
    status: 'running',
    steps: [
      { stage: 'understand', status: 'completed', summary: '已完成理解' },
      {
        stage: 'execute_capability',
        status: 'running',
        capability: 'mcp',
        serverName: 'AuthineX平台',
        label: '代码检索',
        toolName: 'search_code',
        summary: '正在调用能力：代码检索',
      },
    ],
  }).html);
  try {
    const row = fixture.message.querySelector('.intent-reasoning-step.is-current');
    const marker = row.querySelector('.intent-reasoning-marker');
    const content = row.querySelector('.intent-reasoning-step-content');
    const status = row.querySelector('.intent-reasoning-step-status');
    const divider = row.querySelector('.intent-reasoning-step-divider');
    const title = row.querySelector('.intent-reasoning-step-title');
    const detail = row.querySelector('.intent-reasoning-step-detail');
    const traceStyle = dom.window.getComputedStyle(row.closest('.intent-reasoning-trace'));
    const rowStyle = dom.window.getComputedStyle(row);
    const markerStyle = dom.window.getComputedStyle(marker);
    const contentStyle = dom.window.getComputedStyle(content);
    const statusStyle = dom.window.getComputedStyle(status);
    const titleStyle = dom.window.getComputedStyle(title);
    const detailStyle = dom.window.getComputedStyle(detail);

    assert.strictEqual(rowStyle.display, 'grid', 'a timeline row must reserve a fixed marker rail and a single content lane');
    assert.strictEqual(rowStyle.alignItems, 'center');
    assert.strictEqual(rowStyle.paddingLeft, '8px', 'ink skin must preserve current-row horizontal alignment with the header');
    assert.strictEqual(rowStyle.paddingRight, '8px');
    assert.strictEqual(rowStyle.paddingTop, '2px', 'one-line rows must keep compact vertical padding');
    assert.strictEqual(rowStyle.paddingBottom, '2px');
    assert.strictEqual(rowStyle.columnGap, '10px');
    assert.strictEqual(traceStyle.getPropertyValue('--intent-reasoning-current-bg'), 'rgba(255,255,255,.42)',
      'ink current row must use a neutral wash instead of a green background');
    const calmCss = fs.readFileSync(path.join(ROOT, 'styles/calm-theme.css'), 'utf8');
    const inkCss = fs.readFileSync(path.join(ROOT, 'styles/skins/ink/skin.css'), 'utf8');
    assert.match(inkCss, /--intent-reasoning-current-bg: rgba\(255, 255, 255, \.42\)/);
    assert.match(calmCss, /\.intent-reasoning-step\.is-current\{background:var\(--intent-reasoning-current-bg\)\}/);
    const currentBg = calmCss.match(/--intent-reasoning-current-bg:([^;]+);/)?.[1] || '';
    assert.match(currentBg, /color-mix\(in srgb, var\(--chatui-muted/,
      'default current-row highlight must derive from the neutral muted token');
    assert.doesNotMatch(currentBg, /success|green|#22c55e/i,
      'default current-row highlight must not use the green success color');
    assert.ok(!calmCss.includes('.intent-reasoning-step.is-failed.is-current'),
      'failure must not paint a colored row background either');

    assert.strictEqual(markerStyle.display, 'inline-flex');
    assert.strictEqual(markerStyle.width, '22px');
    assert.strictEqual(markerStyle.height, '22px');
    assert.notStrictEqual(markerStyle.alignSelf, 'stretch');
    assert.strictEqual(contentStyle.display, 'flex');
    assert.strictEqual(contentStyle.flexDirection, 'row');
    assert.strictEqual(contentStyle.flexWrap, 'nowrap');
    assert.strictEqual(contentStyle.alignItems, 'center');
    assert.strictEqual(contentStyle.gap, '8px');
    assert.strictEqual(statusStyle.display, 'inline-flex');
    assert.strictEqual(status.textContent, '进行中');
    assert.ok(status.classList.contains('is-running'));
    assert.ok(divider, 'status pill and title must be separated by a divider');
    assert.strictEqual(title.textContent, '代码检索');
    assert.strictEqual(detail.textContent, 'MCP · AuthineX平台 · 工具：search_code');
    assert.strictEqual(titleStyle.whiteSpace, 'nowrap');
    assert.strictEqual(titleStyle.textOverflow, 'ellipsis');
    assert.strictEqual(detailStyle.textAlign, 'right');
    assert.strictEqual(detailStyle.whiteSpace, 'nowrap');
    assert.strictEqual(detailStyle.textOverflow, 'ellipsis');
    assert.strictEqual(row.querySelector('.intent-reasoning-step-head'), null);
    assert.strictEqual(row.querySelector('.intent-reasoning-summary'), null);
    assert.strictEqual(row.querySelector('.intent-reasoning-detail'), null);
    assert.strictEqual(row.querySelector('.intent-reasoning-status'), null);
    assert.strictEqual(row.querySelector('.intent-reasoning-capability'), null);
  } finally {
    fixture.dispose();
    if (previousSkin) document.documentElement.dataset.skin = previousSkin;
    else delete document.documentElement.dataset.skin;
  }
}

module.exports = [
  testLiveReasoningPanelUsesADistinctTintedSurface,
  testCompletedReasoningCollapsesAndCanBeReopened,
  testDismissingIntentTraceRemovesTheWaitingSurfaceState,
  testWaitingPanelFiveRowScrollWindowSurvivesCssBundle,
  testWaitingPanelOneLineTimelineAlignmentAndNeutralCurrentRowAcrossSkins,
  testEmptyReasoningUpdateDoesNotCreateAPanel,
  testStreamingReasoningKeepsFullTextOffDomAttributesUntilDone,
  testUnchangedStreamingReasoningDoesNotRerender,
  testPendingHydratedReasoningKeepsStreamingAfterInitialText,
  testLivePendingReasoningCompletesOnAnswerStartAndStaysIdempotent,
  testEmptyReasoningUpdateRemovesAnExistingPanel,
];
