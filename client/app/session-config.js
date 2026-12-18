(function initChatUIAppSessionConfig(root) {
  'use strict';

  function normalizedModel(value = '') {
    return String(value || '').trim();
  }

  function getEffectiveImageStylePrompt({ session = null, config = {} } = {}) {
    return String(session?.hasImageStylePromptOverride ? session.imageStylePrompt || '' : config.imageStylePrompt || '').trim();
  }

  function hasSessionPromptContent(session = null) {
    return !!(session?.hasSystemPromptOverride && String(session?.systemPrompt || '').trim());
  }

  function hasSessionImageStyleContent(session = null) {
    return !!(session?.hasImageStylePromptOverride && String(session?.imageStylePrompt || '').trim());
  }

  function getSessionModelOverride(session = null, models = []) {
    const selected = normalizedModel(session?.chatModel);
    return selected && Array.isArray(models) && models.includes(selected) ? selected : '';
  }

  function getSessionChatModel({ session = null, config = {}, models = [] } = {}) {
    return getSessionModelOverride(session, models) || normalizedModel(config.chatModel);
  }

  function getGlobalAgentModel(config = {}) {
    return normalizedModel(config.agentModel) || normalizedModel(config.chatModel);
  }

  function getEffectiveAgentModel({ session = null, config = {}, models = [] } = {}) {
    return getSessionModelOverride(session, models) || getGlobalAgentModel(config);
  }

  function sessionChatModelValue(session = null, models = []) {
    return getSessionModelOverride(session, models);
  }

  function sessionModelOptions({ models = [], globalChatModel = '', globalAgentModel = '', isAllowed = () => true } = {}) {
    const chatModels = [...new Set(models)].filter(model => isAllowed(model, 'chat'));
    const followModel = normalizedModel(globalAgentModel) || normalizedModel(globalChatModel);
    return [{ value: '', label: `跟随全局${followModel ? ` · ${followModel}` : ''}` }]
      .concat(chatModels.map(model => ({ value: model, label: model })));
  }

  function normalizeSessionChatModel(model = '', models = []) {
    return models.includes(model) ? model : '';
  }

  const api = Object.freeze({
    getEffectiveImageStylePrompt,
    hasSessionPromptContent,
    hasSessionImageStyleContent,
    getSessionChatModel,
    getGlobalAgentModel,
    getEffectiveAgentModel,
    sessionChatModelValue,
    sessionModelOptions,
    normalizeSessionChatModel,
  });

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChatUIAppSessionConfig = api;
  if (root?.window) root.window.ChatUIAppSessionConfig = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));