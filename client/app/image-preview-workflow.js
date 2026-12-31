(function initChatUIAppImagePreviewWorkflow(root) {
  'use strict';

  function createImagePreviewWorkflow(deps = {}) {
    const {
      getElement,
      getImageBlob,
      canWriteImageClipboard,
      URL,
      openImageEdit,
      document = root?.document,
      window: windowRef = root?.window || root,
    } = deps;
    const MIN_PREVIEW_SCALE = 0.5;
    const MAX_PREVIEW_SCALE = 5;
    const PREVIEW_SCALE_STEP = 0.14;
    const SWIPE_THRESHOLD_PX = 48;
    const SWIPE_DIRECTION_RATIO = 1.25;
    let previewScale = 1;
    let previewItems = [];
    let previewIndex = -1;
    let previewRenderSeq = 0;
    let thumbnailBuildSeq = 0;
    let thumbnailObjectUrls = [];
    let touchSwipeStart = null;

    function resetTouchSwipe() {
      touchSwipeStart = null;
    }

    function clearPreviewThumbnails() {
      thumbnailBuildSeq += 1;
      for (const url of thumbnailObjectUrls) URL?.revokeObjectURL?.(url);
      thumbnailObjectUrls = [];
      const container = getElement('imagePreviewThumbnails');
      if (!container) return;
      if (typeof container.replaceChildren === 'function') container.replaceChildren();
      else container.textContent = '';
    }

    function renderPreviewThumbnails() {
      clearPreviewThumbnails();
      const container = getElement('imagePreviewThumbnails');
      const documentRef = document || root?.document;
      if (!container || !documentRef?.createElement) return;
      const buildSeq = thumbnailBuildSeq;
      previewItems.forEach((item, index) => {
        const button = documentRef.createElement('button');
        button.type = 'button';
        button.className = 'image-preview-thumbnail';
        button.dataset.previewIndex = String(index);
        button.title = item.filename || `第 ${index + 1} 张图片`;
        button.setAttribute('aria-label', `查看第 ${index + 1} 张：${item.filename || '图片'}`);
        const image = documentRef.createElement('img');
        image.alt = '';
        image.draggable = false;
        image.loading = 'lazy';
        image.decoding = 'async';
        button.appendChild(image);
        container.appendChild(button);
        Promise.resolve().then(() => resolvePreviewSrc(item.source)).then(resolved => {
          if (buildSeq !== thumbnailBuildSeq || !resolved?.src) {
            if (resolved?.owned && resolved.src) URL?.revokeObjectURL?.(resolved.src);
            return;
          }
          if (resolved.owned) thumbnailObjectUrls.push(resolved.src);
          image.src = resolved.src;
        }).catch(() => {});
      });
    }

    function updatePreviewFilename(item) {
      const label = getElement('imagePreviewFilename');
      if (!label) return;
      const filename = String(item?.filename || 'image.png');
      label.textContent = filename;
      label.title = filename;
      label.hidden = false;
    }

    function updatePreviewDimensions(image = getElement('imagePreviewImg')) {
      const badge = getElement('imagePreviewDimensions');
      if (!badge) return;
      const width = Number(image?.naturalWidth) || 0;
      const height = Number(image?.naturalHeight) || 0;
      if (width > 0 && height > 0) {
        badge.textContent = `${width} × ${height}`;
        badge.hidden = false;
      } else {
        badge.textContent = '';
        badge.hidden = true;
      }
    }

    function updateImagePreviewCopyAvailability() {
      const button = getElement('imagePreviewCopy');
      if (!button) return;
      const direct = canWriteImageClipboard();
      button.disabled = false;
      button.classList.remove('is-disabled');
      button.dataset.copyFallback = direct ? '0' : '1';
      button.title = '复制图片';
      button.setAttribute('aria-label', '复制图片');
    }

    async function resolvePreviewSrc(source) {
      if (!source) return { src: '', owned: false };
      if (String(source).startsWith('indexeddb://')) {
        const blob = await getImageBlob(String(source).replace('indexeddb://', ''));
        return blob ? { src: URL.createObjectURL(blob), owned: true } : { src: '', owned: false };
      }
      if (String(source).startsWith('blob:')) return { src: source, owned: false };
      return { src: source, owned: false };
    }

    function normalizePreviewItems(items, fallbackSource, fallbackFilename) {
      const candidates = Array.isArray(items) ? items : [];
      const normalized = candidates.map(item => ({
        source: String(item?.source || item?.src || ''),
        filename: item?.filename || item?.name || 'image.png',
      })).filter(item => item.source);
      if (normalized.length) return normalized;
      return fallbackSource ? [{ source: String(fallbackSource), filename: fallbackFilename || 'image.png' }] : [];
    }

    function clampPreviewScale(value) {
      const numeric = Number(value);
      return Math.min(MAX_PREVIEW_SCALE, Math.max(MIN_PREVIEW_SCALE, Number.isFinite(numeric) ? numeric : 1));
    }

    function applyPreviewScale(value) {
      const image = getElement('imagePreviewImg');
      previewScale = clampPreviewScale(value);
      if (image) {
        image.style.transform = `scale(${previewScale})`;
        image.dataset.previewScale = previewScale.toFixed(2);
        image.classList.toggle('is-zoomed', previewScale > 1.01);
        image.setAttribute('aria-label', `图片预览，当前缩放 ${Math.round(previewScale * 100)}%，滚轮可放大或缩小`);
      }
      return previewScale;
    }

    function resetPreviewZoom() { return applyPreviewScale(1); }

    function zoomImagePreview(delta) {
      const direction = Number(delta) < 0 ? 1 : -1;
      return applyPreviewScale(previewScale * (1 + direction * PREVIEW_SCALE_STEP));
    }

    function updatePreviewNavigation() {
      const total = previewItems.length;
      const hasMultiple = total > 1;
      const previous = getElement('imagePreviewPrevious');
      const next = getElement('imagePreviewNext');
      const position = getElement('imagePreviewPosition');
      if (previous) {
        previous.hidden = !hasMultiple;
        previous.disabled = previewIndex <= 0;
        previous.setAttribute('aria-label', '上一张图片');
      }
      if (next) {
        next.hidden = !hasMultiple;
        next.disabled = previewIndex < 0 || previewIndex >= total - 1;
        next.setAttribute('aria-label', '下一张图片');
      }
      if (position) {
        position.hidden = !hasMultiple;
        position.textContent = hasMultiple ? `${previewIndex + 1} / ${total}` : '';
      }
      const preview = getElement('imagePreview');
      preview?.classList.toggle('has-multiple-images', hasMultiple);
      const thumbnails = getElement('imagePreviewThumbnails');
      if (thumbnails) {
        thumbnails.hidden = !hasMultiple;
        const buttons = [...thumbnails.querySelectorAll?.('[data-preview-index]') || []];
        buttons.forEach((button, index) => {
          const active = index === previewIndex;
          button.classList.toggle('is-active', active);
          if (active) button.setAttribute('aria-current', 'true');
          else button.removeAttribute('aria-current');
        });
        const active = buttons[previewIndex];
        if (active && thumbnails.clientWidth > 0) {
          const target = active.offsetLeft - (thumbnails.clientWidth - active.offsetWidth) / 2;
          thumbnails.scrollLeft = Math.max(0, target);
        }
      }
    }

    function resolveImageEditEntryUi() {
      return root?.[Symbol.for('chatui.module-registry.v1')]?.get('imageEditEntry')
        || (typeof require === 'function' ? require('../ui/image-edit-entry') : {});
    }

    function resolveImageActionsUi() {
      return root?.ChatUIImageActions
        || (typeof require === 'function' ? require('../ui/image-actions') : {});
    }

    function printImagePreview() {
      const image = getElement('imagePreviewImg');
      const source = String(
        image?.src
        || image?.dataset?.previewObjectUrl
        || image?.dataset?.persistedSrc
        || '',
      ).trim();
      if (!source) return false;
      const ui = resolveImageActionsUi();
      if (typeof ui?.printImage !== 'function') return false;
      return ui.printImage(source, image?.dataset?.filename || 'image.png', {
        document: document || root?.document,
        window: windowRef,
      });
    }

    function resetPreviewEditButtonState(button = null) {
      const editButton = button || getElement('imagePreviewEdit');
      if (!editButton) return;
      editButton.disabled = false;
      editButton.removeAttribute('aria-disabled');
      editButton.classList.remove('busy', 'downloading', 'refreshing', 'is-disabled');
    }

    function ensurePreviewEditButton() {
      const ui = resolveImageEditEntryUi();
      if (typeof ui?.createImageEditEntryButton !== 'function') return null;
      let button = getElement('imagePreviewEdit');
      if (button) return button;
      const preview = getElement('imagePreview');
      if (!preview) return null;
      button = ui.createImageEditEntryButton(document || root?.document, { variant: 'preview' });
      if (!button) return null;
      button.id = 'imagePreviewEdit';
      button.hidden = true;
      button.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        const image = getElement('imagePreviewImg');
        if (!image || typeof openImageEdit !== 'function') return;
        // The editor is the next surface; the preview source is captured before
        // closing so blob/data resolution is unaffected. Always clear the
        // transient busy state when the async open flow settles so an interrupted
        // attempt cannot leave the shared button permanently disabled.
        let pendingEdit;
        try {
          pendingEdit = Promise.resolve(openImageEdit({ image, button }));
        } catch {
          resetPreviewEditButtonState(button);
          closeImagePreview();
          return;
        }
        pendingEdit
          .catch(() => false)
          .finally(() => resetPreviewEditButtonState(button));
        closeImagePreview();
      });
      const actions = getElement('imagePreviewActions');
      if (actions) actions.insertBefore(button, actions.firstElementChild || null);
      else preview.insertBefore(button, getElement('imagePreviewClose') || null);
      return button;
    }

    async function showPreviewItem(index) {
      if (index < 0 || index >= previewItems.length) return false;
      const item = previewItems[index];
      const renderSeq = ++previewRenderSeq;
      const resolved = await resolvePreviewSrc(item.source);
      if (renderSeq !== previewRenderSeq || !resolved?.src || previewItems[index] !== item) {
        if (resolved?.owned && resolved.src) URL?.revokeObjectURL?.(resolved.src);
        return false;
      }
      const image = getElement('imagePreviewImg');
      const previousObjectUrl = image?.dataset.previewObjectUrl;
      const hadSameSource = image?.dataset.persistedSrc === item.source;
      if (previousObjectUrl?.startsWith('blob:') && previousObjectUrl !== resolved.src) URL.revokeObjectURL(previousObjectUrl);
      if (!hadSameSource) {
        const dimensions = getElement('imagePreviewDimensions');
        if (dimensions) {
          dimensions.textContent = '';
          dimensions.hidden = true;
        }
      }
      if (image) {
        image.dataset.previewObjectUrl = resolved.owned ? resolved.src : '';
        image.dataset.persistedSrc = item.source;
        image.dataset.filename = item.filename || 'image.png';
        image.alt = item.filename || '图片预览';
        image.src = resolved.src;
        if (hadSameSource) updatePreviewDimensions(image);
      }
      updatePreviewFilename(item);
      previewIndex = index;
      resetPreviewZoom();
      const download = getElement('imagePreviewDownload');
      if (download) {
        download.dataset.persistedHref = item.source || resolved.src;
        download.dataset.filename = item.filename || 'image.png';
        download.hidden = false;
      }
      const copy = getElement('imagePreviewCopy');
      if (copy) {
        copy.dataset.persistedHref = item.source || resolved.src;
        copy.dataset.filename = item.filename || 'image.png';
        copy.hidden = false;
        updateImagePreviewCopyAvailability();
      }
      const printButton = getElement('imagePreviewPrint');
      if (printButton) {
        printButton.hidden = false;
        printButton.disabled = false;
      }
      const editButton = ensurePreviewEditButton();
      if (editButton) {
        resetPreviewEditButtonState(editButton);
        editButton.hidden = false;
      }
      updatePreviewNavigation();
      return true;
    }

    async function navigateImagePreview(offset) {
      return showPreviewItem(previewIndex + Number(offset || 0));
    }

    function bindPreviewControls() {
      const preview = getElement('imagePreview');
      if (!preview) return;
      const printButton = getElement('imagePreviewPrint');
      if (printButton && printButton.dataset.imagePrintBound !== '1') {
        printButton.dataset.imagePrintBound = '1';
        printButton.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          try {
            printImagePreview();
          } catch (error) {
            console.warn('print image preview failed', error);
          }
        });
      }
      if (preview.dataset.previewControlsBound === '1') return;
      preview.dataset.previewControlsBound = '1';
      preview.addEventListener('wheel', event => {
        if (!preview.classList.contains('show')) return;
        const thumbnails = event.target?.closest?.('.image-preview-thumbnails');
        if (thumbnails) {
          if (thumbnails.scrollWidth > thumbnails.clientWidth) {
            event.preventDefault();
            thumbnails.scrollLeft += event.deltaY || event.deltaX;
          }
          return;
        }
        if (event.target?.closest?.('button, .image-preview-header, .image-preview-footer')) return;
        event.preventDefault();
        event.stopPropagation();
        zoomImagePreview(event.deltaY);
      }, { passive: false });
      preview.addEventListener('dblclick', event => {
        if (event.target?.closest?.('button, .image-preview-header, .image-preview-footer')) return;
        event.preventDefault();
        resetPreviewZoom();
      });
      preview.addEventListener('click', event => {
        if (preview.classList.contains('show') && event.target?.classList?.contains('image-preview-stage')) {
          closeImagePreview();
        }
      });
      const previewImage = getElement('imagePreviewImg');
      previewImage?.addEventListener('load', () => updatePreviewDimensions(previewImage));
      previewImage?.addEventListener('error', () => {
        const badge = getElement('imagePreviewDimensions');
        if (badge) {
          badge.textContent = '';
          badge.hidden = true;
        }
      });
      getElement('imagePreviewThumbnails')?.addEventListener('click', event => {
        const button = event.target?.closest?.('.image-preview-thumbnail');
        const container = getElement('imagePreviewThumbnails');
        if (!button || !container?.contains?.(button)) return;
        event.preventDefault();
        event.stopPropagation();
        const index = Number(button.dataset.previewIndex);
        if (Number.isInteger(index) && index >= 0 && index < previewItems.length) showPreviewItem(index);
      });
      preview.addEventListener('touchstart', event => {
        if (!preview.classList.contains('show') || event.touches?.length !== 1) {
          resetTouchSwipe();
          return;
        }
        if (event.target?.closest?.('button')) {
          resetTouchSwipe();
          return;
        }
        const touch = event.touches[0];
        touchSwipeStart = {
          x: Number(touch.clientX),
          y: Number(touch.clientY),
        };
      }, { passive: true });
      preview.addEventListener('touchcancel', resetTouchSwipe, { passive: true });
      preview.addEventListener('touchend', event => {
        const start = touchSwipeStart;
        resetTouchSwipe();
        if (!start || !preview.classList.contains('show') || event.changedTouches?.length !== 1) return;
        const touch = event.changedTouches[0];
        const deltaX = Number(touch.clientX) - start.x;
        const deltaY = Number(touch.clientY) - start.y;
        if (Math.abs(deltaX) < SWIPE_THRESHOLD_PX || Math.abs(deltaX) < Math.abs(deltaY) * SWIPE_DIRECTION_RATIO) return;
        event.preventDefault?.();
        navigateImagePreview(deltaX < 0 ? 1 : -1);
      }, { passive: false });
      getElement('imagePreviewPrevious')?.addEventListener('click', () => navigateImagePreview(-1));
      getElement('imagePreviewNext')?.addEventListener('click', () => navigateImagePreview(1));
      const keyTarget = document?.documentElement || document;
      if (!keyTarget || keyTarget.dataset?.imagePreviewKeysBound === '1') return;
      if (keyTarget.dataset) keyTarget.dataset.imagePreviewKeysBound = '1';
      document.addEventListener('keydown', event => {
        if (!preview.classList.contains('show') || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          navigateImagePreview(-1);
        } else if (event.key === 'ArrowRight') {
          event.preventDefault();
          navigateImagePreview(1);
        }
      });
    }

    async function openImagePreview(source, filename = 'image.png', options = {}) {
      resetTouchSwipe();
      previewItems = normalizePreviewItems(options?.items, source, filename);
      renderPreviewThumbnails();
      const selectedIndex = Number(options?.index);
      const requestedIndex = Number.isInteger(selectedIndex) && selectedIndex >= 0 && selectedIndex < previewItems.length
        ? selectedIndex
        : Math.max(0, previewItems.findIndex(item => item.source === String(source)));
      bindPreviewControls();
      const preview = getElement('imagePreview');
      if (preview && !preview.classList.contains('show')) preview._returnFocus = document?.activeElement;
      if (preview) {
        preview.classList.add('show');
        preview.setAttribute('aria-hidden', 'false');
      }
      if (await showPreviewItem(requestedIndex)) document?.activeElement?.blur?.()
    }

    function closeImagePreview() {
      resetTouchSwipe();
      const preview = getElement('imagePreview');
      const activeElement = document?.activeElement;
      const returnFocus = preview?._returnFocus;
      if (activeElement && preview?.contains?.(activeElement)) {
        if (returnFocus && returnFocus.isConnected && !returnFocus.disabled) returnFocus.focus?.({ preventScroll: true });
        else activeElement.blur?.();
      }
      previewRenderSeq += 1;
      clearPreviewThumbnails();
      const image = getElement('imagePreviewImg');
      const objectUrl = image?.dataset.previewObjectUrl;
      if (objectUrl?.startsWith('blob:')) URL.revokeObjectURL(objectUrl);
      if (image) {
        delete image.dataset.previewObjectUrl;
        delete image.dataset.persistedSrc;
        delete image.dataset.filename;
        delete image.dataset.previewScale;
        image.classList.remove('is-zoomed');
        image.style.transform = '';
        image.alt = '图片预览';
        image.removeAttribute('aria-label');
        image.removeAttribute("src");
      }
      const filenameLabel = getElement('imagePreviewFilename');
      if (filenameLabel) {
        filenameLabel.textContent = '';
        filenameLabel.removeAttribute('title');
        filenameLabel.hidden = true;
      }
      const dimensions = getElement('imagePreviewDimensions');
      if (dimensions) {
        dimensions.textContent = '';
        dimensions.hidden = true;
      }
      previewScale = 1;
      previewItems = [];
      previewIndex = -1;
      getElement('imagePreviewCopy') && (getElement('imagePreviewCopy').hidden = true);
      getElement('imagePreviewDownload') && (getElement('imagePreviewDownload').hidden = true);
      const printButton = getElement('imagePreviewPrint');
      if (printButton) printButton.hidden = true;
      const editButton = ensurePreviewEditButton();
      if (editButton) editButton.hidden = true;
      updatePreviewNavigation();
      preview?.classList.remove('show');
      preview?.setAttribute('aria-hidden', 'true');
      if (preview) delete preview._returnFocus;
    }

    return Object.freeze({
      updateImagePreviewCopyAvailability,
      printImagePreview,
      resolvePreviewSrc,
      openImagePreview,
      closeImagePreview,
      navigateImagePreview,
      updatePreviewNavigation,
      zoomImagePreview,
      resetPreviewZoom,
      applyPreviewScale,
    });
  }

  const api = Object.freeze({ createImagePreviewWorkflow });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChatUIAppImagePreviewWorkflow = api;
  if (root?.window) root.window.ChatUIAppImagePreviewWorkflow = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
