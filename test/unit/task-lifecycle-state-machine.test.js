'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const jobWorkflow = require('../../client/app/job-workflow');
const sessionPersistence = require('../../client/app/session-persistence');
const submitWorkflow = require('../../client/app/submit-workflow');
const taskState = require('../../client/core/task-state');
const taskLifecycle = require('../../client/app/task-lifecycle');
const { makeExecutionFixture, makeDispatchContract } = require('../helpers/dispatch-contract-fixture');

function makeFinalExecutionJob({ id = 'chatjob-a', submissionId = 'submit-a' } = {}) {
  return {
    id,
    api: 'chat',
    requestPurpose: 'final_execution',
    submissionId,
    payload: { model: 'gpt-5-mini', messages: [{ role: 'user', content: 'hello' }] },
    dispatchContract: makeDispatchContract({ operation: 'plain_chat', prompt: 'hello' }),
    bindingEvidence: [],
  };
}

function makeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem(key) { return data.has(key) ? data.get(key) : null; },
    setItem(key, value) { data.set(key, String(value)); },
    removeItem(key) { data.delete(key); },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function testAcceptedOwnerMarksBusyBeforeAttachmentCaptureAndStopsCleanly() {
  const storage = makeStorage();
  const previousStorage = global.localStorage;
  global.localStorage = storage;
  const capture = deferred();
  const session = { id: 'session-a', messages: [], display: [] };
  const run = { token: 'run-a', stopped: false, abortController: new AbortController() };
  const state = { sessions: [session], activeSessionId: session.id, attachments: [], promptDrafts: new Map(), disposedSessionIds: new Set() };
  const prompt = { value: 'keep running', focus() {} };
  let busy = false;
  let stopCalls = 0;
  let clearRunCalls = 0;
  const taskEvents = [];

  try {
    const workflow = submitWorkflow.createSubmitWorkflow({
      state,
      taskEvents: taskState.TASK_EVENTS,
      dispatchTaskEvent: (sessionId, event) => taskEvents.push({ sessionId, ...event }),
      $: id => id === 'prompt' ? prompt : null,
      isSessionBusy: () => busy,
      stopActiveRun: async () => {
        stopCalls += 1;
        run.stopped = true;
        run.abortController.abort();
        jobWorkflow.clearPendingSubmit(session.id, { storage });
      },
      toast: () => {},
      hasPendingUploads: () => false,
      updateSendAvailability: () => {},
      unlockDoneSound: () => {},
      saveConfig: () => {},
      ensureActiveRun: () => run,
      setSessionBusy: (sessionId, value) => { assert.strictEqual(sessionId, session.id); busy = !!value; },
      prepareUserAttachmentPreviews: () => capture.promise,
      buildUploadedImageContext: async () => null,
      buildUserAttachmentContext: async () => null,
      clearActiveRun: () => { clearRunCalls += 1; },
      showRunError: () => { throw new Error('a stopped setup must not render an error'); },
    });

    const first = workflow.onSubmit({ preventDefault() {}, submitter: { id: 'sendBtn' } });
    await Promise.resolve();
    const pending = jobWorkflow.loadPendingSubmit(session.id, { storage });
    assert.strictEqual(pending.stage, 'accepted');
    assert.strictEqual(busy, true, 'accepted ownership must lock the session before the first asynchronous capture step');
    assert.deepStrictEqual(taskEvents.map(event => event.type), [
      taskState.TASK_EVENTS.TASK_ACCEPTED,
      taskState.TASK_EVENTS.ATTACHMENT_CAPTURE_STARTED,
    ]);

    await workflow.onSubmit({ preventDefault() {}, submitter: { id: 'sendBtn' } });
    assert.strictEqual(stopCalls, 1, 'a second send click during capture must stop the owned run instead of starting a duplicate submission');

    capture.resolve([]);
    await first;
    assert.strictEqual(jobWorkflow.loadPendingSubmit(session.id, { storage }), null, 'explicit stop must be terminal and must not be resurrected by a late capture continuation');
    assert.strictEqual(busy, false);
    assert.strictEqual(clearRunCalls, 1);
    assert.strictEqual(taskEvents.at(-1).type, taskState.TASK_EVENTS.TASK_STOPPED);
  } finally {
    if (previousStorage === undefined) delete global.localStorage;
    else global.localStorage = previousStorage;
  }
}

