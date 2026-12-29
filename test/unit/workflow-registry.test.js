'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const staticHttp = require('../../server/http/static');
// Sharded suites share a module cache across files. Re-evaluate feature modules
// after the runtime workflow registry so registration matches browser load order.
function requireFresh(relativePath) {
  const resolved = require.resolve(relativePath);
  delete require.cache[resolved];
  return require(resolved);
}

const workflowRegistry = require('../../client/runtime/workflow-registry');
const appContext = require('../../client/app/app-context');
const historyAnchorNav = requireFresh('../../client/features/history-anchor-nav');
const webPreview = requireFresh('../../client/ui/web-preview');
const messageModel = requireFresh('../../client/features/messages/message-model');
const messageDomain = requireFresh('../../client/features/messages/message-domain');
const quotePreview = requireFresh('../../client/features/messages/quote-preview');
const markdownLiveStream = requireFresh('../../client/features/messages/markdown-live-stream');
const markdownPreview = requireFresh('../../client/features/messages/markdown-preview');
const markdownFinalRenderer = requireFresh('../../client/features/messages/markdown-final-renderer');

function testWorkflowRegistryLazilyCreatesOneExplicitDependency() {
  let calls = 0;
  const registry = workflowRegistry.createWorkflowRegistry({
    sample: () => ({ instance: ++calls }),
  });

  assert.strictEqual(appContext.createWorkflowRegistry, workflowRegistry.createWorkflowRegistry);
  assert.strictEqual(registry.has('sample'), true);
  assert.strictEqual(registry.has('missing'), false);
  assert.strictEqual(registry.get('sample'), registry.get('sample'));
  assert.strictEqual(calls, 1);
  assert.throws(() => registry.get('missing'), /not registered/);
}

function testHistoryAnchorNavigationUsesRuntimeWorkflowRegistryInsteadOfBrowserGlobal() {
  assert.strictEqual(workflowRegistry.getWorkflowModule('historyAnchorNav'), historyAnchorNav);
  assert.strictEqual(appContext.getWorkflowModule('historyAnchorNav'), historyAnchorNav);
  assert.strictEqual(globalThis.ChatUIHistoryAnchorNav, undefined);
}

function testWebPreviewUsesRuntimeWorkflowRegistryInsteadOfBrowserGlobal() {
  assert.strictEqual(workflowRegistry.getWorkflowModule('webPreview'), webPreview);
  assert.strictEqual(appContext.getWorkflowModule('webPreview'), webPreview);
  assert.strictEqual(globalThis.ChatUIWebPreview, undefined);
}

function testMessageFeaturesUseRuntimeWorkflowRegistryInsteadOfBrowserGlobals() {
  const features = [
    ['messageModel', messageModel, 'ChatUIFeaturesMessagesModel'],
    ['messageDomain', messageDomain, 'ChatUIFeaturesMessagesDomain'],
    ['quotePreview', quotePreview, 'ChatUIFeaturesMessagesQuotePreview'],
    ['markdownLiveStream', markdownLiveStream, 'ChatUIFeaturesMessagesMarkdownLiveStream'],
    ['markdownPreview', markdownPreview, 'ChatUIFeaturesMessagesMarkdownPreview'],
    ['markdownFinalRenderer', markdownFinalRenderer, 'ChatUIFeaturesMessagesMarkdownFinalRenderer'],
  ];
  for (const [name, feature, globalName] of features) {
    assert.strictEqual(workflowRegistry.getWorkflowModule(name), feature);
    assert.strictEqual(appContext.getWorkflowModule(name), feature);
    assert.strictEqual(globalThis[globalName], undefined);
  }

  const index = fs.readFileSync(path.join(__dirname, '..', '..', 'index.html'), 'utf8');
  const moduleRegistryOffset = index.indexOf('client/runtime/module-registry.js');
  const workflowRegistryOffset = index.indexOf('client/runtime/workflow-registry.js');
  assert.ok(moduleRegistryOffset >= 0, 'module registry script must remain in the manifest');
  assert.ok(workflowRegistryOffset > moduleRegistryOffset, 'workflow registry must load after the module registry');
  for (const name of ['message-model.js', 'message-domain.js', 'quote-preview.js', 'markdown-live-stream.js', 'markdown-preview.js', 'markdown-final-renderer.js']) {
    assert.ok(workflowRegistryOffset < index.indexOf(`client/features/messages/${name}`), `${name} must load after the runtime workflow registry`);
  }
}

