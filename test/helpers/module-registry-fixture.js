'use strict';

const MODULE_REGISTRY_SYMBOL = Symbol.for('chatui.module-registry.v1');

async function withModuleRegistryEntries(entries, callback) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, MODULE_REGISTRY_SYMBOL);
  const modules = new Map(entries);
  Object.defineProperty(globalThis, MODULE_REGISTRY_SYMBOL, {
    value: modules,
    configurable: true,
    enumerable: false,
    writable: false,
  });
  try {
    return await callback(modules);
  } finally {
    if (previous) Object.defineProperty(globalThis, MODULE_REGISTRY_SYMBOL, previous);
    else delete globalThis[MODULE_REGISTRY_SYMBOL];
  }
}

module.exports = {
  MODULE_REGISTRY_SYMBOL,
  withModuleRegistryEntries,
};
