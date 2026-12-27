'use strict';

const assert = require('assert');
const sessionDisplay = require('../../client/app/session-display');
const sessionPersistence = require('../../client/app/session-persistence');
const messageRecords = require('../../client/app/message-records');
const appState = require('../../client/app/state');

function createStorage(initial = {}) {
  const values = new Map(Object.entries(initial).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]));
  return {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
}

function createWorkflow({ storage, state, snapshotStore, snapshotCommitWaitMs, snapshotFallbackTailCount, logger }) {
  return sessionDisplay.createSessionDisplayWorkflow({
    getState: () => state,
    getActiveSession: () => state.sessions.find(item => item.id === state.activeSessionId),
    createSession: appState.createSession,
    deriveSessionTitle: session => session.title || 'New chat',
    readJsonStorage: (key, fallback) => {
      try {
        const raw = storage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch {
        return fallback;
      }
    },
    compactDisplayItems: items => items,
    compactAdjacentDuplicateMessages: sessionPersistence.compactAdjacentDuplicateMessages,
    sanitizeStoredDisplayItem: sessionPersistence.sanitizeStoredDisplayItem,
    sanitizeStoredMessage: sessionPersistence.sanitizeStoredMessage,
    renderSessionList: () => {},
    localStorage: storage,
    messageRecords,
    snapshotStore,
    snapshotCommitWaitMs,
    snapshotFallbackTailCount,
    logger: logger || { warn() {} },
    constants: {
      SESSIONS_KEY: 'sessions',
      ACTIVE_SESSION_KEY: 'active',
    },
  });
}

function createState() {
  return { sessions: [], activeSessionId: '', messages: [], models: [], reasoningMode: false };
}

async function testCurrentSnapshotFormatLoadsNormally() {
  const sessionId = 'current-session';
  const storage = createStorage({
    sessions: [{ id: sessionId, title: 'Current', updatedAt: 20 }],
    active: sessionId,
  });
  const state = createState();
  let writes = 0;
  const workflow = createWorkflow({
    storage,
    state,
    snapshotStore: {
      supported: true,
      getSnapshot: async () => ({
        id: sessionId,
        snapshotVersion: 2,
        updatedAt: 30,
        messages: [
          { role: 'user', content: 'hello', messageIndex: '0' },
          { role: 'assistant', content: 'world', responseIndex: '1' },
        ],
        pendingDisplay: [{ id: 'pending', role: 'assistant', rawText: 'working', pending: '1' }],
        lastGeneratedImage: { src: 'indexeddb://latest-image' },
      }),
      schedulePut: async () => { writes += 1; },
    },
  });

  await workflow.loadSessions();

  assert.deepStrictEqual(state.messages.map(item => item.content), ['hello', 'world']);
  assert.deepStrictEqual(state.sessions[0].display.map(item => item.id), ['pending']);
  assert.deepStrictEqual(state.sessions[0].lastGeneratedImage, { src: 'indexeddb://latest-image' });
  assert.strictEqual(state.sessions[0].snapshotUpdatedAt, 30);
  assert.strictEqual(writes, 0, 'loading a current snapshot must not rewrite it');
}

async function testLegacyLocalStoragePayloadIsIgnored() {
  const sessionId = 'legacy-local-storage';
  const storage = createStorage({
    sessions: [{ id: sessionId, title: 'Legacy', updatedAt: 20 }],
    active: sessionId,
    [`chat:${sessionId}`]: [{ role: 'user', content: 'legacy message', messageIndex: '0' }],
    [`ui:${sessionId}`]: [{ id: 'legacy-answer', role: 'assistant', rawText: 'legacy answer', responseIndex: '1' }],
    [`image:${sessionId}`]: { src: 'indexeddb://legacy-image' },
  });
  const state = createState();
  let writes = 0;
  const workflow = createWorkflow({
    storage,
    state,
    snapshotStore: {
      supported: true,
      getSnapshot: async () => null,
      schedulePut: async () => { writes += 1; },
    },
  });

  await workflow.loadSessions();

  assert.deepStrictEqual(state.messages, [], 'per-session localStorage history is no longer loaded');
  assert.deepStrictEqual(state.sessions[0].display, []);
  assert.strictEqual(state.sessions[0].lastGeneratedImage, null);
  assert.strictEqual(writes, 0, 'legacy localStorage history must not be migrated');
}

async function testVersionOneSnapshotIsMigrated() {
  const sessionId = 'snapshot-v1';
  const storage = createStorage({
    sessions: [{ id: sessionId, title: 'Old snapshot', updatedAt: 20 }],
    active: sessionId,
  });
  const state = createState();
  let writes = 0;
  const workflow = createWorkflow({
    storage,
    state,
    snapshotStore: {
      supported: true,
      getSnapshot: async () => ({
        id: sessionId,
        snapshotVersion: 1,
        updatedAt: 15,
        messages: [{ role: 'user', content: 'old snapshot message', messageIndex: '0' }],
        display: [{ id: 'old-answer', role: 'assistant', rawText: 'old answer', responseIndex: '1' }],
      }),
      schedulePut: async () => { writes += 1; },
    },
  });

  await workflow.loadSessions();
  const reloaded = await workflow.reloadSessionSnapshot(sessionId);

  assert.deepStrictEqual(state.messages.map(message => message.content), ['old snapshot message'], 'snapshotVersion 1 history must migrate into the current snapshot shape');
  assert.strictEqual(state.sessions[0].snapshotUpdatedAt, 15);
  assert.strictEqual(reloaded, false, 'a second reload must not duplicate migrated history');
  assert.strictEqual(writes, 0, 'the fixture has no durable writer and should not fabricate one');
}


async function testStalledSnapshotWriteReleasesCompletionAndKeepsRecoverableFallback() {
  const sessionId = 'stalled-snapshot';
  const storage = createStorage({
    sessions: [{ id: sessionId, title: 'Stalled snapshot', updatedAt: 20 }],
    active: sessionId,
  });
  const session = {
    id: sessionId,
    title: 'Stalled snapshot',
    messages: [],
    display: [],
    updatedAt: 20,
    snapshotUpdatedAt: 0,
    persistenceUpdatedAt: 0,
  };
  const state = { ...createState(), sessions: [session], activeSessionId: sessionId, messages: [] };
  let resolveDurableWrite;
  let writtenSnapshot = null;
  const stalledWrite = new Promise(resolve => { resolveDurableWrite = resolve; });
  const workflow = createWorkflow({
    storage,
    state,
    snapshotCommitWaitMs: 5,
    snapshotStore: {
      supported: true,
      getSnapshot: async () => ({
        id: sessionId,
        snapshotVersion: 2,
        updatedAt: 10,
        messages: [{ role: 'user', content: 'older question', messageIndex: '0' }],
        pendingDisplay: [],
        lastGeneratedImage: null,
      }),
      schedulePut: snapshot => {
        writtenSnapshot = snapshot;
        return stalledWrite;
      },
    },
  });

  const completion = workflow.saveSessionMessages(sessionId, [
    { role: 'user', content: 'question', messageIndex: '0' },
    { role: 'assistant', content: 'answer already returned', responseIndex: '1' },
  ]);
  const released = await Promise.race([
    completion.then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), 200)),
  ]);

  assert.strictEqual(released, true, 'a stalled IndexedDB write must not leave the completed task waiting forever');
  const fallbackKey = `sessions:snapshot-fallback:${sessionId}`;
  const fallback = JSON.parse(storage.getItem(fallbackKey));
  assert.deepStrictEqual(fallback.messages.map(message => message.content), ['question', 'answer already returned']);
  assert.strictEqual(session.snapshotUpdatedAt, 0, 'a timed-out write must not be reported as an IndexedDB commit');

  const reloadedState = createState();
  const reloadedWorkflow = createWorkflow({
    storage,
    state: reloadedState,
    snapshotCommitWaitMs: 5,
    snapshotStore: {
      supported: true,
      getSnapshot: () => new Promise(() => {}),
      schedulePut: async () => {},
    },
  });
  await reloadedWorkflow.loadSessions();
  assert.deepStrictEqual(reloadedState.messages.map(message => message.content), ['question', 'answer already returned'],
    'reload must use the recoverable fallback even when the IndexedDB read itself is stalled');

  resolveDurableWrite(writtenSnapshot);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.strictEqual(storage.getItem(fallbackKey), null, 'the fallback should clear after the original durable write eventually commits');
}


