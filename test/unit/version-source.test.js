'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  incrementVersion,
  parseVersion,
  readVersion,
} = require('../../scripts/version-source');
const { prepareRelease } = require('../../scripts/prepare-release');

function fixtureRoot(version = '1.10.7') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-version-source-'));
  fs.writeFileSync(path.join(root, 'version.json'), `${JSON.stringify({ version }, null, 2)}\n`);
  fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify({ name: 'fixture', version: '0.0.1', private: true }, null, 2)}\n`);
  fs.writeFileSync(path.join(root, 'package-lock.json'), `${JSON.stringify({
    name: 'fixture', version: '0.0.1', lockfileVersion: 3, packages: { '': { name: 'fixture', version: '0.0.1' } },
  }, null, 2)}\n`);
  return root;
}

function testVersionIncrementUsesPatchBeforeMinorCarry() {
  assert.strictEqual(incrementVersion('1.10.7'), '1.10.8');
  assert.strictEqual(incrementVersion('1.10.98'), '1.10.99');
  assert.strictEqual(incrementVersion('1.10.99'), '1.11.0');
}

function testVersionSourceRejectsInvalidStoredValues() {
  for (const value of ['', '1.2', '1.2.100', '1.-1.2', '01.2.3', '1.02.3']) {
    assert.throws(() => parseVersion(value), /version must match|patch component/);
  }
  const root = fixtureRoot('1.2.100');
  try { assert.throws(() => readVersion({ root }), /patch component/); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function testPrepareReleaseUpdatesCanonicalSourceMirrors() {
  const root = fixtureRoot('1.10.99');
  try {
    const result = prepareRelease({ root });
    assert.strictEqual(result.version, '1.11.0');
    assert.strictEqual(readVersion({ root }), '1.11.0');
    const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const packageLock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
    assert.strictEqual(packageJson.version, '1.11.0');
    assert.strictEqual(packageLock.version, '1.11.0');
    assert.strictEqual(packageLock.packages[''].version, '1.11.0');
    assert.strictEqual(fs.existsSync(path.join(root, 'docs')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}


function testPrepareReleaseSupportsExplicitMajorVersion() {
  const root = fixtureRoot('1.10.7');
  try {
    const result = prepareRelease({ root, version: '2.0.0' });
    assert.strictEqual(result.version, '2.0.0');
    assert.strictEqual(readVersion({ root }), '2.0.0');
    const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const packageLock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
    assert.strictEqual(packageJson.version, '2.0.0');
    assert.strictEqual(packageLock.version, '2.0.0');
    assert.strictEqual(packageLock.packages[''].version, '2.0.0');
    assert.strictEqual(fs.existsSync(path.join(root, 'docs')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testPrepareReleaseRejectsUsingCurrentVersionExplicitly() {
  const root = fixtureRoot('1.10.7');
  try {
    assert.throws(() => prepareRelease({ root, version: '1.10.7' }), /must differ from the current version/);
    assert.strictEqual(readVersion({ root }), '1.10.7');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

module.exports = [
  testVersionIncrementUsesPatchBeforeMinorCarry,
  testVersionSourceRejectsInvalidStoredValues,
  testPrepareReleaseUpdatesCanonicalSourceMirrors,
  testPrepareReleaseSupportsExplicitMajorVersion,
  testPrepareReleaseRejectsUsingCurrentVersionExplicitly,
];
