(function initChatUIWorkflowRegistry(root) {
  'use strict';

  const REGISTRY_SYMBOL = Symbol.for('chatui.module-registry.v1');
  let modules = root?.[REGISTRY_SYMBOL];
  if (!(modules instanceof Map)) {
    modules = new Map();
    Object.defineProperty(root, REGISTRY_SYMBOL, {
      value: modules,
      configurable: true,
      enumerable: false,
      writable: false,
    });
  }

  const existing = modules.get('workflowRegistry');
  if (existing && typeof existing.registerWorkflowModule === 'function') {
    if (typeof module !== 'undefined' && module.exports) module.exports = existing;
    return;
  }

  const workflowModules = new Map();

  function registerWorkflowModule(name, moduleApi) {
    const key = String(name || '').trim();
    if (!key || !moduleApi) throw new Error('registerWorkflowModule requires name and module API');
    workflowModules.set(key, moduleApi);
    return moduleApi;
  }

  function getWorkflowModule(name) {
    return workflowModules.get(String(name || '').trim()) || null;
  }

  function createWorkflowRegistry(factories = {}) {
    const cache = new Map();
    return Object.freeze({
      get(name) {
        if (!Object.prototype.hasOwnProperty.call(factories, name)) throw new Error(`Workflow ${name} is not registered`);
        if (!cache.has(name)) cache.set(name, factories[name]());
        return cache.get(name);
      },
      has(name) {
        return Object.prototype.hasOwnProperty.call(factories, name);
      },
    });
  }

  const api = Object.freeze({ createWorkflowRegistry, registerWorkflowModule, getWorkflowModule });
  modules.set('workflowRegistry', api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