async function testAttachmentCaptureFailureUsesUnifiedLifecycleCleanup() {
  const storage = makeStorage();
  const previousStorage = global.localStorage;
  global.localStorage = storage;
  const session = { id: 'session-a', messages: [], display: [] };
  const run = { token: 'run-a', stopped: false, abortController: new AbortController() };
  const state = { sessions: [session], activeSessionId: session.id, attachments: [], promptDrafts: new Map(), disposedSessionIds: new Set() };
  const prompt = { value: 'capture failure', focus() {} };
  const errors = [];
  let busy = false;
  let clearRunCalls = 0;
  const taskEvents = [];

  try {
    const workflow = submitWorkflow.createSubmitWorkflow({
      state,
      taskEvents: taskState.TASK_EVENTS,
      dispatchTaskEvent: (sessionId, event) => taskEvents.push({ sessionId, ...event }),
      $: id => id === 'prompt' ? prompt : null,
      isSessionBusy: () => busy,
      stopActiveRun: async () => {},
      toast: () => {},
      hasPendingUploads: () => false,
      updateSendAvailability: () => {},
      unlockDoneSound: () => {},
      saveConfig: () => {},
      ensureActiveRun: () => run,
      setSessionBusy: (sessionId, value) => { assert.strictEqual(sessionId, session.id); busy = !!value; },
      prepareUserAttachmentPreviews: async () => { throw new Error('capture exploded'); },
      clearActiveRun: () => { clearRunCalls += 1; },
      showRunError: (sessionId, error) => errors.push({ sessionId, error }),
    });

    await workflow.onSubmit({ preventDefault() {}, submitter: { id: 'sendBtn' } });
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].error.message, 'capture exploded');
    assert.strictEqual(jobWorkflow.loadPendingSubmit(session.id, { storage }), null);
    assert.strictEqual(busy, false);
    assert.strictEqual(clearRunCalls, 1, 'setup failures must release the active run through the same finally boundary as routed work');
    assert.deepStrictEqual(taskEvents.map(event => event.type), [
      taskState.TASK_EVENTS.TASK_ACCEPTED,
      taskState.TASK_EVENTS.ATTACHMENT_CAPTURE_STARTED,
      taskState.TASK_EVENTS.TASK_FAILED,
    ]);
  } finally {
    if (previousStorage === undefined) delete global.localStorage;
    else global.localStorage = previousStorage;
  }
}

function testAcceptedSubmissionIsDurableBeforeCanonicalUserCommit() {
  const storage = makeStorage();
  const submissionId = jobWorkflow.makeSubmissionId(() => 1000, () => 0.5);
  const saved = jobWorkflow.savePendingSubmit('session-a', {
    submissionId,
    stage: 'accepted',
    rawPromptText: 'recover me',
    submitMode: 'chat',
    userCommitted: false,
  }, { storage });

  assert.strictEqual(saved, true);
  const pending = jobWorkflow.loadPendingSubmit('session-a', { storage });
  assert.strictEqual(pending.version, jobWorkflow.PENDING_SUBMIT_VERSION);
  assert.strictEqual(pending.submissionId, submissionId);
  assert.strictEqual(jobWorkflow.pendingSubmitHasRecoverableInput(pending), true);
  assert.strictEqual(jobWorkflow.isPendingSubmissionCommitted([], pending), false);

  const messages = [{ role: 'user', content: 'recover me', rawText: 'recover me', submissionId }];
  assert.strictEqual(jobWorkflow.findPendingSubmissionMessage(messages, pending), messages[0]);
  assert.strictEqual(jobWorkflow.isPendingSubmissionCommitted(messages, pending), true);
}

