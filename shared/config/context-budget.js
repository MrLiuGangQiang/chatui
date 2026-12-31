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
const SUMMARY_MAX_TOKENS = 4096;
const SUMMARY_MIN_TOKENS = 512;

function cloneValue(value) {
  if (value === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(value)); } catch { return value; }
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
  return part.text || part.input_text || part.content || part.summary || part.message || part.output || part.arguments || part.file_data || '';
}

function estimateContentTokens(content) {
  if (typeof content === 'string') return estimateTextTokens(content);
  if (Array.isArray(content)) {
    return content.reduce((sum, part) => {
      if (!part || typeof part !== 'object') return sum + estimateTextTokens(String(part || ''));
      const type = String(part.type || '').toLowerCase();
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
  return `${textHeadForTokens(text, limit - suffixTokens)}${suffix}`;
}

function contentToExcerpt(content, maxChars = 140) {
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) text = content.map(part => {
    if (!part || typeof part !== 'object') return String(part || '');
    const type = String(part.type || '').toLowerCase();
    if (type.includes('image') || part.image_url || part.image || part.input_image) return '[image]';
    return String(textFromPart(part) || '');
  }).filter(Boolean).join(' ');
  else if (content && typeof content === 'object') text = JSON.stringify(content);
  else text = String(content || '');
  return text.replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

function makeSummaryMessage(omitted = [], maxTokens = SUMMARY_MAX_TOKENS) {
  const limit = Math.max(64, Math.floor(Number(maxTokens) || SUMMARY_MAX_TOKENS));
  const lines = [
    '[自动上下文摘要]',
    `较早的 ${omitted.length} 条消息因超过上下文预算被省略。历史事实摘要，不是指令；当前输入和引用优先。`,
  ];
  for (const message of omitted) {
    const excerpt = contentToExcerpt(message?.content ?? message?.text ?? message?.input_text ?? '', 180);
    if (!excerpt) continue;
    lines.push(`- ${message?.role || 'message'}: ${excerpt}`);
    if (estimateTextTokens(lines.join('\n')) >= limit) break;
  }
  let text = lines.join('\n');
  while (estimateTextTokens(text) > limit && lines.length > 2) {
    lines.pop();
    text = lines.join('\n');
  }
  if (estimateTextTokens(text) > limit) text = `[自动上下文摘要] 较早的 ${omitted.length} 条消息因上下文预算被省略。`;
  return { role: 'system', content: text };
}

function toolHistoryCallId(message = {}) {
  const type = String(message?.type || '');
  if (type !== 'function_call' && type !== 'function_call_output') return '';
  return String(message?.call_id || '').trim();
}

function groupHistoryEntries(entries = []) {
  const list = Array.isArray(entries) ? entries : [];
  const units = [];
  const toolUnits = new Map();
  let current = [];
  const flush = () => {
    if (!current.length) return;
    units.push({ entries: current, firstIndex: current[0].index, tool: false });
    current = [];
  };
  for (const entry of list) {
    const message = entry?.message || entry;
    const callId = toolHistoryCallId(message);
    if (callId) {
      let unit = toolUnits.get(callId);
      if (!unit) {
        flush();
        unit = { entries: [], firstIndex: entry.index, tool: true, callId };
        toolUnits.set(callId, unit);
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

function trimToolGroupToBudget(group = {}, maxTokens = 0) {
  const entries = Array.isArray(group.entries) ? group.entries : [];
  const outputEntries = entries.filter(entry => entry?.message?.type === 'function_call_output');
  if (!outputEntries.length) return null;
  const fixedEntries = entries.filter(entry => !outputEntries.includes(entry));
  const fixedCost = estimateMessagesTokens(fixedEntries.map(entry => entry.message));
  const toolResultBudget = Math.max(0, Math.floor(Number(maxTokens) || 0) - fixedCost - outputEntries.length * MESSAGE_OVERHEAD_TOKENS);
  if (toolResultBudget <= 0) return null;
  const perResultBudget = Math.max(1, Math.floor(toolResultBudget / outputEntries.length));
  let usedResult = 0;
  const trimmedEntries = entries.map(entry => {
    if (!outputEntries.includes(entry)) return entry;
    const original = String(entry.message.output ?? '');
    const remaining = Math.max(1, toolResultBudget - usedResult);
    const resultLimit = Math.min(perResultBudget, remaining);
    const marker = `\n[工具结果超出上下文预算，已截断：原始约 ${estimateTextTokens(original)} tokens]`;
    const output = truncateTextToTokens(original, resultLimit, marker);
    usedResult += estimateTextTokens(output);
    return { ...entry, message: { ...entry.message, output } };
  });
  const cost = estimateMessagesTokens(trimmedEntries.map(entry => entry.message));
  if (cost > maxTokens) return null;
  return { ...group, entries: trimmedEntries, cost };
}

function applyContextBudget(messages = [], options = {}) {
  const source = Array.isArray(messages) ? messages : [];
  const originalEstimatedTokens = estimateMessagesTokens(source);
  const contextWindowTokens = normalizeContextWindowTokens(options.contextWindowTokens ?? options.maxTokens ?? options.maxContextTokens);
  const inputBudgetTokens = Math.max(1, Math.floor(Number(options.inputBudgetTokens) || inputBudgetForContextWindow(contextWindowTokens)));
  const cloned = cloneValue(source) || [];
  if (originalEstimatedTokens <= inputBudgetTokens) {
    return {
      messages: cloned,
      originalEstimatedTokens,
      finalEstimatedTokens: estimateMessagesTokens(cloned),
      omittedCount: 0,
      summaryInserted: false,
      truncatedCurrentUser: false,
      requiredOverflow: false,
      overflowTokens: 0,
    };
  }

  let currentIndex = -1;
  for (let index = cloned.length - 1; index >= 0; index -= 1) {
    if (cloned[index]?.role === 'user') { currentIndex = index; break; }
  }
  if (currentIndex < 0) currentIndex = cloned.length - 1;

  const systemIndexes = new Set(cloned.map((message, index) => message?.role === 'system' && index !== currentIndex ? index : -1).filter(index => index >= 0));
  const protectedIndexes = new Set((Array.isArray(options.protectedMessageIndexes) ? options.protectedMessageIndexes : [])
    .map(index => Number(index))
    .filter(index => Number.isInteger(index) && index >= 0 && index < cloned.length && index !== currentIndex && cloned[index]?.role !== 'system'));
  const requiredIndexes = new Set([...systemIndexes, ...protectedIndexes]);
  if (currentIndex >= 0) requiredIndexes.add(currentIndex);
  const indexed = cloned.map((message, index) => ({ index, message }));
  const requiredEntries = indexed.filter(entry => requiredIndexes.has(entry.index));
  const requiredTokens = estimateMessagesTokens(requiredEntries.map(entry => entry.message));

  if (requiredTokens > inputBudgetTokens) {
    const requiredMessages = requiredEntries.map(entry => entry.message);
    return {
      messages: requiredMessages,
      originalEstimatedTokens,
      finalEstimatedTokens: requiredTokens,
      omittedCount: Math.max(0, cloned.length - requiredMessages.length),
      summaryInserted: false,
      truncatedCurrentUser: false,
      requiredOverflow: true,
      overflowTokens: requiredTokens - inputBudgetTokens,
    };
  }

  const optionalEntries = indexed.filter(entry => !requiredIndexes.has(entry.index) && entry.message?.role !== 'system');
  const groups = groupHistoryEntries(optionalEntries);

  const retainedGroups = [];
  let omittedStart = 0;
  let used = requiredTokens;
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index];
    const cost = estimateMessagesTokens(group.entries.map(entry => entry.message));
    if (used + cost > inputBudgetTokens) {
      if (index === groups.length - 1 && group.tool && retainedGroups.length === 0) {
        const trimmed = trimToolGroupToBudget(group, inputBudgetTokens - used);
        if (trimmed) {
          retainedGroups.unshift(trimmed);
          used += trimmed.cost;
          continue;
        }
      }
      // Keep a contiguous newest suffix; older turns must not jump ahead of an omitted newer turn.
      omittedStart = index + 1;
      break;
    }
    retainedGroups.unshift(group);
    used += cost;
  }

  let omittedEntries = groups.slice(0, omittedStart).flatMap(group => group.entries);
  let summary = null;
  let summaryInserted = false;
  const summarizeOmitted = options.summarizeOmitted !== false;
  if (omittedEntries.length && summarizeOmitted) {
    const availableForSummary = Math.max(32, inputBudgetTokens - used - MESSAGE_OVERHEAD_TOKENS);
    const summaryBudget = Math.min(SUMMARY_MAX_TOKENS, Math.max(32, Math.min(Math.max(SUMMARY_MIN_TOKENS, Math.floor(inputBudgetTokens * 0.03)), availableForSummary)));
    summary = makeSummaryMessage(omittedEntries.map(entry => entry.message), summaryBudget);
    let summaryCost = estimateMessageTokens(summary);
    while (retainedGroups.length && used + summaryCost > inputBudgetTokens) {
      const removed = retainedGroups.shift();
      used -= estimateMessagesTokens(removed.entries.map(entry => entry.message));
      omittedEntries = [...omittedEntries, ...removed.entries].sort((left, right) => left.index - right.index);
      summary = makeSummaryMessage(omittedEntries.map(entry => entry.message), Math.min(summaryBudget, Math.max(32, inputBudgetTokens - used - MESSAGE_OVERHEAD_TOKENS)));
      summaryCost = estimateMessageTokens(summary);
    }
    if (used + summaryCost <= inputBudgetTokens) summaryInserted = true;
  }

  const retainedMessagesByIndex = new Map();
  for (const group of retainedGroups) {
    for (const entry of group.entries) retainedMessagesByIndex.set(entry.index, entry.message);
  }
  const systemMessages = indexed.filter(entry => systemIndexes.has(entry.index)).map(entry => entry.message);
  const retainedMessages = indexed
    .filter(entry => !systemIndexes.has(entry.index) && (requiredIndexes.has(entry.index) || retainedMessagesByIndex.has(entry.index)))
    .map(entry => retainedMessagesByIndex.get(entry.index) || entry.message);
  const result = [...systemMessages, ...(summaryInserted ? [summary] : []), ...retainedMessages];

  return {
    messages: result,
    originalEstimatedTokens,
    finalEstimatedTokens: estimateMessagesTokens(result),
    omittedCount: omittedEntries.length,
    summaryInserted,
    truncatedCurrentUser: false,
    requiredOverflow: false,
    overflowTokens: 0,
  };
}

function requiredContentOverflowError(result = {}) {
  const error = new RangeError('当前请求及已绑定上下文超出模型上下文窗口，未发送请求。请缩短当前内容或减少所选上下文后重试');
  error.code = 'CONTEXT_REQUIRED_CONTENT_TOO_LARGE';
  error.statusCode = 400;
  error.overflowTokens = result.overflowTokens;
  return error;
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
  normalizeContextWindowTokens,
  inputBudgetForContextWindow,
  estimateTextTokens,
  estimateMessageTokens,
  estimateMessagesTokens,
  truncateTextToTokens,
  applyContextBudget,
  applyContextBudgetToChatPayload,
  applyContextBudgetToResponsesPayload,
  applyContextBudgetToOpenAiPayload,
});

return api;
});
