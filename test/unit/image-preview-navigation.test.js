'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { createImagePreviewWorkflow } = require('../../client/app/image-preview-workflow');
const { createImageActionsWorkflow } = require('../../client/app/image-actions-workflow');

function createEnvironment({ openImageEdit = null, canWriteImageClipboard = () => true } = {}) {
  const dom = new JSDOM(`<!doctype html><body>
    <div id="imagePreview" aria-hidden="true">
      <div class="image-preview-mask"></div>
      <header id="imagePreviewHeader">
        <div class="image-preview-filemeta"><span id="imagePreviewFilename" hidden></span></div>
        <span id="imagePreviewPosition" hidden></span>
        <div id="imagePreviewActions">
          <button id="imagePreviewPrint" type="button" hidden></button>
          <button id="imagePreviewCopy" type="button" hidden></button>
          <button id="imagePreviewDownload" type="button" hidden></button>
          <button id="imagePreviewClose" type="button"></button>
        </div>
      </header>
      <div id="imagePreviewStage" class="image-preview-stage">
        <button id="imagePreviewPrevious" type="button" hidden></button>
        <img id="imagePreviewImg" />
        <button id="imagePreviewNext" type="button" hidden></button>
      </div>
      <footer id="imagePreviewFooter">
        <div id="imagePreviewThumbnails" hidden></div>
        <span id="imagePreviewDimensions" hidden></span>
      </footer>
    </div>
    <button id="origin" type="button">origin</button>
  </body>`, { pretendToBeVisual: true });
  const revoked = [];
  const editCalls = [];
  const workflow = createImagePreviewWorkflow({
    document: dom.window.document,
    getElement: id => dom.window.document.getElementById(id),
    getImageBlob: async () => null,
    canWriteImageClipboard,
    imageClipboardUnsupportedMessage: () => 'unsupported',
    URL: { createObjectURL: () => 'blob:preview', revokeObjectURL: value => revoked.push(value) },
    openImageEdit: openImageEdit || (options => { editCalls.push(options); }),
    window: dom.window,
  });
  return { dom, workflow, revoked, editCalls };
}

function dispatchTouch(dom, target, type, clientX, clientY) {
  const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
  const touch = { clientX, clientY };
  Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [touch] });
  Object.defineProperty(event, 'changedTouches', { value: [touch] });
  target.dispatchEvent(event);
  return event;
}

async function testImagePreviewNavigatesImagesFromTheSameCollection() {
  const { dom, workflow } = createEnvironment();
  const origin = dom.window.document.getElementById('origin');
  origin.focus();
  await workflow.openImagePreview('data:image/png;base64,one', 'one.png', {
    items: [
      { source: 'data:image/png;base64,one', filename: 'one.png' },
      { source: 'data:image/png;base64,two', filename: 'two.png' },
      { source: 'data:image/png;base64,three', filename: 'three.png' },
    ],
    index: 0,
  });
  const preview = dom.window.document.getElementById('imagePreview');
  const image = dom.window.document.getElementById('imagePreviewImg');
  const previous = dom.window.document.getElementById('imagePreviewPrevious');
  const next = dom.window.document.getElementById('imagePreviewNext');
  const position = dom.window.document.getElementById('imagePreviewPosition');
  assert.strictEqual(preview.classList.contains('show'), true);
  assert.notStrictEqual(dom.window.document.activeElement?.id, 'imagePreviewClose', 'opening preview must not select an action button');
  assert.strictEqual(image.dataset.filename, 'one.png');
  assert.strictEqual(position.textContent, '1 / 3');
  assert.strictEqual(previous.disabled, true);
  assert.strictEqual(next.disabled, false);

  await workflow.navigateImagePreview(1);
  assert.strictEqual(image.dataset.persistedSrc, 'data:image/png;base64,two');
  assert.strictEqual(image.dataset.filename, 'two.png');
  assert.strictEqual(position.textContent, '2 / 3');
  assert.strictEqual(previous.disabled, false);

  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(image.dataset.persistedSrc, 'data:image/png;base64,three');
  assert.strictEqual(position.textContent, '3 / 3');
  assert.strictEqual(next.disabled, true);

  await workflow.navigateImagePreview(1);
  assert.strictEqual(image.dataset.persistedSrc, 'data:image/png;base64,three', 'next must stop at the last image');
  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(image.dataset.persistedSrc, 'data:image/png;base64,two');
}