function testAttachmentOnlySubmissionRemainsRecoverable() {
  const pending = jobWorkflow.normalizePendingSubmit({
    stage: 'accepted',
    promptText: '',
    rawPromptText: '',
    attachmentCount: 2,
    userCommitted: false,
  });
  assert.strictEqual(jobWorkflow.pendingSubmitHasRecoverableInput(pending), true);
}

function testDisposedSessionCannotRecreatePendingOwner() {
  const storage = makeStorage();
  const result = jobWorkflow.savePendingSubmit('deleted-session', { rawPromptText: 'late write' }, {
    storage,
    isSessionDisposed: () => true,
  });
  assert.strictEqual(result, false);
  assert.strictEqual(storage.data.size, 0);
}

function testJobSnapshotMustRetainFinalExecutionContractBeforeHandoff() {
  const storage = makeStorage();
  const durableJob = makeFinalExecutionJob();
  const full = sessionPersistence.safeSetJobStorage('chat:session-a', durableJob, { storage });
  assert.strictEqual(jobWorkflow.isRecoverableJobSnapshot(full, { id: 'chatjob-a', submissionId: 'submit-a' }), true);
  assert.strictEqual(jobWorkflow.isRecoverableJobSnapshot({
    ...durableJob,
    dispatchContract: undefined,
  }, { id: 'chatjob-a', submissionId: 'submit-a' }), false,
  'a payload alone cannot authorize final_execution recovery');
}

function testQuotaFallbackNeverReplacesARecoverableExecutionContract() {
  const key = 'image:quoted-edit';
  const fixture = makeExecutionFixture({
    operation: 'edit_image',
    prompt: '将引用图片改成蓝色',
    resources: [{ type: 'image', role: 'target', source: 'quoted', id: 'quoted-image', reference_id: 'quoted-ref' }],
  });
  const durableJob = {
    id: 'imgjob-quoted-edit',
    prompt: '将引用图片改成蓝色',
    mode: 'edit_image',
    requestPurpose: 'final_execution',
    submissionId: 'submit-quoted-edit',
    payload: { model: 'image-model', prompt: '将引用图片改成蓝色' },
    dispatchContract: fixture.dispatchContract,
    bindingEvidence: require('../../shared/dispatch-contract').bindingEvidenceFromMedia(fixture.executionResources),
  };
  const storage = makeStorage({ [key]: JSON.stringify(durableJob) });
  storage.setItem = (storedKey, value) => {
    const candidate = JSON.parse(value);
    if (candidate.dispatchContract) {
      const error = new Error('QuotaExceededError');
      error.name = 'QuotaExceededError';
      throw error;
    }
    storage.data.set(storedKey, String(value));
  };

  const saved = sessionPersistence.safeSetJobStorage(key, durableJob, { storage });
  assert.strictEqual(saved, null,
    'quota fallback must fail the update instead of storing a payload-less job shell');
  const retained = JSON.parse(storage.getItem(key));
  assert.strictEqual(jobWorkflow.isRecoverableJobSnapshot(retained, {
    id: durableJob.id, submissionId: durableJob.submissionId,
  }), true, 'the last valid quoted-image edit owner must remain resumable');
}

