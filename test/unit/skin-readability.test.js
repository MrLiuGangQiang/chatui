'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '../..');
const SKINS = ['default', 'ink', 'snow', 'serene'];

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8').replace(/\r\n?/g, '\n');
}

function stripComments(css) {
  return String(css || '').replace(/\/\*[\s\S]*?\*\//g, ' ');
}

function declarations(body) {
  const values = {};
  for (const match of String(body || '').matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    values[match[1].toLowerCase()] = match[2].trim();
  }
  return values;
}

function effectiveSkinTokens(id) {
  const css = stripComments(read(`styles/skins/${id}/skin.css`));
  const pattern = id === 'default'
    ? /:root\s*\{([^{}]*)\}/g
    : new RegExp(`:root\\[data-skin="${id}"\\]\\s*\\{([^{}]*)\\}`, 'g');
  const tokens = {};
  for (const match of css.matchAll(pattern)) Object.assign(tokens, declarations(match[1]));
  return tokens;
}

function parseHex(value, label) {
  const raw = String(value || '').trim();
  const match = raw.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  assert.ok(match, `${label} must be an opaque hex colour, got ${raw || '(missing)'}`);
  const hex = match[1].length === 3 ? match[1].split('').map(part => part + part).join('') : match[1];
  return [0, 2, 4].map(index => parseInt(hex.slice(index, index + 2), 16));
}

function luminance(rgb) {
  const channels = rgb.map(value => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(foreground, background) {
  const first = luminance(parseHex(foreground, 'foreground'));
  const second = luminance(parseHex(background, 'background'));
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

function lastRuleBody(css, selectorPattern) {
  let body = '';
  for (const match of stripComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1].replace(/\s+/g, ' ').trim();
    if (selectorPattern.test(selector)) body = match[2];
  }
  return body;
}

function testEverySkinCorePaletteMeetsAaContrast() {
  for (const id of SKINS) {
    const tokens = effectiveSkinTokens(id);
    const at = name => tokens[`--skin-${name}`];
    const pairs = [
      ['text/surface', at('text'), at('surface'), 7],
      ['text/canvas', at('text'), at('canvas'), 7],
      ['muted/surface', at('muted'), at('surface'), 4.5],
      ['muted/canvas', at('muted'), at('canvas'), 4.5],
      ['muted-strong/surface', at('muted-strong'), at('surface'), 4.5],
      ['muted-strong/canvas', at('muted-strong'), at('canvas'), 4.5],
      ['faint/surface', at('faint'), at('surface'), 4.5],
      ['faint/canvas', at('faint'), at('canvas'), 4.5],
      ['accent/surface', at('accent'), at('surface'), 4.5],
      ['accent/canvas', at('accent'), at('canvas'), 4.5],
      ['accent/accent-soft', at('accent'), at('accent-soft'), 4.5],
      ['accent-hover/surface', at('accent-hover'), at('surface'), 4.5],
      ['accent-hover/accent-soft', at('accent-hover'), at('accent-soft'), 4.5],
      ['accent-contrast/accent', at('accent-contrast'), at('accent'), 4.5],
      ['accent-contrast/accent-hover', at('accent-contrast'), at('accent-hover'), 4.5],
      ['danger/surface', at('danger'), at('surface'), 4.5],
      ['success/surface', at('success'), at('surface'), 4.5],
      ['warning/surface', at('warning'), at('surface'), 4.5],
    ];
    for (const [label, foreground, background, minimum] of pairs) {
      const ratio = contrastRatio(foreground, background);
      assert.ok(
        ratio >= minimum,
        `${id} ${label} contrast must be at least ${minimum}:1, got ${ratio.toFixed(2)} (${foreground} on ${background})`
      );
    }
  }
}

function testWelcomePaletteUsesSkinControlPoints() {
  const css = read('styles/flat-theme.css');
  const marker = css.lastIndexOf('\n.welcome-hero{');
  const end = css.indexOf('/* low-height desktop density */', marker);
  assert.ok(marker >= 0 && end > marker, 'the final flat welcome block must stay identifiable');
  const welcome = css.slice(marker, end);

  assert.match(welcome, /\.welcome-kicker\s*\{[^}]*color:\s*var\(--skin-accent\)\s*!important/);
  assert.match(welcome, /\.welcome-title>span\s*\{[^}]*color:\s*var\(--skin-accent\)\s*!important/);
  assert.match(welcome, /\.welcome-feature-card p\s*\{[^}]*color:\s*var\(--skin-muted\)\s*!important/);
  assert.match(welcome, /\.welcome-guidelines-head>p\{[^}]*color:\s*var\(--skin-muted\)\s*!important/);
  for (const stale of ['#4f46e5', '#eef2ff', '#e0e7ff', '#7c8698', '#98a1b2']) {
    assert.ok(!welcome.toLowerCase().includes(stale), `welcome rules must not retain default-only colour ${stale}`);
  }
}

function testDefaultSkinBridgesSharedFlatThemeTokensToSkinContract() {
  const defaults = stripComments(read('styles/skins/default/skin.css')).match(/:root\s*\{([\s\S]*?)\}/g).join('\n');
  for (const [name, source] of Object.entries({
    '--base-surface': '--skin-surface',
    '--base-line': '--skin-border',
    '--base-line-strong': '--skin-border-strong',
    '--base-text-strong': '--skin-text',
    '--base-text-body': '--skin-text',
    '--base-text-muted': '--skin-muted',
    '--base-text-faint': '--skin-faint',
    '--base-accent': '--skin-accent',
    '--base-accent-hover': '--skin-accent-hover',
    '--base-accent-soft': '--skin-accent-soft',
    '--base-accent-border': '--skin-accent-border',
    '--base-danger': '--skin-danger',
    '--base-success': '--skin-success',
    '--base-warning': '--skin-warning',
    '--ann-accent': '--skin-accent',
    '--ann-surface': '--skin-surface',
    '--ann-text-muted': '--skin-muted',
    '--usage-accent': '--skin-accent',
    '--usage-surface': '--skin-surface',
    '--usage-text-muted': '--skin-muted',
  })) {
    assert.match(
      defaults,
      new RegExp(`${name}\\s*:\\s*var\\(${source}\\)\\s*;`),
      `default skin must bridge ${name} to ${source}`
    );
  }
}

function testSereneWelcomeCardsUseWarmReadableVeil() {
  const css = read('styles/skins/serene/skin.css');
  const body = lastRuleBody(css, /data-skin="serene".*\.welcome-feature-card.*\.welcome-guidelines/);
  assert.ok(body, 'serene must style its welcome cards as readable surfaces');
  const alpha = body.match(/background-color\s*:\s*rgba\([^)]*,\s*(0?\.\d+)\)/);
  assert.ok(alpha && Number(alpha[1]) >= 0.75, `serene welcome card veil must be at least .75 opaque, got ${alpha && alpha[1]}`);
  assert.match(body, /backdrop-filter\s*:\s*blur\(/);
  assert.doesNotMatch(body, /background(?:-color)?\s*:\s*transparent/);
}

function testLauncherGradientsUseSkinControlPoints() {
  const html = read('index.html');
  const usage = read('client/ui/usage-stats.js');
  const imageEdit = read('client/ui/image-edit-entry.js');
  for (const [name, source] of [['index.html', html], ['usage-stats.js', usage], ['image-edit-entry.js', imageEdit]]) {
    assert.ok(!/stop-color\s*=\s*["']#/i.test(source), `${name} launcher gradients must not bake hex colours into SVG stops`);
    for (const token of ['skin-launcher-stop-a', 'skin-launcher-stop-b', 'skin-launcher-stop-c']) {
      assert.ok(source.includes(token), `${name} must use ${token}`);
    }
  }
  const switcherCss = read('styles/skin-system.css');
  for (const token of ['--skin-launcher-a', '--skin-launcher-b', '--skin-launcher-c']) {
    assert.ok(switcherCss.includes(`var(${token}`), `skin-system.css must bind launcher stops to ${token}`);
  }
  assert.ok(switcherCss.includes('var(--skin-launcher-pulse'), 'skin-system.css must bind the launcher pulse colour');
  for (const id of SKINS) {
    const tokens = effectiveSkinTokens(id);
    for (const name of ['launcher-a', 'launcher-b', 'launcher-c', 'launcher-pulse']) {
      assert.ok(tokens[`--skin-${name}`], `${id} must define --skin-${name}`);
    }
  }
}

function testSkinFontStacksUseResolvableSystemFaces() {
  const flat = read('styles/flat-theme.css');
  const body = lastRuleBody(flat, /^body$/);
  assert.ok(body, 'flat-theme body rule must exist');
  assert.ok(!/Inter\b/.test(body), 'default body font stack must not depend on unbundled Inter');
  assert.ok(/system-ui/.test(body) && /"Segoe UI"/.test(body) && /"Microsoft YaHei"/.test(body),
    'default body font stack must use the shared system-first stack');

  const announcement = read('styles/surfaces/announcement.css');
  assert.ok(!/font-family:[^;]*\bInter\b/.test(announcement), 'announcement typography must not depend on unbundled Inter');

  const cssFiles = [path.join(ROOT, 'styles.css'), ...fs.readdirSync(path.join(ROOT, 'styles'), { withFileTypes: true }).flatMap(entry => {
    const target = path.join(ROOT, 'styles', entry.name);
    if (entry.isDirectory()) return fs.readdirSync(target).filter(name => name.endsWith('.css')).map(name => path.join(target, name));
    return entry.name.endsWith('.css') ? [target] : [];
  })];
  for (const file of cssFiles) {
    const source = stripComments(fs.readFileSync(file, 'utf8'));
    assert.ok(!/font-family\s*:[^;]*\bInter\b/.test(source), `${path.relative(ROOT, file)} must not depend on unbundled Inter`);
  }
  const snowTokens = effectiveSkinTokens('snow');
  const snowCss = read('styles/skins/snow/skin.css');
  for (const absent of ['Nunito', 'YouYuan', 'HarmonyOS', 'MiSans', 'Varela Round', 'Quicksand']) {
    assert.ok(!snowCss.includes(absent), `snow must not rely on unavailable ${absent}`);
  }
  assert.match(snowTokens['--snow-font-display'], /^"Trebuchet MS"/, 'snow display stack must keep its widely available Latin face first');
  assert.match(snowTokens['--snow-font-body'], /Segoe UI Variable Text/, 'snow body stack must prefer the platform UI face');

  const sereneTokens = effectiveSkinTokens('serene');
  assert.match(sereneTokens['--serene-font-display'], /^"Noto Serif SC"/, 'serene display stack must keep its serif first');
  assert.ok(!sereneTokens['--serene-font-display'].includes('"Microsoft YaHei UI"'),
    'serene display stack must not fall back to a sans face before generic serif');
  assert.match(sereneTokens['--serene-font-display'], /serif$/, 'serene display stack must end in generic serif');

  const inkCss = read('styles/skins/ink/skin.css');
  const inkTokens = effectiveSkinTokens('ink');
  assert.ok(inkTokens['--ink-font-ui'], 'ink must define a UI sans stack for controls and metadata');
  assert.match(inkCss, /html\[data-skin="ink"\] button,\s*html\[data-skin="ink"\] input,\s*html\[data-skin="ink"\] textarea,\s*html\[data-skin="ink"\] select\s*\{[^}]*font-family:\s*var\(--ink-font-ui\)\s*!important/,
    'ink controls must use the UI sans stack');
  assert.ok(!/font-optical-sizing\s*:/.test(inkCss), 'ink must not claim optical sizing for static fonts');
}

function testCoreReadableTextUsesTwelvePixelsOrMore() {
  const messages = read('styles/messages.css');
  assert.match(messages, /\.message-meta,[\s\S]*?font-size:12px!important/, 'message metadata must be at least 12px');
  assert.match(messages, /@media \(max-width:640px\)[\s\S]*?\.message-meta[\s\S]*?font-size:12px!important/,
    'mobile message metadata must stay at least 12px');

  const announcement = read('styles/surfaces/announcement.css');
  assert.ok(!/font-size:\s*(?:10(?:\.5)?|11(?:\.5)?)px/.test(announcement),
    'announcement labels must use at least 12px');
  const usage = read('styles/surfaces/usage-stats.css');
  assert.ok(!/font-size:\s*(?:10(?:\.5)?|11(?:\.5)?)px/.test(usage),
    'usage labels must use at least 12px');

  const flat = read('styles/flat-theme.css');
  const marker = flat.lastIndexOf('\n.welcome-hero{');
  const end = flat.indexOf('/* low-height desktop density */', marker);
  const welcome = flat.slice(marker, end);
  assert.match(welcome, /\.welcome-kicker\{[^}]*font-size:12px!important/,
    'welcome kicker must use 12px');
  assert.match(welcome, /\.welcome-guideline>span\{[^}]*font-size:12px!important/,
    'welcome guideline markers must use 12px');

  const ink = read('styles/skins/ink/skin.css');
  assert.match(ink, /\.message-meta\s*\{[^}]*font-size:\s*12px\s*!important/,
    'ink message metadata must use 12px');
}
function testStylesUseStandardFontWeights() {
  function walk(directory) {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
      const target = path.join(directory, entry.name);
      return entry.isDirectory() ? walk(target) : [target];
    });
  }
  const offenders = [];
  for (const file of [path.join(ROOT, 'styles.css'), ...walk(path.join(ROOT, 'styles')).filter(file => file.endsWith('.css'))]) {
    const css = stripComments(fs.readFileSync(file, 'utf8'));
    for (const match of css.matchAll(/font-weight\s*:\s*(\d+)/gi)) {
      const weight = Number(match[1]);
      if (weight % 100 !== 0) offenders.push(`${path.relative(ROOT, file)}:${weight}`);
    }
  }
  assert.deepStrictEqual(offenders, [], `font weights must use the standard 100-step scale: ${offenders.slice(0, 8).join(', ')}`);
}

function testInkConsolidatesItsPaletteAndCeladonIdentity() {
  const ink = stripComments(read('styles/skins/ink/skin.css'));
  assert.strictEqual((ink.match(/:root\[data-skin="ink"\]\s*\{/g) || []).length, 1,
    'ink must keep one authoritative token block');
  assert.ok(!ink.includes('#52606d'), 'ink must drop the legacy cool slate accent');
  const skinCore = read('client/core/skin.js');
  assert.ok(skinCore.includes('青瓷主色') && skinCore.includes('朱砂点缀'), 'the ink catalog description must match its celadon/cinnabar identity');
  const swatch = lastRuleBody(read('styles/skin-system.css'), /^\.skin-swatch-ink$/);
  assert.ok(swatch.includes('#526f66') && swatch.includes('#a8452c'), 'the ink swatch must show celadon primary and cinnabar accent');
}

module.exports = [
  testEverySkinCorePaletteMeetsAaContrast,
  testWelcomePaletteUsesSkinControlPoints,
  testDefaultSkinBridgesSharedFlatThemeTokensToSkinContract,
  testSereneWelcomeCardsUseWarmReadableVeil,
  testLauncherGradientsUseSkinControlPoints,
  testSkinFontStacksUseResolvableSystemFaces,
  testCoreReadableTextUsesTwelvePixelsOrMore,
  testStylesUseStandardFontWeights,
  testInkConsolidatesItsPaletteAndCeladonIdentity,
];
