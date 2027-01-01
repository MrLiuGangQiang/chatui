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
  const contextBudget = root?.ChatUISharedContextBudget
    || (typeof require === 'function' ? require('../../shared/config/context-budget') : {});

  const WAITING_TEXT = '正在处理你的请求';
  const TRACE_DURATION_TICK_MS = 250;
  const MAX_TRACE_DIAGNOSTIC_CHARS = Math.max(1, Number(contract.AGENT_MAX_TRACE_DIAGNOSTIC) || 2048);
  const MAX_AGENT_RESOURCES = Math.max(1, Number(contract.AGENT_MAX_RESOURCES) || 64);
  const MAX_AGENT_MESSAGES = Math.max(1, Number(contract.AGENT_MAX_MESSAGES) || 512);
  const MAX_AGENT_IMAGE_TASK = Math.max(1, Number(contract.AGENT_IMAGE_TASK_MAX) || 16);
  // Keep a full image-task batch selectable so follow-up references such as
  // "the second-to-last image" resolve; image bytes remain lazily loaded.
  const MAX_HISTORY_IMAGE_RESOURCES = MAX_AGENT_IMAGE_TASK;
  const MAX_HISTORY_IMAGE_LOOKBACK = 12;
  const MAX_HISTORY_FILE_LOOKBACK = 16;
  const MAX_HISTORY_FILE_RESOURCES = 4;
  const INTERRUPTED_TURN_NOTICE = contract.AGENT_INTERRUPTED_TURN_NOTICE
    || '[上一用户请求已中断或已被后续用户消息取代，尚未完成。该请求只属于历史记录，不是当前任务；不得继续执行旧请求、把它合并到当前任务，或仅因旧请求及其历史附件调用工具。只有当前最新用户消息明确要求继续、重试、补充、纠正或指代该历史请求时，才可按本轮要求承接。]';
  const READABLE_IMAGE_MIME_FALLBACK = [
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'image/bmp',
    'image/svg+xml',
    'image/avif',
    'image/heic',
    'image/heif',
  ];
  const SUPPORTED_IMAGE_MIMES = new Set(
    Array.isArray(contract.AGENT_READABLE_IMAGE_MIMES) && contract.AGENT_READABLE_IMAGE_MIMES.length
      ? contract.AGENT_READABLE_IMAGE_MIMES
      : READABLE_IMAGE_MIME_FALLBACK,
  );
  const IMAGE_MIME_BY_EXTENSION = Object.freeze({
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
    svg: 'image/svg+xml',
    avif: 'image/avif',
    heic: 'image/heic',
    heif: 'image/heif',
  });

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

  function normalizeTraceTiming(value) {
    if (value === undefined || value === null) return null;
    if (typeof value === 'string' && !value.trim()) return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0) return null;
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(numeric));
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
      const status = ['running', 'completed', 'failed'].includes(step.status) ? step.status : 'completed';
      const startedAt = normalizeTraceTiming(step.startedAt);
      const durationMs = status === 'running' ? null : normalizeTraceTiming(step.durationMs);
      const diagnostic = status === 'failed' && typeof step.diagnostic === 'string'
        ? step.diagnostic.trim().slice(0, MAX_TRACE_DIAGNOSTIC_CHARS)
        : '';
      return {
        id: text(step.id) || `step-${index + 1}`,
        stage: text(step.stage),
        status,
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
        ...(diagnostic ? { diagnostic } : {}),
        ...(typeof step.liveText === 'string' && step.liveText ? { liveText: step.liveText } : {}),
        ...(typeof step.liveReasoning === 'string' && step.liveReasoning ? { liveReasoning: step.liveReasoning } : {}),
        ...(Number(step.liveSourceCount) > 0 ? { liveSourceCount: Math.floor(Number(step.liveSourceCount)) } : {}),
        ...(startedAt !== null ? { startedAt } : {}),
        ...(durationMs !== null ? { durationMs } : {}),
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
    const startedAt = Date.now();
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
        startedAt,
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
          now: options.now,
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
    const nextHasProcessStep = next.steps.some(item => item.stage !== 'prepare');
    const carried = current.steps
      .filter(step => step.id === 'stage-prepare')
      .filter(step => !nextIds.has(String(step.id || '')) && !nextStages.has(String(step.stage || '')))
      .map(step => {
        const status = next.status === 'running' && !nextHasProcessStep ? step.status : 'completed';
        const recordedDuration = Number(step.durationMs);
        let durationMs = Number.isFinite(recordedDuration) && recordedDuration >= 0
          ? Math.floor(recordedDuration)
          : null;
        const startedAt = Number(step.startedAt);
        if (status !== 'running' && durationMs === null && Number.isFinite(startedAt) && startedAt >= 0) {
          durationMs = Math.max(0, Math.floor(Number(next.updatedAt) - startedAt));
        }
        return {
          ...step,
          status,
          summary: '准备上下文',
          ...(status !== 'running' && durationMs !== null ? { durationMs } : {}),
        };
      });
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
      step.diagnostic || '',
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
      Number(step.startedAt) || 0,
      Number(step.durationMs) || 0,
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
    const declared = text(item?.type || item?.mime || item?.file?.type).split(';')[0].trim().toLowerCase();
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
    const fileText = String(item.text || '');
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

  function fileExtension(name = '') {
    const match = /\.([A-Za-z0-9]+)$/.exec(String(name || '').trim());
    return match ? match[1].toLowerCase() : '';
  }

  function dataUrlDeclaredMime(value = '') {
    const prefix = String(value || '').slice(0, 160);
    const match = /^data:([^;,]+)/i.exec(prefix);
    return match ? match[1].trim().toLowerCase() : '';
  }

  function metadataImageMime(item = {}) {
    const declared = normalizeImageMime(String(item.type || item.mime || item.file?.type || '').split(';')[0]);
    if (declared) return declared;
    const dataMime = normalizeImageMime(dataUrlDeclaredMime(item.dataUrl || item.src || item.previewSrc || ''));
    if (dataMime) return dataMime;
    const extension = fileExtension(item.name || item.filename || item.file?.name || '');
    return IMAGE_MIME_BY_EXTENSION[extension] || '';
  }

  function metadataByteSize(item = {}) {
    for (const candidate of [item.size, item.bytes, item.file?.size, item.blob?.size]) {
      const size = Number(candidate);
      if (Number.isFinite(size) && size > 0) return Math.round(size);
    }
    for (const candidate of [item.dataUrl, item.data_url, item.fileData, item.file_data, item.data]) {
      const raw = String(candidate || '');
      if (!/^data:/i.test(raw)) continue;
      const comma = raw.indexOf(',');
      if (comma < 0) continue;
      const metadata = raw.slice(5, Math.min(comma, 160));
      if (!/;base64(?:;|$)/i.test(metadata)) continue;
      const length = raw.length - comma - 1;
      const padding = raw.endsWith('==') ? 2 : raw.endsWith('=') ? 1 : 0;
      const size = Math.floor(length * 3 / 4) - padding;
      if (size > 0) return size;
    }
    const text = typeof item.text === 'string' ? item.text : '';
    return text.length ? contract.utf8ByteLength(text) : 0;
  }

  function metadataDimensions(item = {}) {
    const width = Number(item.width || item.originalWidth || item.previewWidth || item.preview_width || 0);
    const height = Number(item.height || item.originalHeight || item.previewHeight || item.preview_height || 0);
    return width > 0 && width <= 100000 && height > 0 && height <= 100000
      ? { width: Math.floor(width), height: Math.floor(height) }
      : { width: 0, height: 0 };
  }

  function durableAttachmentRef(item = {}) {
    for (const candidate of [item.persistedSrc, item.persisted_src, item.previewSrc, item.preview_src, item.src, item.url]) {
      const value = text(candidate);
      if (value && !/^(?:data:|blob:)/i.test(value)) return value;
    }
    return '';
  }

  function attachmentHasContent(item = {}) {
    return Boolean(
      item && typeof item === 'object' && (
        item.file || item.blob
        || item.data || item.dataUrl || item.data_url || item.fileData || item.file_data
        || item.src || item.persistedSrc || item.persisted_src || item.previewSrc || item.preview_src
        || (typeof item.text === 'string' && item.text.trim())
      )
    );
  }

  function attachmentDedupeKey(item = {}, type = 'file') {
    const id = text(item.attachmentId || item.attachment_id || item.imageId || item.image_id || item.id);
    if (id) return `id:${type}:${id}`;
    const durable = durableAttachmentRef(item);
    if (durable) return `ref:${type}:${durable}`;
    const data = String(item.dataUrl || item.data_url || item.fileData || item.file_data || item.data || '');
    if (data) return `data:${type}:${data.length}:${data.slice(0, 72)}:${data.slice(-72)}`;
    const name = attachmentName(item, type, 1);
    return `meta:${type}:${name}:${metadataByteSize(item)}:${metadataImageMime(item) || normalizedMime(item, type)}`;
  }

  function attachmentIdentity(item) {
    return text(item.attachmentId || item.attachment_id || item.id || item.imageId || item.image_id);
  }

  // An ordinal is a placement hint, not identity. Legacy records without
  // durable IDs can be matched by metadata only when the match is unique.
  function attachmentIndex(attachments, item, type) {
    const id = attachmentIdentity(item);
    const src = durableAttachmentRef(item);
    let match = -1;
    for (const [index, candidate] of attachments.entries()) {
      if (!candidate || (isImageAttachment(candidate) ? 'image' : 'file') !== type) continue;
      const otherId = attachmentIdentity(candidate);
      if (id && otherId && id !== otherId) continue;
      const otherSrc = durableAttachmentRef(candidate);
      if (src && otherSrc && src !== otherSrc) continue;
      if (id && id === otherId) return index;
      if (src && src === otherSrc) return index;
      if (id || otherId || src || otherSrc || attachmentDedupeKey(item, type) !== attachmentDedupeKey(candidate, type)) continue;
      if (match !== -1) return -1;
      match = index;
    }
    return match;
  }

  function findSessionMessageIndex(messages = [], message = null) {
    if (!message || typeof message !== 'object') return -1;
    const list = Array.isArray(messages) ? messages : [];
    const directIndex = list.indexOf(message);
    if (directIndex >= 0) return directIndex;
    const id = text(message.messageId || message.message_id);
    if (id) return list.findIndex(candidate => candidate?.role === message.role && (candidate.id || candidate.messageId) === id);
    if (message.turnId) return list.findIndex(candidate => candidate?.role === message.role && candidate.turnId === message.turnId);
    const index = parseIndex(message.messageIndex ?? message.message_index ?? message.responseIndex);
    if (index !== null && list[index]?.role === message.role) return index;
    return message.id ? list.findIndex(candidate => candidate?.role === message.role && candidate.id === message.id) : -1;
  }

  function locateAttachmentContextHint(item, source, type, options = {}, session = null) {
    if (!['current', 'quoted', 'context'].includes(source)) return null;
    const messages = sessionMessages(session, options.state, options.sessionId);
    let messageIndex = null;
    if (source === 'current') messageIndex = parseIndex(options.currentUserMessageIndex);
    else if (source === 'quoted') messageIndex = findSessionMessageIndex(messages, options.quotedMessage);
    else if (source === 'context') messageIndex = parseIndex(options.contextMessageIndex);
    if (messageIndex === null || messageIndex < 0) return null;
    const message = messages[messageIndex];
    if (!message) return null;
    const contexts = type === 'image'
      ? [['imageContext', message.imageContext], ['attachmentContext', message.attachmentContext]]
      : [['attachmentContext', message.attachmentContext]];
    for (const [slot, rawContext] of contexts) {
      const context = parseHistoryContext(rawContext);
      const attachments = Array.isArray(context?.attachments) ? context.attachments : [];
      const contextItemIndex = attachmentIndex(attachments, item, type);
      if (contextItemIndex >= 0) return { restoreKind: slot, context, contextMessageIndex: messageIndex, contextItemIndex };
    }
    return null;
  }

  function hintAttachmentRef(item = {}, resource = {}) {
    const durable = durableAttachmentRef(item);
    const attachmentId = attachmentIdentity(item);
    const referenceId = text(item.referenceId || item.reference_id);
    const sourceIndex = Number(item.sourceIndex ?? item.source_index);
    return {
      name: resource.name || attachmentName(item, resource.type === 'image' ? 'image' : 'file', 1),
      type: text(item.type || item.mime || item.file?.type) || resource.mime,
      ...(attachmentId ? { id: attachmentId } : {}),
      ...(metadataByteSize(item) ? { size: metadataByteSize(item) } : {}),
      ...(durable ? { src: durable } : {}),
      ...(Number.isSafeInteger(sourceIndex) && sourceIndex > 0 ? { sourceIndex } : {}),
      ...(referenceId && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(referenceId) ? { referenceId } : {}),
      ...(item.inputFile === true ? { inputFile: true } : {}),
    };
  }

  function inlineImageDataUrl(item = {}) {
    return [
      item?.dataUrl,
      item?.data_url,
      item?.src,
      item?.previewSrc,
      item?.preview_src,
      item?.persistedSrc,
      item?.persisted_src,
    ].map(value => String(value || '').trim()).find(value => /^data:image\//i.test(value)) || '';
  }

  function createDeferredResourceLoader({
    item,
    source,
    index,
    options,
    deps,
    restoreKind = 'direct',
    context = null,
    contextItemIndex = null,
  }) {
    let cached = null;
    return async () => {
      if (cached) return { ...cached };
      let current = { ...(item && typeof item === 'object' ? item : {}) };
      if (restoreKind === 'imageContext' || restoreKind === 'quotedImageContext') {
        const sourceContext = context && typeof context === 'object' ? context : {};
        const sourceAttachments = Array.isArray(sourceContext.attachments) ? sourceContext.attachments : [];
        const contextItem = sourceAttachments[attachmentIndex(sourceAttachments, current, 'image')];
        const inlineImage = inlineImageDataUrl(current) || inlineImageDataUrl(contextItem);
        if (inlineImage) current.dataUrl = inlineImage;
        if (!inlineImage && typeof deps.restoreImageAttachmentsFromContext !== 'function') {
          throw new Error('图片缓存读取服务不可用');
        }
        if (contextItem) {
          current = {
            ...contextItem,
            ...current,
            src: contextItem.src || current.src || '',
          };
        }
        if (!inlineImage) {
          const restored = await deps.restoreImageAttachmentsFromContext({
            ...sourceContext,
            attachments: [current],
            masks: [],
          });
          if (!Array.isArray(restored) || !restored[0]) throw new Error(`${current.name || '图片'}内容不可用`);
          current = { ...current, ...restored[0] };
        }
      } else if (restoreKind === 'attachmentContext') {
        const inlineText = typeof current.text === 'string' ? current.text.trim() : '';
        const needsRestore = !inlineText || current.inputFile === true || current.input_file === true || !!current.file;
        if (needsRestore) {
          const restore = deps.restoreUserAttachmentsFromContext || root?.restoreUserAttachmentsFromContext;
          if (typeof restore !== 'function') throw new Error('附件缓存读取服务不可用');
          const restored = await restore({ attachments: [item] });
          if (!Array.isArray(restored) || !restored[0]) throw new Error(`${current.name || '附件'}内容不可用`);
          current = { ...current, ...restored[0] };
        }
      }
      const type = isImageAttachment(current) ? 'image' : 'file';
      const hasInlineText = typeof current.text === 'string' && Boolean(current.text.trim());
      const hasBinarySource = Boolean(current.file || current.blob)
        || /^data:/i.test(String(current.fileData || current.file_data || current.dataUrl || current.data_url || current.data || ''));
      const shouldPrepare = typeof deps.prepareChatAttachments === 'function' && (
        source === 'current'
        || source === 'quoted'
        || (type === 'file' && (!hasInlineText || hasBinarySource || current.inputFile === true || current.input_file === true))
      );
      if (shouldPrepare) {
        try {
          const prepared = await deps.prepareChatAttachments(
            [{ ...current, __chatuiAgentSource: source }],
            { config: options.config, signal: options.signal, sessionId: options.sessionId },
          );
          if (!Array.isArray(prepared) || prepared.length !== 1) {
            throw new Error('附件准备结果不完整');
          }
          current = { ...current, ...(prepared[0] || {}) };
        } catch (error) {
          if (!(type === 'file' && hasInlineText && !hasBinarySource && !current.file)) throw error;
        }
      }
      const notes = [];
      const full = await materializeAttachment(current, source, index, options, deps, new Set(), notes);
      if (!full || (!full.data && !full.text)) {
        throw new Error(notes[0] || `${current.name || '附件'}内容不可用`);
      }
      cached = full.data
        ? {
            data: full.data,
            ...(full.mime ? { mime: full.mime } : {}),
            ...(full.width ? { width: full.width } : {}),
            ...(full.height ? { height: full.height } : {}),
          }
        : {
            text: full.text,
            ...(full.mime ? { mime: full.mime } : {}),
          };
      return { ...cached };
    };
  }

  function createDeferredResourceEntry(
    item,
    source,
    index,
    options,
    deps,
    usedIds,
    notes,
    contextInfo = {},
  ) {
    if (!item || typeof item !== 'object') return null;
    const type = isImageAttachment(item) ? 'image' : 'file';
    const name = attachmentName(item, type, index);
    const contextual = source === 'history' || source === 'context';
    if (!attachmentHasContent(item)) {
      if (item.unsupportedReason) notes.push(`${name}：${String(item.unsupportedReason).slice(0, 240)}`);
      if (type === 'image' && !contextual) {
        const error = new Error(item.unsupportedReason || '图片未成功读取，无法发送给模型，请重新上传图片后再试');
        error.code = 'AGENT_IMAGE_RESOURCE_INVALID';
        throw error;
      }
      return null;
    }
    let mime = '';
    if (type === 'image') {
      mime = metadataImageMime(item);
      if (!mime) {
        if (contextual) {
          notes.push(`${name}：图片格式无法识别`);
          return null;
        }
        const error = new Error('图片格式无法识别，请重新上传支持的图片后再试');
        error.code = 'AGENT_IMAGE_RESOURCE_INVALID';
        throw error;
      }
    } else {
      mime = normalizedMime(item, 'file');
    }
    const session = options.session || (options.state?.sessions || []).find(sessionItem => sessionItem?.id === options.sessionId) || {};
    const directHint = text(contextInfo.restoreKind || item.__chatuiRestoreKind)
      ? null
      : locateAttachmentContextHint(item, source, type, options, session);
    const restoreKind = text(contextInfo.restoreKind || item.__chatuiRestoreKind)
      || directHint?.restoreKind
      || 'direct';
    const context = contextInfo.context
      || item.__chatuiRestoreContext
      || directHint?.context
      || null;
    const contextMessageIndex = parseIndex(
      contextInfo.contextMessageIndex
      ?? item.__chatuiContextMessageIndex
      ?? directHint?.contextMessageIndex,
    );
    const contextItemIndex = parseIndex(
      contextInfo.contextItemIndex
      ?? item.__chatuiContextItemIndex
      ?? directHint?.contextItemIndex,
    );
    const historyAnchorIndex = parseIndex(contextInfo.anchorMessageIndex ?? item.__chatuiHistoryMessageIndex);
    const bytes = metadataByteSize(item);
    const textChars = type === 'file' && typeof item.text === 'string' && item.text.trim() ? item.text.length : 0;
    const dimensions = metadataDimensions(item);
    const sourceIndex = Number(item.sourceIndex ?? item.source_index);
    const referenceId = text(item.referenceId || item.reference_id);
    const id = resourceId(`${type === 'image' ? 'img' : 'file'}-${source}`, index, name, usedIds);
    const resource = {
      id,
      type,
      name,
      mime,
      source,
      ...(Number.isSafeInteger(sourceIndex) && sourceIndex > 0 ? { sourceIndex } : {}),
      ...(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(referenceId) ? { referenceId } : {}),
      deferred: true,
      ...(bytes > 0 && bytes <= 128 * 1024 * 1024 ? { bytes } : {}),
      ...(textChars > 0 && textChars <= 100000000 ? { textChars } : {}),
      ...(item.textTruncated === true ? { textTruncated: true } : {}),
      ...(dimensions.width ? { width: dimensions.width } : {}),
      ...(dimensions.height ? { height: dimensions.height } : {}),
    };
    const hint = {
      id: resource.id,
      source,
      restore: restoreKind,
      name,
      mime,
      ...(contextMessageIndex !== null ? { contextMessageIndex } : {}),
      ...(contextItemIndex !== null ? { itemIndex: contextItemIndex } : {}),
      ...(historyAnchorIndex !== null ? { messageIndex: historyAnchorIndex } : {}),
      ref: hintAttachmentRef(item, resource),
    };
    return {
      resource,
      hint,
      dedupeKey: attachmentDedupeKey(item, type),
      loader: createDeferredResourceLoader({
        item,
        source,
        index,
        options,
        deps,
        restoreKind,
        context,
        contextItemIndex,
      }),
    };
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

  function sessionMessages(session, state, sessionId = session?.id) {
    if (Array.isArray(session?.messages)) return session.messages;
    return state?.activeSessionId === sessionId && Array.isArray(state?.messages) ? state.messages : [];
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
    if (imageMessageIndex < 0 || imageMessageIndex >= cutoff) return -1;
    const origin = sourceMessages[imageMessageIndex];
    if (origin?.role === 'assistant' && (origin.replyToMessageId || origin.turnId)) {
      return sourceMessages.findIndex((message, index) => index < imageMessageIndex && message?.role === 'user'
        && (origin.replyToMessageId ? message.id === origin.replyToMessageId : message.turnId === origin.turnId));
    }
    if (sourceMessages[imageMessageIndex]?.role === 'user') return imageMessageIndex;
    for (let index = imageMessageIndex - 1; index >= 0; index -= 1) {
      if (sourceMessages[index]?.role === 'user') return index;
    }
    return -1;
  }

  async function collectHistoryAttachments(sessionId, options, deps, notes = []) {
    const state = deps.state || options.state || {};
    const session = (state.sessions || []).find(item => item?.id === sessionId) || options.session || {};
    const sourceMessages = sessionMessages(session, state, sessionId);
    const cutoff = resolveHistoryCutoff(sourceMessages, options);
    const candidates = [];
    const seen = new Set();
    const pushCandidate = (item, messageIndex, extra = {}) => {
      if (!item || typeof item !== 'object') return false;
      const index = parseIndex(messageIndex);
      if (index === null || index >= cutoff) return false;
      const type = isImageAttachment(item) ? 'image' : 'file';
      const key = attachmentDedupeKey(item, type);
      if (key && seen.has(key)) return false;
      if (key) seen.add(key);
      candidates.push({ ...item, ...extra, __chatuiHistoryMessageIndex: index });
      return true;
    };

    const minImageIndex = Math.max(0, cutoff - MAX_HISTORY_IMAGE_LOOKBACK);
    let imageCount = 0;
    const addImageGroup = (items, role, knownMessageIndex, context = null, contextMessageIndex = null) => {
      const entries = (Array.isArray(items) ? items : [])
        .map((item, itemIndex) => ({ item, itemIndex }))
        .filter(entry => entry.item && typeof entry.item === 'object' && isImageAttachment(entry.item));
      if (!entries.length) return;
      const anchor = role === 'user'
        ? knownMessageIndex
        : findUserMessageForImageMessage(sourceMessages, cutoff, knownMessageIndex);
      if (anchor < 0 || anchor < minImageIndex) return;
      const groupReferenceId = text(context?.referenceId || context?.selectedReferenceId);
      for (const { item, itemIndex } of entries) {
        if (imageCount >= MAX_HISTORY_IMAGE_RESOURCES) break;
        const sourceIndex = Number(item.sourceIndex ?? item.source_index);
        const referenceId = text(item.referenceId || item.reference_id || groupReferenceId);
        const added = pushCandidate(item, anchor, {
          ...(Number.isSafeInteger(sourceIndex) && sourceIndex > 0 ? { sourceIndex } : {}),
          ...(referenceId && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(referenceId) ? { referenceId } : {}),
          __chatuiRestoreKind: context ? 'imageContext' : 'direct',
          ...(context ? { __chatuiRestoreContext: context } : {}),
          ...(parseIndex(contextMessageIndex) !== null ? { __chatuiContextMessageIndex: parseIndex(contextMessageIndex) } : {}),
          __chatuiContextItemIndex: itemIndex,
        });
        if (added) imageCount += 1;
      }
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
      addImageGroup(
        generatedContext.context.attachments,
        'assistant',
        generatedContext.index,
        generatedContext.context,
        generatedContext.index,
      );
    }
    if (uploadedContext) {
      addImageGroup(
        uploadedContext.context.attachments,
        'user',
        uploadedContext.index,
        uploadedContext.context,
        uploadedContext.index,
      );
    } else if (typeof deps.getLatestUploadedImageContext === 'function') {
      try {
        const context = parseHistoryContext(deps.getLatestUploadedImageContext(sessionId));
        if (context?.attachments?.length) {
          const anchor = findImageContextMessageIndex(sourceMessages, cutoff, context, session);
          if (anchor >= minImageIndex && anchor < cutoff) {
            addImageGroup(context.attachments, 'user', anchor, context, null);
          }
        }
      } catch (error) {
        notes.push(`最近上传图片上下文读取失败：${String(error?.message || '浏览器存储不可用').slice(0, 160)}`);
      }
    }

    const restoreUserAttachments = deps.restoreUserAttachmentsFromContext || root?.restoreUserAttachmentsFromContext;
    const minFileIndex = Math.max(0, cutoff - MAX_HISTORY_FILE_LOOKBACK);
    let fileCount = 0;
    for (let index = cutoff - 1; index >= minFileIndex && fileCount < MAX_HISTORY_FILE_RESOURCES; index -= 1) {
      const message = sourceMessages[index];
      if (!message || message.role !== 'user' || !message.attachmentContext) continue;
      const context = parseHistoryContext(message.attachmentContext);
      const attachments = Array.isArray(context?.attachments) ? context.attachments : [];
      for (let itemIndex = 0; itemIndex < attachments.length && fileCount < MAX_HISTORY_FILE_RESOURCES; itemIndex += 1) {
        const item = attachments[itemIndex];
        if (!item || typeof item !== 'object' || isImageAttachment(item)) continue;
        if (!attachmentHasContent(item) && typeof restoreUserAttachments !== 'function') continue;
        const added = pushCandidate(item, index, {
          __chatuiRestoreKind: 'attachmentContext',
          __chatuiRestoreContext: context,
          __chatuiContextMessageIndex: index,
          __chatuiContextItemIndex: itemIndex,
        });
        if (added) fileCount += 1;
      }
    }
    return candidates;
  }

  function collectQuotedResourceCandidates(options = {}, session = {}) {
    const result = [];
    const seen = new Set();
    const messages = sessionMessages(session, options.state, options.sessionId);
    const quotedMessage = options.quotedMessage && typeof options.quotedMessage === 'object'
      ? options.quotedMessage
      : null;
    const quotedIndex = findSessionMessageIndex(messages, quotedMessage);
    const push = (item, info = {}) => {
      if (!item || typeof item !== 'object') return false;
      const type = isImageAttachment(item) ? 'image' : 'file';
      const key = attachmentDedupeKey(item, type);
      if (seen.has(key)) return false;
      seen.add(key);
      result.push({
        ...item,
        ...(info.restoreKind ? { __chatuiRestoreKind: info.restoreKind } : {}),
        ...(info.context ? { __chatuiRestoreContext: info.context } : {}),
        ...(parseIndex(info.contextMessageIndex) !== null ? { __chatuiContextMessageIndex: parseIndex(info.contextMessageIndex) } : {}),
        ...(parseIndex(info.contextItemIndex) !== null ? { __chatuiContextItemIndex: parseIndex(info.contextItemIndex) } : {}),
      });
      return true;
    };
    const addImageContext = (raw, restoreKind, contextMessageIndex = null) => {
      const context = parseHistoryContext(raw);
      const attachments = Array.isArray(context?.attachments) ? context.attachments : [];
      for (let itemIndex = 0; itemIndex < attachments.length; itemIndex += 1) {
        const item = attachments[itemIndex];
        if (!item || typeof item !== 'object' || !isImageAttachment(item)) continue;
        push(item, { restoreKind, context, contextMessageIndex, contextItemIndex: itemIndex });
      }
    };

    if (quotedMessage?.imageContext) {
      addImageContext(quotedMessage.imageContext, 'imageContext', quotedIndex >= 0 ? quotedIndex : null);
    }
    if (options.quotedImageContext) {
      addImageContext(options.quotedImageContext, 'quotedImageContext', null);
    }
    const attachmentContext = parseHistoryContext(quotedMessage?.attachmentContext);
    const attachmentEntries = Array.isArray(attachmentContext?.attachments) ? attachmentContext.attachments : [];
    for (let itemIndex = 0; itemIndex < attachmentEntries.length; itemIndex += 1) {
      const item = attachmentEntries[itemIndex];
      if (!item || typeof item !== 'object') continue;
      push(item, {
        restoreKind: 'attachmentContext',
        context: attachmentContext,
        contextMessageIndex: quotedIndex >= 0 ? quotedIndex : null,
        contextItemIndex: itemIndex,
      });
    }
    for (const item of mergeAttachmentLists(options.quotedAttachments || [], options.quotedImageAttachments || [])) {
      push(item);
    }
    return result;
  }

  async function buildAgentResources(options = {}, deps = {}) {
    const usedIds = new Set();
    const seenKeys = new Set();
    const notes = [];
    const resources = [];
    const loaders = new Map();
    const hints = [];
    const historyAnchors = [];
    const pushEntry = entry => {
      if (!entry) return false;
      if (seenKeys.has(entry.dedupeKey)) return false;
      seenKeys.add(entry.dedupeKey);
      resources.push(entry.resource);
      loaders.set(entry.resource.id, entry.loader);
      hints.push(entry.hint);
      return true;
    };
    const addList = (list, source) => {
      const sourceList = Array.isArray(list) ? list : [];
      for (let index = 0; index < sourceList.length; index += 1) {
        const entry = createDeferredResourceEntry(
          sourceList[index],
          source,
          index + 1,
          options,
          deps,
          usedIds,
          notes,
        );
        if (entry) pushEntry(entry);
      }
    };

    const state = deps.state || options.state || {};
    const session = (state.sessions || []).find(item => item?.id === options.sessionId) || options.session || {};

    addList(options.currentAttachments || options.attachments || [], 'current');
    if (resources.length > MAX_AGENT_RESOURCES) {
      const error = new Error(`本轮附件过多，最多支持 ${MAX_AGENT_RESOURCES} 个资源，请减少附件后重试`);
      error.code = 'AGENT_RESOURCES_LIMIT';
      throw error;
    }

    addList(collectQuotedResourceCandidates(options, session), 'quoted');
    if (resources.length > MAX_AGENT_RESOURCES) {
      const error = new Error(`本轮附件过多，最多支持 ${MAX_AGENT_RESOURCES} 个资源，请减少附件后重试`);
      error.code = 'AGENT_RESOURCES_LIMIT';
      throw error;
    }

    if (options.includeHistory !== false && resources.length < MAX_AGENT_RESOURCES) {
      const historyCandidates = await collectHistoryAttachments(options.sessionId, options, deps, notes);
      for (let index = 0; index < historyCandidates.length && resources.length < MAX_AGENT_RESOURCES; index += 1) {
        const entry = createDeferredResourceEntry(
          historyCandidates[index],
          'history',
          index + 1,
          options,
          deps,
          usedIds,
          notes,
        );
        if (!entry || !pushEntry(entry)) continue;
        const anchorIndex = parseIndex(entry.hint?.messageIndex);
        if (anchorIndex !== null) {
          historyAnchors.push({ resourceId: entry.resource.id, sourceMessageIndex: anchorIndex });
        }
      }
    }
    return {
      resources: resources.slice(0, MAX_AGENT_RESOURCES),
      attachmentNotes: notes.slice(0, 12),
      historyAnchors,
      loaders,
      hints,
    };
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

  function normalizeAgentFollowUpSuggestions(value) {
    return typeof contract.normalizeFollowUpSuggestions === 'function'
      ? contract.normalizeFollowUpSuggestions(value)
      : [];
  }

  function applyAgentFollowUpSuggestions(node, value) {
    const suggestions = normalizeAgentFollowUpSuggestions(value);
    if (!node) return suggestions;
    if (suggestions.length) {
      node.__chatuiFollowUpSuggestions = suggestions.slice();
      if (node.dataset) node.dataset.followUpSuggestions = JSON.stringify(suggestions);
    } else {
      delete node.__chatuiFollowUpSuggestions;
      if (node.dataset) delete node.dataset.followUpSuggestions;
    }
    return suggestions;
  }

  function mergeAgentReasoning(streamedValue, finalValue) {
    const streamed = cleanAgentText(streamedValue);
    const final = cleanAgentText(finalValue);
    if (!streamed) return final;
    if (!final) return streamed;
    const streamedComparable = streamed.replace(/\s+/g, ' ');
    const finalComparable = final.replace(/\s+/g, ' ');
    if (streamedComparable.includes(finalComparable)) return streamed;
    if (finalComparable.includes(streamedComparable)) return final;
    return `${streamed}\n${final}`;
  }

  function isInterruptedAssistantStatus(value = '') {
    if (typeof contract.isInterruptedTurnStatus === 'function' && contract.isInterruptedTurnStatus(value)) return true;
    const status = text(value);
    return status === '用户停止'
      || status === '任务已停止，请重新发送或继续新任务'
      || /^任务已停止…?[\s\S]*?(?:已等待\s*\d+\s*秒…?)?$/.test(status);
  }
  function buildAgentMessages(options = {}, deps = {}) {
    const session = options.session || {};
    const sourceMessages = sessionMessages(session, options.state, options.sessionId);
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
      // Canonical image messages keep only a completion marker in rawText; the
      // real assistant reply lives in agentText and must remain visible to later turns.
      if (message.role === 'assistant' && message.agentText
        && (message.imageContext || /^\[图片(?:生成|编辑|修改)完成\]/.test(content))) {
        content = cleanAgentText(message.agentText) || content;
      }
      if (message.role === 'assistant' && (!content || isStatusText(content) || isInterruptedAssistantStatus(content))) continue;
      if (message.role === 'user' && !content) content = '已发送附件';
      if (!content) continue;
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

    const historyMessages = [];
    const historySourceIndexes = [];
    const protectedHistoryIndexes = [];
    for (const message of mapped) {
      const resourceIds = message.role === 'user' ? (anchorsByMessage.get(message.sourceIndex) || []) : [];
      const historyIndex = historyMessages.length;
      if (!resourceIds.length) {
        historyMessages.push({ role: message.role, content: message.content });
      } else {
        const markers = resourceIds.map(resourceId => {
          const marker = typeof contract.createHistoryResourceMarker === 'function'
            ? contract.createHistoryResourceMarker(resourceId)
            : `[[chatui-history-resource:${resourceId}]]`;
          return marker ? { type: 'input_text', text: marker } : null;
        }).filter(Boolean);
        historyMessages.push({
          role: message.role,
          content: [{ type: 'input_text', text: message.content }, ...markers],
        });
        if (markers.length) protectedHistoryIndexes.push(historyIndex);
      }
      historySourceIndexes.push(message.sourceIndex);
      if (message.role === 'user' && message.interrupted) {
        if (resourceIds.length) protectedHistoryIndexes.push(historyMessages.length);
        historyMessages.push({ role: 'assistant', content: INTERRUPTED_TURN_NOTICE });
        historySourceIndexes.push(message.sourceIndex);
      }
    }

    const prompt = cleanAgentText(options.promptText ?? options.rawPromptText ?? '');
    const quoteText = cleanAgentText(extractMessageText(options.quotedMessage || {}));
    const quoteSection = quoteText
      ? `引用消息：\n> ${quoteText.replace(/\n/g, '\n> ')}`
      : '';
    const notes = (Array.isArray(options.attachmentNotes) ? options.attachmentNotes : [])
      .map(text).filter(Boolean);
    const notesSection = notes.length
      ? `附件说明：\n${notes.map(note => `- ${note}`).join('\n')}`
      : '';
    let current = [prompt, quoteSection, notesSection].filter(Boolean).join('\n\n');
    if (!current) current = '请分析本轮附件。';

    const config = options.config || {};
    const contextConfig = config.context || {};
    const contextWindowTokens = contextBudget.normalizeContextWindowTokens(
      contextConfig.windowTokens ?? config.contextWindowTokens,
    );
    const inputBudgetTokens = contextBudget.inputBudgetForContextWindow(contextWindowTokens);
    const summarizeOmitted = contextConfig.summarizeOmitted === true;
    const summaryMinTokens = Math.max(1, Number(contextBudget.SUMMARY_MIN_TOKENS) || 64);
    const summaryMaxTokens = Math.max(summaryMinTokens, Number(contextBudget.SUMMARY_MAX_TOKENS) || 2048);
    const summaryMinReserve = summaryMinTokens + 32;
    const historyMessageLimit = Math.max(1, MAX_AGENT_MESSAGES - (summarizeOmitted ? 1 : 0));
    const systemPrompt = cleanAgentText(
      session?.hasSystemPromptOverride ? session?.systemPrompt : (config.systemPrompt || ''),
    );
    const systemOffset = systemPrompt ? 1 : 0;
    const runBudget = (content, budgetTokens = inputBudgetTokens) => {
      const candidates = [];
      if (systemPrompt) candidates.push({ role: 'system', content: systemPrompt });
      candidates.push(...historyMessages.map(message => ({ role: message.role, content: message.content })));
      candidates.push({ role: 'user', content });
      const result = contextBudget.applyContextBudget(candidates, {
        contextWindowTokens,
        inputBudgetTokens: budgetTokens,
        maxMessages: historyMessageLimit,
        protectedMessageIndexes: protectedHistoryIndexes.map(index => index + systemOffset),
        summarizeOmitted: false,
      });
      if (result.requiredOverflow) throw contextBudget.requiredContentOverflowError(result);
      return result;
    };

    let result = runBudget(current);
    const retainedSources = budgetResult => {
      const retained = new Set(budgetResult.retainedMessageIndexes);
      const sourceIndexes = new Set();
      for (let index = 0; index < historySourceIndexes.length; index += 1) {
        if (retained.has(systemOffset + index)) sourceIndexes.add(historySourceIndexes[index]);
      }
      return sourceIndexes;
    };

    if (prompt && !quoteText && typeof contextRecall.buildHistoricalReferenceContext === 'function') {
      const baseRequiredTokens = (systemPrompt ? contextBudget.estimateMessageTokens({ role: 'system', content: systemPrompt }) : 0)
        + contextBudget.estimateMessageTokens({ role: 'user', content: current });
      const spare = Math.max(0, inputBudgetTokens - baseRequiredTokens - 48);
      const referenceLimit = Math.min(
        Math.max(1, Number(contextRecall.DEFAULT_REFERENCE_MAX_CHARS) || 3200),
        Math.max(80, Math.floor(Math.min(inputBudgetTokens * 0.45, spare))),
      );
      const referenceContext = contextRecall.buildHistoricalReferenceContext({
        messages: mapped,
        prompt,
        recentSourceIndexes: [...retainedSources(result)],
        maxChars: referenceLimit,
      });
      if (referenceContext) {
        current = `${current}\n\n${referenceContext}`;
        result = runBudget(current);
      }
    }

    let retainedSourceIndexes = retainedSources(result);
    let omittedHistory = mapped.filter(message => !retainedSourceIndexes.has(message.sourceIndex));
    if (summarizeOmitted
      && omittedHistory.length
      && inputBudgetTokens - result.finalEstimatedTokens - 8 < summaryMinTokens
      && inputBudgetTokens > summaryMinReserve) {
      try {
        // Reserve the minimum summary slot only after history has actually
        // overflowed. The budget removes the oldest retained group first, so
        // the newest complete turns remain intact.
        const compacted = runBudget(current, inputBudgetTokens - summaryMinReserve);
        result = compacted;
        retainedSourceIndexes = retainedSources(result);
        omittedHistory = mapped.filter(message => !retainedSourceIndexes.has(message.sourceIndex));
      } catch (error) {
        if (error?.code !== 'CONTEXT_REQUIRED_CONTENT_TOO_LARGE') throw error;
      }
    }
    let finalMessages = result.messages;
    if (summarizeOmitted && omittedHistory.length && typeof contextRecall.buildStructuredHistorySummary === 'function') {
      const remainingForSummary = inputBudgetTokens - result.finalEstimatedTokens;
      const summaryTextLimit = Math.min(
        summaryMaxTokens,
        Math.max(summaryMinTokens, Math.floor(inputBudgetTokens * 0.25)),
        remainingForSummary - 8,
      );
      if (summaryTextLimit >= summaryMinTokens) {
        const summaryText = contextRecall.buildStructuredHistorySummary(omittedHistory, {
          maxChars: Math.max(256, summaryTextLimit),
        });
        const summaryContent = contextBudget.truncateTextToTokens(summaryText, summaryTextLimit, '');
        if (summaryContent) {
          const summaryMessage = { role: 'system', content: summaryContent };
          const summaryCost = contextBudget.estimateMessagesTokens([summaryMessage]);
          if (result.finalEstimatedTokens + summaryCost <= inputBudgetTokens
            && finalMessages.length < MAX_AGENT_MESSAGES) {
            let insertAt = 0;
            while (insertAt < finalMessages.length && finalMessages[insertAt].role === 'system') insertAt += 1;
            finalMessages = [
              ...finalMessages.slice(0, insertAt),
              summaryMessage,
              ...finalMessages.slice(insertAt),
            ];
          }
        }
      }
    }
    return finalMessages;
  }
  function resolveMode(options = {}, deps = {}) {
    const state = deps.state || options.state || {};
    if ((options.autoMode ?? state.autoMode) !== false) return 'auto';
    const mode = text(options.mode || state.mode);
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
    if (options.quotedMessage?.sessionId && options.quotedMessage.sessionId !== sessionId) {
      throw new Error('引用不属于当前会话，请重新选择。');
    }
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
      ? deps.captureReasoningRequestSettings(session, state, { target: 'agent' })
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
    return {
      request: normalized,
      config,
      session,
      chatModel,
      agentModel,
      imageModel,
      resources: resources.resources,
      resourceLoaders: resources.loaders || new Map(),
      resourceHints: Array.isArray(resources.hints) ? resources.hints : [],
      messages,
    };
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
    const getAgentJob = deps.getAgentJob || agentService.getAgentJob;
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

    function publishAcceptedAgentJobId(context = {}, targetNode = null) {
      if (!context || context.handoffAccepted !== true || !context.jobId) return false;
      if (context.liveItem && context.liveItem.jobId !== context.jobId) context.liveItem.jobId = context.jobId;
      const node = targetNode || resolveNode(context);
      if (node?.dataset && node.dataset.jobId !== context.jobId) node.dataset.jobId = context.jobId;
      return true;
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

    function stopTraceDurationTicker(context) {
      if (!context || context.traceDurationTimer === null || context.traceDurationTimer === undefined) return;
      try { clearTimeoutRef(context.traceDurationTimer); } catch {}
      context.traceDurationTimer = null;
    }

    function hasRunningTraceDuration(context) {
      const trace = context?.lastTrace;
      if (!trace || trace.status !== 'running') return false;
      return (Array.isArray(trace.steps) ? trace.steps : []).some(step => {
        const startedAt = Number(step?.startedAt);
        return Number.isFinite(startedAt) && startedAt >= 0;
      });
    }

    function updateRenderedTraceDurations(context) {
      const node = resolveNode(context);
      if (!node) return false;
      const updater = typeof deps.updateIntentReasoningDurations === 'function'
        ? deps.updateIntentReasoningDurations
        : formattingFallback.updateIntentReasoningDurations;
      if (typeof updater !== 'function') return false;
      try { return updater(node, Date.now()) === true; } catch { return false; }
    }

    function syncTraceDurationTicker(context) {
      if (!context) return;
      if (!hasRunningTraceDuration(context)) {
        stopTraceDurationTicker(context);
        return;
      }
      updateRenderedTraceDurations(context);
      if (context.traceDurationTimer !== null && context.traceDurationTimer !== undefined) return;
      const tick = () => {
        context.traceDurationTimer = null;
        if (!hasRunningTraceDuration(context)) return;
        updateRenderedTraceDurations(context);
        if (!hasRunningTraceDuration(context)) return;
        context.traceDurationTimer = setTimeoutRef(tick, TRACE_DURATION_TICK_MS);
      };
      context.traceDurationTimer = setTimeoutRef(tick, TRACE_DURATION_TICK_MS);
    }

    function removeLiveAgentTrace(context) {
      stopTraceDurationTicker(context);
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
      const clearPendingStatus = typeof deps.clearPendingStatusTextNodes === 'function'
        ? deps.clearPendingStatusTextNodes
        : formattingFallback.clearPendingStatusTextNodes || root?.ChatUIAppFormatting?.clearPendingStatusTextNodes;
      const hasCommittedOutput = context?.answerStarted === true || Boolean(String(context?.lastContent || '').trim());
      if (content && !hasCommittedOutput && typeof clearPendingStatus === 'function') {
        try {
          clearPendingStatus(content, {
            matcher: deps.isChatStatusText || formattingFallback.isChatStatusText,
          });
        } catch {}
      }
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
        const progress = host.querySelector?.('[data-intent-progress-text]');
        formattingFallback.updateTracePreviewText(progress, progressText);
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
            block.hidden = !value;
            formattingFallback.updateTracePreviewText(textNode, value);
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
        const active = doc.activeElement;
        const focusedKey = active && host.contains?.(active)
          ? active.closest?.('[data-trace-preview]')?.dataset.tracePreview : '';
        host.innerHTML = traceToHtml(trace, deps, { variant: 'tool', imageProgress });
        const nextDetails = host.querySelector?.('details');
        if (nextDetails && wasOpen !== null) nextDetails.open = wasOpen;
        if (host.dataset) {
          host.dataset.traceSignature = signature;
          host.dataset.traceStructureSignature = structureSignature;
        }
        scrollTraceToCurrent();
        if (focusedKey) {
          const panel = [...host.querySelectorAll('[data-trace-preview]')]
            .find(item => item.dataset.tracePreview === focusedKey);
          const target = active.tagName === 'BUTTON' ? panel?.querySelector('button') : panel?.firstElementChild;
          target?.focus({ preventScroll: true });
        }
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
        publishAcceptedAgentJobId(context);
      }
      const current = resolveNode(context);
      if (!current) return false;
      publishAcceptedAgentJobId(context, current);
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
        publishAcceptedAgentJobId(context);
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
        syncTraceDurationTicker(context);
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
          syncTraceDurationTicker(context);
          publishAcceptedAgentJobId(context, node);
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
            publishAcceptedAgentJobId(context);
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
      syncTraceDurationTicker(context);
      const current = resolveNode(context);
      publishAcceptedAgentJobId(context, current);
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
        publishAcceptedAgentJobId(context);
      }
      const node = resolveNode(context);
      if (!node) return;
      if (node.dataset) node.dataset.outputStarted = '1';
      removeInitialWaitingSurface(context);
    }

    function updateLiveReasoning(reasoning, context, options = {}) {
      const value = String(reasoning || '');
      if (!context || !value) return false;
      const done = options.done === true;
      context.lastReasoning = value;
      context.reasoningDone = done;
      if (!context.reasoningStarted) markReasoningStarted(context);
      if (context.liveItem) {
        context.liveItem.reasoningText = value;
        context.liveItem.agentReasoningDone = done;
        context.liveItem.keepReasoning = true;
      }
      if (typeof deps.updateReasoning !== 'function') return false;
      const node = resolveNode(context);
      if (!node) return false;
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
      return true;
    }

    function completeLiveReasoning(context) {
      if (!context?.lastReasoning || context.reasoningDone) return false;
      return updateLiveReasoning(context.lastReasoning, context, { done: true });
    }

    function syncReasoningPhase(reasoning, context, status) {
      if (!reasoning && !context.lastReasoning) return;
      // Tool progress is not final thinking. Keep the phase live until the
      // answer starts or the job reaches a terminal state.
      const phaseEnded = context.answerStarted || status === 'done' || status === 'error';
      if (reasoning) {
        const done = phaseEnded || (context.reasoningDone && reasoning === context.lastReasoning);
        updateLiveReasoning(reasoning, context, { done });
      } else if (phaseEnded) {
        completeLiveReasoning(context);
      }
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
        publishAcceptedAgentJobId(context, node);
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
      handleResourceRequest(job, context);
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
      syncReasoningPhase(reasoning, context, job.status);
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
      const pollJob = typeof getAgentJob === 'function'
        ? () => getAgentJob({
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
      if (pollJob) {
        const finalJob = await pollJob();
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

    function followUpAssistantText(message = {}) {
      if (message?.agentText !== undefined && message?.agentText !== null && String(message.agentText).trim()) {
        return cleanAgentText(message.agentText);
      }
      if (typeof message?.content === 'string') return cleanAgentText(message.content);
      return cleanAgentText(extractMessageText(message));
    }

    function followUpTargetMessage(message, target = {}) {
      if (!message || message.role !== 'assistant') return false;
      const messageId = text(message.id || message.messageId);
      const turnId = text(message.turnId || message.turn_id);
      let matched = false;
      if (target.messageId && messageId) {
        if (messageId !== target.messageId) return false;
        matched = true;
      }
      if (!matched && target.turnId && turnId) {
        if (turnId !== target.turnId) return false;
        matched = true;
      }
      if (!matched && target.responseIndex !== null && target.responseIndex !== undefined) {
        if (String(message.responseIndex ?? '') !== String(target.responseIndex)) return false;
        matched = true;
      }
      if (!matched) return false;
      const expected = cleanAgentText(target.finalText || '');
      return !expected || followUpAssistantText(message) === expected;
    }

    function followUpNodeMatches(node, target = {}) {
      if (!node || node.isConnected === false) return false;
      const dataset = node.dataset || {};
      if (dataset.sessionId && dataset.sessionId !== target.sessionId) return false;
      if (target.messageId && dataset.messageId && dataset.messageId !== target.messageId) return false;
      if (target.turnId && dataset.turnId && dataset.turnId !== target.turnId) return false;
      if (target.responseIndex !== null && target.responseIndex !== undefined
        && dataset.responseIndex !== undefined && dataset.responseIndex !== ''
        && String(dataset.responseIndex) !== String(target.responseIndex)) return false;
      return true;
    }

    function findFollowUpTargetNode(target = {}) {
      if (!target.sessionId || state.activeSessionId !== target.sessionId) return null;
      if (followUpNodeMatches(target.node, target)) return target.node;
      const byDisplay = target.displayItemId && typeof deps.findMessageNodeByDisplayItem === 'function'
        ? deps.findMessageNodeByDisplayItem({
            id: target.displayItemId,
            role: 'assistant',
            responseIndex: target.responseIndex ?? '',
            messageId: target.messageId || '',
          })
        : null;
      if (followUpNodeMatches(byDisplay, target)) return byDisplay;
      const documentRef = deps.document || root?.document;
      const container = documentRef?.getElementById?.('messages')
        || documentRef?.querySelector?.('#messages');
      const nodes = Array.from(container?.querySelectorAll?.('.message.assistant') || []);
      for (const node of nodes) {
        if (!followUpNodeMatches(node, target)) continue;
        const dataset = node.dataset || {};
        if (target.messageId && dataset.messageId === target.messageId) return node;
        if (target.turnId && dataset.turnId === target.turnId) return node;
        if (target.responseIndex !== null && target.responseIndex !== undefined
          && dataset.responseIndex !== undefined && dataset.responseIndex !== ''
          && String(dataset.responseIndex) === String(target.responseIndex)) return node;
      }
      return null;
    }

    function followUpSettings(context = {}, session = {}) {
      const prepared = context.prepared && typeof context.prepared === 'object' ? context.prepared : {};
      const config = prepared.config && typeof prepared.config === 'object'
        ? prepared.config
        : (typeof deps.getConfig === 'function' ? (deps.getConfig() || {}) : {});
      const preparedModel = prepared.request?.model || {};
      let model = text(preparedModel.agent || preparedModel.chat);
      if (!model) {
        const sessionId = session?.id || context.sessionId || state.activeSessionId;
        model = text(
          (typeof sessionConfig.getEffectiveAgentModel === 'function'
            ? sessionConfig.getEffectiveAgentModel({ session, config, models: state.models })
            : '')
          || config.agentModel
          || (typeof deps.getSessionChatModel === 'function' ? deps.getSessionChatModel(sessionId, config) : '')
          || session?.chatModel
          || config.chatModel,
        );
      }
      const preparedOptions = prepared.request?.options;
      let reasoningEnabled = false;
      let reasoningEffort = 'none';
      if (preparedOptions && typeof preparedOptions.reasoningEnabled === 'boolean') {
        reasoningEnabled = preparedOptions.reasoningEnabled;
        reasoningEffort = reasoningEnabled ? text(preparedOptions.reasoningEffort) : 'none';
      } else if (typeof deps.captureReasoningRequestSettings === 'function') {
        const reasoning = deps.captureReasoningRequestSettings(session, state, { target: 'agent' });
        reasoningEnabled = reasoning?.enabled === true;
        reasoningEffort = reasoningEnabled ? text(reasoning?.effort) : 'none';
      }
      return { config, model, reasoningEnabled, reasoningEffort };
    }

    async function applyAgentFollowUpSuggestionsToTarget(target, suggestions) {
      if (!target?.sessionId) return false;
      const session = getSession(target.sessionId);
      if (!session) return false;
      const source = Array.isArray(session.messages) ? session.messages : [];
      const current = source.find(message => followUpTargetMessage(message, target));
      if (!current) return false;
      const updated = { ...current, followUpSuggestions: suggestions.slice() };
      if (typeof deps.saveSessionMessages === 'function') {
        await deps.saveSessionMessages(
          target.sessionId,
          source.map(message => message === current ? updated : { ...message }),
        );
      } else {
        const next = source.map(message => message === current ? updated : message);
        session.messages = next;
        if (state.activeSessionId === target.sessionId) state.messages = next.map(item => ({ ...item }));
      }
      const node = findFollowUpTargetNode(target);
      if (node) applyAgentFollowUpSuggestions(node, suggestions);
      return true;
    }

    function queueAgentFollowUpGeneration({
      context,
      finalJob,
      session,
      finalText,
      assistantMessage,
      assistantIndex,
      messages,
      node,
      options = {},
    }) {
      try {
        if (options.followUpSuggestions === false || options.ok === false) return;
        if (finalJob?.status !== 'done') return;
        const expectedText = cleanAgentText(finalText);
        if (!expectedText) return;
        const generator = typeof deps.generateFollowUpSuggestions === 'function'
          ? deps.generateFollowUpSuggestions
          : agentService.generateFollowUpSuggestions;
        if (typeof generator !== 'function') return;
        const settings = followUpSettings(context, session);
        if (!settings.model || !text(settings.config?.baseUrl)) return;
        const conversation = (Array.isArray(messages) ? messages : [])
          .slice(0, Math.max(0, Number(assistantIndex) || 0))
          .filter(message => message && (message.role === 'user' || message.role === 'assistant'))
          .map(message => ({ role: message.role, content: message.content }));
        if (!conversation.length) return;
        const target = {
          sessionId: context.sessionId,
          messageId: text(assistantMessage?.id || assistantMessage?.messageId),
          turnId: text(assistantMessage?.turnId),
          replyToMessageId: text(assistantMessage?.replyToMessageId),
          responseIndex: assistantIndex,
          displayItemId: text(context.liveItem?.id || assistantMessage?.displayItemId),
          finalText: expectedText,
          node,
        };
        const payload = {
          config: settings.config,
          headers: settings.config?.headers && typeof settings.config.headers === 'object'
            ? settings.config.headers
            : {},
          model: settings.model,
          messages: conversation,
          finalText: expectedText,
          reasoningEnabled: settings.reasoningEnabled,
          reasoningEffort: settings.reasoningEffort,
        };
        void (async () => {
          try {
            const generated = await generator({
              ...payload,
              fetchImpl: context.fetchImpl,
              parseResponseJson: deps.parseResponseJson,
              normalizeError: deps.normalizeError,
            });
            const suggestions = normalizeAgentFollowUpSuggestions(generated);
            if (!suggestions.length) return;
            await applyAgentFollowUpSuggestionsToTarget(target, suggestions);
          } catch {}
        })();
      } catch {}
    }

    async function finalizeSuccess(finalJob, context, options = {}) {
      const finalMessage = finalJob?.data?.choices?.[0]?.message || {};
      const finalText = cleanAgentText(options.finalText !== undefined ? options.finalText : finalMessage.content || '');
      const streamedReasoning = cleanAgentText(context.lastReasoning || context.liveItem?.reasoningText || '');
      const resolvedFinalReasoning = cleanAgentText(options.finalReasoning !== undefined
        ? options.finalReasoning
        : (finalMessage.reasoning_content || finalMessage.reasoning || ''));
      const finalReasoning = mergeAgentReasoning(streamedReasoning, resolvedFinalReasoning);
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
      delete assistantMessage.followUpSuggestions;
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
          if (!context.reasoningDone || finalReasoning !== context.lastReasoning) {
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
          }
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
        applyAgentFollowUpSuggestions(node, []);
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
      queueAgentFollowUpGeneration({
        context,
        finalJob,
        session,
        finalText,
        assistantMessage,
        assistantIndex,
        messages: completionMessages,
        node,
        options,
      });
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

    async function recoverLostJobImages(context = {}, { failed = false } = {}) {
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

      if (expected.length) {
        images = [];
        for (const artifact of expected) {
          const match = byArtifactId.get(text(artifact?.id));
          if (match) images.push(match);
        }
        if (!images.length) return null;
        complete = images.length === expected.length;
        artifacts = complete
          ? expected
          : images.map(image => expected.find(artifact => text(artifact?.id) === text(image.artifactId)) || imageArtifactFromDelivery(image)).filter(Boolean);
      } else {
        artifacts = delivered.map(imageArtifactFromDelivery).filter(Boolean);
        complete = artifacts.length === delivered.length;
        images = delivered;
      }
      if (!artifacts.length) return null;

      // The artifact list contains ready images, not all the tasks still in flight.
      const declared = (context.lastTrace?.steps || []).filter(step => step.capability === 'image')
        .map(step => imageTraceStepCounts(step).requestedTotal);
      const total = Math.min(MAX_AGENT_IMAGE_TASK, Math.max(expected.length, images.length, ...declared));
      complete = complete && !failed && images.length === total;
      const partialNotice = complete ? '' : images.length < total
        ? `已生成 ${images.length}/${total} 张图片，任务中断；未完成的图片请重新发送。`
        : `已保留 ${images.length} 张图片，后续任务未完成。`;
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

    function normalizeResourceHints(value) {
      const hints = [];
      for (const raw of Array.isArray(value) ? value : []) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const id = text(raw.id);
        if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id)) continue;
        if (hints.some(hint => hint.id === id)) continue;
        const source = ['current', 'quoted', 'history', 'context'].includes(text(raw.source))
          ? text(raw.source)
          : 'history';
        const restore = text(raw.restore) || 'direct';
        const contextMessageIndex = parseIndex(raw.contextMessageIndex);
        const itemIndex = parseIndex(raw.itemIndex);
        const messageIndex = parseIndex(raw.messageIndex);
        const name = text(raw.name).slice(0, 240);
        const mime = text(raw.mime).slice(0, 128);
        const ref = raw.ref && typeof raw.ref === 'object' && !Array.isArray(raw.ref) ? {} : null;
        if (ref) {
          const refId = text(raw.ref.id);
          const refName = text(raw.ref.name).slice(0, 240);
          const refType = text(raw.ref.type).slice(0, 128);
          const refSrc = text(raw.ref.src);
          const refReferenceId = text(raw.ref.referenceId);
          const size = Number(raw.ref.size);
          const sourceIndex = Number(raw.ref.sourceIndex);
          if (refId) ref.id = refId.slice(0, 160);
          if (refName) ref.name = refName;
          if (refType) ref.type = refType;
          if (refSrc && !/^(?:data:|blob:)/i.test(refSrc)) ref.src = refSrc.slice(0, 2048);
          if (refReferenceId && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(refReferenceId)) ref.referenceId = refReferenceId;
          if (Number.isFinite(size) && size > 0) ref.size = Math.round(size);
          if (Number.isSafeInteger(sourceIndex) && sourceIndex > 0) ref.sourceIndex = sourceIndex;
          if (raw.ref.inputFile === true) ref.inputFile = true;
        }
        hints.push({
          id,
          source,
          restore,
          ...(contextMessageIndex !== null ? { contextMessageIndex } : {}),
          ...(itemIndex !== null ? { itemIndex } : {}),
          ...(messageIndex !== null ? { messageIndex } : {}),
          ...(name ? { name } : {}),
          ...(mime ? { mime } : {}),
          ...(ref && Object.keys(ref).length ? { ref } : {}),
        });
        if (hints.length >= MAX_AGENT_RESOURCES) break;
      }
      return hints;
    }

    function createLoadersFromResourceHints(hints, { session = {}, signal = null, config = {}, sessionId = '' } = {}) {
      const loaders = new Map();
      const messages = Array.isArray(session?.messages)
        ? session.messages
        : [];
      for (const hint of normalizeResourceHints(hints)) {
        let restoreKind = hint.restore || 'direct';
        let item = null;
        let context = null;
        const contextMessageIndex = parseIndex(hint.contextMessageIndex);
        if (contextMessageIndex !== null && messages[contextMessageIndex]) {
          const message = messages[contextMessageIndex];
          const rawContext = restoreKind === 'attachmentContext'
            ? message.attachmentContext
            : (['imageContext', 'quotedImageContext'].includes(restoreKind) ? message.imageContext : '');
          context = parseHistoryContext(rawContext);
          const attachments = Array.isArray(context?.attachments) ? context.attachments : [];
          const type = isImageAttachment(hint.ref || hint) ? 'image' : 'file';
          const index = hint.ref ? attachmentIndex(attachments, hint.ref, type) : -1;
          item = attachments[index] || null;
        }
        if (!item && hint.ref?.src && contextMessageIndex === null) {
          item = { ...hint.ref };
          if (restoreKind !== 'attachmentContext') restoreKind = 'direct';
        }
        if (!item) continue;
        loaders.set(hint.id, createDeferredResourceLoader({
          item,
          source: hint.source,
          index: Math.max(1, Number(hint.itemIndex) + 1 || 1),
          options: { config, signal, sessionId },
          deps,
          restoreKind,
          context,
          contextItemIndex: hint.itemIndex,
        }));
      }
      return loaders;
    }

    function resourceLoadersForContext(context) {
      if (context?.prepared?.resourceLoaders instanceof Map) return context.prepared.resourceLoaders;
      if (context?.resourceLoaders instanceof Map) return context.resourceLoaders;
      if (!Array.isArray(context?.resourceHints) || !context.resourceHints.length) return new Map();
      const config = typeof deps.getConfig === 'function' ? (deps.getConfig() || {}) : {};
      context.resourceLoaders = createLoadersFromResourceHints(context.resourceHints, {
        session: getSession(context.sessionId) || context.session || {},
        signal: context.signal,
        config,
        sessionId: context.sessionId,
      });
      return context.resourceLoaders;
    }

    function normalizeJobResourceRequest(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const id = text(value.id);
      if (!id || id.length > 128) return null;
      const resourceIds = [];
      for (const rawId of Array.isArray(value.resourceIds) ? value.resourceIds : []) {
        const resourceId = text(rawId);
        if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(resourceId) || resourceIds.includes(resourceId)) continue;
        resourceIds.push(resourceId);
        if (resourceIds.length >= MAX_AGENT_RESOURCES) break;
      }
      return resourceIds.length ? { id, resourceIds } : null;
    }

    async function mapWithConcurrency(items = [], limit = 4, mapper = async item => item) {
      const list = Array.isArray(items) ? items : [];
      const results = new Array(list.length);
      let next = 0;
      const workers = Array.from({ length: Math.min(list.length, Math.max(1, Number(limit) || 1)) }, async () => {
        while (next < list.length) {
          const index = next;
          next += 1;
          results[index] = await mapper(list[index], index);
        }
      });
      await Promise.all(workers);
      return results;
    }

    function chunkResourceDeliveries(deliveries = [], maxChars = 24 * 1024 * 1024) {
      const batches = [];
      let batch = [];
      let size = 0;
      for (const delivery of Array.isArray(deliveries) ? deliveries : []) {
        const payloadSize = String(delivery?.data || delivery?.text || '').length + 1024;
        if (batch.length && (batch.length >= 8 || size + payloadSize > maxChars)) {
          batches.push(batch);
          batch = [];
          size = 0;
        }
        batch.push(delivery);
        size += payloadSize;
      }
      if (batch.length) batches.push(batch);
      return batches;
    }

    async function respondToResourceRequest(request, context) {
      const submit = deps.submitAgentResources || agentService.submitAgentResources;
      if (typeof submit !== 'function') {
        console.warn('[agent] resource response service is unavailable');
        return;
      }
      const loaders = resourceLoadersForContext(context);
      const deliveries = await mapWithConcurrency(request.resourceIds, 4, async id => {
        const loader = loaders.get(id);
        if (typeof loader !== 'function') return { id, error: { code: 'AGENT_RESOURCE_UNAVAILABLE' } };
        try {
          const payload = await loader();
          if (!payload || typeof payload !== 'object') {
            return { id, error: { code: 'AGENT_RESOURCE_UNAVAILABLE' } };
          }
          const result = { id };
          if (typeof payload.data === 'string' && payload.data) result.data = payload.data;
          else if (typeof payload.text === 'string' && payload.text) result.text = payload.text;
          else return { id, error: { code: 'AGENT_RESOURCE_UNAVAILABLE' } };
          const mime = text(payload.mime);
          if (mime) result.mime = mime;
          for (const key of ['width', 'height']) {
            const value = Number(payload[key]);
            if (Number.isSafeInteger(value) && value > 0 && value <= 100000) result[key] = value;
          }
          return result;
        } catch (error) {
          if (isAbortLike(error, context.signal)) throw error;
          console.warn('[agent] resource load failed', id, error?.message || error);
          return { id, error: { code: 'AGENT_RESOURCE_UNAVAILABLE' } };
        }
      });
      for (const batch of chunkResourceDeliveries(deliveries)) {
        try {
          await submit({
            jobId: context.jobId,
            requestId: request.id,
            resources: batch,
            signal: context.signal,
            fetchImpl: context.fetchImpl,
            parseResponseJson: deps.parseResponseJson,
            normalizeError: deps.normalizeError,
          });
        } catch (error) {
          if (isAbortLike(error, context.signal)) throw error;
          if (Number(error?.statusCode || error?.status) === 409) return;
          throw error;
        }
      }
    }

    function handleResourceRequest(job, context) {
      const request = normalizeJobResourceRequest(job?.resourceRequest);
      if (!request || !context) return;
      context.resourceResponders ||= new Map();
      const key = `${request.id}:${request.resourceIds.join(',')}`;
      if (context.resourceResponders.has(key)) return;
      const task = respondToResourceRequest(request, context)
        .catch(error => {
          if (!isAbortLike(error, context.signal)) {
            console.warn('[agent] resource response failed', error?.message || error);
          }
        })
        .finally(() => {
          if (context.resourceResponders.get(key) === task) context.resourceResponders.delete(key);
        });
      context.resourceResponders.set(key, task);
    }
    function createSnapshot(context, jobId) {
      return {
        id: jobId,
        kind: 'agent',
        handoffAccepted: context.handoffAccepted === true,
        prompt: String(context.promptText || context.rawPromptText || '').slice(0, 4000),
        startedAt: Number(context.startedAt) || Date.now(),
        displayItemId: context.liveItem?.id || '',
        responseIndex: context.responseIndex ?? null,
        currentUserMessageIndex: parseIndex(context.currentUserMessageIndex),
        replacementIndex: parseIndex(context.replacementIndex),
        submissionId: String(context.submissionId || ''),
        userMessageId: String(context.userMessageId || ''),
        turnId: String(context.turnId || ''),
        agentTextRevision: Math.max(0, Number(context.lastTextRevision) || 0),
        agentTrace: normalizeTrace(context.lastTrace || createInitialTrace()),
        images: snapshotImages(context),
        artifacts: snapshotArtifacts(context),
        resourceHints: normalizeResourceHints(context.resourceHints),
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
        handoffAccepted: false,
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
        context.liveItem.jobId = '';
        context.liveItem.pending = '1';
        context.liveItem.outputStarted = false;
        if (context.responseIndex !== null) context.liveItem.responseIndex = String(context.responseIndex);
      }
      const initialNode = resolveNode(context);
      if (initialNode) {
        if (initialNode.dataset) delete initialNode.dataset.jobId;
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
        context.resourceLoaders = prepared.resourceLoaders;
        context.resourceHints = normalizeResourceHints(prepared.resourceHints);
        saveAgentSnapshot(context);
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
        context.handoffAccepted = true;
        publishAcceptedAgentJobId(context);
        saveAgentSnapshot(context);
        if (typeof deps.persistSessionDisplay === 'function') {
          try { Promise.resolve(deps.persistSessionDisplay(sessionId)).catch(() => {}); } catch {}
        }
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
        if (missing || (error?.terminalJob && context.lastJob?.status !== 'done')) {
          try {
            recovered = await recoverLostJobImages(context, { failed: !missing });
          } catch (recoveryError) {
            error = recoveryError;
          }
        }
        if (recovered?.complete) {
          if (typeof deps.clearAgentJob === 'function') deps.clearAgentJob(sessionId, jobId);
          return recovered.result;
        }
        if ((!accepted && !state.pageUnloading) || terminal) {
          if (typeof deps.clearAgentJob === 'function') deps.clearAgentJob(sessionId, jobId);
        }
        if (terminal && !recovered) disposeRemoteAgentJob(jobId);
        const limitError = missing && !recovered ? agentImageLimitError(context) : null;
        throw limitError || error;
      } finally {
        stopTraceDurationTicker(context);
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
        const handoffAccepted = snapshot.handoffAccepted !== false;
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
            ...(handoffAccepted ? { jobId: snapshot.id } : {}),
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
        if (handoffAccepted) liveItem.jobId = snapshot.id;
        else liveItem.jobId = '';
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
          handoffAccepted,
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
          reasoningDone: preservedReasoning && liveItem.agentReasoningDone === true,
          visibleActivityStarted: preservedAnswer,
          lastContent: preservedText ? liveRawValue : '',
          lastTextRevision: Math.max(0, Number(snapshot.agentTextRevision) || 0),
          lastReasoning: preservedReasoning ? String(liveItem.reasoningText || '') : '',
          lastTrace: restoredTrace,
          currentUserMessageIndex: parseIndex(snapshot.currentUserMessageIndex),
          replacementIndex: parseIndex(snapshot.replacementIndex),
          resourceHints: normalizeResourceHints(snapshot.resourceHints),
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
        if (!handoffAccepted && context.assistantNode?.dataset) delete context.assistantNode.dataset.jobId;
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
          if (typeof getAgentJob !== 'function') throw new Error('任务状态服务不可用，请刷新页面后重试');
          const initial = await getAgentJob({
            jobId: snapshot.id,
            signal: context.signal,
            fetchImpl: context.fetchImpl,
            parseResponseJson: deps.parseResponseJson,
            normalizeError: deps.normalizeError,
          });
          if (!context.handoffAccepted || snapshot.handoffAccepted !== true) {
            context.handoffAccepted = true;
            snapshot.handoffAccepted = true;
            publishAcceptedAgentJobId(context);
            saveAgentSnapshot(context);
            if (typeof deps.persistSessionDisplay === 'function') {
              try { Promise.resolve(deps.persistSessionDisplay(id)).catch(() => {}); } catch {}
            }
          }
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
          if (missing || (error?.terminalJob && context.lastJob?.status !== 'done')) {
            try {
              recovered = await recoverLostJobImages(context, { failed: !missing });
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
            const preHandoffMissing = missingAfterRecovery && snapshot.handoffAccepted === false;
            const displayError = preHandoffMissing
              ? terminalJobError('上次任务尚未交给服务端，已停止自动恢复，请重新发送')
              : missingAfterRecovery
                ? (agentImageLimitError(context) || terminalJobError('恢复任务不存在或已失效，已停止恢复，请重新发送'))
                : error;
            taskError = preHandoffMissing ? displayError : error;
            if (!context.handoffAccepted) {
              liveItem.jobId = '';
              const missingNode = resolveNode(context);
              if (missingNode?.dataset) delete missingNode.dataset.jobId;
            }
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
            deps.toast(context.handoffAccepted
              ? '任务仍在后台处理，稍后刷新页面可继续恢复'
              : '上次任务尚未确认送达；网络恢复后可刷新页面重试');
          }
          return false;
        } finally {
          context.textScheduler?.cancel?.();
          stopTraceDurationTicker(context);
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