async function testImagePreviewSupportsHorizontalTouchSwipeNavigation() {
  const { dom, workflow } = createEnvironment();
  await workflow.openImagePreview('data:image/png;base64,one', 'one.png', {
    items: [
      { source: 'data:image/png;base64,one', filename: 'one.png' },
      { source: 'data:image/png;base64,two', filename: 'two.png' },
      { source: 'data:image/png;base64,three', filename: 'three.png' },
    ],
    index: 0,
  });
  const preview = dom.window.document.getElementById('imagePreview');
  const image = dom.window.document.getElementById('imagePreviewImg');
  const position = dom.window.document.getElementById('imagePreviewPosition');
  const next = dom.window.document.getElementById('imagePreviewNext');

  dispatchTouch(dom, preview, 'touchstart', 320, 400);
  const swipeLeft = dispatchTouch(dom, preview, 'touchend', 250, 404);
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(image.dataset.filename, 'two.png');
  assert.strictEqual(position.textContent, '2 / 3');
  assert.strictEqual(swipeLeft.defaultPrevented, true, 'a recognized swipe must suppress the synthetic click');

  dispatchTouch(dom, preview, 'touchstart', 200, 300);
  dispatchTouch(dom, preview, 'touchend', 204, 380);
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(position.textContent, '2 / 3', 'vertical movement must not change images');

  dispatchTouch(dom, preview, 'touchstart', 300, 400);
  dispatchTouch(dom, preview, 'touchend', 270, 401);
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(position.textContent, '2 / 3', 'a short horizontal movement must not change images');

  dispatchTouch(dom, preview, 'touchstart', 150, 400);
  dispatchTouch(dom, preview, 'touchend', 230, 402);
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(image.dataset.filename, 'one.png');
  assert.strictEqual(position.textContent, '1 / 3');

  dispatchTouch(dom, next, 'touchstart', 200, 20);
  dispatchTouch(dom, next, 'touchend', 100, 22);
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(position.textContent, '1 / 3', 'swiping from a toolbar button must not change images');

  const flatTheme = fs.readFileSync(path.join(__dirname, '../../styles/flat-theme.css'), 'utf8');
  assert.match(flatTheme, /\.image-preview\.show\s*\{[^}]*touch-action:\s*pan-y/,
    'the mobile preview must allow vertical panning while delivering horizontal swipes to the workflow');
  assert.match(flatTheme, /\.image-preview-thumbnails\s*\{[^}]*touch-action:\s*pan-x/,
    'the thumbnail strip must retain native horizontal scrolling on touch devices');
}

function testMessagePreviewPassesAllMessageImagesAndSelectedPosition() {
  const dom = new JSDOM(`<!doctype html><body>
    <div id="messages">
      <article class="message assistant"><div class="content">
        <img id="first" data-persisted-src="indexeddb://first" data-filename="first.png" />
      </div></article>
      <article class="message user"><div class="content">
        <img id="second" data-persisted-src="indexeddb://second" data-filename="second.png" />
      </div></article>
    </div>
  </body>`);
  const calls = [];
  const workflow = createImageActionsWorkflow({
    document: dom.window.document,
    window: dom.window,
    navigator: {},
    openImagePreview: (...args) => calls.push(args),
    escapeAttr: value => String(value),
  });
  const message = dom.window.document.getElementById('messages');
  workflow.bindImagePreview(message);
  dom.window.document.getElementById('second').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.strictEqual(calls.length, 1);
  const [source, filename, options] = calls[0];
  assert.strictEqual(source, 'indexeddb://second');
  assert.strictEqual(filename, 'second.png');
  assert.strictEqual(options.index, 1, 'opening the second image must retain its collection index');
  assert.deepStrictEqual(options.items.map(item => item.source), ['indexeddb://first', 'indexeddb://second'], 'preview navigation must include images from adjacent messages');
}

