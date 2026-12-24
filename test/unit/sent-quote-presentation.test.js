'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const quotePreviewModule = require('../../client/features/messages/quote-preview');

const CSS_PATH = path.join(__dirname, '../../styles/messages.css');

function ruleBody(css, selectorPattern) {
  const match = css.match(new RegExp(`${selectorPattern}\\s*\\{([^}]*)\\}`, 'is'));
  return match ? match[1] : '';
}

function testExplicitUserQuotePreviewRemainsVisible() {
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  const generic = ruleBody(css, String.raw`\.message\.user\s+\.sent-quote-preview`);
  assert.ok(!/display\s*:\s*none\s*!important/i.test(generic),
    'a manually selected quote must remain visible in the sent user message');
}

function testInternalPendingQuoteMetadataIsHiddenWithoutStretchingTheBubble() {
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  const internal = ruleBody(css, String.raw`\.message\.user\s+\.sent-quote-preview\.sent-quote-preview--pending`);
  const content = ruleBody(css, String.raw`\.message\.user\.has-quote\s+\.content`);
  const bubble = ruleBody(css, String.raw`\.message\.user\.has-quote\s+\.bubble`);
  assert.match(internal, /display\s*:\s*none\s*!important/i,
    'only the internal pending quote projection may be hidden');
  assert.match(content, /width\s*:\s*auto\s*!important/i,
    'quote metadata must not force the actual user body to full width');
  assert.ok(!/width\s*:\s*100%\s*!important/i.test(content));
  assert.match(bubble, /width\s*:\s*(?:fit-content|auto)\s*!important/i);
}

function testQuoteJumpHighlightMatchesQuotePreviewLanguage() {
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  const flatCss = fs.readFileSync(path.join(__dirname, '../../styles/flat-theme.css'), 'utf8');
  const indicator = ruleBody(css, String.raw`\.message\.quote-target-flash::before`);
  assert.match(indicator, /width\s*:\s*2px\s*!important/i,
    'quote navigation must use the same fine rule as the quote preview');
  assert.ok(!/linear-gradient/i.test(indicator),
    'quote navigation must not restore the old gradient pill');
  assert.match(css, /@keyframes quoteTargetIndicator/, 'quote navigation needs a calm indicator animation');
  assert.match(css, /@keyframes quoteTargetWash/, 'quote navigation needs a soft target highlight');
  assert.ok(!/\.message\.quote-target-flash::before\s*\{/.test(flatCss),
    'the flat theme must not override the unified quote highlight');
}

function testSentQuotePreviewHidesMarkdownHeadingMarkersFromDisplayOnly() {
  const quotePreview = quotePreviewModule.createQuotePreview({});
  const quote = JSON.stringify({
    role: 'assistant',
    content: '## Palantir 股票分析\n### 一、财报：Q3 营收增长',
    displayItemId: 'display-1',
  });
  const rendered = quotePreview.renderSentQuotePreview(quote);
  assert.ok(rendered.includes('<span class="sent-quote-text">Palantir 股票分析 一、财报：Q3 营收增长</span>'),
    'the visible quote snippet must hide Markdown heading markers');
  assert.ok(rendered.includes('## Palantir 股票分析 ### 一、财报：Q3 营收增长'),
    'the quote context used for jumping and replies must keep the original text');
}

function testStoredPendingQuoteMetadataGetsVisiblePreviewOnRender() {
  const quotePreview = quotePreviewModule.createQuotePreview({});
  const quote = JSON.stringify({ role: 'assistant', content: '被引用的回答', displayItemId: 'display-1' });
  const pendingHtml = '<button class="sent-quote-preview sent-quote-preview--pending" type="button" data-quote-context="legacy"><span class="sent-quote-label">追问 AI</span><span class="sent-quote-text">旧占位</span></button><p>当前问题</p>';
  const rendered = quotePreview.withSentQuotePreview(pendingHtml, quote);
  assert.match(rendered, /^<button class="sent-quote-preview" type="button"/,
    'legacy pending quote metadata must be upgraded to a visible preview');
  assert.ok(rendered.includes('当前问题'), 'the original message body must be preserved');
  assert.ok(rendered.includes('被引用的回答'), 'the visible preview must carry the stored quote text');
  assert.ok(rendered.indexOf('class="sent-quote-preview"') < rendered.indexOf('sent-quote-preview--pending'),
    'the visible preview must precede preserved hidden metadata');
  const visibleHtml = '<button class="sent-quote-preview" type="button" data-quote-context="visible"></button><p>当前问题</p>';
  assert.strictEqual(quotePreview.withSentQuotePreview(visibleHtml, quote), visibleHtml,
    'an existing visible quote preview must not be duplicated');
}

module.exports = [
  testExplicitUserQuotePreviewRemainsVisible,
  testInternalPendingQuoteMetadataIsHiddenWithoutStretchingTheBubble,
  testQuoteJumpHighlightMatchesQuotePreviewLanguage,
  testSentQuotePreviewHidesMarkdownHeadingMarkersFromDisplayOnly,
  testStoredPendingQuoteMetadataGetsVisiblePreviewOnRender,
];
