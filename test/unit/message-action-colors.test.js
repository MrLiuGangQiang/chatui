'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const imageActions = require('../../client/ui/image-actions');

function readRoot(relativePath) {
  return fs.readFileSync(path.join(__dirname, '../..', relativePath), 'utf8').replace(/\r\n?/g, '\n');
}

function splitActionPalette(css) {
  const startMarker = '/* Message action color palette. */';
  const endMarker = '/* End message action color palette. */';
  const start = css.indexOf(startMarker);
  const end = css.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, 'the canonical toolbar must keep a bounded message action color palette');
  const endOffset = end + endMarker.length;
  return {
    block: css.slice(start, endOffset),
    outside: css.slice(0, start) + '\n' + css.slice(endOffset),
  };
}

function testMessageActionColorsCoverBothRolesAndImageActions() {
  const css = readRoot('styles/message-actions-text.css');
  const { block } = splitActionPalette(css);
  const dom = new JSDOM(`<style>${block}</style><div class="message user"><div class="msg-actions"></div></div><div class="message assistant"><div class="msg-actions"></div></div>`);
  try {
    for (const actions of dom.window.document.querySelectorAll('.msg-actions')) {
      for (const [className, attr, color] of [
        ['copy-btn', '', '#9333ea'], ['download-answer-btn', '', '#2563eb'],
        ['edit-btn', '', '#d97706'], ['refresh-btn', '', '#059669'],
        ['quote-btn', '', '#0891b2'], ['force-image-btn', '', '#db2777'],
        ['screenshot-btn', '', '#2563eb'], ['', 'data-download-all-images', '#2563eb'],
        ['', 'data-copy-image', '#9333ea'], ['', 'data-share-image', '#0891b2'],
        ['copy-btn copied', '', '#059669'],
      ]) {
        const button = dom.window.document.createElement('button');
        button.className = className;
        if (attr) button.setAttribute(attr, '1');
        actions.appendChild(button);
        assert.ok(dom.window.getComputedStyle(button).getPropertyValue('--message-action-color').trim().includes(color),
          'each action class must resolve its canonical icon color: ' + (className || attr));
      }
    }
    assert.ok(!block.includes('@media'), 'the action icon palette must apply equally on desktop and mobile');
    assert.ok(!/(?:width|height|display|position|opacity|background)\s*:/.test(block),
      'the action icon palette must not alter layout, visibility or button surfaces');
  } finally {
    dom.window.close();
  }
  const legacyTheme = readRoot('styles/flat-theme.css');
  assert.ok(!legacyTheme.includes('--message-action-color:'),
    'post-skin toolbar styles must be the single owner of per-action icon colors');
}

