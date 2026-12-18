'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function productionFiles(directory) {
  const base = path.join(ROOT, directory);
  const output = [];
  const visit = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (/\.(?:js|css|html|json)$/.test(entry.name)) {
        output.push(path.relative(ROOT, full).replace(/\\/g, '/'));
      }
    }
  };
  visit(base);
  return output;
}

function testRetiredIntentRouteModulesAndScriptsAreDeleted() {
  const removed = [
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
    'shared/model-capabilities.js',
    'shared/task-constants.js',
    'client/services/route-candidates.js',
    'client/services/route-memory-retrieval.js',
    'client/services/route-prompts.js',
    'client/services/route-semantic-normalizer.js',
    'client/services/route-resource-binding.js',
    'client/services/route-image-plan-compiler.js',
    'client/services/route-service.js',
    'client/services/request-compatibility.js',
    'client/app/route-intent-workflow.js',
    'client/app/clarification-choice-workflow.js',
    'client/features/clarification/presentation.js',
    'scripts/evaluate-intent-routing.js',
    'scripts/evaluate-intent-models.js',
    'scripts/lib/intent-routing-evaluation.js',
    'test/fixtures/intent-routing-eval.v3.json',
    'test/fixtures/intent-routing-full-scenarios.v3.json',
  ];
  for (const relativePath of removed) {
    assert.strictEqual(fs.existsSync(path.join(ROOT, relativePath)), false, `${relativePath} must stay deleted`);
  }
  assert.ok(!read('Dockerfile').includes('shared intent contracts'), 'Dockerfile must describe Agent contracts, not retired shared intent contracts');
  const packageJson = JSON.parse(read('package.json'));
  assert.deepStrictEqual(
    Object.keys(packageJson.scripts || {}).filter(name => /^eval:intent/.test(name)),
    [],
    'removed intent-routing evaluation scripts must not remain in package.json',
  );
}

function testManifestLoadsOnlyDirectImageContractAndNoLegacyRouteScripts() {
  const index = read('index.html');
  const retiredEntries = [
    'shared/route-intent.js',
    'shared/route-repair.js',
    'shared/intent-understanding.js',
    'shared/intent-critic.js',
    'shared/intent-reasoning.js',
    'shared/multi-task-plan.js',
    'shared/image-plan.js',
    'shared/image-instruction.js',
    'shared/clarification-answer.js',
    'shared/model-capabilities.js',
    'client/services/route-service.js',
    'client/services/route-prompts.js',
    'client/services/route-candidates.js',
    'client/app/route-intent-workflow.js',
    'client/app/clarification-choice-workflow.js',
    'client/features/clarification/presentation.js',
  ];
  for (const entry of retiredEntries) {
    assert.ok(!index.includes(entry), `index.html must not load retired module ${entry}`);
  }
  const directOffset = index.indexOf('./client/core/direct-image-route.js');
  const editorOffset = index.indexOf('./client/app/image-editor-workflow.js');
  const regenerateOffset = index.indexOf('./client/app/regenerate-workflow.js');
  assert.ok(directOffset > -1, 'direct-image-route.js must remain in the browser manifest');
  assert.ok(directOffset < editorOffset, 'direct-image-route.js must load before image-editor-workflow.js');
  assert.ok(directOffset < regenerateOffset, 'direct-image-route.js must load before regenerate-workflow.js');
}

function testProductionRuntimeContainsNoLegacyIntentPipelineOrClarificationState() {
  const files = [
    ...productionFiles('client'),
    ...productionFiles('server'),
    ...productionFiles('shared'),
    ...productionFiles('scripts'),
    'app.js',
    'index.html',
    'package.json',
    'Dockerfile',
  ];
  const forbidden = [
    'getEffectiveRoute',
    'getRouteIntentWorkflow',
    'createRouteRecognitionUi',
    'ChatUIRouteService',
    'route-service.js',
    'route-intent-workflow.js',
    'route_intent.v',
    'chatui_route_intent',
    'isRouteIntentRequest',
    'pendingClarification',
    'clarificationSlots',
    'clarificationReplay',
    'clarificationIdempotencyKey',
    'clarificationConsumedError',
    'clarificationChoiceWorkflow',
    'createClarificationChoiceWorkflow',
    'clearStoredPendingClarification',
    'clarificationQuestion',
    'noReasoning',
    'route_context_policy',
    'needClarification',
    'clarification-choice-image',
    'data-clarification-image-choices',
    'intentPipelineDeadlineMs',
    'model-capabilities.js',
    'eval:intent',
  ];
  for (const relativePath of files) {
    let source;
    try {
      source = read(relativePath);
    } catch {
      continue;
    }
    for (const marker of forbidden) {
      assert.ok(!source.includes(marker), `${relativePath} must not retain retired intent-route marker: ${marker}`);
    }
  }

  const configWorkflow = read('client/app/config-workflow.js');
  assert.ok(configWorkflow.includes('delete stored.routeModel'), 'legacy routeModel config migration must be removed on load');
  for (const relativePath of files) {
    if (relativePath === 'client/app/config-workflow.js') continue;
    let source;
    try { source = read(relativePath); } catch { continue; }
    assert.ok(!source.includes('routeModel') && !source.includes('route_model'), `${relativePath} must not retain routeModel`);
  }

  const styles = productionFiles('styles');
  for (const relativePath of styles) {
    const source = read(relativePath);
    assert.ok(!/#routeModel\b|clarification-choice|data-clarification/.test(source),
      `${relativePath} must not retain retired route-model or clarification selectors`);
  }
}

function testSubmitWorkflowIsAgentOnlyAndServerRetiredPurposesAreClosed() {
  const submit = read('client/app/submit-workflow.js');
  assert.ok(submit.includes('deps.agentWorkflow.runAgent({'), 'ordinary submission must enter the Agent workflow');
  for (const retired of ['getEffectiveRoute', 'sendChat(', 'sendImage(', 'sendImageBatch(', 'resolveRoute', 'routeService', 'clarificationReplay', 'pendingClarification']) {
    assert.ok(!submit.includes(retired), `submit-workflow.js must not retain retired branch: ${retired}`);
  }

  const requestTrace = read('server/logging/request-trace.js');
  assert.ok(!/isRouteIntentRequest|route_intent|route_critic/.test(requestTrace),
    'request tracing must classify execution traffic as chat/image, never legacy route-intent kinds');

  const accessAudit = read('server/jobs/common.js');
  assert.ok(!accessAudit.includes('repairReasons') && !read('server/logging/access-log.js').includes('repair_reasons'),
    'retired route-repair audit fields must be removed');

  const capabilityRegistry = read('shared/capability-registry.js');
  for (const retired of ['explicitRouteDirectiveFor', 'isExplicitWebLookup', 'ordinalResourceScopeFor', 'choicesForArgument', 'clarification_answer.v1']) {
    assert.ok(!capabilityRegistry.includes(retired), `capability-registry.js must not retain legacy router helper: ${retired}`);
  }

  const mcpContract = read('server/mcp/contract.js');
  const usageClient = read('client/services/usage-stats.js');
  assert.ok(!mcpContract.includes('route_model') && !usageClient.includes('route_model'),
    'feedback contracts and browser clients must not send or expose a retired route model');
}

module.exports = [
  testRetiredIntentRouteModulesAndScriptsAreDeleted,
  testManifestLoadsOnlyDirectImageContractAndNoLegacyRouteScripts,
  testProductionRuntimeContainsNoLegacyIntentPipelineOrClarificationState,
  testSubmitWorkflowIsAgentOnlyAndServerRetiredPurposesAreClosed,
];
