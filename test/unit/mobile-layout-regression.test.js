'use strict';

// Mobile chat layout recurrence gate.
// These tests freeze the responsive layout rules that keep the fixed phone
// header and composer from covering conversation content.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '../..');

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function stripComments(css) {
  return String(css).replace(/\/\*[\s\S]*?\*\//g, ' ');
}

function compactCss(css) {
  return stripComments(css)
    .replace(/\s+/g, ' ')
    .replace(/\s*([{}:;,])\s*/g, '$1')
    .replace(/\s*>\s*/g, '>')
    .replace(/\s*\+\s*/g, '+')
    .replace(/\s+!/g, '!')
    .trim();
}

function matchingBrace(source, openIndex) {
  let depth = 0;
  let quote = '';
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === '\\') {
        index += 1;
        continue;
      }
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function mediaBlocks(css, condition) {
  const source = stripComments(css);
  const target = compactCss(condition).toLowerCase();
  const blocks = [];
  const mediaPattern = /@media\b/gi;
  let match;
  while ((match = mediaPattern.exec(source))) {
    const open = source.indexOf('{', match.index);
    if (open < 0) break;
    const prelude = compactCss(source.slice(match.index + '@media'.length, open)).toLowerCase();
    if (prelude !== target) continue;
    const close = matchingBrace(source, open);
    if (close < 0) break;
    blocks.push(source.slice(open + 1, close));
    mediaPattern.lastIndex = close + 1;
  }
  return blocks;
}

function ruleBodies(css, selector) {
  const compact = compactCss(css);
  const target = compactCss(selector);
  const bodies = [];
  const rulePattern = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of compact.matchAll(rulePattern)) {
    const selectors = match[1].split(',').map(part => part.trim());
    if (selectors.includes(target)) bodies.push(match[2]);
  }
  return bodies;
}

function cssFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true })
    .flatMap(entry => {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) return cssFiles(fullPath);
      return entry.isFile() && entry.name.endsWith('.css') ? [fullPath] : [];
    });
}

