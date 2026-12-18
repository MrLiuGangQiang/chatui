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
  testGeneratedImageGridUsesUniformHeightAndAdaptiveWidth,
  testStableImageBoxKeepsGeneratedHeightUniform,
];