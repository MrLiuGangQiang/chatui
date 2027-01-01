'use strict';

const { StringDecoder } = require('string_decoder');
const { limiter, withLimiter } = require('../../concurrency');
const { createUpstreamFetch, normalizeUpstreamErrorMessage, readUpstreamErrorDetails } = require('../../jobs/common');
const { normalizeExtraHeaders } = require('../../proxy/headers');
const { extractResponsesSources, webSourcesMarkdown } = require('../../proxy/responses-stream');
const contract = require('../../../shared/agent-contract');
const contextRecall = require('../../../shared/context-recall');
const { AGENT_INTERRUPTED_TURN_NOTICE } = contract;
const {
  AGENT_SYSTEM_PROMPT,
  AGENT_FINALIZE_NOTICE,
  CURRENT_TURN_SUPERSEDED_BOUNDARY,
  buildAgentSystemPrompt,
  workingNoteGuidance,
  currentDatePrompt,
  webSearchSystemContent,
  xmlText,
} = require('./prompt.service');
const {
  FOLLOW_UP_SUGGESTIONS_TIMEOUT_MS,
  buildFollowUpSuggestionsPayload,
  parseFollowUpSuggestions,
  followUpStructuredOutputUnsupported,
} = require('./follow-up.service');
const {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  applyContextBudgetToResponsesPayload,
  estimateTextTokens,
  inputBudgetForContextWindow,
} = require('../../../shared/config/context-budget');

const DEFAULT_UPSTREAM_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_ERROR_BYTES = 256 * 1024;
const MAX_EVIDENCE_RESOURCES = Math.max(1, Number(contract.AGENT_MAX_RESOURCES) || 64);

function webSearchUserContent(query = '') {
  return `请联网搜索并核实：\n${stringValue(query)}`;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value = '') {
  return String(value ?? '').trim();
}

function isInterruptedTurnStatus(value = '') {
  if (typeof contract.isInterruptedTurnStatus === 'function' && contract.isInterruptedTurnStatus(value)) return true;
  const status = stringValue(value);
  return status === '用户停止'
    || status === '任务已停止，请重新发送或继续新任务'
    || /^任务已停止(?:…)?(?:\s*已等待\s*\d+\s*秒…?)?$/.test(status);
}

function driverError(message, code = 'AGENT_UPSTREAM_FAILED', statusCode = 502, options = {}) {
  const error = new Error(String(message || '模型请求失败'));
  error.code = String(code || 'AGENT_UPSTREAM_FAILED');
  error.statusCode = Number(statusCode) || 502;
  if (options.cause) error.cause = options.cause;
  if (options.upstreamStatus) error.upstreamStatus = Number(options.upstreamStatus) || 0;
  if (options.upstreamCode) error.upstreamCode = String(options.upstreamCode || '');
  if (options.upstreamMessage) error.upstreamMessage = String(options.upstreamMessage || '');
  if (options.webSearchCandidateFailed === true) error.webSearchCandidateFailed = true;
  return error;
}

function abortError(message = '任务已停止') {
  const error = new Error(message);
  error.name = 'AbortError';
  error.code = 'AGENT_CANCELLED';
  error.statusCode = 499;
  error.cancelled = true;
  return error;
}

function isAbortOrTimeout(error, signal) {
  return !!signal?.aborted
    || error?.name === 'AbortError'
    || error?.cancelled === true
    || ['AGENT_CANCELLED', 'JOB_CANCELLED', 'JOB_STOPPED'].includes(String(error?.code || ''))
    || readUpstreamErrorDetails(error).codes.some(code => code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT');
}

function joinResponsesUrl(baseUrl = '') {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw driverError('缺少模型 Endpoint Base URL，请先在设置中配置。', 'AGENT_BASE_URL_REQUIRED', 400);
  let parsed;
  try {
    parsed = new URL(`${base}/responses`);
  } catch {
    throw driverError('模型 Endpoint 地址无效，请检查设置。', 'AGENT_BASE_URL_INVALID', 400);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw driverError('模型 Endpoint 地址必须使用 HTTP 或 HTTPS。', 'AGENT_BASE_URL_INVALID', 400);
  }
  return parsed.toString();
}

function joinChatCompletionsUrl(baseUrl = '') {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw driverError('缺少模型 Endpoint Base URL，请先在设置中配置。', 'AGENT_BASE_URL_REQUIRED', 400);
  let parsed;
  try {
    parsed = new URL(`${base}/chat/completions`);
  } catch {
    throw driverError('模型 Endpoint 地址无效，请检查设置。', 'AGENT_BASE_URL_INVALID', 400);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw driverError('模型 Endpoint 地址必须使用 HTTP 或 HTTPS。', 'AGENT_BASE_URL_INVALID', 400);
  }
  return parsed.toString();
}

function dataUrlForResource(resource = {}) {
  const raw = stringValue(resource.data);
  if (!raw) return '';
  const mime = stringValue(resource.mime).toLowerCase();
  if (!mime) throw driverError('图片或文件资源缺少 MIME 类型。', 'AGENT_RESOURCE_INVALID', 400);
  if (/^data:/i.test(raw)) {
    const comma = raw.indexOf(',');
    if (comma < 0) throw driverError('资源 data URL 无效。', 'AGENT_RESOURCE_INVALID', 400);
    const header = raw.slice(5, comma).split(';')[0].trim().toLowerCase();
    if (header !== mime) throw driverError('资源 data URL 类型与 MIME 不一致。', 'AGENT_RESOURCE_INVALID', 400);
    return raw;
  }
  const compact = raw.replace(/\s+/g, '');
  if (!compact) throw driverError('资源内容为空。', 'AGENT_RESOURCE_INVALID', 400);
  return `data:${mime};base64,${compact}`;
}

function estimateResourceBytes(resource = {}) {
  const raw = stringValue(resource.data);
  if (!raw) return 0;
  const payload = raw.includes(',') && /^data:/i.test(raw) ? raw.slice(raw.indexOf(',') + 1) : raw;
  const compact = payload.replace(/\s+/g, '');
  if (!compact) return 0;
  return Math.max(0, Math.floor(compact.length * 3 / 4));
}

function normalizeMessagePart(part = {}) {
  if (!isPlainObject(part)) return null;
  const type = stringValue(part.type);
  if (type === 'text' || type === 'input_text') {
    return { type: 'input_text', text: String(part.text ?? '') };
  }
  if (type === 'image_url' || type === 'input_image') {
    const rawImage = type === 'image_url' ? part.image_url : (part.image_url || part.url);
    const url = stringValue(isPlainObject(rawImage) ? rawImage.url : rawImage);
    if (!url) return null;
    const detail = stringValue((isPlainObject(rawImage) ? rawImage.detail : '') || part.detail);
    return {
      type: 'input_image',
      image_url: url,
      ...(['low', 'high', 'auto'].includes(detail) ? { detail } : {}),
    };
  }
  if (type === 'input_file') {
    const fileData = stringValue(part.file_data || part.fileData);
    if (!fileData) return null;
    const filename = stringValue(part.filename || part.name);
    if (!filename || filename.length > 240) return null;
    const detail = stringValue(part.detail).slice(0, 32);
    return {
      type: 'input_file',
      filename,
      file_data: fileData,
      ...(detail ? { detail } : {}),
    };
  }
  return null;
}

function normalizeMessageContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || !content.length) throw driverError('Agent 消息内容格式无效。', 'AGENT_RUN_INVALID', 400);
  const parts = content.map(normalizeMessagePart);
  if (parts.some(part => !part)) throw driverError('Agent 消息包含无效内容片段。', 'AGENT_RUN_INVALID', 400);
  return parts;
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(part => part?.type === 'input_text' || part?.type === 'text' ? String(part.text || '') : '')
    .filter(Boolean)
    .join('\n');
}
function manifestForResources(resources = []) {
  return {
    schema_version: 'agent_resource_manifest.v1',
    resources: (Array.isArray(resources) ? resources : []).map(resource => {
      const sourceIndex = Number(resource.sourceIndex);
      const referenceId = stringValue(resource.referenceId);
      const declaredBytes = Number(resource.bytes);
      const bytes = resource.data
        ? estimateResourceBytes(resource)
        : (Number.isSafeInteger(declaredBytes) && declaredBytes > 0 ? declaredBytes : 0);
      const declaredTextChars = Number(resource.textChars);
      const textChars = resource.text
        ? String(resource.text).length
        : (Number.isSafeInteger(declaredTextChars) && declaredTextChars > 0 ? declaredTextChars : 0);
      return {
        id: resource.id,
        type: resource.type,
        name: resource.name,
        mime: resource.mime,
        source: resource.source,
        ...(Number.isSafeInteger(sourceIndex) && sourceIndex > 0 && sourceIndex <= 100000 ? { sourceIndex } : {}),
        ...(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(referenceId) ? { referenceId } : {}),
        ...(Number(resource.width) > 0 ? { width: Math.floor(Number(resource.width)) } : {}),
        ...(Number(resource.height) > 0 ? { height: Math.floor(Number(resource.height)) } : {}),
        ...(resource.deferred === true ? { deferred: true } : {}),
        ...(bytes > 0 ? { bytes } : {}),
        ...(textChars > 0 ? {
          text_chars: textChars,
          ...(Number.isSafeInteger(Number(resource.textMeta?.totalChars)) && Number(resource.textMeta.totalChars) > 0
            ? { text_total_chars: Number(resource.textMeta.totalChars) }
            : {}),
          ...(resource.textMeta?.truncated === true || resource.textTruncated === true ? { text_truncated: true } : {}),
        } : {}),
        ...(resource.textUnavailable === true ? { text_unavailable: true } : {}),
      };
    }),
  };
}

function selectEvidenceResources(resources = []) {
  const list = Array.isArray(resources) ? resources : [];
  const current = list.filter(resource => resource.source === 'current');
  const quoted = list.filter(resource => resource.source === 'quoted');
  const context = list.filter(resource => resource.source === 'context');
  const selected = [];
  const seen = new Set();
  for (const resource of [...current, ...quoted, ...context]) {
    if (!resource?.id || resource.deferred === true || seen.has(resource.id)) continue;
    seen.add(resource.id);
    selected.push(resource);
    if (selected.length >= MAX_EVIDENCE_RESOURCES) break;
  }
  return selected;
}

