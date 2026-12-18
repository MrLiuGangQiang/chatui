'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const runs = require('../../client/app/runs');

function assertAssetVersionAtLeast(index, assetPath, minimum) {
  const marker = `${assetPath}?v=`;
  const markerIndex = index.indexOf(marker);
  assert.ok(markerIndex >= 0, `${assetPath} must be loaded with a cache version`);

  const match = index.slice(markerIndex + marker.length).match(/^(\d+)\.(\d+)\.(\d+)/);
  assert.ok(match, `${assetPath} cache version must begin with a numeric semantic version`);
  const actual = match.slice(1, 4).map(Number);
  const comparison = actual.reduce((result, value, position) => (
    result || Math.sign(value - minimum[position])
  ), 0);
  assert.ok(
    comparison >= 0,
    `${assetPath} cache version ${actual.join('.')} must be at least ${minimum.join('.')}`,
  );
}

function stateWithRun(run = null) {
  return {
    activeRuns: new Map(run ? [['session-a', run]] : []),
    resumingJobs: new Set(),
  };
}

function testLiveRunOwnsPendingSubmitAcrossSessionSwitches() {
  const run = runs.makeRun('session-a', () => 1, () => 0.5);
  const state = stateWithRun(run);

  assert.strictEqual(runs.isLiveRun(run), true);
  assert.strictEqual(runs.beginPendingSubmitResume(state, 'session-a'), '', 'an in-memory route/chat run must remain the sole owner after switching back');
  assert.deepStrictEqual([...state.resumingJobs], [], 'blocked recovery must not leave a stale resume marker');
}

function testPendingSubmitRecoveryIsSingleFlightAfterReload() {
  const state = stateWithRun();
  const firstKey = runs.beginPendingSubmitResume(state, 'session-a');

  assert.strictEqual(firstKey, 'submit:session-a');
  assert.strictEqual(runs.beginPendingSubmitResume(state, 'session-a'), '', 'repeated switch/visibility recovery must not start a second pending submit');
  runs.finishPendingSubmitResume(state, 'session-a');
  assert.strictEqual(runs.beginPendingSubmitResume(state, 'session-a'), 'submit:session-a', 'recovery ownership should be reusable after the prior attempt finishes');
  runs.finishPendingSubmitResume(state, 'session-a');
}

function testStoppedOrAbortedRunDoesNotBlockDurableRecovery() {
  const stopped = runs.makeRun('session-a', () => 2, () => 0.5);
  stopped.stopped = true;
  assert.strictEqual(runs.isLiveRun(stopped), false);

  const aborted = runs.makeRun('session-a', () => 3, () => 0.5);
  aborted.abortController.abort();
  assert.strictEqual(runs.isLiveRun(aborted), false);

  const state = stateWithRun(aborted);
  assert.strictEqual(runs.beginPendingSubmitResume(state, 'session-a'), 'submit:session-a');
  runs.finishPendingSubmitResume(state, 'session-a');
}

function testPendingSessionDomCacheUsesStableOwnershipIdentity() {
  const root = path.join(__dirname, '../..');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const signatureStart = app.indexOf('function sessionDomCacheSignature(');
  const signatureEnd = app.indexOf('function sessionNeedsDomContinuity(', signatureStart);
  const signatureSource = app.slice(signatureStart, signatureEnd);
  const sessionDomCacheSignature = vm.runInNewContext(`(${signatureSource})`, {
    messagesDomSignature: messages => JSON.stringify(messages || []),
  });
  const before = {
    messages: [{ role: 'user', content: 'question' }],
    display: [{ id: 'pending-submit-a', role: 'assistant', rawText: 'pending before handoff', html: '<div>old</div>', reasoningText: '', pending: '1', responseIndex: '', jobId: '' }],
  };
  const afterStreamUpdate = {
    messages: [{ role: 'user', content: 'question' }],
    display: [{ id: 'pending-submit-a', role: 'assistant', rawText: 'partial answer', html: '<div>new</div>', reasoningText: 'thinking', pending: '1', responseIndex: '1', jobId: 'chatjob-a' }],
  };

  assert.strictEqual(sessionDomCacheSignature(before), sessionDomCacheSignature(afterStreamUpdate), 'mutable pending text, reasoning, indexes, and handoff metadata must reconcile into the cached node instead of invalidating the whole DOM');
  assert.notStrictEqual(sessionDomCacheSignature(before), sessionDomCacheSignature({ ...afterStreamUpdate, messages: [...afterStreamUpdate.messages, { role: 'assistant', content: 'done' }] }), 'canonical history changes must invalidate a stale pending DOM cache');
  assert.notStrictEqual(sessionDomCacheSignature(before), sessionDomCacheSignature({ ...afterStreamUpdate, display: [{ ...afterStreamUpdate.display[0], id: 'pending-submit-b' }] }), 'a different pending owner must not reuse another task DOM');
  assert.notStrictEqual(sessionDomCacheSignature(before), sessionDomCacheSignature({ ...afterStreamUpdate, display: [{ ...afterStreamUpdate.display[0], pending: '0' }] }), 'completion must invalidate the pending-only cache projection');

  const discardStart = app.indexOf('function discardSessionDomCacheEntry(');
  const discardEnd = app.indexOf('function captureActiveSessionDom(', discardStart);
  const discardSource = app.slice(discardStart, discardEnd);
  const sessionDomCache = new Map([['session-a', { fragment: { containsBlobUrls: true } }]]);
  const discardSessionDomCacheEntry = vm.runInNewContext(`(${discardSource})`, { sessionDomCache });
  assert.doesNotThrow(() => discardSessionDomCacheEntry('session-a'), 'cache invalidation must not call a resource-lifecycle method that the cache does not own');
  assert.strictEqual(sessionDomCache.has('session-a'), false);
  assert.ok(!discardSource.includes('revokeObjectUrlsInNode'), 'shared media object URLs remain owned by the media workflow, not by detached DOM cache entries');
  assert.ok(app.includes('t&&(sessionNeedsDomContinuity(t)?captureActiveSessionDom(t.id):discardSessionDomCacheEntry(t.id))'), 'only sessions with an active durable task owner should retain detached DOM');
}

