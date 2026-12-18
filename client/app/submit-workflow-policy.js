(function initChatUISubmitWorkflowPolicy(root) {
  'use strict';

  function parseOptionalMessageIndex(value) {
    if (value === null || value === undefined || typeof value === 'string' && !value.trim()) return null;
    const index = Number(value);
    return Number.isFinite(index) && index >= 0 ? index : null;
  }

  function resolveSubmitResponseIndex({
    resumedResponseIndex = null,
    replacementResponseIndex = null,
    sessionMessageCount = 0,
    stateMessageCount = 0,
  } = {}) {
    const resumed = parseOptionalMessageIndex(resumedResponseIndex);
    if (resumed !== null) return resumed;
    const replacement = parseOptionalMessageIndex(replacementResponseIndex);
    if (replacement !== null) return replacement;
    const sessionCount = Math.max(0, Number(sessionMessageCount) || 0);
    return sessionCount > 0 ? sessionCount : Math.max(0, Number(stateMessageCount) || 0);
  }

  const api = Object.freeze({
    parseOptionalMessageIndex,
    resolveSubmitResponseIndex,
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root?.[Symbol.for('chatui.module-registry.v1')]?.get('moduleRegistry')?.register('submitWorkflowPolicy', api);
})(typeof globalThis !== 'undefined' ? globalThis : this);
