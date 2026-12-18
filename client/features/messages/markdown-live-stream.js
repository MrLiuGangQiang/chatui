(function initChatUIFeaturesMessagesMarkdownLiveStream(root) {
  'use strict';

  const appContext = root?.ChatUIApp?.appContext || (() => {
    try { return typeof require === 'function' ? require('../../app/app-context') : null; } catch { return null; }
  })();

  function createMarkdownLiveStream(options = {}) {
    const renderMarkdown = options.renderMarkdown || (value => String(value || ''));
    const createStreamingRenderer = options.createStreamingRenderer || root.ChatUIApp?.markdown?.createStreamingRenderer || root.ChatUIMarkdownBrowserStreamingRenderer?.createStreamingRenderer;
    const bindInlineCopyButtons = options.bindInlineCopyButtons || (() => {});
    const enhanceRenderedMarkdown = options.enhanceRenderedMarkdown || (() => {});
    const getNow = options.now || (() => Date.now());
    const onLayoutChange = typeof options.onLayoutChange === 'function' ? options.onLayoutChange : null;
    const minIntervalMs = Number.isFinite(options.minIntervalMs) ? options.minIntervalMs : 90;
    // Updating a very large unfinished Markdown tail requires scanning its text
    // to build a readable preview.  Do not repeat that work for every token.
    const previewThrottleLength = Number.isFinite(options.previewThrottleLength) ? options.previewThrottleLength : 65536;

    let renderer = null;
    let raw = '';
    let lastRenderAt = 0;
    let lastPreviewAt = 0;

    function intervalForLength(length = 0) {
      // Keep short answers responsive, but reserve enough main-thread time for
      // input, scrolling, and painting once the stream becomes document-sized.
      if (length > 262144) return Math.max(minIntervalMs, 180);
      if (length > 65536) return Math.max(minIntervalMs, 120);
      return minIntervalMs;
    }

    const makeRenderer = () => createStreamingRenderer?.({
      renderMarkdown,
      onLayoutChange,
      enhance: (scopeRoot, phase = {}) => {
        if (phase.final || phase.reset) {
          bindInlineCopyButtons(scopeRoot);
          return enhanceRenderedMarkdown(scopeRoot, {
            streaming: !!phase.streaming,
            deferMermaid: true,
            allowResourceLoad: !!phase.final,
            autoRenderMermaid: !!phase.final,
            forceMermaid: !!phase.final,
          });
        }
        if (phase.streaming && !phase.final) {
          bindInlineCopyButtons(scopeRoot);
          return null;
        }
        bindInlineCopyButtons(scopeRoot);
        return null;
      },
    });

    function ensure() {
      if (!renderer) renderer = makeRenderer();
      return renderer;
    }

    function append(container, value = '', meta = {}) {
      const next = String(value || '');
      const now = getNow();
      const deltaLength = Math.max(0, next.length - raw.length);
      const intervalMs = intervalForLength(next.length);
      const force = !!meta.force || now - lastRenderAt >= intervalMs || deltaLength > 3000;
      raw = next;
      const active = ensure();
      if (!active) return { raw, skipped: true, missingRenderer: true };
      const initializeWithoutBlanking = callback => {
        if (!container || renderer.__chatuiMounted) return callback(container);
        const staging = container.cloneNode?.(false) || container.ownerDocument?.createElement?.('div');
        const result = callback(staging || container);
        if (staging && staging !== container) {
          const boundary = [...(container.childNodes || [])].find(node => node?.nodeType === 1 && node.hasAttribute?.('data-markdown-stream-boundary')) || null;
          if (boundary) {
            [...container.childNodes].forEach(child => {
              if (child !== boundary) child.remove?.();
            });
            const fragment = container.ownerDocument?.createDocumentFragment?.();
            if (fragment) {
              while (staging.firstChild) fragment.appendChild(staging.firstChild);
              container.insertBefore(fragment, boundary);
            } else {
              while (staging.firstChild) container.insertBefore(staging.firstChild, boundary);
            }
            if (container.lastChild !== boundary) container.appendChild(boundary);
          } else {
            container.replaceChildren(...staging.childNodes);
          }
          renderer.__chatuiMounted = true;
          // The detached staging tree has no layout metrics. Re-run the
          // renderer's tail synchronization after mounting so collapsed code
          // previews and streaming tables anchor against the real container.
          try { callback(container); } catch {}
        } else {
          renderer.__chatuiMounted = true;
        }
        return result;
      };
      if (!force && !meta.final) {
        if (next.length > previewThrottleLength && now - lastPreviewAt < intervalMs) {
          return { raw, skipped: true, deferredPreview: true };
        }
        lastPreviewAt = now;
        return initializeWithoutBlanking(target => active.preview?.(next, target) || { raw, skipped: true });
      }
      lastRenderAt = now;
      lastPreviewAt = now;
      return initializeWithoutBlanking(target => active.set(next, target));
    }

    function final(container, value = raw) {
      raw = String(value || '');
      const active = ensure();
      if (!active) return { raw, mode: 'missing-renderer', enhanced: false };
      return active.final(container, raw);
    }

    function reset(container) {
      try { renderer?.reset?.(container); } catch {}
      renderer = null;
      raw = '';
      lastRenderAt = 0;
      lastPreviewAt = 0;
    }

    function dispose() {
      try { renderer?.dispose?.(); } catch {}
      renderer = null;
      raw = '';
      lastRenderAt = 0;
      lastPreviewAt = 0;
    }

    return Object.freeze({ append, final, reset, dispose, getRaw: () => raw });
  }

  const api = Object.freeze({ createMarkdownLiveStream });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (appContext?.registerWorkflowModule) appContext.registerWorkflowModule('markdownLiveStream', api);
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