async function testQuotaFallbackCompactsToIncrementalTailAndMergesDurableHistory() {
  const sessionId = 'quota-fallback';
  const fallbackKey = `sessions:snapshot-fallback:${sessionId}`;
  const baseStorage = createStorage({
    sessions: [{
      id: sessionId,
      title: 'Quota fallback',
      updatedAt: 20,
      snapshotUpdatedAt: 10,
      persistenceUpdatedAt: 10,
    }],
    active: sessionId,
  });
  const fallbackAttempts = [];
  const storage = {
    getItem: key => baseStorage.getItem(key),
    removeItem: key => baseStorage.removeItem(key),
    setItem(key, value) {
      if (key === fallbackKey) {
        const candidate = JSON.parse(String(value));
        fallbackAttempts.push(candidate);
        if (!candidate.partial || candidate.messages.length > 6) {
          const error = new Error('localStorage quota exceeded');
          error.name = 'QuotaExceededError';
          throw error;
        }
      }
      baseStorage.setItem(key, value);
    },
  };
  const messages = Array.from({ length: 20 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    content: `latest message ${index}`,
    rawText: `latest message ${index}`,
    html: `<p>${'rendered '.repeat(40)}${index}</p>`,
    presentation: { html: `<div>${'cached '.repeat(40)}</div>`, mode: 'markdown' },
    ...(index % 2 ? { responseIndex: String(index) } : { messageIndex: String(index) }),
  }));
  const session = {
    id: sessionId,
    title: 'Quota fallback',
    messages: [],
    display: [],
    updatedAt: 20,
    snapshotUpdatedAt: 10,
    persistenceUpdatedAt: 10,
  };
  const state = { ...createState(), sessions: [session], activeSessionId: sessionId, messages: [] };
  const workflow = createWorkflow({
    storage,
    state,
    snapshotCommitWaitMs: 5,
    snapshotFallbackTailCount: 12,
    snapshotStore: {
      supported: true,
      getSnapshot: async () => null,
      schedulePut: () => new Promise(() => {}),
    },
  });

  await workflow.saveSessionMessages(sessionId, messages);

  const fallback = JSON.parse(storage.getItem(fallbackKey));
  assert.strictEqual(fallback.partial, true, 'quota pressure should switch the fallback to incremental mode');
  assert.strictEqual(fallback.messages.length, 6, 'the fallback should progressively shrink until it fits');
  assert.ok(fallback.messages.every(message => !Object.prototype.hasOwnProperty.call(message, 'html')),
    'regenerable rendered HTML must not consume emergency fallback capacity');
  assert.ok(fallbackAttempts.length >= 2 && fallbackAttempts[0].partial === true && fallbackAttempts[0].messages.length === 6,
    'the writer must start with a bounded incremental fallback instead of serializing complete history');

  const durableMessages = messages.slice(0, 16).map((message, index) => ({
    ...message,
    content: index >= 14 ? `stale message ${index}` : message.content,
    rawText: index >= 14 ? `stale message ${index}` : message.rawText,
  }));
  const reloadedState = createState();
  const reloadedWorkflow = createWorkflow({
    storage,
    state: reloadedState,
    snapshotCommitWaitMs: 20,
    snapshotStore: {
      supported: true,
      getSnapshot: async () => ({
        id: sessionId,
        snapshotVersion: 2,
        updatedAt: 10,
        messages: durableMessages,
        pendingDisplay: [],
        lastGeneratedImage: null,
      }),
      schedulePut: async () => {},
    },
  });

  await reloadedWorkflow.loadSessions();

  assert.strictEqual(reloadedState.messages.length, 20, 'incremental fallback should extend the last durable snapshot without losing earlier turns');
  assert.strictEqual(reloadedState.messages[14].content, 'latest message 14', 'newer fallback records must replace stale durable records with the same identity');
  assert.strictEqual(reloadedState.messages[15].content, 'latest message 15');
  assert.strictEqual(new Set(reloadedState.messages.map(message => `${message.role}:${message.messageIndex || message.responseIndex}`)).size, 20,
    'durable and fallback history must merge without duplicate user/assistant identities');
  assert.strictEqual(reloadedState.sessions[0].snapshotUpdatedAt, 10,
    'loading a localStorage fallback must not misreport it as a durable IndexedDB commit');
  assert.strictEqual(reloadedState.sessions[0].persistenceUpdatedAt, fallback.updatedAt,
    'the fallback revision must still participate in monotonic persistence ordering');
}