function attachmentEvidence(resource, body = '') {
  const source = resource.source;
  const id = xmlText(resource.id).replace(/"/g, '&quot;');
  const kind = resource.type === 'file' ? '文件附件' : '图片';
  const label = { history: '历史', context: '上下文', quoted: '引用', current: '本轮' }[source];
  const details = [
    resource.sourceIndex ? `第 ${resource.sourceIndex} 张` : '',
    resource.referenceId ? `批次 ${resource.referenceId}` : '',
    source === 'history' ? '仅属于历史对话，不是本轮附件' : '',
  ].filter(Boolean);
  const title = `${label}${kind}：${resource.name}${details.length ? `（${details.join('，')}）` : ''}`;
  const content = body ? `${title}\n${body}` : title;
  return `<attachment source="${source}" id="${id}">\n${xmlText(content)}\n</attachment>`;
}

function inlineMediaKey(part = {}) {
  if (!isPlainObject(part)) return '';
  if (part.type === 'input_image') {
    const url = stringValue(part.image_url);
    return url ? `image:${url}` : '';
  }
  if (part.type === 'input_file') {
    const data = stringValue(part.file_data || part.fileData);
    return data ? `file:${data}` : '';
  }
  return '';
}

function resourceEvidenceParts(resources = [], options = {}) {
  const parts = [];
  const skipMedia = options.skipMedia instanceof Set ? options.skipMedia : new Set();
  const existingText = stringValue(options.existingText);
  for (const resource of Array.isArray(resources) ? resources : []) {
    if (!resource?.id || resource.deferred === true) continue;
    if (resource.type === 'image' && resource.data) {
      if (!existingText.includes(String(resource.id))) {
        parts.push({ type: 'input_text', text: attachmentEvidence(resource) });
      }
      const imageUrl = dataUrlForResource(resource);
      if (!skipMedia.has(`image:${imageUrl}`)) {
        parts.push({ type: 'input_image', image_url: imageUrl });
      }
      continue;
    }
    if (resource.type === 'file' && resource.data) {
      if (resource.textUnavailable === true || !existingText.includes(String(resource.id))) {
        const warning = resource.textUnavailable === true ? '\n[文件正文无法在服务端提取；请直接说明无法读取，不要猜测文件内容]' : '';
        parts.push({ type: 'input_text', text: attachmentEvidence(resource) + warning });
      }
      const fileData = dataUrlForResource(resource);
      if (!skipMedia.has(`file:${fileData}`)) {
        parts.push({ type: 'input_file', filename: resource.name, file_data: fileData });
      }
      continue;
    }
    if (resource.type === 'file' && resource.text) {
      const sourceText = String(resource.text);
      const totalChars = Math.max(0, Number(resource.textMeta?.totalChars) || sourceText.length);
      const truncated = resource.textMeta?.truncated === true || resource.textTruncated === true || totalChars > sourceText.length;
      parts.push({
        type: 'input_text',
        text: `${attachmentEvidence(resource, sourceText)}${truncated ? `\n[源文件正文在入站前已截断：当前仅有 ${sourceText.length} / ${totalChars} 字符]` : ''}`,
      });
    }
  }
  return parts;
}

function historyImageIndexPart(resources, canRead) {
  const images = (Array.isArray(resources) ? resources : [])
    .filter(resource => resource?.id && resource.type === 'image');
  if (!images.length) return null;
  const groups = new Map();
  for (const resource of images) {
    const referenceId = stringValue(resource.referenceId);
    const group = groups.get(referenceId) || [];
    group.push(resource);
    groups.set(referenceId, group);
  }
  const lines = [];
  for (const [referenceId, group] of groups) {
    const ranked = group.map((resource, index) => {
      const declared = Number(resource.sourceIndex);
      return {
        resource,
        ordinal: Number.isSafeInteger(declared) && declared > 0 ? declared : index + 1,
      };
    }).sort((left, right) => left.ordinal - right.ordinal);
    const entries = ranked.map(({ resource, ordinal }) =>
      `第 ${ordinal} 张 ${resource.id}（${resource.deferred === true ? '未加载' : '已加载'}）`
    );
    lines.push(`${referenceId ? `批次 ${referenceId}，` : ''}共 ${ranked.length} 张：${entries.join('；')}`);
  }
  const hasDeferred = images.some(resource => resource.deferred === true);
  const guidance = hasDeferred && canRead ? '\n明确指代的未加载图片需先用 resource_read 读取。' : '';
  return {
    type: 'input_text',
    text: `<history_images>\n${xmlText(lines.join('\n'))}\n</history_images>${guidance}`,
  };
}

function historyFileIndexPart(resources, canRead) {
  const files = (Array.isArray(resources) ? resources : [])
    .filter(resource => resource?.id && resource.type === 'file');
  if (!files.length) return null;
  const lines = files.map(resource =>
    `${resource.deferred === true ? '未加载' : '已加载'}：${resource.name}（文件 ID：${resource.id}）`
  );
  const hasDeferred = files.some(resource => resource.deferred === true);
  const guidance = hasDeferred && canRead ? '\n明确指代的未加载文件需先用 resource_read 读取。' : '';
  return {
    type: 'input_text',
    text: `<history_files>\n${xmlText(lines.join('\n'))}\n</history_files>${guidance}`,
  };
}
function historyMarkerResourceId(part = {}) {
  if (!part || part.type !== 'input_text' || typeof part.text !== 'string') return '';
  if (typeof contract.parseHistoryResourceMarker === 'function') {
    return contract.parseHistoryResourceMarker(part.text);
  }
  const match = /^\[\[chatui-history-resource:([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\]\]$/.exec(part.text);
  return match ? match[1] : '';
}

function buildAgentInput(request, options) {
  return assembleAgentInput(request, options).input;
}

function assembleAgentInput(request = {}, { now = new Date(), deferredHistoryIds = null, turnTools = [], mcpInstructions = [], workingNote = '' } = {}) {
  if (!Array.isArray(request.messages) || !Array.isArray(request.resources)) {
    throw driverError('Agent 请求缺少合法消息或资源数组。', 'AGENT_RUN_INVALID', 400);
  }
  if (!Array.isArray(mcpInstructions)) {
    throw driverError('MCP 服务与使用规范格式无效。', 'AGENT_RUN_INVALID', 400);
  }

  const rawMessages = request.messages;
  const resources = request.resources;
  for (const resource of resources) {
    if (!isPlainObject(resource)
      || typeof resource.id !== 'string' || !resource.id.trim()
      || typeof resource.name !== 'string' || !resource.name.trim()
      || typeof resource.mime !== 'string' || !resource.mime.trim()
      || !['image', 'file'].includes(resource.type)
      || !['current', 'quoted', 'history', 'context'].includes(resource.source)) {
      throw driverError('Agent 资源描述无效。', 'AGENT_RESOURCE_INVALID', 400);
    }
  }
  const resourceById = new Map(resources.map(resource => [resource.id, resource]));
  const canRead = turnTools.some(tool => tool.name === contract.AGENT_TOOL_NAMES.resourceRead);
  const systemTexts = [];
  const historySummaryTexts = [];
  let conversation = [];
  const usedHistoryResourceIds = new Set();
  const protectedMessages = new Set();
  const requiredHistoryIds = new Set();
  // Only history hydrated during this Run becomes required. Other history
  // evidence remains optional and is removed by the unified token budget.
  for (const id of deferredHistoryIds || []) {
    const resource = resourceById.get(id);
    if (!resource || resource.deferred === true) continue;
    requiredHistoryIds.add(id);
  }
  for (const message of rawMessages) {
    if (!message || !['system', 'user', 'assistant'].includes(message.role)) {
      throw driverError('Agent 消息角色无效。', 'AGENT_RUN_INVALID', 400);
    }
    const content = normalizeMessageContent(message.content);
    if (message.role === 'assistant' && isInterruptedTurnStatus(messageText(content))) continue;
    if (message.role === 'system') {
      const text = messageText(content).trim();
      if (text) {
        if (text.startsWith('[较早历史结构化摘要]')) historySummaryTexts.push(text);
        else systemTexts.push(text);
      }
      continue;
    }
    let messageContent = content;
    let protectHistory = false;
    if (Array.isArray(content)) {
      const keptParts = [];
      const historyResources = [];
      for (const part of content) {
        const resourceId = historyMarkerResourceId(part);
        if (!resourceId) {
          keptParts.push(part);
          continue;
        }
        const resource = resourceById.get(resourceId);
        if (message.role !== 'user'
          || message === rawMessages.at(-1)
          || !resource
          || resource.source !== 'history'
          || usedHistoryResourceIds.has(resourceId)) continue;
        historyResources.push(resource);
        if (requiredHistoryIds.has(resourceId)) protectHistory = true;
        usedHistoryResourceIds.add(resourceId);
      }
      if (historyResources.length) {
        const existingMedia = new Set(keptParts.map(inlineMediaKey).filter(Boolean));
        const existingText = messageText(keptParts);
        const imageIndexPart = historyImageIndexPart(historyResources, canRead);
        if (imageIndexPart) keptParts.push(imageIndexPart);
        const fileIndexPart = historyFileIndexPart(historyResources, canRead);
        if (fileIndexPart) keptParts.push(fileIndexPart);
        const injected = resourceEvidenceParts(historyResources, {
          skipMedia: existingMedia,
          existingText,
        });
        keptParts.push(...injected);
      }
      if (!keptParts.length) {
        keptParts.push({ type: 'input_text', text: message.role === 'user' ? '已发送附件' : '历史回复' });
      }
      messageContent = keptParts;
    }
    const assembled = { role: message.role, content: messageContent };
    if (protectHistory) protectedMessages.add(assembled);
    conversation.push(assembled);
  }
  for (const id of requiredHistoryIds) {
    if (!usedHistoryResourceIds.has(id)) throw driverError('历史附件缺少原始消息。', 'AGENT_RESOURCE_INVALID', 400);
  }

  const closedConversation = [];
  for (const message of conversation) {
    if (message.role === 'user' && closedConversation.at(-1)?.role === 'user') {
      closedConversation.push({ role: 'assistant', content: AGENT_INTERRUPTED_TURN_NOTICE });
    }
    closedConversation.push(message);
  }
  conversation = closedConversation;

  const lastUserIndex = (() => {
    for (let index = conversation.length - 1; index >= 0; index -= 1) {
      if (conversation[index]?.role === 'user') return index;
    }
    return -1;
  })();
  const currentFollowsInterruptedBoundary = lastUserIndex >= 2
    && conversation[lastUserIndex - 1]?.role === 'assistant'
    && messageText(conversation[lastUserIndex - 1].content).trim() === AGENT_INTERRUPTED_TURN_NOTICE
    && conversation[lastUserIndex - 2]?.role === 'user';
  const hasInputResources = resources.some(resource => resource.source === 'current' || resource.source === 'quoted');
  const hasDeferredInputResources = resources.some(resource => resource.deferred === true
    && (resource.source === 'current' || resource.source === 'quoted'));
  const hasHistoryResources = resources.some(resource => resource.source === 'history');
  if (lastUserIndex > 0) {
    const prompt = messageText(conversation[lastUserIndex].content).trim();
    const resolved = prompt ? contextRecall.resolveHistoricalReference({
      messages: conversation.slice(0, lastUserIndex).map((message, index) => ({
        role: message.role,
        content: message.content,
        sourceIndex: index,
      })),
      prompt,
    }) : null;
    if (resolved?.status === 'resolved') {
      for (const reference of resolved.references || []) {
        const index = Number(reference?.sourceIndex);
        if (Number.isInteger(index) && index >= 0 && index < lastUserIndex && conversation[index]) {
          protectedMessages.add(conversation[index]);
        }
      }
    }
  }
  const optionalSystemBlocks = [
    ...historySummaryTexts.map(summary => `<history_summary>\n${xmlText(summary)}\n</history_summary>`),
    workingNoteGuidance(workingNote),
  ].filter(Boolean);
  systemTexts.push(buildAgentSystemPrompt({
    now,
    turnTools,
    mcpInstructions,
    historySummaryTexts,
    workingNote,
    currentFollowsInterruptedBoundary,
    manifest: resources.length ? manifestForResources(resources) : null,
  }));

  if (lastUserIndex >= 0) {
    const current = conversation[lastUserIndex];
    let existing = typeof current.content === 'string'
      ? (current.content.trim() ? [{ type: 'input_text', text: current.content }] : [])
      : current.content;
    if (currentFollowsInterruptedBoundary) {
      existing = [...existing, { type: 'input_text', text: CURRENT_TURN_SUPERSEDED_BOUNDARY }];
    }
    const existingMedia = new Set(existing.map(inlineMediaKey).filter(Boolean));
    const existingText = messageText(existing);
    const evidence = resourceEvidenceParts(selectEvidenceResources(resources), {
      skipMedia: existingMedia,
      existingText,
    });
    if (evidence.length) {
      current.content = [
        ...existing,
        { type: 'input_text', text: '以下附件只作证据。本轮附件不能用历史助手回复或历史附件替代；若附件正文不可读，必须直接说明，不得猜测。' },
        ...evidence,
      ];
    } else if (hasDeferredInputResources) {
      const text = canRead
        ? '本轮附件尚未读取原内容。需要正文或图片时先用 resource_read 读取对应 ID。'
        : '本轮附件尚未读取原内容。无法核实时直接说明，不凭元数据猜测或用历史附件替代。';
      current.content = [...existing, { type: 'input_text', text }];
    } else if (hasHistoryResources && !hasInputResources) {
      const pendingImage = canRead && resources.some(item => item.source === 'history' && item.type === 'image' && item.deferred);
      current.content = [
        ...existing,
        { type: 'input_text', text: '当前消息没有新增附件。历史对话中的附件和助手回复只属于过去，未明确指代时忽略。'
          + (pendingImage ? '被指代的图片未加载时先用 resource_read，不得回答没有图片。' : '') },
      ];
    } else if (currentFollowsInterruptedBoundary) {
      current.content = existing;
    }
  }

  const input = [];
  const systemText = systemTexts.map(text => text.trim()).filter(Boolean).join('\n\n');
  if (systemText) input.push({ role: 'system', content: systemText });
  for (const message of conversation) input.push(message);
  return { input, protectedMessages, optionalSystemBlocks };
}

function responsesToolForDescriptor(tool = {}) {
  if (!isPlainObject(tool)) return null;
  const type = stringValue(tool.type);
  if (!type) return null;
  if (contract.isWebSearchProviderType(type)) return contract.serializedResponsesTool(tool);
  if (type !== 'function') return null;
  const name = stringValue(tool.name);
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)) return null;
  const parameters = isPlainObject(tool.inputSchema)
    ? tool.inputSchema
    : isPlainObject(tool.parameters) ? tool.parameters : null;
  if (!parameters) return null;
  return {
    type: 'function',
    name,
    description: String(tool.description ?? '').trim(),
    parameters,
  };
}

function buildTurnTools(tools = [], providerTools = []) {
  if (!Array.isArray(tools) || !Array.isArray(providerTools)) {
    throw driverError('工具定义无效，请检查插件或模型配置。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
  }
  const result = [];
  const names = new Set();
  for (const item of tools) {
    const tool = responsesToolForDescriptor({ ...(isPlainObject(item) ? item : {}), type: 'function' });
    if (!tool) {
      throw driverError('工具定义无效，请检查插件或模型配置。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
    }
    if (names.has(tool.name)) {
      throw driverError('工具定义中存在重复名称。', 'AGENT_TOOL_DUPLICATE', 400);
    }
    names.add(tool.name);
    result.push(tool);
  }
  for (const item of providerTools) {
    if (!isPlainObject(item) || !contract.isWebSearchProviderType(item.type)) {
      throw driverError('原生工具定义无效。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
    }
    const tool = responsesToolForDescriptor(item);
    if (!tool || !contract.isWebSearchProviderType(tool.type)) {
      throw driverError('原生工具定义无效。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
    }
    if (names.has(tool.type)) {
      throw driverError('工具定义中存在重复名称。', 'AGENT_TOOL_DUPLICATE', 400);
    }
    names.add(tool.type);
    result.push(tool);
  }
  if (result.some(tool => contract.isDeepSeekWebProviderType(tool.type))
    && result.some(tool => tool.type === 'web_search')) {
    throw driverError('DeepSeek 联网工具不能与 web_search 同时声明。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
  }
  return result;
}

function buildResponsesPayload({ request, input, tools = [], requireToolCall = false, modelOverride = '' } = {}) {
  const model = stringValue(modelOverride || request?.model?.agent || request?.model?.chat);
  if (!model) throw driverError('请先选择 Agent 模型或聊天模型。', 'AGENT_MODEL_REQUIRED', 400);
  const payload = {
    model,
    input,
    // Prefer streaming, but keep the response mode authoritative: the driver
    // also accepts a complete JSON response and delivers it as one text block.
    stream: true,
  };
  if (tools.length) {
    if (contract.utf8ByteLength(JSON.stringify(tools)) > contract.AGENT_TOOL_DEFINITION_BUDGET) {
      throw driverError(
        '本轮工具定义超过 512 KiB 上限，请减少启用工具或缩小 MCP 目录后重试。',
        'AGENT_TOOL_DEFINITION_BUDGET_EXCEEDED',
        400,
      );
    }
    payload.tools = tools;
    if (requireToolCall === true) payload.tool_choice = 'required';
  }
  const options = request?.options || {};
  if (typeof options.reasoningEnabled !== 'boolean') {
    throw driverError('思考强度配置无效，请重新选择思考强度后重试。', 'AGENT_RUN_INVALID', 400);
  }
  if (options.reasoningEnabled) {
    if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(options.reasoningEffort)) {
      throw driverError('思考强度配置无效，请重新选择思考强度后重试。', 'AGENT_RUN_INVALID', 400);
    }
    payload.reasoning = {
      effort: options.reasoningEffort,
      summary: 'auto',
    };
  } else {
    payload.reasoning = { effort: 'none' };
  }
  return payload;
}

function parseSseBlock(block = '') {
  let eventName = '';
  const dataLines = [];
  for (const rawLine of String(block || '').split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    if (rawLine.startsWith('event:')) {
      eventName = rawLine.slice(6).trim();
      continue;
    }
    if (rawLine.startsWith('data:')) {
      dataLines.push(rawLine.slice(5).replace(/^ /, ''));
    }
  }
  if (!dataLines.length) return null;
  return { event: eventName, data: dataLines.join('\n') };
}

function mergeSources(target, values) {
  const seen = new Set(target.map(source => source.url));
  for (const value of Array.isArray(values) ? values : []) {
    const url = stringValue(value?.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    target.push({
      url,
      title: stringValue(value?.title || value?.name || url).slice(0, 240),
    });
  }
  return target;
}

function usageNumbers(rawUsage = {}) {
  const usage = isPlainObject(rawUsage) ? rawUsage : {};
  const promptTokens = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0);
  const completionTokens = Number(usage.output_tokens ?? usage.completion_tokens ?? 0);
  const totalTokens = Number(usage.total_tokens ?? (promptTokens + completionTokens));
  return {
    prompt_tokens: Number.isFinite(promptTokens) ? Math.max(0, Math.floor(promptTokens)) : 0,
    completion_tokens: Number.isFinite(completionTokens) ? Math.max(0, Math.floor(completionTokens)) : 0,
    total_tokens: Number.isFinite(totalTokens) ? Math.max(0, Math.floor(totalTokens)) : 0,
  };
}

function normalizedPhase(value) {
  return stringValue(value).toLowerCase();
}

function isCommentaryPhase(value) {
  return normalizedPhase(value) === 'commentary';
}

function isTextPartType(value) {
  return ['output_text', 'text', 'input_text'].includes(String(value || ''));
}

function hasPhasedTextOutput(items = []) {
  for (const item of Array.isArray(items) ? items : []) {
    if (!isPlainObject(item)) continue;
    const type = String(item.type || '');
    if (!['message', 'output_text', 'text'].includes(type)) continue;
    if (normalizedPhase(item.phase)) return true;
    if (type === 'message' && Array.isArray(item.content)) {
      if (item.content.some(part => isPlainObject(part) && isTextPartType(part.type) && normalizedPhase(part.phase))) return true;
    }
  }
  return false;
}

function responseTextFromOutput(response = {}, items = []) {
  const itemText = textFromOutputItems(items);
  if (hasPhasedTextOutput(items)) return itemText;
  return typeof response?.output_text === 'string' && response.output_text
    ? response.output_text
    : itemText;
}

function finalAnswerPhaseFromOutput(items = []) {
  for (const item of Array.isArray(items) ? items : []) {
    if (!isPlainObject(item)) continue;
    const type = String(item.type || '');
    if (!['message', 'output_text', 'text'].includes(type)) continue;
    if (normalizedPhase(item.phase) === 'final_answer') return 'final_answer';
    if (type === 'message' && Array.isArray(item.content)) {
      const hasFinalAnswerPart = item.content.some(part => (
        isPlainObject(part)
        && isTextPartType(part.type)
        && normalizedPhase(part.phase) === 'final_answer'
      ));
      if (hasFinalAnswerPart) return 'final_answer';
    }
  }
  return '';
}

function textFromOutputItems(items = []) {
  const parts = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!isPlainObject(item)) continue;
    if (isCommentaryPhase(item.phase)) continue;
    if (item.type === 'message') {
      if (typeof item.content === 'string') {
        if (item.content) parts.push(item.content);
      } else if (Array.isArray(item.content)) {
        for (const part of item.content) {
          if (!isPlainObject(part)) throw invalidModelOutput();
          if (isCommentaryPhase(part.phase)) continue;
          if (isTextPartType(part.type)) {
            if (part.text !== undefined && typeof part.text !== 'string') throw invalidModelOutput();
            const text = part.text || '';
            if (text) parts.push(text);
          }
        }
      } else if (item.content !== undefined) {
        throw invalidModelOutput();
      }
      continue;
    }
    if (['output_text', 'text'].includes(String(item.type || ''))) {
      const rawText = item.text ?? item.output_text;
      if (rawText !== undefined && typeof rawText !== 'string') throw invalidModelOutput();
      const text = rawText || '';
      if (text) parts.push(text);
    }
  }
  return parts.join('');
}

function reasoningSummaryFromOutputItems(items = []) {
  const summaryParts = [];
  const reasoningParts = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!isPlainObject(item) || item.type !== 'reasoning') continue;
    const summary = item.summary;
    if (typeof summary === 'string') {
      if (summary.trim()) summaryParts.push(summary);
    } else if (Array.isArray(summary)) {
      for (const part of summary) {
        if (typeof part === 'string') {
          if (part.trim()) summaryParts.push(part);
        } else if (isPlainObject(part)) {
          const text = stringValue(part.text ?? part.summary_text ?? part.content);
          if (text && ['summary_text', 'text'].includes(String(part.type || 'summary_text'))) summaryParts.push(text);
        }
      }
    }
    if (typeof item.content === 'string') {
      if (item.content.trim()) reasoningParts.push(item.content);
    } else if (Array.isArray(item.content)) {
      for (const part of item.content) {
        if (!isPlainObject(part) || !['reasoning_text', 'text'].includes(String(part.type || ''))) continue;
        if (part.text !== undefined && typeof part.text !== 'string') throw invalidModelOutput();
        if (part.text) reasoningParts.push(part.text);
      }
    }
  }
  const summaryText = summaryParts.join('\n').trim();
  const reasoningText = reasoningParts.join('').trim();
  return [summaryText, reasoningText].filter(Boolean).join('\n').trim();
}

function invalidModelOutput(message = 'AI 没有返回完整有效的内容，请重试；如果反复失败，请切换模型。') {
  return driverError(message, 'AGENT_MODEL_OUTPUT_INVALID', 502);
}


function parseFunctionArguments(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw invalidModelOutput();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalidModelOutput();
  }
  if (!isPlainObject(parsed)) throw invalidModelOutput();
  return raw;
}

