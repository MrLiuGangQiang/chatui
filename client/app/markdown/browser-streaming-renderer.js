(function initChatUIMarkdownBrowserStreamingRenderer(global) {
  'use strict';

  const browserEngine = global.ChatUIMarkdownBrowserEngine || {};
  const browserEnhancer = global.ChatUIMarkdownBrowserEnhancer || {};
  const escapeHtml = browserEngine.escapeHtml || (value => String(value || '').replace(/[&<>"'`]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[ch])));
  const renderMarkdown = browserEngine.renderMarkdown || (markdown => `<p>${escapeHtml(markdown).replace(/\n/g, '<br>')}</p>`);
  const enhanceRenderedMarkdown = browserEnhancer.enhanceRenderedMarkdown || (() => Promise.resolve([]));
  const shouldHighlightCode = browserEngine.shouldHighlightCode || ((source = '', { auto = false } = {}) => {
    const length = String(source || '').length;
    return length > 0 && length <= (auto ? 6000 : 12000);
  });
  const TPX = global.ChatUIApp?.imageStore?.TRANSPARENT_PIXEL || 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

  function shouldDeferStreamingResourceUrl(url = '') { const value = String(url || '').trim(); return !!value && !value.startsWith('data:') && !value.startsWith('blob:') && !value.startsWith('#') && value !== TPX && value !== 'about:blank'; }
  const STREAMING_RESOURCE_ATTRS = Object.freeze([
    ['img[src]', 'src', TPX],
    ['img[srcset]', 'srcset', ''],
    ['source[src]', 'src', ''],
    ['source[srcset]', 'srcset', ''],
    ['video[src]', 'src', ''],
    ['audio[src]', 'src', ''],
    ['iframe[src]', 'src', 'about:blank'],
    ['embed[src]', 'src', ''],
    ['object[data]', 'data', ''],
    ['track[src]', 'src', ''],
  ]);
  const RESOURCE_ATTRS = STREAMING_RESOURCE_ATTRS;
  const markdownResourceObjectUrlCache = new Map();
  const markdownResourceInFlight = new Map();
  // Blob object URLs keep their underlying blobs alive until the page unloads.
  // Bound the cache and revoke evicted entries so a long session with many
  // unique Markdown resources cannot grow browser memory without limit.
  const MARKDOWN_RESOURCE_CACHE_MAX = 200;
  function rememberCachedResourceUrl(key = '', value = '') {
    if (markdownResourceObjectUrlCache.size >= MARKDOWN_RESOURCE_CACHE_MAX) {
      const oldestKey = markdownResourceObjectUrlCache.keys().next().value;
      const oldestValue = markdownResourceObjectUrlCache.get(oldestKey);
      if (String(oldestValue || '').startsWith('blob:')) {
        try { globalThis.URL?.revokeObjectURL?.(oldestValue); } catch {}
      }
      markdownResourceObjectUrlCache.delete(oldestKey);
    }
    markdownResourceObjectUrlCache.set(key, value);
  }
  function clearMarkdownResourceCache() {
    for (const value of markdownResourceObjectUrlCache.values()) {
      if (String(value || '').startsWith('blob:')) {
        try { globalThis.URL?.revokeObjectURL?.(value); } catch {}
      }
    }
    markdownResourceObjectUrlCache.clear();
    markdownResourceInFlight.clear();
  }
  function markdownResourceCacheStats() {
    return Object.freeze({ size: markdownResourceObjectUrlCache.size, inFlight: markdownResourceInFlight.size, max: MARKDOWN_RESOURCE_CACHE_MAX });
  }
  function dataAttrFor(prefix, attr) { return 'data-' + prefix + '-' + attr; }
  function canCacheResourceUrl(url = '') { const value = String(url || '').trim(); return /^https?:\/\//i.test(value) || value.startsWith('/.') || value.startsWith('/') || value.startsWith('./') || value.startsWith('../'); }
  function documentBaseUrl() { return globalThis.document?.baseURI || globalThis.location?.href || 'http://localhost/'; }
  function resolveResourceUrl(url = '') { try { return new URL(String(url || ''), documentBaseUrl()).href; } catch { return String(url || ''); } }
  function isSameOriginResourceUrl(url = '') { try { return new URL(String(url || ''), documentBaseUrl()).origin === globalThis.location?.origin; } catch { return false; } }
  function fetchCachedResourceUrl(url = '') {
    const key = resolveResourceUrl(url);
    if (!canCacheResourceUrl(url)) return Promise.resolve(url);
    if (!isSameOriginResourceUrl(url)) { rememberCachedResourceUrl(key, url); return Promise.resolve(url); }
    if (markdownResourceObjectUrlCache.has(key)) return Promise.resolve(markdownResourceObjectUrlCache.get(key));
    if (markdownResourceInFlight.has(key)) return markdownResourceInFlight.get(key);
    const promise = globalThis.fetch(key, { cache: 'force-cache' }).then(res => {
      if (!res.ok) throw new Error('resource fetch failed: ' + res.status);
      return res.blob();
    }).then(blob => {
      const objectUrl = globalThis.URL?.createObjectURL ? globalThis.URL.createObjectURL(blob) : key;
      rememberCachedResourceUrl(key, objectUrl);
      markdownResourceInFlight.delete(key);
      return objectUrl;
    }).catch(() => {
      markdownResourceInFlight.delete(key);
      rememberCachedResourceUrl(key, url);
      return url;
    });
    markdownResourceInFlight.set(key, promise);
    return promise;
  }
  function deferResources(root, prefix = 'stream', flag = 'data-stream-resource-deferred') {
    for (const [selector, attr, placeholder] of RESOURCE_ATTRS) root?.querySelectorAll?.(selector).forEach(node => {
      const value = node.getAttribute(attr) || '';
      if (!shouldDeferStreamingResourceUrl(value)) return;
      const dataAttr = dataAttrFor(prefix, attr);
      if (!node.getAttribute(dataAttr)) node.setAttribute(dataAttr, value);
      if (!node.getAttribute('data-original-' + attr)) node.setAttribute('data-original-' + attr, value);
      if (placeholder) node.setAttribute(attr, placeholder); else node.removeAttribute(attr);
      node.setAttribute(flag, '1');
    });
    return root;
  }
  function restoreResources(root, prefix = 'stream', flag = 'data-stream-resource-deferred', options = {}) {
    const useBlobCache = options.blobCache === true;
    for (const [, attr] of RESOURCE_ATTRS) root?.querySelectorAll?.('[' + dataAttrFor(prefix, attr) + ']').forEach(node => {
      const dataAttr = dataAttrFor(prefix, attr);
      const value = node.getAttribute(dataAttr) || '';
      if (!value) return;
      const finish = restored => {
        if (!node.isConnected && options.requireConnected !== false) return;
        if (!restored) return;
        node.setAttribute(attr, restored);
        node.removeAttribute(dataAttr);
        node.removeAttribute(flag);
      };
      if (useBlobCache && (attr === 'src' || attr === 'data')) fetchCachedResourceUrl(value).then(finish);
      else finish(value);
    });
    return root;
  }
  function deferStreamingResources(root) { return deferResources(root, 'stream', 'data-stream-resource-deferred'); }
  function restoreStreamingResources(root, options = {}) { return restoreResources(root, 'stream', 'data-stream-resource-deferred', { once: false, ...options }); }
  function deferMarkdownResources(root) { return deferResources(root, 'markdown-resource', 'data-markdown-resource-deferred'); }
  function restoreMarkdownResources(root, options = {}) { return restoreResources(root, 'markdown-resource', 'data-markdown-resource-deferred', { blobCache: true, ...options }); }
  function gateMarkdownResourceHtml(html = '') {
    if (typeof document === 'undefined') return String(html || '');
    const tpl = document.createElement('template');
    tpl.innerHTML = String(html || '');
    deferMarkdownResources(tpl.content);
    return tpl.innerHTML;
  }


  const STREAMING_TAIL_SCAN_LIMIT = 65536;
  // An unclosed code fence, table, or paragraph can otherwise make the live
  // preview retain and rescan the entire response on every stream update.
  // The canonical final pass always receives the complete raw source.
  const STREAMING_TAIL_PREVIEW_LIMIT = 65536;
  const STREAMING_TABLE_RENDER_INTERVAL_MS = 80;
  const STREAMING_TABLE_ALIGNMENT_CLASSES = Object.freeze(['md-align-left', 'md-align-center', 'md-align-right']);
  function boundedStreamingScanTail(text = '') {
    const value = String(text || '');
    return value.length > STREAMING_TAIL_SCAN_LIMIT ? value.slice(-STREAMING_TAIL_SCAN_LIMIT) : value;
  }
  function boundedStreamingPreviewTail(text = '') {
    const value = String(text || '');
    if (value.length <= STREAMING_TAIL_PREVIEW_LIMIT) return value;
    return `\n… (流式预览仅显示最后 ${Math.floor(STREAMING_TAIL_PREVIEW_LIMIT / 1024)} KB，完成后将显示全文) …\n${value.slice(-STREAMING_TAIL_PREVIEW_LIMIT)}`;
  }

  function hasConservativeInlineMathTail(text = '') { const src = String(text || '').replace(/\r\n?/g, '\n'); const tail = src.slice(Math.max(0, src.lastIndexOf('\n') + 1)); let escaped = false; for (let i = 0; i < tail.length; i += 1) { const ch = tail[i]; if (escaped) { escaped = false; continue; } if (ch === '\\') { escaped = true; continue; } if (ch === '$' && tail[i + 1] !== '$' && tail[i - 1] !== '$') return true; } return false; }
  function splitLines(src) { const lines = []; let start = 0; for (let i = 0; i < src.length; i += 1) if (src[i] === '\n') { lines.push({ text: src.slice(start, i), start, end: i + 1, hasNl: true }); start = i + 1; } if (start < src.length) lines.push({ text: src.slice(start), start, end: src.length, hasNl: false }); return lines; }
  function fenceOfLine(line = '') { return String(line || '').match(/^\s{0,3}(`{3,}|~{3,})(.*)$/) || String(line || '').match(/^\s{0,3}>\s?(`{3,}|~{3,})(.*)$/); }

  function activeStreamingFence(text = '') {
    const src = String(text || '').replace(/\r\n?/g, '\n');
    let active = null;
    for (const item of splitLines(src)) {
      const fence = fenceOfLine(item.text);
      if (!fence) continue;
      const marker = fence[1], ch = marker[0], info = String(fence[2] || '').trim();
      if (active) {
        if (ch === active.fenceChar && marker.length >= active.fenceLen && !info) active = null;
        continue;
      }
      if (!item.hasNl) continue;
      active = {
        openingStart: item.start,
        contentStart: item.end,
        fenceChar: ch,
        fenceLen: marker.length,
        info,
      };
    }
    if (!active) return null;
    const language = active.info.split(/\s+/)[0].replace(/^\{\.?/, '').replace(/^\./, '').replace(/\}$/, '').slice(0, 48);
    return {
      ...active,
      language,
      prefix: src.slice(0, active.openingStart),
      code: src.slice(active.contentStart),
    };
  }
  function detailsTagDelta(line = '') {
    const source = String(line || '');
    return (source.match(/<details(?:\s|>|$)/gi) || []).length - (source.match(/<\/details\s*>/gi) || []).length;
  }
  function isDetailsContainerOpen(line = '') { return /^\s*:::\s*(?:details|detail|fold|collapse|collapsible)\b/i.test(String(line || '')); }
  function isDetailsContainerClose(line = '') { return /^\s*:::\s*$/.test(String(line || '')); }
  function readableStreamingText(text = '') {
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    return lines.map(line => {
      let value = line;
      const trimmed = value.trim();
      if (!trimmed) return '';
      if (/^\s{0,3}(?:`{3,}|~{3,}).*$/.test(value)) return '';
      if (/^\s{0,3}(?:`{1,2}|~{1,2})(?:[a-z0-9_+#.-]*)?\s*$/i.test(value)) return '';
      if (/^\s{0,3}(?:(?:-\s*)+|(?:\*\s*)+|(?:_\s*)+)\s*$/.test(value)) return '';
      const detailsContainer = value.match(/^\s*:::\s*(?:details|detail|fold|collapse|collapsible)\b\s*(.*)$/i);
      if (detailsContainer) return detailsContainer[1] || '';
      if (/^\s*:::\s*$/.test(value) || /^\s*:{2,}\s*[a-z-]*\s*$/i.test(value)) return '';
      value = value
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<!--[\s\S]*$/g, '')
        .replace(/<\/?[a-z][^>]*>/gi, '')
        .replace(/<\/?[a-z][^>]*$/gi, '')
        .replace(/<\/?[a-z]*$/gi, '')
        .replace(/^(\s*)#{1,6}(?:\s+|$)/, '$1')
        .replace(/^\s*(?:>\s*)+/, '')
        .replace(/^(\s*)[-*+]\s+\[([ xX])\]\s+/, (_all, indent, checked) => `${indent}${/x/i.test(checked) ? '☑' : '☐'} `)
        .replace(/^(\s*)[-*+]\s+/, '$1• ')
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_all, label) => label ? `图片：${label}` : '图片')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/!\[([^\]]*)\]\([^)]*$/g, (_all, label) => label ? `图片：${label}` : '图片')
        .replace(/\[([^\]]+)\]\([^)]*$/g, '$1')
        .replace(/!\[([^\]]*)$/g, (_all, label) => label ? `图片：${label}` : '图片')
        .replace(/(^|[\s(])\[([^\]]*)$/g, '$1$2')
        .replace(/(`+)([^`]*?)\1/g, '$2')
        .replace(/(\*\*|__|~~)(\S(?:.*?\S)?)\1/g, '$2')
        .replace(/([*_])(\S(?:.*?\S)?)\1/g, '$2')
        .replace(/(^|[\s([{>])(?:\*{1,3}|_{1,2}|~{2,}|`+)(?=\S)/g, '$1')
        .replace(/(\S)(?:\*{1,3}|_{2,}|~{2,}|`+)(?=$|[\s)\]}.,!?;:])/g, '$1')
        .replace(/\\([\\`*_[\]{}()#+\-.!>|~])/g, '$1');
      return value;
    }).join('\n');
  }
  function isMarkdownTableRow(line = '') { const value = String(line || '').trim(); return /^\|.*\|$/.test(value) || /\S\s*\|\s*\S/.test(value); }
  function isMarkdownTableDivider(line = '') { return /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(String(line || '').trim()); }
  function isMarkdownTableDividerCandidate(line = '') { const value = String(line || '').trim(); return /[-:]/.test(value) && /^\|?\s*:?-{1,}:?(?:\s*\|\s*:?-{0,}:?)*\s*\|?$/.test(value); }
  function isEscapedTableCharacter(value = '', index = 0) { let slashCount = 0; for (let cursor = index - 1; cursor >= 0 && value[cursor] === '\\'; cursor -= 1) slashCount += 1; return slashCount % 2 === 1; }
  function tableCells(line = '') {
    const source = String(line || '').trim();
    let start = source.startsWith('|') ? 1 : 0;
    let end = source.length;
    if (end > start && source.endsWith('|') && !isEscapedTableCharacter(source, end - 1)) end -= 1;
    const cells = [];
    let cell = '';
    for (let index = start; index < end; index += 1) {
      const character = source[index];
      const next = source[index + 1];
      if (character === '\\' && (next === '|' || next === '\\')) { cell += next; index += 1; continue; }
      if (character === '|') { cells.push(cell.trim()); cell = ''; continue; }
      cell += character;
    }
    cells.push(cell.trim());
    return cells;
  }
  function tableAlignments(line = '') { return tableCells(line).map(value => /^:\s*-{3,}\s*:$/.test(value) ? 'center' : /^:\s*-{3,}\s*$/.test(value) ? 'left' : /^-{3,}\s*:$/.test(value) ? 'right' : 'left'); }
  function activeTableBlockStart(text = '') {
    const src = String(text || '').replace(/\r\n?/g, '\n');
    if (!src || /\n\s*\n$/.test(src)) return -1;
    const beforeTailEnd = src.endsWith('\n') ? src.length - 1 : src.length;
    const blockBreak = src.lastIndexOf('\n\n', Math.max(0, beforeTailEnd - 1));
    const start = blockBreak >= 0 ? blockBreak + 2 : 0;
    let first = '', second = '', count = 0;
    for (let offset = start; offset < src.length;) {
      const nl = src.indexOf('\n', offset);
      const end = nl >= 0 ? nl : src.length;
      const line = src.slice(offset, end);
      if (line.trim()) {
        count += 1;
        if (count === 1) first = line;
        else if (count === 2) { second = line; break; }
      }
      if (nl < 0) break;
      offset = nl + 1;
    }
    if (!count) return -1;
    if (count === 1) return isMarkdownTableRow(first) ? start : -1;
    return isMarkdownTableRow(first) && (isMarkdownTableDivider(second) || isMarkdownTableDividerCandidate(second)) ? start : -1;
  }
  function isSelfTerminatingMarkdownLine(line = '') {
    const value = String(line || '');
    return /^\s{0,3}#{1,6}(?:[ \t]+|$)/.test(value)
      || /^\s{0,3}>\s?#{1,6}(?:[ \t]+|$)/.test(value);
  }
  function findStableBoundary(text = '') {
    const src = String(text || '').replace(/\r\n?/g, '\n');
    if (!src) return 0;
    const lines = splitLines(src);
    let stable = 0;
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;
    let inMath = false;
    let detailsDepth = 0;
    let detailsContainerDepth = 0;
    const blank = line => /^\s*$/.test(line);
    const mathFence = line => /^\s*\$\$\s*$/.test(line);
    for (const item of lines) {
      const line = item.text;
      const complete = item.hasNl;
      const fence = fenceOfLine(line);
      if (!inMath && fence) {
        const marker = fence[1];
        const ch = marker[0];
        const info = String(fence[2] || '').trim();
        if (inFence) {
          if (ch === fenceChar && marker.length >= fenceLen && !info) {
            inFence = false;
            fenceChar = '';
            fenceLen = 0;
            if (!detailsDepth && !detailsContainerDepth) stable = item.end;
          }
        } else {
          inFence = true;
          fenceChar = ch;
          fenceLen = marker.length;
        }
        continue;
      }
      if (inFence) continue;
      if (mathFence(line)) {
        inMath = !inMath;
        if (!inMath && complete && !detailsDepth && !detailsContainerDepth) stable = item.end;
        continue;
      }
      if (inMath) continue;
      if (isDetailsContainerOpen(line)) {
        detailsContainerDepth += 1;
        continue;
      }
      if (detailsContainerDepth > 0 && isDetailsContainerClose(line)) {
        detailsContainerDepth -= 1;
        if (!detailsDepth && !detailsContainerDepth && complete) stable = item.end;
        continue;
      }
      const previousDetailsDepth = detailsDepth;
      detailsDepth = Math.max(0, detailsDepth + detailsTagDelta(line));
      if (previousDetailsDepth > 0 && !detailsDepth && !detailsContainerDepth && complete) stable = item.end;
      if (complete
        && !detailsDepth
        && !detailsContainerDepth
        && (blank(line) || isSelfTerminatingMarkdownLine(line))
        && !hasConservativeInlineMathTail(line)) {
        stable = item.end;
      }
    }
    if (hasConservativeInlineMathTail(src)) {
      stable = Math.min(stable, Math.max(0, src.lastIndexOf('\n', src.length - 2) + 1));
    }
    const tableStart = activeTableBlockStart(src);
    if (tableStart >= 0) stable = Math.min(stable, tableStart);
    return Math.max(0, Math.min(stable, src.length));
  }
  function splitStableTail(text = '') { const src = String(text || '').replace(/\r\n?/g, '\n'); const index = findStableBoundary(src); return { stable: src.slice(0, index), tail: src.slice(index), index }; }
  const STREAM_BOUNDARY_ATTR = 'data-markdown-stream-boundary';
  function isStreamBoundary(node) {
    return node?.nodeType === 1 && node.hasAttribute?.(STREAM_BOUNDARY_ATTR);
  }
  function streamBoundaryFor(container) {
    for (const child of container?.childNodes || []) {
      if (isStreamBoundary(child)) return child;
    }
    return null;
  }
  function removeStreamTextChildren(container) {
    if (!container) return;
    [...container.childNodes].forEach(child => {
      if (!isStreamBoundary(child)) child.remove?.();
    });
  }
  function insertAtStreamEnd(container, node) {
    if (!container || !node) return node;
    const boundary = streamBoundaryFor(container);
    if (node.parentNode === container) {
      if (boundary && node.nextSibling === boundary) return node;
      if (!boundary && node === container.lastChild) return node;
    }
    if (boundary) container.insertBefore(node, boundary);
    else container.appendChild(node);
    return node;
  }
  function markCanonicalBlock(node) {
    if (node?.nodeType === 1 && !node.__chatuiCanonicalBlock) {
      try { node.__chatuiCanonicalBlock = node.outerHTML; } catch {}
    }
    return node;
  }
  function markCanonicalNodes(nodes = []) {
    nodes.forEach(markCanonicalBlock);
    return nodes;
  }
  function canonicalBlockSignature(node) {
    if (!node) return '';
    if (node.nodeType === 3) return '#text:' + (node.nodeValue || '');
    if (node.nodeType !== 1) return '#node:' + node.nodeType;
    if (typeof node.__chatuiCanonicalBlock === 'string') return node.__chatuiCanonicalBlock;
    if (node.matches?.('.code-block')) {
      const pre = node.querySelector?.(':scope > pre');
      if (typeof pre?.__chatuiCanonicalBlock === 'string') return pre.__chatuiCanonicalBlock;
    }
    if (node.matches?.('.table-wrap')) {
      const table = node.querySelector?.(':scope > table');
      if (typeof table?.__chatuiCanonicalBlock === 'string') return table.__chatuiCanonicalBlock;
    }
    return node.outerHTML || '';
  }
  function lcsMatches(currentSignatures = [], canonicalSignatures = []) {
    const n = currentSignatures.length;
    const m = canonicalSignatures.length;
    const canonicalToCurrent = new Map();
    const matchedCurrent = new Set();
    if (!n || !m) return { canonicalToCurrent, matchedCurrent };
    if (n * m > 250000) {
      const bySignature = new Map();
      currentSignatures.forEach((signature, index) => {
        if (!bySignature.has(signature)) bySignature.set(signature, []);
        bySignature.get(signature).push(index);
      });
      const cursor = new Map();
      canonicalSignatures.forEach((signature, canonicalIndex) => {
        const list = bySignature.get(signature);
        if (!list) return;
        const used = cursor.get(signature) || 0;
        if (used >= list.length) return;
        const currentIndex = list[used];
        cursor.set(signature, used + 1);
        canonicalToCurrent.set(canonicalIndex, currentIndex);
        matchedCurrent.add(currentIndex);
      });
      return { canonicalToCurrent, matchedCurrent };
    }
    const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i][j] = currentSignatures[i] === canonicalSignatures[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (currentSignatures[i] === canonicalSignatures[j]) {
        canonicalToCurrent.set(j, i);
        matchedCurrent.add(i);
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) i += 1;
      else j += 1;
    }
    return { canonicalToCurrent, matchedCurrent };
  }
  function reconcileCanonicalBlocks(container, canonicalHtml = '') {
    if (!container) return { replacedBlocks: 0, preservedBlocks: 0, movedBlocks: 0 };
    const template = document.createElement('template');
    template.innerHTML = String(canonicalHtml || '');
    const canonicalItems = [...template.content.childNodes];
    markCanonicalNodes(canonicalItems);
    const currentItems = [...container.childNodes].filter(node => !isStreamBoundary(node));
    const currentSignatures = currentItems.map(canonicalBlockSignature);
    const canonicalSignatures = canonicalItems.map(canonicalBlockSignature);
    if (currentSignatures.length === canonicalSignatures.length
      && currentSignatures.every((signature, index) => signature === canonicalSignatures[index])) {
      return { replacedBlocks: 0, preservedBlocks: currentItems.length, movedBlocks: 0 };
    }
    let start = 0;
    const prefixLimit = Math.min(currentItems.length, canonicalItems.length);
    while (start < prefixLimit && currentSignatures[start] === canonicalSignatures[start]) start += 1;
    let currentEnd = currentItems.length;
    let canonicalEnd = canonicalItems.length;
    while (currentEnd > start
      && canonicalEnd > start
      && currentSignatures[currentEnd - 1] === canonicalSignatures[canonicalEnd - 1]) {
      currentEnd -= 1;
      canonicalEnd -= 1;
    }
    const currentMiddle = currentItems.slice(start, currentEnd);
    const canonicalMiddle = canonicalItems.slice(start, canonicalEnd);
    const middleDiff = lcsMatches(
      currentSignatures.slice(start, currentEnd),
      canonicalSignatures.slice(start, canonicalEnd)
    );
    const targetMiddle = canonicalMiddle.map((node, canonicalIndex) => {
      if (middleDiff.canonicalToCurrent.has(canonicalIndex)) {
        return currentMiddle[middleDiff.canonicalToCurrent.get(canonicalIndex)];
      }
      return node;
    });
    currentMiddle.forEach((node, index) => {
      if (!middleDiff.matchedCurrent.has(index)) node.remove?.();
    });
    const suffixFirst = currentEnd < currentItems.length
      ? currentItems[currentEnd]
      : streamBoundaryFor(container);
    let next = suffixFirst;
    for (let index = targetMiddle.length - 1; index >= 0; index -= 1) {
      const node = targetMiddle[index];
      if (node.parentNode === container && node.nextSibling === next) {
        next = node;
        continue;
      }
      container.insertBefore(node, next);
      next = node;
    }
    const boundary = streamBoundaryFor(container);
    if (boundary && container.lastChild !== boundary) container.appendChild(boundary);
    return {
      replacedBlocks: canonicalMiddle.filter((_, index) => !middleDiff.canonicalToCurrent.has(index)).length,
      preservedBlocks: currentItems.length - currentMiddle.length + middleDiff.matchedCurrent.size,
      movedBlocks: middleDiff.matchedCurrent.size,
    };
  }

  function createStreamingRenderer({
    renderMarkdown: render = renderMarkdown,
    enhance = enhanceRenderedMarkdown,
    highlighter = global.hljs,
    setTimer = global.setTimeout?.bind?.(global) || setTimeout,
    clearTimer = global.clearTimeout?.bind?.(global) || clearTimeout,
    highlightIntervalMs = 180,
    onLayoutChange = null,
  } = {}) {
    let raw = '', consumed = 0, tailText = '', closed = false;
    let scanOffset = 0, scanStable = 0, scanInFence = false, scanFenceChar = '', scanFenceLen = 0, scanInMath = false, scanDetailsDepth = 0, scanDetailsContainerDepth = 0;
    let tailNode = null, tailTextNode = null;
    let streamingCodeNode = null, streamingCodeElement = null, streamingCodeAppendTextNode = null, streamingCodeRaw = '', streamingCodeKey = '';
    let streamingHighlightTimer = null;
    let streamingTableNode = null, streamingTableRaw = '', streamingTableSource = '', streamingTableProcessedOffset = 0, streamingTableTimer = null, streamingTableLastRenderAt = 0, streamingTableHeaderSource = '', streamingTableDividerSource = '', streamingTableHeaderRow = null, streamingTableHeaderSignature = '', streamingTableBody = null, streamingTableRows = [], streamingTableRowSignatures = [], streamingTableDraftKind = '', streamingTableDraftLine = '', streamingTableDraftRow = null;
    const htmlToFrag = (html, options = {}) => { const tpl = document.createElement('template'); tpl.innerHTML = String(html || ''); if (options.deferResources) deferStreamingResources(tpl.content); return tpl.content; };
    const insertRendered = (target, html, before, options = {}) => {
      const frag = htmlToFrag(html, options);
      const nodes = [...frag.childNodes];
      markCanonicalNodes(nodes);
      const anchor = before === undefined ? streamBoundaryFor(target) : before;
      target.insertBefore(frag, anchor);
      return nodes;
    };
    const fragmentRootFor = nodes => ({ querySelectorAll: selector => nodes.flatMap(node => node.nodeType === 1 ? [node, ...node.querySelectorAll(selector)] : []).filter(node => node.matches?.(selector)) });
    const wrapCompletedStreamingCodeBlocks = root => {
      root?.querySelectorAll?.('pre').forEach(pre => {
        const existing = pre.closest?.('.code-block');
        if (existing) {
          if (!existing.__chatuiCanonicalBlock && pre.__chatuiCanonicalBlock) {
            existing.__chatuiCanonicalBlock = pre.__chatuiCanonicalBlock;
          }
          return;
        }
        const wrap = (pre.ownerDocument || document).createElement('div');
        wrap.className = 'code-block';
        if (pre.__chatuiCanonicalBlock) wrap.__chatuiCanonicalBlock = pre.__chatuiCanonicalBlock;
        pre.replaceWith(wrap);
        wrap.appendChild(pre);
      });
      return root;
    };
    const prepareCompletedCodeBlocks = root => {
      wrapCompletedStreamingCodeBlocks(root);
      root?.querySelectorAll?.('pre').forEach(pre => {
        try {
          const wrap = pre.closest?.('.code-block');
          // Still inside the live render session, so a collapsed block keeps its
          // newest line visible. A later canonical re-render (refresh, session
          // switch) goes through the static enhancer path and shows the head.
          enhanceCodeExpansion(wrap, pre.querySelector('code') || pre);
        } catch {}
      });
      return root;
    };
    const notifyLayoutChange = change => {
      try { onLayoutChange?.(change || {}); } catch {}
    };
    const enhanceCodeExpansion = (wrap, code) => {
      try {
        global.ChatUIMarkdownEnhancer?.enhanceCodeExpansion?.(wrap, code, {
          // This pass runs inside a live render session: a collapsed block keeps
          // its newest line visible until the message is re-rendered from
          // canonical history, which starts at the head of the block.
          reason: 'streaming',
          onLayoutChange: change => notifyLayoutChange(change),
        });
      } catch {}
    };
    const removeTailNode = () => {
      try { tailNode?.remove?.(); } catch {}
      tailNode = null;
      tailTextNode = null;
    };
    const clearStreamingHighlightTimer = () => {
      if (streamingHighlightTimer == null) return;
      try { clearTimer(streamingHighlightTimer); } catch {}
      streamingHighlightTimer = null;
    };
    const removeStreamingCodeNode = () => {
      clearStreamingHighlightTimer();
      try { streamingCodeNode?.remove?.(); } catch {}
      streamingCodeNode = null;
      streamingCodeElement = null;
      streamingCodeAppendTextNode = null;
      streamingCodeRaw = '';
      streamingCodeKey = '';
    };
    const removeStreamingTableNode = () => {
      if (streamingTableTimer != null) { clearTimer(streamingTableTimer); streamingTableTimer = null; }
      try { streamingTableNode?.remove?.(); } catch {}
      streamingTableNode = null;
      streamingTableRaw = '';
      streamingTableSource = '';
      streamingTableProcessedOffset = 0;
      streamingTableLastRenderAt = 0;
      streamingTableHeaderSource = '';
      streamingTableDividerSource = '';
      streamingTableHeaderRow = null;
      streamingTableHeaderSignature = '';
      streamingTableBody = null;
      streamingTableRows = [];
      streamingTableRowSignatures = [];
      streamingTableDraftKind = '';
      streamingTableDraftLine = '';
      streamingTableDraftRow = null;
    };
    const ensureTailNode = container => {
      if (!container?.appendChild) return null;
      if (tailNode?.parentNode === container) return tailNode;
      removeTailNode();
      const doc = container.ownerDocument || document;
      tailNode = doc.createElement('span');
      tailNode.className = 'markdown-stream-tail';
      tailNode.style.whiteSpace = 'pre-wrap';
      tailNode.setAttribute('data-markdown-streaming-tail', '1');
      tailNode.setAttribute('aria-live', 'polite');
      tailTextNode = doc.createTextNode('');
      tailNode.appendChild(tailTextNode);
      insertAtStreamEnd(container, tailNode);
      return tailNode;
    };
    const syncPlainTailNode = (container, text = '') => {
      const next = readableStreamingText(text);
      if (!next) return removeTailNode();
      const node = ensureTailNode(container);
      if (!node || !tailTextNode) return;
      const current = tailTextNode.nodeValue || '';
      if (current !== next) {
        if (next.startsWith(current) && typeof tailTextNode.appendData === 'function') tailTextNode.appendData(next.slice(current.length));
        else tailTextNode.nodeValue = next;
      }
      insertAtStreamEnd(container, node);
    };
    const ensureStreamingCodeNode = (container, fence) => {
      if (!container?.appendChild) return null;
      const key = `${fence.fenceChar}:${fence.fenceLen}:${fence.language}`;
      if (streamingCodeNode?.parentNode === container && streamingCodeKey === key) return streamingCodeNode;
      removeStreamingCodeNode();
      const doc = container.ownerDocument || document;
      const block = doc.createElement('div');
      block.className = 'code-block streaming-code-block';
      block.setAttribute('data-markdown-streaming-code', '1');
      block.setAttribute('aria-busy', 'true');
      const label = doc.createElement('span');
      label.className = 'code-lang streaming-code-lang';
      label.textContent = fence.language ? `${fence.language} · 输出中` : '代码 · 输出中';
      const pre = doc.createElement('pre');
      const code = doc.createElement('code');
      const safeLanguage = /^[a-z0-9_+#.-]+$/i.test(fence.language) ? fence.language : '';
      if (safeLanguage) code.className = `language-${safeLanguage}`;
      code.dataset.streamingCodeLanguage = safeLanguage;
      streamingCodeAppendTextNode = doc.createTextNode('');
      code.appendChild(streamingCodeAppendTextNode);
      pre.appendChild(code);
      block.append(label, pre);
      streamingCodeNode = block;
      streamingCodeElement = code;
      streamingCodeRaw = '';
      streamingCodeKey = key;
      insertAtStreamEnd(container, block);
      return block;
    };
    const highlightedCodeFragment = (code, html, source) => {
      const doc = code?.ownerDocument || document;
      const tpl = doc.createElement('template');
      tpl.innerHTML = String(html || '');
      if (tpl.content.textContent !== source) return null;
      const elements = [...tpl.content.querySelectorAll('*')];
      const unsafe = elements.some(element => element.tagName !== 'SPAN' || [...element.attributes].some(attribute => attribute.name !== 'class'));
      return unsafe ? null : tpl.content;
    };
    const highlightStreamingCodeNow = () => {
      streamingHighlightTimer = null;
      const code = streamingCodeElement;
      const source = streamingCodeRaw;
      if (!code?.isConnected || !source || !highlighter) return false;
      const language = code.dataset.streamingCodeLanguage || '';
      let result = null;
      try {
        if (language && highlighter.getLanguage?.(language) && shouldHighlightCode(source)) result = highlighter.highlight(source, { language, ignoreIllegals: true });
        else if (typeof highlighter.highlightAuto === 'function' && shouldHighlightCode(source, { auto: true })) result = highlighter.highlightAuto(source);
      } catch (err) {
        console.warn('[markdown] streaming code highlight failed:', err);
        return false;
      }
      if (!result?.value) return false;
      const fragment = highlightedCodeFragment(code, result.value, source);
      if (!fragment) return false;
      const pre = code.parentElement;
      const scrollTop = pre?.scrollTop || 0;
      const scrollLeft = pre?.scrollLeft || 0;
      code.replaceChildren(fragment);
      code.classList.add('hljs');
      code.dataset.streamingHighlighted = '1';
      streamingCodeAppendTextNode = null;
      if (pre) {
        const collapsed = code.closest?.('.code-block')?.classList.contains('code-block-collapsed');
        // A collapsed live preview is a tail window: async highlighting must
        // keep its newest line visible even if the browser briefly reports an
        // outdated scrollHeight while replacing the highlighted fragment.
        pre.scrollTop = collapsed ? pre.scrollHeight : scrollTop;
        pre.scrollLeft = scrollLeft;
      }
      notifyLayoutChange({ reason: 'code-highlight' });
      return true;
    };
    const scheduleStreamingCodeHighlight = () => {
      if (!highlighter || !streamingCodeElement || streamingHighlightTimer != null) return;
      const delay = Math.max(80, Number(highlightIntervalMs) || 180);
      streamingHighlightTimer = setTimer(highlightStreamingCodeNow, delay);
    };
    const syncStreamingCodeNode = (container, fence) => {
      const node = ensureStreamingCodeNode(container, fence);
      const code = streamingCodeElement;
      if (!node || !code) return;
      const next = String(fence.code || '');
      const current = streamingCodeRaw;
      if (current !== next) {
        if (next.startsWith(current)) {
          const delta = next.slice(current.length);
          if (delta) {
            if (!streamingCodeAppendTextNode?.parentNode) {
              streamingCodeAppendTextNode = code.ownerDocument.createTextNode('');
              code.appendChild(streamingCodeAppendTextNode);
            }
            streamingCodeAppendTextNode.appendData(delta);
          }
        } else {
          code.textContent = next;
          streamingCodeAppendTextNode = code.firstChild || code.appendChild(code.ownerDocument.createTextNode(''));
          code.classList.remove('hljs');
          delete code.dataset.streamingHighlighted;
        }
        streamingCodeRaw = next;
        scheduleStreamingCodeHighlight();
      }
      insertAtStreamEnd(container, node);
      enhanceCodeExpansion(node, code);
    };
    const patchTableRow = (row, values, cellName, alignments = []) => {
      const doc = row.ownerDocument || document;
      while (row.children.length > values.length) row.lastElementChild?.remove();
      values.forEach((value, index) => {
        let cell = row.children[index];
        if (!cell) { cell = doc.createElement(cellName); row.appendChild(cell); }
        if (cell.textContent !== value) cell.textContent = value;
        cell.classList.remove(...STREAMING_TABLE_ALIGNMENT_CLASSES);
        if (alignments[index]) cell.classList.add(`md-align-${alignments[index]}`);
        cell.removeAttribute('style');
      });
      return row;
    };
    const tableRowSignature = (values, alignments = []) => values.join('\u0001') + '\u0002' + alignments.join('\u0001');
    const setStreamingTableState = state => {
      if (!streamingTableNode) return;
      streamingTableNode.dataset.markdownStreamingTableState = state;
      streamingTableNode.setAttribute('aria-busy', state === 'candidate' ? 'true' : 'false');
    };
    const ensureStreamingPreviewTable = () => {
      if (!streamingTableNode) return null;
      const doc = streamingTableNode.ownerDocument || document;
      const table = streamingTableNode.querySelector(':scope > table') || doc.createElement('table');
      if (!table.parentNode) streamingTableNode.appendChild(table);
      return table;
    };
    const ensureStreamingPreviewHead = () => {
      const table = ensureStreamingPreviewTable();
      if (!table) return null;
      const head = table.tHead || table.createTHead();
      streamingTableHeaderRow = streamingTableHeaderRow?.parentNode === head ? streamingTableHeaderRow : head.insertRow();
      return streamingTableHeaderRow;
    };
    const ensureStreamingPreviewBody = () => {
      const table = ensureStreamingPreviewTable();
      if (!table) return null;
      streamingTableBody = streamingTableBody?.parentNode === table ? streamingTableBody : table.createTBody();
      return streamingTableBody;
    };
    const patchStreamingTableHeader = (source = '', alignments = []) => {
      const row = ensureStreamingPreviewHead();
      if (!row) return;
      const signature = tableRowSignature(tableCells(source), alignments);
      if (streamingTableHeaderSignature !== signature) { patchTableRow(row, tableCells(source), 'th', alignments); streamingTableHeaderSignature = signature; }
    };
    const clearStreamingTableDraft = ({ remove = false } = {}) => {
      if (remove) streamingTableDraftRow?.remove?.();
      streamingTableDraftKind = '';
      streamingTableDraftLine = '';
      streamingTableDraftRow = null;
    };
    const resetStreamingTableBlock = () => {
      streamingTableSource = '';
      streamingTableProcessedOffset = 0;
      streamingTableHeaderSource = '';
      streamingTableDividerSource = '';
      streamingTableHeaderRow = null;
      streamingTableHeaderSignature = '';
      streamingTableBody = null;
      streamingTableRows = [];
      streamingTableRowSignatures = [];
      clearStreamingTableDraft();
      streamingTableNode?.replaceChildren?.();
      setStreamingTableState('candidate');
    };
    const commitStreamingTableRow = line => {
      const alignments = tableAlignments(streamingTableDividerSource);
      let row = null;
      if (streamingTableDraftKind === 'row' && streamingTableDraftLine === line && streamingTableDraftRow?.parentNode) {
        row = streamingTableDraftRow;
        clearStreamingTableDraft();
      } else {
        clearStreamingTableDraft({ remove: true });
        row = ensureStreamingPreviewBody()?.insertRow();
      }
      if (!row) return;
      const values = tableCells(line), signature = tableRowSignature(values, alignments);
      patchTableRow(row, values, 'td', alignments);
      streamingTableRows.push(row);
      streamingTableRowSignatures.push(signature);
    };
    const commitStreamingTableLine = line => {
      if (!String(line || '').trim()) return;
      if (!streamingTableHeaderSource) {
        streamingTableHeaderSource = line;
        patchStreamingTableHeader(line);
        if (streamingTableDraftKind === 'header') clearStreamingTableDraft();
        return;
      }
      if (streamingTableDraftKind === 'divider' && isMarkdownTableDivider(line)) {
        streamingTableDividerSource = line;
        patchStreamingTableHeader(streamingTableHeaderSource, tableAlignments(line));
        setStreamingTableState('active');
        clearStreamingTableDraft();
        return;
      }
      if (!streamingTableDividerSource) {
        if (!isMarkdownTableDivider(line)) return;
        streamingTableDividerSource = line;
        patchStreamingTableHeader(streamingTableHeaderSource, tableAlignments(line));
        setStreamingTableState('active');
        if (streamingTableDraftKind === 'divider') clearStreamingTableDraft();
        return;
      }
      commitStreamingTableRow(line);
    };
    const patchStreamingTableDraft = line => {
      const value = String(line || '');
      if (!value.trim()) return clearStreamingTableDraft({ remove: true });
      if (!streamingTableHeaderSource) {
        patchStreamingTableHeader(value);
        streamingTableDraftKind = 'header';
        streamingTableDraftLine = value;
        return;
      }
      if (!streamingTableDividerSource || streamingTableDraftKind === 'divider') {
        if (!isMarkdownTableDivider(value)) return;
        patchStreamingTableHeader(streamingTableHeaderSource, tableAlignments(value));
        setStreamingTableState('active');
        streamingTableDraftKind = 'divider';
        streamingTableDraftLine = value;
        return;
      }
      const alignments = tableAlignments(streamingTableDividerSource), values = tableCells(value), signature = tableRowSignature(values, alignments);
      const body = ensureStreamingPreviewBody();
      if (!body) return;
      if (streamingTableDraftKind !== 'row' || !streamingTableDraftRow?.parentNode) streamingTableDraftRow = body.insertRow();
      if (streamingTableDraftLine !== value) patchTableRow(streamingTableDraftRow, values, 'td', alignments);
      streamingTableDraftKind = 'row';
      streamingTableDraftLine = value;
      streamingTableDraftRow.dataset.markdownStreamingTableSignature = signature;
    };
    const renderStreamingTableNow = () => {
      streamingTableTimer = null;
      const container = streamingTableNode?.parentNode;
      if (!container || !streamingTableNode) return;
      const source = streamingTableRaw.replace(/\r\n?/g, '\n');
      if (!source.startsWith(streamingTableSource)) resetStreamingTableBlock();
      while (streamingTableProcessedOffset < source.length) {
        const lineEnd = source.indexOf('\n', streamingTableProcessedOffset);
        if (lineEnd < 0) break;
        commitStreamingTableLine(source.slice(streamingTableProcessedOffset, lineEnd));
        streamingTableProcessedOffset = lineEnd + 1;
      }
      patchStreamingTableDraft(source.slice(streamingTableProcessedOffset));
      streamingTableSource = source;
      insertAtStreamEnd(container, streamingTableNode);
      streamingTableLastRenderAt = Date.now();
      notifyLayoutChange({ reason: 'streaming-table' });
    };
    const queueStreamingTableRender = (immediate = false) => {
      if (immediate) {
        if (streamingTableTimer != null) { clearTimer(streamingTableTimer); streamingTableTimer = null; }
        return renderStreamingTableNow();
      }
      if (streamingTableTimer != null) return;
      const wait = Math.max(0, STREAMING_TABLE_RENDER_INTERVAL_MS - (Date.now() - streamingTableLastRenderAt));
      if (!wait) return renderStreamingTableNow();
      streamingTableTimer = setTimer(renderStreamingTableNow, wait);
    };
    const flushStreamingTableRender = () => {
      if (streamingTableTimer != null) { clearTimer(streamingTableTimer); streamingTableTimer = null; }
      renderStreamingTableNow();
    };
    const syncStreamingTableNode = (container, text = '') => {
      if (!container?.appendChild) return;
      const next = String(text || '');
      const isNew = streamingTableNode?.parentNode !== container;
      const doc = container.ownerDocument || document;
      if (streamingTableNode?.parentNode !== container) {
        removeStreamingTableNode();
        streamingTableNode = doc.createElement('div');
        streamingTableNode.className = 'markdown-stream-table table-wrap';
        streamingTableNode.setAttribute('data-markdown-streaming-table', '1');
        streamingTableNode.dataset.markdownStreamingTableState = 'candidate';
        streamingTableNode.setAttribute('aria-live', 'polite');
        insertAtStreamEnd(container, streamingTableNode);
      }
      streamingTableRaw = next;
      queueStreamingTableRender(isNew);
    };
    const syncTailNode = (container, text = '') => {
      if (!container) return;
      const next = boundedStreamingPreviewTail(text);
      if (!next) {
        removeTailNode();
        removeStreamingCodeNode();
        removeStreamingTableNode();
        return;
      }
      const fence = activeStreamingFence(next);
      if (fence) {
        removeStreamingTableNode();
        syncPlainTailNode(container, fence.prefix);
        syncStreamingCodeNode(container, fence);
        return;
      }
      const tableStart = activeTableBlockStart(next);
      if (tableStart >= 0) {
        removeStreamingCodeNode();
        syncPlainTailNode(container, next.slice(0, tableStart));
        syncStreamingTableNode(container, next.slice(tableStart));
        return;
      }
      removeStreamingCodeNode();
      removeStreamingTableNode();
      syncPlainTailNode(container, next);
    };
    const enhanceSafe = (c, phase = {}) => {
      try {
        if (phase.streaming && !phase.final && !phase.reset) return;
        enhance?.(c, phase);
      } catch (err) { console.warn('[markdown] streaming enhance failed:', err); }
    };
    const hasInlineMathTailBefore = index => hasConservativeInlineMathTail(raw.slice(Math.max(0, index - STREAMING_TAIL_SCAN_LIMIT), index));
    const splitStableTailIncremental = () => {
      if (scanOffset > raw.length || consumed > raw.length) return splitStableTail(raw);
      const blank = l => /^\s*$/.test(l), mathFence = l => /^\s*\$\$\s*$/.test(l);
      while (scanOffset < raw.length) {
        const nl = raw.indexOf('\n', scanOffset);
        if (nl < 0) break;
        const end = nl + 1, line = raw.slice(scanOffset, nl), fence = fenceOfLine(line);
        if (!scanInMath && fence) {
          const marker = fence[1], ch = marker[0], info = String(fence[2] || '').trim();
          if (scanInFence) {
            if (ch === scanFenceChar && marker.length >= scanFenceLen && !info) { scanInFence = false; scanFenceChar = ''; scanFenceLen = 0; if (!scanDetailsDepth && !scanDetailsContainerDepth) scanStable = end; }
          } else { scanInFence = true; scanFenceChar = ch; scanFenceLen = marker.length; }
        } else if (!scanInFence && mathFence(line)) {
          scanInMath = !scanInMath;
          if (!scanInMath && !scanDetailsDepth && !scanDetailsContainerDepth) scanStable = end;
        } else if (!scanInFence && !scanInMath && isDetailsContainerOpen(line)) {
          scanDetailsContainerDepth += 1;
        } else if (!scanInFence && !scanInMath && scanDetailsContainerDepth > 0 && isDetailsContainerClose(line)) {
          scanDetailsContainerDepth -= 1;
          if (!scanDetailsDepth && !scanDetailsContainerDepth) scanStable = end;
        } else if (!scanInFence && !scanInMath) {
          const previousDetailsDepth = scanDetailsDepth;
          scanDetailsDepth = Math.max(0, scanDetailsDepth + detailsTagDelta(line));
          if (previousDetailsDepth > 0 && !scanDetailsDepth && !scanDetailsContainerDepth) scanStable = end;
          if (!scanDetailsDepth
            && !scanDetailsContainerDepth
            && (blank(line) || isSelfTerminatingMarkdownLine(line))
            && !hasConservativeInlineMathTail(line)) {
            scanStable = end;
          }
        }
        scanOffset = end;
      }
      let index = scanStable;
      const tailScan = boundedStreamingScanTail(raw);
      const tailScanOffset = raw.length - tailScan.length;
      const inlineMathTail = hasConservativeInlineMathTail(tailScan);
      if (inlineMathTail) index = Math.min(index, Math.max(0, raw.lastIndexOf('\n', raw.length - 2) + 1));
      const tableStartLocal = activeTableBlockStart(tailScan);
      const tableStart = tableStartLocal >= 0 ? tailScanOffset + tableStartLocal : -1;
      if (tableStart >= 0) index = Math.min(index, tableStart);
      index = Math.max(consumed, Math.min(index, raw.length));
      return { stable: raw.slice(0, index), tail: raw.slice(index), index };
    };
    return {
      append(delta, container) {
        if (closed) return { raw, consumed, tail: tailText, closed };
        raw += String(delta || '');
        const { stable, tail, index } = splitStableTailIncremental();
        if (index < consumed) {
          removeTailNode();
          removeStreamingCodeNode();
          removeStreamingTableNode();
          let reconciled = { replacedBlocks: 0 };
          if (container) {
            reconciled = reconcileCanonicalBlocks(container, render(raw));
            prepareCompletedCodeBlocks(container);
            enhanceSafe(container, { reset: reconciled.replacedBlocks > 0, streaming: true });
            restoreStreamingResources(container);
          }
          consumed = raw.length; tailText = '';
          return { raw, consumed, tail: tailText, delta: raw, closed, reset: true, reason: 'stable-boundary-regressed', reconciled: true, replacedBlocks: reconciled.replacedBlocks };
        }
        const part = stable.slice(consumed);
        if (container) {
          if (part) { const inserted = insertRendered(container, render(part), undefined, { deferResources: true }); consumed = stable.length; prepareCompletedCodeBlocks(fragmentRootFor(inserted)); enhanceSafe(fragmentRootFor(inserted), { streaming: true }); }
          syncTailNode(container, tail);
          tailText = tail;
        } else { if (part) consumed = stable.length; tailText = tail; }
        return { raw, consumed, tail: tailText, delta: part, closed };
      },
      set(value, container) { const next = String(value || ''); const delta = next.startsWith(raw) ? next.slice(raw.length) : next; if (!next.startsWith(raw)) this.reset(container); return this.append(delta, container); },
      preview(value, container) {
        const next = String(value || '');
        if (closed) return { raw, consumed, tail: tailText, closed, skipped: true };
        if (!next.startsWith(raw)) this.reset(container);
        raw = next;
        const tail = raw.slice(Math.min(consumed, raw.length));
        if (container) syncTailNode(container, tail);
        tailText = tail;
        return { raw, consumed, tail: tailText, closed, skipped: true, preview: true };
      },
      final(container, finalText = raw) {
        const next = String(finalText ?? raw ?? ''), finalTextDiverged = next !== raw;
        raw = next; closed = true;
        let mode = 'noop', reason = '', replacedBlocks = 0;
        if (container) {
          const finalHtml = render(raw);
          removeTailNode();
          removeStreamingCodeNode();
          removeStreamingTableNode();
          const reconciled = reconcileCanonicalBlocks(container, finalHtml);
          replacedBlocks = reconciled.replacedBlocks;
          prepareCompletedCodeBlocks(container);
          restoreStreamingResources(container);
          enhanceSafe(container, { final: true, streaming: true, reset: false, canonical: true, reconciled: true });
          consumed = raw.length;
          tailText = '';
          const unchanged = replacedBlocks === 0;
          mode = unchanged ? 'canonical-final-unchanged' : 'canonical-final';
          if (!unchanged) reason = finalTextDiverged ? 'final-text-diverged' : 'canonical-reconcile';
        } else { consumed = raw.length; tailText = ''; mode = 'no-container'; }
        return { raw, mode, reason, consumed, closed, enhanced: !!container, reconciled: true, replacedBlocks };
      },
      getRaw() { return raw; }, getConsumed() { return consumed; }, getTail() { return tailText; }, flush() { flushStreamingTableRender(); return { raw, consumed, tail: tailText, closed }; }, dispose() { closed = true; if (streamingHighlightTimer != null) { clearTimer(streamingHighlightTimer); streamingHighlightTimer = null; } if (streamingTableTimer != null) { clearTimer(streamingTableTimer); streamingTableTimer = null; } }, reset(container) { raw = ''; consumed = 0; tailText = ''; closed = false; scanOffset = 0; scanStable = 0; scanInFence = false; scanFenceChar = ''; scanFenceLen = 0; scanInMath = false; scanDetailsDepth = 0; scanDetailsContainerDepth = 0; removeTailNode(); removeStreamingCodeNode(); removeStreamingTableNode(); if (container) removeStreamTextChildren(container); }
    };
  }

  const api = Object.freeze({
    findStableBoundary,
    splitStableTail,
    activeStreamingFence,
    readableStreamingText,
    activeTableBlockStart,
    createStreamingRenderer,
    deferStreamingResources,
    restoreStreamingResources,
    deferMarkdownResources,
    restoreMarkdownResources,
    fetchCachedResourceUrl,
    gateMarkdownResourceHtml,
    clearMarkdownResourceCache,
    markdownResourceCacheStats,
  });

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (global) global.ChatUIMarkdownBrowserStreamingRenderer = api;
})(typeof window !== 'undefined' ? window : globalThis);