async function testImmediateRefreshBeforeDurableCommitLoadsAssistantFallback() {
  const sessionId = 'immediate-refresh';
  const fallbackKey = `sessions:snapshot-fallback:${sessionId}`;
  const storage = createStorage({
    sessions: [{ id: sessionId, title: 'Immediate refresh', updatedAt: 20, snapshotUpdatedAt: 10, persistenceUpdatedAt: 10 }],
    active: sessionId,
  });
  const session = {
    id: sessionId,
    title: 'Immediate refresh',
    messages: [],
    display: [],
    updatedAt: 20,
    snapshotUpdatedAt: 10,
    persistenceUpdatedAt: 10,
  };
  const state = { ...createState(), sessions: [session], activeSessionId: sessionId, messages: [] };
  let resolveDurableWrite;
  let writtenSnapshot = null;
  const stalledWrite = new Promise(resolve => { resolveDurableWrite = resolve; });
  const workflow = createWorkflow({
    storage,
    state,
    snapshotCommitWaitMs: 10000,
    snapshotStore: {
      supported: true,
      getSnapshot: async () => null,
      schedulePut: snapshot => {
        writtenSnapshot = snapshot;
        return stalledWrite;
      },
    },
  });

  const completion = workflow.saveSessionMessages(sessionId, [
    { role: 'user', content: 'first question', messageIndex: '0' },
    { role: 'assistant', content: 'first answer already visible', responseIndex: '1' },
  ]);

  const immediateFallback = JSON.parse(storage.getItem(fallbackKey));
  assert.deepStrictEqual(immediateFallback.messages.map(message => message.content), ['first question', 'first answer already visible'],
    'the refresh fallback must exist synchronously, before IndexedDB settles or the timeout fires');

  const reloadedState = createState();
  const reloadedWorkflow = createWorkflow({
    storage,
    state: reloadedState,
    snapshotCommitWaitMs: 20,
    snapshotStore: {
      supported: true,
      getSnapshot: async () => ({
        id: sessionId,
        snapshotVersion: 2,
        updatedAt: 10,
        messages: [{ role: 'user', content: 'first question', messageIndex: '0' }],
        pendingDisplay: [],
        lastGeneratedImage: null,
      }),
      schedulePut: async () => {},
    },
  });

  await reloadedWorkflow.loadSessions();
  assert.deepStrictEqual(reloadedState.messages.map(message => message.content), ['first question', 'first answer already visible'],
    'an immediate refresh must merge the visible assistant reply from the synchronous fallback');
  assert.strictEqual(reloadedState.sessions[0].snapshotUpdatedAt, 10,
    'the immediate fallback must not be reported as a completed IndexedDB revision');

  resolveDurableWrite(writtenSnapshot);
  await completion;
  assert.strictEqual(storage.getItem(fallbackKey), null, 'the immediate fallback should clear after the durable write commits');
}