function testUndeliveredPendingSubmitIsPresentedAndClearedWithoutReplay() {
  const storage = makeStorage();
  const previousStorage = global.localStorage;
  global.localStorage = storage;
  const session = {
    id: 'session-a',
    messages: [{ role: 'user', content: 'draw two portraits' }],
    display: [{ id: 'pending-submit-submit-a', role: 'assistant', rawText: '正在准备请求', pending: true, responseIndex: '1' }],
  };
  const state = {
    sessions: [session], activeSessionId: session.id, taskStates: new Map(),
    activeRuns: new Map(), resumingJobs: new Set(), busySessions: new Set(),
  };
  const updates = [];
  const toasts = [];
  const busyStates = [];
  try {
    const lifecycle = taskLifecycle.createTaskLifecycle({
      state,
      taskState,
      setSessionBusy: (sessionId, busy) => {
        assert.strictEqual(sessionId, session.id);
        busyStates.push(!!busy);
        session.busy = !!busy;
      },
      updateSendAvailability: () => {},
    });
    jobWorkflow.savePendingSubmit(session.id, {
      submissionId: 'submit-a', stage: 'routing', rawPromptText: 'draw two portraits', responseIndex: 1,
    }, { storage });
    lifecycle.dispatchTaskEvent(session.id, {
      type: taskState.TASK_EVENTS.TASK_ACCEPTED, submissionId: 'submit-a',
    });
    lifecycle.dispatchTaskEvent(session.id, {
      type: taskState.TASK_EVENTS.ROUTING_STARTED, submissionId: 'submit-a',
    });
    assert.strictEqual(lifecycle.getTaskControls(session.id).sendAction, 'stop');

    const workflow = submitWorkflow.createSubmitWorkflow({
      state,
      taskEvents: taskState.TASK_EVENTS,
      dispatchTaskEvent: lifecycle.dispatchTaskEvent,
      updateSessionDisplayItem: (_sessionId, item, role, content, options) => {
        updates.push({ item, role, content, options });
        item.role = role;
        item.rawText = options.rawText;
        item.pending = options.pending;
      },
      persistSessionDisplay: () => {},
      findMessageNodeByDisplayItem: () => null,
      updateMessage: () => { throw new Error('a detached pending display must not require DOM access'); },
      toast: message => toasts.push(message),
      getEffectiveRoute: () => { throw new Error('undelivered recovery must not replay routing'); },
    });

    const discarded = workflow.discardUndeliveredPendingSubmit(session.id);
    lifecycle.finishSessionTask(session.id);
    assert.strictEqual(discarded.submissionId, 'submit-a');
    assert.strictEqual(jobWorkflow.loadPendingSubmit(session.id, { storage }), null,
      'a request without a server-owned job must be removed before the UI is made available again');
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(updates[0].options.pending, false);
    assert.match(updates[0].content, /停止自动重放/);
    assert.strictEqual(session.display[0].pending, false,
      'the page must replace the stale “recovering” indicator with an explicit manual-retry message');
    assert.strictEqual(lifecycle.getTaskState(session.id).phase, taskState.TASK_PHASES.FAILED,
      'discarding an undelivered recovery must terminally settle the canonical task state');
    assert.deepStrictEqual(lifecycle.getTaskControls(session.id), {
      isBusy: false, canSubmit: true, canStop: false, sendAction: 'submit',
    }, 'the composer must return from stop mode to submit mode after recovery is abandoned');
    assert.strictEqual(busyStates.at(-1), false,
      'the canonical busy projection must be released without requiring a manual stop');
    assert.deepStrictEqual(toasts, [updates[0].content]);
  } finally {
    if (previousStorage === undefined) delete global.localStorage;
    else global.localStorage = previousStorage;
  }
}

