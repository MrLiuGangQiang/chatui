'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const runtimeService = require('../../client/services/runtime-service');

async function testVisibleVersionExcludesBuildIdentity() {
  const version = await runtimeService.requestAppVersion({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        version: '1.9.3',
        gitSha: '9c4d2a34ab17a9aee2f2c1abd627a4ff66239456',
        sourceRevision: 'sha256:example',
        dirty: false,
        mode: 'image'
      })
    })
  });

  assert.strictEqual(version, '1.9.3');
}


async function testRuntimeIdentityMismatchNavigatesToBuildAddressedEntryBeforeStartup() {
  const source = fs.readFileSync(path.join(__dirname, '../../client/app/runtime.js'), 'utf8');
  const navigations = [];
  const windowRef = {
    location: { replace: value => navigations.push(value) },
    ChatUIApp: {},
    ChatUIRuntimeService: {
      requestRuntimeIdentity: async () => ({
        version: '1.10.68', gitSha: 'new-sha', sourceRevision: 'sha256:new-build',
      }),
    },
  };
  const context = {
    window: windowRef,
    document: { querySelectorAll: () => [], getElementById: () => null },
    setTimeout,
    console,
  };
  vm.runInNewContext(source, context, { filename: 'client/app/runtime.js' });
  const result = await windowRef.ChatUIApp.runtime.ensureCurrentRuntimeBuild({
    entryIdentity: { version: '1.10.67', sourceRevision: 'sha256:old-build' },
    locationRef: windowRef.location,
    runtimeService: windowRef.ChatUIRuntimeService,
    fetchImpl: async () => { throw new Error('runtime service should own identity request'); },
  });
  assert.strictEqual(result.reloading, true);
  assert.deepStrictEqual(navigations, ['/__chatui/sha256%3Anew-build']);
}

function testSetDisplayedVersionKeepsAnnouncementHeaderInSync() {
  const source = fs.readFileSync(path.join(__dirname, '../../client/app/runtime.js'), 'utf8');
  const announcementVersion = { textContent: '' };
  const doc = {
    querySelectorAll: () => [],
    getElementById: (id) => (id === 'announcementVersion' ? announcementVersion : null),
  };
  const windowRef = { ChatUIApp: {} };
  vm.runInNewContext(source, { window: windowRef, document: doc, setTimeout, console }, { filename: 'client/app/runtime.js' });
  const label = windowRef.ChatUIApp.runtime.setDisplayedVersion('2.0.7', doc);
  assert.strictEqual(label, 'v2.0.7');
  assert.strictEqual(announcementVersion.textContent, '2.0.7', 'the announcement header must follow the settings version');
}


async function testRuntimeFreshnessGuardReloadsMismatchedPageAndFailsOpenOnProbeError() {
  const source = fs.readFileSync(path.join(__dirname, '../../client/app/runtime.js'), 'utf8');
  const navigations = [];
  const windowRef = {
    location: { replace: value => navigations.push(value) },
    ChatUIApp: {},
  };
  vm.runInNewContext(source, {
    window: windowRef,
    document: { querySelectorAll: () => [], getElementById: () => null },
    setTimeout,
    console,
  }, { filename: 'client/app/runtime.js' });

  let probes = 0;
  const guard = windowRef.ChatUIApp.runtime.createRuntimeFreshnessGuard({
    checkBuild: async () => {
      probes += 1;
      return windowRef.ChatUIApp.runtime.ensureCurrentRuntimeBuild({
        entryIdentity: { version: '1.10.67', sourceRevision: 'sha256:old-build' },
        locationRef: windowRef.location,
        fetchImpl: async () => { throw new Error('runtime service should own identity request'); },
        runtimeService: {
          requestRuntimeIdentity: async () => ({
            version: '1.10.68',
            gitSha: 'new-sha',
            sourceRevision: 'sha256:new-build',
          }),
        },
      });
    },
  });

  const [first, second] = await Promise.all([guard(), guard()]);
  assert.strictEqual(first, false, 'a mismatched page must block dispatch while reloading');
  assert.strictEqual(second, false, 'concurrent dispatch guards must receive the same reloading decision');
  assert.strictEqual(probes, 1, 'concurrent dispatch checks must share one runtime probe');
  assert.deepStrictEqual(navigations, ['/__chatui/sha256%3Anew-build']);

  const failingGuard = windowRef.ChatUIApp.runtime.createRuntimeFreshnessGuard({
    checkBuild: async () => { throw new Error('version endpoint unavailable'); },
  });
  assert.strictEqual(await failingGuard(), true, 'a failed version probe must preserve the existing fail-open dispatch path');
}


module.exports = [testVisibleVersionExcludesBuildIdentity, testRuntimeIdentityMismatchNavigatesToBuildAddressedEntryBeforeStartup, testSetDisplayedVersionKeepsAnnouncementHeaderInSync, testRuntimeFreshnessGuardReloadsMismatchedPageAndFailsOpenOnProbeError];