async function testSkippedDurableWriteReturnsRecoverableFallback() {
  const sessionId = 'skipped-durable-write';
  const fallbackKey = `sessions:snapshot-fallback:${sessionId}`;
  const storage = createStorage({
    sessions: [{ id: sessionId, title: 'Skipped durable write', updatedAt: 20 }],
    active: sessionId,
  });
  const session = {
    id: sessionId,
    title: 'Skipped durable write',
    messages: [],
    display: [],
    updatedAt: 20,
    snapshotUpdatedAt: 0,
    persistenceUpdatedAt: 0,
  };
  const state = { ...createState(), sessions: [session], activeSessionId: sessionId, messages: [] };
  const workflow = createWorkflow({
    storage,
    state,
    snapshotCommitWaitMs: 100,
    snapshotStore: {
      supported: true,
      getSnapshot: async () => null,
      schedulePut: async () => null,
    },
  });

  const result = await workflow.saveSessionMessages(sessionId, [
    { role: 'user', content: 'question', messageIndex: '0' },
    { role: 'assistant', content: 'answer retained outside IndexedDB', responseIndex: '1' },
  ]);

  assert.strictEqual(result?.fallback, true, 'a null durable result must explicitly report fallback persistence');
  assert.strictEqual(result?.reason, 'durable-write-skipped');
  assert.strictEqual(session.snapshotUpdatedAt, 0, 'a skipped durable write must not advance the IndexedDB revision');
  const fallback = JSON.parse(storage.getItem(fallbackKey));
  assert.deepStrictEqual(fallback.messages.map(message => message.content), ['question', 'answer retained outside IndexedDB']);
}