function testPendingOwnerYieldsOnlyToItsMatchingDurableHandoff() {
  const pending = {
    stage: 'handoff',
    jobKind: 'image',
    jobId: 'imgjob-a',
    submissionId: 'submit-a',
    rawPromptText: 'draw',
  };
  const imageJob = {
    id: 'imgjob-a', submissionId: 'submit-a', requestPurpose: 'final_execution',
    payload: { model: 'image-model', prompt: 'draw' },
    dispatchContract: makeDispatchContract({ operation: 'text_to_image', prompt: 'draw' }), bindingEvidence: [],
  };
  const chatJob = makeFinalExecutionJob({ id: 'chatjob-old', submissionId: 'submit-old' });
  assert.deepStrictEqual(jobWorkflow.findPendingSubmitHandoffJob(pending, { chatJob, imageJob }), { kind: 'image', job: imageJob });
  assert.strictEqual(jobWorkflow.findPendingSubmitHandoffJob(pending, { chatJob, imageJob: { ...imageJob, payload: null } }), null,
    'a payload-less display/local fallback must never outrank pending-submit');
  assert.strictEqual(jobWorkflow.findPendingSubmitHandoffJob(pending, { chatJob, imageJob: { ...imageJob, submissionId: 'submit-other' } }), null,
    'a durable job from another submission must never steal ownership');
  const agentPending = { ...pending, jobKind: 'agent', jobId: 'agentjob-a', submissionId: 'submit-agent' };
  const agentJob = { id: 'agentjob-a', kind: 'agent', submissionId: 'submit-agent' };
  assert.deepStrictEqual(jobWorkflow.findPendingSubmitHandoffJob(agentPending, { chatJob, imageJob, agentJob }), { kind: 'agent', job: agentJob });
  assert.strictEqual(jobWorkflow.findPendingSubmitHandoffJob(agentPending, { chatJob, imageJob, agentJob: { ...agentJob, submissionId: 'submit-other' } }), null,
    'an agent job from another submission must never steal ownership');

  const app = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');
  const resumeStart = app.indexOf('function resumeSessionJobs');
  const resumeEnd = app.indexOf('function resumeBackgroundSessionJobs', resumeStart);
  const resumeSource = app.slice(resumeStart, resumeEnd);
  assert.ok(app.includes('findPendingSubmitHandoffJob?.(pendingSubmit,{chatJob,imageJob,agentJob})'));
  assert.ok(resumeSource.includes('if(pendingSubmit&&!handoffOwner){if(!chatJob?.id&&!imageJob?.id){if(!agentJob?.id){getSubmitWorkflow().discardUndeliveredPendingSubmit?.(e);return void finishSessionTask(e)}}getSubmitWorkflow().clearPendingSubmit?.(e)}'),
    'a stale pending submit must be discarded only when no durable job exists; an available job must continue recovery');
  const batchIndex = resumeSource.indexOf('if(loadImageBatch(e))');
  const replayIndex = resumeSource.indexOf('shouldReplayAgentPendingSubmit?.(pendingSubmit,agentJob)');
  const legacyIndex = resumeSource.indexOf('if(pendingSubmit&&!handoffOwner)');
  assert.ok(batchIndex >= 0 && replayIndex > batchIndex && legacyIndex > replayIndex,
    'Agent pre-handoff replay must run after batch ownership and before legacy pending-submit cleanup');
  assert.ok(resumeSource.includes('!chatJob?.id&&!imageJob?.id&&getJobWorkflow().shouldReplayAgentPendingSubmit?.(pendingSubmit,agentJob)&&typeof getSubmitWorkflow().resumePendingSubmit==="function")return void getSubmitWorkflow().resumePendingSubmit(e)'),
    'only an unowned Agent submit may replay; chat/image/durable jobs and legacy pending records must keep their existing recovery');
}

