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

    const plain = richTextToPlainText(output);
    if (!plain) return '';
    if (output.length <= maxLength) return output;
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
