(function initChatUIAppFormatting(root) {
  'use strict';

  const executionStatus = root?.[Symbol.for('chatui.module-registry.v1')]?.get('executionStatus')
    || (typeof require === 'function' ? require('./execution-status') : {});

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
    return '';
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

  const INTENT_REASONING_ICON = '<svg class="intent-reasoning-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9.5 4.8A2.6 2.6 0 0 0 6.8 7.7a3 3 0 0 0-1.1 5.4 3.2 3.2 0 0 0 3.3 4.9 2.6 2.6 0 0 0 3-2.2V6.7a2.4 2.4 0 0 0-2.5-1.9Z"/><path d="M14.5 4.8a2.6 2.6 0 0 1 2.7 2.9 3 3 0 0 1 1.1 5.4 3.2 3.2 0 0 1-3.3 4.9 2.6 2.6 0 0 1-3-2.2V6.7a2.4 2.4 0 0 1 2.5-1.9Z"/><path d="M7.3 10.5c.9.2 1.7 0 2.1-.5M16.7 10.5c-.9.2-1.7 0-2.1-.5M8.7 15c.7-.2 1.5-.1 2.1.3M15.3 15c-.7-.2-1.5-.1-2.1.3"/><path d="m19.6 2.2.55 1.55L21.7 4.3l-1.55.55-.55 1.55-.55-1.55-1.55-.55 1.55-.55.55-1.55Z"/></svg>';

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
    if (status === 'failed') return '✕';
    if (status === 'completed') return '✓';
    return '·';
  }

  function intentReasoningRunningMarker() {
    return '<span class="intent-reasoning-pulse" aria-hidden="true"></span>';
  }

  function intentReasoningHtml(trace = {}, { collapsed = false, currentStatus = '', variant = '' } = {}) {
    const steps = Array.isArray(trace?.steps) ? trace.steps : [];
    const humanize = executionStatus.humanizeStatusText || (value => String(value || ''));
    const terminal = ['ready', 'failed', 'cancelled'].includes(String(trace?.status || ''));
    const derivedStatus = traceStatusTitle(trace);
    const suppliedStatus = boundedDisplayText(currentStatus, 80);
    const title = terminal
      ? derivedStatus
      : (suppliedStatus && !steps.length ? suppliedStatus : derivedStatus);
    const current = currentTraceStep(trace);
    const progressText = String(trace?.progressText || '');
    const progressHtml = progressText
      ? `<div class="intent-reasoning-progress-text" data-intent-progress-text="true">${escapeHtml(progressText)}</div>`
      : '';
    const stepSummaries = [];
    const rows = steps.map(step => {
      const status = ['running', 'completed', 'failed'].includes(String(step?.status || ''))
        ? String(step.status)
        : 'completed';
      const { title: stepTitle, detail: stepDetail } = stepDisplayParts(step, humanize);
      const isCurrent = !terminal && step === current;
      const isRunning = status === 'running';
      const marker = isRunning ? intentReasoningRunningMarker() : intentReasoningMarker(status);
      const statusText = stepStatusLabel(status);
      const classes = [
        'intent-reasoning-step',
        isCurrent ? 'is-current' : '',
        isRunning ? 'is-running-step' : '',
        status === 'failed' ? 'is-failed' : '',
      ].filter(Boolean).join(' ');
      const capabilityAttr = step?.capability ? ` data-capability="${escapeAttr(String(step.capability))}"` : '';
      const ariaLabel = `${statusText}：${stepTitle}${stepDetail ? `，${stepDetail}` : ''}`;
      stepSummaries.push(stepDetail ? `${stepTitle} · ${stepDetail}` : stepTitle);
      const statusBadge = statusText
        ? `<span class="intent-reasoning-step-status is-${escapeAttr(status)}" aria-hidden="true">${escapeHtml(statusText)}</span><span class="intent-reasoning-step-divider" aria-hidden="true"></span>`
        : '';
      const titleAttr = ` title="${escapeAttr(stepTitle)}"`;
      const detail = stepDetail
        ? `<span class="intent-reasoning-step-detail" title="${escapeAttr(stepDetail)}">${escapeHtml(stepDetail)}</span>`
        : '';
      return `<div class="${classes}" role="listitem" aria-label="${escapeAttr(ariaLabel)}" data-status="${escapeAttr(status)}"${capabilityAttr}><span class="intent-reasoning-marker${isRunning ? ' is-running' : ''}" aria-hidden="true">${marker}</span><span class="intent-reasoning-step-content">${statusBadge}<span class="intent-reasoning-step-title"${titleAttr}>${escapeHtml(stepTitle)}</span>${detail}</span></div>`;
    }).join('');
    const scrollable = steps.length > 5;
    const stepsClass = `intent-reasoning-steps${scrollable ? ' is-scrollable' : ''}`;
    const stepsAttrs = scrollable
      ? ` tabindex="0" aria-label="处理步骤，共 ${steps.length} 项，超过 5 项可滚动查看"`
      : '';
    const progress = steps.length ? `<span class="intent-reasoning-progress" aria-hidden="true">${steps.length} 步</span>` : '';
    const summary = `<summary><span class="intent-reasoning-current"><span class="intent-reasoning-heading">${INTENT_REASONING_ICON}<span class="intent-reasoning-title${terminal ? '' : ' is-current-status'}">${escapeHtml(title)}</span></span></span>${progress}</summary>`;
    const surfaceClass = variant === 'tool'
      ? 'agent-tool-progress'
      : variant === 'summary'
        ? 'agent-process-summary'
        : 'intent-waiting-surface';
    const surfaceClasses = [
      'intent-reasoning-trace',
      surfaceClass,
      terminal ? 'is-terminal' : 'is-running',
    ].filter(Boolean).join(' ');
    return {
      html: `<details class="${surfaceClasses}" data-intent-reasoning="true" data-step-count="${steps.length}"${collapsed ? '' : ' open'}>${summary}${progressHtml}<div class="${stepsClass}" role="list" data-step-count="${steps.length}"${stepsAttrs}>${rows}</div></details>`,
      text: [progressText, ...stepSummaries].filter(Boolean).join('\n'),
    };
  }
  function scrollIntentReasoningToCurrent(node) {
    const steps = node?.classList?.contains?.('intent-reasoning-steps')
      ? node
      : node?.querySelector?.('.intent-reasoning-steps');
    const progress = node?.classList?.contains?.('intent-reasoning-progress-text')
      ? node
      : node?.querySelector?.('.intent-reasoning-progress-text');
    if (progress) {
      const progressScrollHeight = Number(progress.scrollHeight) || 0;
      const progressClientHeight = Number(progress.clientHeight) || 0;
      if (progressScrollHeight > progressClientHeight) progress.scrollTop = progressScrollHeight;
    }
    if (!steps) return Boolean(progress);
    if (!steps.classList?.contains?.('is-scrollable')) return false;
    const scrollHeight = Number(steps.scrollHeight) || 0;
    const clientHeight = Number(steps.clientHeight) || 0;
    const current = steps.querySelector?.('.intent-reasoning-step.is-current');
    const offsetTop = Number(current?.offsetTop);
    const offsetHeight = Number(current?.offsetHeight);
    if (current && Number.isFinite(offsetTop) && Number.isFinite(offsetHeight) && offsetHeight > 0 && clientHeight > 0) {
      const maxScroll = Math.max(0, scrollHeight - clientHeight);
      steps.scrollTop = Math.min(maxScroll, Math.max(0, offsetTop + offsetHeight - clientHeight + 8));
    } else {
      steps.scrollTop = scrollHeight;
    }
    return true;
  }

  function attachIntentReasoningTrace(node, trace = {}) {
    if (!node || typeof node.querySelector !== 'function') return false;
    if (node.dataset?.outputStarted === '1') return false;
    const current = node.querySelector('.intent-reasoning-trace');
    if (current) {
      const host = current.parentNode || node;
      current.outerHTML = intentReasoningHtml(trace).html;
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
    intentReasoningHtml,
    scrollIntentReasoningToCurrent,
    attachIntentReasoningTrace,
    dismissIntentReasoningTrace,
    isChatStatusText,
  });

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChatUIAppFormatting = api;
  if (root?.window) root.window.ChatUIAppFormatting = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));