function testExplicitCancellationIsNotRecoverablePageLeave() {
  assert.strictEqual(jobWorkflow.shouldPreservePendingSubmitOnError(new DOMException('stopped', 'AbortError'), { pageUnloading: false }, { stopped: true }), false);
  assert.strictEqual(jobWorkflow.shouldPreservePendingSubmitOnError(new DOMException('interrupted', 'AbortError'), { pageUnloading: false }, { stopped: false }), true,
    'an unexpected abort should remain recoverable when it was not an explicit stop');
  assert.strictEqual(jobWorkflow.shouldPreservePendingSubmitOnError(new Error('leave'), { pageUnloading: true }), true);
  const commitError = new Error('snapshot commit failed');
  commitError.preservePendingSubmit = true;
  assert.strictEqual(jobWorkflow.shouldPreservePendingSubmitOnError(commitError, { pageUnloading: false }), true);

  const app = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');
  const submit = fs.readFileSync(path.join(__dirname, '../../client/app/submit-workflow.js'), 'utf8');
  assert.ok(submit.includes('isSessionBusy(state.activeSessionId)||pendingActiveSubmit'),
    'a retained pending owner must block a later submission even if a transient error cleared the in-memory busy flag');
  const lifecycle = fs.readFileSync(path.join(__dirname, '../../client/app/task-lifecycle.js'), 'utf8');
  const stopStart = lifecycle.indexOf('async function stopSessionTask');
  const clearPending = lifecycle.indexOf("runCleanup('pending submission'", stopStart);
  const firstAwait = lifecycle.indexOf('await Promise.race', stopStart);
  assert.ok(clearPending > stopStart && clearPending < firstAwait, 'explicit stop must synchronously clear pending-submit before any asynchronous managed-job abort');
  assert.ok(app.includes('function stopActiveRun(e=state.activeSessionId){try{getProblemFeedbackWorkflow()?.suppressForStop?.()}catch{}return getTaskLifecycleController().stopSessionTask(e)}'),
    'the browser composition root must delegate explicit stop to the shared lifecycle controller');
}

function testSubmitWorkflowOnlyHandsOffAgentJobs() {
  const submit = fs.readFileSync(path.join(__dirname, '../../client/app/submit-workflow.js'), 'utf8');
  const editor = fs.readFileSync(path.join(__dirname, '../../client/app/image-editor-workflow.js'), 'utf8');
  const regenerate = fs.readFileSync(path.join(__dirname, '../../client/app/regenerate-workflow.js'), 'utf8');
  const image = fs.readFileSync(path.join(__dirname, '../../client/app/image-workflow.js'), 'utf8');

  assert.ok(submit.includes('jobKind:"agent"'), 'ordinary submit must hand off only an Agent job');
  assert.ok(!submit.includes('jobKind:"image"') && !submit.includes('jobKind:"chat"'),
    'ordinary submit must not retain legacy image or chat handoff branches');
  assert.ok(!submit.includes('sendImage(') && !submit.includes('sendChat(') && !submit.includes('sendImageBatch('),
    'ordinary submit must not retain legacy dispatch calls');

  const editJobId = editor.indexOf('const editJobId');
  const editDispatch = editor.indexOf('clientJobId: editJobId', editJobId);
  assert.ok(editJobId >= 0 && editDispatch > editJobId,
    'explicit image editing must preallocate one durable job id and pass it to the image job');
  assert.match(regenerate, /prepareHandoff\("image",makeClientImageJobId\?\.\(\)\)/,
    'forced image regeneration must preallocate one durable image job id');
  assert.match(regenerate, /clientJobId:jobId/,
    'forced image regeneration must forward the same preallocated job id');
  assert.match(image, /clientImageJobId\s*=\s*prepared\.jobId\s*\|\|\s*t\.clientJobId\s*\|\|\s*makeClientImageJobId\(\)/,
    'image generation and editing must reuse the durable preallocated job id');
  assert.strictEqual((image.match(/const e\s*=\s*clientImageJobId;/g) || []).length, 2,
    'generation and edit must both reuse the durable preallocated image job id');
}

