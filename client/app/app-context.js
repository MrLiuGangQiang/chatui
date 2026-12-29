(function initChatUIAppContext(root) {
  'use strict';

  const workflowRegistry = root?.[Symbol.for('chatui.module-registry.v1')]?.get?.('workflowRegistry')
    || (typeof require === 'function' ? require('../runtime/workflow-registry') : null);
  if (!workflowRegistry) throw new Error('ChatUI workflow registry must be loaded before app-context');

  function resolveRuntimeDependencies(rootLike = root) {
    const runtimeHelpers = rootLike?.ChatUIApp?.runtime || {};
    const doneSound = typeof runtimeHelpers.createDoneSound === 'function'
      ? runtimeHelpers.createDoneSound()
      : null;
    return { runtimeHelpers, doneSound };
  }

  function defineLazyWorkflowGetter(target, name, factory, options = {}) {
    if (!target || !name || typeof factory !== 'function') throw new Error('defineLazyWorkflowGetter requires target, name, and factory');
    const cacheKey = options.cacheKey || `__${String(name)}Instance`;
    Object.defineProperty(target, name, {
      configurable: true,
      enumerable: true,
      get() {
        if (!Object.prototype.hasOwnProperty.call(target, cacheKey)) target[cacheKey] = factory();
        return target[cacheKey];
      },
    });
    return target;
  }

  const api = Object.freeze({
    resolveRuntimeDependencies,
    defineLazyWorkflowGetter,
    createWorkflowRegistry: workflowRegistry.createWorkflowRegistry,
    registerWorkflowModule: workflowRegistry.registerWorkflowModule,
    getWorkflowModule: workflowRegistry.getWorkflowModule,
  });

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChatUIApp = Object.freeze({ ...(root.ChatUIApp || {}), appContext: api });
  if (root?.window) root.window.ChatUIApp = root.ChatUIApp;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