function testPostSkinMessageActionsUseOneDeepSeekStyleToolbar() {
  const css = readRoot('styles/message-actions-text.css');
  const { outside } = splitActionPalette(css);
  assert.ok(!css.includes('mobile-more-btn'), 'the removed mobile disclosure must not return in post-skin styles');
  assert.ok(!css.includes('attr(title)'), 'desktop message actions must remain icon-only without generated text labels');
  assert.ok(!/@media[^{]*\b(min-width|max-width)\b/i.test(css),
    'desktop and mobile must share one message-action control layout');
  assert.ok(!css.includes('.download-btn'), 'the retired download button class must stay removed');
  assert.ok(!css.includes('.force-image-sparkle') && !css.includes('.force-image-wand') && !css.includes('.force-image-frame'),
    'orphaned force-image ornament styles must stay removed');
  assert.ok(!css.includes('--msg-action-'), 'legacy skin action tokens must stay removed');

  for (const className of ['quote-btn', 'edit-btn', 'force-image-btn', 'refresh-btn', 'copy-btn', 'download-answer-btn', 'screenshot-btn']) {
    assert.ok(!outside.includes('.' + className), 'per-action styles must not override the shared ' + className + ' surface');
  }

  for (const declaration of [
    'gap: 4px !important;',
    'flex: 0 0 28px !important;',
    'width: 28px !important;',
    'height: 28px !important;',
    'border: 0 !important;',
    'border-radius: 50% !important;',
    'background: transparent !important;',
    'box-shadow: none !important;',
    'overflow: visible !important;',
    'width: 17px !important;',
    'height: 17px !important;',
    'stroke-width: 1.5 !important;',
    'stroke-linecap: round !important;',
    'stroke-linejoin: round !important;',
    'vector-effect: non-scaling-stroke !important;',
    'transform: scale(.94) !important;',
    'background: color-mix(in srgb, var(--skin-text, var(--base-text-strong, #0f172a)) 7%, transparent) !important;',
    'content: attr(data-tooltip) !important;',
    'content: attr(aria-label) !important;',
    'animation: message-action-spin .75s linear infinite !important;',
  ]) {
    assert.ok(css.includes(declaration), 'canonical message actions must define: ' + declaration);
  }

  assert.ok(css.includes('button.icon-action-btn svg') && css.includes('button.image-icon-btn svg'),
    'post-skin icon rules must cover both message and generated-image action buttons');
  assert.ok(css.includes('var(--message-action-color'), 'post-skin icons must inherit the per-action color token');
  assert.ok(!/(?:^|[;{\s])color\s*:\s*currentColor/i.test(css),
    'post-skin styles must not flatten per-action icon colors to the neutral button text color');

  const rowRuleStart = css.indexOf('.message .msg-actions {');
  const rowRuleEnd = css.indexOf('\n}', rowRuleStart);
  assert.ok(rowRuleStart >= 0 && rowRuleEnd > rowRuleStart, 'canonical action row rule must exist');
  const rowRule = css.slice(rowRuleStart, rowRuleEnd + 2);
  assert.ok(rowRule.includes('transform: none !important;'), 'the action row must remain stationary');
  assert.ok(!/transition\s*:[^;]*transform/i.test(rowRule), 'the action row must not animate transforms');
  assert.ok(!css.includes('translateY(-1px)'), 'message action controls must never lift on hover');
  assert.ok(!css.includes('.has-meta .msg-actions'), 'post-skin styles must not keep legacy has-meta row movement');
}

function testMessageActionLabelsUseOneCustomTooltipContract() {
  const root = path.join(__dirname, '../..');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const templateStart = html.indexOf('<template id="messageTemplate">');
  const templateEnd = html.indexOf('</template>', templateStart);
  const template = templateStart >= 0 && templateEnd > templateStart
    ? html.slice(templateStart, templateEnd + '</template>'.length)
    : '';
  const dom = new JSDOM(template);
  let templateDownloadIcon = '';
  try {
    const templateRoot = dom.window.document.querySelector('template');
    const templateContent = templateRoot?.content;
    const buttons = [...(templateContent?.querySelectorAll('.msg-actions button') || [])];
    templateDownloadIcon = templateContent?.querySelector('.download-answer-btn svg')?.innerHTML || '';
    assert.ok(buttons.length >= 7, 'the message template must define the complete action toolbar');
    for (const button of buttons) {
      const tooltip = button.getAttribute('data-tooltip');
      assert.ok(tooltip, 'every message action must provide a custom tooltip label');
      assert.strictEqual(button.getAttribute('aria-label'), tooltip, 'the tooltip and accessible label must stay in sync');
      assert.strictEqual(button.hasAttribute('title'), false, 'native title tooltips must not duplicate the custom label');
    }
  } finally {
    dom.window.close();
  }

  const generated = [
    imageActions.downloadImageButtonHtml('indexeddb://image-1', 'image-1.png'),
    imageActions.shareImageButtonHtml('indexeddb://image-1', 'image-1.png'),
    imageActions.copyImageButtonHtml('indexeddb://image-1', 'image-1.png'),
    imageActions.imageActionButtonsHtml('indexeddb://image-1', 'image-1.png'),
  ].join('');
  const generatedDom = new JSDOM(`<div class="msg-actions">${generated}</div>`);
  try {
    const buttons = [...generatedDom.window.document.querySelectorAll('.msg-actions button')];
    assert.ok(buttons.length >= 5, 'image actions must use the same toolbar button contract');
    assert.strictEqual(generatedDom.window.document.querySelector('[data-download-image] svg')?.innerHTML, templateDownloadIcon,
      'text and generated-image downloads must share the same optically matched download glyph');
    for (const button of buttons) {
      const tooltip = button.getAttribute('data-tooltip');
      assert.ok(tooltip, 'every generated-image action must provide a custom tooltip label');
      assert.strictEqual(button.getAttribute('aria-label'), tooltip, 'generated-image labels must stay concise and accessible');
      assert.strictEqual(button.hasAttribute('title'), false, 'generated-image actions must not add native title tooltips');
      assert.strictEqual(button.querySelector('svg').hasAttribute('stroke-width'), false,
        'generated-image icon weight must come from the shared action stylesheet');
    }
  } finally {
    generatedDom.window.close();
  }
}

module.exports = [
  testMessageActionColorsCoverBothRolesAndImageActions,
  testPostSkinMessageActionsUseOneDeepSeekStyleToolbar,
  testMessageActionLabelsUseOneCustomTooltipContract,
];