function testTerminalPreflightCommitsBeforeOwnerClear() {
  const submit = fs.readFileSync(path.join(__dirname, '../../client/app/submit-workflow.js'), 'utf8');
  const finishStart = submit.indexOf('const finishPreflightReply=');
  const persistIndex = submit.indexOf('await persistPendingTerminalMessages()', finishStart);
  const commitIndex = submit.indexOf('commitTerminalEvent(meta.terminalEvent||taskEvents.TASK_COMPLETED_COMMITTED', persistIndex);
  const clearIndex = submit.indexOf('clearPendingSubmit(sessionId)', commitIndex);
  assert.ok(finishStart >= 0 && persistIndex > finishStart && commitIndex > persistIndex && clearIndex > commitIndex,
    'terminal preflight replies must persist their message, commit the terminal event, then clear pending ownership');
  assert.match(submit, /const preservePendingSubmit=.*shouldPreservePendingSubmitOnError/,
    'submit failures must classify recoverable pending ownership through the shared lifecycle policy');
  assert.ok(!submit.includes('pendingClarification') && !submit.includes('clarificationSlots'),
    'terminal preflight must not retain legacy clarification state');
}

function testTerminalManagedJobErrorsReleaseRecoveryOwners() {
  const terminal = jobWorkflow.makeTerminalJobError('upstream rejected');
  assert.strictEqual(terminal.name, 'JobTerminalError');
  assert.strictEqual(terminal.terminalJob, true);

  const chat = fs.readFileSync(path.join(__dirname, '../../client/app/chat-workflow.js'), 'utf8');
  const image = fs.readFileSync(path.join(__dirname, '../../client/app/image-workflow.js'), 'utf8');
  const resume = fs.readFileSync(path.join(__dirname, '../../client/app/job-resume-workflow.js'), 'utf8');
  assert.ok(chat.includes('if(e?.terminalJob){f&&clearChatJob(i);throw e}'), 'terminal chat failures must not leave an auto-resuming failed job');
assert.match(image, /const rejectedBeforeJob\s*=\s*!p\s*&&\s*statusCode\s*>=\s*400\s*&&\s*statusCode\s*<\s*500/,
    'pre-job 4xx responses must be distinguishable from ambiguous transport failures');
  assert.match(image, /const terminalJobFailure\s*=\s*e\?\.terminalJob\s*===?\s*true/,
    'terminal job errors must be classified before rendering');
  assert.match(image, /const renderFailure\s*=\s*rejectedBeforeJob\s*\|\|\s*terminalJobFailure[\s\S]{0,1600}?clearDurableImageJob\(\)[\s\S]{0,1600}?throw e;?\s*\}/,
    'terminal and rejected image failures must not leave an auto-resuming failed job');
  assert.match(resume, /terminal\s*&&\s*\(\s*clearImageJob\(e\),\s*\(taskOutcome\s*=\s*"failed"\),\s*\(taskError\s*=\s*t\)\s*\)/);
  assert.match(resume, /terminal\s*&&\s*\(\s*clearChatJob\(e\),\s*\(taskOutcome\s*=\s*"failed"\),\s*\(taskError\s*=\s*t\)\s*\)/);
  assert.match(resume, /taskOutcome\s*\?\s*settleSessionTask\(e,\s*\{\s*\.\.\.options/,
    'terminal recovery failures must settle the canonical task before releasing transient owners');
  assert.ok((resume.match(/n\s*=\s*completedJobData\(existingJob\)/g) || []).length >= 2,
    'polling an already failed image job must classify it as terminal instead of trying to restart the same failed id forever');
}

function testImageCompletionCommitsBeforeClearingRecoveryOwner() {
  const image = fs.readFileSync(path.join(__dirname, '../../client/app/image-workflow.js'), 'utf8');
  const resume = fs.readFileSync(path.join(__dirname, '../../client/app/job-resume-workflow.js'), 'utf8');
  const normalSave = image.indexOf('await saveSessionMessages(n, i.messages || []);');
  const clear = image.indexOf('(t.skipDurableSnapshot || clearDurableImageJob(), notifyInterfaceCompleted(), playDoneSound());', normalSave);
  assert.ok(normalSave >= 0 && clear > normalSave,
    'normal image completion must durably save its reconciled canonical message before clearing its job and publishing completion');
  const resumeSave = resume.indexOf('(await saveSessionMessages(e, completedSession.messages || []));');
  const resumeDispose = resume.indexOf('disposeManagedJob("image", s.id)', resumeSave);
  const resumeClear = resume.indexOf('clearImageJob(e)', resumeDispose);
  assert.ok(
    resumeSave >= 0 && resumeDispose > resumeSave && resumeClear > resumeDispose,
    'resumed image completion must durably commit reconciliation, dispose the consumed server job, then clear its recovery owner',
  );
}

function testAgentPendingSubmitReplayRequiresOwnershipAndUnacceptedState() {
  const base = {
    submissionId: 'submit-agent', jobKind: 'agent', jobId: 'agentjob-replay',
    promptText: '继续', rawPromptText: '继续', stage: 'handoff',
  };
  assert.strictEqual(jobWorkflow.shouldReplayAgentPendingSubmit({ ...base, jobKind: 'chat' }, null), false,
    'non-Agent handoffs must keep their existing recovery');
  assert.strictEqual(jobWorkflow.shouldReplayAgentPendingSubmit({ ...base, promptText: '', rawPromptText: '' }, null), false,
    'a pending record without recoverable input must not replay');
  assert.strictEqual(jobWorkflow.shouldReplayAgentPendingSubmit({ ...base, stage: 'accepted' }, null), true,
    'an Agent submission interrupted before handoff may be replayed safely');
  assert.strictEqual(jobWorkflow.shouldReplayAgentPendingSubmit({ ...base, stage: 'preparing' }, { id: 'agentjob-old' }), false,
    'a pre-handoff pending record must not override a different durable Agent job');
  assert.strictEqual(jobWorkflow.shouldReplayAgentPendingSubmit({ ...base, stage: 'preparing' }, { id: 'agentjob-replay', kind: 'agent', handoffAccepted: false }), true,
    'a second refresh while the same unaccepted Agent job is preparing must keep replaying that job id');
  assert.strictEqual(jobWorkflow.shouldReplayAgentPendingSubmit(base, null), true,
    'a handoff snapshot missing locally may still be replayed with the same job id');
  assert.strictEqual(jobWorkflow.shouldReplayAgentPendingSubmit(base, { id: 'agentjob-replay', kind: 'agent', handoffAccepted: false }), true,
    'an unaccepted Agent handoff must be re-posted with the same job id');
  assert.strictEqual(jobWorkflow.shouldReplayAgentPendingSubmit(base, { id: 'agentjob-replay', kind: 'agent', handoffAccepted: true }), false,
    'an accepted Agent job must resume by reading server state instead of re-posting');
  assert.strictEqual(jobWorkflow.shouldReplayAgentPendingSubmit(base, { id: 'agentjob-other', kind: 'agent', handoffAccepted: false }), false,
    'a mismatched Agent snapshot must never be replayed');
}

module.exports = [
  testAcceptedOwnerMarksBusyBeforeAttachmentCaptureAndStopsCleanly,
  testAttachmentCaptureFailureUsesUnifiedLifecycleCleanup,
  testAcceptedSubmissionIsDurableBeforeCanonicalUserCommit,
  testAttachmentOnlySubmissionRemainsRecoverable,
  testDisposedSessionCannotRecreatePendingOwner,
  testJobSnapshotMustRetainFinalExecutionContractBeforeHandoff,
  testQuotaFallbackNeverReplacesARecoverableExecutionContract,
  testUndeliveredPendingSubmitIsPresentedAndClearedWithoutReplay,
  testPendingOwnerYieldsOnlyToItsMatchingDurableHandoff,
  testAgentPendingSubmitReplayRequiresOwnershipAndUnacceptedState,
  testExplicitCancellationIsNotRecoverablePageLeave,
  testSubmitWorkflowOnlyHandsOffAgentJobs,
  testTerminalPreflightCommitsBeforeOwnerClear,
  testTerminalManagedJobErrorsReleaseRecoveryOwners,
  testImageCompletionCommitsBeforeClearingRecoveryOwner,
];
