(function initChatUIAppJobWorkflow(root) {
  'use strict';

  function readJsonStorage(key, storage = root.localStorage, fallback = null) {
    try { const raw = storage.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch { try { storage.removeItem(key); } catch {} return fallback; }
  }

  const PENDING_SUBMIT_VERSION = 2;
  const dispatchContract = root?.[Symbol.for('chatui.module-registry.v1')]?.get('dispatchContract')
    || root?.ChatUIDispatchContract
    || (typeof require === 'function' ? require('../../shared/dispatch-contract') : {});
  const jobEventStream = root?.[Symbol.for('chatui.module-registry.v1')]?.get('jobEventStream')
    || (typeof require === 'function' ? require('./job-event-stream') : {});
  const jobEventAggregate = root?.[Symbol.for('chatui.module-registry.v1')]?.get('jobEventAggregate')
    || (typeof require === 'function' ? require('../core/job-event-aggregate') : {});
  const jobEventStreams = new WeakMap();
  // Presence and announcements already hold two HTTP/1 connections. Reserve
  // room for one-shot image downloads and controls even with many sessions.
  const MAX_AGENT_STREAMS = 2;
  const agentStreams = new Set();

  function jobKeyFor(kind, deps = {}) {
    if (kind === 'image') return deps.sessionImageJobKey;
    if (kind === 'agent') return deps.sessionAgentJobKey;
    return deps.sessionChatJobKey;
  }

  function saveJob(sessionId, job, deps = {}, kind = 'chat') {
    if (deps.isSessionDisposed?.(sessionId)) return null;
    const keyFn = jobKeyFor(kind, deps);
    if (!keyFn) throw new Error('session job key helper is required');
    return deps.safeSetJobStorage(keyFn(sessionId), job);
  }

  function loadJob(sessionId, deps = {}, kind = 'chat') {
    const keyFn = jobKeyFor(kind, deps);
    if (!keyFn) throw new Error('session job key helper is required');
    return readJsonStorage(keyFn(sessionId), deps.storage || root.localStorage);
  }

  function clearJob(sessionId, deps = {}, kind = 'chat') {
    const keyFn = jobKeyFor(kind, deps);
    if (!keyFn) throw new Error('session job key helper is required');
    return (deps.storage || root.localStorage).removeItem(keyFn(sessionId));
  }

  function pendingSubmitKey(sessionId = '') {
    return `openapi-chat-image-pending-submit-v1:${sessionId || 'default'}`;
  }

  function makeSubmissionId(now = Date.now, random = Math.random) {
    return `submit-${Number(now()).toString(36).slice(-6)}${Number(random()).toString(36).slice(2, 6)}`;
  }

  function pendingSubmitDisplayId(pendingSubmit = {}) {
    const liveItemId = String(pendingSubmit?.liveItemId || '').trim();
    if (liveItemId) return liveItemId;
    const submissionId = String(pendingSubmit?.submissionId || '').trim();
    return submissionId ? `pending-submit-${submissionId}` : '';
  }

  function normalizePendingSubmit(pendingSubmit) {
    if (!pendingSubmit || typeof pendingSubmit !== 'object' || Array.isArray(pendingSubmit)) return null;
    const normalized = {
      ...pendingSubmit,
      version: Number(pendingSubmit.version || pendingSubmit.schemaVersion || 1) || 1,
      submissionId: String(pendingSubmit.submissionId || ''),
      stage: String(pendingSubmit.stage || 'routing'),
      attachmentCount: Math.max(0, Number(pendingSubmit.attachmentCount || 0) || 0),
    };
    if (pendingSubmit.userCommitted !== undefined) normalized.userCommitted = !!pendingSubmit.userCommitted;
    return normalized;
  }

  function pendingSubmitHasRecoverableInput(pendingSubmit) {
    const pending = normalizePendingSubmit(pendingSubmit);
    if (!pending) return false;
    return !!String(pending.promptText || pending.rawPromptText || '').trim()
      || !!pending.imageContext
      || !!pending.attachmentContext
      || pending.attachmentCount > 0;
  }

  function findPendingSubmissionMessage(messages = [], pendingSubmit = {}) {
    const pending = normalizePendingSubmit(pendingSubmit);
    if (!pending || !Array.isArray(messages)) return null;
    if (pending.submissionId) {
      const match = messages.find((message) => message?.role === 'user' && message.submissionId === pending.submissionId);
      if (match) return match;
    }
    const rawIndex = pending.messageIndex;
    if (rawIndex === null || rawIndex === undefined || typeof rawIndex === 'string' && !rawIndex.trim()) return null;
    const index = Number(rawIndex);
    if (!Number.isFinite(index) || index < 0 || messages[index]?.role !== 'user') return null;
    const message = messages[index];
    const expectedText = String(pending.rawPromptText || pending.promptText || '').trim();
    const actualText = String(message.rawText || (typeof message.content === 'string' ? message.content : '') || '').trim();
    return !expectedText || expectedText === actualText ? message : null;
  }

  function isPendingSubmissionCommitted(messages = [], pendingSubmit = {}) {
    if (findPendingSubmissionMessage(messages, pendingSubmit)) return true;
    const pending = normalizePendingSubmit(pendingSubmit);
    // Legacy pending-submit records were only written after the user message was
    // appended. Preserve that contract while allowing v2 records to represent the
    // earlier accepted/capturing phase explicitly.
    return pending?.userCommitted !== false;
  }

  function loadPendingSubmit(sessionId = '', deps = {}) {
    return normalizePendingSubmit(readJsonStorage(pendingSubmitKey(sessionId), deps.storage || root.localStorage, null));
  }

  function savePendingSubmit(sessionId = '', pendingSubmit = {}, deps = {}) {
    if (deps.isSessionDisposed?.(sessionId)) return false;
    const normalized = normalizePendingSubmit({
      ...pendingSubmit,
      version: PENDING_SUBMIT_VERSION,
      savedAt: Date.now(),
    });
    (deps.storage || root.localStorage).setItem(pendingSubmitKey(sessionId), JSON.stringify(normalized));
    return true;
  }

  function mergePendingSubmit(sessionId = '', patch = {}, deps = {}) {
    const current = loadPendingSubmit(sessionId, deps) || {};
    return savePendingSubmit(sessionId, { ...current, ...patch }, deps);
  }

  function clearPendingSubmit(sessionId = '', deps = {}) {
    return (deps.storage || root.localStorage).removeItem(pendingSubmitKey(sessionId));
  }

  function isRecoverableJobSnapshot(savedJob, expectedJob = {}) {
    if (!savedJob?.id || savedJob.id !== expectedJob?.id) return false;
    if (expectedJob.submissionId && savedJob.submissionId !== expectedJob.submissionId) return false;
    if (!savedJob.payload || typeof savedJob.payload !== 'object' || Array.isArray(savedJob.payload)) return false;
    const plan = savedJob.dispatchContract;
    if (String(savedJob.requestPurpose || '').trim() !== 'final_execution'
        || typeof dispatchContract?.hasExactDispatchContract !== 'function'
        || !dispatchContract.hasExactDispatchContract(plan)
        || !Array.isArray(savedJob.bindingEvidence)) return false;
    try {
      dispatchContract.assertBindingEvidence(plan, savedJob.bindingEvidence);
      return true;
    } catch {
      return false;
    }
  }

  function isRecoverableAgentJobSnapshot(job, expected = {}) {
    if (!job || typeof job !== 'object' || job.kind !== 'agent' || !/^agentjob-/.test(String(job.id || ''))) return false;
    if (expected.id && String(job.id || '') !== String(expected.id)) return false;
    if (expected.submissionId && String(job.submissionId || '') !== String(expected.submissionId)) return false;
    return true;
  }

  function findPendingSubmitHandoffJob(pendingSubmit, { chatJob = null, imageJob = null, agentJob = null } = {}) {
    const pending = normalizePendingSubmit(pendingSubmit);
    if (!pending || pending.stage !== 'handoff' || !pending.jobId) return null;
    const candidates = pending.jobKind === 'image'
      ? [['image', imageJob]]
      : pending.jobKind === 'chat'
        ? [['chat', chatJob]]
        : pending.jobKind === 'agent'
          ? [['agent', agentJob]]
          : [['agent', agentJob], ['chat', chatJob], ['image', imageJob]];
    for (const [kind, job] of candidates) {
      const recoverable = kind === 'agent'
        ? isRecoverableAgentJobSnapshot(job, { id: pending.jobId, submissionId: pending.submissionId })
        : isRecoverableJobSnapshot(job, { id: pending.jobId, submissionId: pending.submissionId });
      if (recoverable) return { kind, job };
    }
    return null;
  }

  function shouldReplayAgentPendingSubmit(pendingSubmit, agentJob = null) {
    const pending = normalizePendingSubmit(pendingSubmit);
    if (!pending || pending.jobKind !== 'agent' || !pendingSubmitHasRecoverableInput(pending)) return false;
    if (!agentJob?.id) return true;
    const jobId = String(pending.jobId || '').trim();
    if (agentJob.kind && agentJob.kind !== 'agent') return false;
    if (jobId) return String(agentJob.id || '') === jobId && agentJob.handoffAccepted !== true;
    return false;
  }

  function isAbortLikeError(error) {
    if (error?.terminalJob === true) return false;
    if (error?.name === 'AbortError') return true;
    const message = String(error?.message || error || '').toLowerCase();
    return ['已停止', 'failed to fetch', 'fetch failed', 'networkerror', 'load failed',
      'the network connection was lost', 'cancelled', 'canceled', '任务事件连接中断']
      .some(fragment => message.includes(fragment));
  }

  function shouldPreservePendingSubmitOnError(err, state = {}, run = {}) {
    // A hidden page can still receive a terminal result. Its job is no longer resumable.
    if (err?.terminalJob === true) return false;
    return !!state.pageUnloading || err?.preservePendingSubmit === true || (err?.name === 'AbortError' && !run.stopped);
  }

  function loadDisplayChatJob(sessionId, deps = {}) {
    const session = (deps.sessions || []).find(item => item.id === sessionId);
    const hasCompletedAssistantForResponse = deps.hasCompletedAssistantForResponse || (() => false);
    const item = [...(session?.display || [])].reverse().find(item => (
      item?.pending === '1' &&
      item.jobId &&
      !/^agentjob-/.test(String(item.jobId || '')) &&
      !deps.isImagePendingDisplayItem(item) &&
      !hasCompletedAssistantForResponse(session, item.responseIndex)
    ));
    return item?.jobId ? {
      id: item.jobId,
      prompt: '',
      payload: null,
      startedAt: Date.now(),
      displayItemId: item.id || '',
      responseIndex: item.responseIndex !== '' && item.responseIndex !== undefined ? item.responseIndex : null,
    } : null;
  }

  function sameResponseIndex(left, right) {
    if (left === undefined || left === null || left === '' || right === undefined || right === null || right === '') return false;
    return String(left) === String(right);
  }

  function chatJobMatchesDisplay(stored, display) {
    if (!stored?.id || !display?.id) return false;
    return stored.id === display.id
      || !!(stored.displayItemId && display.displayItemId && String(stored.displayItemId) === String(display.displayItemId))
      || sameResponseIndex(stored.responseIndex, display.responseIndex);
  }

  // A pending chat projection that still carries a client chat job id is
  // explicit recovery evidence: it must be followed even when the localStorage
  // job pointer is gone (quota failure, runtime upgrade, or a pointer that was
  // never written). Without this the session silently keeps a truncated local
  // cursor and never asks the server for the durable answer.
  function hasRecoverablePendingChatJob(display = [], { isImagePendingDisplayItem = () => false } = {}) {
    return (Array.isArray(display) ? display : []).some(item => (
      !!item &&
      !!item.pending &&
      /^chatjob-/.test(String(item.jobId || '')) &&
      !isImagePendingDisplayItem(item)
    ));
  }

  function loadLatestChatJob(sessionId, deps = {}) {
    const stored = loadJob(sessionId, deps, 'chat');
    const display = loadDisplayChatJob(sessionId, deps);
    if (!stored?.id) return display;
    if (!display?.id) return stored;
    // The localStorage job contains the only resumable request payload. IndexedDB
    // display snapshots can lag behind it while a tab is switched or reloaded, so
    // never replace a durable job with a payload-less display fallback just because
    // their ids differ. Only use display fields to rebind the matching UI item.
    if (!chatJobMatchesDisplay(stored, display)) return stored;
    return {
      ...stored,
      displayItemId: display.displayItemId || stored.displayItemId || '',
      responseIndex: display.responseIndex ?? stored.responseIndex,
    };
  }

  function loadDisplayAgentJob(sessionId, deps = {}) {
    const session = (deps.sessions || []).find(item => item.id === sessionId);
    const item = [...(session?.display || [])].reverse().find(candidate => (
      candidate?.pending === '1'
      && /^agentjob-/.test(String(candidate?.jobId || ''))
    ));
    if (!item?.jobId) return null;
    return {
      id: String(item.jobId),
      kind: 'agent',
      prompt: '',
      startedAt: Number(item.updatedAt) || Date.now(),
      displayItemId: item.id || '',
      responseIndex: item.responseIndex !== '' && item.responseIndex !== undefined ? item.responseIndex : null,
      submissionId: String(item.submissionId || ''),
    };
  }

  function agentJobMatchesDisplay(stored, display) {
    if (!stored?.id || !display?.id) return false;
    return stored.id === display.id
      || !!(stored.displayItemId && display.displayItemId && String(stored.displayItemId) === String(display.displayItemId))
      || sameResponseIndex(stored.responseIndex, display.responseIndex);
  }

  function loadLatestAgentJob(sessionId, deps = {}) {
    const stored = loadJob(sessionId, deps, 'agent');
    const display = loadDisplayAgentJob(sessionId, deps);
    if (!stored?.id) return display;
    if (!display?.id) return stored;
    if (!agentJobMatchesDisplay(stored, display)) return stored;
    return {
      ...stored,
      displayItemId: display.displayItemId || stored.displayItemId || '',
      responseIndex: display.responseIndex ?? stored.responseIndex,
      ...(!stored.submissionId && display.submissionId ? { submissionId: display.submissionId } : {}),
    };
  }

  function makeTerminalJobError(message = 'Managed job failed') {
    const error = new Error(message || 'Managed job failed');
    error.name = 'JobTerminalError';
    error.terminalJob = true;
    return error;
  }

  function appendResumeOffsets(url, aggregateEvent, options = {}) {
    const message = aggregateEvent?.data?.choices?.[0]?.message || {};
    const fallback = options.resumeOffsets || {};
    const contentLength = String(message.content || '').length || Math.max(0, Number(fallback.contentLength) || 0);
    const reasoningLength = String(message.reasoning_content || '').length || Math.max(0, Number(fallback.reasoningLength) || 0);
    if (!contentLength && !reasoningLength) return url;
    try {
      const parsed = new URL(url, root.location?.origin || 'http://localhost');
      parsed.searchParams.set('contentLength', String(contentLength));
      parsed.searchParams.set('reasoningLength', String(reasoningLength));
      return parsed.pathname + parsed.search + parsed.hash;
    } catch { return url; }
  }

  function waitJobEvent(url, onUpdate = () => {}, options = {}) {
    const chatJobId = jobEventStream.jobIdFromEventUrl?.(url) || '';
    const EventSourceRef = options.EventSource || root.EventSource;
    if (chatJobId && typeof EventSourceRef === 'function'
        && typeof jobEventStream.createJobEventStream === 'function') {
      let streamManager = jobEventStreams.get(EventSourceRef);
      if (streamManager?.isClosed?.()) {
        jobEventStreams.delete(EventSourceRef);
        streamManager = null;
      }
      if (!streamManager) {
        streamManager = jobEventStream.createJobEventStream({
          EventSource: EventSourceRef,
          endpoint: options.endpoint,
          fetchImpl: options.fetchImpl,
          parseResponseJson: options.parseResponseJson,
          normalizeError: options.normalizeError,
          pollJob: options.pollJob,
          pageUnloading: options.isPageUnloading || options.pageUnloading,
          pageEventTarget: options.pageEventTarget,
          listenPageUnload: options.listenPageUnload,
        });
        jobEventStreams.set(EventSourceRef, streamManager);
      }
      return streamManager.subscribe(chatJobId, onUpdate, options);
    }
    let abortListener = null;
    let retryTimer = null;
    let softTimeoutTimer = null;
    let streamIdleTimer = null;
    let reconnectTimer = null;
    const signal = options.signal;
    const pollJob = options.pollJob;
    const agentJob = String(url).startsWith('/api/agent-jobs/');
    const pageUnloadingOption = options.isPageUnloading || options.pageUnloading;
    const isPageUnloading = typeof pageUnloadingOption === 'function'
      ? pageUnloadingOption
      : () => !!pageUnloadingOption;
    const setTimeoutRef = options.setTimeout || root.setTimeout || setTimeout;
    const clearTimeoutRef = options.clearTimeout || root.clearTimeout || clearTimeout;
    const pollTarget = options.pageEventTarget || root;
    const pollWakeTypes = ['visibilitychange', 'pageshow', 'focus'];
    const streamIdleLimit = Math.max(1000, Number(options.streamIdleTimeoutMs) || 45000);
    const configuredPollIntervalMs = Number(options.pollIntervalMs);
    const pollIntervalMs = Number.isFinite(configuredPollIntervalMs)
      ? Math.max(0, Math.floor(configuredPollIntervalMs))
      : 2500;
    let wakePoll = null;
    return new Promise((resolve, reject) => {
      let source = null;
      let waitingForStream = false;
      const closeSource = () => {
        if (!source) return;
        const current = source;
        source = null;
        agentStreams.delete(current);
        current.onerror = null;
        try { current.close(); } catch {}
      };
      let done = false;
      let retries = 0;
      let opened = false;
      let pollInFlight = false;
      let streamHealthy = false;
      const initialOffsets = options.resumeOffsets || {};
      let aggregateEvent = initialOffsets.baseContent || initialOffsets.baseReasoning ? {
        status: 'running',
        data: { choices: [{ message: { content: String(initialOffsets.baseContent || ''), reasoning_content: String(initialOffsets.baseReasoning || '') } }] },
        metrics: {},
      } : null;
      const normalizeCompactUpdate = event => {
        if (!event || typeof event !== 'object') return event;
        const eventSeq = Number.isSafeInteger(event.agentStreamSeq) ? event.agentStreamSeq : null;
        const aggregateSeq = Number.isSafeInteger(aggregateEvent?.agentStreamSeq) ? aggregateEvent.agentStreamSeq : null;
        const eventFrameSeq = Number.isSafeInteger(event.agentStreamFrameSeq) ? event.agentStreamFrameSeq : null;
        const aggregateFrameSeq = Number.isSafeInteger(aggregateEvent?.agentStreamFrameSeq) ? aggregateEvent.agentStreamFrameSeq : null;
        const isAgentFrame = event.agentStream === 1
          || Number.isSafeInteger(event.agentStreamSeq)
          || Number.isSafeInteger(event.agentStreamFrameSeq);
        const isFullSnapshot = Boolean(event.data && typeof event.data === 'object');
        const staleState = eventSeq !== null && aggregateSeq !== null && eventSeq <= aggregateSeq;
        const staleFrame = eventFrameSeq !== null && aggregateFrameSeq !== null && eventFrameSeq <= aggregateFrameSeq;
        if (isAgentFrame) {
          if (!isFullSnapshot && staleFrame) return aggregateEvent;
          if (!isFullSnapshot && eventFrameSeq === null && aggregateFrameSeq === null && staleState) return aggregateEvent;
          if (isFullSnapshot && staleState && staleFrame) return aggregateEvent;
        } else if (staleState) {
          return aggregateEvent;
        }
        const isMinimal = isAgentFrame || Object.prototype.hasOwnProperty.call(event, 'd') || Object.prototype.hasOwnProperty.call(event, 'r') || event.done || event.e || event.z || Object.prototype.hasOwnProperty.call(event, 'ft');
        if (!isMinimal || event.data) {
          aggregateEvent = event;
          return event;
        }
        const record = { aggregate: aggregateEvent };
        const result = jobEventAggregate.applyEvent(record, event);
        if (result?.valid) aggregateEvent = result.aggregate;
        return aggregateEvent;
      };
      const finish = (handler, value) => {
        if (done) return;
        done = true;
        clearTimeoutRef(retryTimer);
        clearTimeoutRef(softTimeoutTimer);
        clearTimeoutRef(streamIdleTimer);
        clearTimeoutRef(reconnectTimer);
        streamIdleTimer = null;
        reconnectTimer = null;
        closeSource();
        handler(value);
      };
      const clearStreamIdle = () => {
        clearTimeoutRef(streamIdleTimer);
        streamIdleTimer = null;
      };
      const resumePolling = () => {
        if (done || !pollJob) return;
        streamHealthy = false;
        clearTimeoutRef(retryTimer);
        retryTimer = null;
        if (!pollInFlight) poll();
      };
      const touchStream = () => {
        if (!streamHealthy) return;
        clearStreamIdle();
        streamIdleTimer = setTimeoutRef(() => {
          if (done || !streamHealthy) return;
          streamHealthy = false;
          streamIdleTimer = null;
          resumePolling();
        }, streamIdleLimit);
      };
      let updateErrorLogged = false;
      const notifyUpdate = event => {
        try {
          onUpdate(event);
        } catch (error) {
          // A UI callback failure must never swallow the canonical terminal state.
          if (!updateErrorLogged) {
            updateErrorLogged = true;
            root?.console?.warn?.('[job-waiter] update callback failed', error);
          }
        }
      };
      const handleUpdate = (rawEvent, fromStream = false) => {
        if (done) return;
        const event = normalizeCompactUpdate(rawEvent);
        if (!event || typeof event !== 'object' || !Object.keys(event).length) return;
        if (fromStream) {
          streamHealthy = true;
          touchStream();
          clearTimeoutRef(retryTimer);
          retryTimer = null;
        }
        notifyUpdate(event);
        if (event.status === 'done') {
          const data = event.data && typeof event.data === 'object' ? { ...event.data, metrics: event.metrics || event.data.metrics || {} } : event.data;
          finish(resolve, data);
        } else if (event.status === 'error') finish(reject, makeTerminalJobError(event.error?.message));
      };
      let pollFailures = 0;
      const poll = async () => {
        if (done || !pollJob || pollInFlight || streamHealthy) return;
        pollInFlight = true;
        let keepPolling = true;
        try {
          const job = await pollJob();
          pollFailures = 0;
          handleUpdate(job);
        } catch (error) {
          pollFailures += 1;
          const statusCode = Number(error?.statusCode || error?.status || 0);
          if (statusCode === 404) {
            keepPolling = false;
            finish(reject, makeTerminalJobError('任务不存在或服务已重启，请重新发送'));
          } else if (pollFailures >= 5 && !streamHealthy) {
            keepPolling = false;
            finish(reject, new Error('任务状态获取失败，请检查网络后重试'));
          }
        } finally {
          pollInFlight = false;
          clearTimeoutRef(retryTimer);
          retryTimer = null;
          if (!done && keepPolling && !streamHealthy) {
            if (waitingForStream && !isPageUnloading()) connect();
            retryTimer = setTimeoutRef(poll, waitingForStream ? Math.min(500, pollIntervalMs) : pollIntervalMs);
          }
        }
      };
      abortListener = () => { if (!done) finish(reject, new DOMException('已停止', 'AbortError')); };
      if (signal?.aborted) return abortListener();
      signal?.addEventListener('abort', abortListener, { once: true });
      wakePoll = () => {
        if (done || !pollJob || pollInFlight || streamHealthy) return;
        const visibility = (options.document || root.document)?.visibilityState;
        if (visibility && visibility !== 'visible') return;
        clearTimeoutRef(retryTimer);
        retryTimer = null;
        poll();
      };
      if (pollJob && pollTarget?.addEventListener) {
        for (const type of pollWakeTypes) pollTarget.addEventListener(type, wakePoll);
      }
      const softTimeoutMs = Math.max(0, Number(options.softTimeoutMs || 0) || 0);
      if (softTimeoutMs > 0) {
        softTimeoutTimer = setTimeoutRef(() => {
          const err = new Error(options.softTimeoutMessage || '任务仍在后台处理中，可稍后刷新或切换会话恢复查看');
          err.name = 'JobSoftTimeoutError';
          finish(reject, err);
        }, softTimeoutMs);
      }
      const connect = () => {
        if (done || source) return;
        waitingForStream = agentJob && !!pollJob && agentStreams.size >= MAX_AGENT_STREAMS;
        if (waitingForStream) return;
        source = new EventSourceRef(appendResumeOffsets(url, aggregateEvent, options));
        if (agentJob) agentStreams.add(source);
        source.onopen = () => { opened = true; retries = 0; };
        const handleSourceEvent = event => {
          opened = true;
          try { handleUpdate(JSON.parse(event.data || '{}'), true); } catch {}
        };
        source.onmessage = handleSourceEvent;
        source.addEventListener('update', handleSourceEvent);
        source.onerror = () => {
          closeSource();
          if (done) return;
          clearStreamIdle();
          streamHealthy = false;
          if (isPageUnloading()) return;
          if (!opened && !pollJob) return finish(reject, new Error('任务不存在或服务已重启，请重新发送'));
          if (pollJob) resumePolling();
          retries += 1;
          if (retries > 60 && !pollJob) return finish(reject, new Error('任务事件连接中断，请刷新页面恢复任务；如果仍失败，请重新发送'));
          clearTimeoutRef(reconnectTimer);
          reconnectTimer = setTimeoutRef(() => {
            reconnectTimer = null;
            connect();
          }, Math.min(1000 + 250 * retries, 5000));
        };
      };
      poll();
      connect();
    }).finally(() => {
      clearTimeoutRef(retryTimer);
      clearTimeoutRef(streamIdleTimer);
      clearTimeoutRef(reconnectTimer);
      clearTimeoutRef(softTimeoutTimer);
      if (signal && abortListener) signal.removeEventListener('abort', abortListener);
      if (wakePoll && pollJob && pollTarget?.removeEventListener) {
        for (const type of pollWakeTypes) pollTarget.removeEventListener(type, wakePoll);
      }
    });
  }

  const api = Object.freeze({ PENDING_SUBMIT_VERSION, readJsonStorage, saveJob, loadJob, clearJob, loadDisplayChatJob, loadLatestChatJob, loadDisplayAgentJob, loadLatestAgentJob, hasRecoverablePendingChatJob, pendingSubmitKey, makeSubmissionId, pendingSubmitDisplayId, normalizePendingSubmit, pendingSubmitHasRecoverableInput, findPendingSubmissionMessage, isPendingSubmissionCommitted, loadPendingSubmit, savePendingSubmit, mergePendingSubmit, clearPendingSubmit, isRecoverableJobSnapshot, isRecoverableAgentJobSnapshot, findPendingSubmitHandoffJob, shouldReplayAgentPendingSubmit, isAbortLikeError, shouldPreservePendingSubmitOnError, makeTerminalJobError, waitJobEvent });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChatUIAppJobWorkflow = api;
  if (root?.window) root.window.ChatUIAppJobWorkflow = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