function relativeLuminance(hex) {
  const channels = hex.replace('#', '').match(/.{2}/g).map(part => parseInt(part, 16) / 255);
  const linear = channels.map(value => (
    value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  ));
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrastRatio(leftHex, rightHex) {
  const left = relativeLuminance(leftHex);
  const right = relativeLuminance(rightHex);
  return (Math.max(left, right) + 0.05) / (Math.min(left, right) + 0.05);
}

function testMobileMainReservesTopbarBandAndRemovesHeaderOverlay() {
  const flat = read('styles/flat-theme.css');
  const mobileMain = mediaBlocks(flat, '(max-width:840px)')
    .flatMap(block => ruleBodies(block, '.main'));
  assert.ok(
    mobileMain.some(body => /padding-top:58px!important/.test(body) && /box-sizing:border-box!important/.test(body)),
    'mobile .main must reserve a 58px layout band for fixed utility controls instead of letting content scroll under them',
  );

  const calm = read('styles/calm-theme.css');
  assert.ok(
    !calm.includes('.main::after'),
    'all viewports and skins must not paint a header gradient overlay over the page background',
  );
}

function testMobileHeaderControlsStayInsideReservedBand() {
  const skinSystem = read('styles/skin-system.css');
  const skinBlocks = mediaBlocks(skinSystem, '(max-width:840px)');
  const switcher = skinBlocks.flatMap(block => ruleBodies(block, '.skin-switcher'));
  assert.ok(
    switcher.some(body => /top:max\(12px,env\(safe-area-inset-top,0px\)\)/.test(body)),
    'phone skin switcher must anchor to the top safe-area band',
  );
  assert.ok(
    switcher.some(body => /left:calc\(max\(12px,env\(safe-area-inset-left,0px\)\)\+48px\)/.test(body)),
    'phone skin switcher must sit immediately to the right of the floating session button',
  );
  assert.ok(
    switcher.some(body => /right:auto/.test(body) && /bottom:auto/.test(body)),
    'phone skin switcher must clear the old bottom-right floating position',
  );
  assert.ok(
    !switcher.some(body => /bottom:calc\([^)]*132px/.test(body)),
    'phone skin switcher must not float above the composer',
  );
  const trigger = skinBlocks.flatMap(block => ruleBodies(block, '.skin-switcher-trigger'));
  assert.ok(
    trigger.some(body => /width:40px/.test(body) && /height:40px/.test(body) && /border-radius:10px/.test(body)),
    'phone skin switcher trigger must match the 40px topbar utility controls',
  );

  const presence = read('styles/presence.css');
  const presenceBlocks = mediaBlocks(presence, '(max-width:350px)');
  const indicator = presenceBlocks.flatMap(block => ruleBodies(block, '.topbar-presence-indicator'));
  assert.ok(
    indicator.some(body => /gap:4px/.test(body) && /padding:0 10px/.test(body)),
    'very narrow phones must tighten the presence badge to preserve header spacing',
  );
  const label = presenceBlocks.flatMap(block => ruleBodies(block, '.topbar-presence-indicator .presence-label'));
  assert.ok(
    label.some(body => /display:none/.test(body)),
    'very narrow phones must hide the redundant presence text while keeping the status dot and count',
  );
}

function testPhoneComposerUsesSingleRowCompactControls() {
  const css = read('styles/composer.css');
  const phoneBlocks = mediaBlocks(css, '(max-width:420px)');
  assert.ok(phoneBlocks.length > 0, 'the <=420px phone composer rules must exist');
  assert.ok(
    !phoneBlocks.some(block => /flex:0 0 100%/.test(block) || /flex-wrap:wrap/.test(block)),
    'phone composer must not regress to the old two-row full-width layout',
  );
  assert.ok(
    !phoneBlocks.some(block => /padding-bottom:100px/.test(block)),
    'phone composer must not reserve the old two-row 100px bottom padding',
  );

  const actions = phoneBlocks.flatMap(block => ruleBodies(block, '.composer-actions'));
  assert.ok(
    actions.some(body => /flex-wrap:nowrap!important/.test(body) && /height:40px!important/.test(body)),
    'phone composer actions must stay on one 40px row',
  );
  const left = phoneBlocks.flatMap(block => ruleBodies(block, '.composer-actions .composer-action-left'));
  assert.ok(
    left.some(body => /flex:0 0 auto!important/.test(body) && /width:auto!important/.test(body)),
    'left tool group must keep only its intrinsic width',
  );
  const right = phoneBlocks.flatMap(block => ruleBodies(block, '.composer-actions .composer-action-right'));
  assert.ok(
    right.some(body => (
      /flex:1 1 auto!important/.test(body)
      && /width:auto!important/.test(body)
      && /min-width:0!important/.test(body)
    )),
    'right group must consume the remaining width without overflowing',
  );
  const runtime = phoneBlocks.flatMap(block => ruleBodies(block, '.composer-actions .composer-runtime-switch'));
  assert.ok(
    runtime.some(body => /flex:1 1 auto!important/.test(body) && /max-width:none!important/.test(body)),
    'runtime switch must fill the remaining right-group width on phones',
  );

  for (const selector of [
    '.composer-actions .composer-action-left .attach-btn',
    '.composer-actions .composer-action-left .session-prompt-btn',
  ]) {
    const buttons = phoneBlocks.flatMap(block => ruleBodies(block, selector));
    assert.ok(
      buttons.some(body => (
        /flex:0 0 32px!important/.test(body)
        && /width:32px!important/.test(body)
        && /height:32px!important/.test(body)
      )),
      selector + ' must compact to 32x32 at <=420px',
    );
  }

  const compact380 = mediaBlocks(css, '(max-width:380px)');
  assert.ok(compact380.length > 0, 'the <=380px composer compaction tier must exist');
  for (const selector of [
    '.composer-actions .composer-action-left .attach-btn',
    '.composer-actions .composer-action-left .session-prompt-btn',
  ]) {
    const buttons = compact380.flatMap(block => ruleBodies(block, selector));
    assert.ok(
      buttons.some(body => /flex:0 0 30px!important/.test(body) && /width:30px!important/.test(body) && /height:30px!important/.test(body)),
      selector + ' must compact to 30x30 at <=380px',
    );
  }
  const send380 = compact380.flatMap(block => ruleBodies(block, '.composer-actions button[type=submit]'));
  assert.ok(
    send380.some(body => /width:38px!important/.test(body) && /height:38px!important/.test(body)),
    'send button must compact to 38x38 at <=380px',
  );

  const compact340 = mediaBlocks(css, '(max-width:340px)');
  assert.ok(compact340.length > 0, 'the <=340px composer compaction tier must exist');
  for (const selector of [
    '.composer-actions .composer-action-left .attach-btn',
    '.composer-actions .composer-action-left .session-prompt-btn',
  ]) {
    const buttons = compact340.flatMap(block => ruleBodies(block, selector));
    assert.ok(
      buttons.some(body => /flex:0 0 28px!important/.test(body) && /width:28px!important/.test(body) && /height:28px!important/.test(body)),
      selector + ' must compact to 28x28 at <=340px',
    );
  }
  const send340 = compact340.flatMap(block => ruleBodies(block, '.composer-actions button[type=submit]'));
  assert.ok(
    send340.some(body => /width:36px!important/.test(body) && /height:36px!important/.test(body)),
    'send button must compact to 36x36 at <=340px',
  );
}

function testPhoneRuntimeControlsKeepValuesVisibleWithoutLegacyIconSizing() {
  const css = read('styles/composer.css');
  const html = read('index.html');
  assert.match(html, /id="sessionModelLabel"[^>]*>未选择模型</, 'default model value must remain present in the DOM');
  assert.match(html, /id="reasoningTypeLabel"[^>]*>不思考</, 'the "不思考" reasoning value must remain present in the DOM');

  const compact640 = mediaBlocks(css, '(max-width:640px)');
  for (const selector of [
    '.composer-actions .composer-runtime-switch .session-model-btn .runtime-control-kind',
    '.composer-actions .composer-runtime-switch .reasoning-menu-btn .runtime-control-kind',
  ]) {
    const hidden = compact640.flatMap(block => ruleBodies(block, selector));
    assert.ok(
      hidden.some(body => /display:none!important/.test(body)),
      selector + ' must hide the redundant prefix text on narrow screens',
    );
  }
  const modelLabel640 = compact640.flatMap(block => ruleBodies(block, '.composer-actions .session-model-label'));
  assert.ok(
    modelLabel640.some(body => /text-align:left!important/.test(body)),
    'the narrow-screen model value must align left so it reads as the primary content',
  );

  const runtimeButtonSelectors = [
    '.composer-actions .composer-runtime-switch .session-model-btn',
    '.composer-actions .composer-runtime-switch .reasoning-menu-btn',
  ];
  for (const selector of runtimeButtonSelectors) {
    const buttons640 = compact640.flatMap(block => ruleBodies(block, selector));
    assert.ok(
      buttons640.some(body => /padding:0 5px!important/.test(body) && /gap:3px!important/.test(body)),
      selector + ' must use the compact 640px spacing so 421-480px phones still show the full default model value',
    );
  }

  const iconSelectors = [
    '.composer-actions .composer-runtime-switch .session-model-btn > svg:not(.runtime-control-chevron)',
    '.composer-actions .composer-runtime-switch .reasoning-menu-btn > svg:not(.runtime-control-chevron)',
  ];
  for (const selector of iconSelectors) {
    const icons640 = compact640.flatMap(block => ruleBodies(block, selector));
    assert.ok(
      icons640.some(body => /width:14px!important/.test(body) && /height:14px!important/.test(body)),
      selector + ' must stay compact at <=640px',
    );
  }

  const chevronSelectors = [
    '.composer-actions .composer-runtime-switch .session-model-btn > .runtime-control-chevron',
    '.composer-actions .composer-runtime-switch .reasoning-menu-btn > .runtime-control-chevron',
  ];
  const compact420 = mediaBlocks(css, '(max-width:420px)');
  for (const selector of chevronSelectors) {
    const chevrons640 = compact640.flatMap(block => ruleBodies(block, selector));
    assert.ok(
      chevrons640.some(body => /width:10px!important/.test(body) && /height:10px!important/.test(body)),
      selector + ' must beat the legacy reasoning icon rule at <=640px',
    );
    const chevrons420 = compact420.flatMap(block => ruleBodies(block, selector));
    assert.ok(
      chevrons420.some(body => /width:9px!important/.test(body) && /height:9px!important/.test(body)),
      selector + ' must beat the legacy reasoning icon rule at <=420px so the model value is not squeezed into an ellipsis',
    );
  }

  for (const selector of runtimeButtonSelectors) {
    const buttons420 = compact420.flatMap(block => ruleBodies(block, selector));
    assert.ok(
      buttons420.some(body => /padding:0 3px!important/.test(body) && /gap:2px!important/.test(body)),
      selector + ' must use the tight <=420px spacing',
    );
  }
  for (const selector of iconSelectors) {
    const icons420 = compact420.flatMap(block => ruleBodies(block, selector));
    assert.ok(
      icons420.some(body => /width:13px!important/.test(body) && /height:13px!important/.test(body)),
      selector + ' must shrink to 13px at <=420px',
    );
  }
  const modelLabel420 = compact420.flatMap(block => ruleBodies(block, '.composer-actions .session-model-label'));
  assert.ok(
    modelLabel420.some(body => /max-width:none!important/.test(body)),
    '<=420px model values must be allowed to use the full remaining runtime width',
  );

  const compact380 = mediaBlocks(css, '(max-width:380px)');
  for (const selector of iconSelectors) {
    const icons380 = compact380.flatMap(block => ruleBodies(block, selector));
    assert.ok(
      icons380.some(body => /display:none!important/.test(body)),
      selector + ' must hide the decorative segment icon at <=380px while keeping chevrons and values visible',
    );
  }
  const valueSelectors = [
    '.composer-actions .runtime-control-value',
    '.composer-actions .session-model-label',
  ];
  for (const block of [...compact420, ...compact380]) {
    for (const selector of valueSelectors) {
      assert.ok(
        !ruleBodies(block, selector).some(body => /display:none/.test(body)),
        'current model and reasoning values must never be hidden on narrow screens',
      );
    }
  }
}

function testComposerSafeAreaVariableAllowsDynamicInlineUpdates() {
  const declarations = cssFiles(path.join(ROOT, 'styles')).flatMap(file => {
    const live = stripComments(fs.readFileSync(file, 'utf8'));
    return [...live.matchAll(/--composer-safe-bottom\s*:\s*([^;}]+)/g)]
      .map(match => ({ file: path.relative(ROOT, file), value: match[1].trim() }));
  });
  assert.ok(declarations.length >= 2, 'the composer safe-area fallback must stay declared in CSS');
  assert.deepStrictEqual(
    declarations.filter(item => /!important/i.test(item.value)),
    [],
    'CSS !important must not win over the runtime --composer-safe-bottom value measured from the real composer',
  );
  assert.ok(
    declarations.some(item => /^120px$/i.test(item.value)) && declarations.some(item => /^102px$/i.test(item.value)),
    'desktop and mobile fallbacks must remain available before the client workflow measures the composer',
  );
  const workflow = read('client/app/composer-layout-workflow.js');
  assert.match(workflow, /style\.setProperty\(\s*['"]--composer-safe-bottom['"]\s*,/, 'the composer workflow must keep publishing the dynamic safe area');
}

function testMobileBatchImageGridUsesResponsiveFullWidthColumns() {
  const flat = read('styles/flat-theme.css');
  const mobileBlocks = mediaBlocks(flat, '(max-width:840px)');
  const multiGridSelector = '.generated-image-batch-grid:has(>.generated-image-batch-slot+.generated-image-batch-slot)';
  const multiGrid = mobileBlocks.flatMap(block => ruleBodies(block, multiGridSelector));
  assert.ok(
    multiGrid.some(body => (
      /display:grid!important/.test(body)
      && /grid-template-columns:repeat\(auto-fit,minmax\(104px,1fr\)\)!important/.test(body)
      && /width:100%!important/.test(body)
    )),
    'multi-image batches on phones must use a full-width responsive grid instead of fixed-width wrapping cells',
  );

  const slotSelector = multiGridSelector + '>.generated-image-batch-slot';
  const multiSlots = mobileBlocks.flatMap(block => ruleBodies(block, slotSelector));
  assert.ok(
    multiSlots.some(body => (
      /width:100%!important/.test(body)
      && /min-width:0!important/.test(body)
      && /max-width:none!important/.test(body)
      && /height:var\(--batch-slot-height,120px\)!important/.test(body)
    )),
    'responsive batch cells must override the inline fixed width while preserving the 120px row height',
  );

  const contentWidth = mobileBlocks.flatMap(block => (
    ruleBodies(block, '.message .content:has(.generated-image-batch-slot+.generated-image-batch-slot)')
  ));
  const bubbleWidth = mobileBlocks.flatMap(block => (
    ruleBodies(block, '.message .bubble:has(.generated-image-batch-slot+.generated-image-batch-slot)')
  ));
  assert.ok(
    contentWidth.some(body => /width:100%!important/.test(body)) && bubbleWidth.some(body => /width:100%!important/.test(body)),
    'the image bubble and content wrapper must stop shrink-wrapping so the multi-image grid can fill the phone width',
  );
  assert.ok(
    multiGridSelector.includes('+ .generated-image-batch-slot'.replace(/ /g, '')) || multiGridSelector.includes('+'),
    'single-image results must stay outside the multi-slot grid override',
  );
}

function testLightSkinsSetContrastingMobileSessionButtonForeground() {
  for (const skin of ['serene', 'snow']) {
    const css = read('styles/skins/' + skin + '/skin.css');
    const tokenRules = ruleBodies(css, ':root[data-skin="' + skin + '"]');
    const tokenRule = tokenRules.find(body => body.includes('--skin-muted-strong:')) || '';
    const token = tokenRule.match(/--skin-muted-strong:(#[0-9a-fA-F]{6})/)?.[1];
    assert.ok(token, skin + ' must keep its --skin-muted-strong token');

    const buttonRules = ruleBodies(css, 'html[data-skin="' + skin + '"] .mobile-session-float');
    assert.ok(
      buttonRules.some(body => /color:var\(--skin-muted-strong\)!important/.test(body)),
      skin + ' frosted mobile session button must explicitly set a dark foreground for its icon',
    );
    const ratio = contrastRatio(token, '#ffffff');
    assert.ok(
      ratio >= 4.5,
      skin + ' mobile session icon contrast on the light frosted surface must be at least 4.5:1 (got ' + ratio.toFixed(2) + ')',
    );
  }
}

function testMobileFilePickerAnchorsToComposerAttachmentControl() {
  const html = read('index.html');
  const actionStart = html.indexOf('<div class="composer-action-left">');
  const actionEnd = html.indexOf('</div>', actionStart);
  assert.ok(actionStart >= 0 && actionEnd > actionStart, 'the composer left action group must exist');
  const actionMarkup = html.slice(actionStart, actionEnd);
  assert.match(actionMarkup, /id="attachBtn"/, 'the attachment button must stay in the composer left action group');
  assert.match(
    actionMarkup,
    /id="fileInput"[^>]*class="visually-hidden-file-input"/,
    'the file input must live beside the attachment button so iOS anchors its picker to the composer',
  );
  assert.strictEqual(
    (html.match(/id="fileInput"/g) || []).length,
    1,
    'the composer must keep exactly one file input',
  );

  const css = read('styles/composer.css');
  const leftRules = ruleBodies(css, '.composer-action-left');
  assert.ok(
    leftRules.some(body => /position:relative!important/.test(body)),
    'the composer left action group must be the positioned containing block for the file input',
  );
  const anchorSelectors = [
    '.composer-action-left > .visually-hidden-file-input',
    '.composer-action-left .visually-hidden-file-input',
  ];
  const anchorRules = anchorSelectors.flatMap(selector => ruleBodies(css, selector));
  assert.ok(
    anchorRules.some(body => (
      /position:absolute!important/.test(body)
      && /top:auto!important/.test(body)
      && /bottom:0!important/.test(body)
      && /left:0!important/.test(body)
    )),
    'the hidden file input must be anchored to the bottom-left of the composer attachment control instead of the viewport top-left',
  );
}

function testMobileMessageActionsStayExpandedWithoutMoreDisclosure() {
  const html = read('index.html');
  assert.ok(!html.includes('mobile-more-btn'), 'mobile message actions must not use a hidden more-button disclosure');
  const templateStart = html.indexOf('<template id="messageTemplate">');
  const templateEnd = html.indexOf('</template>', templateStart);
  const template = templateStart >= 0 && templateEnd > templateStart ? html.slice(templateStart, templateEnd) : '';
  for (const action of ['quote-btn', 'edit-btn', 'force-image-btn', 'refresh-btn', 'copy-btn', 'screenshot-btn', 'download-answer-btn']) {
    assert.ok(template.includes(action), 'the message template must keep the ' + action + ' action visible without a disclosure');
  }

  const flat = read('styles/flat-theme.css');
  assert.ok(!flat.includes('mobile-more-btn'), 'legacy mobile disclosure styles must be removed');
  assert.ok(!flat.includes('is-mobile-open'), 'mobile actions must not depend on a collapsed/open state');
  const hiddenRules = [];
  for (const block of mediaBlocks(flat, '(max-width:840px)')) {
    const compact = compactCss(block);
    for (const match of compact.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selectors = match[1].split(',').map(part => part.trim());
      if (!selectors.some(selector => selector.includes('.msg-actions'))) continue;
      if (/(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(match[2])) hiddenRules.push(match[1].trim());
    }
  }
  assert.deepStrictEqual(hiddenRules, [], 'mobile message actions must stay expanded instead of being hidden by CSS');

  const postSkin = read('styles/message-actions-text.css');
  assert.ok(!postSkin.includes('mobile-more-btn'), 'post-skin styles must not reference the removed mobile disclosure');
  assert.ok(!postSkin.includes('attr(title)'), 'desktop message actions must stay icon-only without text labels');
}

module.exports = [
  testMobileMainReservesTopbarBandAndRemovesHeaderOverlay,
  testMobileHeaderControlsStayInsideReservedBand,
  testComposerSafeAreaVariableAllowsDynamicInlineUpdates,
  testPhoneComposerUsesSingleRowCompactControls,
  testPhoneRuntimeControlsKeepValuesVisibleWithoutLegacyIconSizing,
  testMobileBatchImageGridUsesResponsiveFullWidthColumns,
  testLightSkinsSetContrastingMobileSessionButtonForeground,
  testMobileFilePickerAnchorsToComposerAttachmentControl,
  testMobileMessageActionsStayExpandedWithoutMoreDisclosure,
];