function testWorkflowRegistryBrowserScriptsLoadBeforeFeatureRegistration() {
  const root = path.join(__dirname, '..', '..');
  const sandbox = { console };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const relativePath of [
    'client/runtime/module-registry.js',
    'client/runtime/workflow-registry.js',
    'client/features/messages/message-model.js',
  ]) {
    const filename = path.join(root, relativePath);
    vm.runInContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
  }

  const modules = sandbox[Symbol.for('chatui.module-registry.v1')];
  assert.strictEqual(typeof modules?.get, 'function');
  const moduleRegistry = modules.get('moduleRegistry');
  const browserWorkflowRegistry = modules.get('workflowRegistry');
  assert.strictEqual(moduleRegistry?.resolve?.('workflowRegistry'), browserWorkflowRegistry);
  assert.strictEqual(typeof browserWorkflowRegistry?.getWorkflowModule?.('messageModel')?.normalizeRole, 'function');
}


function testRetiredRouteModuleLeavesNoRuntimeOrStaticSurface() {
  const root = path.join(__dirname, '..', '..');
  const read = relativePath => fs.readFileSync(path.join(root, relativePath), 'utf8');
  for (const relativePath of [
    'client/app/route-diagram-workflow.js',
    'pages',
    'pages/route.html',
    'pages/files.html',
  ]) {
    assert.strictEqual(fs.existsSync(path.join(root, relativePath)), false, `${relativePath} must be removed`);
  }

  const index = read('index.html');
  for (const marker of [
    'id="supportedFilesFab"',
    'id="routeDiagramFab"',
    'id="routeDiagramModal"',
    'id="routeDiagramFrame"',
    'route-diagram-workflow.js',
    './pages/route.html',
    './pages/files.html',
  ]) {
    assert.ok(!index.includes(marker), `index.html must not retain ${marker}`);
  }

  for (const asset of ['styles.css', 'styles/flat-theme.css', 'styles/calm-theme.css']) {
    const css = read(asset);
    assert.ok(!/route-diagram|routeDiagram|supported-files-fab|supportedFilesFab|route-map-fab|fab-files|fab-route|page-viewer/.test(css), `${asset} must not retain retired route-introduction styles`);
  }

  assert.ok(!read('app.js').includes('empty-route-diagram'), 'root cleanup must not retain a removed route-introduction selector');
  assert.strictEqual(staticHttp.isPublicStaticPath('/pages/route.html'), false, 'retired route page must not remain publicly served');
  assert.strictEqual(staticHttp.isPublicStaticPath('/pages/files.html'), false, 'retired files page must not remain publicly served');
  assert.ok(!read('server/http/static.js').includes("'/pages/'"), 'static server must not retain the retired pages prefix');
  assert.ok(!read('Dockerfile').includes('COPY pages'), 'Docker image must not package the retired pages directory');
  assert.ok(!read('scripts/check-project.js').includes('pages/route.html'), 'project checks must not require retired pages');
  assert.ok(!/'pages'/.test(read('server/build-identity.js')), 'runtime identity must not hash the retired pages directory');
  for (const retiredPath of [
    'client/app/route-intent-workflow.js',
    'client/app/clarification-choice-workflow.js',
    'client/services/route-service.js',
    'client/features/clarification/presentation.js',
  ]) {
    assert.strictEqual(fs.existsSync(path.join(root, retiredPath)), false, `${retiredPath} must be deleted`);
  }
  for (const marker of [
    './client/app/route-intent-workflow.js',
    './client/services/route-service.js',
    './client/app/clarification-choice-workflow.js',
    './client/features/clarification/presentation.js',
  ]) {
    assert.ok(!index.includes(marker), `index.html must not bundle ${marker}`);
  }
  assert.ok(index.includes('./client/core/direct-image-route.js'), 'the narrow direct image route must remain bundled');
}

module.exports = [
  testWorkflowRegistryLazilyCreatesOneExplicitDependency,
  testHistoryAnchorNavigationUsesRuntimeWorkflowRegistryInsteadOfBrowserGlobal,
  testWebPreviewUsesRuntimeWorkflowRegistryInsteadOfBrowserGlobal,
  testMessageFeaturesUseRuntimeWorkflowRegistryInsteadOfBrowserGlobals,
  testWorkflowRegistryBrowserScriptsLoadBeforeFeatureRegistration,
  testRetiredRouteModuleLeavesNoRuntimeOrStaticSurface,
];
