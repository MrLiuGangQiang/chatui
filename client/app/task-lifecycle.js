(function initChatUIAppTaskLifecycle(root) {
  'use strict';

  function createTaskLifecycle(deps = {}) {
    if (!deps.state) throw new Error('state is required');
    const state = deps.state;
    const logger = deps.logger || console;
    const taskStateApi = deps.taskState || root?.ChatUICore?.taskState || null;
    state.taskStates ||= new Map();

    function getTaskState(sessionId) {
      return state.taskStates?.get?.(sessionId) || null;
    }

    function getTaskControls(sessionId) {
      const task = getTaskState(sessionId);
      return task && typeof taskStateApi?.deriveTaskControls === 'function'
        ? taskStateApi.deriveTaskControls(task)
        : null;
    }

    function dispatchTaskEvent(sessionId, event = {}) {
      if (!sessionId || typeof taskStateApi?.reduceTaskState !== 'function') return null;
      const current = getTaskState(sessionId) || taskStateApi.createTaskState?.({ sessionId });
      if (!current) return null;
      const next = taskStateApi.reduceTaskState(current, { ...event, sessionId });
      if (next !== current) {
        state.taskStates.set(sessionId, next);
        const controls = getTaskControls(sessionId);
        deps.setSessionBusy?.(sessionId, controls?.isBusy === true, { canonical: true });
        deps.updateSendAvailability?.();
        deps.onTaskStateChange?.(sessionId, next, current, event);
      }
      return next;
    }

    function taskEventDetails(task) {
      return {
        taskId: task?.taskId || '',
        submissionId: task?.submissionId || '',
        jobId: task?.jobId || '',
        jobKind: task?.jobKind || '',
      };
    }

    function readStopJob(label, callback) {
      if (typeof callback !== 'function') return null;
      try {
        return callback() || null;
      } catch (error) {
        logger.warn?.(`session task stop lookup failed: ${label}`, error);
        return null;
      }
    }

    function addStopJob(run, kind, job) {
      const jobId = String(job?.id || '').trim();
      if (!run || !jobId) return '';
      run.jobIds ||= new Set();
      run.jobIds.add(`${kind}:${jobId}`);
      return jobId;
    }

    async function stopSessionTask(sessionId) {
      if (!sessionId) return false;
      const stop = deps.stop || {};
      const task = getTaskState(sessionId);
      const identity = taskEventDetails(task);
      const stopRequestedEvent = taskStateApi?.TASK_EVENTS?.TASK_STOP_REQUESTED;
      const stoppedEvent = taskStateApi?.TASK_EVENTS?.TASK_STOPPED;
      const stoppedPhase = taskStateApi?.TASK_PHASES?.STOPPED;
      const hasCanonicalTask = Boolean(
        task
        && stopRequestedEvent
        && stoppedEvent
        && stoppedPhase
        && typeof taskStateApi?.reduceTaskState === 'function'
      );
      const run = stop.getActiveRun?.(sessionId) || stop.ensureActiveRun?.(sessionId) || null;

      if (hasCanonicalTask) dispatchTaskEvent(sessionId, { type: stopRequestedEvent, ...identity });
      if (run) {
        run.stopped = true;
        state.stoppedSessions ||= new Map();
        state.stoppedSessions.set(sessionId, run.token);
        runCleanup('run abort', () => run.abortController?.abort?.());
      }

      // Pending ownership must be cleared synchronously before the first await so
      // a stopped capture/routing continuation cannot resurrect the submission.
      runCleanup('pending submission', () => stop.clearPendingSubmit?.(sessionId));
      const chatJob = readStopJob('chat job', () => stop.loadChatJob?.(sessionId));
      const imageJob = readStopJob('image job', () => stop.loadImageJob?.(sessionId));
      const agentJob = readStopJob('agent job', () => stop.loadAgentJob?.(sessionId));
      let chatJobId = addStopJob(run, 'chat', chatJob);
      let imageJobId = addStopJob(run, 'image', imageJob);
      let agentJobId = addStopJob(run, 'agent', agentJob);
      runCleanup('stopping projection', () => stop.markStopping?.(sessionId));
      if (!hasCanonicalTask) runCleanup('legacy busy state', () => deps.setSessionBusy?.(sessionId, false));

      const abortTargets = [...(run?.jobIds || [])].map(value => {
        const [kind, ...parts] = String(value).split(':');
        return { kind, jobId: parts.join(':') };
      });
      const aborts = typeof stop.abortManagedJob === 'function'
        ? abortTargets.map(target => Promise.resolve()
            .then(() => stop.abortManagedJob(target.kind, target.jobId))
            .then(result => {
              if (typeof stop.disposeManagedJob === 'function') {
                runCleanup('dispose stopped job', () => {
                  Promise.resolve(stop.disposeManagedJob(target.kind, target.jobId)).catch(() => {});
                });
              }
              return result;
            }))
        : [];
      let abortSettled = false;
      const abortWaitMs = Math.max(0, Number(deps.stopAbortWaitMs ?? 1200) || 0);
      if (aborts.length) {
        const settled = Promise.allSettled(aborts).then(results => {
          abortSettled = true;
          return results;
        });
        if (abortWaitMs > 0) {
          let abortTimer = null;
          try {
            await Promise.race([
              settled,
              new Promise(resolve => { abortTimer = (deps.setTimeout || setTimeout)(resolve, abortWaitMs); }),
            ]);
          } finally {
            if (abortTimer !== null) (deps.clearTimeout || clearTimeout)(abortTimer);
          }
        }
        if (abortSettled) {
          const results = await settled;
          results.forEach((result, index) => {
            if (result.status !== 'rejected') return;
            const target = abortTargets[index];
            if (target.kind === 'chat') chatJobId = '';
            if (target.kind === 'image') imageJobId = '';
            if (target.kind === 'agent') agentJobId = '';
            try { stop.onAbortFailed?.(target, result.reason); } catch {}
          });
        }
      }

      runCleanup('chat job', () => chatJobId && stop.clearChatJob?.(sessionId, chatJobId));
      runCleanup('image job', () => imageJobId && stop.clearImageJob?.(sessionId, imageJobId));
      runCleanup('agent job', () => agentJobId && stop.clearAgentJob?.(sessionId, agentJobId));
      const stoppedTask = hasCanonicalTask
        ? dispatchTaskEvent(sessionId, { type: stoppedEvent, ...identity })
        : null;
      const ownsStoppedProjection = !hasCanonicalTask || (
        stoppedTask?.phase === stoppedPhase
        && stoppedTask?.submissionId === task.submissionId
      );
      if (ownsStoppedProjection) runCleanup('stopped projection', () => stop.finalizeStopped?.(sessionId));
      finishSessionTask(sessionId, { run });
      return true;
    }

    function runCleanup(label, callback) {
      if (typeof callback !== 'function') return;
      try {
        callback();
      } catch (error) {
        logger.warn?.(`session task cleanup failed: ${label}`, error);
      }
    }

    function isLiveRun(run) {
      return !!run && run.stopped !== true && run.abortController?.signal?.aborted !== true;
    }

    function resumeKeysForSession(sessionId) {
      return [`submit:${sessionId}`, `chat:${sessionId}`, `image:${sessionId}`, `agent:${sessionId}`];
    }

    function hasActiveTaskOwner(sessionId) {
      if (isLiveRun(state.activeRuns?.get?.(sessionId))) return true;
      return resumeKeysForSession(sessionId).some(key => state.resumingJobs?.has?.(key));
    }

    function pruneStaleTerminalResumeOwners(sessionId) {
      const task = getTaskState(sessionId);
      if (!task || typeof taskStateApi?.isTaskTerminal !== 'function' || !taskStateApi.isTaskTerminal(task)) return [];
      if (isLiveRun(state.activeRuns?.get?.(sessionId))) return [];
      const removed = resumeKeysForSession(sessionId).filter(key => {
        if (!state.resumingJobs?.has?.(key)) return false;
        state.resumingJobs.delete(key);
        state.resumingJobOwners?.delete?.(key);
        return true;
      });
      if (removed.length) {
        logger.warn?.('released stale resume owners after terminal task commit', {
          sessionId,
          phase: task.phase,
          submissionId: task.submissionId || '',
          jobId: task.jobId || '',
          owners: removed,
        });
      }
      return removed;
    }

    function settleSessionTask(sessionId, options = {}) {
      if (!sessionId) return false;
      const {
        outcome = 'completed',
        error = null,
        submissionId = '',
        jobId = '',
        jobKind = '',
      } = options;
      const task = getTaskState(sessionId);
      const taskIdentity = taskEventDetails(task);
      const suppliedIdentity = { submissionId, jobId, jobKind };
      const explicitSameSubmission = Boolean(
        submissionId
        && taskIdentity.submissionId
        && submissionId === taskIdentity.submissionId
      );
      const submissionMismatch = Boolean(
        submissionId
        && taskIdentity.submissionId
        && submissionId !== taskIdentity.submissionId
      );
      const unmatchedJobMismatch = Boolean(
        !explicitSameSubmission
        && jobId
        && taskIdentity.jobId
        && jobId !== taskIdentity.jobId
      );
      const sameSubmission = !submissionMismatch && !unmatchedJobMismatch;
      const identity = sameSubmission
        ? {
            ...taskIdentity,
            ...(!taskIdentity.submissionId && submissionId ? { submissionId } : {}),
            ...(!taskIdentity.jobId && jobId ? { jobId } : {}),
            ...(!taskIdentity.jobKind && jobKind ? { jobKind } : {}),
          }
        : {
            ...taskIdentity,
            ...suppliedIdentity,
          };
      let eventType = '';
      if (outcome === 'completed') {
        eventType = String(identity.jobId || task?.jobId || '')
          ? taskStateApi?.TASK_EVENTS?.JOB_COMPLETED_COMMITTED
          : taskStateApi?.TASK_EVENTS?.TASK_COMPLETED_COMMITTED;
      } else if (outcome === 'failed') {
        eventType = String(identity.jobId || task?.jobId || '')
          ? taskStateApi?.TASK_EVENTS?.JOB_FAILED
          : taskStateApi?.TASK_EVENTS?.TASK_FAILED;
      } else if (outcome === 'stopped') {
        eventType = taskStateApi?.TASK_EVENTS?.TASK_STOPPED;
      }
      if (eventType) dispatchTaskEvent(sessionId, { type: eventType, ...identity, error });
      const settledJobId = String(jobId || identity.jobId || task?.jobId || '');
      const settledJobKind = String(jobKind || identity.jobKind || task?.jobKind || '');
      const cleanupOptions = {
        ...options,
        ...(!options.resumeKey && settledJobKind ? { resumeKey: `${settledJobKind}:${sessionId}` } : {}),
        ...(!options.followingKind && settledJobKind ? { followingKind: settledJobKind } : {}),
        ...(!options.jobId && settledJobId ? { jobId: settledJobId } : {}),
      };
      return finishSessionTask(sessionId, cleanupOptions);
    }

    function finishSessionTask(sessionId, options = {}) {
      if (!sessionId) return false;
      const {
        run = null,
        resumeKey = '',
        followingKind = '',
        jobId = '',
        timer = null,
        stopSlowNotice = null,
        focusPrompt = false,
      } = options;

      runCleanup('slow notice', stopSlowNotice);
      if (timer !== null && timer !== undefined) {
        runCleanup('timer', () => (deps.clearInterval || clearInterval)(timer));
      }
      if (resumeKey) runCleanup('resume marker', () => state.resumingJobs?.delete?.(resumeKey));
      if (jobId && followingKind === 'chat') runCleanup('chat follower', () => state.followingChatJobs?.delete?.(jobId));
      if (jobId && followingKind === 'image') runCleanup('image follower', () => state.followingImageJobs?.delete?.(jobId));
      if (jobId && followingKind === 'agent') runCleanup('agent follower', () => state.followingAgentJobs?.delete?.(jobId));
      if (run) {
        runCleanup('active run', () => {
          if (typeof deps.clearActiveRun === 'function') deps.clearActiveRun(sessionId, run);
          else if (state.activeRuns?.get?.(sessionId) === run) state.activeRuns.delete(sessionId);
        });
      }

      pruneStaleTerminalResumeOwners(sessionId);
      const controls = getTaskControls(sessionId);
      const transientOwnerBusy = hasActiveTaskOwner(sessionId);
      const remainsBusy = controls?.isBusy === true || transientOwnerBusy;
      const canonicalProjection = Boolean(controls && !(transientOwnerBusy && controls.isBusy !== true));
      runCleanup('busy state', () => deps.setSessionBusy?.(
        sessionId,
        remainsBusy,
        canonicalProjection ? { canonical: true } : undefined
      ));
      runCleanup('send availability', () => deps.updateSendAvailability?.());
      if (focusPrompt && sessionId === state.activeSessionId) runCleanup('prompt focus', () => deps.getPrompt?.()?.focus?.());
      return true;
    }

    return Object.freeze({ getTaskState, getTaskControls, dispatchTaskEvent, stopSessionTask, settleSessionTask, finishSessionTask });
  }

  const api = Object.freeze({ createTaskLifecycle });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChatUIAppTaskLifecycle = api;
  if (root?.window) root.window.ChatUIAppTaskLifecycle = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