async function testClosingPreviewClearsNavigationState() {
  const { dom, workflow } = createEnvironment();
  await workflow.openImagePreview('data:image/png;base64,one', 'one.png', {
    items: [
      { source: 'data:image/png;base64,one', filename: 'one.png' },
      { source: 'data:image/png;base64,two', filename: 'two.png' },
    ],
  });
  workflow.closeImagePreview();
  const preview = dom.window.document.getElementById('imagePreview');
  const previous = dom.window.document.getElementById('imagePreviewPrevious');
  const next = dom.window.document.getElementById('imagePreviewNext');
  assert.strictEqual(preview.getAttribute('aria-hidden'), 'true');
  assert.strictEqual(previous.hidden, true);
  assert.strictEqual(next.hidden, true);
  assert.strictEqual(dom.window.document.getElementById('imagePreviewImg').getAttribute('src'), null);
  assert.strictEqual(dom.window.document.getElementById('imagePreviewFilename').hidden, true);
  assert.strictEqual(dom.window.document.getElementById('imagePreviewThumbnails').children.length, 0);
  assert.strictEqual(preview.classList.contains('has-multiple-images'), false);
}

async function testImagePreviewRendersGalleryMetadataAndThumbnailNavigation() {
  const { dom, workflow } = createEnvironment();
  await workflow.openImagePreview('data:image/png;base64,one', 'one.png', {
    items: [
      { source: 'data:image/png;base64,one', filename: 'one.png' },
      { source: 'data:image/png;base64,two', filename: 'two.png' },
      { source: 'data:image/png;base64,three', filename: 'three.png' },
    ],
    index: 0,
  });
  const document = dom.window.document;
  const preview = document.getElementById('imagePreview');
  const filename = document.getElementById('imagePreviewFilename');
  const position = document.getElementById('imagePreviewPosition');
  const thumbnails = document.getElementById('imagePreviewThumbnails');
  const dimensions = document.getElementById('imagePreviewDimensions');
  const image = document.getElementById('imagePreviewImg');
  const buttons = [...thumbnails.querySelectorAll('.image-preview-thumbnail')];

  assert.strictEqual(preview.classList.contains('has-multiple-images'), true);
  assert.strictEqual(filename.hidden, false);
  assert.strictEqual(filename.textContent, 'one.png');
  assert.strictEqual(thumbnails.hidden, false);
  assert.strictEqual(buttons.length, 3);
  assert.strictEqual(buttons[0].classList.contains('is-active'), true);
  assert.strictEqual(buttons[0].getAttribute('aria-current'), 'true');
  assert.strictEqual(buttons[1].classList.contains('is-active'), false);

  Object.defineProperty(image, 'naturalWidth', { configurable: true, value: 1920 });
  Object.defineProperty(image, 'naturalHeight', { configurable: true, value: 1080 });
  image.dispatchEvent(new dom.window.Event('load'));
  assert.strictEqual(dimensions.textContent, '1920 × 1080');
  assert.strictEqual(dimensions.hidden, false);

  buttons[2].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(image.dataset.filename, 'three.png');
  assert.strictEqual(filename.textContent, 'three.png');
  assert.strictEqual(position.textContent, '3 / 3');
  assert.strictEqual(buttons[0].classList.contains('is-active'), false);
  assert.strictEqual(buttons[2].classList.contains('is-active'), true);
  assert.strictEqual(buttons[2].getAttribute('aria-current'), 'true');
  assert.strictEqual(dimensions.hidden, true, 'switching images must not show stale dimensions');
}

async function testImagePreviewSingleImageHidesGalleryChromeAndClosesFromBackdrop() {
  const { dom, workflow } = createEnvironment();
  await workflow.openImagePreview('data:image/png;base64,one', 'one.png');
  const document = dom.window.document;
  const preview = document.getElementById('imagePreview');
  const stage = document.getElementById('imagePreviewStage');
  const thumbnails = document.getElementById('imagePreviewThumbnails');
  const position = document.getElementById('imagePreviewPosition');
  assert.strictEqual(preview.classList.contains('has-multiple-images'), false);
  assert.strictEqual(thumbnails.hidden, true);
  assert.strictEqual(position.hidden, true);
  stage.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.strictEqual(preview.classList.contains('show'), false,
    'clicking empty stage area must keep the backdrop-close behavior');
}

