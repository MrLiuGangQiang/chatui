(function initChatUIAppState(root) {
  'use strict';

  function createSession(title = '新对话', now = Date.now, random = Math.random) {
    return {
      id: `chat-${now().toString(36).slice(-6)}${random().toString(36).slice(2, 6)}`,
      title,
      customTitle: '',
      messages: [],
      display: [],
      lastGeneratedImage: null,
      systemPrompt: '',
      systemPromptHtml: '',
      hasSystemPromptOverride: false,
      imageStylePrompt: '',
      imageStylePromptHtml: '',
      hasImageStylePromptOverride: false,
      chatModel: '',
      promptDraft: '',
      // Unset until first activation; an explicit false belongs to this session.
      reasoningMode: undefined,
      reasoningType: '',
      createdAt: now(),
      updatedAt: now(),
      snapshotUpdatedAt: 0,
      persistenceUpdatedAt: 0,
      busy: false,
    };
  }

  function ensureActiveSession(appState, create = createSession) {
    if (!Array.isArray(appState.sessions)) appState.sessions = [];
    if (!appState.sessions.length) {
      const session = create();
      appState.sessions = [session];
      appState.activeSessionId = session.id;
    }
    let session = appState.sessions.find(item => item.id === appState.activeSessionId);
    if (!session) {
      session = appState.sessions[0];
      appState.activeSessionId = session.id;
    }
    session.messages ||= [];
    session.display ||= [];
    session.promptDraft ||= '';
    session.systemPrompt ||= '';
    session.systemPromptHtml ||= '';
    session.imageStylePrompt ||= '';
    session.imageStylePromptHtml ||= '';
    session.chatModel ||= '';
    if (session.hasSystemPromptOverride !== true) session.hasSystemPromptOverride = false;
    if (session.hasImageStylePromptOverride !== true) session.hasImageStylePromptOverride = false;
    return session;
  }

  function isSessionBusy(appState, sessionId) {
    return !!appState.busySessions?.has?.(sessionId) || !!appState.sessions?.find(item => item.id === sessionId)?.busy;
  }

  const api = Object.freeze({ createSession, ensureActiveSession, isSessionBusy });

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChatUIAppState = api;
  if (root?.window) root.window.ChatUIAppState = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
