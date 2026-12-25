(function initChatUIMarkdownBrowserEngine(global) {
  'use strict';

  const enginePrimitives = global?.[Symbol.for('chatui.module-registry.v1')]?.get('markdownEnginePrimitives')
    || (typeof require === 'function' ? require('./engine-primitives') : {});
  const {
    MERMAID_LANGS,
    applyTaskListFallback,
    normalizeBlockquoteFencedCodeContent,
    decodeHtmlEntities,
    highlightedTextMatchesSource,
    shouldHighlightCode,
    registerCompactEmphasisFix,
    escapeHtml,
    markdownPluginExport,
    createMarkdownHighlight,
    installMarkdownEngineRules,
  } = enginePrimitives;
  const sourceNormalizer = global.ChatUIMarkdownSourceNormalizer || {};
  const linkPolicy = global.ChatUIMarkdownLinkPolicy || {};
  const normalizeMarkdownSource = sourceNormalizer.normalizeMarkdownSource || (markdown => String(markdown || ''));
  const isSafeMarkdownLink = linkPolicy.isSafeMarkdownLink || (() => true);


  let webPreviewCore = null;
  function getWebPreviewCore() {
    if (webPreviewCore) return webPreviewCore;
    webPreviewCore = global.ChatUICoreWebPreview || (typeof require === 'function' ? require('../../core/web-preview') : {});
    return webPreviewCore;
  }

  const sanitizer = global.ChatUIMarkdownSanitizer || {};
  const sanitizeHtml = sanitizer.sanitizeHtml || (() => { throw new Error('DOMPurify sanitizer unavailable'); });

  function pluginGlobal(name) { return global[name] || (name === 'markdownItTaskLists' ? global.markdownitTaskLists : name === 'markdownitMultimdTable' ? (global.markdownitMultimdTable || global.markdownItMultimdTable || global.markdownItMultiMdTable) : name === 'markdownItTexmath' ? (global.markdownItTexmath || global.texmath) : null); }
  function applyMathPlugin(md) { const plugin = markdownPluginExport(pluginGlobal('markdownItTexmath') || pluginGlobal('texmath')); if (!plugin) return false; try { md.use(plugin, { engine: global.katex, delimiters: ['dollars', 'brackets', 'beg_end'], katexOptions: { throwOnError: false, strict: false, trust: false, output: 'htmlAndMathml' } }); return true; } catch (err) { console.warn('[markdown] math plugin failed: markdown-it-texmath', err); return false; } }
  function hasCriticalMarkdownPlugins() { return !!(global.markdownit || global.markdownIt || global.MarkdownIt) && !!global.katex?.renderToString && !!pluginGlobal('markdownItTexmath') && !!pluginGlobal('markdownitMultimdTable'); }

  function createMarkdownEngine() {
    const MarkdownIt = global.markdownit || global.markdownIt || global.MarkdownIt;
    if (!MarkdownIt) return null;
    const md = MarkdownIt({
      html: true,
      breaks: true,
      linkify: true,
      typographer: false,
      highlight: createMarkdownHighlight(global.hljs),
    }).enable(['table', 'strikethrough']);
    md.validateLink = isSafeMarkdownLink;
    applyMathPlugin(md);
    const tablePlugin = markdownPluginExport(pluginGlobal('markdownitMultimdTable'));
    if (tablePlugin) { try { md.use(tablePlugin, { multiline: true, rowspan: true, headerless: false, multibody: true, autolabel: true }); } catch (err) { console.warn('[markdown] plugin failed: markdownitMultimdTable', err); } } else console.warn('[markdown] plugin unavailable: markdownitMultimdTable');
    [['markdownItTaskLists', { enabled: true, label: true, labelAfter: true }], ['markdownitEmoji'], ['markdownitFootnote'], ['markdownitDeflist'], ['markdownitAbbr'], ['markdownitMark'], ['markdownitSub'], ['markdownitSup']].forEach(([name, options]) => { const plugin = markdownPluginExport(pluginGlobal(name)); if (plugin) { try { md.use(plugin, options); } catch (err) { console.warn(`[markdown] plugin failed: ${name}`, err); } } else console.warn(`[markdown] plugin unavailable: ${name}`); });
    registerCompactEmphasisFix(md);
    installMarkdownEngineRules(md, {
      renderMermaidFence(content) {
        const lines = Math.max(6, String(content || '').split('\n').length);
        const reserved = Math.max(180, Math.min(560, 120 + lines * 18));
        return `<div class="mermaid-block markdown-mermaid-pending" data-mermaid-rendered="0" data-mermaid-reserved-height="${reserved}" style="--mermaid-reserved-height:${reserved}px"><pre><code class="language-mermaid">${escapeHtml(content)}</code></pre></div>`;
      },
    });
    return { md, render(markdown = '') { const escapeWebDocuments = getWebPreviewCore().escapeWebDocumentsForMarkdown; const safeMarkdown = typeof escapeWebDocuments === 'function' ? escapeWebDocuments(markdown) : markdown; const source = normalizeMarkdownSource(safeMarkdown); let html = ''; try { html = md.render(source); } catch (err) { console.warn('[markdown] render failed:', err); html = `<p>${escapeHtml(source).replace(/\n/g, '<br>')}</p>`; } return applyTaskListFallback(sanitizeHtml(applyTaskListFallback(html))); } };
  }

  let engine = null;
  let engineReady = false;
  function resetMarkdownEngine() { engine = null; engineReady = false; }
  function getMarkdownEngine() { const ready = hasCriticalMarkdownPlugins(); if (!engine || ready && !engineReady) { engine = createMarkdownEngine(); engineReady = ready; } return engine; }
  function renderMarkdown(markdown = '') { const current = getMarkdownEngine(); return current ? current.render(markdown) : `<p>${escapeHtml(markdown).replace(/\n/g, '<br>')}</p>`; }

  const api = Object.freeze({
    MERMAID_LANGS,
    escapeHtml,
    sanitizeHtml,
    normalizeBlockquoteFencedCodeContent,
    decodeHtmlEntities,
    highlightedTextMatchesSource,
    shouldHighlightCode,
    hasCriticalMarkdownPlugins,
    createMarkdownEngine,
    resetMarkdownEngine,
    getMarkdownEngine,
    renderMarkdown,
  });

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (global) global.ChatUIMarkdownBrowserEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