function assertCompletedCall(item) {
  // Older gateways omit status. An explicit non-completed status on a terminal
  // item must not be overridden by the enclosing response or by argument deltas.
  if (item.status !== undefined && item.status !== 'completed') throw invalidModelOutput();
}

function functionCallsFromOutputItems(items = [], argsByItem = new Map(), round = 1) {
  const calls = [];
  const seen = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    if (!isPlainObject(item) || item.type !== 'function_call') continue;
    assertCompletedCall(item);
    const callId = typeof item.call_id === 'string' ? item.call_id.trim() : '';
    if (!callId || callId.length > 256) throw invalidModelOutput();
    if (seen.has(callId)) throw invalidModelOutput();
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)) throw invalidModelOutput();
    const streamed = argsByItem.get(item.id) ?? argsByItem.get(item.call_id);
    const rawArgs = typeof item.arguments === 'string' && item.arguments.trim()
      ? item.arguments
      : streamed;
    const parsedArgs = parseFunctionArguments(rawArgs);
    seen.add(callId);
    calls.push({ callId, name, arguments: parsedArgs });
  }
  return calls;
}

function nativeWebSearchPhase(statusValue) {
  const status = typeof statusValue === 'string' ? statusValue.trim().toLowerCase() : '';
  if (status === 'completed') return 'completed';
  if (status === 'failed' || status === 'incomplete') return 'failed';
  if (status === 'in_progress' || status === 'searching') return 'running';
  return '';
}

function nativeToolsFromOutputItems(items = []) {
  const tools = [];
  const seen = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!isPlainObject(item)) throw invalidModelOutput();
    const type = typeof item.type === 'string' ? item.type : '';
    if (!['web_search_call', 'web_search_preview_call'].includes(type)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || id.length > 128) throw invalidModelOutput();
    const rawStatus = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
    let phase = nativeWebSearchPhase(rawStatus);
    if (!phase && !rawStatus) phase = item.error ? 'failed' : 'completed';
    if (!phase) throw invalidModelOutput();
    const native = { id, type: 'web_search', phase };
    if (seen.has(id)) tools[seen.get(id)] = native;
    else {
      seen.set(id, tools.length);
      tools.push(native);
    }
  }
  return tools;
}

function assertOutputItems(items) {
  if (!Array.isArray(items)) throw invalidModelOutput();
  if (items.some(item => !isPlainObject(item))) throw invalidModelOutput();
  return items;
}

const DSML_BLOCK_TAGS = new Set([
  'calls',
  'invoke',
  'parameter',
  'parameters',
  'arguments',
  'function',
  'function_call',
  'functioncalls',
  'tool',
  'tool_call',
  'toolcalls',
]);
const DSML_CALL_CONTAINER_TAGS = new Set([
  'calls',
  'function_calls',
  'functioncalls',
  'tool_calls',
  'toolcalls',
  'tool',
]);

function isDsmlBar(value = '') {
  return value === '|' || value === '｜';
}

function isDsmlBlockTag(name = '') {
  const value = String(name || '').toLowerCase();
  return DSML_BLOCK_TAGS.has(value) || value.endsWith('_calls') || value.endsWith('-calls');
}

function isDsmlCallContainerTag(name = '') {
  return DSML_CALL_CONTAINER_TAGS.has(String(name || '').toLowerCase());
}

function isDsmlCallRoot(tag) {
  if (!tag || tag.closing) return false;
  return tag.name === 'invoke' || isDsmlCallContainerTag(tag.name);
}

function parseDsmlAttributes(raw = '') {
  const input = String(raw || '');
  const attributes = Object.create(null);
  let index = 0;
  while (index < input.length) {
    while (index < input.length && /\s/.test(input[index])) index += 1;
    if (index >= input.length) break;
    const nameStart = index;
    while (index < input.length && /[A-Za-z0-9_-]/.test(input[index])) index += 1;
    if (index === nameStart) return null;
    const name = input.slice(nameStart, index).toLowerCase();
    while (index < input.length && /\s/.test(input[index])) index += 1;
    if (input[index] !== '=') return null;
    index += 1;
    while (index < input.length && /\s/.test(input[index])) index += 1;
    let value = '';
    if (input[index] === '"' || input[index] === "'") {
      const quote = input[index];
      index += 1;
      const valueStart = index;
      while (index < input.length && input[index] !== quote) index += 1;
      if (index >= input.length) return null;
      value = input.slice(valueStart, index);
      index += 1;
    } else {
      const valueStart = index;
      while (index < input.length && !/[\s"'=<>`]/.test(input[index])) index += 1;
      if (index === valueStart) return null;
      value = input.slice(valueStart, index);
    }
    attributes[name] = value;
  }
  return attributes;
}

function parseDsmlTagAt(source = '', start = 0) {
  const input = String(source || '');
  if (input[start] !== '<') return null;
  let index = start + 1;
  const skipSpace = () => {
    while (index < input.length && /\s/.test(input[index])) index += 1;
  };
  skipSpace();
  let closing = false;
  if (index < input.length && input[index] === '/') {
    closing = true;
    index += 1;
    skipSpace();
  }
  let leadingBars = 0;
  while (leadingBars < 2 && index < input.length && isDsmlBar(input[index])) {
    leadingBars += 1;
    index += 1;
    skipSpace();
  }
  if (!leadingBars) {
    return index >= input.length ? { status: 'partial', matchedDsml: false } : null;
  }
  const marker = 'DSML';
  let matched = 0;
  while (matched < marker.length && index < input.length) {
    if (input[index].toUpperCase() !== marker[matched]) break;
    matched += 1;
    index += 1;
  }
  if (matched < marker.length) {
    if (index >= input.length) return { status: 'partial', matchedDsml: matched > 0 };
    return null;
  }
  if (index >= input.length) return { status: 'partial', matchedDsml: true };
  if (/[A-Za-z0-9_]/.test(input[index])) return null;
  skipSpace();
  let trailingBars = 0;
  while (trailingBars < 2 && index < input.length && isDsmlBar(input[index])) {
    trailingBars += 1;
    index += 1;
    skipSpace();
  }
  if (!trailingBars) {
    return index >= input.length ? { status: 'partial', matchedDsml: true } : null;
  }
  if (index >= input.length) return { status: 'partial', matchedDsml: true };
  if (input[index] === '>') {
    return {
      status: 'complete',
      end: index + 1,
      tag: { closing, selfClosing: true, name: '', attributes: {} },
    };
  }
  const nameStart = index;
  while (index < input.length && /[A-Za-z0-9_-]/.test(input[index])) index += 1;
  if (index === nameStart) return null;
  const nameEnd = index;
  const name = input.slice(nameStart, index).toLowerCase();
  if (index >= input.length) return { status: 'partial', matchedDsml: true };
  if (!/[\s/>]/.test(input[index])) return null;
  let quote = '';
  for (; index < input.length; index += 1) {
    const char = input[index];
    if (quote) {
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char !== '>') continue;
    const beforeClose = input.slice(nameEnd, index).trimEnd();
    const selfClosing = !closing && beforeClose.endsWith('/');
    const rawAttributes = (selfClosing ? beforeClose.slice(0, -1) : beforeClose).trim();
    return {
      status: 'complete',
      end: index + 1,
      tag: {
        closing,
        selfClosing,
        name,
        attributes: rawAttributes ? parseDsmlAttributes(rawAttributes) : {},
      },
    };
  }
  return { status: 'partial', matchedDsml: true };
}

function parseDsmlParameterValue(raw = '', stringAttr = '') {
  const value = String(raw ?? '');
  if (String(stringAttr || '').trim().toLowerCase() === 'true') return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

// DeepSeek-compatible gateways can serialize function calls inside output_text as DSML.
// Parse that representation as a tool-call protocol; stripping it would discard the action.
function parseDsmlCallBlock(raw = '') {
  const input = String(raw || '');
  const calls = [];
  let index = 0;
  let currentInvoke = null;
  let currentParam = null;

  const finishParam = end => {
    if (!currentParam) return;
    const rawValue = input.slice(currentParam.valueStart, end);
    currentInvoke.args[currentParam.name] = parseDsmlParameterValue(rawValue, currentParam.stringAttr);
    currentParam = null;
  };
  const finishInvoke = () => {
    if (!currentInvoke) return;
    if (currentParam) throw invalidModelOutput();
    const name = stringValue(currentInvoke.name).trim();
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)) throw invalidModelOutput();
    calls.push({ name, arguments: JSON.stringify(currentInvoke.args) });
    currentInvoke = null;
  };

  while (index < input.length) {
    const next = input.indexOf('<', index);
    if (next < 0) break;
    const parsed = parseDsmlTagAt(input, next);
    if (!parsed) {
      index = next + 1;
      continue;
    }
    if (parsed.status === 'partial') throw invalidModelOutput();
    const tag = parsed.tag;

    if (currentParam) {
      if (tag.closing && tag.name === 'parameter') {
        finishParam(next);
        index = parsed.end;
        continue;
      }
      if (!tag.closing && tag.name === 'parameter') {
        finishParam(next);
      } else if (tag.closing && (tag.name === 'invoke' || isDsmlCallContainerTag(tag.name))) {
        finishParam(next);
      } else {
        index = parsed.end;
        continue;
      }
    }

    if (tag.closing) {
      if (tag.name === 'parameter') throw invalidModelOutput();
      if (tag.name === 'invoke' || isDsmlCallContainerTag(tag.name)) {
        if (currentInvoke) finishInvoke();
      }
      index = parsed.end;
      continue;
    }

    if (tag.name === 'invoke') {
      if (currentInvoke || !tag.attributes) throw invalidModelOutput();
      const name = stringValue(tag.attributes.name).trim();
      if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)) throw invalidModelOutput();
      currentInvoke = { name, args: Object.create(null) };
      if (tag.selfClosing) finishInvoke();
      index = parsed.end;
      continue;
    }

    if (tag.name === 'parameter') {
      if (!currentInvoke || !tag.attributes) throw invalidModelOutput();
      const name = stringValue(tag.attributes.name);
      if (!name || name.length > 256 || /[\u0000-\u001f]/.test(name)) throw invalidModelOutput();
      const stringAttr = stringValue(tag.attributes.string);
      if (tag.selfClosing) {
        currentInvoke.args[name] = parseDsmlParameterValue('', stringAttr);
      } else {
        currentParam = { name, stringAttr, valueStart: parsed.end };
      }
      index = parsed.end;
      continue;
    }

    index = parsed.end;
  }

  if (currentParam) throw invalidModelOutput();
  if (currentInvoke) throw invalidModelOutput();
  return calls;
}

function dsmlInvokeNames(raw = '') {
  const input = String(raw || '');
  const names = [];
  let sawInvoke = false;
  let index = 0;
  while (index < input.length) {
    const next = input.indexOf('<', index);
    if (next < 0) break;
    const parsed = parseDsmlTagAt(input, next);
    if (!parsed) {
      index = next + 1;
      continue;
    }
    if (parsed.status === 'partial') break;
    if (!parsed.tag.closing && parsed.tag.name === 'invoke') {
      sawInvoke = true;
      names.push(stringValue(parsed.tag.attributes?.name).trim());
    }
    index = parsed.end;
  }
  return { sawInvoke, names };
}

