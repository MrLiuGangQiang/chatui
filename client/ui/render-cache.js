(function initChatUIRenderCache(global) {
  'use strict';

  const textHash = global?.[Symbol.for('chatui.module-registry.v1')]?.get('textHash')
    || (typeof require === 'function' ? require('../core/text-hash') : {});
  const fnv1a = textHash.contentHash || (value => String(value || ''));

  function createLRUCache(maxEntries = 180, maxChars = 3_000_000, sizeOf = value => String(value ?? '').length) {
    const limit = Math.max(20, Number(maxEntries) || 180);
    const charLimit = Math.max(100_000, Number(maxChars) || 3_000_000);
    const measure = typeof sizeOf === 'function' ? sizeOf : value => String(value ?? '').length;
    const map = new Map();
    let chars = 0;
    const touch = key => {
      if (!map.has(key)) return null;
      const value = map.get(key);
      map.delete(key);
      map.set(key, value);
      return value;
    };
    const trim = () => {
      while (map.size > limit || chars > charLimit) {
        const first = map.keys().next().value;
        if (first === undefined) break;
        const item = map.get(first);
        chars -= item?.size || 0;
        map.delete(first);
      }
    };
    return {
      get(key) { return touch(key); },
      set(key, value) {
        if (map.has(key)) {
          const old = map.get(key);
          chars -= old?.size || 0;
          map.delete(key);
        }
        let measuredSize = 0;
        try { measuredSize = Number(measure(value)); } catch {}
        const item = {
          value,
          size: Number.isFinite(measuredSize) && measuredSize > 0 ? measuredSize : 0,
          at: Date.now(),
        };
        chars += item.size;
        map.set(key, item);
        trim();
        return value;
      },
      has(key) { return map.has(key); },
      clear() { map.clear(); chars = 0; },
      stats() { return { entries: map.size, chars, maxEntries: limit, maxChars: charLimit }; },
      size() { return map.size; },
    };
  }

  function markdownCacheNamespace(options = {}) {
    const explicit = options.namespace || global.CHATUI_RENDER_CACHE_NAMESPACE || global.CHATUI_MARKDOWN_CACHE_VERSION || 'md-v2';
    let readiness = 'fallback';
    try {
      const markdownRenderer = global?.[Symbol.for('chatui.module-registry.v1')]?.get('markdownRenderer');
      readiness = markdownRenderer?.hasCriticalMarkdownPlugins?.() ? 'ready' : 'fallback';
    } catch {}
    return `${explicit}:${readiness}`;
  }

  function createRenderCache(options = {}) {
    const htmlCache = createLRUCache(
      options.maxEntries || 180,
      options.maxChars || 3_000_000,
      entry => String(entry?.raw ?? '').length + String(entry?.value ?? '').length,
    );
    let hits = 0;
    let misses = 0;
    function keyFor(raw = '') { return `${markdownCacheNamespace(options)}:${fnv1a(raw)}`; }
    return {
      keyFor,
      render(raw = '', renderer) {
        const text = String(raw || '');
        const key = keyFor(text);
        const cached = htmlCache.get(key)?.value;
        if (cached && cached.raw === text) {
          hits += 1;
          return cached.value;
        }
        misses += 1;
        const html = renderer(text);
        htmlCache.set(key, { raw: text, value: html });
        return html;
      },
      get(raw = '') {
        const text = String(raw || '');
        const cached = htmlCache.get(keyFor(text))?.value;
        return cached && cached.raw === text ? cached.value : null;
      },
      put(raw = '', html = '') { htmlCache.set(keyFor(raw), { raw: String(raw || ''), value: String(html || '') }); return html; },
      clear() { htmlCache.clear(); hits = 0; misses = 0; },
      stats() { const base = htmlCache.stats(); return { ...base, entries: htmlCache.size ? htmlCache.size() : base.entries, hits, misses, namespace: markdownCacheNamespace(options) }; },
    };
  }

  const renderCache = createRenderCache(global.CHATUI_RENDER_CACHE_OPTIONS || {});
  const api = Object.freeze({ createLRUCache, createRenderCache, renderCache, fnv1a });

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (global) {
    const existing = global.ChatUI || {};
    global.ChatUI = Object.freeze({ ...existing, performance: Object.freeze({ ...(existing.performance || {}), createLRUCache, createRenderCache, renderCache }) });
  }
})(typeof window !== 'undefined' ? window : globalThis);
