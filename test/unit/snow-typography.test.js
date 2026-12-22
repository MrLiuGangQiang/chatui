'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const SNOW_CSS = path.join(ROOT, 'styles/skins/snow/skin.css');

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function lastRuleBody(css, selector) {
  const at = css.lastIndexOf(selector);
  assert.ok(at >= 0, `missing rule ${selector}`);
  const open = css.indexOf('{', at);
  const close = css.indexOf('}', open);
  assert.ok(open >= 0 && close > open, `malformed rule ${selector}`);
  return { body: css.slice(open + 1, close), at, close };
}

function ruleBody(css, selector, from = 0) {
  const at = css.indexOf(selector, from);
  assert.ok(at >= 0, `missing rule ${selector}`);
  const open = css.indexOf('{', at);
  const close = css.indexOf('}', open);
  assert.ok(open >= 0 && close > open, `malformed rule ${selector}`);
  return { body: css.slice(open + 1, close), at, close };
}

function testSnowTypographyUsesReadableBodyAndPlayfulDisplayStacks() {
  const css = read(SNOW_CSS);
  const tokenRule = ruleBody(css, ':root[data-skin="snow"] {');
  assert.match(tokenRule.body, /--snow-font-body:\s*"Segoe UI Variable Text"/,
    'snow body stack must start from a clear platform UI face');
  assert.match(tokenRule.body, /--snow-font-body:\s*[^;]*"Segoe UI"[^;]*"PingFang SC"/,
    'snow body stack must use the shared system-first stack');
  assert.match(tokenRule.body, /--snow-font-display:\s*"Trebuchet MS"/,
    'snow display stack must keep a friendly rounded face for short labels');
  assert.match(tokenRule.body, /--snow-font-display:\s*"Trebuchet MS"[^;]*"Segoe UI Variable Display"/,
    'snow display stack must fall back to the platform display face');
  assert.match(tokenRule.body, /--snow-font-mono:\s*ui-monospace/,
    'snow must keep a dedicated monospace code face');
  for (const absent of ['Nunito', 'YouYuan', 'HarmonyOS', 'MiSans', 'Varela Round', 'Quicksand']) {
    assert.ok(!css.includes(absent), `snow must not rely on unshipped font ${absent}`);
  }

  assert.ok(/--snow-text-halo:\s*0 1px 2px/.test(tokenRule.body),
    'snow text halo must start tight so dark ink stays crisp on the photograph');

  const bodyRule = lastRuleBody(css, 'html[data-skin="snow"] body {');
  assert.ok(/font-family:\s*var\(--snow-font-body\)\s*!important/.test(bodyRule.body),
    'snow body must use the readable body stack');

  const displayRule = lastRuleBody(css, 'html[data-skin="snow"] h1,');
  assert.ok(/font-family:\s*var\(--snow-font-display\)\s*!important/.test(displayRule.body),
    'snow headings and short labels must use the playful display stack');

  const messageRule = lastRuleBody(css, 'html[data-skin="snow"] .message .content,');
  assert.ok(/line-height:\s*1\.62\s*!important/.test(messageRule.body),
    'snow message copy needs a readable line rhythm');
  assert.ok(/letter-spacing:\s*\.012em\s*!important/.test(messageRule.body),
    'snow message copy needs a little tracking for clarity');
  assert.ok(/text-shadow:\s*var\(--snow-text-halo\)\s*!important/.test(messageRule.body),
    'snow message copy must use the crisp halo');

  const codeRule = lastRuleBody(css, 'html[data-skin="snow"] code,');
  assert.ok(/font-family:\s*var\(--snow-font-mono\)\s*!important/.test(codeRule.body),
    'snow code must stay monospace');

  assert.ok(!/@import/.test(css), 'snow skin must not add a remote font import');
  assert.ok(css.includes('html[data-skin="snow"]'), 'snow typography must remain skin-scoped');
}

function testSnowTypographyDarkensTextTokensForContrast() {
  const css = read(SNOW_CSS);
  const tokenRule = ruleBody(css, ':root[data-skin="snow"] {');
  for (const expected of [
    '--skin-text: #172433;',
    '--skin-muted: #52677b;',
    '--skin-muted-strong: #43576a;',
    '--skin-faint: #586e82;',
    '--skin-accent: #2870af;',
  ]) {
    assert.ok(tokenRule.body.includes(expected), `snow contrast token missing: ${expected}`);
  }
  for (const stale of ['--skin-text: #1e2a36;', '--skin-faint: #74899d;', '--skin-accent: #2f7fc4;']) {
    assert.ok(!tokenRule.body.includes(stale), `snow ink must not stay at the old low-contrast value ${stale}`);
  }
}

module.exports = [
  testSnowTypographyUsesReadableBodyAndPlayfulDisplayStacks,
  testSnowTypographyDarkensTextTokensForContrast,
];