function createDsmlStreamFilter({ onCalls = null } = {}) {
  let buffer = '';
  let removed = false;
  const stripStack = [];
  let callBlock = null;

  const finishCallBlock = () => {
    if (!callBlock) return;
    const raw = callBlock.raw;
    callBlock = null;
    const calls = parseDsmlCallBlock(raw);
    if (calls.length && typeof onCalls === 'function') onCalls(calls);
  };

  const abandonIncompleteCallBlock = () => {
    if (!callBlock) return;
    const pendingInvoke = callBlock.stack.includes('invoke');
    const raw = callBlock.raw + buffer;
    buffer = '';
    callBlock = null;
    const { sawInvoke, names } = dsmlInvokeNames(raw);
    if (!sawInvoke && !pendingInvoke) return;
    if (!names.length || names.some(name => !name || name !== contract.AGENT_READY_TOOL_NAME)) {
      throw invalidModelOutput();
    }
  };

  const consumeLegacyTag = tag => {
    if (tag.closing) {
      if (!stripStack.length) return;
      const match = stripStack.lastIndexOf(tag.name);
      if (match >= 0) stripStack.splice(match);
      return;
    }
    if (stripStack.length) {
      if (!tag.selfClosing) stripStack.push(tag.name);
      return;
    }
    if (!tag.selfClosing && isDsmlBlockTag(tag.name)) stripStack.push(tag.name);
  };

  const consumeCallBlockTag = tag => {
    if (!callBlock) return;
    if (tag.closing) {
      let match = callBlock.stack.lastIndexOf(tag.name);
      if (match < 0 && isDsmlCallContainerTag(tag.name)) {
        for (let index = callBlock.stack.length - 1; index >= 0; index -= 1) {
          if (isDsmlCallContainerTag(callBlock.stack[index])) {
            match = index;
            break;
          }
        }
      }
      if (match >= 0) callBlock.stack.splice(match);
      return;
    }
    if (!tag.selfClosing) callBlock.stack.push(tag.name);
  };

  const drain = final => {
    let output = '';
    while (buffer) {
      if (callBlock) {
        const next = buffer.indexOf('<');
        if (next < 0) {
          callBlock.raw += buffer;
          buffer = '';
          break;
        }
        if (next > 0) {
          callBlock.raw += buffer.slice(0, next);
          buffer = buffer.slice(next);
          continue;
        }
        const parsed = parseDsmlTagAt(buffer, 0);
        if (!parsed) {
          callBlock.raw += '<';
          buffer = buffer.slice(1);
          continue;
        }
        if (parsed.status === 'partial') {
          if (final) abandonIncompleteCallBlock();
          break;
        }
        callBlock.raw += buffer.slice(0, parsed.end);
        const tag = parsed.tag;
        buffer = buffer.slice(parsed.end);
        consumeCallBlockTag(tag);
        if (!callBlock.stack.length) finishCallBlock();
        continue;
      }

      if (stripStack.length) {
        const next = buffer.indexOf('<');
        if (next < 0) {
          buffer = '';
          break;
        }
        buffer = buffer.slice(next);
        const parsed = parseDsmlTagAt(buffer, 0);
        if (!parsed) {
          buffer = buffer.slice(1);
          continue;
        }
        if (parsed.status === 'partial') {
          if (final) buffer = '';
          break;
        }
        buffer = buffer.slice(parsed.end);
        consumeLegacyTag(parsed.tag);
        continue;
      }

      const next = buffer.indexOf('<');
      if (next < 0) {
        output += buffer;
        buffer = '';
        break;
      }
      if (next > 0) {
        output += buffer.slice(0, next);
        buffer = buffer.slice(next);
        continue;
      }
      const parsed = parseDsmlTagAt(buffer, 0);
      if (!parsed) {
        output += '<';
        buffer = buffer.slice(1);
        continue;
      }
      if (parsed.status === 'partial') {
        if (final) {
          if (parsed.matchedDsml) buffer = '';
          else {
            output += buffer;
            buffer = '';
          }
        }
        break;
      }
      removed = true;
      const tag = parsed.tag;
      const rawTag = buffer.slice(0, parsed.end);
      buffer = buffer.slice(parsed.end);
      if (isDsmlCallRoot(tag)) {
        if (tag.selfClosing) {
          const calls = parseDsmlCallBlock(rawTag);
          if (calls.length && typeof onCalls === 'function') onCalls(calls);
        } else {
          callBlock = { stack: [tag.name], raw: rawTag };
        }
        continue;
      }
      consumeLegacyTag(tag);
    }

    if (final && callBlock) abandonIncompleteCallBlock();
    if (final) stripStack.length = 0;
    return output;
  };

  return {
    push(value) {
      buffer += String(value ?? '');
      return drain(false);
    },
    flush() {
      return drain(true);
    },
    hadDsml() {
      return removed;
    },
  };
}

function parseDsmlText(value = '') {
  const calls = [];
  const filter = createDsmlStreamFilter({ onCalls: parsed => calls.push(...parsed) });
  const output = filter.push(String(value ?? '')) + filter.flush();
  return {
    text: filter.hadDsml() && !output.trim() ? '' : output,
    calls,
  };
}

function canonicalJsonValue(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJsonValue).join(',')}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJsonValue(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function functionCallSignature(call = {}) {
  let parsed;
  try {
    parsed = JSON.parse(String(call.arguments || ''));
  } catch {
    throw invalidModelOutput();
  }
  if (!isPlainObject(parsed)) throw invalidModelOutput();
  return `${String(call.name || '')}\u0000${canonicalJsonValue(parsed)}`;
}

// SSE deltas and completed output describe the same turn. Keep streamed calls when
// completed text omits DSML, and reject inconsistent representations.
function combineDsmlCallRepresentations(streamedCalls = [], completedCalls = []) {
  const streamed = (Array.isArray(streamedCalls) ? streamedCalls : [])
    .filter(call => call?.name !== contract.AGENT_READY_TOOL_NAME);
  const completed = (Array.isArray(completedCalls) ? completedCalls : [])
    .filter(call => call?.name !== contract.AGENT_READY_TOOL_NAME);
  if (!streamed.length) return completed;
  if (!completed.length) return streamed;
  const left = streamed.map(functionCallSignature).sort();
  const right = completed.map(functionCallSignature).sort();
  if (left.length !== right.length || left.some((value, index) => value !== right[index])) {
    throw invalidModelOutput();
  }
  return completed;
}

// A gateway may expose the same call both natively and as DSML. Deduplicate exact
// equivalents, but fail on conflicting representations so neither action is guessed.
function combineNativeAndDsmlCalls(nativeCalls = [], dsmlCalls = [], round = 1) {
  const usableDsml = (Array.isArray(dsmlCalls) ? dsmlCalls : [])
    .filter(call => call?.name !== contract.AGENT_READY_TOOL_NAME);
  if (!usableDsml.length) return nativeCalls;
  if (nativeCalls.length) {
    const nativeSignatures = nativeCalls.map(functionCallSignature).sort();
    const dsmlSignatures = usableDsml.map(functionCallSignature).sort();
    if (nativeSignatures.length !== dsmlSignatures.length
      || nativeSignatures.some((value, index) => value !== dsmlSignatures[index])) {
      throw invalidModelOutput();
    }
    return nativeCalls;
  }
  const roundNumber = Number.isSafeInteger(Number(round)) && Number(round) > 0 ? Number(round) : 1;
  const usedIds = new Set(nativeCalls.map(call => call.callId));
  return usableDsml.map((call, index) => {
    const name = stringValue(call.name).trim();
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)) throw invalidModelOutput();
    const argumentsValue = parseFunctionArguments(call.arguments);
    let callId = `call_dsml_${roundNumber}_${index + 1}`;
    let suffix = 2;
    while (usedIds.has(callId)) {
      callId = `call_dsml_${roundNumber}_${index + 1}_${suffix}`;
      suffix += 1;
    }
    usedIds.add(callId);
    return { callId, name, arguments: argumentsValue };
  });
}

function validateCompletedOutput({ response, outputItems, functionCalls, text, allowEmptyText = false }) {
  const output = assertOutputItems(outputItems);
  if (!output.length) throw invalidModelOutput('AI 没有返回有效内容，请重试；如果反复失败，请切换模型。');
  const finalAnswer = finalAnswerPhaseFromOutput(output);
  if (finalAnswer && functionCalls.length) {
    throw invalidModelOutput('AI 同时返回了最终回答和工具调用，无法安全继续，请重试。');
  }
  if (!functionCalls.length && !stringValue(text) && !allowEmptyText) {
    throw invalidModelOutput('AI 没有返回有效回答，请重试；如果反复失败，请切换模型。');
  }
  return {
    finalAnswer,
    text: functionCalls.length ? text : String(text || ''),
  };
}

function incompleteResponseError(details = {}, message = 'AI 没有完成回答，请重试。') {
  const reason = stringValue(details?.reason);
  return driverError(
    reason === 'max_output_tokens' ? '回答过长，未完整输出，请缩短内容或分段重试。' : message,
    'AGENT_RESPONSE_INCOMPLETE',
    502,
  );
}

function normalizeResponseObject(data = {}, { round = 1, eventSources = [], offeredWebSearch = false, allowEmptyText = false } = {}) {
  if (!isPlainObject(data)) throw invalidModelOutput();
  const envelope = data;
  if (Object.prototype.hasOwnProperty.call(envelope, 'response') && !isPlainObject(envelope.response)) {
    throw invalidModelOutput();
  }
  const response = isPlainObject(data.response) ? data.response : data;
  if (envelope.object === 'error' || envelope.error) {
    throw createProviderError(envelope.error || envelope, 502, { offeredWebSearch });
  }
  if (response !== envelope && (response.object === 'error' || response.error)) {
    throw createProviderError(response.error || response, 502, { offeredWebSearch });
  }
  if (envelope.status === 'failed' || response.status === 'failed') {
    throw createProviderError(response.error || envelope.error || response || envelope, 502, { offeredWebSearch });
  }
  if (envelope.status === 'incomplete' || response.status === 'incomplete' || response.incomplete_details) {
    throw incompleteResponseError(response.incomplete_details || envelope.incomplete_details);
  }
  if (response.status !== 'completed') {
    if (Array.isArray(response.choices)) {
      throw driverError(
        '当前模型接口不支持 Responses API 与工具调用，请更换支持 Responses 的模型或网关。',
        'AGENT_MODEL_TOOLS_UNSUPPORTED',
        400,
      );
    }
    throw driverError(
      'AI 没有返回完整响应终态，请重试；如果反复失败，请检查模型是否支持 Responses API。',
      'AGENT_RESPONSE_INCOMPLETE',
      502,
    );
  }
  if (response.output !== undefined && !Array.isArray(response.output)) throw invalidModelOutput();
  const outputItems = assertOutputItems(Array.isArray(response.output) ? response.output : []);
  if (!outputItems.length && Array.isArray(response.choices)) {
    throw driverError(
      '当前模型接口不支持 Responses API 与工具调用，请更换支持 Responses 的模型或网关。',
      'AGENT_MODEL_TOOLS_UNSUPPORTED',
      400,
    );
  }
  const nativeCalls = functionCallsFromOutputItems(outputItems, new Map(), round);
  const nativeTools = nativeToolsFromOutputItems(outputItems);
  if (nativeTools.length && !offeredWebSearch) {
    throw invalidModelOutput('AI 返回了当前未提供的联网搜索调用，请重试。');
  }
  const parsedDsml = parseDsmlText(responseTextFromOutput(response, outputItems));
  const functionCalls = combineNativeAndDsmlCalls(nativeCalls, parsedDsml.calls, round);
  const text = parsedDsml.text;
  const validated = validateCompletedOutput({ response, outputItems, functionCalls, text, allowEmptyText });
  const reasoning = reasoningSummaryFromOutputItems(outputItems);
  const sources = mergeSources([], [...eventSources, ...extractResponsesSources(response)]);
  return {
    text: validated.text,
    reasoning,
    functionCalls,
    nativeTools,
    outputItems,
    replayItems: outputItems.filter(item => ['web_search_call', 'web_search_preview_call'].includes(String(item?.type || ''))),
    sources,
    usage: usageNumbers(response.usage),
    streamedText: false,
    streamedReasoning: false,
  };
}

function chatCompletionContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(part => {
      if (typeof part === 'string') return part;
      if (!isPlainObject(part) || typeof part.text !== 'string') return '';
      return part.text;
    })
    .join('');
}

function deepSeekWebNoResultError(message = '模型没有执行原生联网搜索或未返回可核实结果。') {
  return driverError(message, 'AGENT_WEB_SEARCH_NO_RESULT', 502, { webSearchCandidateFailed: true });
}

function normalizeDeepSeekWebChatResponse(data = {}, { offeredWebSearch = false } = {}) {
  if (!isPlainObject(data)) throw invalidModelOutput();
  if (data.object === 'error' || data.error) {
    throw createProviderError(data.error || data, 502, { offeredWebSearch });
  }
  if (!Array.isArray(data.choices) || !data.choices.length) {
    throw invalidModelOutput('AI 没有返回完整的联网搜索结果，请重试；如果反复失败，请切换模型。');
  }
  const choice = data.choices.find(item => Number(item?.index) === 0) || data.choices[0];
  const message = choice?.message;
  if (!isPlainObject(message)) throw invalidModelOutput();

  const nativeTools = [];
  const sources = [];
  const steps = Array.isArray(message.server_tool_calls) ? message.server_tool_calls : [];
  for (let stepIndex = 0; stepIndex < steps.length; stepIndex += 1) {
    const calls = Array.isArray(steps[stepIndex]?.calls) ? steps[stepIndex].calls : [];
    for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
      const call = calls[callIndex];
      if (!isPlainObject(call) || !contract.isDeepSeekWebProviderType(call.type)) continue;
      const phase = deepSeekWebCallPhase(call) || 'running';
      nativeTools.push({
        id: stringValue(call.id) || `srvtoolu_ds_${stepIndex}_${callIndex}`,
        type: 'web_search',
        phase,
      });
      mergeSources(sources, extractResponsesSources(call));
    }
  }
  mergeSources(sources, extractResponsesSources(message.annotations));

  const toolUseCount = deepSeekServerToolUseCount(data.usage);
  let searchCompleted = nativeTools.some(tool => tool.phase === 'completed');
  if (!searchCompleted && toolUseCount > 0) {
    nativeTools.push({ id: 'srvtoolu_ds_usage', type: 'web_search', phase: 'completed' });
    searchCompleted = true;
  }
  if (!searchCompleted && !sources.length) {
    throw deepSeekWebNoResultError('模型没有执行原生联网搜索或未返回可核实结果。');
  }
  const text = chatCompletionContentText(message.content).trim();
  if (!text) {
    throw deepSeekWebNoResultError('联网搜索没有返回可读结果。');
  }
  return {
    text,
    reasoning: typeof message.reasoning_content === 'string' ? message.reasoning_content.trim() : '',
    functionCalls: [],
    nativeTools,
    outputItems: [],
    replayItems: [],
    sources,
    usage: usageNumbers(data.usage),
    streamedText: false,
    streamedReasoning: false,
  };
}

