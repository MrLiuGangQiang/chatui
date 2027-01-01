const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const staticBundle = require('../../server/services/static-bundle.service');
const staticHttp = require('../../server/http/static');
const staticPathUtils = require('../../server/http/static-path-utils');

function withTempBundleRoot(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-static-bundle-'));
  try {
    fs.mkdirSync(path.join(root, 'styles'), { recursive: true });
    fs.mkdirSync(path.join(root, 'client'), { recursive: true });
    fs.writeFileSync(path.join(root, 'styles/app.css'), '.hero{background:url(icons/bg.svg?v=1)}\n', 'utf8');
    fs.writeFileSync(path.join(root, 'client/app.js'), 'window.ChatUI={};\n', 'utf8');
    fs.writeFileSync(path.join(root, 'index.html'), `<!doctype html>
<template id="chatuiAssetManifest">
  <link rel="preload stylesheet" href="styles/app.css?v=1">
  <link rel="stylesheet" href="/assets/chatui.bundle.css?v=ignored">
  <link rel="stylesheet" href="https://cdn.example.com/remote.css">
  <script src="./client/app.js?v=2"></script>
  <script src="/assets/chatui.bundle.js?v=ignored"></script>
  <script src="data:text/javascript,console.log(1)"></script>
</template>`, 'utf8');
    return run(root, `${root}${path.sep}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testStaticPathUtilitiesPreserveTraversalAndHashingGuards() {
  const root = path.join(os.tmpdir(), 'chatui-static-root');
  const rootWithSep = `${root}${path.sep}`;
  assert.strictEqual(staticPathUtils.safeJoin(root, rootWithSep, '/client/app.js?v=1'), path.join(root, 'client/app.js'));
  assert.strictEqual(staticPathUtils.safeJoin(root, rootWithSep, '/%2e%2e/secret.txt'), null);
  assert.strictEqual(staticPathUtils.safeJoin(root, rootWithSep, '/%E0%A4%A'), null, 'malformed encoded paths must fail closed');
  assert.strictEqual(staticPathUtils.sha1('abc'), 'a9993e364706816aba3e25717850c26c9cd0d89d');
}

function testStaticBundleManifestParsesLocalEntriesOnly() {
  withTempBundleRoot((root, rootWithSep) => {
    const css = staticBundle.parseAssetManifest(root, rootWithSep, 'css');
    const js = staticBundle.parseAssetManifest(root, rootWithSep, 'js');

    assert.strictEqual(css.length, 1);
    assert.strictEqual(css[0].href, 'styles/app.css?v=1');
    assert.strictEqual(css[0].urlPath, '/styles/app.css');
    assert.strictEqual(css[0].filePath, path.join(root, 'styles/app.css'));

    assert.strictEqual(js.length, 1);
    assert.strictEqual(js[0].href, './client/app.js?v=2');
    assert.strictEqual(js[0].urlPath, '/client/app.js');
  });
}

function testStaticBundleHelpersBuildExpectedBodyAndMetadata() {
  withTempBundleRoot((root, rootWithSep) => {
    assert.strictEqual(staticBundle.contentTypeForBundle('css'), 'text/css; charset=utf-8');
    assert.strictEqual(staticBundle.contentTypeForBundle('js'), 'application/javascript; charset=utf-8');
    assert.strictEqual(staticBundle.bundleCacheKey('css', 'sig'), 'css:sig');
    assert.strictEqual(staticBundle.resolveBundleEntry(root, rootWithSep, '../secret.css'), null);

    const cssMeta = staticBundle.bundleMetadata(root, rootWithSep, 'css');
    assert.strictEqual(cssMeta.entries.length, 1);
    assert.ok(/^"[a-f0-9]{32}"$/.test(cssMeta.etag), 'bundle metadata should expose stable quoted etag');

    const cssBody = staticBundle.buildBundleBody(cssMeta.entries, 'css').toString('utf8');
    assert.ok(cssBody.includes('/* /styles/app.css */'));
    assert.ok(cssBody.includes('url(/styles/icons/bg.svg?v=1)'), 'relative CSS urls should be rewritten against source asset path');

    const jsBody = staticBundle.buildBundleBody(staticBundle.parseAssetManifest(root, rootWithSep, 'js'), 'js').toString('utf8');
    assert.ok(jsBody.includes(';\n/* /client/app.js */'));
    assert.ok(jsBody.includes('window.ChatUI={}'));

    const rewritten = staticHttp.rewriteBundleUrls(
      '<link rel="stylesheet" href="./assets/chatui.bundle.css?v=old"><script src="./assets/chatui.bundle.js?v=old"></script>',
      root,
      rootWithSep,
    );
    assert.match(rewritten, new RegExp(`chatui\\.bundle\\.css\\?v=${staticBundle.bundleRevision(root, rootWithSep, 'css')}`));
    assert.match(rewritten, new RegExp(`chatui\\.bundle\\.js\\?v=${staticBundle.bundleRevision(root, rootWithSep, 'js')}`));

    const firstRevision = staticBundle.bundleRevision(root, rootWithSep, 'js');
    fs.appendFileSync(path.join(root, 'client/app.js'), 'window.ChatUIRevision=2;\n', 'utf8');
    const secondRevision = staticBundle.bundleRevision(root, rootWithSep, 'js');
    assert.notStrictEqual(secondRevision, firstRevision, 'changing a bundled source must automatically change its URL revision');
  });
}

function testHeavyMarkdownEnhancementsAreDeferredFromPrimaryBundle() {
  assert.deepStrictEqual(staticBundle.DEFERRED_MARKDOWN_SCRIPT_PATHS, [
    '/vendor/highlight-common.min.js',
    '/vendor/katex.min.js',
  ]);
  for (const asset of staticBundle.DEFERRED_MARKDOWN_SCRIPT_PATHS) {
    assert.ok(!staticBundle.MARKDOWN_CORE_SCRIPT_PATHS.includes(asset), `${asset} must not be concatenated into chatui.bundle.js`);
  }
  const loader = fs.readFileSync(path.join(__dirname, '../../client/app/markdown/dependency-loader.js'), 'utf8');
  assert.match(loader, /local: '\.\/vendor\/highlight-common\.min\.js'/, 'highlight.js must remain available from the self-hosted dependency loader');
  assert.match(loader, /local: '\.\/vendor\/katex\.min\.js'/, 'KaTeX must remain available from the self-hosted dependency loader');
}

function testManifestLoadsRuntimeContractsInDependencyOrder() {
  const root = path.join(__dirname, '..', '..');
  const entries = staticBundle.parseAssetManifest(root, `${root}${path.sep}`, 'js');
  const paths = entries.map(entry => entry.urlPath);
  const indexOf = filePath => paths.indexOf(filePath);

  const registryIndex = indexOf('/client/runtime/module-registry.js');
  const responsesOutputIndex = indexOf('/shared/responses-output.js');
  const taskContinuityIndex = indexOf('/shared/task-continuity.js');
  const textHashIndex = indexOf('/client/core/text-hash.js');
  const imageExecutionIndex = indexOf('/client/core/image-execution.js');
  const imageRouteContextIndex = indexOf('/client/core/image-route-context.js');
  const attachmentsIndex = indexOf('/client/core/attachments.js');
  const capabilityRegistryIndex = indexOf('/shared/capability-registry.js');
  const dispatchContractIndex = indexOf('/shared/dispatch-contract.js');
  const resourceIdentityIndex = indexOf('/client/core/resource-identity.js');
  const coreIndex = indexOf('/client/core/browser.js');
  const messagePrimitivesIndex = indexOf('/client/core/message-primitives.js');
  const fileInputsIndex = indexOf('/shared/file-inputs.js');
  const directImageRouteIndex = indexOf('/client/core/direct-image-route.js');
  const imageGenerationServiceIndex = indexOf('/client/services/image-generation-service.js');
  const chatServiceIndex = indexOf('/client/services/chat-service.js');
  const executionStatusIndex = indexOf('/client/app/execution-status.js');
  const formattingIndex = indexOf('/client/app/formatting.js');
  const attachmentsWorkflowIndex = indexOf('/client/app/attachments-workflow.js');
  const streamCheckpointIndex = indexOf('/client/services/stream-checkpoint-store.js');
  const sessionRecoveryIndex = indexOf('/client/services/session-snapshot-recovery.js');
  const sessionDisplayIndex = indexOf('/client/app/session-display.js');
  const imageEditorIndex = indexOf('/client/app/image-editor-workflow.js');
  const submitHelpersIndex = indexOf('/client/app/submit-workflow.helpers.js');
  const submitPolicyIndex = indexOf('/client/app/submit-workflow-policy.js');
  const submitWorkflowIndex = indexOf('/client/app/submit-workflow.js');
  const chatWorkflowIndex = indexOf('/client/app/chat-workflow.js');
  const imageWorkflowIndex = indexOf('/client/app/image-workflow.js');
  const regenerateWorkflowIndex = indexOf('/client/app/regenerate-workflow.js');
  const modernScreenshotIndex = indexOf('/vendor/modern-screenshot.min.js');
  const messageScreenshotIndex = indexOf('/client/features/messages/message-screenshot.js');
  const messageWorkflowIndex = indexOf('/client/app/message-workflow.js');

  for (const [label, index] of Object.entries({
    registryIndex, responsesOutputIndex, taskContinuityIndex, textHashIndex, imageExecutionIndex,
    imageRouteContextIndex, attachmentsIndex, capabilityRegistryIndex, dispatchContractIndex,
    resourceIdentityIndex, coreIndex, messagePrimitivesIndex, fileInputsIndex, directImageRouteIndex,
    imageGenerationServiceIndex, chatServiceIndex, executionStatusIndex, formattingIndex,
    attachmentsWorkflowIndex, streamCheckpointIndex, sessionRecoveryIndex, sessionDisplayIndex,
    imageEditorIndex, submitHelpersIndex, submitPolicyIndex, submitWorkflowIndex, chatWorkflowIndex,
    imageWorkflowIndex, regenerateWorkflowIndex, modernScreenshotIndex, messageScreenshotIndex, messageWorkflowIndex,
  })) {
    assert.ok(index >= 0, `${label} must be present in the browser manifest`);
  }

  assert.ok(registryIndex < textHashIndex && textHashIndex < coreIndex,
    'the hidden module registry and text hash must load before browser core consumers');
  assert.ok(responsesOutputIndex < chatWorkflowIndex,
    'the shared Responses output interpreter must load before chat workflow composition');
  assert.ok(taskContinuityIndex < imageRouteContextIndex && taskContinuityIndex < attachmentsIndex,
    'task continuity must load before image context and attachment normalization');
  assert.ok(taskContinuityIndex < imageGenerationServiceIndex && taskContinuityIndex < directImageRouteIndex,
    'task continuity must load before image generation and direct image routing');
  assert.ok(capabilityRegistryIndex < dispatchContractIndex && capabilityRegistryIndex < directImageRouteIndex,
    'the capability registry must load before dispatch contract compilation');
  assert.ok(dispatchContractIndex < directImageRouteIndex && resourceIdentityIndex < directImageRouteIndex,
    'dispatch contract and resource identity must load before direct image route compilation');
  assert.ok(directImageRouteIndex < imageEditorIndex && directImageRouteIndex < regenerateWorkflowIndex,
    'direct image routing must load before explicit image editing and forced-image regeneration');
  assert.ok(imageExecutionIndex < imageWorkflowIndex,
    'image execution policy must load before image workflow');
  assert.ok(coreIndex < fileInputsIndex && messagePrimitivesIndex < submitHelpersIndex,
    'shared runtime registries must load before their consumers');
  assert.ok(fileInputsIndex < chatServiceIndex && fileInputsIndex < attachmentsWorkflowIndex,
    'the file-input contract must load before chat payload and attachment workflows');
  assert.ok(streamCheckpointIndex < sessionDisplayIndex && sessionRecoveryIndex < sessionDisplayIndex,
    'stream checkpoint and session recovery storage must load before session display composition');
  assert.ok(submitPolicyIndex < submitWorkflowIndex && executionStatusIndex < submitWorkflowIndex,
    'submit policy and execution status must load before submit workflow composition');
  assert.ok(executionStatusIndex < formattingIndex && executionStatusIndex < chatWorkflowIndex
    && executionStatusIndex < imageWorkflowIndex,
  'execution status policy must load before status formatting and chat/image workflows');
  assert.ok(registryIndex < modernScreenshotIndex
    && modernScreenshotIndex < messageScreenshotIndex
    && messageScreenshotIndex < messageWorkflowIndex,
  'modern-screenshot and the message screenshot workflow must load before message action binding');

  for (const retired of [
    '/shared/route-intent.js',
    '/shared/route-repair.js',
    '/shared/intent-understanding.js',
    '/shared/intent-claims.js',
    '/shared/semantic-intent.js',
    '/shared/intent-critic.js',
    '/shared/intent-reasoning.js',
    '/shared/multi-task-plan.js',
    '/shared/image-plan.js',
    '/shared/image-instruction.js',
    '/shared/clarification-answer.js',
    '/shared/clarification-relation.js',
    '/client/services/route-service.js',
    '/client/services/route-candidates.js',
    '/client/services/route-memory-retrieval.js',
    '/client/services/route-prompts.js',
    '/client/services/route-semantic-normalizer.js',
    '/client/services/route-resource-binding.js',
    '/client/services/route-image-plan-compiler.js',
    '/client/services/request-compatibility.js',
    '/client/app/route-intent-workflow.js',
    '/client/app/clarification-choice-workflow.js',
    '/client/features/clarification/presentation.js',
  ]) {
    assert.ok(!paths.includes(retired), `retired legacy route module must not be bundled: ${retired}`);
  }
  assert.ok(!paths.includes('/client/services/attachment-service.js'), 'the removed local extraction service must not be bundled');
}

function testChatJobEventModulesLoadBeforeJobWorkflow() {
  const index = fs.readFileSync(path.join(__dirname, '..', '..', 'index.html'), 'utf8');
  const aggregateIndex = index.indexOf('client/core/job-event-aggregate.js');
  const transportIndex = index.indexOf('client/app/job-event-transport.js');
  const streamIndex = index.indexOf('client/app/job-event-stream.js');
  assert.ok(aggregateIndex >= 0, 'job event aggregate module must be in the browser manifest');
  assert.ok(transportIndex >= 0, 'job event transport module must be in the browser manifest');
  assert.ok(streamIndex >= 0, 'job event stream module must be in the browser manifest');
  assert.ok(aggregateIndex < transportIndex && transportIndex < streamIndex,
    'job event dependencies must load before the session stream facade');
}

function testLegacyIntentContractsAreRemovedFromManifest() {
  const root = path.join(__dirname, '..', '..');
  const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  const staticSource = fs.readFileSync(path.join(root, 'server/http/static.js'), 'utf8');
  for (const asset of [
    'shared/route-intent.js',
    'shared/route-repair.js',
    'shared/intent-understanding.js',
    'shared/intent-claims.js',
    'shared/semantic-intent.js',
    'shared/intent-critic.js',
    'shared/intent-reasoning.js',
    'shared/multi-task-plan.js',
    'shared/image-plan.js',
    'shared/image-instruction.js',
    'shared/clarification-answer.js',
    'shared/clarification-relation.js',
    'client/services/route-service.js',
    'client/app/route-intent-workflow.js',
    'client/app/clarification-choice-workflow.js',
  ]) {
    assert.ok(!index.includes(asset), `index.html must not reference retired asset ${asset}`);
  }
  assert.ok(index.includes('./client/core/direct-image-route.js'), 'direct image route must be in the browser manifest');
  assert.ok(dockerfile.includes('COPY shared ./shared'));
  assert.ok(staticSource.includes('manifest entries'), 'static server must keep the manifest-driven bundle flow');
}

function testAgentKernelModulesAreWiredInDependencyOrder() {
  const root = path.join(__dirname, '..', '..');
  const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const browser = fs.readFileSync(path.join(root, 'client/services/browser.js'), 'utf8');
  const paths = [
    '/shared/agent-contract.js',
    '/shared/context-recall.js',
    '/client/core/context-recall.js',
    '/client/services/agent-service.js',
    '/client/services/composition.js',
    '/client/app/job-workflow.js',
    '/client/app/image-result-workflow.js',
    '/client/features/plugins/workflow.js',
    '/client/app/agent-workflow.js',
    '/client/app/submit-workflow.js',
  ];
  const positions = Object.fromEntries(paths.map(filePath => [filePath, index.indexOf(filePath)]));
  for (const filePath of paths) assert.ok(positions[filePath] >= 0, 'agent kernel manifest must include ' + filePath);
  assert.ok(index.includes('./shared/agent-contract.js?v=1.2.1-complete-follow-up-context'),
    'the shared Agent contract cache key must advance when trace behavior changes');
  assert.ok(positions['/shared/agent-contract.js'] < positions['/client/services/agent-service.js'],
    'the shared Agent contract must load before the browser Agent service');
  assert.ok(positions['/client/services/agent-service.js'] < positions['/client/services/composition.js'],
    'the Agent service must load before service composition exposes it');
  assert.ok(positions['/client/services/composition.js'] < positions['/client/app/agent-workflow.js'],
    'the Agent runtime must load after service composition');
  assert.ok(positions['/shared/context-recall.js'] < positions['/client/core/context-recall.js']
    && positions['/client/core/context-recall.js'] < positions['/client/app/agent-workflow.js'],
  'shared context recall must load before its compatibility facade and the Agent workflow');
  assert.ok(positions['/client/app/job-workflow.js'] < positions['/client/app/agent-workflow.js']
    && positions['/client/app/image-result-workflow.js'] < positions['/client/app/agent-workflow.js']
    && positions['/client/features/plugins/workflow.js'] < positions['/client/app/agent-workflow.js'],
  'job, image result, and plugin workflows must load before the Agent workflow');
  assert.ok(positions['/client/app/agent-workflow.js'] < positions['/client/app/submit-workflow.js'],
    'the Agent workflow must load before submit dispatch');
  assert.ok(browser.includes('const agent = current.agent || composition.agent || {}')
    && browser.includes('agent: Object.freeze(agent)'),
  'browser services must expose the composed Agent service');
  assert.ok(app.includes('function getAgentWorkflow()')
    && app.includes('agentWorkflow:getAgentWorkflow()')
    && app.includes('sessionAgentJobKey')
    && app.includes('resumeAgentJob')
    && app.includes('loadAgentJob'),
  'app.js must wire Agent job persistence, execution, resume, and stop cleanup');
}

function testAgentWorkflowReceivesArtifactServiceDependencies() {
  const root = path.join(__dirname, '..', '..');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const start = app.indexOf('function getAgentWorkflow()');
  const end = app.indexOf('function saveImageJob', start);
  const wiring = start >= 0 && end > start ? app.slice(start, end) : '';
  assert.ok(wiring, 'getAgentWorkflow wiring must be present in app.js');
  assert.ok(
    wiring.includes('getAgentArtifact:(...args)=>services.agent?.getAgentArtifact?.(...args)'),
    'Agent workflow must receive the owner-scoped, one-shot artifact reader for live image delivery',
  );
  assert.ok(
    wiring.includes('persistImageBlob') && wiring.includes('renderImageResultHtml'),
    'Agent workflow must persist live image Blobs and render them before terminal commit',
  );
  assert.ok(
    wiring.includes('disposeManagedJob'),
    'Agent workflow must dispose the consumed server job so memory is released without waiting for TTL cleanup',
  );
  assert.ok(
    wiring.includes('restoreUserAttachmentsFromContext'),
    'Agent workflow must receive the attachment restore dependency for historical file turns',
  );
  assert.ok(
    wiring.includes('hydrateMessageMedia'),
    'Agent workflow must hydrate live image DOM so previews work before the page is refreshed',
  );
}


function testTaskLifecycleDisposesStoppedServerJobs() {
  const root = path.join(__dirname, '..', '..');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.ok(
    app.includes('loadAgentJob,abortManagedJob,disposeManagedJob,clearChatJob:'),
    'task lifecycle stop wiring must receive disposeManagedJob after abort succeeds',
  );
  assert.ok(
    app.includes('"image_batch"===e?"image-batches":"image"===e?"image-jobs":"agent"===e?"agent-jobs":"chat-jobs"'),
    'disposeManagedJob fallback must route image_batch to /api/image-batches',
  );
}

module.exports = [
  testAgentKernelModulesAreWiredInDependencyOrder,
  testAgentWorkflowReceivesArtifactServiceDependencies,
  testTaskLifecycleDisposesStoppedServerJobs,
  testChatJobEventModulesLoadBeforeJobWorkflow,
  testLegacyIntentContractsAreRemovedFromManifest,
  testStaticPathUtilitiesPreserveTraversalAndHashingGuards,
  testStaticBundleManifestParsesLocalEntriesOnly,
  testStaticBundleHelpersBuildExpectedBodyAndMetadata,
  testHeavyMarkdownEnhancementsAreDeferredFromPrimaryBundle,
  testManifestLoadsRuntimeContractsInDependencyOrder,
];
