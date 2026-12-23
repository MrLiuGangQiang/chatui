'use strict';

const assert = require('assert');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const staticBundle = require('../../server/services/static-bundle.service');
const imageResultWorkflow = require('../../client/app/image-result-workflow');
const mediaWorkflowModule = require('../../client/app/media-workflow');

const ROOT = path.join(__dirname, '../..');

function buildCssBundle() {
  const entries = staticBundle.parseAssetManifest(ROOT, `${ROOT}${path.sep}`, 'css');
  return staticBundle.buildBundleBody(entries, 'css').toString('utf8');
}

function renderFiveImages() {
  const images = [
    { src: 'indexeddb://wide', width: 900, height: 520 },
    { src: 'indexeddb://portrait', width: 520, height: 900 },
    { src: 'indexeddb://square', width: 1024, height: 1024 },
    { src: 'indexeddb://pano', width: 1600, height: 900 },
    { src: 'indexeddb://ultrawide', width: 1000, height: 400 },
  ];
  return imageResultWorkflow.renderImageResultHtml(images, {
    escapeHtml: value => String(value ?? ''),
    downloadAllImagesButtonHtml: () => '',
  });
}

function renderImageSet(count, options = {}) {
  const images = Array.from({ length: count }, (_, index) => ({
    src: `indexeddb://progress-${index + 1}`,
    width: 512,
    height: 512,
  }));
  return imageResultWorkflow.renderImageResultHtml(images, {
    escapeHtml: value => String(value ?? ''),
    downloadAllImagesButtonHtml: () => '',
    ...options,
  });
}

function testAgentImageProgressShowsGeneratedCountAndLimitState() {
  const partialHtml = renderImageSet(8, { taskLimit: 16 });
  const partialDom = new JSDOM(`<main>${partialHtml}</main>`, { virtualConsole: new VirtualConsole() });
  try {
    const progress = partialDom.window.document.querySelector('.image-task-progress');
    assert.ok(progress, 'Agent image results with a task limit must render a budget hint');
    assert.strictEqual(progress.dataset.generatedCount, '8');
    assert.strictEqual(progress.dataset.imageLimit, '16');
    assert.match(progress.textContent, /已生成\s*8\s*\/\s*16\s*张/);
    assert.match(progress.textContent, /单任务上限\s*16\s*张/);
    assert.strictEqual(progress.classList.contains('is-limit'), false);
  } finally {
    partialDom.window.close();
  }

  const fullHtml = renderImageSet(16, { taskLimit: 16 });
  const fullDom = new JSDOM(`<main>${fullHtml}</main>`, { virtualConsole: new VirtualConsole() });
  try {
    const progress = fullDom.window.document.querySelector('.image-task-progress');
    assert.ok(progress);
    assert.ok(progress.classList.contains('is-limit'), 'the budget hint must switch to the reached state at 16/16');
    assert.match(progress.textContent, /已生成\s*16\s*\/\s*16\s*张/);
    assert.match(progress.textContent, /已达到单任务上限/);
    assert.match(progress.textContent, /新建一条消息继续生成/);
  } finally {
    fullDom.window.close();
  }

  const plainHtml = renderImageSet(1);
  assert.ok(!plainHtml.includes('image-task-progress'), 'non-Agent image results must not invent a 16-image task cap');
}

function testGeneratedImageGridUsesUniformHeightAndAdaptiveWidth() {
  const css = buildCssBundle();
  const html = renderFiveImages();
  const dom = new JSDOM(
    `<style>${css}</style><main id="messages"><article class="message assistant"><div class="bubble"><div class="content markdown-body">${html}</div></div></article></main>`,
    { virtualConsole: new VirtualConsole() },
  );
  try {
    const document = dom.window.document;
    const thumbs = [...document.querySelectorAll('img.generated-thumb')];
    assert.strictEqual(thumbs.length, 5, 'the result must render all five generated thumbnails');
    const widths = thumbs.map(image => Number(image.getAttribute('width')));
    assert.deepStrictEqual(widths, [208, 69, 120, 213, 300],
      'each thumbnail width must follow the source aspect ratio at the shared 120px height');
    for (const image of thumbs) {
      assert.strictEqual(image.getAttribute('height'), '120');
      assert.strictEqual(image.dataset.thumbHeight, '120');
      const style = dom.window.getComputedStyle(image);
      assert.strictEqual(style.height, '120px', 'all generated thumbnails must render at the same height');
      assert.strictEqual(style.width, 'auto', 'generated thumbnail width must follow the image ratio instead of a fixed width');
      assert.strictEqual(style.maxWidth, '100%', 'generated thumbnails must not keep the old 180px width cap');
    }
    assert.ok(new Set(widths).size > 1, 'aspect ratios must produce adaptive widths in the same row');
  } finally {
    dom.window.close();
  }
}

function testStableImageBoxKeepsGeneratedHeightUniform() {
  const dom = new JSDOM('<!doctype html><img class="generated-thumb" />', { virtualConsole: new VirtualConsole() });
  try {
    const document = dom.window.document;
    const image = document.querySelector('img.generated-thumb');
    const workflow = mediaWorkflowModule.createMediaWorkflow({ document });
    workflow.setStableImageBox(image, { width: 900, height: 520 }, 'generated');
    assert.strictEqual(image.dataset.thumbWidth, '208');
    assert.strictEqual(image.dataset.thumbHeight, '120');
    assert.strictEqual(image.getAttribute('height'), '120');
    assert.strictEqual(image.style.width, 'auto');
    assert.strictEqual(image.style.height, '120px');
    assert.strictEqual(image.style.aspectRatio, 'auto');
  } finally {
    dom.window.close();
  }
}

module.exports = [
  testAgentImageProgressShowsGeneratedCountAndLimitState,
  testGeneratedImageGridUsesUniformHeightAndAdaptiveWidth,
  testStableImageBoxKeepsGeneratedHeightUniform,
];