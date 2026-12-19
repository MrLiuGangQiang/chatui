#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { ROOT, checkProject, readJson } = require('./check-project');
const { readVersion, validateVersion } = require('./version-source');

function releaseVersion(tag) {
  const match = /^v(\d+\.\d+\.\d+)$/.exec(String(tag || ''));
  if (!match) throw new Error('[release-check] expected a tag in vMAJOR.MINOR.PATCH format.');
  return validateVersion(match[1]);
}

function verifyReleaseNotes(tag, { root = ROOT } = {}) {
  const relativePath = `docs/releases/${tag}.md`;
  const notesPath = path.join(root, 'docs', 'releases', `${tag}.md`);
  let stat;
  try {
    stat = fs.statSync(notesPath);
  } catch {
    throw new Error(`[release-check] release notes are missing: ${relativePath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`[release-check] release notes must be a regular file: ${relativePath}`);
  }
  const body = fs.readFileSync(notesPath, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!body) {
    throw new Error(`[release-check] release notes are empty: ${relativePath}`);
  }
  const [firstLine, ...rest] = body.split(/\r?\n/);
  const expectedHeading = `# ChatUI ${tag}`;
  if (firstLine.trim() !== expectedHeading) {
    throw new Error(`[release-check] release notes heading must be "${expectedHeading}": ${relativePath}`);
  }
  if (!rest.join('\n').trim()) {
    throw new Error(`[release-check] release notes must include user-readable details: ${relativePath}`);
  }
  return { relativePath, body };
}

function verifyRelease(tag, { root = ROOT } = {}) {
  const expected = releaseVersion(tag);
  const project = checkProject({ root });
  const canonicalVersion = readVersion({ root });
  const packageJson = readJson('package.json', root);
  const packageLock = readJson('package-lock.json', root);
  if (canonicalVersion !== expected) {
    throw new Error(`[release-check] ${tag} must match version.json (found ${canonicalVersion}).`);
  }
  if (packageJson.version !== canonicalVersion || packageLock.version !== canonicalVersion || packageLock.packages?.['']?.version !== canonicalVersion) {
    throw new Error(`[release-check] package.json and package-lock.json must mirror version.json ${canonicalVersion}.`);
  }
  const notes = verifyReleaseNotes(tag, { root });
  return { ...project, tag, releaseNotes: notes.relativePath };
}

if (require.main === module) {
  const result = verifyRelease(process.argv[2]);
  console.log(`Release metadata and notes are valid for ${result.tag} (${result.releaseNotes}).`);
}

module.exports = { releaseVersion, verifyRelease, verifyReleaseNotes };
