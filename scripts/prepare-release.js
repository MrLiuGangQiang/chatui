#!/usr/bin/env node
'use strict';

const {
  ROOT,
  incrementVersion,
  readVersion,
  syncPackageVersions,
  validateVersion,
  writeVersion,
} = require('./version-source');

function prepareRelease({ root = ROOT, version } = {}) {
  const currentVersion = readVersion({ root });
  const nextVersion = version ? validateVersion(String(version).trim()) : incrementVersion(currentVersion);
  if (nextVersion === currentVersion) {
    throw new Error(`[release-prepare] explicit version ${nextVersion} must differ from the current version`);
  }
  writeVersion({ root, version: nextVersion });
  syncPackageVersions({ root, version: nextVersion });
  return { previousVersion: currentVersion, version: nextVersion };
}

if (require.main === module) {
  try {
    const result = prepareRelease({ version: process.argv[2] });
    console.log(`Prepared release v${result.version} (previously v${result.previousVersion}).`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { prepareRelease };