function deepSeekWebCallPhase(call = {}, eventType = '') {
  if (!isPlainObject(call)) return '';
  const status = stringValue(call.status).toLowerCase();
  if (['completed', 'complete', 'succeeded'].includes(status)) return 'completed';
  if (['failed', 'error', 'cancelled', 'canceled', 'incomplete'].includes(status) || call.error) return 'failed';
  if (eventType === 'call_completed') return 'completed';
  if (eventType === 'call_started') return 'running';
  if (['in_progress', 'running', 'searching', 'started', 'pending'].includes(status)) return 'running';
  return '';
}

function deepSeekServerToolUseCount(usage = {}) {
  const serverToolUse = isPlainObject(usage?.server_tool_use) ? usage.server_tool_use : {};
  const searchCount = Number(serverToolUse.tool_search ?? serverToolUse.web_search_requests ?? 0);
  const fetchCount = Number(serverToolUse.tool_fetch ?? serverToolUse.web_fetch_requests ?? 0);
  return (Number.isFinite(searchCount) ? Math.max(0, searchCount) : 0)
    + (Number.isFinite(fetchCount) ? Math.max(0, fetchCount) : 0);
}

function createDeepSeekWebStreamAccumulator({
  onTextDelta = () => {},
  onReasoningDelta = () => {},
  onNativeTool = () => {},
  onSources = () => {},
  offeredWebSearch = false,
} = {}) {
  const state = {
    text: '',
    reasoning: '',
    streamedText: false,
    streamedReasoning: false,
    nativeTools: new Map(),
    nativeToolOrder: [],
    sources: [],
    usage: {},
    finishReason: '',
    sawDone: false,
  };

  const addSources = values => {
    const before = state.sources.length;
    mergeSources(state.sources, values);
    if (state.sources.length === before) return;
    const added = state.sources.slice(before);
    onSources?.(
      added.map(source => ({ ...source })),
      state.sources.map(source => ({ ...source })),
    );
  };

  const emitNative = (id, phase) => {
    if (!id || !phase) return;
    const previous = state.nativeTools.get(id);
    const nextPhase = previous && previous.phase !== 'running' && phase === 'running'
      ? previous.phase
      : phase;
    if (!previous) state.nativeToolOrder.push(id);
    if (previous?.phase === nextPhase) return;
    const native = { id, type: 'web_search', phase: nextPhase };
    state.nativeTools.set(id, native);
    onNativeTool?.({ ...native });
  };

  const callIdFor = (call, step, callIndex) => {
    const rawId = stringValue(call?.id);
    if (rawId) return rawId;
    const stepNumber = Number.isInteger(step)
      ? step
      : (Number.isInteger(step?.index) ? step.index : 0);
    const callNumber = Number.isInteger(call?.index)
      ? call.index
      : (Number.isInteger(callIndex) ? callIndex : 0);
    return `srvtoolu_ds_${stepNumber}_${callNumber}`;
  };

  const recordCall = (call, { step = 0, callIndex = 0, eventType = '' } = {}) => {
    if (!isPlainObject(call)) return;
    const callType = stringValue(call.type);
    if (callType && !contract.isDeepSeekWebProviderType(callType)) return;
    const id = callIdFor(call, step, callIndex);
    const phase = deepSeekWebCallPhase(call, eventType) || 'running';
    emitNative(id, phase);
    addSources(extractResponsesSources(call));
  };

  const mergeServerToolCalls = steps => {
    if (!Array.isArray(steps)) return;
    for (let stepIndex = 0; stepIndex < steps.length; stepIndex += 1) {
      const step = steps[stepIndex];
      if (!isPlainObject(step)) continue;
      const stepNumber = Number.isInteger(step.index) ? step.index : stepIndex;
      if (contract.isDeepSeekWebProviderType(step.type)
        || (!Array.isArray(step.calls) && (step.id || step.kind || step.action))) {
        recordCall(step, {
          step: stepNumber,
          callIndex: Number.isInteger(step.index) ? step.index : 0,
          eventType: '',
        });
        continue;
      }
      const calls = Array.isArray(step.calls) ? step.calls : [];
      for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
        const call = calls[callIndex];
        if (!isPlainObject(call)) continue;
        recordCall(call, {
          step: stepNumber,
          callIndex: Number.isInteger(call.index) ? call.index : callIndex,
          eventType: '',
        });
      }
    }
  };

  const mergeToolEvent = event => {
    if (!isPlainObject(event)) return;
    const type = stringValue(event.type).toLowerCase();
    if (!['call_started', 'call_completed'].includes(type)) return;
    const calls = Array.isArray(event.call) ? event.call : [event.call];
    for (let index = 0; index < calls.length; index += 1) {
      const call = calls[index];
      if (!isPlainObject(call)) continue;
      recordCall(call, {
        step: event.step,
        callIndex: Number.isInteger(call.index) ? call.index : index,
        eventType: type,
      });
    }
  };

  const appendDelta = (field, value, callback) => {
    if (typeof value !== 'string' || !value) return;
    state[field] += value;
    if (field === 'text') state.streamedText = true;
    else state.streamedReasoning = true;
    callback?.(value);
  };

  const appendContent = (field, raw, callback) => {
    if (raw === undefined || raw === null) return;
    appendDelta(field, chatCompletionContentText(raw), callback);
  };

  const applyCompleteContent = (field, raw, callback) => {
    if (raw === undefined || raw === null) return;
    const value = chatCompletionContentText(raw);
    if (!value) return;
    const current = state[field];
    if (!current) {
      appendDelta(field, value, callback);
      return;
    }
    if (value.startsWith(current)) {
      const suffix = value.slice(current.length);
      if (suffix) appendDelta(field, suffix, callback);
    }
  };

  function accept(chunk = {}) {
    if (!isPlainObject(chunk)) throw invalidModelOutput();
    if (chunk.object === 'error' || chunk.error) {
      throw createProviderError(chunk.error || chunk, 502, { offeredWebSearch });
    }
    if (isPlainObject(chunk.usage)) {
      state.usage = {
        ...state.usage,
        ...chunk.usage,
        ...(isPlainObject(state.usage.server_tool_use) || isPlainObject(chunk.usage.server_tool_use)
          ? {
              server_tool_use: {
                ...(isPlainObject(state.usage.server_tool_use) ? state.usage.server_tool_use : {}),
                ...(isPlainObject(chunk.usage.server_tool_use) ? chunk.usage.server_tool_use : {}),
              },
            }
          : {}),
      };
    }
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    if (!choices.length) return;
    const choice = choices.find(item => Number(item?.index) === 0) || choices[0];
    if (!isPlainObject(choice)) throw invalidModelOutput();
    const delta = isPlainObject(choice.delta) ? choice.delta : {};
    const message = isPlainObject(choice.message) ? choice.message : null;

    appendContent('text', delta.content, onTextDelta);
    if (delta.reasoning_content !== undefined && delta.reasoning_content !== null) {
      appendContent('reasoning', delta.reasoning_content, onReasoningDelta);
    } else if (delta.reasoning !== undefined && delta.reasoning !== null) {
      appendContent('reasoning', delta.reasoning, onReasoningDelta);
    }
    if (message) {
      applyCompleteContent('text', message.content, onTextDelta);
      if (message.reasoning_content !== undefined && message.reasoning_content !== null) {
        applyCompleteContent('reasoning', message.reasoning_content, onReasoningDelta);
      } else if (message.reasoning !== undefined && message.reasoning !== null) {
        applyCompleteContent('reasoning', message.reasoning, onReasoningDelta);
      }
    }

    const toolEvent = choice.server_tool_event || delta.server_tool_event || chunk.server_tool_event;
    if (Array.isArray(toolEvent)) toolEvent.forEach(mergeToolEvent);
    else mergeToolEvent(toolEvent);

    const fullCalls = Array.isArray(delta.server_tool_calls)
      ? delta.server_tool_calls
      : (Array.isArray(message?.server_tool_calls) ? message.server_tool_calls : null);
    if (fullCalls) mergeServerToolCalls(fullCalls);
    if (delta.annotations) addSources(extractResponsesSources(delta.annotations));
    if (message?.annotations) addSources(extractResponsesSources(message.annotations));

    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      state.finishReason = stringValue(choice.finish_reason);
    }
  }

  function done() {
    state.sawDone = true;
  }

  function finish() {
    if (!state.sawDone && !state.finishReason) {
      throw driverError('联网搜索响应在完成前中断，请重试。', 'AGENT_RESPONSE_INCOMPLETE', 502);
    }
    const nativeTools = state.nativeToolOrder.map(id => ({ ...state.nativeTools.get(id) })).filter(Boolean);
    let searchCompleted = nativeTools.some(tool => tool.phase === 'completed');
    if (!searchCompleted && deepSeekServerToolUseCount(state.usage) > 0) {
      const usageTool = { id: 'srvtoolu_ds_usage', type: 'web_search', phase: 'completed' };
      nativeTools.push(usageTool);
      onNativeTool?.({ ...usageTool });
      searchCompleted = true;
    }
    if (!searchCompleted && !state.sources.length) {
      throw deepSeekWebNoResultError('模型没有执行原生联网搜索或未返回可核实结果。');
    }
    const text = state.text.trim();
    if (!text) {
      throw deepSeekWebNoResultError('联网搜索没有返回可读结果。');
    }
    return {
      text,
      reasoning: state.reasoning.trim(),
      functionCalls: [],
      nativeTools,
      outputItems: [],
      replayItems: [],
      sources: state.sources.map(source => ({ ...source })),
      usage: usageNumbers(state.usage),
      streamedText: state.streamedText,
      streamedReasoning: state.streamedReasoning,
    };
  }

  return { state, accept, done, finish };
}

function safeParseJson(text = '') {
  const raw = String(text || '').trim();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return { raw }; }
}

function providerErrorText(error = {}) {
  if (typeof error === 'string') return error;
  if (!isPlainObject(error)) return '';
  return stringValue(error.message || error.detail || error.code);
}

function structuredErrorInfo(value = {}) {
  const root = isPlainObject(value) ? value : {};
  const nested = isPlainObject(root.error) ? root.error : root;
  const code = stringValue(nested.code || nested.type || root.code || root.type).toLowerCase();
  const param = stringValue(nested.param || nested.parameter || root.param || root.parameter).toLowerCase();
  return {
    code,
    param,
    message: providerErrorText(nested),
  };
}

function structuredRejection(tokens = '') {
  return /(?:unsupported|not[_ -]?supported|unknown|invalid|not[_ -]?allowed|unavailable)/.test(tokens);
}

function toolChoiceRejected(info = {}) {
  const code = String(info.code || '').toLowerCase();
  const param = String(info.param || '').toLowerCase();
  const message = String(info.message || '').toLowerCase();
  const control = `${code} ${param}`.trim();
  if (!/tool[_ -]?choice/.test(control) && !/tool[_ -]?choice/.test(message)) return false;
  return structuredRejection(control)
    || /(?:unsupported|not[_ -]?supported|does not support|unknown|invalid|not[_ -]?allowed|unavailable)/.test(message);
}

function offeredWebSearchTypes(value = false) {
  if (value === true) return ['web_search', 'deepseek_web_search', 'deepseek_read_url'];
  if (!Array.isArray(value)) return [];
  return value
    .map(tool => (typeof tool === 'string' ? tool : tool?.type))
    .map(type => String(type || '').trim())
    .filter(type => contract.isWebSearchProviderType(type));
}

