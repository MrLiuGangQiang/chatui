'use strict';

// Tablet layout recurrence gate for the 841-1280px landscape range and the
// narrow-tablet announcement surface.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '../..');

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8').replace(/\r\n?/g, '\n');
}

function compactCss(css) {
  return String(css)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{}:;,])\s*/g, '$1')
    .replace(/\s*>\s*/g, '>')
    .replace(/\s*\+\s*/g, '+')
    .replace(/\s+!/g, '!')
    .trim();
}

function matchingBrace(source, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function mediaBlock(css, condition) {
  const source = String(css).replace(/\/\*[\s\S]*?\*\//g, ' ');
  const target = compactCss(condition).toLowerCase();
  const pattern = /@media\b/gi;
  let match;
  while ((match = pattern.exec(source))) {
    const open = source.indexOf('{', match.index);
    if (open < 0) return '';
    const prelude = compactCss(source.slice(match.index + '@media'.length, open)).toLowerCase();
    if (prelude !== target) continue;
    const close = matchingBrace(source, open);
    return close < 0 ? '' : source.slice(open + 1, close);
  }
  return '';
}

function ruleBody(css, selector) {
  const compact = compactCss(css);
  const target = compactCss(selector);
  for (const match of compact.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(',').map(part => part.trim());
    if (selectors.includes(target)) return match[2];
  }
  return '';
}

function testTabletChatColumnLeavesRoomForTheSessionSidebar() {
  const flat = read('styles/flat-theme.css');
  const declarations = [...flat.matchAll(/--ds-chat-column\s*:\s*([^;}]+)/g)]
    .map(match => match[1].trim());
  assert.ok(
    declarations.some(value => (
      value.includes('1040px')
      && value.includes('var(--session-sidebar-width)')
      && value.includes('48px')
    )),
    'the 841-1280px chat column must subtract the session sidebar instead of overflowing across it',
  );
  assert.ok(
    !declarations.some(value => /min\(1040px,calc\(100vw - 40px\)\)/.test(value)),
    'the legacy viewport-only 1040px column must not survive to overlap the session sidebar',
  );
  assert.ok(
    flat.includes('body.session-sidebar-collapsed{\n      --ds-chat-column:min(1040px,calc(100vw - var(--session-rail-width) - 48px))!important;'),
    'collapsing the sidebar must let the tablet chat column reclaim only the rail offset',
  );
}

function testTabletLandscapeWelcomeAvoidsSqueezedColumnsAndTopbarOverlap() {
  const flat = read('styles/flat-theme.css');
  const tabletShell = mediaBlock(flat, '(min-width:841px) and (max-width:1366px)');
  const tabletMessages = ruleBody(tabletShell, '.messages');
  assert.match(tabletMessages, /padding-top:max\(66px,calc\(env\(safe-area-inset-top,0px\)\+54px\)\)!important/, 'tablet conversations must clear the fixed topbar at their scroll origin');
  assert.match(tabletMessages, /scroll-padding-top:max\(66px,calc\(env\(safe-area-inset-top,0px\)\+54px\)\)!important/, 'tablet scroll anchoring must also clear the fixed topbar');

  const wideTablet = mediaBlock(flat, '(max-width:1280px)');
  assert.match(
    ruleBody(wideTablet, '.welcome-feature-grid'),
    /grid-template-columns:repeat\(2,minmax\(0,1fr\)\)!important/,
    'tablet landscape widths must use two capability columns instead of squeezing four desktop columns',
  );

  const shortTablet = flat.slice(flat.indexOf('@media (min-width:841px) and (max-width:1280px) and (max-height:900px),'));
  const welcomeList = ruleBody(shortTablet.slice(0, shortTablet.indexOf('\n}\n') + 3), '.messages:has(>.empty-welcome:only-child)');
  assert.match(flat, /@media \(min-width:841px\) and \(max-width:1280px\) and \(max-height:900px\),\n\s*\(min-width:1281px\) and \(max-height:780px\)/, 'short wide screens must share the topbar clearance rule');
  assert.match(welcomeList, /align-items:flex-start!important/, 'short tablet screens must anchor the welcome content below the top utility band');
  assert.match(
    welcomeList,
    /padding-top:max\(66px,calc\(env\(safe-area-inset-top,0px\)\+54px\)\)!important/,
    'short tablet screens must reserve the fixed topbar band and top safe area',
  );

  const twoColumnDensity = mediaBlock(flat, '(min-width:841px) and (max-width:1280px) and (min-height:701px) and (max-height:900px)');
  const description = ruleBody(twoColumnDensity, '.welcome-feature-card p');
  assert.match(description, /display:block!important/, 'tablet landscape capability descriptions must no longer be clamped to two lines');
  assert.match(description, /overflow:visible!important/, 'tablet landscape capability descriptions must be fully visible');
}

function testAnnouncementNarrowTabletUsesOneCleanSurface() {
  const css = read('styles/surfaces/announcement.css');
  const narrowTablet = mediaBlock(css, '(max-width: 860px)');
  assert.match(
    ruleBody(narrowTablet, '.announcement-dialog'),
    /grid-template-rows:minmax\(0,1fr\)/,
    'narrow-tablet announcements must keep a single full-height content row',
  );
  assert.match(
    ruleBody(narrowTablet, '.announcement-hero'),
    /display:none/,
    'narrow-tablet announcements must not stack the decorative hero below the action button',
  );
  assert.match(
    ruleBody(narrowTablet, '.announcement-surface'),
    /grid-row:1/,
    'the announcement content surface must own the single visible row',
  );
  assert.ok(
    !/grid-template-rows:\s*minmax\(0,\s*1fr\)\s+auto;/.test(narrowTablet),
    'narrow-tablet announcements must not reintroduce the split article/hero grid',
  );
}

function testOpenSessionDrawerHidesFloatingSkinSwitcher() {
  const css = read('styles/skin-system.css');
  const mobile = mediaBlock(css, '(max-width: 840px)');
  assert.match(
    ruleBody(mobile, 'body.session-drawer-open .skin-switcher'),
    /display:none/,
    'the floating skin switcher must not cover the open session drawer header',
  );
}

module.exports = [
  testTabletChatColumnLeavesRoomForTheSessionSidebar,
  testTabletLandscapeWelcomeAvoidsSqueezedColumnsAndTopbarOverlap,
  testAnnouncementNarrowTabletUsesOneCleanSurface,
  testOpenSessionDrawerHidesFloatingSkinSwitcher,
];