async function testDurableCommitToleratesMetadataWriteFailureWhenSessionIndexExists() {
  const sessionId = 'metadata-write-fails';
  const baseStorage = createStorage({
    sessions: [{ id: sessionId, title: 'Metadata write fails', updatedAt: 20 }],
    active: sessionId,
  });
  const storage = {
    getItem: key => baseStorage.getItem(key),
    removeItem: key => baseStorage.removeItem(key),
    setItem(key, value) {
      if (key === 'sessions') {
        const error = new Error('session index quota exceeded');
        error.name = 'QuotaExceededError';
        throw error;
      }
      baseStorage.setItem(key, value);
    },
  };
  const session = {
    id: sessionId,
    title: 'Metadata write fails',
    messages: [],
    display: [],
    updatedAt: 20,
    snapshotUpdatedAt: 0,
    persistenceUpdatedAt: 0,
  };
  const state = { ...createState(), sessions: [session], activeSessionId: sessionId, messages: [] };
  const workflow = createWorkflow({
    storage,
    state,
    snapshotCommitWaitMs: 0,
    snapshotStore: {
      supported: true,
      getSnapshot: async () => null,
      schedulePut: async () => ({}),
    },
  });

  const result = await workflow.saveSessionMessages(sessionId, [
    { role: 'user', content: 'question', messageIndex: '0' },
    { role: 'assistant', content: 'answer', responseIndex: '1' },
  ]);

  assert.notStrictEqual(result?.fallback, true, 'a successful durable write must not be downgraded to fallback');
  assert.ok(session.snapshotUpdatedAt > 0, 'the durable revision must still be recorded');
  assert.ok(JSON.parse(baseStorage.getItem('sessions')).some(item => item.id === sessionId),
    'the previously stored session index remains available when a metadata rewrite hits quota');
}

async function testPersistenceRejectsWhenDurableAndFallbackWritesBothFail() {
  const sessionId = 'all-writes-fail';
  const fallbackKey = `sessions:snapshot-fallback:${sessionId}`;
  const baseStorage = createStorage({
    sessions: [{ id: sessionId, title: 'All writes fail', updatedAt: 20 }],
    active: sessionId,
  });
  const storage = {
    getItem: key => baseStorage.getItem(key),
    removeItem: key => baseStorage.removeItem(key),
    setItem(key, value) {
      if (key === fallbackKey) {
        const error = new Error('localStorage quota exceeded');
        error.name = 'QuotaExceededError';
        throw error;
      }
      baseStorage.setItem(key, value);
    },
  };
  const session = {
    id: sessionId,
    title: 'All writes fail',
    messages: [],
    display: [],
    updatedAt: 20,
    snapshotUpdatedAt: 0,
    persistenceUpdatedAt: 0,
  };
  const state = { ...createState(), sessions: [session], activeSessionId: sessionId, messages: [] };
  const workflow = createWorkflow({
    storage,
    state,
    snapshotCommitWaitMs: 0,
    snapshotStore: {
      supported: true,
      getSnapshot: async () => null,
      schedulePut: async () => {
        const error = new Error('IndexedDB serialization failed');
        error.name = 'DataCloneError';
        throw error;
      },
    },
  });

  await assert.rejects(
    workflow.saveSessionMessages(sessionId, [
      { role: 'user', content: 'question', messageIndex: '0' },
      { role: 'assistant', content: 'unsaved answer', responseIndex: '1' },
    ]),
    error => error?.name === 'SessionPersistenceError'
      && error?.code === 'SESSION_PERSISTENCE_FAILED'
      && error?.persistenceFailure === true
      && error?.fallbackRetained === false,
    'the caller must be told when neither IndexedDB nor the synchronous fallback retained the reply'
  );
}