function webSearchRejected(info = {}, offeredWebSearch = false) {
  const offeredTypes = offeredWebSearchTypes(offeredWebSearch);
  if (!offeredTypes.length) return false;
  const code = String(info.code || '').toLowerCase();
  const param = String(info.param || '').toLowerCase();
  const message = String(info.message || '').toLowerCase();
  const control = `${code} ${param}`.trim();
  const combined = `${control} ${message}`.trim();
  const searchMention = offeredTypes.some(type => combined.includes(type))
    || /(?:web[_ -]?search|deepseek[_ -]?(?:web[_ -]?search|read[_ -]?url))/.test(combined);
  if (!searchMention) return false;
  if (structuredRejection(control)) return true;
  return /(?:unsupported|not[_ -]?supported|does not support|not[_ -]?allowed|unknown|invalid|unavailable|not available|cannot|can't|other tools|only be declared|无法|不支持|不可用|无效)/.test(combined);
}

function toolsRejected(info = {}) {
  const code = String(info.code || '').trim().toLowerCase();
  const param = String(info.param || '').trim().toLowerCase();
  const tokens = `${code} ${param}`.trim();
  if (!tokens) return false;
  if (/(?:tool|function)[s]?[_ -]?(?:not[_ -]?supported|unsupported|unavailable)/.test(tokens)) return true;
  if (!structuredRejection(tokens)) return false;
  return /(?:^|[^a-z])(?:tools?|functions?)(?:$|[^a-z])/.test(tokens);
}

function httpErrorMessage(status, rawText = '', { offeredWebSearch = false } = {}) {
  const parsed = safeParseJson(rawText);
  const provider = isPlainObject(parsed?.error) ? parsed.error : isPlainObject(parsed) ? parsed : {};
  const info = structuredErrorInfo(provider);
  const upstreamMessage = info.message;
  const upstreamCode = info.code;
  const offeredTypes = offeredWebSearchTypes(offeredWebSearch);
  const candidateFailure = offeredTypes.length > 0
    && (status === 400 || status === 422 || status >= 500);
  const fail = (message, code, statusCode, options = {}) => driverError(message, code, statusCode, {
    upstreamStatus: status,
    upstreamCode,
    upstreamMessage,
    ...options,
  });

  if (webSearchRejected(info, offeredWebSearch)) {
    return fail(
      '当前联网搜索服务或配置的搜索模型不支持可用的搜索方式。请联系管理员检查搜索配置，或在工具面板关闭联网搜索后重试。',
      'AGENT_WEB_SEARCH_UNSUPPORTED',
      400,
      { upstreamStatus: status, upstreamCode, upstreamMessage },
    );
  }
  if (toolChoiceRejected(info)) {
    return fail(
      '当前模型接口不支持强制工具调用模式，请更换支持工具调用的模型或网关。',
      'AGENT_TOOL_CHOICE_UNSUPPORTED',
      400,
      { upstreamStatus: status, upstreamCode, upstreamMessage },
    );
  }
  if (status === 401) {
    return fail(
      '上游拒绝了该请求（HTTP 401）：当前 API Key 未被该 Endpoint 接受，请确认 Key 的权限、所属渠道和有效期。',
      'AGENT_UPSTREAM_AUTH_FAILED',
      401,
      { upstreamStatus: status, upstreamCode, upstreamMessage },
    );
  }
  if (status === 403) {
    return fail(
      '上游拒绝了该请求（HTTP 403）：当前 API Key 或账号没有访问该模型/能力端点的权限。',
      'AGENT_UPSTREAM_AUTH_FAILED',
      403,
      { upstreamStatus: status, upstreamCode, upstreamMessage },
    );
  }
  if (status === 404) {
    return fail(
      '当前模型接口未提供 Responses API（HTTP 404），请更换支持 Responses 的模型或网关。',
      'AGENT_MODEL_TOOLS_UNSUPPORTED',
      400,
      { upstreamStatus: status, upstreamCode, upstreamMessage },
    );
  }
  if (toolsRejected(info)) {
    return fail(
      '当前模型接口不支持本次工具调用，请更换支持 Responses API 与工具调用的模型或网关。',
      'AGENT_MODEL_TOOLS_UNSUPPORTED',
      400,
      { upstreamStatus: status, upstreamCode, upstreamMessage },
    );
  }
  if (status === 429) {
    return fail(
      '上游请求过于频繁或额度已用尽（HTTP 429），请稍后重试或检查账户额度。',
      'AGENT_UPSTREAM_RATE_LIMITED',
      429,
      { upstreamStatus: status, upstreamCode, upstreamMessage },
    );
  }
  if (status >= 500) {
    return fail(
      `模型服务暂时不可用（HTTP ${status}），请稍后重试或检查 Endpoint 状态。`,
      'AGENT_UPSTREAM_UNAVAILABLE',
      502,
      { upstreamStatus: status, upstreamCode, upstreamMessage, webSearchCandidateFailed: candidateFailure },
    );
  }
  return fail(
    status === 400
      ? '模型服务拒绝了请求（HTTP 400），请检查模型是否支持 Responses 与当前输入形式。'
      : `模型服务请求失败（HTTP ${status}），请稍后重试或检查模型配置。`,
    'AGENT_UPSTREAM_REJECTED',
    status >= 400 && status < 500 ? status : 502,
    { upstreamStatus: status, upstreamCode, upstreamMessage, webSearchCandidateFailed: candidateFailure },
  );
}

function createProviderError(error = {}, statusCode = 502, options = {}) {
  const info = structuredErrorInfo(error);
  const webRejected = webSearchRejected(info, options.offeredWebSearch);
  const toolChoiceUnsupported = !webRejected && toolChoiceRejected(info);
  const unsupportedTools = !webRejected && !toolChoiceUnsupported && toolsRejected(info);
  const code = webRejected
    ? 'AGENT_WEB_SEARCH_UNSUPPORTED'
    : toolChoiceUnsupported
      ? 'AGENT_TOOL_CHOICE_UNSUPPORTED'
      : unsupportedTools
        ? 'AGENT_MODEL_TOOLS_UNSUPPORTED'
        : 'AGENT_MODEL_FAILED';
  return driverError(
    webRejected
      ? '当前联网搜索服务或配置的搜索模型不支持可用的搜索方式。请联系管理员检查搜索配置，或在工具面板关闭联网搜索后重试。'
      : toolChoiceUnsupported
        ? '当前模型接口不支持强制工具调用模式，请更换支持工具调用的模型或网关。'
        : unsupportedTools
          ? '当前模型接口不支持工具调用，请更换支持 Responses API 与工具调用的模型或网关。'
          : 'AI 没有正常返回内容，请重试；如果反复失败，请切换模型或检查 Endpoint。',
    code,
    statusCode,
    { upstreamCode: info.code, upstreamMessage: info.message },
  );
}
async function readBoundedText(response, touch = null, maxBytes = MAX_ERROR_BYTES) {
  if (!response) return '';
  const limit = Number(maxBytes);
  const bounded = Number.isFinite(limit) && limit > 0;
  const body = response.body;
  if (!body || typeof body[Symbol.asyncIterator] !== 'function') {
    touch?.();
    if (typeof response.arrayBuffer === 'function') {
      const buffer = Buffer.from(await response.arrayBuffer());
      return bounded ? buffer.subarray(0, limit).toString('utf8') : buffer.toString('utf8');
    }
    const raw = String(await response.text?.() || '');
    if (!bounded) return raw;
    return Buffer.from(raw, 'utf8').subarray(0, limit).toString('utf8');
  }
  const decoder = new StringDecoder('utf8');
  let text = '';
  let bytes = 0;
  for await (const chunk of body) {
    touch?.();
    const buffer = Buffer.from(chunk);
    if (bounded && bytes + buffer.length > limit) {
      text += decoder.write(buffer.subarray(0, Math.max(0, limit - bytes)));
      break;
    }
    if (bounded) bytes += buffer.length;
    text += decoder.write(buffer);
  }
  text += decoder.end();
  return text;
}

function createStreamingAccumulator({
  round,
  onTextDelta,
  onReasoningDelta,
  onNativeTool,
  onSources,
  onFunctionCall,
  offeredWebSearch = false,
  allowEmptyText = false,
}) {
  let lastTextPhase = '';
  let commentaryHasText = false;
  let pendingTextPrefix = '';
  let pendingCommentaryPrefix = '';
  const state = {
    text: '',
    reasoning: '',
    streamedText: false,
    streamedReasoning: false,
    items: new Map(),
    itemOrder: [],
    outputIndexToKey: new Map(),
    argsByItem: new Map(),
    functionCallSeen: false,
    dsmlCalls: [],
    nativeSeen: new Map(),
    sources: [],
    usage: {},
    finalResponse: null,
    completed: false,
    round,
  };
  const recordSources = values => {
    const before = state.sources.length;
    mergeSources(state.sources, values);
    if (state.sources.length === before) return;
    const added = state.sources.slice(before);
    onSources?.(
      added.map(source => ({ ...source })),
      state.sources.map(source => ({ ...source })),
    );
  };
  const notifyFunctionCall = () => {
    if (state.functionCallSeen) return;
    state.functionCallSeen = true;
    onFunctionCall?.();
  };
  const registerStreamedDsmlCalls = calls => {
    const executable = calls.filter(call => call.name !== contract.AGENT_READY_TOOL_NAME);
    if (!executable.length) return;
    state.dsmlCalls.push(...executable);
    notifyFunctionCall();
  };
  const textFilter = createDsmlStreamFilter({ onCalls: registerStreamedDsmlCalls });
  const commentaryFilter = createDsmlStreamFilter();

  const eventString = (event, keys, { allowEmpty = true } = {}) => {
    for (const key of keys) {
      if (typeof event?.[key] === 'string') {
        const value = event[key];
        if (!allowEmpty && !value.trim()) throw invalidModelOutput();
        return value;
      }
    }
    throw invalidModelOutput();
  };

  const emitNativeSearchTool = (item, phaseOverride = '') => {
    if (!offeredWebSearch) {
      throw invalidModelOutput('AI 返回了当前未提供的联网搜索调用，请重试。');
    }
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!id || id.length > 128) throw invalidModelOutput();
    const phase = phaseOverride || nativeWebSearchPhase(item?.status);
    if (!phase) throw invalidModelOutput();
    const signature = `${id}:${phase}`;
    if (state.nativeSeen.has(signature)) return;
    state.nativeSeen.set(signature, true);
    onNativeTool?.({ id, type: 'web_search', phase });
  };

  const mergeItem = (item, eventType = '', outputIndex = null) => {
    if (!isPlainObject(item)) throw invalidModelOutput();
    const outputIndexKey = Number.isInteger(outputIndex) && outputIndex >= 0
      ? state.outputIndexToKey.get(outputIndex) || ''
      : '';
    const key = stringValue(item.id || item.call_id) || outputIndexKey || `item_${state.itemOrder.length + 1}`;
    if (item.type === 'function_call' && item.arguments !== undefined && item.arguments !== null && item.arguments !== '') {
      if (typeof item.arguments !== 'string') throw invalidModelOutput();
    }
    const existing = state.items.get(key);
    const existingAction = isPlainObject(existing?.action) ? existing.action : null;
    const incomingAction = isPlainObject(item.action) ? item.action : null;
    const merged = { ...(existing || {}), ...item };
    if (existingAction || incomingAction) {
      merged.action = { ...(existingAction || {}), ...(incomingAction || {}) };
      if (!Array.isArray(merged.action.sources) && Array.isArray(existingAction?.sources)) {
        merged.action.sources = existingAction.sources;
      }
    }
    if (!existing) state.itemOrder.push(key);
    state.items.set(key, merged);
    if (Number.isInteger(outputIndex) && outputIndex >= 0) state.outputIndexToKey.set(outputIndex, key);
    if (item.type === 'function_call' && typeof item.arguments === 'string' && item.arguments.trim()) {
      state.argsByItem.set(merged.id || key, item.arguments);
      if (merged.call_id) state.argsByItem.set(merged.call_id, item.arguments);
    }
    if (item.type === 'function_call') notifyFunctionCall();
    if (['web_search_call', 'web_search_preview_call'].includes(String(merged.type || ''))) {
      const incomingStatus = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
      let phase = incomingStatus ? nativeWebSearchPhase(incomingStatus) : '';
      if (!phase) {
        if (incomingStatus) throw invalidModelOutput();
        if (eventType === 'response.output_item.added') phase = 'running';
        else if (eventType === 'response.output_item.done') phase = merged.error ? 'failed' : 'completed';
        else phase = nativeWebSearchPhase(merged.status);
      }
      if (!phase) throw invalidModelOutput();
      if (!incomingStatus) merged.status = phase === 'running' ? 'in_progress' : phase;
      emitNativeSearchTool(merged, phase);
    }
  };

  const mergeContentPart = event => {
    const outputIndex = Number.isInteger(event?.output_index) && event.output_index >= 0 ? event.output_index : null;
    const key = stringValue(event?.item_id || event?.item?.id)
      || (outputIndex !== null ? state.outputIndexToKey.get(outputIndex) || `output_${outputIndex}` : '');
    const part = isPlainObject(event?.part)
      ? event.part
      : (isPlainObject(event?.content_part) ? event.content_part : null);
    if (!key || !part) return;
    const existed = state.items.has(key);
    const existing = state.items.get(key) || { id: key, type: 'message', role: 'assistant', content: [] };
    const content = Array.isArray(existing.content) ? [...existing.content] : [];
    const index = Number.isInteger(event.content_index) && event.content_index >= 0 ? event.content_index : 0;
    content[index] = {
      ...(isPlainObject(content[index]) ? content[index] : {}),
      ...part,
    };
    if (!existed) state.itemOrder.push(key);
    state.items.set(key, { ...existing, content });
    if (outputIndex !== null) state.outputIndexToKey.set(outputIndex, key);
  };

  const phaseForTextEvent = event => {
    if (!isPlainObject(event)) return '';
    const direct = normalizedPhase(event.phase) || normalizedPhase(event.part?.phase) || normalizedPhase(event.content_part?.phase);
    if (direct) return direct;
    const eventItem = isPlainObject(event.item) ? event.item : null;
    const itemPhase = normalizedPhase(eventItem?.phase);
    if (itemPhase) return itemPhase;
    const contentIndex = Number.isInteger(event.content_index) && event.content_index >= 0 ? event.content_index : 0;
    const directPartPhase = normalizedPhase(eventItem?.content?.[contentIndex]?.phase);
    if (directPartPhase) return directPartPhase;
    const outputIndex = Number.isInteger(event.output_index) && event.output_index >= 0 ? event.output_index : null;
    const ids = [
      event.item_id,
      eventItem?.id,
      outputIndex !== null ? state.outputIndexToKey.get(outputIndex) : '',
    ].map(stringValue).filter(Boolean);
    for (const id of ids) {
      const stored = state.items.get(id);
      if (!isPlainObject(stored)) continue;
      const storedPhase = normalizedPhase(stored.phase);
      if (storedPhase) return storedPhase;
      if (Array.isArray(stored.content)) {
        const part = stored.content[contentIndex];
        const partPhase = normalizedPhase(part?.phase);
        if (partPhase) return partPhase;
      }
    }
    return '';
  };

  const appendText = (value, { phase = '' } = {}) => {
    if (typeof value !== 'string') throw invalidModelOutput();
    if (!value) return;
    lastTextPhase = normalizedPhase(phase);
    const safe = textFilter.push(value);
    if (!safe) return;
    if (!state.text.trim()) {
      if (!safe.trim()) {
        if (!textFilter.hadDsml()) pendingTextPrefix += safe;
        return;
      }
      const next = textFilter.hadDsml()
        ? safe.replace(/^\s+/, '')
        : pendingTextPrefix + safe;
      pendingTextPrefix = '';
      if (!next) return;
      state.text += next;
      state.streamedText = state.streamedText || Boolean(state.text.trim());
      onTextDelta?.(next, { phase: lastTextPhase });
      return;
    }
    state.text += safe;
    state.streamedText = true;
    onTextDelta?.(safe, { phase: lastTextPhase });
  };

  const appendCommentary = value => {
    if (typeof value !== 'string') throw invalidModelOutput();
    if (!value) return;
    const safe = commentaryFilter.push(value);
    if (!safe) return;
    if (!commentaryHasText) {
      if (!safe.trim()) {
        if (!commentaryFilter.hadDsml()) pendingCommentaryPrefix += safe;
        return;
      }
      const next = commentaryFilter.hadDsml()
        ? safe.replace(/^\s+/, '')
        : pendingCommentaryPrefix + safe;
      pendingCommentaryPrefix = '';
      if (!next) return;
      if (next.trim()) commentaryHasText = true;
      onTextDelta?.(next, { phase: 'commentary' });
      return;
    }
    onTextDelta?.(safe, { phase: 'commentary' });
  };

  const flushTextFilters = () => {
    const textTail = textFilter.flush();
    if (pendingTextPrefix || textTail) {
      const combined = pendingTextPrefix + textTail;
      pendingTextPrefix = '';
      if (combined) {
        // Whitespace-only tails before any visible answer belong to the
        // completed output fallback, not to the streamed answer channel.
        if (state.text.trim() || combined.trim()) {
          if (!state.text.trim() && textFilter.hadDsml()) {
            const next = combined.replace(/^\s+/, '');
            if (next) {
              state.text += next;
              state.streamedText = state.streamedText || Boolean(state.text.trim());
              onTextDelta?.(next, { phase: lastTextPhase });
            }
          } else {
            state.text += combined;
            state.streamedText = state.streamedText || Boolean(state.text.trim());
            onTextDelta?.(combined, { phase: lastTextPhase });
          }
        }
      }
    }
    const commentaryTail = commentaryFilter.flush();
    if (pendingCommentaryPrefix || commentaryTail) {
      const combined = pendingCommentaryPrefix + commentaryTail;
      pendingCommentaryPrefix = '';
      if (combined) {
        const next = !commentaryHasText && commentaryFilter.hadDsml()
          ? combined.replace(/^\s+/, '')
          : combined;
        if (next) {
          if (next.trim()) commentaryHasText = true;
          onTextDelta?.(next, { phase: 'commentary' });
        }
      }
    }
  };

  const appendReasoning = (value, { emit = true } = {}) => {
    if (typeof value !== 'string') throw invalidModelOutput();
    if (!value) return;
    state.reasoning += value;
    if (emit) {
      state.streamedReasoning = true;
      onReasoningDelta?.(value);
    }
  };

  function accept(event = {}, eventName = '') {
    if (!isPlainObject(event)) throw invalidModelOutput();
    const type = stringValue(event.type || eventName);
    if (!type) throw invalidModelOutput();
    recordSources(extractResponsesSources(event));

    if (type === 'response.output_text.delta') {
      const phase = phaseForTextEvent(event);
      const delta = eventString(event, ['delta', 'text']);
      if (isCommentaryPhase(phase)) {
        if (delta) appendCommentary(delta);
        return;
      }
      appendText(delta, { phase });
      return;
    }
    if (type === 'response.reasoning_text.delta' || type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_summary.delta') {
      appendReasoning(eventString(event, ['delta', 'text']));
      return;
    }
    if (type === 'response.reasoning_text.done' || type === 'response.reasoning_summary_text.done' || type === 'response.reasoning_summary.done') {
      const text = eventString(event, ['text', 'summary']);
      if (text && !state.streamedReasoning) appendReasoning(text);
      return;
    }
    const webSearchEventStatus = {
      'response.web_search_call.in_progress': 'in_progress',
      'response.web_search_call.searching': 'searching',
      'response.web_search_call.completed': 'completed',
      'response.web_search_call.failed': 'failed',
    }[type];
    if (webSearchEventStatus) {
      if (!offeredWebSearch) throw invalidModelOutput('AI 返回了当前未提供的联网搜索调用，请重试。');
      const outputIndex = Number.isInteger(event.output_index) && event.output_index >= 0 ? event.output_index : null;
      const directId = stringValue(event.item_id || event.item?.id || event.id);
      const key = directId || (outputIndex !== null ? state.outputIndexToKey.get(outputIndex) || '' : '');
      if (!key) throw invalidModelOutput();
      const existing = state.items.get(key);
      const merged = { ...(existing || { id: key, type: 'web_search_call' }), status: webSearchEventStatus };
      if (!existing) state.itemOrder.push(key);
      state.items.set(key, merged);
      if (outputIndex !== null) state.outputIndexToKey.set(outputIndex, key);
      emitNativeSearchTool(merged, nativeWebSearchPhase(webSearchEventStatus));
      return;
    }
    if (type === 'response.output_item.added') {
      mergeItem(event.item, type, event.output_index);
      return;
    }
    if (type === 'response.output_item.done') {
      if (event.item?.type === 'function_call') assertCompletedCall(event.item);
      mergeItem(event.item, type, event.output_index);
      return;
    }
    if (type === 'response.content_part.added' || type === 'response.content_part.done') {
      mergeContentPart(event);
      return;
    }
    if (type === 'response.function_call_arguments.delta') {
      const key = stringValue(event.item_id || event.call_id);
      if (!key) throw invalidModelOutput();
      const delta = eventString(event, ['delta']);
      state.argsByItem.set(key, (state.argsByItem.get(key) || '') + delta);
      return;
    }
    if (type === 'response.function_call_arguments.done') {
      const key = stringValue(event.item_id || event.call_id);
      if (!key) throw invalidModelOutput();
      let next = '';
      if (typeof event.arguments === 'string') next = event.arguments;
      else if (typeof event.text === 'string') next = event.text;
      else next = state.argsByItem.get(key) || '';
      if (!next.trim()) throw invalidModelOutput();
      state.argsByItem.set(key, next);
      return;
    }
    if (type === 'response.output_text.done') {
      eventString(event, ['text']);
      return;
    }
    if (type === 'response.completed') {
      if (!isPlainObject(event.response)) throw invalidModelOutput();
      const response = event.response;
      if (response.error) throw createProviderError(response.error, 502, { offeredWebSearch });
      if (response.status === 'failed') throw createProviderError(response.error || response, 502, { offeredWebSearch });
      if (response.status === 'incomplete' || response.incomplete_details) {
        throw incompleteResponseError(response.incomplete_details, '模型未完成回答，请重试。');
      }
      if (response.status !== 'completed') {
        throw driverError('模型没有返回完整的完成终态，请重试。', 'AGENT_RESPONSE_INCOMPLETE', 502);
      }
      if (response.output !== undefined && !Array.isArray(response.output)) throw invalidModelOutput();
      state.completed = true;
      state.finalResponse = response;
      if (isPlainObject(response.usage)) state.usage = response.usage;
      for (const item of Array.isArray(response.output) ? response.output : []) mergeItem(item, type);
      recordSources(extractResponsesSources(response));
      return true;
    }
    if (type === 'response.failed' || type === 'error') {
      throw createProviderError(event.response?.error || event.error || event, 502, { offeredWebSearch });
    }
    if (type === 'response.incomplete') {
      throw incompleteResponseError(event.response?.incomplete_details, '模型未完成回答，请重试。');
    }
  }

  function finish() {
    if (!state.completed || !isPlainObject(state.finalResponse)) {
      throw driverError('模型响应在完成前中断，请重试。', 'AGENT_RESPONSE_INCOMPLETE', 502);
    }
    const finalResponse = state.finalResponse;
    if (finalResponse.status !== 'completed') {
      throw driverError('模型响应终态无效，请重试。', 'AGENT_RESPONSE_INCOMPLETE', 502);
    }
    if (!Array.isArray(finalResponse.output)) throw invalidModelOutput();
    const finalOutput = assertOutputItems(finalResponse.output);
    const nativeCalls = functionCallsFromOutputItems(finalOutput, state.argsByItem, round);
    const finalParsed = parseDsmlText(responseTextFromOutput(finalResponse, finalOutput));
    flushTextFilters();
    const dsmlCalls = combineDsmlCallRepresentations(state.dsmlCalls, finalParsed.calls);
    const functionCalls = combineNativeAndDsmlCalls(nativeCalls, dsmlCalls, round);
    const validated = validateCompletedOutput({
      response: finalResponse,
      outputItems: finalOutput,
      functionCalls,
      text: finalParsed.text,
      allowEmptyText,
    });
    // Streaming upstream text is authoritative only when it delivered visible
    // answer content. Whitespace-only or filtered-DSML deltas must fall back to
    // the completed payload instead of suppressing the real answer.
    const visibleStreamedText = state.streamedText && state.text.trim();
    const resultText = visibleStreamedText ? state.text : validated.text;

    const finalReasoning = reasoningSummaryFromOutputItems(finalOutput);
    let reasoning = state.reasoning;
    if (finalReasoning && finalReasoning !== reasoning) {
      if (!state.streamedReasoning) {
        appendReasoning(finalReasoning);
        reasoning = state.reasoning;
      } else if (finalReasoning.startsWith(reasoning)) {
        const suffix = finalReasoning.slice(reasoning.length);
        if (suffix) appendReasoning(suffix);
        reasoning = finalReasoning;
      } else if (!reasoning.startsWith(finalReasoning)) {
        reasoning = finalReasoning;
      }
    }
    recordSources(extractResponsesSources(finalResponse));
    const nativeTools = nativeToolsFromOutputItems(finalOutput);
    if (nativeTools.length && !offeredWebSearch) {
      throw invalidModelOutput('AI 返回了当前未提供的联网搜索调用，请重试。');
    }
    return {
      text: resultText,
      reasoning,
      functionCalls,
      nativeTools,
      outputItems: finalOutput,
      replayItems: finalOutput.filter(item => ['web_search_call', 'web_search_preview_call'].includes(String(item?.type || ''))),
      sources: state.sources.map(source => ({ ...source })),
      usage: usageNumbers(finalResponse.usage || state.usage),
      streamedText: Boolean(visibleStreamedText),
      streamedReasoning: state.streamedReasoning,
    };
  }

  return { state, accept, finish };
}

