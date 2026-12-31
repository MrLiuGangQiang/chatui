(function initAnnouncementCenter(root) {
  'use strict';

  const READ_ANNOUNCEMENTS_KEY = 'chatui-announcements-read-v1';
  const DEFAULT_REQUEST_TIMEOUT_MS = 10000;
  const ANNOUNCEMENT_EVENTS_PATH = '/api/announcements/events';

  function announcementMarkdown(body = '') {
    return String(body || '').replace(/^#\s+.*(?:\r?\n|$)/, '').trim();
  }

  function createAnnouncementCenterController(options = {}) {
    const documentRef = options.document || root?.document;
    const fetchImpl = options.fetchImpl || root?.fetch?.bind(root);
    const storage = options.storage || root?.localStorage;
    const configuredOpenImagePreview = options.openImagePreview;
    const windowRef = options.window || root?.window || root;
    const markdownRenderer = options.renderMarkdown
      || root?.[Symbol.for('chatui.module-registry.v1')]?.get('markdownRenderer')?.renderMarkdown;
    const requestTimeoutMs = Number.isFinite(Number(options.requestTimeoutMs))
      ? Math.max(0, Number(options.requestTimeoutMs))
      : DEFAULT_REQUEST_TIMEOUT_MS;
    const AbortControllerImpl = options.AbortController
      || root?.AbortController
      || (typeof AbortController !== 'undefined' ? AbortController : null);
    const EventSourceImpl = options.EventSource
      || root?.EventSource
      || (typeof EventSource !== 'undefined' ? EventSource : null);
    const announcementEventsPath = String(options.announcementEventsPath || ANNOUNCEMENT_EVENTS_PATH);
    const getElement = id => documentRef?.getElementById(id);
    let announcements = [];
    let active = true;
    let forced = true;
    let initialized = false;
    let previousFocus = null;
    let loadingPromise = null;
    let announcementEventSource = null;
    let announcementSignature = null;

    function readAcknowledgedVersions() {
      try {
        const value = JSON.parse(storage?.getItem(READ_ANNOUNCEMENTS_KEY) || '[]');
        return new Set(Array.isArray(value) ? value.map(item => String(item || '').trim()).filter(Boolean) : []);
      } catch {
        return new Set();
      }
    }

    function writeAcknowledgedVersions(versions = []) {
      const current = readAcknowledgedVersions();
      versions.map(item => String(item || '').trim()).filter(Boolean).forEach(version => current.add(version));
      try { storage?.setItem(READ_ANNOUNCEMENTS_KEY, JSON.stringify([...current])); } catch {}
      return current;
    }

    function latestAnnouncement() {
      return announcements[0] || null;
    }

    function announcementListSignature(items = []) {
      return items.map(item => String(item?.version || '').trim()).filter(Boolean).join('\n');
    }

    function applyAnnouncementPayload(payload, { initial = false, fromPush = false } = {}) {
      if (fromPush && !Array.isArray(payload?.announcements)) return false;
      const next = Array.isArray(payload?.announcements) ? payload.announcements : [];
      const nextSignature = announcementListSignature(next);
      if (fromPush && initialized && nextSignature === announcementSignature) return false;
      announcements = next;
      announcementSignature = nextSignature;
      clearAcknowledgedBoot();
      getElement('announcementModal')?.classList.remove('is-loading');
      renderLatest();
      initialized = true;
      if (latestIsUnread()) setOpen(true, { force: true });
      else if (initial) setOpen(false, { force: false, focus: false });
      else if (forced) setOpen(false, { force: false });
      return true;
    }

    function resolveCurrentVersion() {
      const identity = documentRef?.defaultView?.__CHATUI_RUNTIME_IDENTITY
        || root?.window?.__CHATUI_RUNTIME_IDENTITY
        || (root?.__CHATUI_RUNTIME_IDENTITY || null);
      const fromIdentity = String(identity?.version || '').trim();
      if (fromIdentity) return fromIdentity;
      const badge = documentRef?.querySelector?.('.sidebar-version-text');
      const fromBadge = String(badge?.textContent || '').trim();
      return fromBadge || '';
    }

    function latestIsUnread() {
      const latest = latestAnnouncement();
      return !!latest && !readAcknowledgedVersions().has(String(latest.version || '').trim());
    }

    function appShell() {
      return documentRef?.querySelector?.('[data-announcement-app]') || documentRef?.querySelector?.('.shell-app');
    }

    function clearAcknowledgedBoot() {
      documentRef?.documentElement?.classList?.remove('announcement-acknowledged-boot');
    }

    function setApplicationLocked(locked) {
      const shell = appShell();
      documentRef?.body?.classList.toggle('announcement-locked', locked);
      documentRef?.body?.classList.remove('announcement-pending');
      if (!shell) return;
      if (locked) {
        try { shell.inert = true; } catch {}
        shell.setAttribute('inert', '');
        shell.setAttribute('aria-hidden', 'true');
      } else {
        try { shell.inert = false; } catch {}
        shell.removeAttribute('inert');
        shell.removeAttribute('aria-hidden');
      }
    }

    function syncLaunchers() {
      const unread = latestIsUnread();
      documentRef?.querySelectorAll?.('[data-announcement-open]')?.forEach(node => {
        node.classList.toggle('has-unread-announcement', unread);
        node.setAttribute('data-unread-announcement', unread ? '1' : '0');
        node.setAttribute('aria-label', unread ? '查看公告，有未读重要公告' : '查看公告');
        node.setAttribute('title', unread ? '重要公告（未读）' : '公告中心');
      });
    }

    function setOpen(open, { force = forced, focus = true } = {}) {
      const modal = getElement('announcementModal');
      if (!modal) return false;
      active = !!open;
      forced = !!force && !!open;
      modal.classList.toggle('show', active);
      modal.classList.toggle('is-forced', forced);
      modal.setAttribute('aria-hidden', active ? 'false' : 'true');
      getElement('closeAnnouncementBtn')?.toggleAttribute?.('hidden', !active || forced);
      getElement('acknowledgeAnnouncementBtn')?.classList.toggle('is-forced-action', forced);
      if (active) documentRef?.body?.classList.add('modal-open');
      else documentRef?.body?.classList.remove('modal-open');
      setApplicationLocked(forced);
      if (active && focus) {
        const target = forced ? getElement('acknowledgeAnnouncementBtn') : getElement('closeAnnouncementBtn');
        (target && !target.disabled ? target : modal.querySelector?.('.announcement-dialog'))?.focus?.({ preventScroll: true });
      } else if (!active) {
        previousFocus?.focus?.({ preventScroll: true });
      }
      return true;
    }

    function wrapTables(container) {
      container?.querySelectorAll?.('table')?.forEach(table => {
        if (table.parentElement?.classList.contains('announcement-table-wrap')) return;
        const wrapper = documentRef.createElement('div');
        wrapper.className = 'announcement-table-wrap';
        table.parentNode?.insertBefore(wrapper, table);
        wrapper.appendChild(table);
      });
    }

    function resolveImagePreview() {
      return configuredOpenImagePreview || null;
    }

    function resolveImageActionsUi() {
      return root?.ChatUIImageActions
        || (typeof require === 'function' ? require('./image-actions') : {});
    }

    function printSharedImagePreview() {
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
      return ui.printImage(source, image?.dataset?.filename || 'announcement.png', {
        document: documentRef,
        window: windowRef,
      });
    }

    function openSharedImagePreview(source, filename = 'announcement.png') {
      const preview = getElement('imagePreview');
      const image = getElement('imagePreviewImg');
      if (!preview || !image || !source) return false;
      if (!preview.classList.contains('show')) preview._returnFocus = documentRef?.activeElement;
      image.dataset.persistedSrc = source;
      image.dataset.filename = filename;
      image.alt = filename;
      image.src = source;
      preview.classList.add('show');
      preview.classList.remove('has-multiple-images');
      preview.setAttribute('aria-hidden', 'false');
      const filenameLabel = getElement('imagePreviewFilename');
      if (filenameLabel) {
        filenameLabel.textContent = filename;
        filenameLabel.title = filename;
        filenameLabel.hidden = false;
      }
      const position = getElement('imagePreviewPosition');
      if (position) {
        position.textContent = '';
        position.hidden = true;
      }
      const previous = getElement('imagePreviewPrevious');
      if (previous) previous.hidden = true;
      const next = getElement('imagePreviewNext');
      if (next) next.hidden = true;
      const thumbnails = getElement('imagePreviewThumbnails');
      if (thumbnails) {
        thumbnails.hidden = true;
        if (typeof thumbnails.replaceChildren === 'function') thumbnails.replaceChildren();
        else thumbnails.textContent = '';
      }
      const dimensions = getElement('imagePreviewDimensions');
      if (dimensions) {
        dimensions.textContent = '';
        dimensions.hidden = true;
      }
      const download = getElement('imagePreviewDownload');
      if (download) {
        download.dataset.persistedHref = source;
        download.dataset.filename = filename;
        download.hidden = false;
      }
      const copy = getElement('imagePreviewCopy');
      if (copy) {
        copy.dataset.persistedHref = source;
        copy.dataset.filename = filename;
        copy.disabled = false;
        copy.classList.remove('is-disabled');
        copy.hidden = false;
      }
      const print = getElement('imagePreviewPrint');
      if (print) {
        print.disabled = false;
        print.hidden = false;
      }
      return true;
    }

    function renderMarkdown(container, source = '') {
      if (!container) return;
      const markdown = announcementMarkdown(source);
      if (typeof markdownRenderer === 'function') container.innerHTML = markdownRenderer(markdown);
      else container.textContent = markdown;
      wrapTables(container);
      container.querySelectorAll?.('img')?.forEach(image => {
        image.classList.add('announcement-image-previewable');
        image.setAttribute('tabindex', '0');
        image.setAttribute('role', 'button');
        const preview = () => {
          const source = image.currentSrc || image.src;
          const openImagePreview = resolveImagePreview();
          if (typeof openImagePreview === 'function') return openImagePreview(source, image.alt || 'announcement.png');
          return openSharedImagePreview(source, image.alt || 'announcement.png');
        };
        image.addEventListener('click', preview);
        image.addEventListener('keydown', event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); preview(); }
        });
      });
    }

    function createHistoryEntry(announcement, index) {
      const entry = documentRef.createElement('details');
      entry.className = 'announcement-history-entry';
      const summary = documentRef.createElement('summary');
      summary.className = 'announcement-history-summary';
      const copy = documentRef.createElement('span');
      copy.className = 'announcement-history-copy';
      const version = documentRef.createElement('strong');
      version.textContent = String(announcement.version || `历史公告 ${index + 1}`);
      const title = documentRef.createElement('span');
      title.textContent = String(announcement.title || '历史公告');
      copy.append(version, title);
      const date = documentRef.createElement('time');
      date.textContent = String(announcement.publishedAt || '');
      if (announcement.publishedAt) date.dateTime = announcement.publishedAt;
      const chevron = documentRef.createElement('span');
      chevron.className = 'announcement-history-chevron';
      chevron.setAttribute('aria-hidden', 'true');
      chevron.textContent = '⌄';
      summary.append(copy, date, chevron);
      const body = documentRef.createElement('div');
      body.className = 'announcement-history-body markdown-body';
      const ensureBody = () => {
        if (!entry.open || body.dataset.rendered === '1') return;
        body.dataset.rendered = '1';
        renderMarkdown(body, announcement.body);
      };
      entry.addEventListener('toggle', ensureBody);
      entry.append(summary, body);
      return entry;
    }

    function renderHistory() {
      const panel = getElement('announcementHistoryPanel');
      const list = getElement('announcementHistoryList');
      const button = getElement('announcementHistoryBtn');
      if (!panel || !list || !button) return;
      list.textContent = '';
      const history = announcements.slice(1);
      button.hidden = history.length === 0;
      button.textContent = history.length ? `查看历史公告（${history.length}）` : '暂无历史公告';
      panel.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      history.forEach((announcement, index) => list.appendChild(createHistoryEntry(announcement, index)));
    }

    function renderLatest() {
      const latest = latestAnnouncement();
      const latestPanel = getElement('announcementLatest');
      const status = getElement('announcementStatus');
      const acknowledge = getElement('acknowledgeAnnouncementBtn');
      if (!latest) {
        latestPanel?.setAttribute('hidden', '');
        if (status) {
          status.hidden = false;
          status.className = 'announcement-status';
          status.textContent = '暂无公告';
        }
        if (acknowledge) acknowledge.disabled = true;
        renderHistory();
        syncLaunchers();
        return;
      }

      latestPanel?.removeAttribute('hidden');
      if (status) status.hidden = true;
      const badge = getElement('announcementBadge');
      const version = getElement('announcementVersion');
      const publishedAt = getElement('announcementPublishedAt');
      const title = getElement('announcementTitle');
      const summary = getElement('announcementSummary');
      if (badge) badge.textContent = String(latest.badge || '系统公告');
      if (version) version.textContent = resolveCurrentVersion() || String(latest.version || '');
      if (publishedAt) {
        publishedAt.textContent = String(latest.publishedAt || '');
        publishedAt.toggleAttribute('hidden', !latest.publishedAt);
        if (latest.publishedAt) publishedAt.dateTime = latest.publishedAt;
      }
      if (title) title.textContent = String(latest.title || '最新公告');
      if (summary) {
        summary.textContent = String(latest.summary || '');
        summary.toggleAttribute('hidden', !latest.summary);
      }
      renderMarkdown(getElement('announcementBody'), latest.body);
      if (acknowledge) {
        acknowledge.disabled = false;
        acknowledge.textContent = latestIsUnread() ? '我已阅读，进入 ChatUI' : '关闭公告';
      }
      renderHistory();
      syncLaunchers();
    }

    function showLoading() {
      const modal = getElement('announcementModal');
      const status = getElement('announcementStatus');
      modal?.classList.add('is-loading');
      getElement('announcementLatest')?.setAttribute('hidden', '');
      getElement('announcementHistoryPanel')?.setAttribute('hidden', '');
      if (status) {
        status.hidden = false;
        status.className = 'announcement-status is-loading';
        status.replaceChildren();
        const pulse = documentRef.createElement('span');
        pulse.className = 'announcement-loading-mark';
        pulse.setAttribute('aria-hidden', 'true');
        const text = documentRef.createElement('span');
        text.textContent = '正在获取最新公告…';
        status.append(pulse, text);
      }
      const acknowledge = getElement('acknowledgeAnnouncementBtn');
      if (acknowledge) acknowledge.disabled = true;
    }

    function showLoadFailure() {
      clearAcknowledgedBoot();
      setOpen(true, { force: true, focus: false });
      const modal = getElement('announcementModal');
      const status = getElement('announcementStatus');
      modal?.classList.remove('is-loading');
      if (!status) return;
      status.hidden = false;
      status.className = 'announcement-status is-error';
      status.replaceChildren();
      const title = documentRef.createElement('strong');
      title.textContent = '公告加载失败';
      const copy = documentRef.createElement('span');
      copy.textContent = '为避免遗漏重要通知，公告加载成功前暂时无法使用其他功能。';
      const retry = documentRef.createElement('button');
      retry.type = 'button';
      retry.className = 'announcement-retry-btn';
      retry.textContent = '重新加载';
      retry.addEventListener('click', () => void load({ initial: true, forceReload: true }));
      status.append(title, copy, retry);
      setOpen(true, { force: true });
      retry.focus?.({ preventScroll: true });
    }

    async function fetchAnnouncements() {
      let timer = null;
      let controller = null;
      try {
        controller = typeof AbortControllerImpl === 'function' ? new AbortControllerImpl() : null;
        const requestOptions = { cache: 'no-store' };
        if (controller) requestOptions.signal = controller.signal;
        const request = Promise.resolve(fetchImpl('/api/announcements', requestOptions));
        if (!(requestTimeoutMs > 0)) return await request;
        const timeout = new Promise((_, reject) => {
          timer = (root?.setTimeout || setTimeout)(() => {
            try { controller?.abort?.(); } catch {}
            reject(new Error(`公告请求超时（${requestTimeoutMs}ms）`));
          }, requestTimeoutMs);
        });
        return await Promise.race([request, timeout]);
      } finally {
        if (timer !== null) (root?.clearTimeout || clearTimeout)(timer);
      }
    }

    async function load({ initial = false, forceReload = false } = {}) {
      if (loadingPromise) return loadingPromise;
      if (!fetchImpl) {
        showLoadFailure();
        return [];
      }
      // Background refreshes must not blank an already-rendered announcement. A
      // focus/pageshow/visibility event can fire repeatedly while the page is
      // being used; showing the initial loading shell for each refresh made the
      // dialog look permanently stuck on “正在获取最新公告”.
      const hasRenderedAnnouncements = initialized && announcements.length > 0;
      if (!hasRenderedAnnouncements) showLoading();
      loadingPromise = (async () => {
        try {
          const response = await fetchAnnouncements();
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const payload = await response.json();
          applyAnnouncementPayload(payload, { initial });
          return announcements;
        } catch (error) {
          // A focus/pageshow refresh is best-effort. Once the startup snapshot
          // has initialized, even an empty snapshot is valid rendered state;
          // a transient refresh failure must not re-open a forced empty dialog.
          if (!initialized) {
            showLoadFailure();
          }
          throw error;
        } finally {
          loadingPromise = null;
        }
      })();
      loadingPromise.catch(() => {});
      return loadingPromise;
    }

    async function initialize() {
      // Keep the dialog closed until the API confirms an unread announcement.
      // Opening before the check makes an empty feed open and immediately close
      // the dialog, which appears as a startup flash.
      active = false;
      forced = false;
      const modal = getElement('announcementModal');
      modal?.classList.remove('show');
      modal?.setAttribute('aria-hidden', 'true');
      return load({ initial: true });
    }

    function refresh() {
      return load({ forceReload: true });
    }

    function connectEvents() {
      if (!EventSourceImpl || !documentRef) return false;
      if (announcementEventSource && announcementEventSource.readyState !== 2) return true;
      disconnectEvents();
      let source;
      try {
        source = new EventSourceImpl(announcementEventsPath);
      } catch {
        return false;
      }
      announcementEventSource = source;
      source.addEventListener('announcement', event => {
        try {
          const payload = JSON.parse(event.data);
          applyAnnouncementPayload(payload, { fromPush: true });
        } catch {}
      });
      source.addEventListener('error', () => {
        if (source.readyState !== 2) return;
        if (announcementEventSource === source) announcementEventSource = null;
        try { source.close?.(); } catch {}
      });
      return true;
    }

    function disconnectEvents() {
      const source = announcementEventSource;
      announcementEventSource = null;
      try { source?.close?.(); } catch {}
    }

    function open(trigger = null) {
      previousFocus = trigger || documentRef?.activeElement || null;
      if (!initialized) {
        setOpen(true, { force: true });
        void load({ initial: true });
        return;
      }
      renderLatest();
      setOpen(true, { force: latestIsUnread() });
    }

    function close() {
      if (forced) return false;
      return setOpen(false, { force: false });
    }

    function acknowledge() {
      const latest = latestAnnouncement();
      if (!latest) return false;
      if (latestIsUnread()) writeAcknowledgedVersions(announcements.map(item => item?.version));
      renderLatest();
      setOpen(false, { force: false });
      return true;
    }

    function toggleHistory() {
      const panel = getElement('announcementHistoryPanel');
      const button = getElement('announcementHistoryBtn');
      if (!panel || !button || button.hidden) return false;
      const expanded = panel.hidden;
      panel.hidden = !expanded;
      button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      button.textContent = expanded ? '收起历史公告' : `查看历史公告（${Math.max(0, announcements.length - 1)}）`;
      if (expanded) panel.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
      return expanded;
    }

    function bind() {
      documentRef?.querySelectorAll?.('[data-announcement-open]')?.forEach(node => {
        if (node.dataset.announcementBound === '1') return;
        node.dataset.announcementBound = '1';
        node.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          open(node);
        });
      });
      getElement('closeAnnouncementBtn')?.addEventListener('click', close);
      getElement('acknowledgeAnnouncementBtn')?.addEventListener('click', acknowledge);
      getElement('announcementHistoryBtn')?.addEventListener('click', toggleHistory);
      const printButton = getElement('imagePreviewPrint');
      if (printButton && printButton.dataset.imagePrintBound !== '1') {
        printButton.dataset.imagePrintBound = '1';
        printButton.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          try {
            printSharedImagePreview();
          } catch (error) {
            console.warn('print image preview failed', error);
          }
        });
      }
      documentRef?.querySelectorAll?.('[data-close-announcement]')?.forEach(node => node.addEventListener('click', close));
      getElement('announcementModal')?.addEventListener('keydown', event => {
        event.stopPropagation();
        if (!active) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          if (!forced) close();
          return;
        }
        if (!forced || event.key !== 'Tab') return;
        const dialog = getElement('announcementModal')?.querySelector?.('.announcement-dialog');
        const focusable = [...(dialog?.querySelectorAll?.('button:not([disabled]):not([hidden]), [href], [tabindex]:not([tabindex="-1"])') || [])]
          .filter(node => !node.hidden && node.getAttribute('aria-hidden') !== 'true');
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && documentRef.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && documentRef.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      });
      documentRef?.addEventListener('keydown', event => {
        if (!active || !forced || getElement('announcementModal')?.contains?.(event.target)) return;
        event.preventDefault();
        getElement('acknowledgeAnnouncementBtn')?.focus?.({ preventScroll: true });
      }, true);
    }

    return Object.freeze({
      acknowledge,
      bind,
      close,
      connectEvents,
      disconnectEvents,
      initialize,
      load,
      open,
      refresh,
      readAcknowledgedVersions,
      toggleHistory,
    });
  }

  const api = Object.freeze({
    DEFAULT_REQUEST_TIMEOUT_MS,
    READ_ANNOUNCEMENTS_KEY,
    announcementMarkdown,
    createAnnouncementCenterController,
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root?.document) {
    const controller = createAnnouncementCenterController();
    root.ChatUIAnnouncementCenter = Object.freeze({ ...api, controller });
    controller.bind();
    const refreshOnActivation = () => {
      if (root.document?.visibilityState === 'hidden') return;
      controller.connectEvents();
      void controller.refresh().catch(() => {});
    };
    void controller.initialize().catch(() => {}).finally(() => controller.connectEvents());
    root.addEventListener?.('focus', refreshOnActivation);
    root.addEventListener?.('pageshow', refreshOnActivation);
    root.addEventListener?.('online', refreshOnActivation);
    root.addEventListener?.('pagehide', () => controller.disconnectEvents());
    root.document?.addEventListener?.('visibilitychange', () => {
      if (root.document?.visibilityState === 'hidden') return;
      refreshOnActivation();
    });
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
