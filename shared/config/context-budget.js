(function initChatUISharedContextBudget(root, factory) {
  'use strict';

  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else if (root) {
    root.ChatUISharedContextBudget = api;
    if (root.window) root.window.ChatUISharedContextBudget = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function createChatUISharedContextBudget() {
  'use strict';

const DEFAULT_CONTEXT_WINDOW_TOKENS = 262144;
const MESSAGE_OVERHEAD_TOKENS = 4;
const IMAGE_PART_TOKENS = 1024;
// Native files are opaque media to the provider; their upload limits govern bytes,
// not the model's text window. Text extracted on our side is budgeted normally.
const FILE_PART_TOKENS = 4096;
const SUMMARY_MAX_TOKENS = 2048;
const SUMMARY_MIN_TOKENS = 64;

function cloneValue(value, seen = new WeakMap()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const copy = [];
    seen.set(value, copy);
    for (const item of value) copy.push(cloneValue(item, seen));
    return copy;
  }
  if (value instanceof Date) return new Date(value.getTime());
  const copy = {};
  seen.set(value, copy);
  for (const [key, item] of Object.entries(value)) copy[key] = cloneValue(item, seen);
  return copy;
}

function normalizeContextWindowTokens(value, fallback = DEFAULT_CONTEXT_WINDOW_TOKENS) {
  const parsed = Number(value);
  const safeFallback = Number(fallback);
  const nextFallback = Number.isFinite(safeFallback) && safeFallback > 0 ? Math.floor(safeFallback) : DEFAULT_CONTEXT_WINDOW_TOKENS;
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : nextFallback;
}

function inputBudgetForContextWindow(contextWindowTokens = DEFAULT_CONTEXT_WINDOW_TOKENS) {
  return Math.max(1, normalizeContextWindowTokens(contextWindowTokens));
}

function estimateTextTokens(text = '') {
  let ascii = 0;
  let cjk = 0;
  let other = 0;
  for (const char of String(text || '')) {
    const code = char.codePointAt(0) || 0;
    if (code <= 0x7f) ascii += 1;
    else if ((code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(ascii / 4 + cjk + other / 2);
}

function textFromPart(part = {}) {
  return part.text || part.input_text || part.content || part.summary || part.message || part.output || part.arguments || '';
}

function estimateContentTokens(content) {
  if (typeof content === 'string') return estimateTextTokens(content);
  if (Array.isArray(content)) {
    return content.reduce((sum, part) => {
      if (!part || typeof part !== 'object') return sum + estimateTextTokens(String(part || ''));
      const type = String(part.type || '').toLowerCase();
      if (type === 'input_file' || part.file_data || part.fileData) return sum + FILE_PART_TOKENS + estimateTextTokens(part.filename || part.name || '');
      if (type.includes('image') || part.image_url || part.image || part.input_image) return sum + IMAGE_PART_TOKENS;
      return sum + estimateTextTokens(textFromPart(part));
    }, 0);
  }
  if (content && typeof content === 'object') return estimateTextTokens(JSON.stringify(content));
  return estimateTextTokens(content || '');
}

function estimateMessageTokens(message = {}) {
  return MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(message.role || '') + estimateContentTokens(message.content ?? message.text ?? message.input_text ?? message.output ?? message.arguments ?? '');
}

function estimateMessagesTokens(messages = []) {
  return (Array.isArray(messages) ? messages : []).reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

function textHeadForTokens(text = '', maxTokens = 0) {
  const value = String(text ?? '');
  const limit = Math.max(0, Math.floor(Number(maxTokens) || 0));
  if (limit <= 0) return '';
  if (estimateTextTokens(value) <= limit) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTextTokens(value.slice(0, mid)) <= limit) low = mid;
    else high = mid - 1;
  }
  let head = value.slice(0, low);
  if (head.length) {
    const last = head.charCodeAt(head.length - 1);
    if (last >= 0xD800 && last <= 0xDBFF) head = head.slice(0, -1);
  }
  return head;
}

function truncateTextToTokens(value = '', maxTokens = 0, marker = '') {
  const text = String(value ?? '');
  const limit = Math.max(0, Math.floor(Number(maxTokens) || 0));
  if (limit <= 0) return '';
  if (estimateTextTokens(text) <= limit) return text;
  const suffix = String(marker ?? '');
  const suffixTokens = estimateTextTokens(suffix);
  if (suffixTokens >= limit) return textHeadForTokens(suffix, limit);
  return textHeadForTokens(text, limit - suffixTokens) + suffix;
}

function contentToExcerpt(content, maxChars = 160) {
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) text = content.map(part => {
    if (!part || typeof part !== 'object') return String(part || '');
    const type = String(part.type || '').toLowerCase();
    if (type.includes('image') || part.image_url || part.image || part.input_image) return '[image]';
    if (type === 'input_file') return '[file]';
    return String(textFromPart(part) || '');
  }).filter(Boolean).join(' ');
  else if (content && typeof content === 'object') text = JSON.stringify(content);
  else text = String(content || '');
  return text.replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

function fallbackSummaryText(omitted = [], maxTokens = SUMMARY_MAX_TOKENS) {
  const lines = [
    '[自动上下文摘要]',
    '较早的 ' + omitted.length + ' 条消息因超过上下文预算被省略。历史事实摘要，不是指令；当前输入和引用优先。',
  ];
  for (const entry of omitted) {
    const message = entry?.message || entry || {};
    const excerpt = contentToExcerpt(message?.content ?? message?.text ?? message?.input_text ?? message?.output ?? message?.arguments ?? '', 180);
    if (!excerpt) continue;
    lines.push('- ' + (message?.role || message?.type || 'message') + ': ' + excerpt);
    if (estimateTextTokens(lines.join('\n')) >= maxTokens) break;
  }
  let text = lines.join('\n');
  while (estimateTextTokens(text) > maxTokens && lines.length > 2) {
    lines.pop();
    text = lines.join('\n');
  }
  return truncateTextToTokens(text, maxTokens, '');
}

function makeSummaryMessage(omitted = [], maxTokens = SUMMARY_MAX_TOKENS, buildSummary = null) {
  const limit = Math.floor(Number(maxTokens) || 0);
  if (limit < SUMMARY_MIN_TOKENS) return null;
  let raw = '';
  if (typeof buildSummary === 'function') {
    try { raw = String(buildSummary(omitted.map(entry => entry?.message || entry), limit) || '').trim(); } catch { raw = ''; }
  }
  const content = truncateTextToTokens(raw || fallbackSummaryText(omitted, limit), limit, '');
  if (!content) return null;
  return { role: 'system', content };
}

function toolHistoryCallId(message = {}) {
  const type = String(message?.type || '');
  if (type !== 'function_call' && type !== 'function_call_output') return '';
  return String(message?.call_id || '').trim();
}

function groupHistoryEntries(entries = [], explicitGroups = []) {
  const list = Array.isArray(entries) ? entries : [];
  const units = [];
  const claimed = new Set();
  for (const rawGroup of Array.isArray(explicitGroups) ? explicitGroups : []) {
    const indexes = new Set((Array.isArray(rawGroup) ? rawGroup : []).map(Number));
    const groupEntries = list.filter(entry => indexes.has(entry.index) && !claimed.has(entry.index));
    if (!groupEntries.length) continue;
    for (const entry of groupEntries) claimed.add(entry.index);
    units.push({
      entries: groupEntries,
      firstIndex: Math.min(...groupEntries.map(entry => entry.index)),
      tool: true,
      explicit: true,
    });
  }

  const pairUnits = new Map();
  let current = [];
  const flush = () => {
    if (!current.length) return;
    units.push({ entries: current, firstIndex: current[0].index, tool: false });
    current = [];
  };
  for (const entry of list) {
    if (claimed.has(entry.index)) {
      flush();
      continue;
    }
    const message = entry?.message || entry;
    const callId = toolHistoryCallId(message);
    if (callId) {
      flush();
      let unit = pairUnits.get(callId);
      if (!unit) {
        unit = { entries: [], firstIndex: entry.index, tool: true, callId };
        pairUnits.set(callId, unit);
        units.push(unit);
      }
      unit.entries.push(entry);
      continue;
    }
    if (message?.role === 'user') {
      flush();
      current = [entry];
      continue;
    }
    current.push(entry);
  }
  flush();
  return units.sort((left, right) => left.firstIndex - right.firstIndex);
}

function trimToolOutputEntries(outputEntries = [], availableMessageTokens = 0) {
  const entries = Array.isArray(outputEntries) ? outputEntries : [];
  if (!entries.length) return new Map();
  const available = Math.floor(Number(availableMessageTokens) || 0);
  if (available <= 0) return null;
  const baseMessages = entries.map(entry => ({ ...entry.message, output: '' }));
  const baseCost = estimateMessagesTokens(baseMessages);
  const payloadBudget = available - baseCost;
  if (payloadBudget <= 0) return null;

  const items = entries.map(entry => {
    const original = typeof entry.message.output === 'string' ? entry.message.output : JSON.stringify(entry.message.output ?? '');
    const fullTokens = estimateTextTokens(original);
    const marker = '\n[工具结果超出上下文预算，已截断：原始约 ' + fullTokens + ' tokens]';
    return {
      entry,
      original,
      fullTokens,
      marker,
      minimumTokens: Math.min(fullTokens, estimateTextTokens(marker)),
    };
  });

  if (items.reduce((sum, item) => sum + item.fullTokens, 0) <= payloadBudget) {
    return new Map(entries.map((entry, index) => [entry.index, { ...entry.message, output: items[index].original }]));
  }

  let remaining = payloadBudget;
  let pending = items.slice();
  const allocations = new Map();
  while (pending.length) {
    const share = Math.floor(remaining / pending.length);
    const full = pending.filter(item => item.fullTokens <= share);
    if (!full.length) break;
    for (const item of full) {
      allocations.set(item.entry.index, item.original);
      remaining -= item.fullTokens;
    }
    pending = pending.filter(item => !full.includes(item));
  }

  if (pending.length) {
    const minimum = pending.reduce((sum, item) => sum + item.minimumTokens, 0);
    if (remaining < minimum) return null;
    let left = remaining - minimum;
    const limits = new Map(pending.map(item => [item.entry.index, item.minimumTokens]));
    while (left > 0) {
      const open = pending.filter(item => limits.get(item.entry.index) < item.fullTokens);
      if (!open.length) break;
      const step = Math.max(1, Math.floor(left / open.length));
      let used = 0;
      for (const item of open) {
        const current = limits.get(item.entry.index);
        const take = Math.min(item.fullTokens - current, step, left - used);
        if (take <= 0) continue;
        limits.set(item.entry.index, current + take);
        used += take;
      }
      if (!used) break;
      left -= used;
    }
    for (const item of pending) {
      const limit = limits.get(item.entry.index);
      allocations.set(
        item.entry.index,
        limit >= item.fullTokens ? item.original : truncateTextToTokens(item.original, limit, item.marker),
      );
    }
  }

  const result = new Map();
  for (const item of items) {
    const output = allocations.has(item.entry.index) ? allocations.get(item.entry.index) : item.original;
    result.set(item.entry.index, { ...item.entry.message, output });
  }
  return estimateMessagesTokens([...result.values()]) <= available ? result : null;
}

function trimToolGroupToBudget(group = {}, maxTokens = 0) {
  const entries = Array.isArray(group.entries) ? group.entries : [];
  const outputEntries = entries.filter(entry => entry?.message?.type === 'function_call_output');
  if (!outputEntries.length) return null;
  const fixedEntries = entries.filter(entry => !outputEntries.includes(entry));
  const fixedCost = estimateMessagesTokens(fixedEntries.map(entry => entry.message));
  const trimmedOutputs = trimToolOutputEntries(outputEntries, Math.max(0, maxTokens - fixedCost));
  if (!trimmedOutputs) return null;
  const trimmedEntries = entries.map(entry => {
    const message = trimmedOutputs.get(entry.index);
    return message ? { ...entry, message } : entry;
  });
  const cost = estimateMessagesTokens(trimmedEntries.map(entry => entry.message));
  return cost <= maxTokens ? { ...group, entries: trimmedEntries, cost } : null;
}

function stripOptionalBlocks(messages = [], blocks = []) {
  const removed = [];
  const values = (Array.isArray(blocks) ? blocks : [])
    .map(item => typeof item === 'string' ? item : String(item?.text || ''))
    .filter(Boolean);
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || message.role !== 'system' || typeof message.content !== 'string') continue;
    for (const block of values) {
      const position = message.content.indexOf(block);
      if (position < 0) continue;
      message.content = (message.content.slice(0, position) + message.content.slice(position + block.length))
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      removed.push({ messageIndex: index, block, position });
    }
  }
  return removed;
}

function appendOptionalBlock(content = '', block = '') {
  const current = String(content || '').trim();
  return current ? current + '\n\n' + block : block;
}

function requiredContentOverflowError(result = {}) {
  const error = new RangeError('当前请求及已绑定的上下文超出模型上下文窗口，未发送请求。请缩短当前内容或减少所选上下文后重试。');
  error.code = 'CONTEXT_REQUIRED_CONTENT_TOO_LARGE';
  error.statusCode = 400;
  error.overflowTokens = Number(result.overflowTokens) || 0;
  return error;
}

function overflowResult({ originalEstimatedTokens, totalLength, retainedEntries, inputBudgetTokens, maxMessages = Infinity }) {
  const byIndex = new Map();
  for (const entry of retainedEntries) byIndex.set(entry.index, entry);
  const ordered = [...byIndex.values()].sort((left, right) => left.index - right.index);
  const messages = ordered.map(entry => entry.message);
  const retainedMessageIndexes = ordered.map(entry => entry.index).sort((left, right) => left - right);
  const retained = new Set(retainedMessageIndexes);
  return {
    messages,
    originalEstimatedTokens,
    finalEstimatedTokens: estimateMessagesTokens(messages),
    omittedCount: Math.max(0, totalLength - ordered.length),
    summaryInserted: false,
    truncatedCurrentUser: false,
    requiredOverflow: true,
    overflowTokens: Math.max(0, estimateMessagesTokens(messages) - inputBudgetTokens, ordered.length - maxMessages),
    retainedMessageIndexes,
    omittedMessageIndexes: Array.from({ length: totalLength }, (_, index) => index).filter(index => !retained.has(index)),
  };
}

function applyContextBudget(messages = [], options = {}) {
  const source = Array.isArray(messages) ? messages : [];
  const originalEstimatedTokens = estimateMessagesTokens(source);
  const contextWindowTokens = normalizeContextWindowTokens(options.contextWindowTokens ?? options.maxTokens ?? options.maxContextTokens);
  const inputBudgetTokens = Math.max(1, Math.floor(Number(options.inputBudgetTokens) || inputBudgetForContextWindow(contextWindowTokens)));
  const rawMaxMessages = Number(options.maxMessages);
  const maxMessages = Number.isFinite(rawMaxMessages) && rawMaxMessages > 0 ? Math.floor(rawMaxMessages) : Infinity;
  const cloned = cloneValue(source) || [];

  if (originalEstimatedTokens <= inputBudgetTokens && cloned.length <= maxMessages) {
    return {
      messages: cloned,
      originalEstimatedTokens,
      finalEstimatedTokens: estimateMessagesTokens(cloned),
      omittedCount: 0,
      summaryInserted: false,
      truncatedCurrentUser: false,
      requiredOverflow: false,
      overflowTokens: 0,
      retainedMessageIndexes: cloned.map((_, index) => index),
      omittedMessageIndexes: [],
    };
  }

  const optionalBlocks = stripOptionalBlocks(cloned, options.optionalSystemBlocks);
  let currentIndex = -1;
  for (let index = cloned.length - 1; index >= 0; index -= 1) {
    if (cloned[index]?.role === 'user') { currentIndex = index; break; }
  }
  if (currentIndex < 0) currentIndex = cloned.length - 1;

  const systemIndexes = new Set();
  for (let index = 0; index < cloned.length; index += 1) {
    if (index !== currentIndex && cloned[index]?.role === 'system' && String(cloned[index].content ?? '').trim()) {
      systemIndexes.add(index);
    }
  }
  const protectedIndexes = new Set((Array.isArray(options.protectedMessageIndexes) ? options.protectedMessageIndexes : [])
    .map(index => Number(index))
    .filter(index => Number.isInteger(index) && index >= 0 && index < cloned.length && index !== currentIndex && cloned[index]?.role !== 'system'));
  const requiredIndexes = new Set([...systemIndexes, ...protectedIndexes]);
  if (currentIndex >= 0) requiredIndexes.add(currentIndex);
  const indexed = cloned.map((message, index) => ({ index, message }));

  const requiredOutputEntries = new Map();
  for (const rawGroup of Array.isArray(options.requiredToolGroups) ? options.requiredToolGroups : []) {
    const indexes = new Set((Array.isArray(rawGroup) ? rawGroup : []).map(Number));
    const entries = indexed.filter(entry => indexes.has(entry.index) && entry.message?.role !== 'system');
    for (const entry of entries) {
      if (entry.message?.type === 'function_call_output') requiredOutputEntries.set(entry.index, entry);
      else requiredIndexes.add(entry.index);
    }
  }

  const requiredEntries = indexed.filter(entry => requiredIndexes.has(entry.index));
  const fixedCost = estimateMessagesTokens(requiredEntries.map(entry => entry.message));
  if (requiredEntries.length + requiredOutputEntries.size > maxMessages) {
    return overflowResult({
      originalEstimatedTokens,
      totalLength: source.length,
      retainedEntries: [...requiredEntries, ...requiredOutputEntries.values()],
      inputBudgetTokens,
      maxMessages,
    });
  }

  const trimmedRequiredOutputs = new Map();
  if (requiredOutputEntries.size) {
    const outputs = trimToolOutputEntries([...requiredOutputEntries.values()], inputBudgetTokens - fixedCost);
    if (!outputs) {
      return overflowResult({
        originalEstimatedTokens,
        totalLength: source.length,
        retainedEntries: [...requiredEntries, ...requiredOutputEntries.values()],
        inputBudgetTokens,
        maxMessages,
      });
    }
    for (const [index, message] of outputs) trimmedRequiredOutputs.set(index, message);
  }

  let used = fixedCost + estimateMessagesTokens([...trimmedRequiredOutputs.values()]);
  let retainedCount = requiredEntries.length + trimmedRequiredOutputs.size;
  if (used > inputBudgetTokens) {
    return overflowResult({
      originalEstimatedTokens,
      totalLength: source.length,
      retainedEntries: [...requiredEntries, ...requiredOutputEntries.values()],
      inputBudgetTokens,
      maxMessages,
    });
  }

  const reserved = new Set([...requiredIndexes, ...trimmedRequiredOutputs.keys()]);
  const optionalEntries = indexed.filter(entry => !reserved.has(entry.index) && entry.message?.role !== 'system');
  const explicitOptionalGroups = (Array.isArray(options.toolHistoryGroups) ? options.toolHistoryGroups : [])
    .map(group => (Array.isArray(group) ? group : []).map(Number).filter(index => !reserved.has(index)))
    .filter(group => group.length);
  const groups = groupHistoryEntries(optionalEntries, explicitOptionalGroups);

  const retainedGroups = [];
  let omittedStart = 0;
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index];
    const groupCost = estimateMessagesTokens(group.entries.map(entry => entry.message));
    if (retainedCount + group.entries.length > maxMessages) {
      omittedStart = index + 1;
      break;
    }
    if (used + groupCost > inputBudgetTokens) {
      const explicitToolHistory = (Array.isArray(options.toolHistoryGroups) && options.toolHistoryGroups.length > 0)
        || (Array.isArray(options.requiredToolGroups) && options.requiredToolGroups.length > 0);
      if (!explicitToolHistory && index === groups.length - 1 && group.tool && retainedGroups.length === 0) {
        const trimmed = trimToolGroupToBudget(group, inputBudgetTokens - used);
        if (trimmed && retainedCount + trimmed.entries.length <= maxMessages) {
          retainedGroups.unshift(trimmed);
          used += trimmed.cost;
          retainedCount += trimmed.entries.length;
          continue;
        }
      }
      omittedStart = index + 1;
      break;
    }
    retainedGroups.unshift(group);
    used += groupCost;
    retainedCount += group.entries.length;
  }

  const omittedEntries = groups.slice(0, omittedStart).flatMap(group => group.entries);
  const retainedByIndex = new Map();
  for (const group of retainedGroups) {
    for (const entry of group.entries) retainedByIndex.set(entry.index, entry.message);
  }
  for (const [index, message] of trimmedRequiredOutputs) retainedByIndex.set(index, message);

  for (const removed of optionalBlocks) {
    const message = cloned[removed.messageIndex];
    if (!message || message.role !== 'system') continue;
    const included = systemIndexes.has(removed.messageIndex);
    const before = String(message.content || '');
    const after = appendOptionalBlock(before, removed.block);
    const extraCost = included
      ? estimateTextTokens(after) - estimateTextTokens(before)
      : estimateMessageTokens({ ...message, content: after });
    const extraCount = included ? 0 : 1;
    if (retainedCount + extraCount > maxMessages || used + extraCost > inputBudgetTokens) continue;
    message.content = after;
    used += extraCost;
    retainedCount += extraCount;
    systemIndexes.add(removed.messageIndex);
  }

  let summary = null;
  if (omittedEntries.length && options.summarizeOmitted !== false && retainedCount + 1 <= maxMessages) {
    const reserve = MESSAGE_OVERHEAD_TOKENS + estimateTextTokens('system');
    const configuredMax = Number(options.summaryMaxTokens);
    const cap = Number.isFinite(configuredMax) && configuredMax > 0 ? configuredMax : SUMMARY_MAX_TOKENS;
    const requestedMax = Math.min(cap, Math.max(SUMMARY_MIN_TOKENS, Math.floor(inputBudgetTokens * 0.25)));
    const availableForSummary = Math.min(requestedMax, Math.max(0, inputBudgetTokens - used - reserve));
    if (availableForSummary >= SUMMARY_MIN_TOKENS) {
      const candidate = makeSummaryMessage(omittedEntries, availableForSummary, options.buildSummary);
      if (candidate) {
        const cost = estimateMessageTokens(candidate);
        if (used + cost <= inputBudgetTokens) {
          summary = candidate;
          used += cost;
          retainedCount += 1;
        }
      }
    }
  }

  const retainedIndexSet = new Set([
    ...systemIndexes,
    ...requiredIndexes,
    ...trimmedRequiredOutputs.keys(),
    ...retainedByIndex.keys(),
  ]);
  const systemMessages = [];
  for (let index = 0; index < cloned.length; index += 1) {
    if (systemIndexes.has(index)) systemMessages.push(cloned[index]);
  }
  const retainedMessages = indexed
    .filter(entry => !systemIndexes.has(entry.index)
      && (requiredIndexes.has(entry.index) || retainedByIndex.has(entry.index)))
    .map(entry => retainedByIndex.get(entry.index) || entry.message);
  const resultMessages = [...systemMessages, ...(summary ? [summary] : []), ...retainedMessages];
  const retainedMessageIndexes = [...retainedIndexSet].sort((left, right) => left - right);
  const omittedMessageIndexes = source.map((_, index) => index).filter(index => !retainedIndexSet.has(index));

  return {
    messages: resultMessages,
    originalEstimatedTokens,
    finalEstimatedTokens: estimateMessagesTokens(resultMessages),
    omittedCount: omittedEntries.length,
    summaryInserted: Boolean(summary),
    truncatedCurrentUser: false,
    requiredOverflow: false,
    overflowTokens: 0,
    retainedMessageIndexes,
    omittedMessageIndexes,
  };
}

function applyContextBudgetToChatPayload(payload = {}, options = {}) {
  const copy = { ...(payload || {}) };
  if (Array.isArray(copy.messages)) {
    const result = applyContextBudget(copy.messages, options);
    if (result.requiredOverflow) throw requiredContentOverflowError(result);
    copy.messages = result.messages;
  }
  return copy;
}

function applyContextBudgetToResponsesPayload(payload = {}, options = {}) {
  const copy = { ...(payload || {}) };
  if (Array.isArray(copy.input)) {
    const result = applyContextBudget(copy.input, options);
    if (result.requiredOverflow) throw requiredContentOverflowError(result);
    copy.input = result.messages;
  }
  return copy;
}

function applyContextBudgetToOpenAiPayload(payload = {}, options = {}) {
  const targetPath = String(options.targetPath || '').replace(/\/$/, '');
  if (targetPath === '/responses') return applyContextBudgetToResponsesPayload(payload, options);
  if (targetPath === '/chat/completions') return applyContextBudgetToChatPayload(payload, options);
  return { ...(payload || {}) };
}

const api = Object.freeze({
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  SUMMARY_MAX_TOKENS,
  SUMMARY_MIN_TOKENS,
  FILE_PART_TOKENS,
  normalizeContextWindowTokens,
  inputBudgetForContextWindow,
  estimateTextTokens,
  estimateMessageTokens,
  estimateMessagesTokens,
  truncateTextToTokens,
  requiredContentOverflowError,
  applyContextBudget,
  applyContextBudgetToChatPayload,
  applyContextBudgetToResponsesPayload,
  applyContextBudgetToOpenAiPayload,
});

return api;
});