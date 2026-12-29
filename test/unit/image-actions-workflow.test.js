'use strict';

const assert = require('assert');
const { JSDOM } = require('jsdom');
const { createImageActionsWorkflow } = require('../../client/app/image-actions-workflow');
const { createDialogWorkflow } = require('../../client/app/dialog-workflow');

function actionElement(href = 'indexeddb://image-1') {
  return {
    dataset: { persistedHref: href },
    getAttribute(name) {
      return name === 'href' ? href : '';
    },
  };
}

function createClipboardItemClass() {
  return class FakeClipboardItem {
    constructor(representations) {
      this.representations = representations;
    }
  };
}

function createWorkflow({ getImageBlob, write, toast, extra = {} }) {
  const ClipboardItem = createClipboardItemClass();
  const navigator = { clipboard: { write } };
  const window = { isSecureContext: true };
  const workflow = createImageActionsWorkflow({
    document: {},
    window,
    navigator,
    ClipboardItem,
    getImageBlob,
    toast,
    URL: {},
    fetch: async () => { throw new Error('unexpected fetch'); },
    ...extra,
  });
  return { workflow, ClipboardItem };
}

async function testImageClipboardWriteStartsBeforeIndexedDbReadSettles() {
  let resolveImage;
  const imagePromise = new Promise(resolve => { resolveImage = resolve; });
  let writeCalls = 0;
  let representation;
  const toasts = [];
  const { workflow } = createWorkflow({
    getImageBlob: () => imagePromise,
    write: async items => {
      writeCalls += 1;
      representation = items[0].representations['image/png'];
      await representation;
    },
    toast: (message, options) => toasts.push({ message, options }),
  });

  const copyPromise = workflow.copyImageActionElement(actionElement());
  assert.strictEqual(writeCalls, 1, 'clipboard.write must start during the click task, before IndexedDB resolves');
  assert.ok(representation && typeof representation.then === 'function', 'clipboard representation should be a promise');

  resolveImage(new Blob(['png-bytes'], { type: 'image/png' }));
  await copyPromise;
  assert.deepStrictEqual(toasts.at(-1), { message: '图片已复制', options: { tone: 'success' } });
}

async function testImageClipboardNormalizesNonPngToPng() {
  const writes = [];
  const toasts = [];
  let sequence = 0;
  const URL = {
    createObjectURL() { sequence += 1; return `blob:test-${sequence}`; },
    revokeObjectURL() {},
  };
  class FakeImage {
    constructor() {
      this.naturalWidth = 2;
      this.naturalHeight = 1;
    }
    set src(value) {
      this._src = value;
      queueMicrotask(() => this.onload?.());
    }
  }
  const canvas = {
    width: 0,
    height: 0,
    getContext() { return { drawImage() {} }; },
    toBlob(callback, type) { callback(new Blob(['converted-png'], { type })); },
  };
  const { workflow } = createWorkflow({
    getImageBlob: async () => new Blob(['jpeg-bytes'], { type: 'image/jpeg' }),
    write: async items => {
      const item = items[0];
      writes.push({ type: Object.keys(item.representations)[0], blob: await item.representations['image/png'] });
    },
    toast: (message, options) => toasts.push({ message, options }),
    extra: {
      Image: FakeImage,
      URL,
      document: { createElement(tag) { assert.strictEqual(tag, 'canvas'); return canvas; } },
    },
  });

  await workflow.copyImageActionElement(actionElement());
  assert.strictEqual(writes.length, 1);
  assert.strictEqual(writes[0].type, 'image/png');
  assert.strictEqual(writes[0].blob.type, 'image/png');
  assert.deepStrictEqual(toasts.at(-1), { message: '图片已复制', options: { tone: 'success' } });
}

async function testImageClipboardShowsManualGuidanceWhenDirectCopyIsUnavailable() {
  let writeCalls = 0;
  const toasts = [];
  const { workflow } = createWorkflow({
    getImageBlob: async () => new Blob(['png-bytes'], { type: 'image/png' }),
    write: async () => { writeCalls += 1; },
    toast: (message, options) => toasts.push({ message, options }),
    extra: { window: { isSecureContext: false } },
  });

  assert.strictEqual(workflow.canWriteImageClipboard(), false);
  await workflow.copyImageActionElement(actionElement());
  assert.strictEqual(writeCalls, 0);
  assert.match(toasts.at(-1).message, /HTTP/);
  assert.match(toasts.at(-1).message, /长按图片/);
}

function testImageClipboardDoesNotDependOnAdvisorySupportsFlag() {
  const ClipboardItem = createClipboardItemClass();
  ClipboardItem.supports = () => false;
  const { workflow } = createWorkflow({
    getImageBlob: async () => new Blob(['png-bytes'], { type: 'image/png' }),
    write: async () => {},
    toast: () => {},
    extra: { ClipboardItem },
  });
  assert.strictEqual(workflow.canWriteImageClipboard(), true,
    'ClipboardItem.supports is advisory and must not gray out the copy action');
}

async function testImageClipboardUsesSelectionFallbackOnInsecureHttp() {
  const dom = new JSDOM(`<!doctype html><body>
    <button id="imagePreviewCopy" class="image-preview-action"><span class="image-preview-action-label">复制</span></button>
    <img id="imagePreviewImg" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" />
  </body>`, { url: 'http://10.10.10.31:8765/', pretendToBeVisual: true });
  const commands = [];
  dom.window.document.execCommand = command => { commands.push(command); return true; };
  const toasts = [];
  const workflow = createImageActionsWorkflow({
    document: dom.window.document,
    window: dom.window,
    navigator: {},
    ClipboardItem: undefined,
    getImageBlob: async () => { throw new Error('unexpected IndexedDB read'); },
    toast: (message, options) => toasts.push({ message, options }),
    URL: dom.window.URL,
    fetch: async () => { throw new Error('unexpected fetch'); },
  });
  try {
    const button = dom.window.document.getElementById('imagePreviewCopy');
    assert.strictEqual(workflow.canWriteImageClipboard(), false);
    await workflow.copyImageActionElement(button);
    assert.deepStrictEqual(commands, ['copy']);
    assert.deepStrictEqual(toasts.at(-1), { message: '图片已复制', options: { tone: 'success' } });
    assert.strictEqual(button.classList.contains('copied'), true);
    assert.strictEqual(button.querySelector('.image-preview-action-label').textContent, '已复制');
  } finally {
    dom.window.close();
  }
}

function testDialogToastAppliesSuccessTone() {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/' });
  try {
    const dialog = createDialogWorkflow({
      document: dom.window.document,
      window: dom.window,
      getElement: id => dom.window.document.getElementById(id),
    });
    dialog.toast('图片已复制', { tone: 'success' });
    const node = dom.window.document.querySelector('.toast-popup');
    assert.ok(node);
    assert.strictEqual(node.textContent, '图片已复制');
    assert.strictEqual(node.classList.contains('is-success'), true);
    assert.strictEqual(node.classList.contains('show'), true);
    dialog.toast('普通提示');
    assert.strictEqual(node.classList.contains('is-success'), false);
  } finally {
    dom.window.close();
  }
}

module.exports = [
  testImageClipboardWriteStartsBeforeIndexedDbReadSettles,
  testImageClipboardNormalizesNonPngToPng,
  testImageClipboardDoesNotDependOnAdvisorySupportsFlag,
  testImageClipboardUsesSelectionFallbackOnInsecureHttp,
  testImageClipboardShowsManualGuidanceWhenDirectCopyIsUnavailable,
  testDialogToastAppliesSuccessTone,
];