async function testUnsupportedIndexedDbUsesImmediateRecoverableFallback() {
  const sessionId = 'unsupported-indexeddb';
  const storage = createStorage({
    sessions: [{ id: sessionId, title: 'No IndexedDB', updatedAt: 20 }],
    active: sessionId,
  });
  const session = {
    id: sessionId,
    title: 'No IndexedDB',
    messages: [],
    display: [],
    updatedAt: 20,
    snapshotUpdatedAt: 0,
    persistenceUpdatedAt: 0,
  };
  const state = { ...createState(), sessions: [session], activeSessionId: sessionId, messages: [] };
  let writes = 0;
  const workflow = createWorkflow({
    storage,
    state,
    snapshotCommitWaitMs: 1000,
    snapshotStore: {
      supported: false,
      getSnapshot: async () => null,
      schedulePut: async () => { writes += 1; },
    },
  });

  const committed = await Promise.race([
    workflow.saveSessionMessages(sessionId, [
      { role: 'user', content: 'question without IndexedDB', messageIndex: '0' },
      { role: 'assistant', content: 'answer remains recoverable', responseIndex: '1' },
    ]).then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), 100)),
  ]);

  assert.strictEqual(committed, true, 'unsupported IndexedDB should not impose the normal commit wait');
  assert.strictEqual(writes, 0, 'the workflow should not call an unsupported snapshot writer');
  assert.strictEqual(session.snapshotUpdatedAt, 0, 'local fallback must remain distinct from a durable revision');
  const fallback = JSON.parse(storage.getItem(`sessions:snapshot-fallback:${sessionId}`));
  assert.deepStrictEqual(fallback.messages.map(message => message.content), ['question without IndexedDB', 'answer remains recoverable']);
}

async function testSessionRichPromptMetadataRoundTripsThroughLocalStorage() {
  const sessionId = 'rich-prompt-meta';
  const storage = createStorage({
    sessions: [{
      id: sessionId,
      title: 'Rich prompt metadata',
      systemPrompt: '纯文本',
      systemPromptHtml: '<p><strong>纯文本</strong></p>',
      hasSystemPromptOverride: true,
      imageStylePrompt: '水彩',
      imageStylePromptHtml: '<p><em>水彩</em></p>',
      hasImageStylePromptOverride: true,
      updatedAt: 20,
    }],
    active: sessionId,
  });
  const state = createState();
  const workflow = createWorkflow({
    storage,
    state,
    snapshotStore: {
      supported: true,
      getSnapshot: async () => null,
      schedulePut: async () => {},
    },
  });

  await workflow.loadSessions();
  assert.strictEqual(state.sessions[0].systemPromptHtml, '<p><strong>纯文本</strong></p>');
  assert.strictEqual(state.sessions[0].imageStylePromptHtml, '<p><em>水彩</em></p>');

  state.sessions[0].systemPromptHtml = '<p><strong>更新</strong></p>';
  workflow.saveSessionsMeta();
  const saved = JSON.parse(storage.getItem('sessions'))[0];
  assert.strictEqual(saved.systemPromptHtml, '<p><strong>更新</strong></p>');
  assert.strictEqual(saved.imageStylePromptHtml, '<p><em>水彩</em></p>');
}

module.exports = [
  testCurrentSnapshotFormatLoadsNormally,
  testLegacyLocalStoragePayloadIsIgnored,
  testVersionOneSnapshotIsMigrated,
  testStalledSnapshotWriteReleasesCompletionAndKeepsRecoverableFallback,
  testQuotaFallbackCompactsToIncrementalTailAndMergesDurableHistory,
  testImmediateRefreshBeforeDurableCommitLoadsAssistantFallback,
  testSkippedDurableWriteReturnsRecoverableFallback,
  testDurableCommitToleratesMetadataWriteFailureWhenSessionIndexExists,
  testPersistenceRejectsWhenDurableAndFallbackWritesBothFail,
  testUnsupportedIndexedDbUsesImmediateRecoverableFallback,
  testSessionRichPromptMetadataRoundTripsThroughLocalStorage,
];
