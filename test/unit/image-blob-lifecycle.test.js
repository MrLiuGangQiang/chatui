'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const mediaWorkflow = require('../../client/app/media-workflow');
const submitHelpers = require('../../client/app/submit-workflow.helpers');

const ROOT = path.resolve(__dirname, '../..');

function loadImageStoreHelpers() {
  const dom = new JSDOM('', { runScripts: 'outside-only' });
  dom.window.eval(fs.readFileSync(path.join(ROOT, 'client/app/image-store.js'), 'utf8'));
  const helpers = dom.window.ChatUIApp.imageStore;
  dom.window.close();
  return helpers;
}

function makeStorage(entries = []) {
  const values = new Map(entries);
  return {
    get length() { return values.size; },
    key(index) { return [...values.keys()][index] ?? null; },
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
  };
}

function createWorkflow({ storage = makeStorage(), deleted = [], stored = new Map(), now = Date.now() } = {}) {
  const helpers = loadImageStoreHelpers();
  const state = {
    sessions: [],
    attachments: [],
    attachmentDrafts: new Map(),
    activeRuns: new Map(),
    liveRuns: new Map(),
    activeSessionId: '',
  };
  const workflow = mediaWorkflow.createMediaWorkflow({
    IMAGE_DB: 'test-db',
    IMAGE_STORE: 'images',
    TRANSPARENT_PIXEL: 'data:image/gif;base64,transparent',
    URL: {
      createObjectURL: () => 'blob:test-image',
      revokeObjectURL: () => {},
    },
    document: new JSDOM('').window.document,
    localStorage: storage,
    state,
    sessionImageJobKey: id => `image:${id}`,
    sessionChatJobKey: id => `chat:${id}`,
    sessionAgentJobKey: id => `agent:${id}`,
    batchHelpers: submitHelpers,
    pendingSubmitKey: id => `pending:${id}`,
    now: () => now,
    imageStoreHelpers: {
      ...helpers,
      createImageStore: () => ({
        openImageDb: async () => null,
        putImageBlob: async (key, blob) => { stored.set(key, blob); },
        getImageBlob: async key => stored.get(key) || null,
        clearImageDb: async () => stored.clear(),
        deleteImageDbKeys: async keys => {
          for (const key of keys) {
            deleted.push(key);
            stored.delete(key);
          }
        },
        getImageDbKeys: async () => [...stored.keys()],
      }),
      dataUrlToBlob: async () => new Blob(['image'], { type: 'image/png' }),
      imageBlobSize: async () => ({ width: 1, height: 1 }),
      fitImageThumb: () => ({ width: 1, height: 1 }),
    },
  });
  return { workflow, storage, deleted, stored, state };
}

function testImageReferenceScanKeepsKeysContainingSpaces() {
  const helpers = loadImageStoreHelpers();
  const key = 'img-1760000000000-abcd-Screenshot 2026-12-22 at 10.30.00.png';
  assert.deepStrictEqual(
    [...helpers.collectIndexedDbKeys({ src: `indexeddb://${key}` })],
    [key],
    'a durable image reference must never be truncated at the first space',
  );
}

async function testPersistedImageKeysAreOpaqueAndWhitespaceFree() {
  const { workflow, stored } = createWorkflow();
  const persisted = await workflow.persistImageSrc(
    'data:image/png;base64,AAAA',
    'Screenshot 2026-12-22 at 10.30.00.png',
    { returnDisplayUrl: true },
  );
  const key = persisted.persistedSrc.replace(/^indexeddb:\/\//, '');
  assert.ok(stored.has(key), 'the persisted key must match the IndexedDB record');
  assert.ok(!/[\s"'<>`\\]/.test(key), 'storage keys must not depend on user-controlled filename characters');
}

async function testAgentAndBatchSnapshotsKeepLiveImageReferences() {
  const storage = makeStorage([
    ['agent:session-a', JSON.stringify({ liveImages: [{ src: 'indexeddb://agent-live-image' }] })],
    [submitHelpers.imageBatchIndexKey('session-a'), JSON.stringify({ children: [{ jobId: 'imgjob-1' }] })],
    [submitHelpers.imageBatchChildKey('session-a', 'imgjob-1'), JSON.stringify({
      imageContext: JSON.stringify({ attachments: [{ src: 'indexeddb://batch-child-image' }] }),
    })],
  ]);
  const { workflow } = createWorkflow({ storage });
  const keys = workflow.collectSessionImageKeys({ id: 'session-a' });
  assert.ok(keys.includes('agent-live-image'), 'an active Agent job snapshot must protect its live image Blob');
  assert.ok(keys.includes('batch-child-image'), 'an image batch child snapshot must protect its image Blob');
}

async function testOrphanCleanupDoesNotDeleteFreshImagesAwaitingMessageCommit() {
  const now = 1_800_000_000_000;
  const recentKey = `img-${now - 60_000}-fresh-image.png`;
  const oldKey = `img-${now - 25 * 60 * 60 * 1000}-old-image.png`;
  const unknownKey = 'legacy-image.png';
  const stored = new Map([[recentKey, {}], [oldKey, {}], [unknownKey, {}]]);
  const deleted = [];
  const { workflow } = createWorkflow({ stored, deleted, now });

  await workflow.deleteOrphanImageBlobs([]);

  assert.deepStrictEqual(deleted, [oldKey],
    'cleanup must keep recent or unknown-age Blobs and only remove clearly old orphans');
}

async function testPersistentStorageRequestIsSingleShot() {
  const helpers = loadImageStoreHelpers();
  let persistCalls = 0;
  const navigatorRef = {
    storage: {
      persisted: async () => false,
      persist: async () => {
        persistCalls += 1;
        return true;
      },
    },
  };
  assert.strictEqual(await helpers.requestPersistentStorage(navigatorRef), true);
  assert.strictEqual(await helpers.requestPersistentStorage(navigatorRef), false);
  assert.strictEqual(persistCalls, 1, 'persistent storage must be requested at most once per page');
}

function testClearChatOnlyDeletesImagesNotRetainedByOtherSessions() {
  const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const start = app.indexOf('async function clearChat()');
  const end = app.indexOf('function isReasoningControlLocked', start);
  const clearChat = start >= 0 && end > start ? app.slice(start, end) : '';
  assert.ok(clearChat.includes('const remainingSessions=state.sessions.filter'), 'clear chat must compute the remaining sessions before deleting Blobs');
  assert.ok(clearChat.includes('const retained=collectAllSessionImageKeys(remainingSessions)'), 'clear chat must protect Blobs retained by another session');
  assert.ok(clearChat.includes('deleteImageDbKeys(t.filter(key=>!retained.has(key)))'), 'clear chat must delete only unreferenced session keys');
  assert.ok(!clearChat.includes('deleteOrphanImageBlobs(state.sessions)'), 'clear chat must not run a global orphan sweep against concurrent writes');
  assert.ok(
    app.includes('sessionAgentJobKey,batchHelpers:window.ChatUISubmitWorkflowHelpers'),
    'media cleanup wiring must inspect Agent and image batch snapshots',
  );
}

module.exports = [
  testImageReferenceScanKeepsKeysContainingSpaces,
  testPersistedImageKeysAreOpaqueAndWhitespaceFree,
  testAgentAndBatchSnapshotsKeepLiveImageReferences,
  testOrphanCleanupDoesNotDeleteFreshImagesAwaitingMessageCommit,
  testPersistentStorageRequestIsSingleShot,
  testClearChatOnlyDeletesImagesNotRetainedByOtherSessions,
];
