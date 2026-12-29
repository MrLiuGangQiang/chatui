(function initChatUIFeaturesMessagesQuotePreview(root) {
  'use strict';

  const workflowRegistry = root?.[Symbol.for('chatui.module-registry.v1')]?.get('workflowRegistry')
    || (typeof require === 'function' ? require('../../runtime/workflow-registry') : null);

  function createQuotePreview(deps = {}) {
    const messageDomain = workflowRegistry?.getWorkflowModule?.('messageDomain') || (() => {
      try { return typeof require === 'function' ? require('./message-domain') : {}; } catch { return {}; }
    })();
    const readQuoteContext = deps.readQuoteContext || messageDomain.readQuoteContext || (() => null);
    const normalizeQuoteText = deps.normalizeQuoteText || messageDomain.normalizeQuoteText || ((text = '', limit = 1200) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, limit));
    const escapeHtml = deps.escapeHtml || messageDomain.escapeHtmlLocal || (value => String(value ?? '').replace(/[&<>"'`]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[ch])));

    function formatSentQuotePreviewText(value = '', limit = 48) {
      return normalizeQuoteText(value, 1200)
        .replace(/(^|\s)#{1,6}\s+/g, '$1')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, limit);
    }

    function renderSentQuotePreview(value) {
      const quote = readQuoteContext(value);
      if (!quote) return '';
      const context = escapeHtml(JSON.stringify(quote));
      const text = escapeHtml(formatSentQuotePreviewText(quote.content, 48));
      return `<button class="sent-quote-preview" type="button" data-quote-context="${context}" title="点击跳转到被引用的消息"><span class="sent-quote-label">&#24341;&#29992;</span><span class="sent-quote-text">${text}</span></button>`;
    }

    function hasVisibleSentQuotePreview(html = '') {
      const classPattern = /class\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
      let match;
      while ((match = classPattern.exec(String(html || ''))) !== null) {
        const tokens = String(match[1] ?? match[2] ?? '').split(/\s+/).filter(Boolean);
        if (tokens.includes('sent-quote-preview') && !tokens.includes('sent-quote-preview--pending')) return true;
      }
      return false;
    }

    function withSentQuotePreview(html = '', quoteContext = '') {
      const preview = renderSentQuotePreview(quoteContext);
      const source = String(html || '');
      if (!preview || hasVisibleSentQuotePreview(source)) return source;
      return `${preview}${source}`;
    }

    return Object.freeze({ renderSentQuotePreview, withSentQuotePreview });
  }

  const api = Object.freeze({ createQuotePreview });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (workflowRegistry?.registerWorkflowModule) workflowRegistry.registerWorkflowModule('quotePreview', api);
  // The legacy root entry (app.js) still invokes these as bare globals after
  // the module split. Expose a default-configured instance so those call sites
  // keep working instead of throwing ReferenceError.
  const legacyPreview = createQuotePreview({});
  if (root) {
    root.withSentQuotePreview = legacyPreview.withSentQuotePreview;
    root.renderSentQuotePreview = legacyPreview.renderSentQuotePreview;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
