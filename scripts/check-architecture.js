#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { collectForbiddenDependencies } = require('./architecture-dependencies');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_BASELINE_PATH = path.join(__dirname, 'architecture-baseline.json');
const SOURCE_ROOTS = ['client', 'server', 'shared'];
const GLOBAL_EXPORT_PATTERN = /(?:window|root(?:\.window)?)\.ChatUI[A-Za-z0-9_$]*\s*=/g;
const WITH_SCOPE_PATTERN = /\bwith\s*\(/g;

function fail(message) {
  throw new Error(`[architecture-check] ${message}`);
}

function readBaseline(filePath = DEFAULT_BASELINE_PATH) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function listJavaScriptFiles(root = ROOT) {
  const files = [];
  for (const relativeRoot of SOURCE_ROOTS) {
    const sourceRoot = path.join(root, relativeRoot);
    if (!fs.existsSync(sourceRoot)) continue;
    const queue = [sourceRoot];
    while (queue.length) {
      const current = queue.pop();
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const fullPath = path.join(current, entry.name);
        if (entry.isDirectory()) queue.push(fullPath);
        else if (entry.isFile() && entry.name.endsWith('.js')) files.push(fullPath);
      }
    }
  }
  return files.sort();
}

function countMatches(source, pattern) {
  return (String(source || '').match(pattern) || []).length;
}

function relativePath(root, filePath) {
  return path.relative(root, filePath).replace(/\\/g, '/');
}

function normalizeLegacyForbiddenDependencies(value) {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    fail('legacyForbiddenDependencies must be an object mapping file paths to target layers.');
  }
  const normalized = {};
  for (const [relative, targets] of Object.entries(value)) {
    if (!Array.isArray(targets)) {
      fail(`legacyForbiddenDependencies.${relative} must be an array of target layers.`);
    }
    normalized[relative] = Array.from(new Set(
      targets.map(target => String(target || '').trim()).filter(Boolean)
    )).sort();
  }
  return normalized;
}

function checkForbiddenDependencies(dependencyResult, baseline) {
  const legacy = normalizeLegacyForbiddenDependencies(baseline.legacyForbiddenDependencies);
  const observedByFile = new Map(dependencyResult.nodes.map(node => [node.file, node]));
  for (const node of dependencyResult.nodes) {
    const allowed = new Set(legacy[node.file] || []);
    for (const target of node.targets) {
      if (allowed.has(target.toLayer)) continue;
      const via = target.reasons.length ? ` via ${target.reasons.join(', ')}` : '';
      fail(`${node.file} adds forbidden dependency ${node.fromLayer} -> ${target.toLayer}${via}. New layer-direction violations are forbidden; remove the dependency instead of adding it to scripts/architecture-baseline.json.`);
    }
  }
  for (const [file, allowedTargets] of Object.entries(legacy)) {
    const observed = observedByFile.get(file);
    const observedTargets = new Set(observed?.targets.map(target => target.toLayer) || []);
    for (const target of allowedTargets) {
      if (observedTargets.has(target)) continue;
      fail(`${file} no longer has the recorded forbidden dependency to ${target}. Update scripts/architecture-baseline.json to remove repaid architecture debt.`);
    }
  }
}

function checkArchitecture({ root = ROOT, baseline = readBaseline() } = {}) {
  const appPath = path.join(root, 'app.js');
  if (!fs.existsSync(appPath)) fail('root app.js is missing.');
  const appJsBytes = fs.statSync(appPath).size;
  if (appJsBytes > Number(baseline.appJsMaxBytes)) {
    fail(`root app.js grew to ${appJsBytes} bytes (budget: ${baseline.appJsMaxBytes}). Move business logic into client modules instead.`);
  }

  const javascriptFiles = listJavaScriptFiles(root);
  const sourceByFile = new Map();
  const legacyWithScopes = baseline.legacyWithScopes || {};
  const observedLegacyWithScopes = new Map();
  let globalNamespaceExports = 0;
  let withScopes = 0;
  for (const filePath of javascriptFiles) {
    const source = fs.readFileSync(filePath, 'utf8');
    sourceByFile.set(filePath, source);
    const relative = relativePath(root, filePath);
    const fileWithScopes = countMatches(source, WITH_SCOPE_PATTERN);
    observedLegacyWithScopes.set(relative, fileWithScopes);
    const allowedWithScopes = Number(legacyWithScopes[relative] || 0);
    if (fileWithScopes > allowedWithScopes) {
      fail(`${relative} contains ${fileWithScopes} with-scopes (legacy allowance: ${allowedWithScopes}). New or expanded with-scopes are forbidden.`);
    }
    withScopes += fileWithScopes;
    globalNamespaceExports += countMatches(source, GLOBAL_EXPORT_PATTERN);
  }

  for (const [relative, expectedCount] of Object.entries(legacyWithScopes)) {
    const observedCount = observedLegacyWithScopes.get(relative) || 0;
    if (observedCount !== Number(expectedCount)) {
      fail(`${relative} contains ${observedCount} with-scopes, but its legacy baseline records ${expectedCount}. Update the baseline when removing recorded legacy debt.`);
    }
  }

  if (globalNamespaceExports > Number(baseline.maxGlobalNamespaceExports)) {
    fail(`browser global namespace exports grew to ${globalNamespaceExports} (budget: ${baseline.maxGlobalNamespaceExports}). Use explicit module composition instead.`);
  }

  const dependencyResult = collectForbiddenDependencies({ root, files: javascriptFiles, sources: sourceByFile });
  checkForbiddenDependencies(dependencyResult, baseline);

  return {
    appJsBytes,
    appJsMaxBytes: Number(baseline.appJsMaxBytes),
    withScopes,
    globalNamespaceExports,
    forbiddenDependencies: dependencyResult.count,
  };
}

if (require.main === module) {
  const result = checkArchitecture();
  console.log(`Architecture checks passed: app.js ${result.appJsBytes}/${result.appJsMaxBytes} bytes, ${result.withScopes} legacy with-scopes, ${result.globalNamespaceExports} browser global exports, ${result.forbiddenDependencies} legacy dependency edges.`);
}

module.exports = {
  ROOT,
  DEFAULT_BASELINE_PATH,
  SOURCE_ROOTS,
  GLOBAL_EXPORT_PATTERN,
  WITH_SCOPE_PATTERN,
  readBaseline,
  listJavaScriptFiles,
  countMatches,
  checkArchitecture,
};