function testImagePreviewMarkupUsesGalleryLayoutAndCurrentActions() {
  const index = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
  for (const id of [
    'imagePreviewHeader',
    'imagePreviewFilename',
    'imagePreviewActions',
    'imagePreviewStage',
    'imagePreviewFooter',
    'imagePreviewThumbnails',
    'imagePreviewDimensions',
    'imagePreviewPrint',
    'imagePreviewDownload',
    'imagePreviewCopy',
    'imagePreviewClose',
    'imagePreviewPrevious',
    'imagePreviewNext',
    'imagePreviewImg',
  ]) {
    assert.ok(index.includes(`id="${id}"`), `gallery markup must include ${id}`);
  }
  assert.ok(index.includes('class="image-preview-action-label">打印')
    && index.includes('class="image-preview-action-label">下载')
    && index.includes('class="image-preview-action-label">复制')
    && index.includes('class="image-preview-action-label">关闭'),
  'mobile gallery actions must label the print, download, copy, and close actions');
  assert.ok(index.indexOf('id="imagePreviewPrint"') < index.indexOf('id="imagePreviewCopy"')
    && index.indexOf('id="imagePreviewCopy"') < index.indexOf('id="imagePreviewDownload"')
    && index.indexOf('id="imagePreviewDownload"') < index.indexOf('id="imagePreviewClose"'),
  'print, copy, download, and close must leave room for the edit action at the front of the toolbar');
  assert.ok(!index.includes('imagePreviewFavorite') && !index.includes('imagePreviewShare'),
    'gallery mockup-only actions must not replace the current preview functions');

  const flatTheme = fs.readFileSync(path.join(__dirname, '../../styles/flat-theme.css'), 'utf8');
  assert.match(flatTheme, /\.image-preview\s*\{[^}]*grid-template-rows:\s*98px minmax\(0, 1fr\) 152px/,
    'desktop preview must reserve the reference header and gallery footer heights');
  assert.match(flatTheme, /\.image-preview-filename\s*\{[^}]*border-left:/,
    'the filename must be preceded by the reference header divider');
  assert.match(flatTheme, /\.image-preview-position\s*\{[^}]*border-left:/,
    'the position counter must be preceded by the second header divider');
  assert.match(flatTheme, /\.image-preview\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/,
    'the gallery grid column must stay constrained to the viewport when the thumbnail strip is long');
  assert.match(flatTheme, /\.image-preview-thumbnails\s*\{[^}]*min-width:\s*0/,
    'the thumbnail strip must shrink and scroll instead of forcing the preview grid wider');
  assert.match(flatTheme, /\.image-preview-actions > \.image-preview-close svg path[^}]*stroke:\s*currentColor\s*!important/,
    'the close glyph must stay white inside the shared action group instead of inheriting a legacy accent');
  assert.match(flatTheme, /\.image-preview-thumbnail\.is-active\s*\{[^}]*border-color:/,
    'selected gallery thumbnails must be visibly marked');
  assert.match(flatTheme, /@media \(max-width: 640px\)\s*\{[\s\S]*?\.image-preview-actions\s*\{[^}]*grid-template-columns:\s*repeat\(5,\s*minmax\(0,\s*1fr\)\)/,
    'mobile gallery actions must place edit, print, copy, download, and close in one bottom dock');
  assert.match(flatTheme, /@media \(max-width: 640px\)\s*\{[\s\S]*?\.image-preview-actions\s*\{[^}]*height:\s*56px\s*!important/,
    'mobile actions must collapse into one compact bottom dock');
  assert.match(flatTheme, /@media \(max-width: 640px\)\s*\{[\s\S]*?\.image-preview-thumbnails\s*\{[^}]*height:\s*72px\s*!important/,
    'mobile thumbnails must use the compact rounded gallery rail');
  assert.match(flatTheme, /@media \(max-width: 640px\)\s*\{[\s\S]*?\.image-preview-filename\s*\{[^}]*font-size:\s*11px\s*!important/,
    'mobile must expose the filename as a subtle subtitle under the position counter');
  assert.match(flatTheme, /@media \(max-width: 640px\)\s*\{[\s\S]*?\.image-preview-action-label\s*\{[^}]*display:\s*inline\s*!important/,
    'mobile action labels must be visible while desktop actions remain compact icons');
}

async function testPreviewPrintButtonPrintsCurrentImageAfterEdit() {
  const { dom, workflow } = createEnvironment();
  let printCalls = 0;
  dom.window.print = () => { printCalls += 1; };
  await workflow.openImagePreview('data:image/png;base64,one', 'one.png');
  const print = dom.window.document.getElementById('imagePreviewPrint');
  const actions = [...dom.window.document.querySelectorAll('#imagePreviewHeader button')].map(item => item.id);
  assert.deepStrictEqual(actions, ['imagePreviewEdit', 'imagePreviewPrint', 'imagePreviewCopy', 'imagePreviewDownload', 'imagePreviewClose']);
  assert.strictEqual(print.hidden, false);
  print.click();
  assert.strictEqual(printCalls, 1, 'the print button must invoke browser printing directly');
  const style = dom.window.document.getElementById('chatui-image-preview-print-style');
  assert.ok(style, 'printing must install the preview-only print stylesheet');
  assert.match(style.textContent, /@page\s*\{\s*margin:\s*0/);
  assert.match(style.textContent, /@media print/);
  assert.match(style.textContent, /html, body \{[^}]*margin: 0 !important/);
  assert.match(style.textContent, /#imagePreview \.image-preview-header/);
  assert.match(style.textContent, /#imagePreview \.image-preview-stage > img/);
  dom.window.dispatchEvent(new dom.window.Event('afterprint'));
  assert.strictEqual(dom.window.document.body.classList.contains('image-preview-printing'), false);
  dom.window.close();
}

async function testPreviewEditEntryReusesTheImageEditButtonAndOpensEditor() {
  const { dom, workflow, editCalls } = createEnvironment();
  assert.strictEqual(dom.window.document.getElementById('imagePreviewEdit'), null,
    'the preview edit entry is created lazily with the first image');
  await workflow.openImagePreview('data:image/png;base64,one', 'one.png');
  const button = dom.window.document.getElementById('imagePreviewEdit');
  assert.ok(button, 'the preview must expose an edit entry');
  assert.ok(button.classList.contains('image-preview-action'), 'the preview edit entry must match the download/copy/close shell');
  assert.ok(button.classList.contains('image-preview-edit'), 'the preview entry must carry its positioning class');
  assert.ok(!button.classList.contains('image-edit-entry'),
    'the preview entry must not reuse the smaller transcript chip');
  assert.strictEqual(button.parentElement?.id, 'imagePreviewActions',
    'the edit entry must join the shared gallery action group');
  assert.deepStrictEqual(
    [...dom.window.document.querySelectorAll('#imagePreviewHeader button')].map(item => item.id),
    ['imagePreviewEdit', 'imagePreviewPrint', 'imagePreviewCopy', 'imagePreviewDownload', 'imagePreviewClose'],
    'the preview toolbar must use Edit, Print, Copy, Download, Close in that visual and keyboard order'
  );
  assert.strictEqual(button.querySelector('.image-preview-action-label')?.textContent, '编辑',
    'the edit entry must expose a mobile label without duplicating its icon');
  assert.strictEqual(button.hidden, false, 'the edit entry must be visible with the previewed image');
  assert.ok(dom.window.document.getElementById('chatui-image-edit-style'),
    'the preview edit entry must reuse the shared edit entry style module');
  assert.strictEqual(button.querySelectorAll('path').length, 2,
    'the preview entry must keep the pencil plus wavy line icon');
  assert.strictEqual(button.querySelectorAll('stop').length, 0,
    'the preview entry must use the white preview-action icon style, not the colorful chip');
  button.click();
  assert.strictEqual(editCalls.length, 1, 'clicking the preview edit entry must open the editor');
  assert.strictEqual(editCalls[0].image, dom.window.document.getElementById('imagePreviewImg'));
  assert.strictEqual(editCalls[0].button, button);
  assert.strictEqual(dom.window.document.getElementById('imagePreview').classList.contains('show'), false,
    'entering the editor from the preview must close the preview surface');
  assert.strictEqual(button.hidden, true, 'closing the preview must hide the edit entry');
  await workflow.openImagePreview('data:image/png;base64,two', 'two.png');
  assert.strictEqual(dom.window.document.getElementById('imagePreviewEdit'), button,
    'reopening the preview must reuse the same edit entry');
}

async function testPreviewEditButtonRecoversWhenOpeningThrowsSynchronously() {
  const { dom, workflow } = createEnvironment({
    openImageEdit: () => { throw new Error('synchronous open failure'); },
  });
  await workflow.openImagePreview('data:image/png;base64,one', 'one.png');
  const button = dom.window.document.getElementById('imagePreviewEdit');
  button.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(button.disabled, false, 'a synchronous open failure must not strand the button disabled');
  assert.strictEqual(dom.window.document.getElementById('imagePreview').classList.contains('show'), false,
    'a failed open attempt must still close the transient preview surface');
}

async function testPreviewEditButtonRecoversFromInterruptedBusyState() {
  const { dom, workflow, editCalls } = createEnvironment();
  await workflow.openImagePreview('data:image/png;base64,one', 'one.png');
  const button = dom.window.document.getElementById('imagePreviewEdit');
  button.disabled = true;
  button.classList.add('downloading', 'is-disabled');
  await workflow.navigateImagePreview(0);
  assert.strictEqual(button.disabled, false,
    'showing the preview again must clear a stale disabled state left by an interrupted edit');
  assert.strictEqual(button.classList.contains('downloading'), false);
  assert.strictEqual(button.classList.contains('is-disabled'), false);

  button.classList.add('busy');
  button.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(editCalls.length, 1, 'the recovered button must still open the editor');
  assert.strictEqual(button.disabled, false, 'the button must be restored after the edit open flow settles');
  assert.strictEqual(button.classList.contains('busy'), false);
}

function testPreviewEditWiringReusesTheSharedEntryAndActionsWorkflow() {
  const app = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');
  const index = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
  assert.ok(!app.includes('createImageEditEntry:'),
    'the preview workflow must resolve the shared entry module itself');
  assert.ok(app.includes('openImageEdit:options=>getImageActionsWorkflow().openImageEditorForElement(options.image,{button:options.button})'),
    'the preview must reuse the transcript edit open flow');
  assert.ok(index.includes('client/ui/image-edit-entry.js?v=1.0.0-frosted-circle')
    && index.includes('image-actions-workflow.js?v=1.2.87-mobile-image-copy')
    && index.includes('image-preview-workflow.js?v=1.2.75-preview-print'),
  'the shared edit entry must ship as its own module with refreshed asset revisions');
}

async function testImagePreviewCopyButtonStaysEnabledWhenClipboardIsUnavailable() {
  const { dom, workflow } = createEnvironment({ canWriteImageClipboard: () => false });
  await workflow.openImagePreview('data:image/png;base64,one', 'one.png');
  const copy = dom.window.document.getElementById('imagePreviewCopy');
  assert.strictEqual(copy.disabled, false,
    'mobile copy must stay interactive even when direct clipboard access is unavailable');
  assert.strictEqual(copy.classList.contains('is-disabled'), false);
  assert.strictEqual(copy.hidden, false);
  assert.strictEqual(copy.dataset.copyFallback, '1');
  assert.strictEqual(copy.title, '复制图片');
  assert.strictEqual(copy.getAttribute('aria-label'), '复制图片');
  const flatTheme = fs.readFileSync(path.join(__dirname, '../../styles/flat-theme.css'), 'utf8');
  assert.match(flatTheme, /\.toast-popup\.is-success\s*\{/,
    'copy success feedback must have a success toast style');
}

module.exports = [
  testImagePreviewNavigatesImagesFromTheSameCollection,
  testImagePreviewSupportsHorizontalTouchSwipeNavigation,
  testImagePreviewRendersGalleryMetadataAndThumbnailNavigation,
  testImagePreviewSingleImageHidesGalleryChromeAndClosesFromBackdrop,
  testImagePreviewMarkupUsesGalleryLayoutAndCurrentActions,
  testMessagePreviewPassesAllMessageImagesAndSelectedPosition,
  testClosingPreviewClearsNavigationState,
  testPreviewPrintButtonPrintsCurrentImageAfterEdit,
  testPreviewEditEntryReusesTheImageEditButtonAndOpensEditor,
  testPreviewEditButtonRecoversWhenOpeningThrowsSynchronously,
  testPreviewEditButtonRecoversFromInterruptedBusyState,
  testPreviewEditWiringReusesTheSharedEntryAndActionsWorkflow,
  testImagePreviewCopyButtonStaysEnabledWhenClipboardIsUnavailable,
];

