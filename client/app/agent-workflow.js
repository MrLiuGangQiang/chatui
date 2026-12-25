(function initChatUIAppAgentWorkflow(root) {
  'use strict';

  const REGISTRY_KEY = Symbol.for('chatui.module-registry.v1');
  const registry = root?.[REGISTRY_KEY];
  const contract = registry?.get?.('agentContract')
    || (typeof require === 'function' ? require('../../shared/agent-contract') : {});
  const defaultAgentService = registry?.get?.('agentService')
    || (typeof require === 'function' ? require('../services/agent-service') : {});
  const sessionConfig = root?.ChatUIAppSessionConfig
    || root?.ChatUIApp?.sessionConfig
    || (typeof require === 'function' ? require('./session-config') : {});
  const formattingFallback = root?.ChatUIAppFormatting
    || (typeof require === 'function' ? require('./formatting') : {});
  const contextRecall = registry?.get?.('contextRecall')
    || (typeof require === 'function' ? require('../core/context-recall') : {});

  const WAITING_TEXT = '正在处理你的请求';
  const MAX_HISTORY_MESSAGES = 96;
  const MAX_MESSAGE_CHARS = 24000;
  const MAX_HISTORY_CHARS = 160000;
  const MAX_HISTORY_SUMMARY_CHARS = 4800;
  const MAX_REFERENCE_CONTEXT_CHARS = 3200;
  const RECENT_UNSUMMARIZED_MESSAGES = 24;
  const MAX_RESOURCE_TEXT_CHARS = 60000;
  const MAX_AGENT_RESOURCES = Math.max(1, Number(contract.AGENT_MAX_RESOURCES) || 64);
  const MAX_AGENT_IMAGE_TASK = Math.max(1, Number(contract.AGENT_IMAGE_TASK_MAX) || 16);
  const MAX_HISTORY_IMAGE_RESOURCES = 12;
  const MAX_HISTORY_IMAGE_LOOKBACK = 12;
  const MAX_HISTORY_FILE_LOOKBACK = 16;
  const MAX_HISTORY_FILE_RESOURCES = 4;
  const INTERRUPTED_TURN_NOTICE = contract.AGENT_INTERRUPTED_TURN_NOTICE
    || '[上一用户请求已中断或已被后续用户消息取代，尚未完成。该请求只属于历史记录，不是当前任务；不得继续执行旧请求、把它合并到当前任务，或仅因旧请求及其历史附件调用工具。只有当前最新用户消息明确要求继续、重试、补充、纠正或指代该历史请求时，才可按本轮要求承接。]';
  const SUPPORTED_IMAGE_MIMES = new Set([
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'image/bmp',
    'image/svg+xml',
    'image/avif',
    'image/heic',
    'image/heif',
  ]);

  function normalizeImageMime(value = '') {
    const mime = String(value || '').split(';')[0].trim().toLowerCase().replace(/^image\/jpg$/, 'image/jpeg');
    return SUPPORTED_IMAGE_MIMES.has(mime) ? mime : '';
  }

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function text(value = '') {
    return String(value ?? '').trim();
  }

  function parseIndex(value) {
    if (value === null || value === undefined || value === '') return null;
    const index = Number(value);
    return Number.isFinite(index) && index >= 0 ? Math.floor(index) : null;
  }

  function abortError(message = '已停止') {
    const error = typeof DOMException === 'function'
      ? new DOMException(message, 'AbortError')
      : new Error(message);
    if (!error.name || error.name === 'Error') error.name = 'AbortError';
    return error;
  }

  function isAbortLike(error, signal) {
    return !!signal?.aborted
      || error?.name === 'AbortError'
      || error?.cancelled === true
      || ['AGENT_CANCELLED', 'JOB_CANCELLED', 'JOB_STOPPED'].includes(String(error?.code || ''));
  }

  function terminalJobError(message = '任务失败，请稍后重试。') {
    const error = new Error(text(message) || '任务失败，请稍后重试。');
    error.name = 'JobTerminalError';
    error.terminalJob = true;
    return error;
  }

  function terminalErrorFromJob(job = {}) {
    return terminalJobError(job?.error?.message || '任务失败，请稍后重试。');
  }

  function isMissingJobError(error) {
    const status = Number(error?.statusCode || error?.status || 0);
    return status === 404
      || ['JOB_NOT_FOUND', 'AGENT_JOB_NOT_FOUND'].includes(String(error?.code || ''))
      || /任务不存在|任务已失效|已重启/.test(String(error?.message || ''));
  }

  function agentImageLimitError(context = {}) {
    const generated = Array.isArray(context?.liveImages) ? context.liveImages.length : 0;
    if (generated < MAX_AGENT_IMAGE_TASK) return null;
    return terminalJobError(`已生成 ${generated} / ${MAX_AGENT_IMAGE_TASK} 张，已达到单任务上限，请新建一条消息继续生成`);
  }

  function normalizeTrace(trace = {}) {
    if (typeof contract.normalizeTrace === 'function') return contract.normalizeTrace(trace);
    const source = isPlainObject(trace) ? trace : {};
    const status = ['running', 'ready', 'failed', 'cancelled'].includes(source.status) ? source.status : 'running';
    const steps = (Array.isArray(source.steps) ? source.steps : []).map((step, index) => {
      if (!isPlainObject(step)) return null;
      const summary = text(step.summary || step.stage || '正在处理');
      if (!summary) return null;
      const requestedRaw = Number(step.requestedCount);
      const requestedCount = Number.isSafeInteger(requestedRaw) && requestedRaw > 0 ? Math.min(100000, requestedRaw) : 0;
      const requestedTotalRaw = Number(step.requestedTotal);
      const requestedTotal = Number.isSafeInteger(requestedTotalRaw) && requestedTotalRaw > 0 ? Math.min(100000, requestedTotalRaw) : 0;
      const taskLimitRaw = Number(step.taskLimit);
      const taskLimit = Number.isSafeInteger(taskLimitRaw) && taskLimitRaw > 0 ? Math.min(100000, taskLimitRaw) : 0;
      const hasGeneratedCount = step.generatedCount !== undefined && step.generatedCount !== null && step.generatedCount !== '';
      const generatedRaw = hasGeneratedCount ? Number(step.generatedCount) : NaN;
      const generatedCount = Number.isSafeInteger(generatedRaw) && generatedRaw >= 0 ? Math.min(100000, generatedRaw) : null;
      return {
        id: text(step.id) || `step-${index + 1}`,
        stage: text(step.stage),
        status: ['running', 'completed', 'failed'].includes(step.status) ? step.status : 'completed',
        summary,
        ...(step.capability ? { capability: text(step.capability) } : {}),
        ...(step.label ? { label: text(step.label) } : {}),
        ...(requestedCount ? { requestedCount } : {}),
        ...(requestedTotal ? { requestedTotal } : {}),
        ...(generatedCount !== null ? { generatedCount } : {}),
        ...(taskLimit ? { taskLimit } : {}),
        ...(step.serverName ? { serverName: text(step.serverName) } : {}),
        ...(step.toolName ? { toolName: text(step.toolName) } : {}),
        ...(step.decision ? { decision: text(step.decision) } : {}),
        ...(Array.isArray(step.evidence) && step.evidence.length ? { evidence: step.evidence.map(text).filter(Boolean) } : {}),
        ...(typeof step.liveText === 'string' && step.liveText ? { liveText: step.liveText } : {}),
        ...(typeof step.liveReasoning === 'string' && step.liveReasoning ? { liveReasoning: step.liveReasoning } : {}),
        ...(Number(step.liveSourceCount) > 0 ? { liveSourceCount: Math.floor(Number(step.liveSourceCount)) } : {}),
      };
    }).filter(Boolean);
    return {
      schema_version: text(source.schema_version) || 'agent_trace.v1',
      status,
      title: text(source.title) || WAITING_TEXT,
      ...(source.progressText ? { progressText: String(source.progressText) } : {}),
      steps,
      updatedAt: Number(source.updatedAt) || Date.now(),
    };
  }

  function createInitialTrace() {
    const base = typeof contract.createAgentTrace === 'function'
      ? contract.createAgentTrace({ title: WAITING_TEXT })
      : { schema_version: 'agent_trace.v1', status: 'running', title: WAITING_TEXT, steps: [] };
    return normalizeTrace({
      ...base,
      title: WAITING_TEXT,
      status: 'running',
      steps: [{
        id: 'stage-prepare',
        stage: 'prepare',
        status: 'running',
        summary: '准备上下文',
      }],
    });
  }

  function imageTraceStepCounts(step = {}) {
    const requestedRaw = Number(step?.requestedCount);
    const requested = Number.isSafeInteger(requestedRaw) && requestedRaw > 0 ? requestedRaw : 0;
    const requestedTotalRaw = Number(step?.requestedTotal);
    const requestedTotal = Number.isSafeInteger(requestedTotalRaw) && requestedTotalRaw > 0 ? requestedTotalRaw : 0;
    const taskLimitRaw = Number(step?.taskLimit);
    const taskLimit = Number.isSafeInteger(taskLimitRaw) && taskLimitRaw > 0 ? taskLimitRaw : 0;
    const hasGenerated = step?.generatedCount !== undefined && step?.generatedCount !== null && step?.generatedCount !== '';
    const generatedRaw = hasGenerated ? Number(step.generatedCount) : NaN;
    const generated = Number.isSafeInteger(generatedRaw) && generatedRaw >= 0 ? generatedRaw : null;
    return { requested, requestedTotal, taskLimit, generated };
  }

  function traceDisplayTitle(trace = {}, options = {}) {
    const normalized = normalizeTrace(trace);
    if (normalized.status === 'ready') return '已完成处理';
    if (normalized.status === 'failed') return '处理未完成';
    if (normalized.status === 'cancelled') return '任务已停止';
    const derived = typeof formattingFallback.traceStatusTitle === 'function'
      ? formattingFallback.traceStatusTitle(normalized)
      : '';
    const title = text(derived) || text(normalized.title) || WAITING_TEXT;
    const limit = Math.max(0, Math.floor(Number(options?.imageProgress?.limit) || 0));
    if (!limit || normalized.status !== 'running') return title;
    const imageSteps = normalized.steps.filter(step => step?.capability === 'image');
    const runningSteps = imageSteps.filter(step => step?.status === 'running');
    if (!runningSteps.length) return title;
    const generated = Math.max(0, Math.min(limit, Math.floor(Number(options?.imageProgress?.generated) || 0)));
    const imageCounts = imageSteps.map(imageTraceStepCounts);
    const declaredTotal = Math.max(0, ...imageCounts.map(counts => counts.requestedTotal));
    const runningRequested = runningSteps.reduce((sum, step) => sum + imageTraceStepCounts(step).requested, 0);
    if (!runningRequested && !declaredTotal) return title;
    const completedGenerated = imageSteps
      .filter(step => step?.status === 'completed')
      .reduce((sum, step) => {
        const counts = imageTraceStepCounts(step);
        return sum + (counts.generated !== null ? counts.generated : counts.requested);
      }, 0);
    const target = Math.min(limit, Math.max(declaredTotal, runningRequested + completedGenerated, generated));
    if (!target) return title;
    return `${title}(${Math.min(generated, target)}/${target})`;
  }

  function traceToHtml(trace = {}, deps = {}, options = {}) {
    const normalized = normalizeTrace(trace);
    const title = traceDisplayTitle(normalized, options);
    const renderer = typeof deps.intentReasoningHtml === 'function'
      ? deps.intentReasoningHtml
      : formattingFallback.intentReasoningHtml || root?.ChatUIAppFormatting?.intentReasoningHtml;
    if (typeof renderer === 'function' && (normalized.steps.length || normalized.progressText)) {
      try {
        const rendered = renderer(normalized, {
          collapsed: options.collapsed === true,
          currentStatus: title,
          headerTitle: title,
          variant: options.variant || '',
        });
        if (rendered?.html) return String(rendered.html);
      } catch {}
    }
    const pending = typeof deps.pendingFeedbackHtml === 'function'
      ? deps.pendingFeedbackHtml
      : formattingFallback.pendingFeedbackHtml || root?.ChatUIAppFormatting?.pendingFeedbackHtml;
    return typeof pending === 'function' ? pending(WAITING_TEXT) : WAITING_TEXT;
  }

  const TOOL_TRACE_STAGES = new Set(['select_capability', 'execute_capability']);
  const TOOL_TRACE_CAPABILITIES = new Set(['mcp', 'image', 'web_search']);

  function isToolTraceStep(step = {}) {
    return TOOL_TRACE_STAGES.has(String(step?.stage || ''))
      || TOOL_TRACE_CAPABILITIES.has(String(step?.capability || ''));
  }

  function traceHasToolActivity(trace = {}) {
    const steps = Array.isArray(trace?.steps) ? trace.steps : [];
    return steps.some(isToolTraceStep);
  }

  function traceHasProcessActivity(trace = {}) {
    return traceHasToolActivity(trace) || Boolean(String(trace?.progressText || '').trim());
  }

  function mergeTraceContinuity(currentTrace, nextTrace) {
    const current = normalizeTrace(currentTrace);
    const next = normalizeTrace(nextTrace);
    const nextIds = new Set(next.steps.map(step => String(step.id || '')));
    const nextStages = new Set(next.steps.map(step => String(step.stage || '')));
    const carried = current.steps
      .filter(step => step.id === 'stage-prepare')
      .filter(step => !nextIds.has(String(step.id || '')) && !nextStages.has(String(step.stage || '')))
      .map(step => ({
        ...step,
        status: next.status === 'running' && !next.steps.some(item => item.stage !== 'prepare')
          ? step.status
          : 'completed',
        summary: '准备上下文',
      }));
    if (!carried.length) return next;
    return normalizeTrace({ ...next, steps: [...carried, ...next.steps] });
  }

  function traceStepStructureSignature(step = {}) {
    return [
      step.id || '',
      step.stage || '',
      step.status || '',
      step.capability || '',
      step.label || '',
      step.serverName || '',
      step.toolName || '',
      step.summary || '',
      Number(step.requestedTotal) || 0,
      Number(step.taskLimit) || 0,
    ];
  }

  function traceStepSignature(step = {}) {
    return [
      ...traceStepStructureSignature(step),
      typeof step.liveText === 'string' ? step.liveText : '',
      typeof step.liveReasoning === 'string' ? step.liveReasoning : '',
      Number(step.liveSourceCount) || 0,
      Number(step.requestedCount) || 0,
      step.generatedCount === undefined || step.generatedCount === null ? '' : Number(step.generatedCount) || 0,
    ];
  }

  function traceSignature(trace = {}) {
    const normalized = normalizeTrace(trace);
    return JSON.stringify([
      normalized.status,
      normalized.progressText || '',
      normalized.steps.map(traceStepSignature),
    ]);
  }

  function waitingTraceRenderSignature(trace = {}) {
    return JSON.stringify([
      traceSignature(trace),
      traceStructureSignature(trace),
    ]);
  }

  function preferNewerAgentTrace(current, next) {
    if (!isPlainObject(current)) return isPlainObject(next) ? next : null;
    if (!isPlainObject(next)) return current;
    const currentUpdatedAt = Number(current.updatedAt) || 0;
    const nextUpdatedAt = Number(next.updatedAt) || 0;
    if (currentUpdatedAt !== nextUpdatedAt) return nextUpdatedAt > currentUpdatedAt ? next : current;
    const currentTerminal = ['ready', 'failed', 'cancelled'].includes(String(current.status || ''));
    const nextTerminal = ['ready', 'failed', 'cancelled'].includes(String(next.status || ''));
    if (currentTerminal !== nextTerminal) return nextTerminal ? next : current;
    const currentSteps = Array.isArray(current.steps) ? current.steps.length : 0;
    const nextSteps = Array.isArray(next.steps) ? next.steps.length : 0;
    if (currentSteps !== nextSteps) return nextSteps > currentSteps ? next : current;
    const currentProgress = String(current.progressText || '').length;
    const nextProgress = String(next.progressText || '').length;
    return nextProgress > currentProgress ? next : current;
  }

  function traceStructureSignature(trace = {}) {
    const normalized = normalizeTrace(trace);
    return JSON.stringify([
      normalized.status,
      normalized.title,
      Boolean(String(normalized.progressText || '').trim()),
      normalized.steps.some(step => Boolean(
        step.liveText || step.liveReasoning || Number(step.liveSourceCount) > 0
      )),
      normalized.steps.map(traceStepStructureSignature),
    ]);
  }

  function escapeHtml(value = '') {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[ch]));
  }

  function renderFallbackMarkdown(value = '') {
    return `<p>${escapeHtml(String(value || '')).replace(/\n/g, '<br>')}</p>`;
  }

  function isImageAttachment(item = {}) {
    const type = String(item?.type || item?.mime || item?.file?.type || '').trim();
    if (/^image\//i.test(type)) return true;
    const data = String(item?.dataUrl || item?.src || item?.previewSrc || '');
    if (/^data:image\//i.test(data)) return true;
    return /\.(?:png|jpe?g|gif|webp|bmp|svg|avif|heic|heif)$/i.test(String(item?.name || item?.filename || item?.file?.name || ''));
  }

  function normalizeImageMime(value = '') {
    const mime = String(value || '').trim().toLowerCase();
    return SUPPORTED_IMAGE_MIMES.has(mime) ? mime : '';
  }

  function sniffImageMime(dataUrl = '') {
    const raw = String(dataUrl || '').trim();
    if (/^data:image\/svg\+xml/i.test(raw) || /^\s*(?:<\?xml[^>]*>\s*)?<svg\b/i.test(raw)) return 'image/svg+xml';
    const matched = raw.match(/^data:([^;,]+)(?:;[^,]*)?,([\s\S]*)$/i);
    if (!matched) return '';
    const declared = normalizeImageMime(matched[1]);
    const payload = String(matched[2] || '').replace(/\s+/g, '');
    if (/^iVBORw0KGgo/.test(payload)) return 'image/png';
    if (/^\/9j\//.test(payload)) return 'image/jpeg';
    if (/^R0lGOD/.test(payload)) return 'image/gif';
    if (/^UklGR/.test(payload)) return 'image/webp';
    if (/^Qk/.test(payload)) return 'image/bmp';
    return declared;
  }

  function imageMime(item = {}, dataUrl = '') {
    const sniffed = sniffImageMime(dataUrl);
    if (sniffed) return sniffed;
    return normalizeImageMime(item?.type || item?.mime || item?.file?.type || '');
  }

  function attachmentName(item = {}, type = 'image', index = 1) {
    return (text(item?.name || item?.filename || item?.file?.name)
      || (type === 'image' ? `image-${index}` : `attachment-${index}`)).slice(0, 240);
  }

  function normalizedMime(item = {}, type = 'file') {
    const declared = text(item?.type || item?.mime || item?.file?.type);
    if (type === 'image') return imageMime(item);
    return declared || 'application/octet-stream';
  }

  function resourceId(prefix, index, name = '', used = new Set()) {
    const clean = String(name || '')
      .replace(/[^A-Za-z0-9_.:-]+/g, '_')
      .replace(/^[^A-Za-z0-9]+/, '')
      .slice(0, 48);
    const base = `${prefix}-${index}${clean ? `-${clean}` : ''}`.slice(0, 120);
    let id = base;
    let suffix = 2;
    while (used.has(id)) {
      id = `${base.slice(0, 116)}-${suffix}`;
      suffix += 1;
    }
    used.add(id);
    return id;
  }

  function resourceFingerprint(resource = {}) {
    const data = String(resource.data || '');
    if (data) {
      return `${resource.type}:${resource.mime}:${data.length}:${data.slice(0, 96)}:${data.slice(-96)}`;
    }
    const content = String(resource.text || '');
    return `${resource.type}:${resource.name}:${resource.mime}:${content.length}:${content.slice(0, 96)}`;
  }

  function mergeAttachmentLists(left = [], right = []) {
    const result = [];
    const seen = new Set();
    for (const item of [...(Array.isArray(left) ? left : []), ...(Array.isArray(right) ? right : [])]) {
      if (!item || typeof item !== 'object') continue;
      const key = text(item.attachmentId || item.attachment_id || item.imageId || item.image_id || item.id)
        || `${text(item.name || item.filename || item.file?.name)}:${String(item.src || item.dataUrl || item.previewSrc || '').slice(-120)}`;
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      result.push(item);
    }
    return result;
  }

  async function imageSizeForResource(dataUrl, item, deps) {
    const width = Number(item?.width || item?.originalWidth || item?.previewWidth || item?.preview_width || 0);
    const height = Number(item?.height || item?.originalHeight || item?.previewHeight || item?.preview_height || 0);
    if (width > 0 && height > 0) return { width: Math.floor(width), height: Math.floor(height) };
    if (typeof deps.imageSrcSize !== 'function' || !dataUrl) return { width: 0, height: 0 };
    try {
      const measured = await deps.imageSrcSize(dataUrl);
      return {
        width: Math.max(0, Math.floor(Number(measured?.width) || 0)),
        height: Math.max(0, Math.floor(Number(measured?.height) || 0)),
      };
    } catch {
      return { width: 0, height: 0 };
    }
  }

  async function materializeAttachment(item, source, index, options, deps, usedIds, notes) {
    const type = isImageAttachment(item) ? 'image' : 'file';
    const name = attachmentName(item, type, index);
    const contextual = source === 'history' || source === 'context';
    if (type === 'image') {
      const ref = text(item.dataUrl || item.src || item.previewSrc || item.persistedSrc);
      let data = ref;
      if (data && !/^data:image\//i.test(data) && typeof deps.imageRefToDataUrl === 'function') {
        try {
          data = await deps.imageRefToDataUrl(data, name);
        } catch (error) {
          if (contextual) {
            notes.push(`${name}：图片缓存不可用`);
            return null;
          }
          const readError = new Error('图片未成功读取，无法发送给模型，请重新上传图片后再试');
          readError.code = 'AGENT_IMAGE_RESOURCE_INVALID';
          readError.cause = error;
          throw readError;
        }
      }
      if (!/^data:image\//i.test(data || '')) {
        if (contextual) {
          notes.push(`${name}：${item.unsupportedReason || '图片内容不可用'}`);
          return null;
        }
        const error = new Error(item.unsupportedReason || '图片未成功读取，无法发送给模型，请重新上传图片后再试');
        error.code = 'AGENT_IMAGE_RESOURCE_INVALID';
        throw error;
      }
      const mime = imageMime(item, data);
      if (!mime) {
        if (contextual) {
          notes.push(`${name}：图片格式无法识别`);
          return null;
        }
        const error = new Error('图片格式无法识别，请重新上传支持的图片后再试');
        error.code = 'AGENT_IMAGE_RESOURCE_INVALID';
        throw error;
      }
      const size = await imageSizeForResource(data, item, deps);
      const sourceIndex = Number(item.sourceIndex ?? item.source_index);
      const referenceId = text(item.referenceId || item.reference_id);
      return {
        id: resourceId(`img-${source}`, index, name, usedIds),
        type: 'image',
        name,
        mime,
        source,
        ...(Number.isSafeInteger(sourceIndex) && sourceIndex > 0 ? { sourceIndex } : {}),
        ...(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(referenceId) ? { referenceId } : {}),
        data,
        ...(size.width ? { width: size.width } : {}),
        ...(size.height ? { height: size.height } : {}),
      };
    }

    let data = text(item.fileData || item.file_data || '');
    if (!data && /^data:/i.test(String(item.data || ''))) data = String(item.data);
    if (!data && /^data:/i.test(String(item.dataUrl || ''))) data = String(item.dataUrl);
    if (data && !/^data:/i.test(data)) data = `data:${normalizedMime(item, 'file')};base64,${data.replace(/\s+/g, '')}`;
    const fileText = String(item.text || '').slice(0, MAX_RESOURCE_TEXT_CHARS);
    if (data || fileText) {
      return {
        id: resourceId(`file-${source}`, index, name, usedIds),
        type: 'file',
        name,
        mime: normalizedMime(item, 'file'),
        source,
        ...(data ? { data } : { text: fileText }),
      };
    }
    if (item.unsupportedReason) notes.push(`${name}：${String(item.unsupportedReason).slice(0, 240)}`);
    return null;
  }

  async function prepareAttachmentList(list, source, options, deps, usedIds, notes, anchors = null) {
    const sourceList = Array.isArray(list) ? list : [];
    if (!sourceList.length) return [];
    const tagged = sourceList.map(item => ({ ...(item && typeof item === 'object' ? item : {}), __chatuiAgentSource: source }));
    let prepared = tagged;
    if (typeof deps.prepareChatAttachments === 'function' && source !== 'context' && source !== 'history') {
      prepared = await deps.prepareChatAttachments(tagged, {
        config: options.config,
        signal: options.signal,
        sessionId: options.sessionId,
      });
    }
    if (!Array.isArray(prepared) || prepared.length !== tagged.length) {
      const error = new Error('附件准备结果不完整，请重新选择附件后再试');
      error.code = 'AGENT_ATTACHMENT_PREPARE_FAILED';
      throw error;
    }
    const preparedList = prepared;
    const resources = [];
    for (let index = 0; index < preparedList.length; index += 1) {
      const original = tagged[index] || {};
      const item = { ...original, ...(preparedList[index] || {}) };
      if (item.sourceIndex === undefined && original.sourceIndex !== undefined) item.sourceIndex = original.sourceIndex;
      if (item.referenceId === undefined && original.referenceId !== undefined) item.referenceId = original.referenceId;
      const actualSource = ['current', 'quoted', 'history', 'context'].includes(item.__chatuiAgentSource)
        ? item.__chatuiAgentSource
        : source;
      try {
        const resource = await materializeAttachment(item, actualSource, index + 1, options, deps, usedIds, notes);
        if (resource) {
          resources.push(resource);
          const historyMessageIndex = parseIndex(original.__chatuiHistoryMessageIndex);
          if (actualSource === 'history' && anchors && historyMessageIndex !== null) {
            anchors.push({ resourceId: resource.id, sourceMessageIndex: historyMessageIndex });
          }
        }
      } catch (error) {
        if (actualSource === 'history' || actualSource === 'context') continue;
        throw error;
      }
    }
    return resources;
  }

  function parseHistoryContext(value) {
    if (!value) return null;
    if (typeof value === 'object') return value;
    try {
      const parsed = JSON.parse(String(value));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function resolveHistoryCutoff(sourceMessages, options = {}) {
    const messages = Array.isArray(sourceMessages) ? sourceMessages : [];
    const replacementIndex = parseIndex(options.replacementIndex);
    if (replacementIndex !== null) return Math.min(messages.length, replacementIndex);
    const currentIndex = parseIndex(options.currentUserMessageIndex);
    if (currentIndex !== null && messages[currentIndex]?.role === 'user') return currentIndex;
    if (options.userMessageId) {
      const found = messages.findIndex(message => message?.role === 'user' && String(message?.id || '') === String(options.userMessageId));
      if (found >= 0) return found;
    }
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]?.role === 'user') return index;
    }
    return messages.length;
  }

  function findLastMessageIndex(sourceMessages, cutoff, role = '') {
    for (let index = Math.min(sourceMessages.length, cutoff) - 1; index >= 0; index -= 1) {
      if (!role || sourceMessages[index]?.role === role) return index;
    }
    return -1;
  }

  function imageContextReferenceIds(context) {
    const ids = new Set();
    const add = value => {
      const id = text(value);
      if (id) ids.add(id);
    };
    add(context?.referenceId);
    add(context?.selectedReferenceId);
    for (const item of Array.isArray(context?.attachments) ? context.attachments : []) {
      add(item?.referenceId || item?.reference_id);
      add(item?.imageId || item?.image_id);
      add(item?.id);
    }
    return ids;
  }

  function findImageContextMessageIndex(sourceMessages, cutoff, context, session = null) {
    const ids = imageContextReferenceIds(context);
    if (!ids.size) return -1;
    for (let index = cutoff - 1; index >= 0; index -= 1) {
      const candidate = parseHistoryContext(sourceMessages[index]?.imageContext);
      const candidateIds = imageContextReferenceIds(candidate);
      if ([...ids].some(id => candidateIds.has(id))) {
        return sourceMessages[index]?.role === 'user'
          ? index
          : findUserMessageForImageMessage(sourceMessages, cutoff, index);
      }
    }
    const display = Array.isArray(session?.display) ? session.display : [];
    for (let index = display.length - 1; index >= 0; index -= 1) {
      const item = display[index];
      const candidate = parseHistoryContext(item?.imageContext);
      const candidateIds = imageContextReferenceIds(candidate);
      if (![...ids].some(id => candidateIds.has(id))) continue;
      const messageIndex = parseIndex(item?.messageIndex);
      if (messageIndex !== null && messageIndex < cutoff && sourceMessages[messageIndex]?.role === 'user') {
        return messageIndex;
      }
      const responseIndex = parseIndex(item?.responseIndex);
      if (responseIndex !== null && responseIndex < cutoff) {
        const anchor = findUserMessageForImageMessage(sourceMessages, cutoff, responseIndex);
        if (anchor >= 0) return anchor;
      }
    }
    return -1;
  }

  function findUserMessageForImageMessage(sourceMessages, cutoff, imageMessageIndex) {
    if (imageMessageIndex < 0) return findLastMessageIndex(sourceMessages, cutoff, 'user');
    if (sourceMessages[imageMessageIndex]?.role === 'user') return imageMessageIndex;
    for (let index = imageMessageIndex - 1; index >= 0; index -= 1) {
      if (sourceMessages[index]?.role === 'user') return index;
    }
    return -1;
  }

  async function collectHistoryAttachments(sessionId, options, deps, notes = []) {
    const state = deps.state || options.state || {};
    const session = (state.sessions || []).find(item => item?.id === sessionId) || options.session || {};
    const sourceMessages = Array.isArray(session.messages) && session.messages.length
      ? session.messages
      : (Array.isArray(state.messages) ? state.messages : []);
    const cutoff = resolveHistoryCutoff(sourceMessages, options);
    const candidates = [];
    const seen = new Set();
    const imageKey = item => text(item.attachmentId || item.attachment_id || item.imageId || item.image_id || item.id)
      || `${text(item.name || item.filename || item.file?.name)}:${String(item.src || item.dataUrl || item.previewSrc || '').slice(-160)}`;
    const pushCandidate = (item, messageIndex, extra = {}) => {
      if (!item || typeof item !== 'object') return false;
      const index = parseIndex(messageIndex);
      if (index === null || index >= cutoff) return false;
      const key = imageKey(item);
      if (key && seen.has(key)) return false;
      if (key) seen.add(key);
      candidates.push({ ...item, ...extra, __chatuiHistoryMessageIndex: index });
      return true;
    };

    const hasPersistedGeneratedImageMessages = sourceMessages
      .slice(0, cutoff)
      .some(message => message?.role === 'assistant'
        && parseHistoryContext(message?.imageContext)?.attachments?.length);
    const minImageIndex = Math.max(0, cutoff - MAX_HISTORY_IMAGE_LOOKBACK);
    let imageCount = 0;
    const addImageGroup = (items, role, knownMessageIndex, context = {}) => {
      const entries = (Array.isArray(items) ? items : []).filter(item => item && isImageAttachment(item));
      if (!entries.length) return;
      const anchor = role === 'user'
        ? (knownMessageIndex >= 0 ? knownMessageIndex : findLastMessageIndex(sourceMessages, cutoff, 'user'))
        : findUserMessageForImageMessage(sourceMessages, cutoff, knownMessageIndex);
      if (anchor < 0 || anchor < minImageIndex) return;
      const groupReferenceId = text(context.referenceId || context.selectedReferenceId);
      for (let position = 0; position < entries.length && imageCount < MAX_HISTORY_IMAGE_RESOURCES; position += 1) {
        const item = entries[position];
        const sourceIndex = Number(item.sourceIndex ?? item.source_index);
        const referenceId = text(item.referenceId || item.reference_id || groupReferenceId);
        if (pushCandidate(item, anchor, {
          ...(Number.isSafeInteger(sourceIndex) && sourceIndex > 0 ? { sourceIndex } : {}),
          ...(referenceId && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(referenceId) ? { referenceId } : {}),
        })) {
          imageCount += 1;
        }
      }
    };
    const restoreContextImages = async context => {
      if (!context?.attachments?.length) return [];
      if (typeof deps.restoreImageAttachmentsFromContext === 'function') {
        try {
          const restored = await deps.restoreImageAttachmentsFromContext(context);
          if (Array.isArray(restored) && restored.length) return restored;
        } catch (error) {
          notes.push(`历史图片上下文读取失败：${String(error?.message || '浏览器存储不可用').slice(0, 160)}`);
          return [];
        }
      }
      return context.attachments;
    };

    let generatedContext = null;
    let uploadedContext = null;
    for (let index = cutoff - 1; index >= minImageIndex; index -= 1) {
      const message = sourceMessages[index];
      const context = parseHistoryContext(message?.imageContext);
      if (!Array.isArray(context?.attachments) || !context.attachments.length) continue;
      if (message.role === 'assistant' && !generatedContext) generatedContext = { index, context };
      if (message.role === 'user' && !uploadedContext) uploadedContext = { index, context };
      if (generatedContext && uploadedContext) break;
    }
    if (generatedContext) {
      addImageGroup(await restoreContextImages(generatedContext.context), 'assistant', generatedContext.index, generatedContext.context);
    } else if (!hasPersistedGeneratedImageMessages && typeof deps.getPreviousImageAttachments === 'function') {
      try {
        const previous = await deps.getPreviousImageAttachments(sessionId);
        addImageGroup(previous, 'assistant', -1, {});
      } catch (error) {
        notes.push(`最近生成图片上下文读取失败：${String(error?.message || '浏览器存储不可用').slice(0, 160)}`);
      }
    }
    if (uploadedContext) {
      addImageGroup(await restoreContextImages(uploadedContext.context), 'user', uploadedContext.index, uploadedContext.context);
    } else if (typeof deps.getLatestUploadedImageContext === 'function') {
      try {
        const context = deps.getLatestUploadedImageContext(sessionId);
        if (context?.attachments?.length) {
          const anchor = findImageContextMessageIndex(sourceMessages, cutoff, context, session);
          if (anchor >= minImageIndex && anchor < cutoff) {
            const restored = typeof deps.restoreImageAttachmentsFromContext === 'function'
              ? await deps.restoreImageAttachmentsFromContext(context)
              : context.attachments;
            addImageGroup(restored, 'user', anchor, context);
          }
        }
      } catch (error) {
        notes.push(`最近上传图片上下文读取失败：${String(error?.message || '浏览器存储不可用').slice(0, 160)}`);
      }
    }

    const restoreUserAttachments = deps.restoreUserAttachmentsFromContext || root?.restoreUserAttachmentsFromContext;
    if (typeof restoreUserAttachments === 'function' && typeof deps.prepareChatAttachments === 'function') {
      const minFileIndex = Math.max(0, cutoff - MAX_HISTORY_FILE_LOOKBACK);
      let fileCount = 0;
      for (let index = cutoff - 1; index >= minFileIndex && fileCount < MAX_HISTORY_FILE_RESOURCES; index -= 1) {
        const message = sourceMessages[index];
        if (!message || message.role !== 'user' || !message.attachmentContext) continue;
        const context = parseHistoryContext(message.attachmentContext);
        const entries = Array.isArray(context?.attachments) ? context.attachments : [];
        if (!entries.some(item => item && !isImageAttachment(item))) continue;
        let restored = [];
        try {
          restored = await restoreUserAttachments(context);
        } catch (error) {
          notes.push(`历史文件上下文读取失败：${String(error?.message || '浏览器存储不可用').slice(0, 160)}`);
          continue;
        }
        const files = (Array.isArray(restored) ? restored : []).filter(item => item && !isImageAttachment(item));
        if (!files.length) continue;
        let prepared = [];
        try {
          prepared = await deps.prepareChatAttachments(files, {
            config: options.config,
            signal: options.signal,
            sessionId,
          });
        } catch (error) {
          notes.push(`历史文件准备失败：${String(error?.message || '历史附件不可用').slice(0, 160)}`);
          continue;
        }
        for (const item of (Array.isArray(prepared) ? prepared : [])) {
          if (fileCount >= MAX_HISTORY_FILE_RESOURCES) break;
          if (pushCandidate(item, index)) fileCount += 1;
        }
      }
    }
    return candidates;
  }

  async function buildAgentResources(options = {}, deps = {}) {
    const usedIds = new Set();
    const seenFingerprints = new Set();
    const notes = [];
    const resources = [];
    const historyAnchors = [];
    const pushUnique = resource => {
      if (!resource) return false;
      const key = resourceFingerprint(resource);
      if (seenFingerprints.has(key)) return false;
      seenFingerprints.add(key);
      resources.push(resource);
      return true;
    };

    const current = await prepareAttachmentList(
      options.currentAttachments || options.attachments || [],
      'current',
      options,
      deps,
      usedIds,
      notes,
    );
    current.forEach(pushUnique);
    if (resources.length > MAX_AGENT_RESOURCES) {
      const error = new Error(`本轮附件过多，最多支持 ${MAX_AGENT_RESOURCES} 个资源，请减少附件后重试`);
      error.code = 'AGENT_RESOURCES_LIMIT';
      throw error;
    }

    const quotedRaw = mergeAttachmentLists(options.quotedAttachments || [], options.quotedImageAttachments || []);
    const quoted = await prepareAttachmentList(quotedRaw, 'quoted', options, deps, usedIds, notes);
    quoted.forEach(pushUnique);
    if (resources.length > MAX_AGENT_RESOURCES) {
      const error = new Error(`本轮附件过多，最多支持 ${MAX_AGENT_RESOURCES} 个资源，请减少附件后重试`);
      error.code = 'AGENT_RESOURCES_LIMIT';
      throw error;
    }

    if (options.includeHistory !== false && resources.length < MAX_AGENT_RESOURCES) {
      const historyCandidates = await collectHistoryAttachments(options.sessionId, options, deps, notes);
      const anchors = [];
      const historyResources = await prepareAttachmentList(
        historyCandidates,
        'history',
        options,
        deps,
        usedIds,
        notes,
        anchors,
      );
      for (const resource of historyResources) {
        if (resources.length >= MAX_AGENT_RESOURCES) break;
        pushUnique(resource);
      }
      const keptIds = new Set(resources.map(resource => resource.id));
      for (const anchor of anchors) {
        if (keptIds.has(anchor.resourceId)) historyAnchors.push(anchor);
      }
    }
    return { resources: resources.slice(0, MAX_AGENT_RESOURCES), attachmentNotes: notes.slice(0, 12), historyAnchors };
  }

  function extractMessageText(message = {}) {
    if (typeof message?.rawText === 'string' && message.rawText.trim()) return message.rawText.trim();
    const content = message?.content;
    if (typeof content === 'string') return content.trim();
    if (Array.isArray(content)) {
      return content.map(part => {
        if (typeof part === 'string') return part;
        if (['text', 'input_text', 'output_text'].includes(String(part?.type || ''))) return String(part.text ?? '');
        return '';
      }).filter(Boolean).join('\n').trim();
    }
    return '';
  }

  function cleanAgentText(value = '') {
    return String(value || '')
      .replace(/!\[[^\]]*\]\(data:[^)]+\)/gi, '')
      .replace(/\[(?:base64 image|图片数据已省略|image data omitted)\]/gi, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{4,}/g, '\n\n\n')
      .trim();
  }

  function isInterruptedAssistantStatus(value = '') {
    if (typeof contract.isInterruptedTurnStatus === 'function' && contract.isInterruptedTurnStatus(value)) return true;
    const status = text(value);
    return status === '用户停止'
      || status === '任务已停止，请重新发送或继续新任务'
      || /^任务已停止(?:…)?(?:\s*已等待\s*\d+\s*秒…?)?$/.test(status);
  }

  function buildAgentMessages(options = {}, deps = {}) {
    const session = options.session || {};
    const sourceMessages = Array.isArray(session.messages) && session.messages.length
      ? session.messages
      : (Array.isArray(options.state?.messages) ? options.state.messages : []);
    const isStatusText = typeof deps.isChatStatusText === 'function' ? deps.isChatStatusText : () => false;
    const cutoff = resolveHistoryCutoff(sourceMessages, options);
    const anchorsByMessage = new Map();
    for (const anchor of Array.isArray(options.historyAnchors) ? options.historyAnchors : []) {
      const resourceId = text(anchor?.resourceId);
      const sourceMessageIndex = parseIndex(anchor?.sourceMessageIndex);
      if (!resourceId || sourceMessageIndex === null || sourceMessageIndex >= cutoff) continue;
      const ids = anchorsByMessage.get(sourceMessageIndex) || [];
      if (!ids.includes(resourceId)) ids.push(resourceId);
      anchorsByMessage.set(sourceMessageIndex, ids);
    }

    const mapped = [];
    for (let index = 0; index < Math.min(sourceMessages.length, cutoff); index += 1) {
      const message = sourceMessages[index];
      if (!message || !['user', 'assistant'].includes(message.role)) continue;
      if (message.pending === '1' || message.pending === true) continue;
      let content = cleanAgentText(extractMessageText(message));
      if (message.role === 'assistant' && (!content || isStatusText(content) || isInterruptedAssistantStatus(content))) continue;
      if (message.role === 'user' && !content) content = '已发送附件';
      if (!content) continue;
      content = content.slice(0, MAX_MESSAGE_CHARS);
      mapped.push({ role: message.role, content, sourceIndex: index });
    }

    // A later user message supersedes any earlier user turn that never received a
    // completed assistant reply. Keep it for explicit continuations, but close the
    // turn so it cannot remain an active instruction in the model context.
    for (let index = 0; index < mapped.length; index += 1) {
      if (mapped[index].role === 'user'
        && (!mapped[index + 1] || mapped[index + 1].role === 'user')) {
        mapped[index].interrupted = true;
      }
    }

    const kept = [];
    let totalChars = 0;
    for (let index = mapped.length - 1; index >= 0 && kept.length < MAX_HISTORY_MESSAGES; index -= 1) {
      const message = mapped[index];
      if (kept.length && totalChars + message.content.length > MAX_HISTORY_CHARS) break;
      kept.push(message);
      totalChars += message.content.length;
    }
    kept.reverse();
    const keptSourceIndexes = kept.map(message => message.sourceIndex);
    const omittedHistory = mapped.slice(0, Math.max(0, mapped.length - kept.length));
    // Server-side context budgeting can trim part of the 96-message raw window.
    // For long chats, summarize everything before the newest 24 messages so the
    // fallback summary already covers likely-trimmed turns without changing the
    // raw-window size.
    const summaryHistory = mapped.length > MAX_HISTORY_MESSAGES
      ? mapped.slice(0, Math.max(omittedHistory.length, mapped.length - RECENT_UNSUMMARIZED_MESSAGES))
      : omittedHistory;

    const messages = [];
    const systemPrompt = cleanAgentText(
      session?.hasSystemPromptOverride ? session?.systemPrompt : (options.config?.systemPrompt || ''),
    );
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt.slice(0, MAX_MESSAGE_CHARS) });
    if (summaryHistory.length && typeof contextRecall?.buildStructuredHistorySummary === 'function') {
      const historySummary = contextRecall.buildStructuredHistorySummary(summaryHistory, {
        maxChars: MAX_HISTORY_SUMMARY_CHARS,
      });
      if (historySummary) messages.push({ role: 'system', content: historySummary });
    }
    for (const message of kept) {
      const resourceIds = message.role === 'user' ? (anchorsByMessage.get(message.sourceIndex) || []) : [];
      if (!resourceIds.length) {
        messages.push({ role: message.role, content: message.content });
      } else {
        const markers = resourceIds.map(resourceId => {
          const marker = typeof contract.createHistoryResourceMarker === 'function'
            ? contract.createHistoryResourceMarker(resourceId)
            : `[[chatui-history-resource:${resourceId}]]`;
          return marker ? { type: 'input_text', text: marker } : null;
        }).filter(Boolean);
        messages.push({
          role: message.role,
          content: [{ type: 'input_text', text: message.content }, ...markers],
        });
      }
      if (message.role === 'user' && message.interrupted) {
        messages.push({ role: 'assistant', content: INTERRUPTED_TURN_NOTICE });
      }
    }

    let current = cleanAgentText(options.promptText ?? options.rawPromptText ?? '');
    const promptText = current;
    const quoteText = cleanAgentText(extractMessageText(options.quotedMessage || {}));
    if (quoteText) {
      const quoted = quoteText.slice(0, 2000).replace(/\n/g, '\n> ');
      current = [current, `引用消息：\n> ${quoted}`].filter(Boolean).join('\n\n');
    }
    const notes = (Array.isArray(options.attachmentNotes) ? options.attachmentNotes : [])
      .map(text).filter(Boolean).slice(0, 12);
    if (notes.length) {
      current = [current, `附件说明：\n${notes.map(note => `- ${note.slice(0, 400)}`).join('\n')}`].filter(Boolean).join('\n\n');
    }
    if (!current) current = '请分析本轮附件。';
    if (promptText && !options.quotedMessage && typeof contextRecall?.buildHistoricalReferenceContext === 'function') {
      const referenceContext = contextRecall.buildHistoricalReferenceContext({
        messages: mapped,
        prompt: promptText,
        recentSourceIndexes: keptSourceIndexes,
        maxChars: MAX_REFERENCE_CONTEXT_CHARS,
      });
      if (referenceContext) current = [current, referenceContext].filter(Boolean).join('\n\n');
    }
    messages.push({ role: 'user', content: current.slice(0, MAX_MESSAGE_CHARS) });

    if (messages.length > 512) {
      const leadingSystem = [];
      while (leadingSystem.length < 8 && leadingSystem.length < messages.length
        && messages[leadingSystem.length]?.role === 'system') {
        leadingSystem.push(messages[leadingSystem.length]);
      }
      return [...leadingSystem, ...messages.slice(-(512 - leadingSystem.length))];
    }
    return messages;
  }
  function resolveMode(options = {}, deps = {}) {
    const state = deps.state || options.state || {};
    if (state.autoMode !== false) return 'auto';
    const mode = text(state.mode || options.mode);
    return ['chat', 'image', 'edit_image'].includes(mode) ? mode : 'auto';
  }

  function mcpPrefetchError(cause = null) {
    const code = String(cause?.code || '');
    if (['PLUGIN_STORAGE_INVALID', 'PLUGIN_TOKEN_STORAGE_INVALID', 'PLUGIN_CLIENT_TOKEN_INVALID'].includes(code)) {
      return cause;
    }
    const error = new Error('MCP 工具目录暂时不可用，请重试；如果暂时不需要 MCP，可在插件面板清空工具选择或停用相关服务后继续。');
    error.code = 'PLUGINS_UNAVAILABLE';
    if (cause) error.cause = cause;
    return error;
  }

  async function resolveMcpCapabilities(deps = {}) {
    const workflow = deps.pluginWorkflow || registry?.get?.('pluginWorkflow') || null;
    const service = deps.pluginService || registry?.get?.('pluginService') || null;
    const disabled = { enabled: false, allowedToolIds: [], clientTokens: {} };
    if (!workflow) return disabled;
    let needsMcp = true;
    try {
      needsMcp = typeof workflow.shouldPrefetchForAgent === 'function'
        ? workflow.shouldPrefetchForAgent()
        : typeof workflow.selectedToolIds === 'function';
    } catch (error) {
      throw mcpPrefetchError(error);
    }
    if (!needsMcp) return disabled;
    let explicit = false;
    try {
      explicit = typeof workflow.hasExplicitToolSelection === 'function'
        ? workflow.hasExplicitToolSelection()
        : typeof workflow.selectedToolIds === 'function';
    } catch (error) {
      throw mcpPrefetchError(error);
    }
    let allowedToolIds = [];
    if (explicit) {
      try {
        allowedToolIds = typeof service?.selectedToolIds === 'function'
          ? service.selectedToolIds()
          : workflow.selectedToolIds({ strict: true });
      } catch (error) {
        throw mcpPrefetchError(error);
      }
      if (!Array.isArray(allowedToolIds)) throw mcpPrefetchError();
      allowedToolIds = [...new Set(allowedToolIds)];
      if (!allowedToolIds.length) return disabled;
      if (allowedToolIds.some(id => typeof id !== 'string' || !/^[a-z][a-z0-9_-]{1,63}:[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id))) {
        throw mcpPrefetchError();
      }
    }
    let clientTokens = {};
    if (typeof service?.clientTokens === 'function') {
      try {
        const browserLocalStorage = root?.window === root ? root.localStorage : null;
        const browserSessionStorage = root?.window === root ? root.sessionStorage : null;
        clientTokens = service.clientTokens(deps.localStorage || browserLocalStorage || deps.sessionStorage || browserSessionStorage);
      } catch (error) {
        throw mcpPrefetchError(error);
      }
      if (!isPlainObject(clientTokens)) throw mcpPrefetchError();
    }
    return {
      enabled: explicit || needsMcp,
      allowedToolIds,
      ...(explicit ? {} : { selectionMode: 'default' }),
      clientTokens,
    };
  }
  function resolveWebSearchEnabled(deps = {}) {
    const workflow = deps.pluginWorkflow || registry?.get?.('pluginWorkflow') || null;
    if (workflow && typeof workflow.webSearchEnabled === 'function') {
      try { return workflow.webSearchEnabled() !== false; } catch { return true; }
    }
    const service = deps.pluginService || registry?.get?.('pluginService') || null;
    if (service && typeof service.webSearchEnabled === 'function') {
      try {
        const browserLocalStorage = root?.window === root ? root.localStorage : null;
        return service.webSearchEnabled(deps.localStorage || browserLocalStorage) !== false;
      } catch { return true; }
    }
    return true;
  }

  async function buildAgentRequest(options = {}, deps = {}) {
    const config = typeof deps.getConfig === 'function' ? (deps.getConfig() || {}) : (options.config || {});
    const state = deps.state || options.state || {};
    const sessionId = text(options.sessionId || state.activeSessionId);
    const session = (state.sessions || []).find(item => item?.id === sessionId) || options.session || {};
    const chatModel = text(
      (typeof deps.getSessionChatModel === 'function' ? deps.getSessionChatModel(sessionId, config) : '')
      || session.chatModel
      || config.chatModel,
    );
    const configuredAgentModel = text(config.agentModel);
    const sessionAgentOverride = typeof sessionConfig.getSessionModelOverride === 'function'
      ? text(sessionConfig.getSessionModelOverride(session, state.models))
      : '';
    const agentModel = text(
      (typeof sessionConfig.getEffectiveAgentModel === 'function'
        ? sessionConfig.getEffectiveAgentModel({ session, config, models: state.models })
        : '')
      || configuredAgentModel
      || chatModel,
    );
    const explicitAgentModel = Boolean(sessionAgentOverride || configuredAgentModel);
    if (!text(config.baseUrl)) {
      const error = new Error('请先在设置里填写接口地址');
      error.code = 'AGENT_BASE_URL_REQUIRED';
      throw error;
    }
    if (!agentModel) {
      const error = new Error('请先在设置里选择聊天模型或 Agent 模型');
      error.code = 'AGENT_MODEL_REQUIRED';
      throw error;
    }
    const imageModel = text(config.imageModel);
    const resources = await buildAgentResources({
      ...options,
      config,
      sessionId,
      state,
    }, deps);
    const messages = buildAgentMessages({
      ...options,
      session,
      state,
      config,
      attachmentNotes: resources.attachmentNotes,
      historyAnchors: resources.historyAnchors,
    }, deps);
    const mcp = await resolveMcpCapabilities(deps);
    const reasoning = typeof deps.captureReasoningRequestSettings === 'function'
      ? deps.captureReasoningRequestSettings(session, state)
      : { enabled: false, effort: 'none' };
    const imageStylePrompt = typeof deps.getEffectiveImageStylePrompt === 'function'
      ? deps.getEffectiveImageStylePrompt(sessionId, config)
      : text(config.imageStylePrompt);
    const request = {
      schema_version: 'agent_run.v1',
      model: {
        ...(chatModel ? { chat: chatModel } : {}),
        ...(explicitAgentModel || agentModel !== chatModel ? { agent: agentModel } : {}),
        ...(imageModel ? { image: imageModel } : {}),
      },
      messages,
      resources: resources.resources,
      mode: resolveMode(options, deps),
      capabilities: {
        webSearch: resolveWebSearchEnabled(deps),
        images: Boolean(imageModel),
        mcp,
      },
      options: {
        reasoningEnabled: reasoning?.enabled === true,
        reasoningEffort: reasoning?.enabled === true ? text(reasoning?.effort) : 'none',
        imageSize: text(config.imageSize),
        imageStylePrompt: text(imageStylePrompt),
      },
    };
    let normalized = request;
    if (typeof contract.normalizeAgentRunRequest === 'function') {
      normalized = contract.normalizeAgentRunRequest(request);
      if (!normalized) {
        const error = new Error('本轮任务内容无法提交，请检查附件或模型配置后重试');
        error.code = 'AGENT_RUN_INVALID';
        throw error;
      }
    }
    return { request: normalized, config, session, chatModel, agentModel, imageModel, resources: resources.resources, messages };
  }

  function createTextScheduler(apply, options = {}) {
    const interval = Math.max(0, Number(options.intervalMs ?? 36) || 0);
    const setTimeoutRef = options.setTimeout || setTimeout;
    const clearTimeoutRef = options.clearTimeout || clearTimeout;
    let timer = null;
    let latest = '';
    let dirty = false;
    let started = false;
    let lastAppliedAt = 0;

    const clearTimer = () => {
      if (timer !== null) {
        clearTimeoutRef(timer);
        timer = null;
      }
    };
    const applyNow = (value, reset = false) => {
      clearTimer();
      dirty = false;
      latest = value;
      if (!value) started = false;
      else started = true;
      lastAppliedAt = Date.now();
      apply(value, { reset });
    };
    const flush = () => {
      if (!dirty) return;
      applyNow(latest, false);
    };
    const push = (value, { reset = false, immediate = false } = {}) => {
      const next = String(value || '');
      latest = next;
      dirty = true;
      if (!next) {
        applyNow('', true);
        return;
      }
      if (interval <= 0 || immediate || reset || !started) {
        applyNow(next, reset);
        return;
      }
      const elapsed = Date.now() - lastAppliedAt;
      if (elapsed >= interval) {
        applyNow(next, false);
        return;
      }
      if (timer === null) {
        timer = setTimeoutRef(() => {
          timer = null;
          if (dirty) applyNow(latest, false);
        }, Math.max(1, interval - elapsed));
      }
    };
    return Object.freeze({
      push,
      flush,
      cancel: clearTimer,
      reset() { clearTimer(); latest = ''; dirty = false; started = false; lastAppliedAt = 0; },
    });
  }

  function createAgentWorkflow(injectedDeps = {}) {
    const deps = { ...injectedDeps };
    const state = deps.state || {};
    const agentService = { ...defaultAgentService, ...(deps.agentService || {}) };
    const fetcher = deps.fetchImpl || root?.fetch?.bind?.(root);
    const setTimeoutRef = deps.setTimeout || root?.setTimeout || setTimeout;
    const clearTimeoutRef = deps.clearTimeout || root?.clearTimeout || clearTimeout;

    function getSession(sessionId) {
      return (state.sessions || []).find(item => item?.id === sessionId) || null;
    }

    function nodeSessionId(node) {
      if (!node) return '';
      const container = node.closest?.('#messages') || null;
      const containerSessionId = String(container?.dataset?.sessionId || '');
      const explicitSessionId = String(node.dataset?.sessionId || '');
      if (containerSessionId && explicitSessionId && containerSessionId !== explicitSessionId) return null;
      return explicitSessionId || containerSessionId;
    }

    function ownsNode(context, node) {
      if (!context?.sessionId || !node) return false;
      const ownerSessionId = nodeSessionId(node);
      return ownerSessionId !== null && (!ownerSessionId || ownerSessionId === context.sessionId);
    }

    function resolveNode(context) {
      if (!context?.sessionId) return null;
      const active = context.sessionId === state.activeSessionId;
      const cached = context.assistantNode || null;
      if (!active) {
        // Background sessions may update their detached cache, but never the live DOM.
        return cached && cached.isConnected === false && ownsNode(context, cached) ? cached : null;
      }
      if (cached?.isConnected && ownsNode(context, cached)) return cached;
      if (context?.liveItem && typeof deps.findMessageNodeByDisplayItem === 'function') {
        const node = deps.findMessageNodeByDisplayItem(context.liveItem);
        if (node && node.isConnected && ownsNode(context, node)) return node;
      }
      return cached && cached.isConnected === false && ownsNode(context, cached) ? cached : null;
    }

    function shouldFollow() {
      return typeof deps.shouldFollowScroll === 'function' ? !!deps.shouldFollowScroll() : false;
    }

    function normalizeLiveArtifacts(rawArtifacts) {
      if (rawArtifacts === undefined) return [];
      if (!Array.isArray(rawArtifacts)) {
        const error = new Error('图片结果列表无效，请重新生成后重试');
        error.code = 'AGENT_IMAGE_RESULT_INVALID';
        throw error;
      }
      return rawArtifacts.map(artifact => {
        if (!artifact || typeof artifact !== 'object'
          || typeof artifact.id !== 'string' || !artifact.id.trim()
          || typeof artifact.filename !== 'string' || !artifact.filename.trim()
          || artifact.filename.length > 240
          || /[\\/\u0000-\u001f\u007f]/.test(artifact.filename)) {
          const error = new Error('图片结果元数据无效，请重新生成后重试');
          error.code = 'AGENT_IMAGE_RESULT_INVALID';
          throw error;
        }
        const mime = normalizeImageMime(artifact.mime);
        if (!mime) {
          const error = new Error('图片结果 MIME 无效，请重新生成后重试');
          error.code = 'AGENT_IMAGE_RESULT_INVALID';
          throw error;
        }
        return {
          id: artifact.id.trim(),
          filename: artifact.filename.trim(),
          mime,
          kind: String(artifact.kind || '').trim(),
          width: Math.max(0, Math.floor(Number(artifact.width) || 0)),
          height: Math.max(0, Math.floor(Number(artifact.height) || 0)),
          byteLength: Math.max(0, Math.floor(Number(artifact.byteLength) || 0)),
        };
      });
    }

    function restoreSnapshotImages(snapshot = {}) {
      const images = [];
      for (const item of Array.isArray(snapshot?.images) ? snapshot.images : []) {
        const artifactId = text(item?.artifactId);
        const src = text(item?.src);
        const mime = normalizeImageMime(item?.mime || item?.type);
        if (!artifactId || !src.startsWith('indexeddb://') || !mime) continue;
        const filename = text(item?.filename || item?.name) || `image-${images.length + 1}`;
        images.push({
          artifactId,
          src,
          persistedSrc: src,
          displaySrc: '',
          filename,
          name: filename,
          type: mime,
          mime,
          kind: String(item?.kind || '').trim(),
          ordinal: images.length + 1,
          width: Math.max(0, Math.floor(Number(item?.width) || 0)),
          height: Math.max(0, Math.floor(Number(item?.height) || 0)),
          prompt: String(item?.prompt || ''),
          revisedPrompt: String(item?.revisedPrompt || item?.prompt || ''),
          updatedAt: Number(item?.updatedAt) || Date.now(),
        });
      }
      return images;
    }

    function snapshotImages(context = {}) {
      return (Array.isArray(context.liveImages) ? context.liveImages : []).map(item => ({
        artifactId: String(item.artifactId || ''),
        src: String(item.src || ''),
        filename: String(item.filename || item.name || ''),
        name: String(item.name || item.filename || ''),
        type: String(item.type || item.mime || ''),
        mime: String(item.mime || ''),
        kind: String(item.kind || ''),
        ordinal: Number(item.ordinal) || 0,
        width: Number(item.width) || 0,
        height: Number(item.height) || 0,
        prompt: String(item.prompt || ''),
        revisedPrompt: String(item.revisedPrompt || ''),
        updatedAt: Number(item.updatedAt) || Date.now(),
      }));
    }

    function snapshotArtifacts(context = {}) {
      const artifacts = Array.isArray(context?.artifacts) ? context.artifacts : [];
      if (!artifacts.length) return [];
      try {
        return normalizeLiveArtifacts(artifacts);
      } catch {
        return [];
      }
    }

    function restoreSnapshotArtifacts(snapshot = {}) {
      const artifacts = Array.isArray(snapshot?.artifacts) ? snapshot.artifacts : [];
      if (!artifacts.length) return [];
      try {
        return normalizeLiveArtifacts(artifacts);
      } catch {
        return [];
      }
    }

    function saveAgentSnapshot(context = {}) {
      if (typeof deps.saveAgentJob !== 'function' || !context.sessionId || !context.jobId) return true;
      return deps.saveAgentJob(context.sessionId, createSnapshot(context, context.jobId));
    }

    function buildLiveImageHtml(context = {}) {
      const images = Array.isArray(context.liveImages) ? context.liveImages : [];
      if (!images.length) return '';
      if (typeof deps.renderImageResultHtml !== 'function') {
        const error = new Error('图片结果展示服务不可用，请刷新页面后重试');
        error.code = 'AGENT_IMAGE_RESULT_INVALID';
        throw error;
      }
      const escapeHtml = deps.escapeHtml || formattingFallback.escapeHtml || (value => String(value ?? ''));
      const downloadAll = typeof deps.downloadAllImagesButtonHtml === 'function' ? deps.downloadAllImagesButtonHtml : () => '';
      return String(deps.renderImageResultHtml(images.map(item => ({ ...item })), {
        escapeHtml,
        downloadAllImagesButtonHtml: downloadAll,
      }) || '');
    }

    const LIVE_MEDIA_BOUNDARY_ATTR = 'data-markdown-stream-boundary';

    function liveMediaImageKey(image) {
      if (!image) return '';
      const attr = name => String(image.getAttribute?.(name) || '');
      return attr('data-persisted-src')
        || attr('data-original-src')
        || attr('data-image-id')
        || attr('src')
        || String(image.dataset?.persistedSrc || image.dataset?.imageId || image.src || '');
    }

    function findLiveMediaHost(node) {
      const content = node?.querySelector?.('.content');
      if (!content?.children) return null;
      return [...content.children].find(child => child?.hasAttribute?.(LIVE_MEDIA_BOUNDARY_ATTR)) || null;
    }

    function syncLiveMediaImages(host, fragment) {
      if (!host?.querySelectorAll || !fragment?.querySelectorAll) return;
      const existing = new Map();
      host.querySelectorAll('img').forEach(image => {
        const key = liveMediaImageKey(image);
        if (!key) return;
        if (!existing.has(key)) existing.set(key, []);
        existing.get(key).push(image);
      });
      fragment.querySelectorAll('img').forEach(nextImage => {
        const key = liveMediaImageKey(nextImage);
        const queue = key ? existing.get(key) : null;
        const current = queue?.shift?.();
        if (!current) return;
        for (const attr of [...nextImage.attributes]) {
          if (attr.name === 'src' || attr.name === 'srcset') continue;
          if (current.getAttribute(attr.name) !== attr.value) current.setAttribute(attr.name, attr.value);
        }
        if (!current.getAttribute('src') && nextImage.getAttribute('src')) {
          current.setAttribute('src', nextImage.getAttribute('src'));
        }
        nextImage.replaceWith(current);
      });
    }

    function updateLiveMediaHost(node, html = '') {
      const content = node?.querySelector?.('.content');
      if (!content) return false;
      const nextHtml = String(html || '');
      let host = findLiveMediaHost(node);
      if (!nextHtml) {
        if (host) host.remove();
        return !!host;
      }
      const doc = node.ownerDocument || deps.document || root?.document;
      if (!doc?.createElement) return false;
      const template = doc.createElement('template');
      template.innerHTML = nextHtml;
      const normalizedHtml = template.innerHTML;
      if (host && host.innerHTML === normalizedHtml) return false;
      if (!host) {
        host = doc.createElement('div');
        host.className = 'agent-live-media';
        host.setAttribute(LIVE_MEDIA_BOUNDARY_ATTR, '1');
        content.appendChild(host);
      }
      if (template.content) syncLiveMediaImages(host, template.content);
      if (template.content && host.replaceChildren) host.replaceChildren(template.content);
      else host.innerHTML = normalizedHtml;
      if (content.lastChild !== host) content.appendChild(host);
      try {
        deps.hydrateMessageMedia?.(node);
      } catch (error) {
        console.warn('[agent] live image hydration failed', error?.message || error);
      }
      return true;
    }

    function findLiveAgentTraceHost(node) {
      const bubble = node?.querySelector?.('.bubble');
      if (!bubble?.children) return null;
      return Array.from(bubble.children).find(child => child?.classList?.contains?.('agent-live-trace')) || null;
    }

    function pinLiveAgentOutput(node, context = {}) {
      if (!node?.isConnected || !context.sessionId || context.sessionId !== state.activeSessionId) return false;
      if (node.dataset?.streaming === '1') {
        const commit = typeof deps.commitStreamingOutput === 'function'
          ? deps.commitStreamingOutput
          : root?.commitStreamingOutput;
        if (typeof commit !== 'function') return false;
        return commit(node, {
          margin: 72,
          tailLock: false,
          sessionId: context.sessionId,
          requireActive: true,
          requireFollow: true,
        }) === true;
      }
      const canFollow = typeof deps.shouldFollowScroll === 'function' ? deps.shouldFollowScroll() : true;
      if (!canFollow) return false;
      const pin = typeof deps.pinActiveOutputToAnchor === 'function'
        ? deps.pinActiveOutputToAnchor
        : root?.pinActiveOutputToAnchor;
      return typeof pin === 'function' ? pin(node, { margin: 72 }) === true : false;
    }

    function removeLiveAgentTrace(context) {
      const node = resolveNode(context);
      if (!node) return false;
      const host = findLiveAgentTraceHost(node);
      if (host?.remove) host.remove();
      else if (host?.parentNode?.removeChild) host.parentNode.removeChild(host);
      try {
        node.querySelectorAll?.('.intent-reasoning-trace.agent-tool-progress, .intent-reasoning-trace.agent-process-summary')
          ?.forEach?.(element => element.remove?.());
      } catch {}
      return true;
    }

    function removeInitialWaitingSurface(context) {
      if (context && typeof context === 'object') delete context.waitingTraceSignature;
      const node = resolveNode(context);
      if (!node) return false;
      const content = node.querySelector?.('.content');
      try {
        (content || node).querySelectorAll?.('.pending-feedback, .intent-waiting-surface, .intent-reasoning-trace:not(.agent-tool-progress)')?.forEach?.(element => element.remove?.());
      } catch {}
      try { deps.clearPendingFeedback?.(node); } catch {}
      if (node.dataset) delete node.dataset.pendingFeedback;
      return true;
    }

    function dismissLiveWaitingSurface(context) {
      removeInitialWaitingSurface(context);
      removeLiveAgentTrace(context);
      return true;
    }

    function renderLiveToolTrace(trace, context) {
      const node = resolveNode(context);
      if (!node) return false;
      const bubble = node.querySelector?.('.bubble');
      const content = node.querySelector?.('.content');
      const doc = node.ownerDocument || deps.document || root?.document;
      if (!bubble || !doc?.createElement) return false;
      let host = findLiveAgentTraceHost(node);
      if (!host) {
        host = doc.createElement('div');
        host.className = 'agent-live-trace';
        host.setAttribute('data-agent-tool-progress', '1');
        host.setAttribute('role', 'status');
        host.setAttribute('aria-live', 'polite');
      }
      if (host.parentNode !== bubble) {
        bubble.insertBefore(host, content && content.parentNode === bubble ? content : null);
      } else if (content && [...bubble.children].indexOf(host) > [...bubble.children].indexOf(content)) {
        bubble.insertBefore(host, content);
      }
      const signature = traceSignature(trace);
      const structureSignature = traceStructureSignature(trace);
      const imageProgress = {
        generated: Array.isArray(context?.liveImages) ? context.liveImages.length : 0,
        limit: MAX_AGENT_IMAGE_TASK,
      };
      const headerTitle = traceDisplayTitle(trace, { imageProgress });
      const scrollTraceToCurrent = () => {
        const scrollTrace = typeof deps.scrollIntentReasoningToCurrent === 'function'
          ? deps.scrollIntentReasoningToCurrent
          : (formattingFallback.scrollIntentReasoningToCurrent
            || root?.ChatUIApp?.formatting?.scrollIntentReasoningToCurrent);
        if (typeof scrollTrace === 'function') {
          try { scrollTrace(host); } catch {}
        }
      };
      if (host.dataset?.traceStructureSignature === structureSignature && host.firstElementChild) {
        const progressText = String(trace?.progressText || '');
        const progress = host.querySelector?.('.intent-reasoning-progress-text');
        if (progress && progress.textContent !== progressText) progress.textContent = progressText;
        const titleNode = host.querySelector?.('.intent-reasoning-title');
        if (titleNode && titleNode.textContent !== headerTitle) titleNode.textContent = headerTitle;
        const rows = [...(host.querySelectorAll?.('.intent-reasoning-step') || [])];
        const steps = Array.isArray(trace?.steps) ? trace.steps : [];
        for (const step of steps) {
          const hasLiveFields = Boolean(step?.liveText || step?.liveReasoning || Number(step?.liveSourceCount) > 0);
          if (!step?.id || (String(step?.capability || '') !== 'web_search' && !hasLiveFields)) continue;
          const row = rows.find(item => item?.dataset?.stepId === String(step.id));
          if (!row) continue;
          const liveText = typeof step.liveText === 'string' ? step.liveText : '';
          const liveReasoning = typeof step.liveReasoning === 'string' ? step.liveReasoning : '';
          const liveSourceCount = Math.max(0, Math.floor(Number(step.liveSourceCount) || 0));
          const hasLive = Boolean(liveText || liveReasoning || liveSourceCount > 0);
          if (row.classList) {
            if (hasLive) row.classList.add('has-live');
            else row.classList.remove('has-live');
          }
          const liveBox = row.querySelector?.('.intent-reasoning-step-live');
          if (!liveBox) continue;
          liveBox.hidden = !hasLive;
          const updateLiveBlock = (field, value) => {
            const block = liveBox.querySelector?.(`[data-live-field="${field}"]`);
            if (!block) return;
            const textNode = block.querySelector?.('.intent-reasoning-live-text');
            const wasNearBottom = textNode
              ? (textNode.scrollHeight - textNode.scrollTop - textNode.clientHeight) < 24
              : false;
            block.hidden = !value;
            if (textNode && textNode.textContent !== value) {
              textNode.textContent = value;
              if (wasNearBottom) textNode.scrollTop = textNode.scrollHeight;
            }
          };
          updateLiveBlock('reasoning', liveReasoning);
          updateLiveBlock('text', liveText);
          const sourcesNode = liveBox.querySelector?.('[data-live-field="sources"]');
          if (sourcesNode) {
            const nextSourceText = `已获取 ${liveSourceCount} 个来源`;
            if (sourcesNode.textContent !== nextSourceText) sourcesNode.textContent = nextSourceText;
            sourcesNode.hidden = liveSourceCount <= 0;
          }
        }
        scrollTraceToCurrent();
        if (host.dataset) host.dataset.traceSignature = signature;
        return true;
      }
      if (host.dataset?.traceSignature !== signature || !host.firstElementChild) {
        const previousDetails = host.querySelector?.('details');
        const wasOpen = previousDetails ? previousDetails.open : null;
        host.innerHTML = traceToHtml(trace, deps, { variant: 'tool', imageProgress });
        const nextDetails = host.querySelector?.('details');
        if (nextDetails && wasOpen !== null) nextDetails.open = wasOpen;
        if (host.dataset) {
          host.dataset.traceSignature = signature;
          host.dataset.traceStructureSignature = structureSignature;
        }
        scrollTraceToCurrent();
      }
      return true;
    }

    function refreshLiveAgentDisplay(context = {}) {
      const textValue = String(context.lastContent || '');
      const hasText = Boolean(textValue.trim());
      if (hasText && context.outputStarted !== true) markTextStarted(context);
      const imageHtml = String(context.liveImageHtml || '');
      if (!imageHtml) return false;
      const follow = shouldFollow();
      const rawText = textValue || WAITING_TEXT;
      if (context.liveItem && typeof deps.updateLiveDisplay === 'function') {
        deps.updateLiveDisplay(context.sessionId, context.liveItem, 'assistant', imageHtml, {
          html: false,
          rawText,
          pending: true,
          responseIndex: context.responseIndex ?? undefined,
          runToken: context.runToken || '',
          noScroll: !follow,
          forceScroll: false,
          followActive: false,
          deferDomUpdate: true,
        });
        context.liveItem.outputStarted = context.outputStarted === true || hasText;
        context.liveItem.jobId = context.jobId || context.liveItem.jobId;
      }
      const current = resolveNode(context);
      if (!current) return false;
      if (current.dataset && context.jobId) current.dataset.jobId = context.jobId;
      const changed = updateLiveMediaHost(current, imageHtml);
      context.outputVisible = true;
      context.mediaStarted = true;
      if (changed) pinLiveAgentOutput(current, context);
      return changed;
    }

    async function deliverLiveArtifact(artifact, context) {
      if (context.signal?.aborted) throw abortError();
      if (typeof deps.getAgentArtifact !== 'function') throw new Error('图片结果读取服务不可用');
      if (typeof deps.persistImageBlob !== 'function') throw new Error('图片结果保存服务不可用，请刷新页面后重试');
      const blob = await deps.getAgentArtifact({
        jobId: context.jobId,
        artifactId: artifact.id,
        signal: context.signal,
        fetchImpl: context.fetchImpl,
      });
      if (!blob || typeof blob !== 'object' || (typeof blob.size === 'number' && blob.size <= 0)) {
        const error = new Error('图片结果为空，请重新生成后重试');
        error.code = 'AGENT_IMAGE_RESULT_INVALID';
        throw error;
      }
      const rawBlobType = String(blob.type || '').trim();
      if (rawBlobType && normalizeImageMime(rawBlobType) !== artifact.mime) {
        const error = new Error('图片结果类型与元数据不一致，请重新生成后重试');
        error.code = 'AGENT_IMAGE_RESULT_INVALID';
        throw error;
      }
      const persisted = await deps.persistImageBlob(blob, artifact.filename, { returnDisplayUrl: true });
      const persistedSrc = String(persisted?.persistedSrc || '');
      if (!persistedSrc.startsWith('indexeddb://')) {
        const error = new Error('图片已返回，但本地持久化失败；请检查浏览器存储后重试。');
        error.code = 'AGENT_IMAGE_RESULT_INVALID';
        throw error;
      }
      const persistedMime = normalizeImageMime(persisted?.mime || persisted?.type || '');
      if (persistedMime && persistedMime !== artifact.mime) {
        const error = new Error('图片结果的声明类型与实际内容不一致，请重新生成后重试');
        error.code = 'AGENT_IMAGE_RESULT_INVALID';
        throw error;
      }
      const item = {
        artifactId: artifact.id,
        src: persistedSrc,
        persistedSrc,
        displaySrc: String(persisted?.displaySrc || ''),
        filename: artifact.filename,
        name: artifact.filename,
        type: artifact.mime,
        mime: artifact.mime,
        kind: artifact.kind,
        ordinal: context.liveImages.length + 1,
        width: artifact.width,
        height: artifact.height,
        prompt: context.promptText || '',
        revisedPrompt: context.promptText || '',
        updatedAt: Date.now(),
      };
      context.liveImages.push(item);
      context.imageErrors?.delete?.(artifact.id);
      saveAgentSnapshot(context);
      context.liveImageHtml = buildLiveImageHtml(context);
      refreshLiveAgentDisplay(context);
      if (context.lastTrace && context.processStarted && context.answerStarted !== true && !String(context.lastContent || '').trim()) {
        renderLiveToolTrace(context.lastTrace, context);
      }
    }

    function queueLiveArtifacts(job, context) {
      const rawArtifacts = job?.data?.artifacts;
      if (rawArtifacts === undefined || !context) return;
      context.liveImages ||= [];
      context.imageErrors ||= new Map();
      context.artifactQueueIds ||= new Set();
      context.imageQueue ||= Promise.resolve();
      let artifacts = [];
      try {
        artifacts = normalizeLiveArtifacts(rawArtifacts);
      } catch (error) {
        context.imageErrors?.set?.('__metadata__', error);
        return;
      }
      context.artifacts = artifacts;
      const known = new Set((context.liveImages || []).map(item => item.artifactId));
      context.artifactQueueIds ||= new Set();
      const tasks = [];
      for (const artifact of artifacts) {
        if (known.has(artifact.id) || context.artifactQueueIds.has(artifact.id)) continue;
        context.artifactQueueIds.add(artifact.id);
        tasks.push((async () => {
          try {
            await deliverLiveArtifact(artifact, context);
          } catch (error) {
            if (isAbortLike(error, context.signal)) return;
            context.imageErrors?.set?.(artifact.id, error);
          }
        })());
      }
      if (tasks.length) {
        context.imageQueue = Promise.all([context.imageQueue, ...tasks]).then(() => undefined);
      }
    }

    async function resolveArtifactImages(job, context) {
      queueLiveArtifacts(job, context);
      await context.imageQueue;
      const firstError = context.imageErrors?.size ? context.imageErrors.values().next().value : null;
      if (firstError) throw firstError;
      const artifacts = normalizeLiveArtifacts(job?.data?.artifacts);
      const images = [];
      for (const artifact of artifacts) {
        const match = (context.liveImages || []).find(item => item.artifactId === artifact.id);
        if (!match) {
          const error = new Error('图片结果未能实时送达当前页面，请重新生成后重试');
          error.code = 'AGENT_IMAGE_DELIVERY_FAILED';
          error.terminalJob = true;
          throw error;
        }
        images.push(match);
      }
      return { artifacts, images };
    }

    function showTrace(trace, context) {
      if (!context) return;
      const normalized = mergeTraceContinuity(context.lastTrace, trace);
      context.lastTrace = normalized;
      if (context.liveItem) context.liveItem.agentTrace = normalized;
      const node = resolveNode(context);
      // Intermediate images may be visible while tools are still running.
      // Only committed answer text permanently ends the execution-card phase.
      const hasOutput = context.answerStarted === true
        || Boolean(String(context.lastContent || '').trim());
      if (hasOutput) {
        removeInitialWaitingSurface(context);
        const current = resolveNode(context);
        if (current && context.liveImages?.length && context.liveImageHtml) {
          updateLiveMediaHost(current, context.liveImageHtml);
        }
        removeLiveAgentTrace(context);
        return;
      }
      if (normalized.status === 'running'
        && (traceHasProcessActivity(normalized) || context.mediaStarted || Boolean(context.liveImages?.length))) {
        removeInitialWaitingSurface(context);
        context.processStarted = true;
        context.visibleActivityStarted = true;
        if (context.liveItem) context.liveItem.jobId = context.jobId || context.liveItem.jobId;
        const current = resolveNode(context);
        if (current?.dataset) current.dataset.processStarted = '1';
        if (current?.dataset && !context.outputStarted && !context.answerStarted && !context.reasoningStarted) {
          delete current.dataset.outputStarted;
        }
        if (current && context.liveImages?.length) {
          if (!context.liveImageHtml) context.liveImageHtml = buildLiveImageHtml(context);
          if (context.liveImageHtml) updateLiveMediaHost(current, context.liveImageHtml);
        }
        if (renderLiveToolTrace(normalized, context)) pinLiveAgentOutput(current || resolveNode(context), context);
        return;
      }
      removeLiveAgentTrace(context);
      if (context.processStarted
        || context.answerStarted === true
        || Boolean(String(context.lastContent || '').trim())) {
        removeInitialWaitingSurface(context);
        return;
      }
      if (context.liveItem) context.liveItem.outputStarted = false;
      if (node?.dataset) {
        delete node.dataset.outputStarted;
        delete node.dataset.streaming;
        delete node.dataset.streamKind;
        delete node.dataset.pendingFeedback;
      }
      if (context.liveImages?.length) {
        if (!context.liveImageHtml) context.liveImageHtml = buildLiveImageHtml(context);
        refreshLiveAgentDisplay(context);
      } else {
        const waitingSignature = waitingTraceRenderSignature(normalized);
        const existingWaitingTrace = node?.querySelector?.('.content .intent-reasoning-trace:not(.agent-tool-progress)');
        if (existingWaitingTrace && context.waitingTraceSignature === waitingSignature) {
          if (node?.dataset && context.jobId) node.dataset.jobId = context.jobId;
          return;
        }
        const html = traceToHtml(normalized, deps);
        if (context.liveItem && typeof deps.updateLiveDisplay === 'function') {
          const follow = shouldFollow();
          deps.updateLiveDisplay(context.sessionId, context.liveItem, 'assistant', html, {
            html: true,
            rawText: WAITING_TEXT,
            pending: true,
            responseIndex: context.responseIndex ?? undefined,
            runToken: context.runToken || '',
            noScroll: !follow,
            forceScroll: false,
            followActive: false,
          });
          if (context.liveItem) {
            context.liveItem.outputStarted = false;
            context.liveItem.jobId = context.jobId || context.liveItem.jobId;
          }
        } else if (node && typeof deps.updateMessage === 'function') {
          deps.updateMessage(node, html, {
            html: true,
            rawText: WAITING_TEXT,
            skipSave: true,
            noScroll: true,
            responseIndex: context.responseIndex ?? undefined,
          });
        }
        context.waitingTraceSignature = waitingSignature;
      }
      const current = resolveNode(context);
      if (current?.dataset && context.jobId) current.dataset.jobId = context.jobId;
      const scrollTrace = typeof deps.scrollIntentReasoningToCurrent === 'function'
        ? deps.scrollIntentReasoningToCurrent
        : (formattingFallback.scrollIntentReasoningToCurrent
          || root?.ChatUIApp?.formatting?.scrollIntentReasoningToCurrent);
      if (typeof scrollTrace === 'function') {
        try { scrollTrace(current); } catch {}
      }
      pinLiveAgentOutput(current, context);
    }

    function markReasoningStarted(context) {
      context.reasoningStarted = true;
      context.outputVisible = true;
      context.visibleActivityStarted = true;
      if (context.liveItem) {
        context.liveItem.outputStarted = true;
        context.liveItem.jobId = context.jobId || context.liveItem.jobId;
      }
      const node = resolveNode(context);
      if (!node) return;
      if (node.dataset) node.dataset.outputStarted = '1';
      removeInitialWaitingSurface(context);
    }

    function updateLiveReasoning(reasoning, context, options = {}) {
      const value = String(reasoning || '');
      if (!context || !value) return false;
      context.lastReasoning = value;
      if (!context.reasoningStarted) markReasoningStarted(context);
      if (context.liveItem) {
        context.liveItem.reasoningText = value;
        context.liveItem.keepReasoning = true;
      }
      if (typeof deps.updateReasoning !== 'function') return false;
      const node = resolveNode(context);
      if (!node) return false;
      const done = options.done === true;
      deps.updateReasoning(node, value, {
        done,
        allowPendingDone: done,
        restoreHistory: done,
        keepReasoning: true,
        forceDisplay: true,
        followActive: false,
        forceScroll: false,
        skipScroll: true,
      });
      if (done) context.reasoningDone = true;
      return true;
    }

    function completeLiveReasoning(context) {
      if (!context?.lastReasoning || context.reasoningDone) return false;
      return updateLiveReasoning(context.lastReasoning, context, { done: true });
    }

    function markTextStarted(context) {
      completeLiveReasoning(context);
      context.answerStarted = true;
      context.outputStarted = true;
      context.outputVisible = true;
      context.visibleActivityStarted = true;
      if (context.liveItem) context.liveItem.outputStarted = true;
      const node = resolveNode(context);
      if (node?.dataset) {
        node.dataset.outputStarted = '1';
        delete node.dataset.pendingFeedback;
        if (context.jobId) node.dataset.jobId = context.jobId;
      }
      if (node) {
        removeInitialWaitingSurface(context);
        removeLiveAgentTrace(context);
      }
    }

    function markTextStopped(context) {
      context.outputStarted = false;
      if (context.liveItem && !context.outputVisible && !context.reasoningStarted) context.liveItem.outputStarted = false;
      const node = resolveNode(context);
      if (node?.dataset) {
        if (!context.outputVisible && !context.reasoningStarted) delete node.dataset.outputStarted;
        delete node.dataset.streaming;
        delete node.dataset.streamKind;
        delete node.dataset.pendingFeedback;
      }
      removeLiveAgentTrace(context);
    }

    function writeText(textValue, context, reset = false) {
      if (!context) return;
      const value = String(textValue || '');
      if (!value) {
        context.lastContent = '';
        markTextStopped(context);
        showTrace(context.lastTrace || createInitialTrace(), context);
        return;
      }
      context.lastContent = value;
      if (!context.outputStarted) {
        markTextStarted(context);
      } else {
        context.outputVisible = true;
        removeInitialWaitingSurface(context);
      }
      const follow = shouldFollow();
      if (context.liveItem && typeof deps.updateLiveDisplay === 'function') {
        deps.updateLiveDisplay(context.sessionId, context.liveItem, 'assistant', value, {
          rawText: value,
          pending: true,
          responseIndex: context.responseIndex ?? undefined,
          runToken: context.runToken || '',
          streamKind: 'chat',
          sessionId: context.sessionId,
          noScroll: !follow,
          forceScroll: false,
          followActive: false,
          ...(reset ? { resetStream: true } : {}),
        });
      } else {
        const node = resolveNode(context);
        if (!node) return;
        const updater = deps.updateMessageContentLight || deps.updateMessage;
        if (typeof updater === 'function') {
          updater(node, value, {
            rawText: value,
            pending: true,
            skipSave: true,
            streamKind: 'chat',
            sessionId: context.sessionId,
            runToken: context.runToken || '',
            noScroll: !follow,
            ...(reset ? { resetStream: true } : {}),
          });
        }
      }
      if (context.liveImages?.length) {
        if (!context.liveImageHtml) context.liveImageHtml = buildLiveImageHtml(context);
        const node = resolveNode(context);
        if (node) updateLiveMediaHost(node, context.liveImageHtml);
      }
    }

    function clearLiveText(context) {
      if (!context) return;
      context.lastContent = '';
      markTextStopped(context);
      const follow = shouldFollow();
      if (context.liveItem && typeof deps.updateLiveDisplay === 'function') {
        deps.updateLiveDisplay(context.sessionId, context.liveItem, 'assistant', '', {
          rawText: '',
          pending: true,
          responseIndex: context.responseIndex ?? undefined,
          runToken: context.runToken || '',
          noScroll: !follow,
          forceScroll: false,
          followActive: false,
          resetStream: true,
        });
        context.liveItem.outputStarted = false;
        return;
      }
      const node = resolveNode(context);
      const updater = deps.updateMessageContentLight || deps.updateMessage;
      if (node && typeof updater === 'function') {
        updater(node, '', {
          rawText: '',
          pending: true,
          skipSave: true,
          streamKind: 'chat',
          sessionId: context.sessionId,
          runToken: context.runToken || '',
          noScroll: !follow,
          resetStream: true,
        });
      }
    }

    function ensureTextScheduler(context) {
      if (context.textScheduler) return context.textScheduler;
      context.textScheduler = createTextScheduler((value, options) => writeText(value, context, options?.reset === true), {
        intervalMs: Number(deps.textThrottleMs ?? 36),
        setTimeout: setTimeoutRef,
        clearTimeout: clearTimeoutRef,
      });
      return context.textScheduler;
    }

    function handleJobSnapshot(job, context) {
      if (!job || !context) return;
      const incomingSeq = Number.isSafeInteger(job.agentStreamSeq) ? job.agentStreamSeq : null;
      const previousSeq = Number.isSafeInteger(context.lastAgentStreamSeq) ? context.lastAgentStreamSeq : null;
      const incomingFrameSeq = Number.isSafeInteger(job.agentStreamFrameSeq) ? job.agentStreamFrameSeq : null;
      const previousFrameSeq = Number.isSafeInteger(context.lastAgentStreamFrameSeq) ? context.lastAgentStreamFrameSeq : null;
      const newerState = incomingSeq !== null && (previousSeq === null || incomingSeq > previousSeq);
      const newerFrame = incomingFrameSeq !== null && (previousFrameSeq === null || incomingFrameSeq > previousFrameSeq);
      if (incomingFrameSeq !== null && !newerFrame && !newerState) return;
      if (incomingFrameSeq === null && incomingSeq !== null && !newerState) return;
      if (incomingSeq !== null) context.lastAgentStreamSeq = incomingSeq;
      if (incomingFrameSeq !== null) context.lastAgentStreamFrameSeq = incomingFrameSeq;
      queueLiveArtifacts(job, context);
      const trace = job.agentTrace && typeof job.agentTrace === 'object'
        ? mergeTraceContinuity(context.lastTrace, job.agentTrace)
        : null;
      const message = job.data?.choices?.[0]?.message || {};
      const content = typeof message.content === 'string' ? message.content : '';
      const reasoning = typeof message.reasoning_content === 'string'
        ? message.reasoning_content
        : (typeof message.reasoning === 'string' ? message.reasoning : '');
      const textRevision = Number.isSafeInteger(job.agentTextRevision) ? job.agentTextRevision : 0;
      const previousTextRevision = Math.max(0, Number(context.lastTextRevision) || 0);
      const textReset = textRevision > previousTextRevision;
      context.lastTextRevision = Math.max(previousTextRevision, textRevision);
      if (textReset) {
        context.textScheduler?.cancel();
        context.answerStarted = false;
        context.outputStarted = false;
        context.outputVisible = false;
        context.visibleActivityStarted = false;
        clearLiveText(context);
      }
      const hasText = Boolean(content.trim());
      const contentChanged = hasText && content !== context.lastContent;
      if (hasText) {
        // Final answer streaming permanently ends the live process-card phase.
        context.answerStarted = true;
        removeLiveAgentTrace(context);
      }
      if (trace) {
        const traceChanged = traceSignature(trace) !== traceSignature(context.lastTrace || {});
        context.lastTrace = trace;
        if (context.liveItem) context.liveItem.agentTrace = trace;
        if (traceChanged) saveAgentSnapshot(context);
      }
      if (reasoning) {
        const reasoningDone = context.reasoningDone === true || hasText || job.status === 'done';
        updateLiveReasoning(reasoning, context, { done: reasoningDone });
      }
      const scheduler = ensureTextScheduler(context);
      if (hasText) {
        const first = context.outputStarted !== true;
        if (context.lastContent !== content) {
          context.lastContent = content;
          scheduler.push(content, { reset: first, immediate: first });
        }
      } else if (context.lastContent) {
        scheduler.cancel();
        context.lastContent = '';
        markTextStopped(context);
      }
      if (job.status === 'done' || job.status === 'error') {
        dismissLiveWaitingSurface(context);
        return;
      }
      if (trace) {
        showTrace(trace, context);
      } else if (hasText) {
        removeInitialWaitingSurface(context);
      }
    }

    function resolveFetchImpl() {
      return fetcher || undefined;
    }

    function disposeRemoteAgentJob(jobId) {
      if (!jobId || typeof deps.disposeManagedJob !== 'function') return;
      try {
        Promise.resolve(deps.disposeManagedJob('agent', jobId)).catch(() => {});
      } catch {}
    }

    async function waitForJob(jobId, context) {
      if (typeof deps.waitJobEvent !== 'function') throw new Error('任务事件服务不可用，请刷新页面后重试');
      const fetchImpl = resolveFetchImpl();
      const pollJob = typeof deps.getAgentJob === 'function'
        ? () => deps.getAgentJob({
            jobId,
            signal: context.signal,
            fetchImpl,
            parseResponseJson: deps.parseResponseJson,
            normalizeError: deps.normalizeError,
          })
        : null;
      await deps.waitJobEvent({
        url: `/api/agent-jobs/${encodeURIComponent(jobId)}/events`,
        onUpdate: job => {
          if (!job || typeof job !== 'object') return;
          context.lastJob = job;
          handleJobSnapshot(job, context);
        },
        signal: context.signal,
        ...(fetchImpl ? { fetchImpl } : {}),
        pollJob,
        pollIntervalMs: Number(deps.agentPollIntervalMs ?? 2500),
        pageUnloading: () => !!state.pageUnloading,
        setTimeout: setTimeoutRef,
        clearTimeout: clearTimeoutRef,
      });
      if (context.lastJob?.status === 'done') return context.lastJob;
      if (context.lastJob?.status === 'error') throw terminalErrorFromJob(context.lastJob);
      if (typeof deps.getAgentJob === 'function') {
        const finalJob = await deps.getAgentJob({
          jobId,
          signal: context.signal,
          fetchImpl,
          parseResponseJson: deps.parseResponseJson,
          normalizeError: deps.normalizeError,
        });
        context.lastJob = finalJob;
        handleJobSnapshot(finalJob, context);
        if (finalJob?.status === 'done') return finalJob;
        if (finalJob?.status === 'error') throw terminalErrorFromJob(finalJob);
      }
      throw new Error('任务状态获取失败，请稍后重试');
    }

    function formatDurationText(job, context) {
      const duration = Number(job?.metrics?.durationMs ?? job?.durationMs);
      const fallback = Math.max(0, Date.now() - Number(context.startedAt || Date.now()));
      const value = Number.isFinite(duration) && duration >= 0 ? duration : fallback;
      const formatter = deps.formatElapsed || root?.ChatUIAppFormatting?.formatElapsed;
      if (typeof formatter === 'function') return formatter(value);
      return value < 1000 ? `${Math.round(value)}ms` : `${(value / 1000).toFixed(1)}s`;
    }

    function buildAssistantIdentity(context, existing = {}) {
      const persistence = deps.sessionPersistence || root?.ChatUIAppSessionPersistence || {};
      const sequence = Number.isFinite(Number(context.responseIndex)) ? Number(context.responseIndex) : 0;
      const base = persistence.createMessageTurnIdentity?.({
        sessionId: context.sessionId,
        submissionId: context.submissionId || context.jobId || `agent-${sequence}`,
        role: 'assistant',
        sequence,
      }) || {
        id: `message:${context.sessionId}:${context.submissionId || context.jobId || sequence}:assistant`,
        turnId: `turn:${context.sessionId}:${context.submissionId || context.jobId || sequence}`,
      };
      return {
        messageId: existing.id || context.liveItem?.messageId || base.id,
        turnId: existing.turnId || context.liveItem?.turnId || context.turnId || base.turnId,
        replyToMessageId: existing.replyToMessageId
          || context.liveItem?.replyToMessageId
          || context.userMessageId
          || '',
      };
    }

    async function finalizeSuccess(finalJob, context, options = {}) {
      const finalMessage = finalJob?.data?.choices?.[0]?.message || {};
      const finalText = cleanAgentText(options.finalText !== undefined ? options.finalText : finalMessage.content || '');
      const finalReasoning = cleanAgentText(options.finalReasoning !== undefined
        ? options.finalReasoning
        : (finalMessage.reasoning_content || finalMessage.reasoning || ''));
      const elapsedText = formatDurationText(finalJob, context);
      const artifactResult = options.artifactResult || await resolveArtifactImages(finalJob, context);

      let imageResult = null;
      if (artifactResult.images.length) {
        if (typeof deps.imageResultToHtml !== 'function') {
          const error = new Error('图片结果展示服务不可用，请刷新页面后重试');
          error.terminalJob = true;
          throw error;
        }
        try {
          imageResult = await deps.imageResultToHtml(
            { images: artifactResult.images },
            elapsedText,
            {
              prompt: context.promptText || finalText,
              routePrompt: context.rawPromptText || context.promptText || '',
              resolvedGoal: context.promptText || context.rawPromptText || '',
              sessionId: context.sessionId,
              resultId: `agent_${String(context.jobId || Date.now()).replace(/[^A-Za-z0-9_-]+/g, '_')}`,
              imageTaskLimit: MAX_AGENT_IMAGE_TASK,
            },
          );
        } catch (error) {
          error.terminalJob = true;
          throw error;
        }
      }

      const imageMode = artifactResult.images.length
        ? (artifactResult.artifacts.some(item => item?.kind === 'edit_image') ? 'edit_image' : 'image')
        : '';
      let imageContextText = '';
      if (imageResult?.imageContext && typeof imageResult.imageContext === 'object') {
        const imageContext = {
          ...imageResult.imageContext,
          mode: imageMode || imageResult.imageContext.mode || 'image',
          prompt: context.promptText || imageResult.imageContext.prompt || '',
        };
        const normalizedContext = typeof deps.normalizeImageContextForStorage === 'function'
          ? deps.normalizeImageContextForStorage(imageContext)
          : imageContext;
        imageContextText = JSON.stringify(normalizedContext || imageContext);
      }

      const markdownRenderer = deps.renderMarkdown || root?.ChatUIAppFormatting?.renderMarkdown;
      const textHtml = finalText
        ? (typeof markdownRenderer === 'function' ? String(markdownRenderer(finalText) || '') : renderFallbackMarkdown(finalText))
        : '';
      const imageHtml = String(imageResult?.html || '');
      // Once final text starts, the execution card is hidden and must not be
      // resurrected as a summary when the job settles.
      const combinedHtml = [textHtml, imageHtml].filter(Boolean).join('');
      const completionMarker = imageMode === 'edit_image' ? '[图片编辑完成]' : '[图片生成完成]';
      const rawText = options.rawText !== undefined
        ? String(options.rawText || '')
        : (finalText || (artifactResult.images.length ? completionMarker : '没有返回内容'));
      const metaText = options.metaText !== undefined
        ? String(options.metaText || '')
        : String(imageResult?.metaText || (elapsedText ? `RT ${elapsedText}` : ''));

      const session = getSession(context.sessionId) || context.session || {};
      const active = state.activeSessionId === context.sessionId;
      const sourceMessages = Array.isArray(session.messages) && session.messages.length
        ? session.messages
        : (active && Array.isArray(state.messages) ? state.messages : []);
      const completionMessages = typeof deps.cloneMessageList === 'function'
        ? deps.cloneMessageList(sourceMessages)
        : sourceMessages.map(item => ({ ...item }));
      let assistantIndex = parseIndex(context.responseIndex);
      if (assistantIndex === null || assistantIndex > completionMessages.length) assistantIndex = completionMessages.length;
      const existing = completionMessages[assistantIndex]?.role === 'assistant' ? completionMessages[assistantIndex] : {};
      const identity = buildAssistantIdentity(context, existing);
      const assistantMessage = {
        ...existing,
        role: 'assistant',
        id: identity.messageId,
        messageId: identity.messageId,
        turnId: identity.turnId,
        replyToMessageId: identity.replyToMessageId,
        content: finalText || rawText,
        rawText,
        html: combinedHtml,
        responseIndex: String(assistantIndex),
        ...(context.submissionId ? { submissionId: context.submissionId } : {}),
        ...(finalText ? { agentText: finalText } : {}),
        ...(imageContextText ? { imageContext: imageContextText, kind: imageMode || 'image' } : {}),
        ...(finalReasoning ? { reasoning_content: finalReasoning } : {}),
        ...(metaText ? { metaText } : {}),
        ...(context.liveItem?.id ? { displayItemId: context.liveItem.id } : {}),
      };
      if (assistantIndex < completionMessages.length) completionMessages[assistantIndex] = assistantMessage;
      else completionMessages.push(assistantMessage);

      if (typeof deps.saveSessionMessages === 'function') {
        await deps.saveSessionMessages(context.sessionId, completionMessages);
      } else {
        session.messages = completionMessages;
        if (active) state.messages = completionMessages.map(item => ({ ...item }));
      }

      let node = resolveNode(context);
      if (context.liveItem && typeof deps.updateSessionDisplayItem === 'function') {
        deps.updateSessionDisplayItem(context.sessionId, context.liveItem, 'assistant', combinedHtml || rawText, {
          html: !!combinedHtml,
          rawText,
          pending: false,
          responseIndex: assistantIndex,
          jobId: '',
          imageContext: imageContextText,
          metaText,
          reasoning: finalReasoning,
          keepReasoning: !!finalReasoning,
          messageId: identity.messageId,
          turnId: identity.turnId,
          replyToMessageId: identity.replyToMessageId,
        });
      }
      node = node || resolveNode(context);
      if (active && node?.isConnected) {
        context.outputVisible = true;
        dismissLiveWaitingSurface(context);
        if (finalReasoning && typeof deps.updateReasoning === 'function') {
          deps.updateReasoning(node, finalReasoning, {
            done: true,
            allowPendingDone: true,
            restoreHistory: true,
            keepReasoning: true,
            forceDisplay: true,
            followActive: false,
            forceScroll: false,
            skipScroll: true,
          });
          context.reasoningDone = true;
        } else if (typeof deps.clearReasoning === 'function') {
          deps.clearReasoning(node);
        }
        if (imageHtml) updateLiveMediaHost(node, imageHtml);
        else if (finalText) updateLiveMediaHost(node, '');
        if (typeof deps.updateMessage === 'function') {
          const visibleText = finalText || (imageHtml ? '' : rawText);
          deps.updateMessage(node, visibleText, {
            html: false,
            rawText: visibleText,
            responseIndex: assistantIndex,
            metaText,
            followActive: shouldFollow(),
            settleScroll: true,
          });
          if (!finalText && imageHtml) {
            node.__chatuiRawText = rawText;
            if (node.dataset) node.dataset.rawText = rawText;
          }
        }
        if (node.dataset) {
          delete node.dataset.jobId;
          delete node.dataset.streaming;
          delete node.dataset.streamKind;
          delete node.dataset.pendingFeedback;
          delete node.dataset.sessionId;
          node.dataset.outputStarted = '1';
          if (imageContextText) node.dataset.imageContext = imageContextText;
          else delete node.dataset.imageContext;
        }
        try { deps.settleActiveOutput?.(node, { margin: 72 }); } catch {}
      } else if (active && typeof deps.forceRenderCanonicalMessages === 'function' && session?.id) {
        try { deps.forceRenderCanonicalMessages(session); } catch {}
      }

      if (typeof deps.persistSessionDisplay === 'function' && !context.liveItem) {
        try { await deps.persistSessionDisplay(context.sessionId); } catch {}
      }
      disposeRemoteAgentJob(context.jobId);
      if (options.playDoneSound !== false) {
        try { deps.playDoneSound?.(); } catch {}
      }
      return {
        ok: options.ok !== false,
        jobId: context.jobId,
        finalText,
        text: rawText,
        artifacts: artifactResult.artifacts,
        images: artifactResult.images.length,
        imageContext: imageContextText,
        metaText,
        snapshot: finalJob,
      };
    }

    function imageArtifactFromDelivery(image = {}) {
      const id = text(image.artifactId);
      if (!id) return null;
      const mime = normalizeImageMime(image.mime || image.type);
      if (!mime) return null;
      return {
        id,
        filename: text(image.filename || image.name) || `image-${Number(image.ordinal) || 1}.png`,
        mime,
        kind: text(image.kind) || 'image',
        width: Math.max(0, Math.floor(Number(image.width) || 0)),
        height: Math.max(0, Math.floor(Number(image.height) || 0)),
        byteLength: 0,
      };
    }

    async function recoverLostJobImages(context = {}) {
      if (!context || typeof context !== 'object') return null;
      try { await context.imageQueue; } catch {}
      const expected = Array.isArray(context.artifacts) ? context.artifacts : [];
      const delivered = (Array.isArray(context.liveImages) ? context.liveImages : []).filter(item => {
        const src = text(item?.src || item?.persistedSrc);
        return text(item?.artifactId) && src.startsWith('indexeddb://');
      });
      if (!delivered.length) return null;

      const byArtifactId = new Map(delivered.map(item => [text(item.artifactId), item]));
      let images = delivered;
      let artifacts = [];
      let complete = true;
      let missingCount = 0;

      if (expected.length) {
        images = [];
        for (const artifact of expected) {
          const match = byArtifactId.get(text(artifact?.id));
          if (match) images.push(match);
        }
        if (!images.length) return null;
        complete = images.length === expected.length;
        missingCount = Math.max(0, expected.length - images.length);
        artifacts = complete
          ? expected
          : images.map(image => expected.find(artifact => text(artifact?.id) === text(image.artifactId)) || imageArtifactFromDelivery(image)).filter(Boolean);
      } else {
        artifacts = delivered.map(imageArtifactFromDelivery).filter(Boolean);
        complete = artifacts.length === delivered.length;
        images = delivered;
      }
      if (!artifacts.length) return null;

      const partialNotice = !complete && missingCount > 0
        ? `已生成 ${images.length}/${expected.length} 张图片，任务中断；未完成的图片请重新发送。`
        : '';
      const recoveredText = cleanAgentText(context.lastContent || '');
      const recoveredReasoning = cleanAgentText(context.lastReasoning || '');
      const finalJob = {
        id: context.jobId,
        status: complete ? 'done' : 'error',
        data: {
          choices: [{
            message: {
              content: recoveredText,
              ...(recoveredReasoning ? { reasoning_content: recoveredReasoning } : {}),
            },
          }],
          artifacts,
        },
      };
      const result = await finalizeSuccess(finalJob, context, {
        finalText: recoveredText,
        finalReasoning: recoveredReasoning,
        artifactResult: { artifacts, images },
        ...(partialNotice ? {
          rawText: recoveredText || partialNotice,
          metaText: partialNotice,
        } : {}),
        playDoneSound: complete,
        ok: complete,
      });
      return { result, complete };
    }

    function createSnapshot(context, jobId) {
      return {
        id: jobId,
        kind: 'agent',
        prompt: String(context.promptText || context.rawPromptText || '').slice(0, 4000),
        startedAt: Number(context.startedAt) || Date.now(),
        displayItemId: context.liveItem?.id || '',
        responseIndex: context.responseIndex ?? null,
        submissionId: String(context.submissionId || ''),
        userMessageId: String(context.userMessageId || ''),
        turnId: String(context.turnId || ''),
        agentTextRevision: Math.max(0, Number(context.lastTextRevision) || 0),
        agentTrace: normalizeTrace(context.lastTrace || createInitialTrace()),
        images: snapshotImages(context),
        artifacts: snapshotArtifacts(context),
      };
    }

    async function runAgent(options = {}) {
      const sessionId = text(options.sessionId || state.activeSessionId);
      if (!sessionId || !getSession(sessionId)) throw new Error('当前会话不存在，请重新创建会话后重试');
      if (options.signal?.aborted) throw abortError();
      const jobId = text(options.jobId)
        || text(agentService.makeClientAgentJobId?.())
        || `agentjob-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const run = deps.getActiveRun?.(sessionId) || deps.ensureActiveRun?.(sessionId) || null;
      const signal = options.signal || run?.abortController?.signal || null;
      if (signal?.aborted) throw abortError();
      const context = {
        ...options,
        sessionId,
        jobId,
        run,
        signal,
        runToken: options.runToken || run?.token || '',
        startedAt: Number(options.startedAt) || Date.now(),
        responseIndex: parseIndex(options.responseIndex),
        outputStarted: false,
        answerStarted: false,
        outputVisible: false,
        lastContent: '',
        lastTextRevision: 0,
        lastReasoning: '',
        lastTrace: createInitialTrace(),
        liveItem: options.liveItem || null,
        assistantNode: options.assistantNode || null,
        fetchImpl: resolveFetchImpl(),
        liveImages: [],
        liveImageHtml: '',
        artifactQueueIds: new Set(),
        imageQueue: Promise.resolve(),
        imageErrors: new Map(),
      };
      if (context.liveItem) {
        context.liveItem.jobId = jobId;
        context.liveItem.pending = '1';
        context.liveItem.outputStarted = false;
        if (context.responseIndex !== null) context.liveItem.responseIndex = String(context.responseIndex);
      }
      const initialNode = resolveNode(context);
      if (initialNode?.dataset) {
        initialNode.dataset.jobId = jobId;
        context.assistantNode = initialNode;
      }
      state.followingAgentJobs ||= new Set();
      state.followingAgentJobs.add(jobId);
      if (typeof deps.addActiveRunJob === 'function') deps.addActiveRunJob(sessionId, 'agent', jobId);
      if (typeof deps.persistSessionDisplay === 'function') {
        try { await deps.persistSessionDisplay(sessionId); } catch {}
      }
      if (typeof deps.saveAgentJob === 'function') {
        const saved = deps.saveAgentJob(sessionId, createSnapshot(context, jobId));
        if (saved === null || saved === false) {
          const error = new Error('无法保存任务恢复状态，请清理浏览器存储空间后重试');
          error.code = 'AGENT_JOB_SNAPSHOT_FAILED';
          throw error;
        }
      }
      showTrace(context.lastTrace, context);
      let accepted = false;
      try {
        if (typeof deps.loadPublicContext === 'function') {
          try { await deps.loadPublicContext(); } catch {}
        }
        const prepared = await buildAgentRequest(context, deps);
        if (signal?.aborted) throw abortError();
        context.prepared = prepared;
        const start = deps.startAgentJob || agentService.startAgentJob;
        if (typeof start !== 'function') throw new Error('Agent 服务未加载，请刷新页面后重试');
        const initial = await start({
          request: prepared.request,
          config: prepared.config,
          jobId,
          submissionId: context.submissionId || '',
          headers: {},
          signal,
          fetchImpl: context.fetchImpl,
          parseResponseJson: deps.parseResponseJson,
          normalizeError: deps.normalizeError,
        });
        if (!initial || !initial.id) throw new Error('任务创建失败，请稍后重试。');
        accepted = true;
        try { context.onDurableHandoff?.({ jobId, sessionId }); } catch (error) {
          console.warn('[agent] durable handoff callback failed', error?.message || error);
        }
        context.lastJob = initial;
        handleJobSnapshot(initial, context);
        if (initial.status === 'error') throw terminalErrorFromJob(initial);
        let finalJob = initial;
        if (initial.status !== 'done') finalJob = await waitForJob(jobId, context);
        const result = await finalizeSuccess(finalJob, context);
        context.textScheduler?.cancel?.();
        if (typeof deps.clearAgentJob === 'function') deps.clearAgentJob(sessionId, jobId);
        return result;
      } catch (error) {
        context.textScheduler?.cancel?.();
        removeLiveAgentTrace(context);
        if (isAbortLike(error, signal)) throw error;
        const missing = isMissingJobError(error);
        const terminal = error?.terminalJob === true || missing;
        let recovered = null;
        if (missing) {
          try {
            recovered = await recoverLostJobImages(context);
          } catch (recoveryError) {
            error = recoveryError;
          }
        }
        if (recovered?.complete) {
          if (typeof deps.clearAgentJob === 'function') deps.clearAgentJob(sessionId, jobId);
          return recovered.result;
        }
        if (!accepted || terminal) {
          if (typeof deps.clearAgentJob === 'function') deps.clearAgentJob(sessionId, jobId);
        }
        if (terminal && !recovered) disposeRemoteAgentJob(jobId);
        const limitError = missing && !recovered ? agentImageLimitError(context) : null;
        throw limitError || error;
      } finally {
        state.followingAgentJobs?.delete?.(jobId);
      }
    }

    function findLiveItem(session, snapshot) {
      const display = Array.isArray(session?.display) ? session.display : [];
      const displayId = text(snapshot?.displayItemId);
      const jobId = text(snapshot?.id);
      const responseIndex = parseIndex(snapshot?.responseIndex);
      return display.find(item => displayId && String(item?.id || '') === displayId)
        || display.find(item => jobId && String(item?.jobId || '') === jobId)
        || display.find(item => item?.pending === '1' && responseIndex !== null && String(item?.responseIndex || '') === String(responseIndex))
        || null;
    }

    async function resumeAgentJob(sessionId = state.activeSessionId) {
      const id = text(sessionId);
      if (!id) return false;
      state.resumingJobs ||= new Set();
      const resumeKey = `agent:${id}`;
      if (state.resumingJobs.has(resumeKey)) return false;
      state.resumingJobs.add(resumeKey);
      let run = null;
      let snapshot = null;
      let settled = false;
      try {
        const session = getSession(id);
        snapshot = typeof deps.loadAgentJob === 'function' ? deps.loadAgentJob(id) : null;
        if (!session || !snapshot?.id || !/^agentjob-/.test(String(snapshot.id)) || snapshot.kind !== 'agent') {
          if (snapshot && typeof deps.clearAgentJob === 'function') deps.clearAgentJob(id);
          if (snapshot?.id) disposeRemoteAgentJob(snapshot.id);
          return false;
        }
        const existingRun = deps.getActiveRun?.(id) || null;
        if (state.followingAgentJobs?.has?.(String(snapshot.id))
            || (existingRun && !existingRun.stopped && existingRun.jobIds?.has?.(`agent:${snapshot.id}`))) {
          return false;
        }
        if (state.disposedSessionIds?.has?.(id)) return false;
        const responseIndex = parseIndex(snapshot.responseIndex);
        if (typeof deps.sessionHasCompletedAssistantForResponse === 'function'
            && deps.sessionHasCompletedAssistantForResponse(session, responseIndex)) {
          deps.clearAgentJob?.(id);
          disposeRemoteAgentJob(snapshot.id);
          deps.settleSessionTask?.(id, {
            outcome: 'completed',
            submissionId: snapshot.submissionId || '',
            jobId: snapshot.id,
            jobKind: 'agent',
            resumeKey,
            followingKind: 'agent',
          });
          settled = true;
          return true;
        }
        let liveItem = findLiveItem(session, snapshot);
        if (!liveItem && typeof deps.appendSessionDisplayMessage === 'function') {
          const html = traceToHtml(createInitialTrace(), deps);
          liveItem = deps.appendSessionDisplayMessage(id, 'assistant', html, {
            html: true,
            rawText: WAITING_TEXT,
            pending: true,
            responseIndex,
            jobId: snapshot.id,
            ...(snapshot.displayItemId ? { id: snapshot.displayItemId } : {}),
            ...(snapshot.userMessageId ? { replyToMessageId: snapshot.userMessageId } : {}),
            ...(snapshot.turnId ? { turnId: snapshot.turnId } : {}),
          });
        }
        if (!liveItem) return false;
        const restoredImages = restoreSnapshotImages(snapshot);
        const restoredArtifacts = restoreSnapshotArtifacts(snapshot);
        const liveRawValue = String(liveItem.rawText ?? '');
        const liveRawText = text(liveRawValue);
        const liveHtml = String(liveItem.html || '');
        const waitingHtml = !liveHtml || /intent-reasoning-trace|pending-feedback/.test(liveHtml);
        const isStatusText = typeof deps.isChatStatusText === 'function'
          ? deps.isChatStatusText(liveRawText)
          : typeof formattingFallback.isChatStatusText === 'function'
            ? formattingFallback.isChatStatusText(liveRawText)
            : false;
        const preservedText = Boolean(liveRawText && liveRawText !== WAITING_TEXT && !isStatusText);
        const preservedReasoning = Boolean(text(liveItem.reasoningText));
        const preservedMedia = restoredImages.length > 0 || Boolean(text(liveItem.imageContext)) || (!!liveHtml && !waitingHtml);
        const preservedAnswer = preservedText || preservedReasoning;
        const mediaOnlySnapshot = preservedMedia && !preservedAnswer;
        const preservedOutput = (liveItem.outputStarted === true && !mediaOnlySnapshot) || preservedAnswer;
        liveItem.pending = '1';
        liveItem.jobId = snapshot.id;
        if (responseIndex !== null) liveItem.responseIndex = String(responseIndex);
        liveItem.outputStarted = preservedOutput;
        const restoredTrace = normalizeTrace(
          preferNewerAgentTrace(snapshot.agentTrace, liveItem.agentTrace) || createInitialTrace(),
        );
        liveItem.agentTrace = restoredTrace;
        if (!preservedOutput) {
          liveItem.rawText = WAITING_TEXT;
          liveItem.html = traceToHtml(restoredTrace, deps);
        }
        run = deps.getActiveRun?.(id) || null;
        if (!run || run.stopped) run = deps.ensureActiveRun?.(id) || run;
        if (!run) return false;
        if (typeof deps.addActiveRunJob === 'function') deps.addActiveRunJob(id, 'agent', snapshot.id);
        state.followingAgentJobs ||= new Set();
        state.followingAgentJobs.add(snapshot.id);
        if (typeof deps.setSessionBusy === 'function') deps.setSessionBusy(id, true);
        if (typeof deps.persistSessionDisplay === 'function') {
          try { await deps.persistSessionDisplay(id); } catch {}
        }
        const context = {
          sessionId: id,
          jobId: snapshot.id,
          submissionId: snapshot.submissionId || '',
          promptText: snapshot.prompt || '',
          rawPromptText: snapshot.prompt || '',
          responseIndex,
          liveItem,
          assistantNode: state.activeSessionId === id ? deps.findMessageNodeByDisplayItem?.(liveItem) || null : null,
          run,
          signal: run.abortController?.signal || null,
          runToken: run.token || '',
          startedAt: Number(snapshot.startedAt) || Date.now(),
          outputStarted: liveItem.outputStarted === true,
          answerStarted: Boolean(preservedText),
          outputVisible: Boolean(preservedOutput || preservedMedia),
          mediaStarted: preservedMedia,
          reasoningStarted: preservedReasoning,
          visibleActivityStarted: preservedAnswer,
          lastContent: preservedText ? liveRawValue : '',
          lastTextRevision: Math.max(0, Number(snapshot.agentTextRevision) || 0),
          lastReasoning: preservedReasoning ? String(liveItem.reasoningText || '') : '',
          lastTrace: restoredTrace,
          userMessageId: snapshot.userMessageId || '',
          turnId: snapshot.turnId || '',
          resumed: true,
          fetchImpl: resolveFetchImpl(),
          artifacts: restoredArtifacts,
          liveImages: restoredImages,
          liveImageHtml: '',
          artifactQueueIds: new Set(),
          imageQueue: Promise.resolve(),
          imageErrors: new Map(),
        };
        if (context.liveImages.length) {
          try {
            context.liveImageHtml = buildLiveImageHtml(context);
          } catch (error) {
            context.imageErrors.set('__render__', error);
          }
        }
        showTrace(context.lastTrace, context);
        let taskOutcome = '';
        let taskError = null;
        try {
          const getJob = deps.getAgentJob || agentService.getAgentJob;
          if (typeof getJob !== 'function') throw new Error('任务状态服务不可用，请刷新页面后重试');
          const initial = await getJob({
            jobId: snapshot.id,
            signal: context.signal,
            fetchImpl: context.fetchImpl,
            parseResponseJson: deps.parseResponseJson,
            normalizeError: deps.normalizeError,
          });
          context.lastJob = initial;
          handleJobSnapshot(initial, context);
          if (initial.status === 'error') throw terminalErrorFromJob(initial);
          let finalJob = initial;
          if (initial.status !== 'done') finalJob = await waitForJob(snapshot.id, context);
          const result = await finalizeSuccess(finalJob, context);
          context.textScheduler?.cancel?.();
          deps.clearAgentJob?.(id, snapshot.id);
          taskOutcome = 'completed';
          return result;
        } catch (error) {
          context.textScheduler?.cancel?.();
          removeLiveAgentTrace(context);
          if (isAbortLike(error, context.signal) || run.stopped || deps.isRunStopped?.(id)) {
            return false;
          }
          const missing = isMissingJobError(error);
          let recovered = null;
          if (missing) {
            try {
              recovered = await recoverLostJobImages(context);
            } catch (recoveryError) {
              error = recoveryError;
            }
          }
          if (recovered) {
            deps.clearAgentJob?.(id, snapshot.id);
            taskOutcome = recovered.complete ? 'completed' : 'failed';
            taskError = recovered.complete ? null : error;
            return recovered.complete ? recovered.result : false;
          }
          const missingAfterRecovery = isMissingJobError(error);
          const terminal = missing || missingAfterRecovery || error?.terminalJob === true;
          if (terminal) {
            deps.clearAgentJob?.(id, snapshot.id);
            disposeRemoteAgentJob(snapshot.id);
            taskOutcome = 'failed';
            taskError = error;
            const displayError = missingAfterRecovery
              ? (agentImageLimitError(context) || terminalJobError('恢复任务不存在或已失效，已停止恢复，请重新发送'))
              : error;
            const node = resolveNode(context);
            if (typeof deps.showRunError === 'function') {
              deps.showRunError(id, displayError, liveItem, node);
            } else if (typeof deps.updateSessionDisplayItem === 'function') {
              deps.updateSessionDisplayItem(id, liveItem, 'error', displayError.message, {
                rawText: displayError.message,
                pending: false,
                responseIndex,
              });
            }
          } else if (typeof deps.toast === 'function') {
            // Preserve the snapshot and pending surface on transient failures so a
            // later visibility refresh can reattach without duplicating the run.
            deps.toast('任务仍在后台处理，稍后刷新页面可继续恢复');
          }
          return false;
        } finally {
          context.textScheduler?.cancel?.();
          const options = {
            run,
            resumeKey,
            followingKind: 'agent',
            jobId: snapshot.id,
          };
          if (taskOutcome) {
            deps.settleSessionTask?.(id, {
              ...options,
              outcome: taskOutcome,
              error: taskError,
              submissionId: snapshot.submissionId || '',
              jobKind: 'agent',
            });
            settled = true;
          } else {
            deps.finishSessionTask?.(id, options);
          }
        }
      } finally {
        state.followingAgentJobs?.delete?.(snapshot?.id || '');
        if (state.resumingJobs?.has?.(resumeKey)) state.resumingJobs.delete(resumeKey);
      }
    }

    return Object.freeze({
      runAgent,
      resumeAgentJob,
      buildAgentRequest: options => buildAgentRequest(options, deps),
      buildAgentMessages: options => buildAgentMessages(options, deps),
      buildAgentResources: options => buildAgentResources(options, deps),
    });
  }

  const api = Object.freeze({
    createAgentWorkflow,
    buildAgentRequest,
    buildAgentMessages,
    buildAgentResources,
    normalizeTrace,
    createInitialTrace,
    traceDisplayTitle,
    traceToHtml,
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root?.[REGISTRY_KEY]?.get?.('moduleRegistry')?.register?.('agentWorkflow', api);
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
