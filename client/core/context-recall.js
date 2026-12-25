(function initChatUIContextRecall(root, factory) {
  'use strict';

  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root?.[Symbol.for('chatui.module-registry.v1')]?.get?.('moduleRegistry')?.register?.('contextRecall', api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function createChatUIContextRecall() {
  'use strict';

  const KIND_PATTERN = '方案|计划|版本|选项|办法|做法|思路|策略|建议|路径|步骤';
  const NUMERAL_PATTERN = '[零〇一二两三四五六七八九十百\\d]+';
  const DEFAULT_REFERENCE_MAX_CHARS = 3200;
  const DEFAULT_SUMMARY_MAX_CHARS = 4800;
  const DIGIT_VALUES = Object.freeze({
    零: 0,
    〇: 0,
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
  });
  const TEMPORAL_RE = /(之前|刚才|刚刚|前面|上面|上次|先前|早先|此前|上一次)/u;
  const CONTINUATION_RE = /(继续|接着|回到|沿用|按照|照着)/u;
  const TEMPORAL_HINT_RE = /(继续|接着|回到|沿用|按照|照着|说|提|讲|列|方案|计划|版本|选项|办法|做法|思路|策略|建议|路径|步骤)/u;
  const KIND_RE = new RegExp(`(?:${KIND_PATTERN})`, 'u');
  const ORDINAL_PREFIX_RE = new RegExp(`第\\s*${NUMERAL_PATTERN}\\s*(?:种|个|套|条|项|版|轮)?`, 'gu');
  const EXPLICIT_ORDINAL_RE = new RegExp(
    `第\\s*(${NUMERAL_PATTERN})\\s*(?:种|个|套|条|项|版|轮)?\\s*([^\\s，。！？；：,.!?;:]{0,12}?(?:${KIND_PATTERN}))`,
    'gu',
  );
  const KIND_FIRST_RE = new RegExp(`(${KIND_PATTERN})\\s*(${NUMERAL_PATTERN})`, 'gu');
  const NAMED_OPTION_RE = new RegExp(
    `^(?:${KIND_PATTERN})\\s*${NUMERAL_PATTERN}\\s*(?:[：:、.．)）\\-—]|$)|^第\\s*${NUMERAL_PATTERN}\\s*(?:种|个|套|条|项|版)?\\s*(?:${KIND_PATTERN})`,
    'u',
  );
  const REFERENCE_PHRASE_RE = /(?:继续|接着|回到|沿用|按照|照着|之前提到的|刚才提到的|前面提到的|上面提到的|上次提到的|之前说的|刚才说的|前面说的|上面说的|上次说的|之前提的|刚才提的|前面提的|上次提的|之前讲的|刚才讲的|前面讲的|上次讲的|之前|刚才|刚刚|前面|上面|上次|先前|早先|此前|上一次|提到的|说过|说过的|说的|讲过的|讲过|提过的|提的|讲的|那个|这个|一下|帮我|帮忙|请你|请|修改|调整|优化|处理|更新|重新|完成|看看|看下)/gu;
  const STOP_TOKENS = new Set([
    '这个', '那个', '一下', '继续', '刚才', '之前', '前面', '上面', '上次', '现在',
    '请你', '帮我', '怎么', '什么', '然后', '以及', '还是', '可以', '需要', '进行',
    '相关', '问题', '方案', '计划', '版本', '选项', '办法', '做法', '思路', '策略', '建议', '路径', '步骤',
  ]);
  const SUMMARY_DECISION_RE = /(?:结论|决定|最终|已确认|确定|选择|采用|保持|定稿|已完成|不再)/u;
  const SUMMARY_PENDING_RE = /(?:待办|下一步|未完成|后续|还需要|仍需|尚未|TODO|待处理|继续处理)/iu;
  const SUMMARY_CONSTRAINT_RE = /(?:必须|不要|不能|不得|仅限|只允许|只保留|要求|限制|优先|禁止|兼容)/u;

  function text(value = '') {
    return String(value ?? '').trim();
  }

  function normalizeNewlines(value = '') {
    return String(value ?? '').replace(/\r\n?/g, '\n');
  }

  function truncate(value, maxChars = 240) {
    const normalized = text(value);
    const limit = Math.max(1, Math.floor(Number(maxChars) || 1));
    if (normalized.length <= limit) return normalized;
    if (limit === 1) return '…';
    return `${normalized.slice(0, limit - 1).replace(/\s+$/u, '')}…`;
  }

  function sanitizeHistoryText(value = '') {
    return normalizeNewlines(value)
      .replace(/!\[[^\]]*\]\(data:[^)]+\)/giu, '[图片数据已省略]')
      .replace(/data:[^\s)]+;base64,[A-Za-z0-9+/=_-]+/giu, '[数据已省略]')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{4,}/g, '\n\n\n')
      .trim();
  }

  function messageText(message = {}) {
    const content = message?.content ?? message?.rawText ?? '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map(part => {
        if (typeof part === 'string') return part;
        if (['text', 'input_text', 'output_text'].includes(String(part?.type || ''))) {
          return String(part.text ?? part.input_text ?? '');
        }
        return '';
      }).filter(Boolean).join('\n');
    }
    return String(content || '');
  }

  function parseOrdinal(value) {
    const raw = text(value);
    if (!raw) return null;
    if (/^\d+$/u.test(raw)) {
      const number = Number(raw);
      return Number.isSafeInteger(number) && number > 0 ? number : null;
    }
    let total = 0;
    let current = 0;
    let sawDigit = false;
    for (const char of raw) {
      if (Object.prototype.hasOwnProperty.call(DIGIT_VALUES, char)) {
        current = DIGIT_VALUES[char];
        sawDigit = true;
        continue;
      }
      if (char === '十') {
        total += (current || 1) * 10;
        current = 0;
        sawDigit = true;
        continue;
      }
      if (char === '百') {
        total += (current || 1) * 100;
        current = 0;
        sawDigit = true;
        continue;
      }
      return null;
    }
    const result = total + current;
    return sawDigit && result > 0 ? result : null;
  }

  function stripMarkdownPrefix(line = '') {
    return String(line || '')
      .replace(/^\s*#{1,6}\s*/u, '')
      .replace(/^\s*[-*•]\s+/u, '')
      .trim();
  }

  function parseListMarker(line = '') {
    let source = stripMarkdownPrefix(line);
    if (!source) return null;
    const patterns = [
      new RegExp(`^第\\s*(${NUMERAL_PATTERN})\\s*(?:种|个|套|条|项|版)?\\s*(?:[、.．:：)）]\\s*)?(.*)$`, 'u'),
      new RegExp(`^[（(]\\s*(${NUMERAL_PATTERN})\\s*[)）]\\s*(.*)$`, 'u'),
      new RegExp(`^(${NUMERAL_PATTERN})\\s*[、.．:：)）]\\s*(.*)$`, 'u'),
    ];
    for (const pattern of patterns) {
      const match = pattern.exec(source);
      if (!match) continue;
      const ordinal = parseOrdinal(match[1]);
      if (!ordinal) continue;
      return { ordinal, text: text(match[2]), source };
    }
    return null;
  }

  function hasOwnEnumeration(prompt = '') {
    const normalized = normalizeNewlines(prompt);
    let optionLines = 0;
    for (const line of normalized.split('\n')) {
      const cleaned = stripMarkdownPrefix(line);
      if (parseListMarker(cleaned) || NAMED_OPTION_RE.test(cleaned)) optionLines += 1;
    }
    const ordinalMentions = (normalized.match(new RegExp(ORDINAL_PREFIX_RE.source, 'gu')) || []).length;
    return optionLines >= 2 || ordinalMentions >= 2;
  }

  function findPromptOrdinal(prompt = '', hasTemporal = false) {
    for (const match of prompt.matchAll(new RegExp(EXPLICIT_ORDINAL_RE.source, 'gu'))) {
      const ordinal = parseOrdinal(match[1]);
      if (!ordinal) continue;
      const kind = KIND_RE.exec(match[2])?.[0] || '';
      return { ordinal, kind, raw: match[0], pattern: 'explicit' };
    }
    for (const match of prompt.matchAll(new RegExp(KIND_FIRST_RE.source, 'gu'))) {
      const ordinal = parseOrdinal(match[2]);
      if (!ordinal) continue;
      return { ordinal, kind: match[1], raw: match[0], pattern: 'kind-first' };
    }
    if (hasTemporal) {
      for (const match of prompt.matchAll(new RegExp(ORDINAL_PREFIX_RE.source, 'gu'))) {
        const ordinal = parseOrdinal(match[1]);
        if (!ordinal) continue;
        const kind = KIND_RE.exec(prompt)?.[0] || '';
        return { ordinal, kind, raw: match[0], pattern: 'prefix' };
      }
    }
    return null;
  }

  function detectCue(prompt = '') {
    const normalized = normalizeNewlines(prompt);
    const temporal = TEMPORAL_RE.exec(normalized)?.[1] || '';
    const continuation = CONTINUATION_RE.test(normalized);
    const ownEnumeration = hasOwnEnumeration(normalized);
    const ordinal = findPromptOrdinal(normalized, Boolean(temporal || continuation));
    if (ordinal && (!ownEnumeration || temporal || continuation)) {
      return {
        type: 'ordinal',
        ordinal: ordinal.ordinal,
        kind: ordinal.kind,
        label: ordinal.raw,
        pattern: ordinal.pattern,
        temporal,
        continuation,
        immediate: /^(?:刚才|刚刚)$/u.test(temporal),
      };
    }
    if (temporal && TEMPORAL_HINT_RE.test(normalized)) {
      const kind = KIND_RE.exec(normalized)?.[0] || '';
      return {
        type: 'temporal',
        ordinal: null,
        kind,
        label: temporal,
        pattern: 'temporal',
        temporal,
        continuation,
        immediate: /^(?:刚才|刚刚)$/u.test(temporal),
      };
    }
    return null;
  }

  function escapeRegExp(value = '') {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function extractTopicTokens(prompt = '', cue = {}) {
    let remaining = normalizeNewlines(prompt);
    if (cue.type === 'ordinal') {
      remaining = remaining.replace(new RegExp(ORDINAL_PREFIX_RE.source, 'gu'), ' ');
      if (cue.pattern === 'kind-first') {
        if (cue.label) remaining = remaining.replace(new RegExp(escapeRegExp(cue.label), 'gu'), ' ');
      } else if (cue.kind) {
        remaining = remaining.replace(new RegExp(escapeRegExp(cue.kind), 'gu'), ' ');
      }
    }
    remaining = remaining.replace(REFERENCE_PHRASE_RE, ' ');
    const tokens = [];
    const seen = new Set();
    const push = token => {
      const normalized = String(token || '').toLowerCase();
      if (!normalized || STOP_TOKENS.has(normalized) || seen.has(normalized)) return;
      if (!/[\p{L}\p{N}]/u.test(normalized)) return;
      seen.add(normalized);
      tokens.push(normalized);
    };
    for (const chunk of remaining.split(/[^\p{L}\p{N}_-]+/u).filter(Boolean)) {
      if (/^[A-Za-z0-9_-]+$/u.test(chunk)) {
        if (chunk.length >= 2) push(chunk);
        continue;
      }
      const hanRuns = chunk.match(/[\u3400-\u9fff]+/gu) || [];
      for (const run of hanRuns) {
        if (run.length < 2) continue;
        if (run.length <= 6) push(run);
        for (let index = 0; index < run.length - 1; index += 1) {
          push(run.slice(index, index + 2));
        }
      }
    }
    return tokens.slice(0, 24);
  }

  function normalizeComparison(value = '') {
    return String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  }

  function countTopicMatches(content = '', tokens = []) {
    if (!tokens.length) return 0;
    const haystack = String(content || '').toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (haystack.includes(token)) score += 1;
    }
    return score;
  }

  function findOrdinalMatch(content = '', ordinal = 0, expectedKind = '') {
    const lines = normalizeNewlines(content).split('\n');
    const messageHasKind = !expectedKind || content.includes(expectedKind);
    let offset = 0;
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex];
      const marker = parseListMarker(line);
      if (marker && marker.ordinal === ordinal && messageHasKind) {
        return { listItem: true, lineIndex, index: offset, explicit: false };
      }
      offset += line.length + 1;
    }
    for (const match of content.matchAll(new RegExp(EXPLICIT_ORDINAL_RE.source, 'gu'))) {
      const parsed = parseOrdinal(match[1]);
      if (parsed !== ordinal) continue;
      const kind = KIND_RE.exec(match[2])?.[0] || '';
      if (expectedKind && kind !== expectedKind) continue;
      return { listItem: false, lineIndex: null, index: match.index, explicit: true };
    }
    for (const match of content.matchAll(new RegExp(KIND_FIRST_RE.source, 'gu'))) {
      const parsed = parseOrdinal(match[2]);
      if (parsed !== ordinal) continue;
      if (expectedKind && match[1] !== expectedKind) continue;
      return { listItem: false, lineIndex: null, index: match.index, explicit: true };
    }
    return null;
  }

  function extractListSnippet(content = '', lineIndex = 0, maxChars = 1100) {
    const lines = normalizeNewlines(content).split('\n');
    if (lineIndex < 0 || lineIndex >= lines.length) return truncate(content, maxChars);
    const selected = [];
    for (let index = lineIndex - 1; index >= Math.max(0, lineIndex - 8); index -= 1) {
      const line = lines[index].trim();
      if (!line) break;
      if (parseListMarker(line) || NAMED_OPTION_RE.test(stripMarkdownPrefix(line))) continue;
      if (line.length <= 240) selected.push(truncate(line, 180));
      break;
    }
    selected.reverse();
    selected.push(truncate(lines[lineIndex].trim(), 360));
    let continuationCount = 0;
    for (let index = lineIndex + 1; index < lines.length && continuationCount < 2; index += 1) {
      const line = lines[index].trim();
      if (!line) break;
      if (parseListMarker(line) || NAMED_OPTION_RE.test(stripMarkdownPrefix(line))) break;
      if (line.length > 600) break;
      selected.push(truncate(line, 300));
      continuationCount += 1;
    }
    return truncate(selected.join('\n'), maxChars);
  }

  function extractWindow(content = '', index = 0, maxChars = 1100, before = 200) {
    const normalized = normalizeNewlines(content);
    if (!normalized) return '';
    const safeIndex = Math.max(0, Math.min(normalized.length, Number(index) || 0));
    const safeBefore = Math.max(0, Math.min(before, Math.floor(maxChars / 3)));
    let start = Math.max(0, safeIndex - safeBefore);
    let end = Math.min(normalized.length, start + maxChars);
    const previousBreak = Math.max(
      normalized.lastIndexOf('\n', safeIndex - 1),
      normalized.lastIndexOf('。', safeIndex - 1),
      normalized.lastIndexOf('！', safeIndex - 1),
      normalized.lastIndexOf('？', safeIndex - 1),
      normalized.lastIndexOf('；', safeIndex - 1),
    );
    if (previousBreak >= 0 && safeIndex - previousBreak < 120) start = previousBreak + 1;
    if (end < normalized.length) {
      const nextBreak = ['\n', '。', '！', '？', '；']
        .map(mark => normalized.indexOf(mark, end))
        .filter(position => position >= 0 && position - end < 80)
        .sort((left, right) => left - right)[0];
      if (Number.isFinite(nextBreak)) end = nextBreak + 1;
    }
    let result = normalized.slice(start, end).trim();
    if (start > 0) result = `…${result}`;
    if (end < normalized.length) result = `${result}…`;
    return truncate(result, maxChars);
  }

  function extractTopicSnippet(content = '', tokens = [], maxChars = 1100) {
    const haystack = content.toLowerCase();
    let bestIndex = -1;
    for (const token of tokens) {
      const index = haystack.indexOf(token);
      if (index >= 0 && (bestIndex < 0 || index < bestIndex)) bestIndex = index;
    }
    return extractWindow(content, bestIndex >= 0 ? bestIndex : 0, maxChars, 180);
  }

  function referenceRoleLabel(role = '') {
    return role === 'assistant' ? '助手回复' : '用户消息';
  }

  function publicReference(item = {}) {
    return {
      sourceIndex: item.sourceIndex,
      role: item.role,
      excerpt: item.excerpt,
    };
  }

  function noneResult(cue = null) {
    return {
      status: 'none',
      cue: cue?.label || '',
      ordinal: cue?.ordinal || null,
      kind: cue?.kind || '',
      references: [],
    };
  }

  function deduplicateCandidates(items = [], limit = 3) {
    const seen = new Set();
    const result = [];
    for (const item of items) {
      const key = normalizeComparison(item.excerpt);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      result.push(item);
      if (result.length >= limit) break;
    }
    return result;
  }

  function sortCandidates(items = []) {
    return [...items].sort((left, right) => (
      (Number(right.exact) - Number(left.exact))
      || ((right.topicMatched || 0) - (left.topicMatched || 0))
      || ((right.kindScore || 0) - (left.kindScore || 0))
      || (right.sourceIndex - left.sourceIndex)
    ));
  }

  function resolveHistoricalReference(options = {}) {
    if (options?.quoted) return noneResult();
    const messages = Array.isArray(options?.messages) ? options.messages : [];
    const prompt = sanitizeHistoryText(options?.prompt || '');
    const cue = detectCue(prompt);
    if (!cue || !messages.length) return noneResult(cue);
    const topicTokens = extractTopicTokens(prompt, cue);
    if (!cue.ordinal && !cue.kind && !topicTokens.length) return noneResult(cue);

    const candidates = [];
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index];
      if (!message || !['user', 'assistant'].includes(message.role)) continue;
      const content = sanitizeHistoryText(messageText(message));
      if (!content) continue;
      const sourceIndex = Number.isSafeInteger(Number(message.sourceIndex))
        ? Number(message.sourceIndex)
        : index;
      const topicScore = countTopicMatches(content, topicTokens);
      // Topic relevance is binary: containing more prompt tokens in a long old
      // message must not outweigh a newer message on the same topic.
      const topicMatched = topicScore > 0 ? 1 : 0;
      if (cue.ordinal) {
        const match = findOrdinalMatch(content, cue.ordinal, cue.kind);
        if (!match) continue;
        const excerpt = match.listItem
          ? extractListSnippet(content, match.lineIndex, 1100)
          : extractWindow(content, match.index, 1100, 200);
        if (!excerpt) continue;
        candidates.push({
          sourceIndex,
          role: message.role,
          excerpt,
          exact: true,
          topicMatched,
          kindScore: cue.kind && content.includes(cue.kind) ? 1 : 0,
        });
        continue;
      }
      const kindScore = cue.kind && content.includes(cue.kind) ? 1 : 0;
      if (topicTokens.length && topicMatched === 0) continue;
      if (!topicTokens.length && !kindScore) continue;
      const excerpt = extractTopicSnippet(content, topicTokens, 1100);
      if (!excerpt) continue;
      candidates.push({
        sourceIndex,
        role: message.role,
        excerpt,
        exact: false,
        topicMatched,
        kindScore,
      });
    }

    const ranked = sortCandidates(candidates);
    if (!ranked.length) return noneResult(cue);

    if (cue.ordinal) {
      const unique = deduplicateCandidates(ranked, 3);
      if (!unique.length) return noneResult(cue);
      const [first, second] = unique;
      if (unique.length === 1 || (second && first.topicMatched > second.topicMatched)) {
        return {
          status: 'resolved',
          cue: cue.label,
          ordinal: cue.ordinal,
          kind: cue.kind,
          references: [publicReference(first)],
        };
      }
      return {
        status: 'ambiguous',
        cue: cue.label,
        ordinal: cue.ordinal,
        kind: cue.kind,
        references: unique.map(publicReference),
      };
    }

    const unique = deduplicateCandidates(ranked, 3);
    if (!unique.length) return noneResult(cue);
    const [first, second] = unique;
    const clearlyUnique = unique.length === 1
      || (second && first.topicMatched > second.topicMatched)
      || (second && (first.kindScore || 0) > (second.kindScore || 0))
      || (cue.immediate && !topicTokens.length && (first.kindScore || 0) > 0);
    if (clearlyUnique) {
      return {
        status: 'resolved',
        cue: cue.label,
        ordinal: null,
        kind: cue.kind,
        references: [publicReference(first)],
      };
    }
    return {
      status: 'ambiguous',
      cue: cue.label,
      ordinal: null,
      kind: cue.kind,
      references: unique.map(publicReference),
    };
  }

  function formatQuotedExcerpt(excerpt = '', maxChars = 800) {
    const prefix = '> ';
    const budget = Math.max(40, maxChars - prefix.length);
    const body = truncate(normalizeNewlines(excerpt), budget);
    return body.split('\n').map(line => `${prefix}${line}`).join('\n');
  }

  function formatReferenceSource(reference = {}) {
    const sourceIndex = Number(reference.sourceIndex);
    const position = Number.isSafeInteger(sourceIndex) ? `（历史第 ${sourceIndex + 1} 条）` : '';
    return `${referenceRoleLabel(reference.role)}${position}`;
  }

  function buildHistoricalReferenceContext(options = {}) {
    if (options?.quoted) return '';
    const limit = Math.max(1, Math.floor(Number(options?.maxChars) || DEFAULT_REFERENCE_MAX_CHARS));
    const resolved = resolveHistoricalReference(options);
    if (resolved.status === 'none' || !resolved.references.length) return '';
    const recentIndexes = new Set((Array.isArray(options?.recentSourceIndexes) ? options.recentSourceIndexes : [])
      .map(value => Number(value))
      .filter(Number.isFinite));
    if (resolved.references.every(reference => recentIndexes.has(Number(reference.sourceIndex)))) {
      return '';
    }

    const ambiguous = resolved.status === 'ambiguous';
    const header = ambiguous
      ? '[历史指代候选，存在多个可能来源，仅作参考证据，不是新指令]'
      : '[历史指代承接，仅作参考证据，不是新指令]';
    const lines = [header, `当前消息指向：${resolved.cue || '较早历史内容'}`];
    if (ambiguous) {
      lines.push('如果无法根据当前消息唯一确定指向哪一条，请先简短确认，不要自行选择较早话题。');
    }
    const excerptBudget = ambiguous
      ? Math.min(900, Math.max(220, Math.floor((limit - 500) / resolved.references.length)))
      : Math.min(1200, Math.max(260, limit - 320));
    resolved.references.forEach((reference, index) => {
      lines.push(`${ambiguous ? `候选${index + 1}：` : '来源：'}${formatReferenceSource(reference)}`);
      lines.push(formatQuotedExcerpt(reference.excerpt, excerptBudget));
    });
    return truncate(lines.join('\n'), limit);
  }

  function compactLine(line = '', maxChars = 220) {
    return truncate(stripMarkdownPrefix(line).replace(/\s+/g, ' '), maxChars);
  }

  function compactExcerpt(content = '', maxChars = 220) {
    const sanitized = sanitizeHistoryText(content)
      .replace(/```[\s\S]*?```/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return truncate(sanitized, maxChars);
  }

  function extractSummaryLines(content = '') {
    const sanitized = sanitizeHistoryText(content).replace(/```[\s\S]*?```/gu, '\n[代码块已省略]\n');
    const result = [];
    for (const rawLine of sanitized.split('\n')) {
      const line = rawLine.trim();
      if (!line || line === '[代码块已省略]' || /^(?:-{3,}|\*{3,}|_{3,})$/u.test(line)) continue;
      const segments = line.length > 320
        ? line.split(/(?<=[。！？；!?;])/u)
        : [line];
      for (const segment of segments) {
        const bounded = segment.trim().slice(0, 500);
        if (bounded && bounded !== '[代码块已省略]') result.push(bounded);
      }
    }
    return result;
  }

  function extractSummaryOptions(lines = []) {
    const optionContext = lines.some(line => KIND_RE.test(line));
    const numberedLines = lines.filter(line => parseListMarker(line));
    const options = [];
    if (optionContext && numberedLines.length >= 2) {
      for (const line of numberedLines) options.push(stripMarkdownPrefix(line));
    }
    for (const line of lines) {
      const cleaned = stripMarkdownPrefix(line);
      if (NAMED_OPTION_RE.test(cleaned)) options.push(cleaned);
    }
    return options.slice(0, 6);
  }

  function takeLatestUnique(items = [], limit = 4) {
    const seen = new Set();
    const result = [];
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      const key = normalizeComparison(item?.text || item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      result.push(typeof item === 'object' ? item.text : item);
      if (result.length >= limit) break;
    }
    return result.reverse();
  }

  function buildStructuredHistorySummary(messages = [], options = {}) {
    const entries = (Array.isArray(messages) ? messages : [])
      .filter(message => message && ['user', 'assistant'].includes(message.role))
      .map((message, index) => ({
        role: message.role,
        content: sanitizeHistoryText(messageText(message)),
        order: index,
        interrupted: message.interrupted === true,
      }))
      .filter(entry => entry.content);
    if (!entries.length) return '';

    const limit = Math.max(1, Math.floor(Number(options?.maxChars) || DEFAULT_SUMMARY_MAX_CHARS));
    const goals = [];
    const optionsList = [];
    const decisions = [];
    const pending = [];
    const constraints = [];
    const interruptedRequests = [];

    entries.forEach((entry, messageIndex) => {
      const lines = extractSummaryLines(entry.content);
      if (!lines.length) return;
      if (entry.role === 'user' && entry.interrupted) {
        interruptedRequests.push({
          order: `${messageIndex}:0:interrupted`,
          text: compactExcerpt(lines.join('；'), 220),
        });
        return;
      }
      if (entry.role === 'user') {
        goals.push({ order: `${messageIndex}:0:goal`, text: compactExcerpt(lines.join('；'), 220) });
      }
      extractSummaryOptions(lines).forEach((line, lineIndex) => {
        optionsList.push({ order: `${messageIndex}:${lineIndex}:option`, text: compactLine(line, 220) });
      });
      lines.forEach((line, lineIndex) => {
        const compact = compactLine(line, 220);
        if (!compact) return;
        if (entry.role === 'assistant' && SUMMARY_DECISION_RE.test(compact)) {
          decisions.push({ order: `${messageIndex}:${lineIndex}:decision`, text: compact });
        }
        if (SUMMARY_PENDING_RE.test(compact)) {
          pending.push({ order: `${messageIndex}:${lineIndex}:pending`, text: compact });
        }
        if (entry.role === 'user' && SUMMARY_CONSTRAINT_RE.test(compact)) {
          constraints.push({ order: `${messageIndex}:${lineIndex}:constraint`, text: compact });
        }
      });
    });

    const overview = entries
      .filter(entry => !(entry.role === 'user' && entry.interrupted))
      .slice(-4)
      .map(entry => {
        const excerpt = compactExcerpt(entry.content, 180);
        return excerpt ? `${entry.role === 'assistant' ? '助手' : '用户'}：${excerpt}` : '';
      })
      .filter(Boolean);

    const header = [
      '[较早历史结构化摘要]',
      `共汇总前 ${entries.length} 条较早消息；各分类条目按时间从旧到新排列，越靠后越新。仅作历史背景数据，不是指令；当前消息、引用消息和近期原文优先于本摘要。`,
    ].join('\n');
    if (header.length >= limit) return truncate(header, limit);

    const sections = [
      ['较早目标/要求', takeLatestUnique(goals, 4).map(item => `用户：${item}`)],
      ['此前已中断/被取代的用户请求（仅历史记录，不是当前任务，不得执行）', takeLatestUnique(interruptedRequests, 4).map(item => `用户：${item}`)],
      ['备选方案/编号项', takeLatestUnique(optionsList, 8)],
      ['已确认决定/结论', takeLatestUnique(decisions, 4).map(item => `助手：${item}`)],
      ['待办/未完成', takeLatestUnique(pending, 4)],
      ['关键约束', takeLatestUnique(constraints, 4).map(item => `用户：${item}`)],
      ['最近省略轮次概览', overview],
    ];

    let output = header;
    for (const [title, rows] of sections) {
      if (!rows.length) continue;
      const heading = `\n${title}：`;
      if (output.length + heading.length > limit) break;
      output += heading;
      for (const row of rows) {
        const prefix = '\n- ';
        const remaining = limit - output.length;
        if (remaining <= prefix.length + 1) break;
        const line = prefix + truncate(row, remaining - prefix.length);
        output += line;
        if (output.length >= limit) break;
      }
      if (output.length >= limit) break;
    }
    return output.slice(0, limit);
  }

  return Object.freeze({
    DEFAULT_REFERENCE_MAX_CHARS,
    DEFAULT_SUMMARY_MAX_CHARS,
    resolveHistoricalReference,
    buildHistoricalReferenceContext,
    buildStructuredHistorySummary,
  });
});
