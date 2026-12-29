'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createBootstrapWorkflow } = require('../../client/app/bootstrap-workflow');

function createClassList() {
  const values = new Set();
  return {
    add: value => values.add(value),
    remove: value => values.delete(value),
    contains: value => values.has(value),
  };
}

function createElement() {
  return {
    dataset: {},
    classList: createClassList(),
    addEventListener() {},
    click() {},
    contains: () => false,
    focus() {},
    setAttribute() {},
  };
}

function createBootstrapDependencies() {
  const elements = new Map();
  const getElement = id => {
    if (!elements.has(id)) elements.set(id, createElement());
    return elements.get(id);
  };
  const body = { classList: createClassList() };
  const timerReceivers = [];
  const browserWindow = {
    Event: class Event { constructor(type, options) { this.type = type; this.options = options; } },
    addEventListener() {},
    clearTimeout() {},
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame(callback) { callback(); },
    setTimeout(_callback, _delay) { timerReceivers.push(this); return 1; },
  };
  const asyncNoop = async () => {};
  return {
    deps: {
      $: getElement,
      addFiles: asyncNoop,
      clearAllSessions: asyncNoop,
      clearSessionImageStyleInput() {}, clearSessionPromptInput() {}, closeAllCustomSelects() {}, closeImagePreview() {}, closeReasoningMenu() {}, closeSessionDrawer() {}, closeSessionImageStylePanel() {}, closeSessionModelPanel() {}, closeSessionPromptPanel() {},
      closeConfigModal() {}, copyConfigField() {}, copyImageActionElement() {}, downloadImageActionElement() {}, enhanceConfigSelects() {}, ensureHistoryAnchorNode() {}, historyAnchorItemsFromState: () => [], isSessionBusy: () => false,
      document: { body, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], visibilityState: 'visible' },
      loadAppVersion: asyncNoop, loadConfig() {}, loadGlobalImageStyleToSessionInput() {}, loadGlobalPromptToSessionInput() {}, loadLastGeneratedImage: asyncNoop, loadModels: asyncNoop, loadReasoningPreference() {}, loadSessionSidebarCollapsed() {}, loadSessions: asyncNoop,
      markManualMessageScroll() {}, newSession() {}, onSubmit: asyncNoop, openImagePreview() {}, openConfigModal() {}, openSessionDrawer() {}, openSessionImageStylePanel() {}, openSessionModelPanel() {}, openSessionPromptPanel() {}, persistBeforePageLeave() {}, refreshActiveSessionOnReturn() {}, renderActiveSession() {}, requestAnimationFrame: callback => callback(), rerenderVisibleMarkdownMessages() {}, resumeActiveOutputFocus() {}, resumeBackgroundSessionJobs() {}, revealNodeAboveComposer() {},
      saveConfig() {}, saveSessionsMeta() {}, saveSessionImageStyle() {}, saveSessionModel() {}, saveSessionPrompt() {}, scheduleAutoResize() {}, scrollPromptByWheel() {}, scrollToBottom() {}, setReasoningMode() {}, setReasoningType() {}, setSessionSidebarCollapsed() {}, state: { activeSessionId: '', autoMode: true, reasoningMode: false }, stopActiveRun: asyncNoop, toast() {}, toggleApiKeyVisibility() {}, toggleReasoningMenu() {}, updateModeUi() {}, updateSendAvailability() {}, waitForMarkdownReady: asyncNoop, window: browserWindow,
    },
    body,
    timerReceivers,
    browserWindow,
  };
}

function createReasoningMenuItem(reasoningType) {
  let clickHandler = null;
  return {
    dataset: { reasoningType },
    addEventListener(event, handler) {
      if (event === 'click') clickHandler = handler;
    },
    click() {
      clickHandler?.({ stopPropagation() {} });
    },
  };
}

async function testEveryReasoningChoiceClosesTheMenuAfterSelection() {
  const { deps } = createBootstrapDependencies();
  const items = [createReasoningMenuItem('none'), createReasoningMenuItem('low')];
  deps.document.querySelectorAll = selector => selector === '[data-reasoning-type]' ? items : [];
  const selected = [];
  let closeCount = 0;
  deps.setReasoningType = value => {
    selected.push(value);
    deps.state.reasoningMode = value !== 'none';
  };
  deps.closeReasoningMenu = () => { closeCount += 1; };
  const previousApp = globalThis.ChatUIApp;
  globalThis.ChatUIApp = { appContext: { getWorkflowModule: () => null } };
  try {
    await createBootstrapWorkflow(deps).start();
  } finally {
    if (previousApp === undefined) delete globalThis.ChatUIApp;
    else globalThis.ChatUIApp = previousApp;
  }

  closeCount = 0;
  items[0].click();
  items[1].click();

  assert.deepStrictEqual(selected, ['none', 'low']);
  assert.strictEqual(closeCount, 2, 'every reasoning choice must close the menu after applying that choice');
}

async function testBootstrapWorkflowUsesExplicitDependenciesAndStartsWithBrowserTimers() {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'client', 'app', 'bootstrap-workflow.js'), 'utf8');
  assert.ok(!/\bwith\s*\(/.test(source), 'bootstrap workflow should not use a dynamic with-scope');

  const { deps, body, timerReceivers, browserWindow } = createBootstrapDependencies();
  const previousApp = globalThis.ChatUIApp;
  globalThis.ChatUIApp = { appContext: { getWorkflowModule: () => null } };
  try {
    const workflow = createBootstrapWorkflow(deps);
    await workflow.start();
    await Promise.resolve();
    await Promise.resolve();
  } finally {
    if (previousApp === undefined) delete globalThis.ChatUIApp;
    else globalThis.ChatUIApp = previousApp;
  }

  assert.ok(timerReceivers.length >= 1, 'startup should schedule its boot-release timer');
  assert.ok(timerReceivers.every(receiver => receiver === browserWindow), 'startup timers must retain the browser window receiver');
  assert.strictEqual(body.classList.contains('app-booting'), false);
}

function testBootstrapBindsBothDefaultReasoningSelectors() {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'client', 'app', 'bootstrap-workflow.js'), 'utf8');
  assert.ok(source.includes('"defaultChatReasoningType","defaultAgentReasoningType"'),
    'both model rows must persist default reasoning changes through the config workflow');
  assert.ok(!source.includes('"defaultReasoningType"'),
    'the retired single default reasoning control must not remain wired');
}


module.exports = [
  testEveryReasoningChoiceClosesTheMenuAfterSelection,
  testBootstrapWorkflowUsesExplicitDependenciesAndStartsWithBrowserTimers,
  testBootstrapBindsBothDefaultReasoningSelectors,
];
