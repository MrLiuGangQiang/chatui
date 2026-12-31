(function initChatUIContextRecallCompat(root) {
  'use strict';

  // Browser callers receive the shared module's registry entry; Node callers
  // keep using the historical client/core path without duplicating the logic.
  if (typeof module !== 'undefined' && module.exports && typeof require === 'function') {
    module.exports = require('../../shared/context-recall');
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));