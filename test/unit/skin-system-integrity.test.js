'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const staticBundle = require('../../server/services/static-bundle.service');
const { isPublicStaticPath } = require('../../server/http/static');
const skinCore = require('../../client/core/skin');
const skinSystem = require('../../client/features/skin-system/skin-switcher');

const ROOT = path.join(__dirname, '../..');

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8').replace(/\r\n?/g, '\n');
}

function cssEntries() {
  return staticBundle.parseAssetManifest(ROOT, `${ROOT}${path.sep}`, 'css');
}

function orderOf(entries, pathSuffix) {
  return entries.findIndex(entry => entry.urlPath.endsWith(pathSuffix));
}

function testDefaultSidebarUsesDeepSeekNeutralSurface() {
  const surfaces = read('styles/surfaces/session-sidebar.css');
  const defaults = read('styles/skins/default/skin.css');
  const rule = surfaces.match(/\.session-sidebar,[^}]*\{([^}]*)\}/);
  assert.ok(rule, 'the sidebar domain must style the sidebar surface');
  const declarations = rule[1];
  assert.ok(/background:\s*transparent/.test(declarations), 'the domain must keep a transparent base');
  assert.ok(/background-color:\s*var\(--sidebar-fill\)/.test(declarations), 'the sidebar fill must come from a skin control point');
  assert.ok(/background-image:\s*var\(--sidebar-veil\)/.test(declarations), 'the sidebar veil control point must be consumed');
  assert.ok(/backdrop-filter:\s*blur\(var\(--sidebar-blur\)\)/.test(declarations), 'the sidebar blur control point must be consumed');

  const tokens = defaults
    .split('\n')
    .filter(line => line.trim().startsWith('--sidebar-'))
    .join('\n');
  assert.match(tokens, /--sidebar-fill:\s*#f9fafb;/, 'the default sidebar must use the quiet light-gray surface');
  assert.match(tokens, /--sidebar-veil:\s*none;/, 'the default sidebar must not layer a gradient veil');
  assert.match(tokens, /--sidebar-border:\s*#eceef2;/, 'the default sidebar must keep a subtle divider');
  assert.match(tokens, /--sidebar-blur:\s*0px;/, 'the default sidebar must be flat without blur');
  assert.match(tokens, /--sidebar-saturate:\s*1;/, 'the default sidebar must keep neutral saturation');
  assert.ok(!/inset\s+\d+px\s+0\s+0/.test(declarations + tokens), 'the sidebar must not gain a left colour bar');
  assert.ok(!/\.session-sidebar[^{]*\{/.test(defaults), 'the default skin must not re-inline sidebar material owned by the surfaces domain');
}

function testDefaultActiveSessionUsesSoftBlueSelection() {
  const defaults = read('styles/skins/default/skin.css');
  const selectionRe = /html\[data-skin="default"\] \.session-tab\.active,\s*html\[data-skin="default"\] \.session-tab\.active:hover\s*\{([^}]*)\}/;
  const match = defaults.match(selectionRe);
  assert.ok(match, 'default skin must own a scoped active-session selection rule');

  const body = match[1];
  assert.match(body, /background:\s*#e4edfd\s*!important/i, 'active session must use the pale blue row fill');
  assert.match(body, /border-color:\s*transparent\s*!important/i, 'active session must not draw an outline');
  assert.ok(!/inset\s+\d+px\s+0\s+0/.test(body), 'active session must not use a left colour bar');

  const titleAt = defaults.indexOf('html[data-skin="default"] .session-tab.active .session-title');
  assert.ok(titleAt >= 0, 'default active session must style its title');
  const titleBody = defaults.slice(defaults.indexOf('{', titleAt) + 1, defaults.indexOf('}', titleAt));
  assert.match(titleBody, /color:\s*var\(--skin-accent\)/, 'active session title must use the brand blue');
  const weight = titleBody.match(/font-weight:\s*(\d+)/);
  assert.ok(weight && Number(weight[1]) >= 700, 'active session title must be bold');

  const metaAt = defaults.indexOf('html[data-skin="default"] .session-tab.active small');
  assert.ok(metaAt >= 0, 'default active session must style its metadata');
  const metaBody = defaults.slice(defaults.indexOf('{', metaAt) + 1, defaults.indexOf('}', metaAt));
  assert.match(metaBody, /color:\s*var\(--skin-accent-hover\)/, 'active session metadata must use the darker blue');
  assert.ok(/font-weight:\s*600/.test(metaBody), 'active session metadata must stay clearly emphasised');
}

function testDefaultSkinAdaptsConversationAndWaitingSurfaces() {
  const defaults = read('styles/skins/default/skin.css');
  const scopedAt = defaults.indexOf('html[data-skin="default"] {');
  assert.ok(scopedAt > 0, 'default skin must keep a scoped token block');
  const globalRoots = defaults.slice(0, scopedAt).match(/:root\s*\{([\s\S]*?)\n\}/g)?.join('\n') || '';
  for (const leaked of ['--msg-accent:', '--composer-accent:']) {
    assert.ok(!globalRoots.includes(leaked), `default-only domain token ${leaked} must stay scoped so other skins do not change`);
  }
  const scopedRoot = defaults.slice(scopedAt).match(/^html\[data-skin="default"\]\s*\{([\s\S]*?)\n\}/)?.[1] || '';
  for (const fragment of [
    '--msg-accent: var(--skin-accent)',
    '--composer-accent: var(--skin-accent)',
    '--msg-text-faint: var(--skin-faint)',
    '--composer-surface-veil: var(--skin-surface-soft)',
  ]) {
    assert.ok(scopedRoot.includes(fragment), `default scoped root must publish ${fragment}`);
  }
  for (const retired of ['--msg-action-fg:', '--msg-action-bg:', '--msg-action-busy-bg:']) {
    assert.ok(!defaults.includes(retired), `retired message action token ${retired} must stay removed`);
  }
  assert.match(
    defaults,
    /html\[data-skin="default"\] \.message\.user \.bubble\s*\{[^}]*color:\s*var\(--skin-text\)\s*!important/s,
    'default user bubbles must keep message copy on the primary text colour',
  );
  assert.match(
    defaults,
    /html\[data-skin="default"\] \.intent-reasoning-trace\.is-running \.intent-reasoning-status-dot,\s*html\[data-skin="default"\] \.intent-waiting-surface\.is-running \.intent-reasoning-status-dot\s*\{[^}]*color:\s*var\(--skin-accent\)\s*!important/s,
    'running waiting surfaces must use the blue progress accent',
  );
  assert.match(
    defaults,
    /html\[data-skin="default"\] \.reasoning-panel,[\s\S]*?background:\s*var\(--skin-thought\)\s*!important/,
    'reasoning panels must use the default thought surface token',
  );
  assert.match(
    defaults,
    /html\[data-skin="default"\] \.generated-image-slot-skeleton\s*\{[^}]*var\(--skin-surface-subtle\)/s,
    'image waiting slots must use the neutral waiting surface tokens',
  );
}

function testDefaultSkinUsesFlatWhiteCanvas() {
  const defaults = read('styles/skins/default/skin.css');
  assert.ok(!/scenery\.jpg/.test(defaults), 'default skin must not reference scenic artwork');
  assert.match(
    defaults,
    /html\[data-skin="default"\] body\s*\{[^}]*background-color:\s*var\(--skin-canvas\)\s*!important/s,
    'default skin must paint the white canvas token',
  );
  assert.match(
    defaults,
    /html\[data-skin="default"\] body\s*\{[^}]*background-image:\s*none\s*!important/s,
    'default skin must suppress background artwork',
  );
  assert.ok(
    !fs.existsSync(path.join(ROOT, 'styles/skins/default/scenery.jpg')),
    'default skin must not ship the retired scenery asset',
  );
  const bundle = staticBundle.buildBundleBody(cssEntries(), 'css').toString('utf8');
  assert.ok(!bundle.includes('/styles/skins/default/scenery.jpg'), 'bundle must not reference default scenic artwork');
}

function testSkinBootScriptAppliesOnlyKnownSkinBeforeBody() {
  const index = read('index.html');
  assert.ok(index.includes("document.documentElement.setAttribute('data-skin'"), 'index head must apply data-skin before body');
  const whitelist = index.match(/const skinIds = \[([^\]]*)\];/);
  assert.ok(whitelist, 'index boot script must declare the skin whitelist');
  const ids = whitelist[1].split(',').map(part => part.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
  assert.deepStrictEqual(ids, skinCore.SKINS.map(skin => String(skin.id)), 'boot whitelist must match the registered skin catalog');
  assert.ok(index.includes("skinIds.includes(storedSkin) ? storedSkin : 'default'"), 'boot script must fail closed to the default skin');
}


// Loading order for the pieces that stay inside the bundle. Non-default skins
// are injected on demand and the reviewed post-skin functional override is a
// static head link, so neither is a manifest entry any more (design 29).
function testSkinCssLoadsAfterDefaultThemeInStableOrder() {
  const entries = cssEntries();
  const calm = orderOf(entries, 'calm-theme.css');
  const surfaces = orderOf(entries, 'surfaces/session-sidebar.css');
  const defaults = orderOf(entries, 'skins/default/skin.css');
  const switcher = orderOf(entries, 'skin-system.css');
  assert.ok(calm >= 0 && surfaces >= 0 && defaults >= 0 && switcher >= 0, 'shared CSS entries must stay in the manifest');
  assert.ok(
    calm < surfaces && surfaces < defaults && defaults < switcher,
    'the surfaces domain must load immediately before the default skin that owns its control points'
  );
  for (const id of skinCore.SKINS.map(skin => String(skin.id)).filter(skinId => skinId !== 'default')) {
    assert.strictEqual(orderOf(entries, `skins/${id}/skin.css`), -1, `${id} skin must load on demand, not from the manifest`);
  }
}
function testDefaultSkinExtractsTokensAndAliasesCurrentPalette() {
  const defaults = read('styles/skins/default/skin.css');
  for (const fragment of [
    '--skin-canvas: #ffffff',
    '--skin-accent: #305af4',
    '--skin-text: #0f1115',
    '--skin-border: #e5e7eb',
    '--ann-accent: var(--skin-accent)',
    '--usage-accent: var(--skin-accent)',
    '--chatui-canvas: var(--skin-canvas)',
    '--bg: var(--skin-canvas)',
    '--ds-page: var(--skin-canvas)',
  ]) {
    assert.ok(defaults.includes(fragment), `default skin extraction must keep ${fragment}`);
  }
}
function testInkSkinStaysScopedToItsOwnAttribute() {
  const ink = read('styles/skins/ink/skin.css');
  assert.ok(ink.includes(':root[data-skin="ink"]'), 'ink tokens must be scoped to the ink attribute');
  assert.strictEqual((ink.match(/:root\[data-skin="ink"\]\s*\{/g) || []).length, 1,
    'ink must keep one authoritative token block');
  for (const fragment of [
    'html[data-skin="ink"] body {',
    'html[data-skin="ink"] .input-stack,',
    'html[data-skin="ink"] .session-sidebar,',
    'html[data-skin="ink"] .welcome-hero {',
    'html[data-skin="ink"] .config-dialog,',
    'html[data-skin="ink"] .usage-stats-card,',
    'html[data-skin="ink"] #configModal .config-dialog,',
  ]) {
    assert.ok(ink.includes(fragment), `ink skin must cover ${fragment}`);
  }
  assert.ok(!/@import\b/.test(ink), 'the on-demand ink sheet must not @import other stylesheets');
  assert.ok(!ink.includes('url("../'), 'ink assets must stay inside the skin folder for standalone loading');
  for (const other of ['default', 'snow', 'serene']) {
    assert.ok(!ink.includes(`data-skin="${other}"`), `the ink sheet must never style the ${other} skin`);
  }
  for (const match of ink.matchAll(/html\[data-skin="([^"]+)"\]/g)) {
    assert.strictEqual(match[1], 'ink', `ink stylesheet leaked a ${match[1]} selector`);
  }
}
function testInkSkinUsesApprovedSceneryAndAlignedPalette() {
  const ink = read('styles/skins/ink/skin.css');
  assert.ok(fs.existsSync(path.join(ROOT, 'styles/skins/ink/scenery.jpg')), 'approved ink scenery asset must ship with the skin');
  assert.ok(!fs.existsSync(path.join(ROOT, 'styles/skins/ink/ink-literati.svg')), 'superseded SVG background must not ship');
  assert.ok(!fs.existsSync(path.join(ROOT, 'styles/skins/ink/ink-literati.jpg')), 'superseded warm raster must not ship');
  assert.strictEqual((ink.match(/ink-literati/g) || []).length, 0, 'ink skin must not reference superseded artwork');

  for (const fragment of [
    'url("./scenery.jpg?v=1")',
    'background-position: center 46% !important',
    'background-size: cover !important',
    '--skin-canvas: #f0f2ed',
    '--skin-accent: #526f66',
    '--skin-accent-hover: #415d54',
    '--skin-text: #171b1a',
    '--ink-cinnabar: #a8452c',
    '--ink-font-body: Georgia',
    '--ink-font-display: Georgia',
    '--ink-frost',
    '--ink-chrome',
  ]) {
    assert.ok(ink.includes(fragment), `ink palette must keep ${fragment}`);
  }

  for (const selector of [
    'html[data-skin="ink"] .message.user .bubble,',
    'html[data-skin="ink"] .input-stack,',
    'html[data-skin="ink"] .config-dialog,',
    'html[data-skin="ink"] .usage-stats-card,',
    'html[data-skin="ink"] .welcome-hero {',
    'html[data-skin="ink"] .welcome-feature-card,',
    'html[data-skin="ink"] #configModal .config-dialog,',
    'html[data-skin="ink"] .shell-app.app,',
    'html[data-skin="ink"] .messages {',
  ]) {
    assert.ok(ink.includes(selector), `aligned palette must cover ${selector}`);
  }

  assert.ok((ink.match(/var\(--ink-frost\)/g) || []).length >= 2,
    'primary surfaces must share the ink frost material');
  assert.ok((ink.match(/var\(--ink-chrome\)/g) || []).length >= 2,
    'topbar chrome must share the ink chrome material');

  for (const staleColor of [
    '#3f5a7a', '#2f6d68', '#7c4a86', '#52606d', '#a63f2a', '#f6f1e6', '#f8f3e8', '#5d776e',
  ]) {
    assert.ok(!ink.toLowerCase().includes(staleColor), `ink skin must not retain legacy hue ${staleColor}`);
  }
}
function testEveryRegisteredSkinOwnsAnIsolatedFolder() {
  const entries = cssEntries();
  const skinsRoot = path.join(ROOT, 'styles/skins');
  const folderIds = fs.readdirSync(skinsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
  const skinIds = skinCore.SKINS.map(skin => String(skin.id)).sort();
  assert.deepStrictEqual(folderIds, skinIds, 'styles/skins must contain exactly one folder per registered skin');

  for (const skin of skinCore.SKINS) {
    const id = String(skin.id);
    const relativeCss = `styles/skins/${id}/skin.css`;
    assert.ok(fs.existsSync(path.join(ROOT, relativeCss)), `${id} skin must own ${relativeCss}`);
    assert.ok(!fs.existsSync(path.join(ROOT, `styles/skins/${id}.css`)), `${id} skin must not keep a flat stylesheet outside its folder`);
    const manifestEntries = entries.filter(entry => entry.urlPath === `/styles/skins/${id}/skin.css`);
    assert.strictEqual(
      manifestEntries.length,
      id === 'default' ? 1 : 0,
      `${relativeCss} must ${id === 'default' ? 'ship inside the bundle' : 'load on demand instead of shipping in the bundle'}`
    );
    assert.ok(isPublicStaticPath(`/${relativeCss}`), `${relativeCss} must remain publicly servable`);

    const css = read(relativeCss);
    for (const match of css.matchAll(/url\(\s*["']?\.\/([^"'()?#]+)/gi)) {
      const asset = match[1];
      const assetUrl = `/styles/skins/${id}/${asset}`;
      assert.ok(isPublicStaticPath(assetUrl), `${assetUrl} must remain publicly servable`);
      assert.ok(
        fs.existsSync(path.join(ROOT, 'styles/skins', id, asset)),
        `${id} skin asset ${asset} must live inside styles/skins/${id}`
      );
    }
  }
}

function testInkSkinKeepsMessagesTransparentAndSidebarTranslucent() {
  const ink = read('styles/skins/ink/skin.css');
  const clean = ink.replace(/\/\*[\s\S]*?\*\//g, '');
  const ruleBodiesFor = selector => {
    const bodies = [];
    for (const match of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selectors = match[1].split(',').map(value => value.trim()).filter(Boolean);
      if (selectors.includes(selector)) bodies.push(match[2]);
    }
    return bodies;
  };
  const declarationsFor = selector => {
    const bodies = ruleBodiesFor(selector);
    assert.ok(bodies.length, `ink skin must define ${selector}`);
    return bodies[bodies.length - 1];
  };

  for (const selector of [
    'html[data-skin="ink"] .message.user .bubble',
    'html[data-skin="ink"] .message.assistant .bubble:not(:has(.generated-image-grid)):not(:has(.generated-image-batch-grid))',
    'html[data-skin="ink"] .message.error .bubble',
  ]) {
    const body = declarationsFor(selector);
    assert.ok(/background:\s*transparent\s*!important/.test(body), `${selector} must stay fully transparent`);
    assert.ok(/background-image:\s*none\s*!important/.test(body), `${selector} must not paint a bubble fill`);
    assert.ok(/box-shadow:\s*none\s*!important/.test(body), `${selector} must not keep a card shadow`);
  }

  const sidebar = declarationsFor('html[data-skin="ink"] .session-sidebar');
  assert.ok(/background-color:\s*rgba\(/.test(sidebar), 'sidebar must use a translucent celadon veil');
  assert.ok(/backdrop-filter:\s*blur\(/.test(sidebar), 'sidebar must keep a glass blur behind its veil');
  const alpha = sidebar.match(/background-color:\s*rgba\([^)]*?,\s*(0?\.\d+)\)/);
  assert.ok(alpha && Number(alpha[1]) <= 0.6, 'sidebar veil must let the painting read through');
}
function testSkinsNeverRevealTheLegacyInlineImageDownloadRow() {
  const base = read('styles.css');
  assert.ok(/\.content\s*\.image-download-row\s*\{\s*display:\s*none\s*!important/.test(base),
    'the default theme must keep the legacy in-bubble image download row hidden');

  for (const skin of skinCore.SKINS) {
    const id = String(skin.id);
    if (id === 'default') continue;
    const css = read(`styles/skins/${id}/skin.css`);
    for (const rule of css.split("}")) {
      if (!rule.includes(".image-download-row")) continue;
      const body = rule.slice(rule.lastIndexOf("{") + 1);
      assert.ok(!/display\s*:/.test(body), `${id} skin must not re-display the legacy .image-download-row`);
    }
  }
}

function testInkSkinKeepsImagePreviewActionsLegibleOnPaper() {
  const ink = read('styles/skins/ink/skin.css');
  const clean = ink.replace(/\/\*[\s\S]*?\*\//g, '');
  const ruleBodiesFor = selector => {
    const bodies = [];
    for (const match of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selectors = match[1].split(',').map(value => value.trim()).filter(Boolean);
      if (selectors.includes(selector)) bodies.push(match[2]);
    }
    return bodies;
  };
  const declarationsFor = selector => {
    const bodies = ruleBodiesFor(selector);
    return bodies.length ? bodies[bodies.length - 1] : '';
  };
  const tokenValue = name => {
    let value = '';
    for (const body of ruleBodiesFor(':root[data-skin="ink"]')) {
      const match = body.match(new RegExp(`${name}\\s*:\\s*([^;]+);`));
      if (match) value = match[1].trim();
    }
    return value;
  };
  const luminance = hex => {
    const channels = String(hex).replace('#', '').match(/.{2}/g)?.map(value => parseInt(value, 16) / 255);
    assert.ok(channels?.length === 3, `expected a six-digit hex colour, got ${hex}`);
    return channels
      .map(value => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
      .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
  };
  const contrast = (foreground, background) => {
    const first = luminance(foreground);
    const second = luminance(background);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  };

  const idle = declarationsFor('html[data-skin="ink"] .image-preview-action');
  assert.match(idle, /background:\s*var\(--skin-surface\)\s*!important/,
    'ink preview edit/download buttons must keep the skin surface background');
  assert.match(idle, /color:\s*var\(--skin-muted-strong\)\s*!important/,
    'ink preview edit/download glyphs must inherit a visible ink foreground instead of paper-on-paper');
  assert.doesNotMatch(idle, /color:\s*var\(--base-surface/,
    'ink preview actions must not inherit --base-surface as their foreground');

  const hover = declarationsFor('html[data-skin="ink"] .image-preview-action:hover');
  assert.match(hover, /background:\s*var\(--skin-surface-hover\)\s*!important/,
    'ink preview actions must keep a visible paper hover surface');
  assert.match(hover, /color:\s*var\(--skin-text\)\s*!important/,
    'ink preview hover must darken the glyph rather than fading into the paper');

  const closeIdle = declarationsFor('html[data-skin="ink"] .image-preview-close');
  assert.match(closeIdle, /background:\s*var\(--skin-surface\)\s*!important/,
    'ink preview close must share the same paper shell as edit/copy/download');
  assert.match(closeIdle, /color:\s*var\(--skin-muted-strong\)\s*!important/,
    'ink preview close foreground must match the shared preview action chrome');
  const closeHover = declarationsFor('html[data-skin="ink"] .image-preview-close:hover');
  assert.match(closeHover, /background:\s*var\(--skin-surface-hover\)\s*!important/,
    'ink preview close hover must match the other preview buttons');
  assert.match(closeHover, /color:\s*var\(--skin-text\)\s*!important/,
    'ink preview close hover must use the same high-contrast ink foreground');

  const editPath = declarationsFor('html[data-skin="ink"] .image-preview-edit svg path');
  assert.match(editPath, /stroke:\s*currentColor\s*!important/,
    'ink preview edit glyph must follow the preview action foreground');

  const downloadPath = declarationsFor('html[data-skin="ink"] .image-preview-download svg path');
  assert.match(downloadPath, /stroke:\s*currentColor\s*!important/,
    'ink preview download glyph must follow the preview action foreground');
  assert.doesNotMatch(downloadPath, /#52606d/i,
    'ink preview download glyph must not keep the legacy low-contrast muted colour');

  for (const selector of [
    'html[data-skin="ink"] .image-preview-copy svg path',
    'html[data-skin="ink"] .image-preview-copy svg rect',
  ]) {
    assert.match(declarationsFor(selector), /stroke:\s*var\(--skin-accent-hover\)\s*!important/,
      'ink preview copy glyph must use the skin accent token instead of the default purple');
  }

  assert.match(declarationsFor('html[data-skin="ink"] .image-preview-close svg path'), /stroke:\s*var\(--ink-cinnabar\)\s*!important/,
    'ink preview close glyph must keep the cinnabar foreground');

  const surface = tokenValue('--skin-surface');
  const idleText = tokenValue('--skin-muted-strong');
  const hoverSurface = tokenValue('--skin-surface-hover');
  const hoverText = tokenValue('--skin-text');
  const copyInk = tokenValue('--skin-accent-hover');
  assert.ok(contrast(idleText, surface) >= 4.5, 'ink preview idle glyphs must keep at least 4.5:1 contrast');
  assert.ok(contrast(hoverText, hoverSurface) >= 4.5, 'ink preview hover glyphs must keep at least 4.5:1 contrast');
  assert.ok(contrast(copyInk, surface) >= 4.5, 'ink preview copy glyph must keep at least 4.5:1 contrast on paper');
  assert.ok(contrast(copyInk, hoverSurface) >= 4.5, 'ink preview copy glyph must keep at least 4.5:1 contrast on hover');
  const closeInk = tokenValue('--ink-cinnabar');
  assert.ok(contrast(closeInk, surface) >= 4.5, 'ink preview close glyph must keep at least 4.5:1 contrast on paper');
  assert.ok(contrast(closeInk, hoverSurface) >= 4.5, 'ink preview close glyph must keep at least 4.5:1 contrast on hover');
}

function testEverySkinKeepsTheActiveSessionDistinct() {
  for (const skin of skinCore.SKINS) {
    const id = String(skin.id);
    if (id === 'default') continue;
    const css = read(`styles/skins/${id}/skin.css`);
    const pattern = new RegExp(`html\\[data-skin="${id}"\\] \\.session-tab\\.active(?:,\\s*html\\[data-skin="${id}"\\] \\.session-tab\\.active:hover)?\\s*\\{([^}]*)\\}`, "g");
    const matches = [...css.matchAll(pattern)];
    const body = matches.length ? matches[matches.length - 1][1] : "";
    assert.ok(body, `${id} must style the active session tab`);
    assert.ok(/background/.test(body), `${id} active session must define a selection wash`);
    assert.ok(!/inset\s+\d+px\s+0\s+0/.test(body), `${id} active session must not use a left colour bar`);

    const titleAt = css.indexOf(`html[data-skin="${id}"] .session-tab.active .session-title`);
    assert.ok(titleAt >= 0, `${id} must style the active session title`);
    const titleBody = css.slice(css.indexOf('{', titleAt) + 1, css.indexOf('}', titleAt));
    assert.ok(/font-weight:\s*700/.test(titleBody), `${id} active session title must be bold`);
  }
}

function testSnowSkinKeepsMessagesTransparentAndSidebarTranslucent() {
  const snow = read('styles/skins/snow/skin.css');
  const pass = snow.indexOf('Quiet conversation surfaces');
  assert.ok(pass >= 0, 'snow skin must keep a final quiet-surface pass');
  const tail = snow.slice(pass);

  function lastRuleBody(selector) {
    const at = tail.lastIndexOf(selector);
    assert.ok(at >= 0, `snow skin must define ${selector}`);
    const open = tail.indexOf('{', at);
    const close = tail.indexOf('}', open);
    return tail.slice(open + 1, close);
  }

  for (const selector of [
    'html[data-skin="snow"] .message.user .bubble',
    'html[data-skin="snow"] .message.assistant .bubble',
    'html[data-skin="snow"] .message.error .bubble',
  ]) {
    const body = lastRuleBody(selector);
    assert.ok(/background:\s*transparent\s*!important/.test(body), `${selector} must end fully transparent`);
    assert.ok(/border-color:\s*transparent\s*!important/.test(body), `${selector} must drop its bubble border`);
    assert.ok(/box-shadow:\s*none\s*!important/.test(body), `${selector} must not keep a card shadow`);
  }

  const sidebar = lastRuleBody('html[data-skin="snow"] .session-sidebar');
  assert.ok(/background-color:\s*rgba\(/.test(sidebar), 'sidebar must use a translucent frost veil');
  assert.ok(/backdrop-filter:\s*blur\(/.test(sidebar), 'sidebar must keep a glass blur');
  const alpha = sidebar.match(/background-color:\s*rgba\([^)]*?,\s*(0?\.\d+)\)/);
  assert.ok(alpha && Number(alpha[1]) <= 0.6, 'sidebar veil must stay translucent');
}

function testSnowSkinShipsItsAlpineBackground() {
  const snow = read('styles/skins/snow/skin.css');
  assert.ok(snow.includes(':root[data-skin="snow"]'), 'snow skin must define scoped tokens');
  assert.ok(snow.includes('url("./scenery.jpg?v=1")'), 'snow skin must reference its own alpine background');
  assert.ok(fs.existsSync(path.join(ROOT, 'styles/skins/snow/scenery.jpg')), 'snow background asset must ship inside the skin folder');
  assert.ok(read('styles/skin-system.css').includes('.skin-swatch {'), 'the switcher must keep the shared swatch shell');
  assert.ok(snow.includes('url("./scenery.jpg?v=1")'), 'the snow canvas must resolve relatively so the on-demand sheet finds its own folder');
}

function testSnowSkinKeepsAnnouncementFeedbackAndStatsOnTheGlacierPalette() {
  // Regression: the announcement, feedback and usage-stats features ship their
  // own default palettes (indigo hero chips, saturated-blue tiles and buttons).
  // Every interior surface must stay on the snow glacier frosted-glass contract,
  // so the default feature colors must never leak into the snow skin.
  const snow = read('styles/skins/snow/skin.css');
  for (const selector of [
    'html[data-skin="snow"] .announcement-backdrop {',
    'html[data-skin="snow"] .announcement-surface {',
    'html[data-skin="snow"] .announcement-hero {',
    'html[data-skin="snow"] .announcement-brand-mark,',
    'html[data-skin="snow"] .announcement-body blockquote,',
    'html[data-skin="snow"] .announcement-acknowledge-btn {',
    'html[data-skin="snow"] .announcement-history-panel {',
    'html[data-skin="snow"] .usage-feedback-head {',
    'html[data-skin="snow"] .usage-feedback-foot #usageFeedbackSubmit {',
    'html[data-skin="snow"] .usage-tabs button.active::before {',
    'html[data-skin="snow"] .usage-ranking {',
    'html[data-skin="snow"] .usage-personal-total {',
    'html[data-skin="snow"] .usage-personal-metric-1,',
    'html[data-skin="snow"] .usage-token-badge-2 {',
    'html[data-skin="snow"] .usage-token-badge-4 {',
    'html[data-skin="snow"] .usage-empty {',
  ]) {
    assert.ok(snow.includes(selector), `snow skin must cover ${selector}`);
  }
  for (const staleColor of [
    '#4f46e5', '#4338ca', '#6366f1', '#eef2ff', '#e0e7ff', '#f5f3ff', '#5b21b6',
    '#2563eb', '#1d4ed8', '#eff6ff', '#bfdbfe', '#93c5fd',
    '#7e22ce', '#e9d5ff', '#faf5ff',
  ]) {
    assert.ok(!snow.includes(staleColor), `snow skin must not reuse the default feature color ${staleColor}`);
  }
  // Cascade order guard: the generic frosted badge base must precede the tint
  // ramp group, otherwise .usage-token-badge (equal specificity, later rule)
  // would erase every per-index glacier tint.
  const genericBadge = snow.indexOf('html[data-skin=\"snow\"] .usage-token-badge {');
  const rampBadge = snow.indexOf('html[data-skin=\"snow\"] .usage-token-badge-0 {');
  assert.ok(genericBadge >= 0 && rampBadge > genericBadge,
    'the generic usage-token-badge base rule must come before the per-index tint ramp');
  const accents = (snow.match(/var\(--skin-accent[a-z-]*\)/g) || []).length;
  assert.ok(accents >= 25, `the feature pass must drive accents from skin tokens, found ${accents} var usages`);
}

function testSkinSwitcherTriggerUsesAColourfulPaletteIcon() {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://chatui.local/' });
  const document = dom.window.document;
  const switcher = skinSystem.createSkinSwitcher({ document, storage: dom.window.localStorage, skinCore });
  assert.ok(switcher, 'switcher must render for the icon check');
  switcher.refresh();
  const svg = document.querySelector('.skin-switcher-trigger svg');
  assert.ok(svg, 'skin trigger must render an svg icon');

  const paletteColours = [...svg.querySelectorAll("[fill]")]
    .map(node => String(node.getAttribute("fill") || "").trim().toLowerCase())
    .filter(value => value && value !== "none" && value !== "currentcolor");
  assert.ok(new Set(paletteColours).size >= 4, `palette icon needs at least four distinct paint colours, found ${new Set(paletteColours).size}`);
  assert.ok(svg.querySelectorAll("circle").length >= 4, "palette icon must paint several colour dabs");
  assert.ok(svg.querySelector("path"), "palette icon must keep the painter palette body");

  const css = read('styles/skin-system.css');
  const triggerSvgRule = css.match(/\.skin-switcher-trigger svg \{[^}]*\}/);
  assert.ok(triggerSvgRule, 'trigger svg rule must exist');
  assert.ok(!/stroke:\s*currentColor/.test(triggerSvgRule[0]), "trigger svg rule must not recolour the palette icon with currentColor");
}

function testSkinSwitcherAppliesPersistsAndShowsActiveOption() {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://chatui.local/' });
  const document = dom.window.document;
  const storage = dom.window.localStorage;
  const switcher = skinSystem.createSkinSwitcher({ document, storage, skinCore });
  assert.ok(switcher, 'skin switcher must create against a real DOM');

  switcher.refresh();
  assert.strictEqual(document.documentElement.getAttribute('data-skin'), 'default');
  const trigger = document.querySelector('.skin-switcher-trigger');
  const options = [...document.querySelectorAll('.skin-switcher-option')];
  assert.ok(trigger, 'bottom-right skin trigger must be rendered');
  assert.strictEqual(options.length, skinCore.SKINS.length);
  assert.deepStrictEqual(options.map(option => option.dataset.skinId), skinCore.SKINS.map(skin => String(skin.id)));
  assert.strictEqual(options[0].getAttribute('aria-checked'), 'true');

  trigger.click();
  assert.strictEqual(document.querySelector('.skin-switcher-menu').hidden, false, 'trigger must open the skin menu');
  options[1].click();
  assert.strictEqual(document.documentElement.getAttribute('data-skin'), 'ink');
  assert.strictEqual(storage.getItem(skinCore.SKIN_STORAGE_KEY), 'ink');
  assert.strictEqual(options[1].getAttribute('aria-checked'), 'true');
  assert.strictEqual(document.querySelector('.skin-switcher-menu').hidden, true, 'choosing a skin must close the menu');

  trigger.click();
  options[0].click();
  assert.strictEqual(document.documentElement.getAttribute('data-skin'), 'default');
  assert.strictEqual(storage.getItem(skinCore.SKIN_STORAGE_KEY), 'default');
}

module.exports = [
  testSkinBootScriptAppliesOnlyKnownSkinBeforeBody,
  testSkinCssLoadsAfterDefaultThemeInStableOrder,
  testDefaultSkinExtractsTokensAndAliasesCurrentPalette,
  testInkSkinStaysScopedToItsOwnAttribute,
  testInkSkinUsesApprovedSceneryAndAlignedPalette,
  testEveryRegisteredSkinOwnsAnIsolatedFolder,
  testInkSkinKeepsMessagesTransparentAndSidebarTranslucent,
  testInkSkinKeepsImagePreviewActionsLegibleOnPaper,
  testEverySkinKeepsTheActiveSessionDistinct,
  testSnowSkinKeepsMessagesTransparentAndSidebarTranslucent,
  testSkinsNeverRevealTheLegacyInlineImageDownloadRow,
  testDefaultSkinAdaptsConversationAndWaitingSurfaces,
  testDefaultSkinUsesFlatWhiteCanvas,
  testDefaultSidebarUsesDeepSeekNeutralSurface,
  testDefaultActiveSessionUsesSoftBlueSelection,
  testSnowSkinShipsItsAlpineBackground,
  testSnowSkinKeepsAnnouncementFeedbackAndStatsOnTheGlacierPalette,
  testSkinSwitcherTriggerUsesAColourfulPaletteIcon,
  testSkinSwitcherAppliesPersistsAndShowsActiveOption,
];
