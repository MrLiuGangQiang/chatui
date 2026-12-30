(function initChatUIAppFormatting(root) {
  'use strict';

  const contract = root?.[Symbol.for('chatui.module-registry.v1')]?.get('agentContract')
    || (typeof require === 'function' ? require('../../shared/agent-contract') : {});
  const executionStatus = root?.[Symbol.for('chatui.module-registry.v1')]?.get('executionStatus')
    || (typeof require === 'function' ? require('./execution-status') : {});
  const markdown = root?.[Symbol.for('chatui.module-registry.v1')]?.get('markdownRenderer')
    || (typeof require === 'function' ? require('./markdown/markdown-engine') : null);

  function formatElapsed(ms) {
    if (Number.isFinite(ms) && ms < 1000) return ms > 0 && ms < 1 ? '<1ms' : `${Math.max(0, Math.round(ms))}ms`;
    const seconds = ms / 1000;
    if (seconds < 60) return `${seconds.toFixed(1)}s`;
    return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
  }

  function firstTokenTimeText(ms) {
    return Number.isFinite(ms) ? `TTFT ${formatElapsed(ms)}` : '';
  }

  function responseMetricsText({ firstTokenMs = null, durationMs = null, includeFirstToken = true, includeDuration = true } = {}) {
    const parts = [];
    if (includeFirstToken && Number.isFinite(firstTokenMs)) parts.push(`TTFT ${formatElapsed(firstTokenMs)}`);
    if (includeDuration && Number.isFinite(durationMs)) parts.push(`RT ${formatElapsed(durationMs)}`);
    return parts.join(' · ');
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"'`]/g, ch => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      "'": '&#39;',
      '"': '&quot;',
      '`': '&#96;',
    }[ch]));
  }

  function escapeAttr(value) {
    return escapeHtml(value).replace(/\n/g, '&#10;');
  }

  function renderStreamingText(value) {
    return `<p>${escapeHtml(value).replace(/\n/g, '<br>')}</p>`;
  }

  function pendingDotsHtml() {
    return '<span class="pending-dots" aria-hidden="true"><i></i><i></i><i></i></span>';
  }

  function pendingFeedbackRowHtml(value) {
    return `<span class="pending-feedback-row"><span class="pending-orb" aria-hidden="true"></span><span class="pending-text">${escapeHtml(value)}</span>${pendingDotsHtml()}</span>`;
  }

  function pendingFeedbackHtml(value) {
    const text = executionStatus.humanizeStatusText?.(value || executionStatus.operationStatusText?.('', 'prepare') || '正在准备执行任务') || String(value || executionStatus.operationStatusText?.('', 'prepare') || '正在准备执行任务');
    const lines = text.split(/\r?\n/);
    const multiline = lines.length > 1;
    const rows = lines.map(line => pendingFeedbackRowHtml(line));
    return `<div class="pending-feedback${multiline ? ' pending-feedback-multiline' : ''}" data-live-status="true" role="status" aria-live="polite" aria-atomic="true">${rows.join('')}</div>`;
  }

  const CAPABILITY_TEXT = Object.freeze({
    chat: '普通对话',
    mcp: 'MCP',
    image: '图片',
    web_search: '联网搜索',
  });

  function capabilityLabel(value = '') {
    const key = String(value || '').trim();
    if (!key) return '';
    return CAPABILITY_TEXT[key] || executionStatus.humanizeStatusText?.(key) || key;
  }

  function stepStatusLabel(status = '') {
    if (status === 'running') return '进行中';
    if (status === 'failed') return '未完成';
    if (status === 'completed') return '已完成';
    if (status === 'pending') return '待执行';
    return '';
  }

  function traceStepDurationMs(step = {}, now = Date.now()) {
    const status = String(step?.status || '');
    if (status === 'running') {
      const startedAt = Number(step?.startedAt);
      if (!Number.isFinite(startedAt) || startedAt < 0) return null;
      const timestamp = Number(now);
      const renderedAt = Number.isFinite(timestamp) ? timestamp : Date.now();
      return Math.max(0, renderedAt - startedAt);
    }
    if (status !== 'completed' && status !== 'failed') return null;
    const durationMs = Number(step?.durationMs);
    return Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : null;
  }

  const IMAGE_COMPLETION_PREFIX = /^\s*\[(?:\u56fe\u7247\u751f\u6210\u5b8c\u6210|\u56fe\u7247\u7f16\u8f91\u5b8c\u6210|\u56fe\u7247\u4fee\u6539\u5b8c\u6210)\]\s*/;
  const IMAGE_COMPLETION_STATUS_PREFIX = /^\s*(?:\u56fe\u7247\u751f\u6210\u5b8c\u6210|\u56fe\u7247\u7f16\u8f91\u5b8c\u6210|\u56fe\u7247\u4fee\u6539\u5b8c\u6210)(?=\s|$)\s*/;

  function stripImageCompletionMarker(value = '') {
    return String(value ?? '').replace(IMAGE_COMPLETION_PREFIX, '');
  }

  function stripImageCompletionStatus(value = '') {
    return stripImageCompletionMarker(value).replace(IMAGE_COMPLETION_STATUS_PREFIX, '');
  }

  function stripImageCompletionMarkerFromHtml(value = '', documentRef, { includeBare = false } = {}) {
    const source = String(value ?? '');
    if (!source.includes('[') && !(includeBare && /(?:\u56fe\u7247\u751f\u6210\u5b8c\u6210|\u56fe\u7247\u7f16\u8f91\u5b8c\u6210|\u56fe\u7247\u4fee\u6539\u5b8c\u6210)/.test(source))) return source;
    try {
      const doc = documentRef || root?.document || (typeof document !== 'undefined' ? document : null);
      const template = doc?.createElement?.('template');
      if (template?.content && typeof doc.createTreeWalker === 'function') {
        template.innerHTML = source;
        const walker = doc.createTreeWalker(template.content, 4);
        let firstVisibleText = true;
        while (walker.nextNode()) {
          const node = walker.currentNode;
          const text = String(node.nodeValue || '');
          if (!text.trim()) continue;
          if (firstVisibleText) {
            firstVisibleText = false;
            const stripped = includeBare ? stripImageCompletionStatus(text) : stripImageCompletionMarker(text);
            if (stripped !== text) {
              node.nodeValue = stripped;
              if (!stripped.trim()) {
                let empty = node.parentNode;
                while (empty && empty !== template.content
                  && !String(empty.textContent || '').trim()
                  && !empty.querySelector?.('img,svg,video,audio,canvas,iframe,object,embed')) {
                  const parent = empty.parentNode;
                  empty.remove?.();
                  empty = parent;
                }
              }
              break;
            }
          }
        }
        return typeof template.innerHTML === 'string' ? template.innerHTML : source;
      }
    } catch {}
    const markerStripped = source.replace(/^(\s*(?:<[^>]*>\s*)*)\[(?:\u56fe\u7247\u751f\u6210\u5b8c\u6210|\u56fe\u7247\u7f16\u8f91\u5b8c\u6210|\u56fe\u7247\u4fee\u6539\u5b8c\u6210)\]\s*/, '$1');
    const stripped = includeBare
      ? markerStripped.replace(/^(\s*(?:<[^>]*>\s*)*)(?:\u56fe\u7247\u751f\u6210\u5b8c\u6210|\u56fe\u7247\u7f16\u8f91\u5b8c\u6210|\u56fe\u7247\u4fee\u6539\u5b8c\u6210)(?=\s|<|$)\s*/, '$1')
      : markerStripped;
    return stripped === source ? source : stripped.replace(/<p\b[^>]*>\s*<\/p>/gi, '');
  }

  function boundedDisplayText(value = '', limit = 120) {
    return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
  }

  function imageActionLabel(step = {}) {
    const label = boundedDisplayText(step?.label, 80);
    const toolName = boundedDisplayText(step?.toolName, 80);
    if (/编辑|修改|edit/i.test(label) || /edit/i.test(toolName)) return '图片编辑';
    if (/生成|generate/i.test(label) || /generate/i.test(toolName)) return '图片生成';
    return '图片';
  }

  const STAGE_DISPLAY_COPY = Object.freeze({
    prepare: '准备上下文',
    understand: '理解需求',
    select_capability: '选择能力',
    execute_capability: '调用能力',
    compose: '整理回答',
  });

  const INTENT_REASONING_STATUS_DOT = '<span class="intent-reasoning-status-dot" aria-hidden="true"></span>';

  function compactStepSummary(step = {}, humanize = value => String(value || '')) {
    return boundedDisplayText(humanize(step?.summary || step?.stage || ''), 120)
      .replace(/^正在调用能力[：:]\s*/, '')
      .replace(/^已完成能力调用[：:]\s*/, '')
      .replace(/^已完成/, '')
      .replace(/^正在/, '')
      .replace(/^已选择能力[：:]\s*/, '')
      .replace(/^选择能力[：:]\s*/, '')
      .replace(/^已选择/, '')
      .trim();
  }

  function stepFailureSummary(step = {}, humanize = value => String(value || '')) {
    if (String(step?.status || '') !== 'failed') return '';
    const summary = boundedDisplayText(humanize(step?.summary || ''), 120);
    if (!summary || /^(?:正在|已完成|已选择)/.test(summary)) return '';
    return summary;
  }

  function stepDisplayParts(step = {}, humanize = value => String(value || '')) {
    const capability = String(step?.capability || '').trim();
    const serverName = boundedDisplayText(step?.serverName || step?.mcpServerName || step?.serverLabel, 80);
    const label = boundedDisplayText(step?.label, 120);
    const toolName = boundedDisplayText(step?.toolName || step?.mcpToolName, 120);
    const typeLabel = capabilityLabel(capability);
    const failure = stepFailureSummary(step, humanize);
    if (capability === 'mcp') {
      const title = label || serverName || toolName || 'MCP';
      const detailParts = failure && failure !== title ? [failure] : [];
      if (title !== 'MCP') detailParts.push('MCP');
      if (serverName && serverName !== title) detailParts.push(serverName);
      if (toolName && toolName !== title) detailParts.push(`工具：${toolName}`);
      return { title, detail: detailParts.join(' · ') };
    }
    if (capability === 'web_search') {
      const title = label || '联网搜索';
      const detailParts = failure && failure !== title ? [failure] : [];
      if (title !== '联网搜索') detailParts.push('联网搜索');
      if (toolName && toolName !== title) detailParts.push(`工具：${toolName}`);
      return { title, detail: detailParts.join(' · ') };
    }
    if (capability === 'image') {
      const title = label || imageActionLabel(step);
      const detailParts = failure && failure !== title ? [failure] : [];
      if (title !== '图片') detailParts.push('图片');
      if (toolName && toolName !== title) detailParts.push(`工具：${toolName}`);
      return { title, detail: detailParts.join(' · ') };
    }
    if (capability === 'chat') {
      const title = label || '普通对话';
      const detailParts = failure && failure !== title ? [failure] : [];
      if (title !== '普通对话') detailParts.push('普通对话');
      return { title, detail: detailParts.join(' · ') };
    }
    if (capability) {
      const title = label || serverName || toolName || typeLabel || '调用能力';
      const detailParts = failure && failure !== title ? [failure] : [];
      if (typeLabel && title !== typeLabel) detailParts.push(typeLabel);
      if (serverName && title !== serverName) detailParts.push(serverName);
      if (toolName && title !== toolName) detailParts.push(`工具：${toolName}`);
      return { title, detail: detailParts.join(' · ') };
    }
    const stage = String(step?.stage || '').trim();
    const stageTitle = STAGE_DISPLAY_COPY[stage] || '';
    const summary = compactStepSummary(step, humanize);
    if (stageTitle) {
      const fold = value => String(value || '').replace(/[的地得\s，。：:·]/g, '');
      const foldedTitle = fold(stageTitle);
      const foldedSummary = fold(summary);
      const distinct = foldedSummary
        && foldedSummary !== foldedTitle
        && !foldedTitle.includes(foldedSummary)
        && !foldedSummary.includes(foldedTitle);
      return { title: stageTitle, detail: distinct ? summary : '' };
    }
    return { title: summary || boundedDisplayText(humanize(step?.summary || ''), 120) || '处理中', detail: '' };
  }

  function currentTraceStep(trace = {}) {
    const steps = Array.isArray(trace?.steps) ? trace.steps : [];
    if (!steps.length) return null;
    for (let index = steps.length - 1; index >= 0; index -= 1) {
      if (String(steps[index]?.status || '') === 'running') return steps[index];
    }
    return steps[steps.length - 1] || null;
  }

  function runningStepTitle(step = {}) {
    const stage = String(step?.stage || '').trim();
    const capability = String(step?.capability || '').trim();
    if (stage === 'prepare') return '正在准备上下文';
    if (stage === 'understand') return '正在理解你的需求';
    if (stage === 'select_capability') return capability === 'mcp' ? '正在选择 MCP 服务' : '正在选择能力';
    if (stage === 'compose') return '正在整理回答';
    if (stage === 'execute_capability') {
      if (capability === 'mcp') return '正在调用 MCP 工具';
      if (capability === 'web_search') return '正在联网搜索';
      if (capability === 'image') {
        const action = imageActionLabel(step);
        if (action === '图片生成') return '正在生成图片';
        if (action === '图片编辑') return '正在编辑图片';
        return '正在调用图片能力';
      }
      if (capability === 'chat') return '正在处理你的请求';
      return capability ? `正在调用${capabilityLabel(capability)}` : '正在调用能力';
    }
    const summary = boundedDisplayText(step?.summary, 60);
    if (/^正在/.test(summary) && summary.length <= 24) return summary;
    return '正在处理你的请求';
  }

  function traceStatusTitle(trace = {}) {
    const status = String(trace?.status || 'running');
    if (status === 'ready') return '已完成处理';
    if (status === 'failed') return '处理未完成';
    if (status === 'cancelled') return '任务已停止';
    const step = currentTraceStep(trace);
    if (!step) return boundedDisplayText(trace?.title, 80) || '正在处理你的请求';
    const stepStatus = String(step?.status || 'completed');
    if (stepStatus === 'running') return runningStepTitle(step);
    if (stepStatus === 'failed') return '正在处理下一步';
    const stage = String(step?.stage || '').trim();
    if (stage === 'execute_capability' || stage === 'select_capability') return '正在整理结果';
    if (stage === 'compose') return '正在整理回答';
    if (stage === 'understand' || stage === 'prepare') return '正在理解你的需求';
    return boundedDisplayText(trace?.title, 80) || '正在处理你的请求';
  }

  function intentReasoningMarker(status = '') {
    if (status === 'failed') {
      return '<svg class="intent-reasoning-marker-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5"/></svg><span class="intent-reasoning-marker-label">✕</span>';
    }
    if (status === 'completed') {
      return '<svg class="intent-reasoning-marker-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M3.4 8.3 6.5 11.3 12.6 4.9"/></svg><span class="intent-reasoning-marker-label">✓</span>';
    }
    if (status === 'pending') return '';
    return '·';
  }

  function intentReasoningRunningMarker() {
    return '<span class="intent-reasoning-pulse" aria-hidden="true"></span>';
  }

  function hasLiveToolOutput(step = {}) {
    return Boolean(
      String(step?.liveText || '')
      || String(step?.liveReasoning || '')
      || Number(step?.liveSourceCount) > 0
    );
  }

  let traceEngine = null;
  const previewInputs = new WeakMap();
  const MAX_TRACE_DIAGNOSTIC_CHARS = Math.max(1, Number(contract.AGENT_MAX_TRACE_DIAGNOSTIC) || 2048);
  const MAX_TRACE_ERROR_DISPLAY_CHARS = 320;

  function renderTraceMarkdown(text) {
    if (!text) return '';
    if (!traceEngine && markdown?.hasCriticalMarkdownPlugins?.() !== false) {
      // Keep the answer engine untouched. Process text cannot inject markup or
      // trigger image downloads, and streaming code needs no auto-highlighting.
      traceEngine = markdown?.createMarkdownEngine?.();
      if (traceEngine) {
        traceEngine.md.set({ html: false, highlight: null });
        traceEngine.md.renderer.rules.image = (tokens, index) => escapeHtml(tokens[index].content);
      }
    }
    return traceEngine ? traceEngine.render(text).trim() : escapeHtml(text);
  }

  function updateTracePreviewText(body, text) {
    if (!body || previewInputs.get(body) === text) return;
    const html = renderTraceMarkdown(text);
    if (body.innerHTML !== html) body.innerHTML = html;
    if (traceEngine) previewInputs.set(body, text);
  }

  function tracePreviewHtml(text, key, extraClass = '') {
    const field = key === 'progress' ? 'data-intent-progress-text="true"' : 'class="intent-reasoning-live-text"';
    return `<div class="intent-reasoning-preview${extraClass}" data-trace-preview="${escapeAttr(key)}">`
      + `<div ${field}>${renderTraceMarkdown(text)}</div>`
      + '<button type="button" aria-expanded="false" hidden></button></div>';
  }

  function liveToolOutputHtml(step = {}, index = 0) {
    if (String(step?.capability || '') !== 'web_search' && !hasLiveToolOutput(step)) return '';
    const liveText = typeof step?.liveText === 'string' ? step.liveText : '';
    const liveReasoning = typeof step?.liveReasoning === 'string' ? step.liveReasoning : '';
    const liveSourceCount = Math.max(0, Math.floor(Number(step?.liveSourceCount) || 0));
    const liveHidden = hasLiveToolOutput(step) ? '' : ' hidden';
    const reasoningHidden = liveReasoning ? '' : ' hidden';
    const textHidden = liveText ? '' : ' hidden';
    const sourcesHidden = liveSourceCount > 0 ? '' : ' hidden';
    return `<div class="intent-reasoning-step-live" data-live-tool-output="true"${liveHidden}>`
      + `<div class="intent-reasoning-live-block" data-live-field="reasoning"${reasoningHidden}>`
      + `<span class="intent-reasoning-live-label">思考</span>`
      + tracePreviewHtml(liveReasoning, `reasoning:${step.id || index}`)
      + `</div>`
      + `<div class="intent-reasoning-live-block" data-live-field="text"${textHidden}>`
      + tracePreviewHtml(liveText, `text:${step.id || index}`)
      + `</div>`
      + `<div class="intent-reasoning-live-sources" data-live-field="sources"${sourcesHidden}>已获取 ${liveSourceCount} 个来源</div>`
      + `</div>`;
  }

  function failureDiagnosticSummary(value = '') {
    const raw = String(value ?? '').trim().slice(0, MAX_TRACE_DIAGNOSTIC_CHARS);
    if (!raw) return '';
    const fields = new Map();
    for (const line of raw.split(/\r?\n/)) {
      const separator = line.indexOf('=');
      if (separator <= 0) continue;
      const key = line.slice(0, separator).trim();
      const fieldValue = line.slice(separator + 1).trim();
      if (key && fieldValue) fields.set(key, fieldValue);
    }
    const reason = fields.get('reason') || '';
    const errorCode = fields.get('error_code') || '';
    const upstreamStatus = fields.get('upstream_status') || '';
    const status = fields.get('status') || '';
    const causeCode = fields.get('cause_code') || '';
    const meta = [];
    if (errorCode) meta.push(errorCode);
    if (upstreamStatus) meta.push(`上游 HTTP ${upstreamStatus}`);
    else if (status && status !== '502') meta.push(`HTTP ${status}`);
    if (causeCode && causeCode !== errorCode) meta.push(causeCode);
    const summary = reason
      ? `${reason}${meta.length ? `（${meta.join(' · ')}）` : ''}`
      : (meta.length ? meta.join(' · ') : raw.replace(/\s+/g, ' '));
    return boundedDisplayText(summary, MAX_TRACE_ERROR_DISPLAY_CHARS);
  }

  function earliestTraceStart(steps = []) {
    let earliest = null;
    for (const step of Array.isArray(steps) ? steps : []) {
      const value = Number(step?.startedAt);
      if (!Number.isFinite(value) || value < 0) continue;
      const startedAt = Math.floor(value);
      if (earliest === null || startedAt < earliest) earliest = startedAt;
    }
    return earliest;
  }

  function intentReasoningHtml(trace = {}, { collapsed = false, currentStatus = '', headerTitle = '', variant = '', now } = {}) {
    const steps = Array.isArray(trace?.steps) ? trace.steps : [];
    const parsedNow = now === undefined || now === null ? Date.now() : Number(now);
    const renderedAt = Number.isFinite(parsedNow) ? parsedNow : Date.now();
    const hasLiveOutput = steps.some(hasLiveToolOutput);
    const humanize = executionStatus.humanizeStatusText || (value => String(value || ''));
    const terminal = ['ready', 'failed', 'cancelled'].includes(String(trace?.status || ''));
    const derivedStatus = traceStatusTitle(trace);
    const suppliedStatus = boundedDisplayText(currentStatus, 80);
    const suppliedHeader = boundedDisplayText(headerTitle, 80);
    const title = terminal
      ? derivedStatus
      : (suppliedHeader || (suppliedStatus && !steps.length ? suppliedStatus : derivedStatus));
    const current = currentTraceStep(trace);
    const totalStartedAt = earliestTraceStart(steps);
    const totalEndedRaw = terminal ? Number(trace?.updatedAt) : NaN;
    const totalEndedAt = Number.isFinite(totalEndedRaw) && totalEndedRaw >= 0 ? Math.floor(totalEndedRaw) : null;
    const totalDuration = totalStartedAt === null
      ? null
      : Math.max(0, (totalEndedAt !== null ? totalEndedAt : renderedAt) - totalStartedAt);
    const progressText = String(trace?.progressText || '');
    const progressStepIndex = progressText
      ? steps.findIndex(step => String(step?.stage || '') === 'understand' || String(step?.id || '') === 'stage-understand')
      : -1;
    const progressClass = progressStepIndex < 0 ? '' : ' intent-reasoning-step-progress';
    const progressHtml = progressText
      ? tracePreviewHtml(progressText, 'progress', ` intent-reasoning-progress-text${progressClass}`)
      : '';
    const stepProgressHtml = progressStepIndex >= 0 ? progressHtml : '';
    const outerProgressHtml = progressStepIndex < 0 ? progressHtml : '';
    const stepSummaries = [];
    const rows = steps.map((step, index) => {
      const status = ['running', 'completed', 'failed', 'pending'].includes(String(step?.status || ''))
        ? String(step.status)
        : 'completed';
      const diagnostic = status === 'failed' && typeof step?.diagnostic === 'string'
        ? failureDiagnosticSummary(step.diagnostic)
        : '';
      const { title: stepTitle, detail: stepDetail } = stepDisplayParts(step, humanize);
      const isCurrent = !terminal && step === current;
      const isRunning = status === 'running';
      const hasProgress = progressStepIndex === index;
      const hasLive = hasLiveToolOutput(step);
      const liveOutput = liveToolOutputHtml(step, index);
      const marker = isRunning ? intentReasoningRunningMarker() : intentReasoningMarker(status);
      const statusText = stepStatusLabel(status);
      const durationValue = traceStepDurationMs(step, renderedAt);
      const durationText = durationValue === null ? '' : formatElapsed(durationValue);
      const rawStartedAt = Number(step?.startedAt);
      const startedAt = isRunning && Number.isFinite(rawStartedAt) && rawStartedAt >= 0
        ? Math.floor(rawStartedAt)
        : null;
      const classes = [
        'intent-reasoning-step',
        hasProgress ? 'has-progress' : '',
        hasLive ? 'has-live' : '',
        isCurrent ? 'is-current' : '',
        isRunning ? 'is-running-step' : '',
        status === 'failed' ? 'is-failed' : '',
        status === 'pending' ? 'is-pending' : '',
        diagnostic ? 'has-error-detail' : '',
      ].filter(Boolean).join(' ');
      const capabilityAttr = step?.capability ? ` data-capability="${escapeAttr(String(step.capability))}"` : '';
      const ariaDuration = !isRunning && durationText ? `，耗时 ${durationText}` : '';
      const ariaLabel = `${statusText}：${stepTitle}${stepDetail ? `，${stepDetail}` : ''}${ariaDuration}`;
      stepSummaries.push(stepDetail ? `${stepTitle} · ${stepDetail}` : stepTitle);
      const statusBadge = statusText
        ? `<span class="intent-reasoning-step-status is-${escapeAttr(status)}" aria-hidden="true">${escapeHtml(statusText)}</span>`
        : '';
      const durationHtml = durationText
        ? `<span class="intent-reasoning-step-duration" data-step-duration="true" aria-hidden="true">${escapeHtml(durationText)}</span>`
        : '';
      const errorDetail = diagnostic
        ? `<div class="intent-reasoning-step-error" data-step-error-detail="true">${escapeHtml(diagnostic)}</div>`
        : '';
      const meta = statusBadge || durationHtml
        ? `<span class="intent-reasoning-step-meta">${statusBadge}${durationHtml}</span>`
        : '';
      const titleAttr = ` title="${escapeAttr(stepTitle)}"`;
      const detail = stepDetail
        ? `<span class="intent-reasoning-step-detail" title="${escapeAttr(stepDetail)}">${escapeHtml(stepDetail)}</span>`
        : '';
      const stepIdAttr = step?.id ? ` data-step-id="${escapeAttr(String(step.id))}"` : '';
      const startedAtAttr = startedAt !== null ? ` data-step-started-at="${startedAt}"` : '';
      return `<div class="${classes}" role="listitem" aria-label="${escapeAttr(ariaLabel)}" data-status="${escapeAttr(status)}"${stepIdAttr}${startedAtAttr}${capabilityAttr}><span class="intent-reasoning-marker is-${escapeAttr(status)}${isRunning ? ' is-running' : ''}" aria-hidden="true">${marker}</span><span class="intent-reasoning-step-content"><span class="intent-reasoning-step-main"><span class="intent-reasoning-step-title"${titleAttr}>${escapeHtml(stepTitle)}</span>${detail}</span>${meta}${hasProgress ? stepProgressHtml : ''}${liveOutput}${errorDetail}</span></div>`;
    }).join('');
    const scrollable = steps.length > 5;
    const stepsClass = [
      'intent-reasoning-steps',
      scrollable ? 'is-scrollable' : '',
      hasLiveOutput ? 'has-live-output' : '',
    ].filter(Boolean).join(' ');
    const stepsAttrs = scrollable
      ? ` tabindex="0" aria-label="处理步骤，共 ${steps.length} 项，超过 5 项可滚动查看"`
      : '';
    const progress = steps.length ? `<span class="intent-reasoning-progress">${steps.length} 步</span>` : '';
    const totalDurationHtml = totalDuration === null
      ? ''
      : `<span class="intent-reasoning-total-duration" data-trace-total-duration="true" data-trace-total-started-at="${totalStartedAt}"${totalEndedAt !== null ? ` data-trace-total-ended-at="${totalEndedAt}"` : ''}>${escapeHtml(formatElapsed(totalDuration))}</span>`;
    const summary = `<summary><span class="intent-reasoning-current"><span class="intent-reasoning-heading">${INTENT_REASONING_STATUS_DOT}<span class="intent-reasoning-title${terminal ? '' : ' is-current-status'}">${escapeHtml(title)}</span></span></span>${progress}${totalDurationHtml}</summary>`;
    const surfaceClass = variant === 'tool'
      ? 'agent-tool-progress'
      : variant === 'summary'
        ? 'agent-process-summary'
        : 'intent-waiting-surface';
    const traceStatus = String(trace?.status || 'running');
    const terminalClass = terminal ? ['ready', 'failed', 'cancelled'].includes(traceStatus) ? `is-${traceStatus}` : 'is-terminal' : 'is-running';
    const surfaceClasses = [
      'intent-reasoning-trace',
      'is-minimal',
      surfaceClass,
      terminal ? 'is-terminal' : '',
      terminalClass,
    ].filter(Boolean).join(' ');
    return {
      html: `<details class="${surfaceClasses}" data-intent-reasoning="true" data-step-count="${steps.length}"${collapsed ? '' : ' open'}>${summary}${outerProgressHtml}<div class="${stepsClass}" role="list" data-step-count="${steps.length}"${stepsAttrs}>${rows}</div></details>`,
      text: [progressText, ...stepSummaries].filter(Boolean).join('\n'),
    };
  }
  function updateIntentReasoningDurations(root, now = Date.now()) {
    if (!root || typeof root.querySelectorAll !== 'function') return false;
    const timestamp = Number(now);
    const renderedAt = Number.isFinite(timestamp) ? timestamp : Date.now();
    let changed = false;
    const total = root.querySelector?.('[data-trace-total-duration][data-trace-total-started-at]');
    if (total) {
      const startedAt = Number(total?.dataset?.traceTotalStartedAt);
      const endedRaw = total?.dataset?.traceTotalEndedAt;
      const endedAt = endedRaw === undefined || endedRaw === '' ? NaN : Number(endedRaw);
      if (Number.isFinite(startedAt) && startedAt >= 0) {
        const targetAt = Number.isFinite(endedAt) && endedAt >= 0 ? endedAt : renderedAt;
        const nextText = formatElapsed(Math.max(0, targetAt - startedAt));
        if (total.textContent !== nextText) {
          total.textContent = nextText;
          changed = true;
        }
      }
    }
    const rows = root.querySelectorAll('.intent-reasoning-step[data-status="running"][data-step-started-at]') || [];
    for (const row of rows) {
      const startedAt = Number(row?.dataset?.stepStartedAt);
      if (!Number.isFinite(startedAt) || startedAt < 0) continue;
      const target = row.querySelector?.('[data-step-duration]');
      if (!target) continue;
      const durationText = formatElapsed(Math.max(0, renderedAt - startedAt));
      if (target.textContent !== durationText) {
        target.textContent = durationText;
        changed = true;
      }
    }
    return changed;
  }

  const previewSources = new WeakMap();
  const expandedPositions = new WeakMap();

  function resizeTracePreviews(entries, observer) {
    for (const { target } of entries) {
      if (target.isConnected) syncTracePreview(target);
      else observer.unobserve(target);
    }
  }

  function bindTracePreview(panel, body, toggle) {
    // A tool status change replaces the timeline, but the live host survives.
    const host = panel.closest('.agent-live-trace') || panel.closest('.intent-reasoning-trace') || panel;
    const key = panel.dataset.tracePreview;
    if (!expandedPositions.has(host)) expandedPositions.set(host, new Map());
    const positions = expandedPositions.get(host);
    const source = { key, positions };
    previewSources.set(panel, source);
    if (!traceEngine && markdown?.ensureMarkdownReady) {
      markdown.ensureMarkdownReady({ await: true }).then(ready => {
        if (!ready || !panel.isConnected || previewInputs.has(body)) return;
        updateTracePreviewText(body, body.textContent);
        syncTracePreview(panel);
      });
    }
    panel.addEventListener('click', event => {
      if (toggle.hidden || event.target.closest?.('a, input, label')) return;
      if (positions.has(key)) {
        if (event.target !== toggle) return;
        positions.delete(key);
      } else {
        positions.set(key, null);
      }
      syncTracePreview(panel);
      toggle.focus({ preventScroll: true });
    });
    body.addEventListener('scroll', () => {
      if (!body.isConnected || !positions.has(key)) return;
      // null follows new output; an explicit offset belongs to the reader.
      const atEnd = body.scrollHeight - body.clientHeight - body.scrollTop <= 2;
      positions.set(key, atEnd ? null : body.scrollTop);
    });
    const Observer = panel.ownerDocument.defaultView?.ResizeObserver;
    if (Observer) new Observer(resizeTracePreviews).observe(panel);
    return source;
  }

  function syncTracePreview(panel) {
    const body = panel.firstElementChild;
    const toggle = panel.lastElementChild;
    if (!body || !toggle) return;
    const source = previewSources.get(panel) || bindTracePreview(panel, body, toggle);
    const expanded = source.positions.has(source.key);
    const changed = source.expanded !== expanded;
    if (changed) {
      source.expanded = expanded;
      panel.classList.toggle('is-expanded', expanded);
      toggle.setAttribute('aria-expanded', String(expanded));
      if (expanded) body.tabIndex = 0;
      else body.removeAttribute('tabindex');
    }
    const height = body.clientHeight;
    const overflow = height > 0 && body.scrollHeight > height + 1;
    const label = expanded ? '收起' : overflow ? '展开' : '';
    if (toggle.textContent !== label) toggle.textContent = label;
    if (toggle.hidden === Boolean(label)) toggle.hidden = !label;
    const position = source.positions.get(source.key);
    if (expanded && position !== null) {
      if (changed) body.scrollTop = position;
    } else if (overflow) body.scrollTop = body.scrollHeight;
    else if (changed) body.scrollTop = 0;
    if (expanded && changed) {
      const steps = panel.closest('.intent-reasoning-steps');
      if (steps) scrollTraceItemIntoView(steps, panel);
    }
  }

  function scrollIntentReasoningToCurrent(node) {
    const steps = node?.classList?.contains?.('intent-reasoning-steps')
      ? node
      : node?.querySelector?.('.intent-reasoning-steps');
    const previews = node?.matches?.('[data-trace-preview]')
      ? [node] : node?.querySelectorAll?.('[data-trace-preview]') || [];
    for (const panel of previews) syncTracePreview(panel);
    if (!steps) return previews.length > 0;
    if (steps.querySelector?.('.intent-reasoning-preview.is-expanded')) return false;
    if (!steps.classList?.contains?.('is-scrollable')) return false;
    return scrollTraceItemIntoView(steps, steps.querySelector?.('.intent-reasoning-step.is-current'));
  }

  function scrollTraceItemIntoView(steps, current) {
    const scrollHeight = Number(steps.scrollHeight) || 0;
    const clientHeight = Number(steps.clientHeight) || 0;
    const maxScroll = Math.max(0, scrollHeight - clientHeight);
    if (!current || clientHeight <= 0) {
      steps.scrollTop = maxScroll;
      return true;
    }

    let stepTop = NaN;
    let stepBottom = NaN;
    const containerRect = steps.getBoundingClientRect?.();
    const currentRect = current.getBoundingClientRect?.();
    if (Number(containerRect?.height) > 0 && Number(currentRect?.height) > 0) {
      stepTop = currentRect.top - containerRect.top + (Number(steps.scrollTop) || 0);
      stepBottom = stepTop + Number(currentRect.height);
    } else {
      const currentOffset = Number(current.offsetTop);
      const containerOffset = Number(steps.offsetTop) || 0;
      if (Number.isFinite(currentOffset)) {
        stepTop = Math.max(0, currentOffset - containerOffset);
        stepBottom = stepTop + (Number(current.offsetHeight) || 0);
      }
    }

    if (!Number.isFinite(stepTop) || !Number.isFinite(stepBottom)) {
      steps.scrollTop = maxScroll;
      return true;
    }
    const visibleTop = Number(steps.scrollTop) || 0;
    const visibleBottom = visibleTop + clientHeight;
    let target = visibleTop;
    if (stepTop < visibleTop) target = stepTop - 8;
    else if (stepBottom > visibleBottom) target = stepBottom - clientHeight + 8;
    steps.scrollTop = Math.min(maxScroll, Math.max(0, target));
    return true;
  }

  function attachIntentReasoningTrace(node, trace = {}) {
    if (!node || typeof node.querySelector !== 'function') return false;
    if (node.dataset?.outputStarted === '1') return false;
    const current = node.querySelector('.intent-reasoning-trace');
    if (current) {
      const host = current.parentNode || node;
      const wasOpen = current.open !== false;
      current.outerHTML = intentReasoningHtml(trace, { collapsed: !wasOpen }).html;
      scrollIntentReasoningToCurrent(host);
      return true;
    }
    const pending = node.matches?.('.pending-feedback') ? node : node.querySelector('.pending-feedback');
    if (!pending) return false;
    const host = pending.parentNode || node;
    pending.outerHTML = intentReasoningHtml(trace).html;
    scrollIntentReasoningToCurrent(host);
    return true;
  }

  function dismissIntentReasoningTrace(node) {
    const traces = node?.querySelectorAll?.('.intent-reasoning-trace');
    if (!traces?.length) return false;
    traces.forEach(trace => trace.remove());
    return true;
  }

  function clearPendingStatusTextNodes(root, { matcher = isChatStatusText } = {}) {
    const content = root?.querySelector?.('.content') || root;
    if (!content?.childNodes?.length) return false;
    const isStatus = typeof matcher === 'function' ? matcher : isChatStatusText;
    const mediaSelector = 'img,picture,video,audio,canvas,svg,table,pre,code,[data-markdown-stream-boundary],.generated-thumb,.user-attachment-preview-grid';
    const removeNode = node => {
      if (node?.remove) node.remove();
      else if (node?.parentNode?.removeChild) node.parentNode.removeChild(node);
    };
    let removed = false;
    for (const child of [...content.childNodes]) {
      if (child?.nodeType === 3) {
        const value = String(child.nodeValue || '').trim();
        if (!value || isStatus(value)) {
          removeNode(child);
          removed = true;
        }
        continue;
      }
      if (child?.nodeType !== 1) continue;
      if (child.hasAttribute?.('data-markdown-stream-boundary')) continue;
      if (child.matches?.('.intent-reasoning-trace, .intent-waiting-surface, .agent-live-trace')) continue;
      const value = String(child.textContent || '').trim();
      if (!value) continue;
      if (isStatus(value) && !child.querySelector?.(mediaSelector)) {
        removeNode(child);
        removed = true;
      }
    }
    return removed;
  }

  function isChatStatusText(value = '') {
    if (executionStatus.isExecutionStatusText?.(value)) return true;
    const text = String(value || '').trim();
    if (!text) return false;
    // Status projections are app-generated, short phrases (optionally followed
    // by the elapsed-seconds suffix). Real assistant content must never match,
    // even when it contains words like "请稍等"/"已收到"/"已等待" mid-sentence:
    // classifying real content as status previously wiped streamed answers on
    // refresh and dropped completed replies from reloaded history.
    const statusPhrase = [
      '正在执行：[^…]*',
      '正在接收任务',
      '正在准备消息',
      '正在准备请求',
      '正在连接模型',
      '正在启动图片任务',
      '正在处理中[\\s　]+请稍后',
      '正在处理',
      '正在思考',
      '正在恢复聊天任务',
      '正在处理你的请求',
      '正在准备上下文',
      '正在理解你的需求',
      '正在选择能力',
      '正在选择 MCP 服务',
      '正在调用 MCP 工具',
      '正在调用能力',
      '正在联网搜索',
      '正在整理回答',
      '正在整理结果',
      '正在处理下一步',
      '正在调用图片能力',
      '正在编辑图片',
      '正在恢复任务',
      '已完成处理',
      '处理未完成',
      '任务已停止',
      '正在等待模型生成回答',
      '正在准备执行任务',
      '正在读取当前对话上下文',
      '正在准备图片生成参数',
      '正在准备回答',
      '正在等待任务结果',
      '正在搜索网页并整理答案',
      '正在提取图片文字',
      '正在比较所选图片',
      '正在分析图片',
      '正在分析文件',
      '正在结合图片和文件分析',
      '正在准备图片',
      '正在准备文件内容',
      '正在准备图片和文件',
      '正在准备图片生成参数',
      '正在准备参考图生成任务',
      '正在准备图片修改任务',
      '正在生成图片',
      '正在修改图片',
      '正在基于参考图生成图片',
    ].join('|');
    return new RegExp('^(?:' + statusPhrase + ')(?:…)?(?:\\s*已等待\\s*\\d+\\s*秒…?)?$').test(text)
      || /^(?:已收到…?|请稍等…?|已等待\s*\d+\s*秒…?|已停止恢复…?|恢复任务不存在[\s\S]*|任务\s*\d+(?:\/\d+)?：[\s\S]*)$/.test(text);
  }

  const api = Object.freeze({
    formatElapsed,
    firstTokenTimeText,
    responseMetricsText,
    escapeHtml,
    escapeAttr,
    renderStreamingText,
    pendingFeedbackHtml,
    pendingFeedbackRowHtml,
    capabilityLabel,
    traceStatusTitle,
    currentTraceStep,
    traceStepDurationMs,
    intentReasoningHtml,
    updateTracePreviewText,
    updateIntentReasoningDurations,
    hasLiveToolOutput,
    liveToolOutputHtml,
    scrollIntentReasoningToCurrent,
    attachIntentReasoningTrace,
    dismissIntentReasoningTrace,
    clearPendingStatusTextNodes,
    stripImageCompletionMarker,
    stripImageCompletionStatus,
    stripImageCompletionMarkerFromHtml,
    isChatStatusText,
  });

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChatUIAppFormatting = api;
  if (root?.window) root.window.ChatUIAppFormatting = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));