function testDisplayItemRemovalIsSessionOwned() {
  const root = path.join(__dirname, '../..');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const start = app.indexOf('function removeDisplayItemNode(');
  const end = app.indexOf('function takePendingLiveItem(', start);
  assert.ok(start >= 0 && end > start, 'the display-node removal helper must exist');
  const source = app.slice(start, end);
  const removed = [];
  const context = {
    state: { activeSessionId: 'session-active' },
    findMessageNodeByDisplayItem: () => ({ remove: () => removed.push('removed') }),
  };
  vm.runInNewContext(source + '; removeDisplayItemNode({ id: \'display-a\' }, \'session-background\'); removeDisplayItemNode({ id: \'display-a\' }, \'session-active\');', context);
  assert.deepStrictEqual(removed, ['removed'], 'only the active session may remove a matching DOM node');
  assert.ok(app.includes('o.forEach(item=>removeDisplayItemNode(item,e))'), 'pending chat cleanup must pass its owning session');
  assert.ok(app.includes('r.forEach(item=>removeDisplayItemNode(item,e))'), 'pending chat-job cleanup must pass its owning session');
  assert.ok(app.includes('o.removedDisplayItems?.forEach(item=>removeDisplayItemNode(item,e))'), 'image reconciliation cleanup must pass its owning session');
}

function testSessionSwitchRecoveryRebindsWithoutDuplicateExecution() {
  const root = path.join(__dirname, '../..');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const submit = fs.readFileSync(path.join(root, 'client/app/submit-workflow.js'), 'utf8');
  const agent = fs.readFileSync(path.join(root, 'client/app/agent-workflow.js'), 'utf8');
  const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

  const resumeStart = app.indexOf('function resumeSessionJobs');
  const activeRunGuard = app.indexOf('isLiveRun?.(liveRun)', resumeStart);
  const durableJobLookup = app.indexOf('const liveImageJob=loadImageJob(e),liveChatJob=loadLatestChatJob(e)', resumeStart);
  const pendingSubmitLookup = app.indexOf('const pendingSubmit=', resumeStart);
  assert.ok(resumeStart >= 0 && activeRunGuard > resumeStart && durableJobLookup > activeRunGuard && pendingSubmitLookup > durableJobLookup, 'a live run may inspect its own durable job only to rebind UI, but must return before pending-submit or recovery replay');
  assert.ok(app.includes('liveRun.jobIds?.has(`image:${liveImageJob.id}`)') && app.includes('liveRun.jobIds?.has(`chat:${liveChatJob.id}`)'), 'live-run rebinding must be restricted to job ids already owned by that run');
  assert.ok(submit.includes('beginPendingSubmitResume?.(deps.state, sessionId)') && submit.includes('finishPendingSubmitResume?.(deps.state, sessionId)'), 'pending-submit recovery must hold a per-session single-flight owner');
  assert.ok(app.includes('if(pendingSubmit&&!handoffOwner){if(!chatJob?.id&&!imageJob?.id)'), 'a stale pending-submit record must not discard an available durable chat or image job');
  assert.ok(app.includes('getSubmitWorkflow().clearPendingSubmit?.(e)}handoffOwner&&'), 'an available durable job must clear the stale pending-submit record and continue recovery');
  assert.ok(agent.includes('context.sessionId === state.activeSessionId') && agent.includes('deps.findMessageNodeByDisplayItem(context.liveItem)') && agent.includes('cached.isConnected === false'), 'Agent rendering must rebind only its active session node after switching back');
  assert.ok(agent.includes("deps.updateLiveDisplay(context.sessionId, context.liveItem, 'assistant', html") && agent.includes("deps.updateLiveDisplay(context.sessionId, context.liveItem, 'assistant', value"),
    'Agent trace and token updates must target the currently rendered display item, not a detached pre-switch node');
  assert.ok(app.includes('isImagePendingDisplayItem,addDisplayItemNode,insertMessageNodeAtDisplayPosition,addMessage'),
    'pending display restoration must receive the canonical DOM position reconciler');
  assertAssetVersionAtLeast(index, 'runs.js', [1, 2, 66]);
  assertAssetVersionAtLeast(index, 'submit-workflow.js', [1, 5, 4]);
  assertAssetVersionAtLeast(index, 'app.js', [2, 3, 1]);
  assertAssetVersionAtLeast(index, 'chatui.bundle.js', [1, 3, 161]);
}

module.exports = [
  testLiveRunOwnsPendingSubmitAcrossSessionSwitches,
  testPendingSubmitRecoveryIsSingleFlightAfterReload,
  testStoppedOrAbortedRunDoesNotBlockDurableRecovery,
  testPendingSessionDomCacheUsesStableOwnershipIdentity,
  testDisplayItemRemovalIsSessionOwned,
  testSessionSwitchRecoveryRebindsWithoutDuplicateExecution,
];