async function consumeSseBody(bodyOrText, accumulator, { touch = null } = {}) {
  let buffer = '';
  const processBlock = block => {
    const parsed = parseSseBlock(block);
    if (!parsed) return;
    if (parsed.data.trim() === '[DONE]') {
      accumulator.done?.();
      return true;
    }
    let event;
    try { event = JSON.parse(parsed.data); }
    catch (cause) {
      throw driverError('模型流式响应格式异常，请重试。', 'AGENT_STREAM_INVALID_EVENT', 502, { cause });
    }
    // Stop reading at the protocol boundary; finish() still validates the full response.
    return accumulator.accept(event, parsed.event) === true;
  };

  const push = text => {
    buffer += text;
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop() || '';
    return blocks.some(processBlock);
  };

  if (typeof bodyOrText === 'string') {
    if (push(bodyOrText)) return;
  } else if (bodyOrText && typeof bodyOrText[Symbol.asyncIterator] === 'function') {
    const decoder = new StringDecoder('utf8');
    for await (const chunk of bodyOrText) {
      touch?.();
      if (push(decoder.write(Buffer.from(chunk)))) return;
    }
    if (push(decoder.end())) return;
  }
  if (buffer.trim()) processBlock(buffer);
}

function responseContentType(response = {}) {
  const headers = response?.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get('content-type') || '').toLowerCase();
  const key = Object.keys(headers).find(name => name.toLowerCase() === 'content-type');
  return key ? String(headers[key] || '').toLowerCase() : '';
}
function createResponsesDriver({
  baseUrl = '',
  apiKey = '',
  extraHeaders = {},
  upstreamTimeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
  contextWindowTokens = DEFAULT_CONTEXT_WINDOW_TOKENS,
  summarizeOmitted = false,
  upstreamFetch = createUpstreamFetch,
  upstreamLimiter = limiter,
  errorLog = null,
  now = () => new Date(),
} = {}) {
  const targetUrl = joinResponsesUrl(baseUrl);
  const chatCompletionsTargetUrl = joinChatCompletionsUrl(baseUrl);
  const headers = {
    ...normalizeExtraHeaders(extraHeaders),
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };
  const chatCompletionsHeaders = {
    ...normalizeExtraHeaders(extraHeaders),
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };

  async function runUpstream(execute, options) {
    const signal = options.turnSignal;
    try {
      // Hold the shared slot through body consumption, never across tool turns.
      return await withLimiter(upstreamLimiter, () => execute(options), { signal });
    } catch (error) {
      if (signal?.aborted) throw abortError();
      throw error;
    }
  }

  async function executePayload({
    payload,
    round = 1,
    turnSignal = null,
    signalScope = null,
    offeredWebSearch = false,
    allowEmptyText = false,
    emitJsonResult = false,
    timeoutMs = upstreamTimeoutMs,
    onTextDelta = () => {},
    onReasoningDelta = () => {},
    onNativeTool = () => {},
    onSources = () => {},
    onFunctionCall = () => {},
  } = {}) {
    const started = Date.now();
    let requestHandle = null;
    try {
      const open = async bodyPayload => {
        const handle = upstreamFetch(targetUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(bodyPayload),
          upstreamTimeoutMs: timeoutMs,
          signal: turnSignal,
          job: null,
        });
        try {
          const response = await handle.response;
          if (response?.ok) return { handle, response, raw: '' };
          const raw = await readBoundedText(response, handle.touch, MAX_ERROR_BYTES).catch(() => '');
          return { handle, response, raw };
        } catch (error) {
          try { handle?.cleanup?.(); } catch {}
          throw error;
        }
      };
      const opened = await open(payload);
      requestHandle = opened.handle;
      const response = opened.response;
      if (!response?.ok) {
        throw httpErrorMessage(Number(response?.status) || 502, opened.raw, { offeredWebSearch });
      }
      const contentType = responseContentType(response);
      const accumulator = createStreamingAccumulator({
        round,
        onTextDelta,
        onReasoningDelta,
        onNativeTool,
        onSources,
        onFunctionCall,
        offeredWebSearch,
        allowEmptyText,
      });
      if (contentType.includes('text/event-stream')) {
        await consumeSseBody(response.body, accumulator, { touch: requestHandle.touch });
        return accumulator.finish();
      }
      const raw = await readBoundedText(response, requestHandle.touch, 0);
      const parsed = safeParseJson(raw);
      if (!parsed || parsed.raw !== undefined) {
        throw invalidModelOutput('模型返回了无法解析的响应，请重试；如果反复失败，请检查模型或网关配置。');
      }
      const result = normalizeResponseObject(parsed, { round, offeredWebSearch, allowEmptyText });
      if (emitJsonResult) {
        if (result.text) onTextDelta(result.text);
        if (result.reasoning) onReasoningDelta(result.reasoning);
        for (const tool of result.nativeTools || []) onNativeTool(tool);
        if (Array.isArray(result.sources) && result.sources.length) {
          const sources = result.sources.map(source => ({ ...source }));
          onSources(sources, sources.map(source => ({ ...source })));
        }
      }
      return result;
    } catch (error) {
      if (isAbortOrTimeout(error, turnSignal)) {
        if (signalScope?.aborted) throw abortError();
        if (turnSignal?.aborted) throw abortError();
        throw driverError('模型响应超时，请稍后重试或检查 Endpoint。', 'AGENT_UPSTREAM_TIMEOUT', 504, { cause: error });
      }
      if (String(error?.code || '').startsWith('AGENT_')) throw error;
      const normalized = normalizeUpstreamErrorMessage(error, { aborted: false });
      const wrapped = driverError(
        '模型服务连接失败，请稍后重试或检查 Endpoint。',
        'AGENT_UPSTREAM_FAILED',
        Number(error?.statusCode) || 502,
        { cause: error },
      );
      try {
        errorLog?.log?.(error, {
          source: 'agent-driver',
          round,
          durationMs: Date.now() - started,
          upstreamMessage: normalized,
        });
      } catch {}
      throw wrapped;
    } finally {
      try { requestHandle?.cleanup?.(); } catch {}
    }
  }

  async function executeDeepSeekWebPayload({
    url,
    requestHeaders,
    payload,
    round = 1,
    turnSignal = null,
    signalScope = null,
    offeredWebSearch = false,
    onTextDelta = () => {},
    onReasoningDelta = () => {},
    onNativeTool = () => {},
    onSources = () => {},
  } = {}) {
    const started = Date.now();
    let requestHandle;
    try {
      requestHandle = upstreamFetch(url, {
        method: 'POST',
        headers: requestHeaders,
        body: JSON.stringify(payload),
        upstreamTimeoutMs,
        signal: turnSignal,
        job: null,
      });
      const response = await requestHandle.response;
      if (!response?.ok) {
        const raw = await readBoundedText(response, requestHandle.touch, MAX_ERROR_BYTES).catch(() => '');
        throw httpErrorMessage(Number(response?.status) || 502, raw, { offeredWebSearch });
      }
      const contentType = responseContentType(response);
      if (contentType.includes('text/event-stream')) {
        const accumulator = createDeepSeekWebStreamAccumulator({
          onTextDelta,
          onReasoningDelta,
          onNativeTool,
          onSources,
          offeredWebSearch,
        });
        await consumeSseBody(response.body, accumulator, { touch: requestHandle.touch });
        return accumulator.finish();
      }
      const raw = await readBoundedText(response, requestHandle.touch, 0);
      const parsed = safeParseJson(raw);
      if (!parsed || parsed.raw !== undefined) {
        throw invalidModelOutput('模型返回了无法解析的响应，请重试；如果反复失败，请检查模型或网关配置。');
      }
      const result = normalizeDeepSeekWebChatResponse(parsed, { offeredWebSearch });
      if (result.text) onTextDelta(result.text);
      if (result.reasoning) onReasoningDelta(result.reasoning);
      for (const tool of result.nativeTools || []) onNativeTool(tool);
      if (Array.isArray(result.sources) && result.sources.length) {
        const sources = result.sources.map(source => ({ ...source }));
        onSources(sources, sources.map(source => ({ ...source })));
      }
      return result;
    } catch (error) {
      if (isAbortOrTimeout(error, turnSignal)) {
        if (signalScope?.aborted) throw abortError();
        if (turnSignal?.aborted) throw abortError();
        throw driverError('模型响应超时，请稍后重试或检查 Endpoint。', 'AGENT_UPSTREAM_TIMEOUT', 504, { cause: error });
      }
      if (String(error?.code || '').startsWith('AGENT_')) throw error;
      const normalized = normalizeUpstreamErrorMessage(error, { aborted: false });
      const wrapped = driverError(
        '模型服务连接失败，请稍后重试或检查 Endpoint。',
        'AGENT_UPSTREAM_FAILED',
        Number(error?.statusCode) || 502,
        { cause: error },
      );
      try {
        errorLog?.log?.(error, {
          source: 'agent-driver',
          round,
          durationMs: Date.now() - started,
          upstreamMessage: normalized,
        });
      } catch {}
      throw wrapped;
    } finally {
      try { requestHandle?.cleanup?.(); } catch {}
    }
  }

  async function searchWeb({
    request,
    model = '',
    query = '',
    providerTools = [],
    signal = null,
    round = 1,
    onTextDelta = () => {},
    onReasoningDelta = () => {},
    onNativeTool = () => {},
    onSources = () => {},
  } = {}) {
    if (!request || request.capabilities?.webSearch !== true) {
      throw driverError('联网搜索未启用，不能向模型提供联网工具。', 'AGENT_RUN_INVALID', 400);
    }
    const normalizedQuery = stringValue(query);
    if (!normalizedQuery) {
      throw driverError('联网搜索缺少查询内容。', 'AGENT_INVALID_TOOL_ARGUMENTS', 400);
    }
    const turnTools = buildTurnTools([], providerTools);
    if (!turnTools.length) {
      throw driverError('缺少原生联网搜索工具定义。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
    }
    const searchInput = [
      {
        role: 'system',
        content: webSearchSystemContent(now()),
      },
      { role: 'user', content: webSearchUserContent(normalizedQuery) },
    ];
    const searchRequest = {
      ...request,
      options: {
        ...(isPlainObject(request.options) ? request.options : {}),
        reasoningEnabled: false,
        reasoningEffort: 'none',
      },
    };
    const searchModel = stringValue(model);
    if (!searchModel) {
      throw driverError('缺少联网搜索模型配置。', 'AGENT_MODEL_REQUIRED', 400);
    }
    const payload = buildResponsesPayload({
      request: searchRequest,
      input: searchInput,
      tools: turnTools,
      requireToolCall: false,
      modelOverride: searchModel,
    });
    return runUpstream(executePayload, {
      payload,
      round: Math.max(1, Math.floor(Number(round) || 1)),
      turnSignal: signal,
      signalScope: signal,
      offeredWebSearch: turnTools,
      allowEmptyText: false,
      emitJsonResult: true,
      onTextDelta,
      onReasoningDelta,
      onNativeTool,
      onSources,
    });
  }

  async function searchDeepSeekWeb({
    request,
    model = '',
    query = '',
    providerTools = [],
    signal = null,
    round = 1,
    onTextDelta = () => {},
    onReasoningDelta = () => {},
    onNativeTool = () => {},
    onSources = () => {},
  } = {}) {
    if (!request || request.capabilities?.webSearch !== true) {
      throw driverError('联网搜索未启用，不能向模型提供联网工具。', 'AGENT_RUN_INVALID', 400);
    }
    const normalizedQuery = stringValue(query);
    if (!normalizedQuery) {
      throw driverError('联网搜索缺少查询内容。', 'AGENT_INVALID_TOOL_ARGUMENTS', 400);
    }
    const searchModel = stringValue(model);
    if (!searchModel) {
      throw driverError('缺少联网搜索模型配置。', 'AGENT_MODEL_REQUIRED', 400);
    }
    const requestedTools = Array.isArray(providerTools) && providerTools.length
      ? providerTools
      : contract.AGENT_WEB_SEARCH_METHOD_TOOLS.deepseek_web;
    const tools = requestedTools.map(tool => (isPlainObject(tool) ? { type: stringValue(tool.type) } : null));
    if (!tools.length || tools.some(tool => !tool || !contract.isDeepSeekWebProviderType(tool.type))) {
      throw driverError('缺少 DeepSeek 原生联网搜索工具定义。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
    }
    return runUpstream(executeDeepSeekWebPayload, {
      url: chatCompletionsTargetUrl,
      requestHeaders: chatCompletionsHeaders,
      payload: {
        model: searchModel,
        thinking: { type: 'disabled' },
        tools,
        messages: [
          { role: 'system', content: webSearchSystemContent(now()) },
          { role: 'user', content: webSearchUserContent(normalizedQuery) },
        ],
        stream: true,
      },
      round: Math.max(1, Math.floor(Number(round) || 1)),
      turnSignal: signal,
      signalScope: signal,
      offeredWebSearch: tools,
      onTextDelta,
      onReasoningDelta,
      onNativeTool,
      onSources,
    });
  }

  async function generateFollowUpSuggestions({
    model = '',
    messages = [],
    finalText = '',
    reasoningEnabled = false,
    reasoningEffort = 'none',
    signal = null,
  } = {}) {
    const initialPayload = buildFollowUpSuggestionsPayload({
      model,
      messages,
      finalText,
      reasoningEnabled,
      reasoningEffort,
      includeStructuredFormat: true,
    });
    if (!initialPayload) return [];
    const timeoutMs = Math.min(upstreamTimeoutMs, FOLLOW_UP_SUGGESTIONS_TIMEOUT_MS);
    const execute = payload => runUpstream(executePayload, {
      payload,
      round: 1,
      turnSignal: signal,
      signalScope: signal,
      offeredWebSearch: false,
      allowEmptyText: false,
      emitJsonResult: false,
      timeoutMs,
    });
    let result;
    try {
      result = await execute(initialPayload);
    } catch (error) {
      if (!followUpStructuredOutputUnsupported(error)) throw error;
      const fallbackPayload = { ...initialPayload };
      delete fallbackPayload.text;
      result = await execute(fallbackPayload);
    }
    return parseFollowUpSuggestions(result?.text);
  }

  function createSession({ request, signal = null, onTextDelta = () => {}, onReasoningDelta = () => {}, onNativeTool = () => {}, onFunctionCall = () => {} } = {}) {
    if (!Array.isArray(request?.resources) || !Array.isArray(request?.messages)) {
      throw driverError('Agent 请求无效', 'AGENT_RUN_INVALID', 400);
    }
    const baseNow = now();
    const deferredHistoryIds = request.resources
      .filter(resource => resource?.source === 'history' && resource.deferred === true)
      .map(resource => resource.id);
    const historyItems = [];
    const historyGroups = new Map();
    const callGroupKeys = new Map();
    const sideEffectCallIds = new Set();
    let groupSequence = 0;
    let pendingFunctionItems = [];
    const webSearchAvailable = request.capabilities?.webSearch === true;
    let usedWebSearch = false;
    const accumulatedSources = [];
    let closed = false;

    async function executeTurn({ payload, round, turnSignal, allowEmptyText = false }) {
      const offeredWebSearchTools = Array.isArray(payload.tools)
        ? payload.tools.filter(tool => contract.isWebSearchProviderType(tool?.type))
        : [];
      const offeredWebSearch = offeredWebSearchTools.length ? offeredWebSearchTools : false;
      return runUpstream(executePayload, {
        payload,
        round,
        turnSignal,
        signalScope: signal,
        offeredWebSearch,
        allowEmptyText,
        onTextDelta,
        onReasoningDelta,
        onNativeTool,
        onFunctionCall,
      });
    }

    async function runTurn({ round = 1, tools = [], providerTools = [], mcpInstructions = [], functionOutputs = null, historyOutputs = null, finalize = false, requireToolCall = false, allowEmptyText = false, workingNote = '', signal: turnSignal = signal } = {}) {
      if (closed) throw abortError();
      if (!Array.isArray(mcpInstructions)) {
        throw driverError('MCP 服务与使用规范格式无效。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
      }
      const outputProjection = Array.isArray(historyOutputs) && historyOutputs.length
        ? historyOutputs
        : (Array.isArray(functionOutputs) ? functionOutputs : []);
      if (outputProjection.length) {
        historyItems.push(...pendingFunctionItems);
        const outputIndexByCallId = new Map();
        for (let index = 0; index < historyItems.length; index += 1) {
          const item = historyItems[index];
          if (item?.type === 'function_call_output' && item.call_id) {
            outputIndexByCallId.set(String(item.call_id), index);
          }
        }
        const newCallIds = [];
        for (const output of outputProjection) {
          const callId = stringValue(output?.callId || output?.call_id);
          if (!callId || typeof output?.output !== 'string') throw invalidModelOutput();
          if (output?.replayRequired === true) sideEffectCallIds.add(callId);
          const declaredRound = Number(output?.round);
          if (Number.isInteger(declaredRound) && declaredRound > 0) {
            const groupKey = `round:${declaredRound}`;
            const previousKey = callGroupKeys.get(callId);
            if (previousKey && previousKey !== groupKey) {
              const previous = historyGroups.get(previousKey);
              previous?.delete(callId);
              if (previous && !previous.size) historyGroups.delete(previousKey);
            }
            if (!historyGroups.has(groupKey)) historyGroups.set(groupKey, new Set());
            historyGroups.get(groupKey).add(callId);
            callGroupKeys.set(callId, groupKey);
          } else if (!callGroupKeys.has(callId)) {
            newCallIds.push(callId);
          }
          const existingIndex = outputIndexByCallId.get(callId);
          if (existingIndex !== undefined) {
            historyItems[existingIndex] = { ...historyItems[existingIndex], output: output.output };
          } else {
            outputIndexByCallId.set(callId, historyItems.length);
            historyItems.push({
              type: 'function_call_output',
              call_id: callId,
              output: output.output,
            });
          }
        }
        if (newCallIds.length) {
          const groupKey = `batch:${++groupSequence}`;
          historyGroups.set(groupKey, new Set(newCallIds));
          for (const callId of newCallIds) callGroupKeys.set(callId, groupKey);
        }
        pendingFunctionItems = [];
      }

      if (!Array.isArray(providerTools)) {
        throw driverError('原生工具定义无效。', 'AGENT_TOOL_DESCRIPTOR_INVALID', 400);
      }
      if (!webSearchAvailable && providerTools.length) {
        throw driverError('联网搜索未启用，不能向模型提供联网工具。', 'AGENT_RUN_INVALID', 400);
      }
      const effectiveProviderTools = webSearchAvailable && !finalize ? providerTools : [];
      if (!finalize && webSearchAvailable
        && effectiveProviderTools.some(tool => contract.isWebSearchProviderType(tool?.type))) {
        usedWebSearch = true;
      }

      const turnTools = buildTurnTools(finalize ? [] : tools, effectiveProviderTools);
      // The broker hydrates resources in place. Pin their original user messages
      // for this Run only, even after the tool receipts have been compressed.
      const { input: baseInput, protectedMessages, optionalSystemBlocks = [] } = assembleAgentInput(request, {
        now: baseNow,
        deferredHistoryIds,
        turnTools,
        mcpInstructions: finalize ? [] : mcpInstructions,
        workingNote,
      });
      const input = [...baseInput, ...historyItems];
      const effectiveInput = finalize
        ? [{ role: 'system', content: AGENT_FINALIZE_NOTICE }, ...input]
        : input;
      let payload = buildResponsesPayload({
        request,
        input: effectiveInput,
        tools: turnTools,
        requireToolCall: !finalize && requireToolCall === true,
      });
      const protectedMessageIndexes = [];
      for (let index = 0; index < payload.input.length; index += 1) {
        if (protectedMessages.has(payload.input[index])) protectedMessageIndexes.push(index);
      }
      const historyOffset = baseInput.length + (finalize ? 1 : 0);
      const groupedHistory = [];
      for (const [groupKey, callIds] of historyGroups) {
        if (!callIds.size) continue;
        const indexes = [];
        for (let index = 0; index < historyItems.length; index += 1) {
          if (callIds.has(String(historyItems[index]?.call_id || ''))) indexes.push(historyOffset + index);
        }
        if (indexes.length) groupedHistory.push({ groupKey, callIds, indexes });
      }
      groupedHistory.sort((left, right) => left.indexes[0] - right.indexes[0]);
      const latestHistoryGroup = groupedHistory.at(-1);
      const requiredToolGroups = groupedHistory
        .filter(group => group === latestHistoryGroup
          || [...group.callIds].some(callId => sideEffectCallIds.has(callId)))
        .map(group => group.indexes);
      const toolHistoryGroups = groupedHistory.map(group => group.indexes);
      const toolTokens = estimateTextTokens(JSON.stringify(turnTools || []));
      const inputBudgetTokens = Math.max(1, inputBudgetForContextWindow(contextWindowTokens) - toolTokens - 256);
      payload = applyContextBudgetToResponsesPayload(payload, {
        contextWindowTokens,
        inputBudgetTokens,
        protectedMessageIndexes,
        optionalSystemBlocks,
        requiredToolGroups,
        toolHistoryGroups,
        summarizeOmitted: summarizeOmitted === true,
        buildSummary: (omitted, maxTokens) => contextRecall.buildStructuredHistorySummary(omitted, {
          maxChars: Math.max(256, Math.floor(maxTokens * 2)),
        }),
      });
      const result = await executeTurn({ payload, round, turnSignal, allowEmptyText });

      if (result.functionCalls.length) {
        pendingFunctionItems = result.functionCalls
          .filter(call => call.name !== contract.AGENT_READY_TOOL_NAME)
          .map(call => ({
            type: 'function_call',
            call_id: call.callId,
            name: call.name,
            arguments: call.arguments,
          }));
        const replayItems = Array.isArray(result.replayItems)
          ? result.replayItems.filter(item => !(
            item?.type === 'function_call' && item.name === contract.AGENT_READY_TOOL_NAME
          ))
          : [];
        if (replayItems.length) {
          historyItems.push(...replayItems.map(item => ({ ...item })));
        }
      }

      if (usedWebSearch && Array.isArray(result.sources) && result.sources.length) {
        mergeSources(accumulatedSources, result.sources);
      }
      if (!result.functionCalls.length && accumulatedSources.length) {
        const alreadyHasSources = /(?:^|\n)###\s*来源\s*\n/.test(String(result.text || ''));
        if (!alreadyHasSources) {
          const markdown = webSourcesMarkdown(accumulatedSources);
          if (markdown) {
            if (result.streamedText) {
              onTextDelta(markdown);
            }
            result.text = `${result.text}${markdown}`;
          }
        }
      }
      return result;
    }

    function close() {
      closed = true;
    }

    return Object.freeze({ runTurn, close, get webSearchAvailable() { return webSearchAvailable; } });
  }

  return Object.freeze({ createSession, searchWeb, searchDeepSeekWeb, generateFollowUpSuggestions, targetUrl });
}


module.exports = {
  AGENT_SYSTEM_PROMPT,
  AGENT_FINALIZE_NOTICE,
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  buildAgentInput,
  buildResponsesPayload,
  currentDatePrompt,
  buildTurnTools,
  createResponsesDriver,
  normalizeResponseObject,
  parseSseBlock,
  httpErrorMessage,
  responsesToolForDescriptor,
};
