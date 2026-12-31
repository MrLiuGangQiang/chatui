(function initChatUIRichText(root) {
  'use strict';

  const ALLOWED_TAGS = new Map([
    ['b', 'strong'],
    ['strong', 'strong'],
    ['i', 'em'],
    ['em', 'em'],
    ['u', 'u'],
    ['s', 's'],
    ['strike', 's'],
    ['p', 'p'],
    ['div', 'p'],
    ['br', 'br'],
    ['ul', 'ul'],
    ['ol', 'ol'],
    ['li', 'li'],
  ]);
  const MAX_NESTING = 32;
  const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
  const SAFE_ENTITY = /&(?!(?:amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[0-9a-f]{1,6});)/gi;

  function escapeHtmlText(value) {
    return String(value ?? '')
      .replace(SAFE_ENTITY, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function decodeEntity(entity) {
    const value = String(entity || '').toLowerCase();
    if (value === '&nbsp;') return ' ';
    if (value === '&amp;') return '&';
    if (value === '&lt;') return '<';
    if (value === '&gt;') return '>';
    if (value === '&quot;') return '"';
    if (value === '&apos;' || value === '&#39;') return "'";
    const hex = value.match(/^&#x([0-9a-f]{1,6});$/);
    const decimal = value.match(/^&#(\d{1,7});$/);
    if (!hex && !decimal) return entity;
    const codePoint = hex ? parseInt(hex[1], 16) : parseInt(decimal[1], 10);
    if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return '';
    try { return String.fromCodePoint(codePoint); } catch { return ''; }
  }

  function decodeBasicEntities(value) {
    return String(value ?? '').replace(/&(?:amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[0-9a-f]{1,6});/gi, decodeEntity);
  }

  function trimBrokenSurrogate(value) {
    if (!value) return '';
    const last = value.charCodeAt(value.length - 1);
    return last >= 0xd800 && last <= 0xdbff ? value.slice(0, -1) : value;
  }

  function normalizeMultilineText(value, maxLength = 1000) {
    const limit = Number.isFinite(Number(maxLength)) && Number(maxLength) > 0 ? Math.floor(Number(maxLength)) : 1000;
    const normalized = String(value ?? '')
      .replace(CONTROL_CHARS, '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map(line => line.replace(/[ \t]+/g, ' ').trim())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (normalized.length <= limit) return normalized;
    return trimBrokenSurrogate(normalized.slice(0, limit)).replace(/\s+$/u, '');
  }

  function fitEscapedText(plain, maxLength, wrapped) {
    const overhead = wrapped ? '<p></p>'.length : 0;
    const budget = Math.max(0, maxLength - overhead);
    let low = 0;
    let high = Math.min(plain.length, budget);
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (escapeHtmlText(plain.slice(0, mid)).length <= budget) low = mid;
      else high = mid - 1;
    }
    const safePrefix = trimBrokenSurrogate(plain.slice(0, low));
    const escaped = safePrefix ? escapeHtmlText(safePrefix) : '';
    if (!escaped) return '';
    return wrapped ? `<p>${escaped}</p>` : escaped;
  }

  function isRichTextWhitespace(node) {
    return node?.name === '#text' && /^\s*$/.test(String(node.value || ''));
  }

  function isRichTextBlock(node) {
    return node && ['p', 'ul', 'ol', 'li'].includes(node.name);
  }

  function hasRichTextContent(node) {
    if (!node) return false;
    if (node.name === '#text') return String(node.value || '').trim() !== '';
    if (node.name === 'br') return false;
    return (node.children || []).some(hasRichTextContent);
  }

  function trimRichTextBoundary(nodes) {
    while (nodes.length && (isRichTextWhitespace(nodes[0]) || nodes[0].name === 'br')) nodes.shift();
    while (nodes.length && (isRichTextWhitespace(nodes[nodes.length - 1]) || nodes[nodes.length - 1].name === 'br')) nodes.pop();
    return nodes;
  }

  function parseSanitizedRichText(html) {
    const root = { name: '#root', children: [] };
    const stack = [root];
    const appendText = value => {
      if (value) stack[stack.length - 1].children.push({ name: '#text', value });
    };
    let index = 0;
    while (index < html.length) {
      const open = html.indexOf('<', index);
      if (open < 0) { appendText(html.slice(index)); break; }
      if (open > index) appendText(html.slice(index, open));
      const close = html.indexOf('>', open + 1);
      if (close < 0) { appendText(html.slice(open)); break; }
      const raw = html.slice(open, close + 1);
      const match = raw.match(/^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9]*)\s*>$/);
      if (!match) { appendText(raw); index = close + 1; continue; }
      const closing = match[1] === '/';
      const name = match[2].toLowerCase();
      if (name === 'br') {
        if (!closing) stack[stack.length - 1].children.push({ name: 'br', children: [] });
        index = close + 1;
        continue;
      }
      const canonical = ALLOWED_TAGS.get(name);
      if (!canonical) { index = close + 1; continue; }
      if (closing) {
        let position = stack.length - 1;
        while (position > 0 && stack[position].name !== canonical) position -= 1;
        if (position > 0) stack.length = position;
        index = close + 1;
        continue;
      }
      const node = { name: canonical, children: [] };
      stack[stack.length - 1].children.push(node);
      stack.push(node);
      index = close + 1;
    }
    return root;
  }

  function normalizeRichTextNodes(children, parentName = '#root') {
    const result = [];
    for (const child of Array.isArray(children) ? children : []) {
      if (child.name === '#text' || child.name === 'br') {
        result.push(child);
        continue;
      }
      const normalizedChildren = normalizeRichTextNodes(child.children || [], child.name);
      const node = { name: child.name, children: normalizedChildren };
      if (node.name === 'p') {
        if (node.children.some(isRichTextBlock)) {
          result.push(...node.children);
          continue;
        }
        if (!hasRichTextContent(node)) continue;
      } else if (node.name === 'ul' || node.name === 'ol') {
        node.children = node.children.filter(item => !isRichTextWhitespace(item));
        if (!hasRichTextContent(node)) continue;
      } else if (node.name === 'li') {
        if (!hasRichTextContent(node)) continue;
      } else if (node.name === 'strong' || node.name === 'em' || node.name === 'u' || node.name === 's') {
        if (!hasRichTextContent(node)) continue;
      }
      result.push(node);
    }
    if (parentName === 'p' || parentName === 'li') trimRichTextBoundary(result);
    if (parentName === '#root' || parentName === 'ul' || parentName === 'ol') {
      trimRichTextBoundary(result);
      for (let index = result.length - 1; index >= 0; index -= 1) {
        if (!isRichTextWhitespace(result[index])) continue;
        if (parentName === 'ul' || parentName === 'ol') {
          result.splice(index, 1);
          continue;
        }
        const previous = result.slice(0, index).reverse().find(item => !isRichTextWhitespace(item));
        const next = result.slice(index + 1).find(item => !isRichTextWhitespace(item));
        if (!previous || !next || isRichTextBlock(previous) || isRichTextBlock(next)) result.splice(index, 1);
      }
    }
    return result;
  }

  function serializeRichTextNodes(nodes = []) {
    return nodes.map(node => {
      if (node.name === '#text') return String(node.value || '');
      if (node.name === 'br') return '<br>';
      return '<' + node.name + '>' + serializeRichTextNodes(node.children) + '</' + node.name + '>';
    }).join('');
  }

  function normalizeSanitizedRichText(html = '') {
    return serializeRichTextNodes(normalizeRichTextNodes(parseSanitizedRichText(String(html)).children));
  }

  function sanitizeRichText(value, options = {}) {
    const configuredMax = Number(options.maxLength);
    const maxLength = Number.isFinite(configuredMax) && configuredMax > 0 ? Math.floor(configuredMax) : 8000;
    const source = String(value ?? '')
      .replace(CONTROL_CHARS, '')
      .replace(/\r\n?/g, '\n')
      .trim();
    if (!source) return '';
    const input = source.slice(0, maxLength * 4 + 1024);

    let index = 0;
    let output = '';
    const stack = [];

    function closeTo(target) {
      const position = stack.lastIndexOf(target);
      if (position < 0) return;
      while (stack.length > position) output += `</${stack.pop()}>`;
    }

    while (index < input.length) {
      const open = input.indexOf('<', index);
      if (open < 0) {
        output += escapeHtmlText(input.slice(index));
        break;
      }
      if (open > index) output += escapeHtmlText(input.slice(index, open));

      if (input.startsWith('<!--', open)) {
        const commentEnd = input.indexOf('-->', open + 4);
        index = commentEnd >= 0 ? commentEnd + 3 : input.length;
        continue;
      }

      const close = input.indexOf('>', open + 1);
      if (close < 0) {
        output += escapeHtmlText(input.slice(open));
        break;
      }
      const rawTag = input.slice(open, close + 1);
      const match = rawTag.match(/^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)\b[^>]*>$/);
      if (!match) {
        output += '&lt;';
        index = open + 1;
        continue;
      }

      const closing = match[1] === '/';
      const rawName = match[2].toLowerCase();
      const canonical = ALLOWED_TAGS.get(rawName);
      if (!canonical) {
        if (!closing && (rawName === 'script' || rawName === 'style')) {
          const endPattern = new RegExp(`<\\s*\\/\\s*${rawName}\\s*>`, 'ig');
          endPattern.lastIndex = close + 1;
          const endMatch = endPattern.exec(input);
          index = endMatch ? endMatch.index + endMatch[0].length : input.length;
        } else {
          index = close + 1;
        }
        continue;
      }

      if (canonical === 'br') {
        if (!closing) output += '<br>';
        index = close + 1;
        continue;
      }
      if (closing) {
        closeTo(canonical);
        index = close + 1;
        continue;
      }
      if (stack.length < MAX_NESTING) {
        stack.push(canonical);
        output += `<${canonical}>`;
      }
      index = close + 1;
    }

    while (stack.length) output += `</${stack.pop()}>`;

    const normalized = normalizeSanitizedRichText(output);
    const plain = richTextToPlainText(normalized);
    if (!plain) return '';
    if (normalized.length <= maxLength) return normalized;
    return fitEscapedText(plain, maxLength, true) || fitEscapedText(plain, maxLength, false);
  }

  function sanitizeRichTextWithTextLimit(value, maxTextLength = 1000) {
    const configured = Number(maxTextLength);
    const textLimit = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 1000;
    const sanitized = sanitizeRichText(value, { maxLength: textLimit * 4 });
    if (!sanitized) return '';
    const plain = richTextToPlainText(sanitized);
    if (plain.length <= textLimit) return sanitized;
    return sanitizeRichText(plain, { maxLength: textLimit });
  }

  function richTextToPlainText(value) {
    const withBreaks = String(value ?? '')
      .replace(/<\s*br\s*\/?\s*>/gi, '\n')
      .replace(/<\s*\/\s*(?:p|div|li|ul|ol)\s*>/gi, '\n')
      .replace(/<[^>]*>/g, '');
    return decodeBasicEntities(withBreaks)
      .replace(/\u00a0/g, ' ')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function richTextToMarkdown(value) {
    let text = String(value ?? '');
    if (!text) return '';
    text = text.replace(/<\s*(ul|ol)\s*>([\s\S]*?)<\s*\/\s*\1\s*>/gi, (_match, tag, body) => {
      const ordered = String(tag).toLowerCase() === 'ol';
      let index = 0;
      const items = [];
      String(body).replace(/<\s*li\s*>([\s\S]*?)<\s*\/\s*li\s*>/gi, (_item, content) => {
        index += 1;
        const cleaned = String(content)
          .replace(/<\s*br\s*\/?\s*>/gi, ' ')
          .replace(/<\s*(?:strong|b)\s*>/gi, '**')
          .replace(/<\s*\/\s*(?:strong|b)\s*>/gi, '**')
          .replace(/<\s*(?:em|i)\s*>/gi, '*')
          .replace(/<\s*\/\s*(?:em|i)\s*>/gi, '*')
          .replace(/<\s*\/?\s*(?:p|div|u|s)\s*>/gi, '')
          .replace(/<[^>]*>/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        if (cleaned) items.push(`${ordered ? `${index}.` : '-'} ${cleaned}`);
      });
      return `\n${items.join('\n')}\n`;
    });
    text = text
      .replace(/<\s*br\s*\/?\s*>/gi, '\n')
      .replace(/<\s*(?:strong|b)\s*>/gi, '**')
      .replace(/<\s*\/\s*(?:strong|b)\s*>/gi, '**')
      .replace(/<\s*(?:em|i)\s*>/gi, '*')
      .replace(/<\s*\/\s*(?:em|i)\s*>/gi, '*')
      .replace(/<\s*\/\s*(?:p|div)\s*>/gi, '\n')
      .replace(/<\s*(?:p|div|u|s)\s*>/gi, '')
      .replace(/<\s*\/\s*(?:u|s)\s*>/gi, '')
      .replace(/<[^>]*>/g, '');
    return decodeBasicEntities(text)
      .replace(/\u00a0/g, ' ')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function isRichTextEmpty(value) {
    return richTextToPlainText(value) === '';
  }

  const api = Object.freeze({
    sanitizeRichText,
    sanitizeRichTextWithTextLimit,
    richTextToPlainText,
    richTextToMarkdown,
    isRichTextEmpty,
    normalizeMultilineText,
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root?.[Symbol.for('chatui.module-registry.v1')]?.get?.('moduleRegistry')?.register('richText', api);
})(typeof globalThis !== 'undefined' ? globalThis : this);
