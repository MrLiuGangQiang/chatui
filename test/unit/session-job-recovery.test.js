'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

function testBackgroundSessionsResumeAndShowBusyStateAfterRestore() {
  const app = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');
  const bootstrap = fs.readFileSync(path.join(__dirname, '../../client/app/bootstrap-workflow.js'), 'utf8');
  const index = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');

  const runtime = fs.readFileSync(path.join(__dirname, '../../client/app/runtime.js'), 'utf8');
  assert.ok(runtime.includes('createRuntimeFreshnessGuard'), 'runtime helpers must expose a single-flight freshness guard');
  assert.ok(app.includes('createRuntimeFreshnessGuard') && app.includes('ensureRuntimeCurrent'),
    'the browser app must instantiate and wire the runtime freshness guard');
  const workflowFactory = name => {
    const start = app.indexOf('function ' + name + '()');
    const end = app.indexOf('function ', start + 10);
    return start >= 0 ? app.slice(start, end > start ? end : start + 5000) : '';
  };
  for (const name of ['getSubmitWorkflow', 'getImageWorkflow', 'getImageBatchWorkflow', 'getRegenerateWorkflow', 'getImageEditorWorkflow']) {
    assert.ok(workflowFactory(name).includes('ensureRuntimeCurrent'),
      name + ' must receive the runtime freshness guard before dispatching a managed job');
  }
  const resumeStart = app.indexOf('function resumeSessionJobs');
  const resumeGuard = app.indexOf('await ensureRuntimeCurrent()', resumeStart);
  const liveRunGuard = app.indexOf('isLiveRun?.(liveRun)', resumeStart);
  assert.ok(resumeStart >= 0 && resumeGuard > resumeStart && resumeGuard < liveRunGuard,
    'resumeSessionJobs must verify runtime identity before rebinding or resuming any managed job');
  const backgroundStart = app.indexOf('function resumeBackgroundSessionJobs');
  const backgroundGuard = app.indexOf('await ensureRuntimeCurrent()', backgroundStart);
  const backgroundLoop = app.indexOf('state.sessions.forEach', backgroundStart);
  assert.ok(backgroundStart >= 0 && backgroundGuard > backgroundStart && backgroundGuard < backgroundLoop,
    'background resume must verify runtime identity before marking sessions busy or resuming jobs');
  const refreshStart = app.indexOf('function refreshActiveSessionOnReturn');
  const refreshGuard = app.indexOf('await ensureRuntimeCurrent()', refreshStart);
  const refreshResume = app.indexOf('resumeBackgroundSessionJobs', refreshStart + 10);
  assert.ok(refreshStart >= 0 && refreshGuard > refreshStart && refreshGuard < refreshResume,
    'returning to a stale page must reload before background or active-session recovery');

  assert.ok(app.includes('function resumeBackgroundSessionJobs(options={})'), 'app should coordinate resume work for non-active sessions after a restore');
  assert.ok(app.includes('function clearChatJob(e=state.activeSessionId){const stored=loadChatJob(e,{skipCleanup:!0}),display=loadDisplayChatJob(e),refs=[stored,display]'),
    'missing-job cleanup must remove both localStorage and display-only fallback pointers so refresh cannot repeat a 404');
  assert.ok(app.includes('a=getSubmitWorkflow().loadPendingSubmit?.(e.id),i=loadImageBatch(e.id);if(!s?.id&&!n?.id&&!a&&!i&&!hasRecoverablePendingChat(e.id))return;setSessionBusy(e.id,!0),e.id!==t&&resumeSessionJobs(e.id,{runtimeChecked:!0}),e.id===t&&resumeSessionJobs(e.id,{runtimeChecked:!0})'),
    'startup recovery must treat a durable multi-image batch as first-class work and resume the active session too');
  assert.ok(app.includes('function hasRecoverablePendingChat(e){const t=state.sessions.find(s=>s.id===e);return !!getJobWorkflow().hasRecoverablePendingChatJob?.(t?.display||[],{isImagePendingDisplayItem})}'),
    'a display-only chatjob projection must trigger recovery even without a localStorage job pointer');
  assert.ok(app.includes('const t=!!(loadImageJob(e)?.id||loadLatestChatJob(e)?.id)||hasRecoverablePendingChat(e);'),
    'returning to the foreground must also retry display-only chat recovery');
  assert.ok(app.includes('resumeBackgroundSessionJobs({runtimeChecked:!0});if(!e)return;'), 'returning to the page should also retry background-session recovery after one runtime check');
  assert.ok(app.includes('resumeBackgroundSessionJobs:resumeBackgroundSessionJobs'), 'bootstrap must receive the background-session recovery dependency');
  assert.ok(bootstrap.includes('await loadSessions(),await reconcileRuntimeUpgrade?.(),resumeBackgroundSessionJobs(),loadReasoningPreference()'), 'startup should reconcile the runtime before restoring background jobs');
  const jobResume = fs.readFileSync(path.join(__dirname, '../../client/app/job-resume-workflow.js'), 'utf8');
  const submit = fs.readFileSync(path.join(__dirname, '../../client/app/submit-workflow.js'), 'utf8');
  const batchWorkflow = fs.readFileSync(path.join(__dirname, '../../client/app/image-batch-workflow.js'), 'utf8');
  const regenerate = fs.readFileSync(path.join(__dirname, '../../client/app/regenerate-workflow.js'), 'utf8');
  assert.ok(app.includes('resumePendingSubmit:e=>getSubmitWorkflow().resumePendingSubmit?.(e),loadPendingSubmit:e=>getSubmitWorkflow().loadPendingSubmit?.(e)'),
    'the app must wire batch resume back to pending-submit recovery for the pre-snapshot refresh window');
  assert.ok(app.includes('ensureActiveRun,loadImageJob'),
    'background recovery must pass ensureActiveRun so every resumed session owns a cancellable run');
  assert.ok(jobResume.includes('signal: resumeRun?.abortController?.signal') && jobResume.includes("runToken: resumeRun?.token"),
    'resumed SSE and live updates must bind the active run signal and token');
  assert.ok(jobResume.includes('missingDurableChild') && jobResume.includes('return await resumePendingSubmit(e)'),
    'an incomplete child durable set must delegate to pending-submit recovery instead of querying an unowned child');
  assert.strictEqual((jobResume.match(/appendIntentStatusHtml\(currentHtml, status\) \|\| pendingFeedbackHtml\(status\)/g) || []).length, 2,
    'timed image and chat resume updates must overwrite the status line in the existing reasoning surface');
  assert.ok(batchWorkflow.includes('storageCore.safeSetJsonStorage?.(root.localStorage, key, child.durableJob)')
    && batchWorkflow.includes('onDurableHandoff?.(batchJobId'),
    'batch ownership must be released only after every child snapshot is durable and the single server batch has been accepted');
  assert.ok(regenerate.includes('onInterfaceCompleted:completion=>task.interfaceCompleted(completion)'),
    'regenerated batches must complete through the single parent batch identity');
  assert.ok(index.includes('bootstrap-workflow.js?v=2.1.5-model-reasoning-defaults')
    && index.includes('job-resume-workflow.js?v=1.3.11-unified-reasoning-resume')
    && index.includes('image-batch-workflow.js?v=1.0.6-action-lifecycle')
    && index.includes('submit-workflow.helpers.js?v=1.5.2-batch-dispatch-projection')
    && index.includes('image-task-preparation.js?v=1.0.0-shared-image-prep')
    && index.includes('app.js?v=2.4.6-model-reasoning-defaults'),
  'runtime entry assets should receive cache-version updates with the recovery fix');
}

module.exports = [testBackgroundSessionsResumeAndShowBusyStateAfterRestore];
