(function initChatUIFeaturesMessagesScreenshot(root) {
  'use strict';

  const workflowRegistry = root?.[Symbol.for('chatui.module-registry.v1')]?.get('workflowRegistry')
    || (typeof require === 'function' ? require('../../runtime/workflow-registry') : null);

  const DEFAULT_SCREENSHOT_WIDTH = 760;
  const SCREENSHOT_PADDING = 20;
  const MIN_SCREENSHOT_CONTENT_WIDTH = 320;
  const MAX_SCREENSHOT_HEIGHT = 14000;
  const HIGH_RESOLUTION_MAX_HEIGHT = 3600;
  const FONT_WAIT_TIMEOUT_MS = 1500;
  const RENDER_TIMEOUT_MS = 30000;
  const SCREENSHOT_MIME_TYPE = 'image/png';
  const PROGRESS_MIN_VISIBLE_MS = 500;

  const REMOVED_MESSAGE_SELECTORS = Object.freeze([
    '.avatar',
    '.msg-actions',
    '.message-meta',
  ]);

  const REMOVED_CONTENT_SELECTORS = Object.freeze([
    '.reasoning-panel',
    '.reasoning-live-panel',
    '.reasoning-live',
    '.reasoning-head',
    '.reasoning-content',
    '.agent-live-trace',
    '.intent-reasoning-trace',
    '.intent-waiting-surface',
    '.pending-feedback',
    '.pending-orb',
    '.pending-dots',
    '.route-execution-preview',
    '.web-preview-card-actions',
    '.web-preview-open-btn',
    '.web-preview-download-btn',
    '.image-download-row',
    '.generated-image-actions',
    '.image-edit-entry',
    '[data-image-edit-entry]',
    '[data-image-action-clone]',
    '.image-icon-btn',
    '.inline-copy',
    '.code-copy-icon',
    '.code-expand-toggle',
    '.code-expand-header-toggle',
    '.mermaid-toggle-btn',
    '.mermaid-render-toggle',
    '.markdown-error',
    'button[data-copy-text]',
    'button[data-download-image]',
    'button[data-copy-image]',
    'button[data-share-image]',
    'button[data-download-all-images]',
    'script',
    'style',
    'link',
    'meta',
    'iframe',
    'object',
    'embed',
    'form',
    'textarea',
    'select',
    'input:not([type="checkbox"])',
  ]);

  const BACKGROUND_STYLE_PROPERTIES = Object.freeze([
    'backgroundColor',
    'backgroundImage',
    'backgroundPosition',
    'backgroundSize',
    'backgroundRepeat',
    'backgroundOrigin',
    'backgroundClip',
  ]);

  function screenshotError(message) {
    const error = new Error(message);
    error.code = 'CHATUI_MESSAGE_SCREENSHOT_ERROR';
    return error;
  }

  function resolveDate(value) {
    const candidate = typeof value === 'function' ? value() : value;
    const date = candidate instanceof Date ? new Date(candidate.getTime()) : new Date(candidate ?? Date.now());
    return Number.isNaN(date.getTime()) ? new Date() : date;
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function formatScreenshotDate(now = new Date()) {
    const date = resolveDate(now);
    return `${date.getFullYear()}.${pad2(date.getMonth() + 1)}.${pad2(date.getDate())}`;
  }

  function formatScreenshotDateTime(now = new Date()) {
    const date = resolveDate(now);
    return `${formatScreenshotDate(date)} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  }

  function resolveLogoHref(documentRef) {
    try {
      const base = String(documentRef?.baseURI || '');
      if (/^(?:https?|file):/i.test(base)) return new URL('./favicon.svg', base).href;
    } catch {}
    return './favicon.svg';
  }

  function positiveNumber(value) {
    const parsed = Number.parseFloat(String(value ?? ''));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  function finiteNumber(value, fallback = 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  function resolveScreenshotGeometry(messageNode, options = {}) {
    const bubbleWrap = messageNode.querySelector?.('.bubble-wrap');
    const bubble = messageNode.querySelector?.('.bubble') || bubbleWrap;
    const content = messageNode.querySelector?.('.content');
    const messageRect = messageNode.getBoundingClientRect?.();
    const bubbleRect = bubble?.getBoundingClientRect?.();
    const wrapRect = bubbleWrap?.getBoundingClientRect?.();
    const contentRect = content?.getBoundingClientRect?.();
    const messageLeft = finiteNumber(messageRect?.left);
    const measuredMessageWidth = positiveNumber(messageRect?.width)
      || positiveNumber(wrapRect?.width)
      || positiveNumber(contentRect?.width)
      || positiveNumber(bubbleRect?.width);
    const targets = [
      { width: positiveNumber(bubbleRect?.width), left: finiteNumber(bubbleRect?.left, messageLeft) },
      { width: positiveNumber(contentRect?.width), left: finiteNumber(contentRect?.left, messageLeft) },
      { width: positiveNumber(wrapRect?.width), left: finiteNumber(wrapRect?.left, messageLeft) },
      { width: measuredMessageWidth, left: messageLeft },
    ];
    const target = targets.find(candidate => candidate.width > 0) || null;
    const explicitWidth = positiveNumber(options.width);
    const captureWidth = explicitWidth || target?.width || measuredMessageWidth || DEFAULT_SCREENSHOT_WIDTH;
    const layoutWidth = measuredMessageWidth || captureWidth;
    const horizontalShift = target && measuredMessageWidth
      ? Math.max(0, target.left - messageLeft)
      : 0;
    return Object.freeze({
      width: Math.max(1, Math.ceil(captureWidth)),
      messageWidth: Math.max(1, Math.ceil(layoutWidth)),
      offsetX: horizontalShift > 0 ? -Math.round(horizontalShift * 100) / 100 : 0,
    });
  }

  function resolveRenderedCardWidth(card) {
    const measured = positiveNumber(card?.getBoundingClientRect?.().width)
      || positiveNumber(card?.offsetWidth)
      || positiveNumber(card?.style?.width)
      || positiveNumber(card?.style?.getPropertyValue?.('--chatui-screenshot-width'));
    return Math.max(1, Math.ceil(measured || DEFAULT_SCREENSHOT_WIDTH));
  }

  function copyComputedBackground(target, source) {
    const targetStyle = target?.style;
    const view = source?.ownerDocument?.defaultView;
    if (!targetStyle || !source || typeof view?.getComputedStyle !== 'function') return;
    const computed = view.getComputedStyle(source);
    for (const property of BACKGROUND_STYLE_PROPERTIES) {
      const value = String(computed?.[property] || '').trim();
      if (value) targetStyle[property] = value;
    }
    // A fixed body background is relative to the viewport; the off-screen card needs its own paint box.
    targetStyle.backgroundAttachment = 'scroll';
  }

  function removeScreenshotNodes(root) {
    if (!root?.querySelectorAll) return;
    for (const selector of REMOVED_MESSAGE_SELECTORS) {
      root.querySelectorAll(selector).forEach(node => node.remove());
    }
    for (const selector of REMOVED_CONTENT_SELECTORS) {
      root.querySelectorAll(selector).forEach(node => node.remove());
    }
    root.querySelectorAll('.mermaid-source-view[hidden]').forEach(node => node.remove());
  }

  function neutralizeScreenshotInteractions(root, documentRef) {
    if (!root || !documentRef?.createElement) return;
    root.querySelectorAll('button.sent-quote-preview').forEach(button => {
      const preview = documentRef.createElement('div');
      preview.className = button.className;
      while (button.firstChild) preview.appendChild(button.firstChild);
      button.replaceWith(preview);
    });
    root.querySelectorAll('button').forEach(button => {
      const replacement = documentRef.createElement('span');
      replacement.className = button.className;
      while (button.firstChild) replacement.appendChild(button.firstChild);
      button.replaceWith(replacement);
    });

    for (const node of [root, ...root.querySelectorAll('*')]) {
      for (const attr of [...(node.attributes || [])]) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on') || name === 'contenteditable' || name === 'tabindex' || name === 'autofocus' || name === 'draggable') {
          node.removeAttribute(attr.name);
        }
      }
      if (node.matches?.('input[type="checkbox"]')) {
        node.setAttribute('disabled', '');
        node.removeAttribute('tabindex');
      }
    }

    const walker = documentRef.createTreeWalker?.(root, 128);
    if (walker) {
      const comments = [];
      while (walker.nextNode()) comments.push(walker.currentNode);
      comments.forEach(comment => comment.remove());
    }
  }

  function materializeOrderedListMarkers(content) {
    if (!content?.querySelectorAll) return;
    for (const list of content.querySelectorAll('ol')) {
      let number = 1;
      for (const child of list.children || []) {
        if (String(child.tagName || '').toUpperCase() !== 'LI') continue;
        child.style?.setProperty?.('--chatui-screenshot-ol-marker', JSON.stringify(`${number}.`));
        number += 1;
      }
    }
  }

  function sanitizeScreenshotContent(content, documentRef = content?.ownerDocument) {
    if (!content || !documentRef?.createElement) return content || null;
    removeScreenshotNodes(content);
    neutralizeScreenshotInteractions(content, documentRef);
    content.classList.add('chatui-screenshot-content');
    materializeOrderedListMarkers(content);
    return content;
  }

  function sanitizeScreenshotMessage(message, documentRef = message?.ownerDocument) {
    if (!message || !documentRef?.createElement) return message || null;
    removeScreenshotNodes(message);
    neutralizeScreenshotInteractions(message, documentRef);
    message.classList.remove('has-meta');
    // Runtime data attributes can hold raw transcripts/context blobs and are not visual inputs.
    for (const attribute of [...(message.attributes || [])]) {
      if (attribute.name.toLowerCase().startsWith('data-')) message.removeAttribute(attribute.name);
    }
    const content = message.querySelector('.content');
    if (content) sanitizeScreenshotContent(content, documentRef);
    return message;
  }

  function createScreenshotSignatureBar(documentRef, { logoHref = '', timestamp = '', position = 'top' } = {}) {
    const bar = documentRef.createElement('div');
    bar.className = `chatui-screenshot-signature-bar chatui-screenshot-signature-bar--${position}`;
    const signature = documentRef.createElement('div');
    signature.className = 'chatui-screenshot-signature';
    const signatureLogo = documentRef.createElement('img');
    signatureLogo.className = 'chatui-screenshot-signature-logo';
    signatureLogo.src = logoHref;
    signatureLogo.width = 20;
    signatureLogo.height = 20;
    signatureLogo.alt = '';
    signatureLogo.decoding = 'sync';
    signatureLogo.loading = 'eager';
    const signatureCopy = documentRef.createElement('div');
    signatureCopy.className = 'chatui-screenshot-signature-copy';
    const signatureName = documentRef.createElement('strong');
    signatureName.textContent = 'ChatUI';
    const signatureNote = documentRef.createElement('span');
    signatureNote.textContent = '由 ChatUI 生成 · 对话截图';
    signatureCopy.append(signatureName, signatureNote);
    signature.append(signatureLogo, signatureCopy);
    const date = documentRef.createElement('span');
    date.className = 'chatui-screenshot-date';
    date.textContent = timestamp;
    bar.append(signature, date);
    return bar;
  }

  function createScreenshotCard(messageNode, options = {}) {
    if (!messageNode?.querySelector) throw screenshotError('当前消息暂不支持截图');
    const role = messageNode.classList?.contains('user')
      ? 'user'
      : messageNode.classList?.contains('assistant')
        ? 'assistant'
        : '';
    if (!role) throw screenshotError('当前消息暂不支持截图');

    const sourceContent = messageNode.querySelector('.content');
    if (!sourceContent) throw screenshotError('当前消息暂无可截图内容');

    const documentRef = options.document || messageNode.ownerDocument;
    if (!documentRef?.createElement) throw screenshotError('当前页面暂不支持消息截图');

    const geometry = resolveScreenshotGeometry(messageNode, options);
    const contentWidth = Math.max(geometry.width, MIN_SCREENSHOT_CONTENT_WIDTH);
    const horizontalOffset = geometry.offsetX + (role === 'user' ? contentWidth - geometry.width : 0);
    const message = sanitizeScreenshotMessage(messageNode.cloneNode(true), documentRef);
    const content = message.querySelector('.content.markdown-body');
    if (!content) throw screenshotError('当前消息暂无可截图内容');
    const hasContent = String(content.textContent || '').trim().length > 0
      || !!content.querySelector('img,svg,canvas,video,table,.katex,.mermaid,.generated-image-item,.user-attachment-image');
    if (!hasContent) throw screenshotError('当前消息暂无可截图内容');

    const now = resolveDate(options.now);
    const logoHref = options.logoHref || resolveLogoHref(documentRef);

    const card = documentRef.createElement('section');
    card.className = `chatui-screenshot-card chatui-screenshot-card--${role}`;
    card.setAttribute('data-chatui-screenshot-card', '1');
    card.setAttribute('aria-hidden', 'true');
    const screenshotWidth = contentWidth + SCREENSHOT_PADDING * 2;
    card.style.width = `${screenshotWidth}px`;
    card.style.setProperty('--chatui-screenshot-width', `${screenshotWidth}px`);
    card.style.setProperty('--chatui-screenshot-padding', `${SCREENSHOT_PADDING}px`);
    card.style.setProperty('--chatui-screenshot-message-width', `${geometry.messageWidth}px`);
    card.style.setProperty('--chatui-screenshot-offset-x', `${horizontalOffset}px`);
    copyComputedBackground(card, documentRef.body || documentRef.documentElement);

    const stage = documentRef.createElement('div');
    stage.className = 'chatui-screenshot-stage';
    const messagesContainer = messageNode.closest?.('.messages') || null;
    if (messagesContainer && messagesContainer !== documentRef.body) {
      copyComputedBackground(stage, messagesContainer);
    }

    const timestamp = formatScreenshotDateTime(now);
    stage.appendChild(createScreenshotSignatureBar(documentRef, { logoHref, timestamp, position: 'top' }));

    const messageViewport = documentRef.createElement('div');
    messageViewport.className = 'chatui-screenshot-message-viewport';
    message.classList.add('chatui-screenshot-message');
    messageViewport.appendChild(message);
    stage.appendChild(messageViewport);
    stage.appendChild(createScreenshotSignatureBar(documentRef, { logoHref, timestamp, position: 'bottom' }));
    card.appendChild(stage);
    return card;
  }

  async function waitForFonts(documentRef, options = {}) {
    const ready = documentRef?.fonts?.ready;
    if (!ready || typeof ready.then !== 'function') return;
    const setTimer = options.setTimeout || root?.setTimeout || setTimeout;
    const clearTimer = options.clearTimeout || root?.clearTimeout || clearTimeout;
    let timerId = null;
    try {
      await Promise.race([
        Promise.resolve(ready).catch(() => undefined),
        new Promise(resolve => {
          timerId = setTimer(resolve, FONT_WAIT_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timerId != null) clearTimer(timerId);
    }
  }

  async function waitForLayout(windowRef, options = {}) {
    if (typeof options.waitForLayout === 'function') return options.waitForLayout();
    const requestFrame = options.requestAnimationFrame || windowRef?.requestAnimationFrame;
    if (typeof requestFrame === 'function') {
      await new Promise(resolve => requestFrame(() => resolve()));
      return;
    }
    const setTimer = options.setTimeout || windowRef?.setTimeout || setTimeout;
    await new Promise(resolve => setTimer(resolve, 0));
  }

  const activePreviewByDocument = new WeakMap();
  const activeProgressByDocument = new WeakMap();

  function waitForProgressDelay(ms, windowRef, options = {}) {
    if (!(ms > 0)) return Promise.resolve();
    if (typeof options.waitForProgress === 'function') return Promise.resolve(options.waitForProgress(ms));
    const setTimer = typeof windowRef?.setTimeout === 'function'
      ? windowRef.setTimeout.bind(windowRef)
      : setTimeout;
    return new Promise(resolve => setTimer(resolve, ms));
  }

  function showScreenshotProgress(documentRef) {
    activeProgressByDocument.get(documentRef)?.remove?.();
    const element = documentRef.createElement('div');
    element.className = 'chatui-screenshot-progress';
    element.setAttribute('data-chatui-screenshot-progress', '1');
    element.setAttribute('role', 'status');
    element.setAttribute('aria-live', 'polite');
    element.setAttribute('aria-atomic', 'true');

    const backdrop = documentRef.createElement('div');
    backdrop.className = 'chatui-screenshot-progress-backdrop';
    backdrop.setAttribute('aria-hidden', 'true');

    const content = documentRef.createElement('div');
    content.className = 'chatui-screenshot-progress-content';

    const spinner = documentRef.createElementNS('http://www.w3.org/2000/svg', 'svg');
    spinner.setAttribute('class', 'chatui-screenshot-progress-spinner');
    spinner.setAttribute('viewBox', '0 0 72 72');
    spinner.setAttribute('aria-hidden', 'true');
    spinner.setAttribute('focusable', 'false');
    const ringTrack = documentRef.createElementNS('http://www.w3.org/2000/svg', 'circle');
    ringTrack.setAttribute('class', 'chatui-screenshot-progress-ring-track');
    ringTrack.setAttribute('cx', '36');
    ringTrack.setAttribute('cy', '36');
    ringTrack.setAttribute('r', '28');
    const ringArc = documentRef.createElementNS('http://www.w3.org/2000/svg', 'circle');
    ringArc.setAttribute('class', 'chatui-screenshot-progress-ring-arc');
    ringArc.setAttribute('cx', '36');
    ringArc.setAttribute('cy', '36');
    ringArc.setAttribute('r', '28');
    spinner.append(ringTrack, ringArc);

    const title = documentRef.createElement('span');
    title.className = 'chatui-screenshot-progress-title';
    title.textContent = '正在整理内容并生成截图';
    const hint = documentRef.createElement('span');
    hint.className = 'chatui-screenshot-progress-hint';
    hint.textContent = '预计还需几秒，请稍候';

    content.append(spinner, title, hint);
    element.append(backdrop, content);

    const state = {
      element,
      startedAt: Date.now(),
      closed: false,
      remove() {
        if (state.closed) return;
        state.closed = true;
        element.remove();
        if (activeProgressByDocument.get(documentRef) === state) activeProgressByDocument.delete(documentRef);
      },
    };
    activeProgressByDocument.set(documentRef, state);
    documentRef.body.appendChild(element);
    return state;
  }

  function clipboardUnsupportedError() {
    return screenshotError('当前浏览器不支持复制图片，请使用受支持的浏览器并确保通过 HTTPS 访问');
  }

  function clipboardItemSupports(ClipboardItemCtor, type) {
    try {
      return typeof ClipboardItemCtor?.supports !== 'function' || ClipboardItemCtor.supports(type);
    } catch {
      return false;
    }
  }

  function createIcon(documentRef, paths, className = '') {
    const svg = documentRef.createElementNS('http://www.w3.org/2000/svg', 'svg');
    if (className) svg.setAttribute('class', className);
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
      const path = documentRef.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      svg.appendChild(path);
    }
    return svg;
  }

  async function renderMessageScreenshot(messageNode, options = {}) {
    const documentRef = options.document || messageNode?.ownerDocument || root?.document;
    const windowRef = options.window || documentRef?.defaultView || root?.window || root;
    const screenshotApi = windowRef?.modernScreenshot || root?.modernScreenshot;
    const domToBlob = options.domToBlob || screenshotApi?.domToBlob;
    if (typeof domToBlob !== 'function') {
      throw screenshotError('当前浏览器暂不支持消息截图，请刷新页面后重试');
    }
    if (!documentRef?.body) throw screenshotError('当前页面暂不支持消息截图');

    const now = resolveDate(options.now);
    if (typeof options.beforeRender === 'function') {
      try {
        await options.beforeRender();
      } catch (error) {
        try { options.logger?.warn?.('[ChatUI screenshot] prepare failed', error); } catch {}
        throw screenshotError('准备截图内容失败，请重试');
      }
    }

    const card = createScreenshotCard(messageNode, { ...options, document: documentRef, now });
    documentRef.body.appendChild(card);
    try {
      await waitForFonts(documentRef, options);
      await waitForLayout(windowRef, options);
      const width = resolveRenderedCardWidth(card);
      const measuredHeight = typeof options.measureCard === 'function'
        ? options.measureCard(card)
        : Number(card.getBoundingClientRect?.().height) || Number(card.offsetHeight) || 0;
      const height = Math.max(0, Math.ceil(Number(measuredHeight) || 0));
      if (height > MAX_SCREENSHOT_HEIGHT) {
        throw screenshotError('消息内容较长，暂时无法生成单张截图，请分段后重试');
      }

      const scale = height > HIGH_RESOLUTION_MAX_HEIGHT ? 1 : 2;
      let blob;
      try {
        blob = await domToBlob(card, {
          type: SCREENSHOT_MIME_TYPE,
          quality: 1,
          scale,
          backgroundColor: null,
          maximumCanvasSize: 16384,
          timeout: RENDER_TIMEOUT_MS,
        });
      } catch (error) {
        try { options.logger?.warn?.('[ChatUI screenshot] render failed', error); } catch {}
        throw screenshotError('截图生成失败，请重试');
      }
      if (!blob || !(Number(blob.size) > 0) || (blob.type && blob.type !== SCREENSHOT_MIME_TYPE)) {
        throw screenshotError('截图生成失败，请重试');
      }
      return Object.freeze({
        status: 'rendered',
        blob,
        width,
        height,
        scale,
      });
    } finally {
      card.remove();
    }
  }

  async function copyScreenshotBlob(blob, options = {}) {
    const documentRef = options.document || root?.document;
    const windowRef = options.window || documentRef?.defaultView || root?.window || root;
    const navigatorRef = options.navigator || windowRef?.navigator || root?.navigator;
    const ClipboardItemCtor = options.ClipboardItem || windowRef?.ClipboardItem || root?.ClipboardItem;
    const clipboard = navigatorRef?.clipboard;
    if (!blob || !(Number(blob.size) > 0) || (blob.type && blob.type !== SCREENSHOT_MIME_TYPE)) {
      throw screenshotError('截图数据无效，请重新截图');
    }
    if (!clipboard || typeof clipboard.write !== 'function' || typeof ClipboardItemCtor !== 'function'
      || !clipboardItemSupports(ClipboardItemCtor, SCREENSHOT_MIME_TYPE)) {
      throw clipboardUnsupportedError();
    }
    let item;
    try {
      item = new ClipboardItemCtor({ [SCREENSHOT_MIME_TYPE]: blob });
    } catch {
      throw clipboardUnsupportedError();
    }
    let writeResult;
    try {
      writeResult = clipboard.write([item]);
    } catch {
      throw screenshotError('复制失败，请检查剪贴板权限后重试');
    }
    try {
      await writeResult;
    } catch {
      throw screenshotError('复制失败，请检查剪贴板权限后重试');
    }
    return Object.freeze({ status: 'copied', blob });
  }

  function openScreenshotPreview(blob, options = {}) {
    const documentRef = options.document || root?.document;
    const windowRef = options.window || documentRef?.defaultView || root?.window || root;
    const URLApi = options.URL || windowRef?.URL || root?.URL;
    if (!documentRef?.body || typeof URLApi?.createObjectURL !== 'function') {
      throw screenshotError('当前页面暂不支持截图预览');
    }
    if (!blob || !(Number(blob.size) > 0)) {
      throw screenshotError('截图数据无效，请重新截图');
    }

    activePreviewByDocument.get(documentRef)?.close?.({ restoreFocus: false });
    let objectUrl;
    try {
      objectUrl = URLApi.createObjectURL(blob);
    } catch {
      throw screenshotError('当前页面暂不支持截图预览');
    }

    const returnFocus = options.trigger || documentRef.activeElement || null;
    const hadModalOpen = documentRef.body.classList.contains('modal-open');

    const overlay = documentRef.createElement('div');
    overlay.className = 'chatui-screenshot-preview';
    overlay.setAttribute('data-chatui-screenshot-preview', '1');
    overlay.setAttribute('aria-hidden', 'false');

    const backdrop = documentRef.createElement('div');
    backdrop.className = 'chatui-screenshot-preview-backdrop';
    backdrop.setAttribute('data-chatui-screenshot-preview-close', '1');

    const dialog = documentRef.createElement('section');
    dialog.className = 'chatui-screenshot-preview-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'chatuiScreenshotPreviewTitle');
    dialog.setAttribute('tabindex', '-1');

    const header = documentRef.createElement('header');
    header.className = 'chatui-screenshot-preview-header';

    const heading = documentRef.createElement('div');
    heading.className = 'chatui-screenshot-preview-heading';

    const mark = documentRef.createElement('span');
    mark.className = 'chatui-screenshot-preview-mark';
    mark.appendChild(createIcon(documentRef, [
      'M3.5 6h2.9L7.8 3.5h8.4l1.4 2.5h2.9A1.5 1.5 0 0 1 22 7.5v11.5a1.5 1.5 0 0 1-1.5 1.5h-17A1.5 1.5 0 0 1 2 19V7.5A1.5 1.5 0 0 1 3.5 6Z',
      'M12 8.8a4 4 0 1 0 0 8a4 4 0 0 0 0-8Z',
    ]));

    const headingCopy = documentRef.createElement('div');
    headingCopy.className = 'chatui-screenshot-preview-heading-copy';
    const title = documentRef.createElement('strong');
    title.id = 'chatuiScreenshotPreviewTitle';
    title.textContent = '截图预览';
    const subtitle = documentRef.createElement('span');
    subtitle.textContent = '已添加 ChatUI 签名，长图可在预览区内滚动查看';
    headingCopy.append(title, subtitle);
    heading.append(mark, headingCopy);
    header.append(heading);

    const stage = documentRef.createElement('div');
    stage.className = 'chatui-screenshot-preview-stage';
    const image = documentRef.createElement('img');
    image.className = 'chatui-screenshot-preview-image';
    image.alt = '消息截图预览';
    image.draggable = false;
    image.src = objectUrl;
    stage.appendChild(image);

    const footer = documentRef.createElement('footer');
    footer.className = 'chatui-screenshot-preview-footer';
    const status = documentRef.createElement('span');
    status.className = 'chatui-screenshot-preview-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    const scale = Math.max(1, Number(options.scale) || 1);
    const pixelWidth = Math.max(1, Math.round((Number(options.width) || DEFAULT_SCREENSHOT_WIDTH) * scale));
    const pixelHeight = Math.max(0, Math.round((Number(options.height) || 0) * scale));
    const baseStatus = pixelHeight > 0 ? `PNG · ${pixelWidth} × ${pixelHeight}` : 'PNG 图片';
    let idleStatus = baseStatus;
    status.textContent = idleStatus;

    const footerActions = documentRef.createElement('div');
    footerActions.className = 'chatui-screenshot-preview-actions';
    const footerClose = documentRef.createElement('button');
    footerClose.type = 'button';
    footerClose.className = 'chatui-screenshot-preview-secondary';
    footerClose.setAttribute('data-chatui-screenshot-preview-close', '1');
    const footerCloseLabel = documentRef.createElement('span');
    footerCloseLabel.textContent = '关闭';
    footerClose.append(
      createIcon(documentRef, ['m6 6 12 12', 'M18 6 6 18']),
      footerCloseLabel,
    );

    const copyButton = documentRef.createElement('button');
    copyButton.type = 'button';
    copyButton.className = 'chatui-screenshot-preview-copy';
    const copyIcon = createIcon(documentRef, [
      'M9 9h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2Z',
      'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1',
    ], 'chatui-screenshot-preview-copy-icon');
    const copyLabel = documentRef.createElement('span');
    copyLabel.textContent = '复制';
    copyButton.append(copyIcon, copyLabel);
    footerActions.append(footerClose, copyButton);
    footer.append(status, footerActions);

    dialog.append(header, stage, footer);
    overlay.append(backdrop, dialog);
    documentRef.body.appendChild(overlay);
    documentRef.body.classList.add('modal-open');

    let closed = false;
    let handle = null;

    const removeModalOpenIfUnused = () => {
      if (hadModalOpen) return;
      if (documentRef.querySelector?.('.modal.show, .image-preview.show, .announcement-modal.show, [data-chatui-screenshot-preview]')) return;
      documentRef.body.classList.remove('modal-open');
    };

    function close({ restoreFocus = true } = {}) {
      if (closed) return false;
      closed = true;
      documentRef.removeEventListener?.('keydown', onKeyDown, true);
      overlay.remove();
      try { URLApi.revokeObjectURL?.(objectUrl); } catch {}
      if (activePreviewByDocument.get(documentRef) === handle) activePreviewByDocument.delete(documentRef);
      removeModalOpenIfUnused();
      if (restoreFocus && returnFocus?.isConnected && !returnFocus.disabled) {
        try { returnFocus.focus({ preventScroll: true }); }
        catch { try { returnFocus.focus(); } catch {} }
      }
      return true;
    }

    function focusDialog() {
      try { dialog.focus({ preventScroll: true }); }
      catch { try { dialog.focus(); } catch {} }
    }

    function onKeyDown(event) {
      if (closed || !overlay.isConnected) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = [...dialog.querySelectorAll('button:not([disabled])')];
      if (!focusable.length) {
        event.preventDefault();
        focusDialog();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = documentRef.activeElement;
      if (event.shiftKey) {
        if (active === first || active === dialog || !dialog.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !dialog.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }

    async function handleCopy() {
      if (closed || copyButton.disabled) return;
      copyButton.disabled = true;
      status.textContent = '正在复制…';
      try {
        await copyScreenshotBlob(blob, {
          document: documentRef,
          window: windowRef,
          navigator: options.navigator,
          ClipboardItem: options.ClipboardItem,
        });
        if (closed) return;
        close();
      } catch (error) {
        if (closed) return;
        const message = error?.message || '复制失败，请重试';
        status.textContent = message;
        options.notify?.(message);
      } finally {
        if (!closed) copyButton.disabled = false;
      }
    }

    overlay.addEventListener('click', event => {
      if (closed) return;
      if (event.target === overlay || event.target === backdrop
        || event.target?.closest?.('[data-chatui-screenshot-preview-close]')) {
        event.preventDefault();
        close();
      }
    });
    copyButton.addEventListener('click', handleCopy);
    const syncIdleDimensions = () => {
      const naturalWidth = Number(image.naturalWidth) || 0;
      const naturalHeight = Number(image.naturalHeight) || 0;
      if (naturalWidth > 0 && naturalHeight > 0) {
        idleStatus = `PNG · ${naturalWidth} × ${naturalHeight}`;
      }
      if (!closed && !copyButton.disabled) status.textContent = idleStatus;
    };
    image.addEventListener('load', syncIdleDimensions);
    if (image.complete && image.naturalWidth > 0) syncIdleDimensions();
    image.addEventListener('error', () => {
      if (!closed) status.textContent = '截图预览加载失败，请重新截图';
    }, { once: true });
    documentRef.addEventListener('keydown', onKeyDown, true);

    handle = Object.freeze({ close, element: overlay, copyButton, objectUrl });
    activePreviewByDocument.set(documentRef, handle);
    focusDialog();
    return handle;
  }

  async function captureMessageScreenshot(messageNode, options = {}) {
    const documentRef = options.document || messageNode?.ownerDocument || root?.document;
    const windowRef = options.window || documentRef?.defaultView || root?.window || root;
    if (!documentRef?.body) throw screenshotError('当前页面暂不支持消息截图');

    const progress = showScreenshotProgress(documentRef);
    let rendered;
    try {
      rendered = await renderMessageScreenshot(messageNode, { ...options, document: documentRef, window: windowRef });
      const minimumProgressMs = Number.isFinite(options.minimumProgressMs)
        ? Math.max(0, options.minimumProgressMs)
        : PROGRESS_MIN_VISIBLE_MS;
      const remainingMs = minimumProgressMs - (Date.now() - progress.startedAt);
      if (remainingMs > 0) await waitForProgressDelay(remainingMs, windowRef, options);
    } catch (error) {
      progress.remove();
      throw error;
    }
    progress.remove();

    const preview = openScreenshotPreview(rendered.blob, {
      ...options,
      document: documentRef,
      window: windowRef,
      trigger: options.trigger || messageNode?.querySelector?.('.screenshot-btn') || documentRef?.activeElement || null,
      width: rendered.width,
      height: rendered.height,
      scale: rendered.scale,
    });
    return Object.freeze({
      status: 'preview',
      width: rendered.width,
      height: rendered.height,
      scale: rendered.scale,
      preview,
    });
  }

  const api = Object.freeze({
    DEFAULT_SCREENSHOT_WIDTH,
    MAX_SCREENSHOT_HEIGHT,
    SCREENSHOT_PADDING,
    MIN_SCREENSHOT_CONTENT_WIDTH,
    sanitizeScreenshotContent,
    createScreenshotCard,
    formatScreenshotDate,
    formatScreenshotDateTime,
    renderMessageScreenshot,
    openScreenshotPreview,
    copyScreenshotBlob,
    captureMessageScreenshot,
  });

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (workflowRegistry?.registerWorkflowModule) workflowRegistry.registerWorkflowModule('messageScreenshot', api);
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
