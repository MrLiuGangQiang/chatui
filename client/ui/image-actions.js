(function initChatUIImageActions(root) {
  'use strict';

function downloadImageButtonHtml(href, filename, escapeAttr = value => String(value)) {
  return `<button class="image-icon-btn" type="button" data-download-image="1" data-persisted-href="${escapeAttr(href)}" data-filename="${escapeAttr(filename)}" data-tooltip="下载" aria-label="下载"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5v14"/><path d="M5 9.5 12 16.5 19 9.5"/><path d="M3 20.5h18"/></svg></button>`;
}

function shareImageButtonHtml(href, filename, escapeAttr = value => String(value)) {
  return `<button class="image-icon-btn" type="button" data-share-image="1" data-persisted-href="${escapeAttr(href)}" data-filename="${escapeAttr(filename)}" data-tooltip="分享" aria-label="分享"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 10.6 15.4 6.4"/><path d="M8.6 13.4 15.4 17.6"/></svg></button>`;
}

function copyImageButtonHtml(href, filename, escapeAttr = value => String(value)) {
  return `<button class="image-icon-btn" type="button" data-copy-image="1" data-persisted-href="${escapeAttr(href)}" data-filename="${escapeAttr(filename)}" data-tooltip="复制" aria-label="复制"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button>`;
}

const IMAGE_PRINT_STYLE_ID = 'chatui-image-preview-print-style';
const IMAGE_PRINT_ACTIVE_CLASS = 'image-preview-printing';
const IMAGE_PRINT_CSS = [
  '@page { margin: 0; }',
  '@media print {',
  '  html, body { width: 100% !important; height: 100% !important; margin: 0 !important; padding: 0 !important; background: #fff !important; }',
  '  body.' + IMAGE_PRINT_ACTIVE_CLASS + ' > *:not(#imagePreview) { display: none !important; }',
  '  body.' + IMAGE_PRINT_ACTIVE_CLASS + '::before,',
  '  body.' + IMAGE_PRINT_ACTIVE_CLASS + '::after { display: none !important; content: none !important; }',
  '  body.' + IMAGE_PRINT_ACTIVE_CLASS + ' #imagePreview { display: block !important; position: static !important; inset: auto !important; width: auto !important; height: auto !important; max-width: none !important; max-height: none !important; margin: 0 !important; padding: 0 !important; border: 0 !important; border-radius: 0 !important; overflow: visible !important; background: transparent !important; box-shadow: none !important; color: #000 !important; }',
  '  body.' + IMAGE_PRINT_ACTIVE_CLASS + ' #imagePreview .image-preview-mask,',
  '  body.' + IMAGE_PRINT_ACTIVE_CLASS + ' #imagePreview .image-preview-header,',
  '  body.' + IMAGE_PRINT_ACTIVE_CLASS + ' #imagePreview .image-preview-footer,',
  '  body.' + IMAGE_PRINT_ACTIVE_CLASS + ' #imagePreview .image-preview-nav { display: none !important; }',
  '  body.' + IMAGE_PRINT_ACTIVE_CLASS + ' #imagePreview .image-preview-stage { display: block !important; position: static !important; width: auto !important; height: auto !important; min-width: 0 !important; min-height: 0 !important; margin: 0 !important; padding: 0 !important; overflow: visible !important; background: transparent !important; }',
  '  body.' + IMAGE_PRINT_ACTIVE_CLASS + ' #imagePreview .image-preview-stage > img { display: block !important; position: static !important; width: auto !important; height: auto !important; max-width: 100% !important; max-height: 100vh !important; margin: 0 auto !important; padding: 0 !important; border: 0 !important; border-radius: 0 !important; background: transparent !important; box-shadow: none !important; object-fit: contain !important; transform: none !important; }',
  '}',
].join('\n');

function ensureImagePrintStyle(documentRef) {
  if (!documentRef?.createElement || documentRef.getElementById?.(IMAGE_PRINT_STYLE_ID)) return;
  const style = documentRef.createElement('style');
  style.id = IMAGE_PRINT_STYLE_ID;
  style.textContent = IMAGE_PRINT_CSS;
  (documentRef.head || documentRef.documentElement)?.appendChild(style);
}

function printImage(source = '', filename = 'image.png', options = {}) {
  const src = String(source || '').trim();
  if (!src) throw new Error('图片不存在，无法打印');
  const documentRef = options.document || root?.document;
  const windowRef = options.window || root?.window || root;
  if (!documentRef || !windowRef || typeof windowRef.print !== 'function') {
    throw new Error('当前浏览器不支持打印');
  }
  ensureImagePrintStyle(documentRef);
  const activeClass = IMAGE_PRINT_ACTIVE_CLASS;
  documentRef.body?.classList?.add(activeClass);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    documentRef.body?.classList?.remove(activeClass);
  };
  windowRef.addEventListener?.('afterprint', cleanup, { once: true });
  try {
    windowRef.print();
  } catch (error) {
    cleanup();
    throw error;
  } finally {
    if (typeof windowRef.setTimeout === 'function') windowRef.setTimeout(cleanup, 1000);
    else cleanup();
  }
  return true;
}

function pngFilename(name, fallbackStem = 'generated-image') {
  const text = String(name || '').trim() || `${fallbackStem}.png`;
  const base = text.replace(/\.[a-z0-9]{2,5}$/i, '') || fallbackStem;
  return `${base}.png`;
}

function imageActionButtonsHtml(href, filename, escapeAttr = value => String(value)) {
  return downloadImageButtonHtml(href, filename, escapeAttr) + shareImageButtonHtml(href, filename, escapeAttr);
}

// Rendered thumbnails lose data-persisted-src whenever the source is still a
// blob/data URL, so edits must fall back to the live image attributes.
function imageEditSource(image) {
  return String(
    image?.dataset?.persistedSrc
    || image?.dataset?.originalSrc
    || image?.dataset?.persistedUrl
    || image?.dataset?.objectUrl
    || image?.currentSrc
    || image?.src
    || '',
  ).trim();
}


const api = Object.freeze({ downloadImageButtonHtml, shareImageButtonHtml, copyImageButtonHtml, imageActionButtonsHtml, imageEditSource, pngFilename, printImage, IMAGE_PRINT_STYLE_ID });

if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (root) root.ChatUIImageActions = api;
if (root?.window) root.window.ChatUIImageActions = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
