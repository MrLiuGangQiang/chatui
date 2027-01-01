'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const packageJson = require('../../package.json');
const packageLock = require('../../package-lock.json');
const dependencyLoader = require('../../client/app/markdown/dependency-loader');

const ROOT = path.join(__dirname, '../..');

function assertExactVersion(value, label) {
  assert.match(String(value || ''), /^\d+\.\d+\.\d+$/, `${label} must use an exact version`);
}

function testBrowserVendorPackagesStayInSync() {
  const cases = [
    {
      packageName: 'dompurify',
      resourceId: 'dompurify',
      vendorPath: 'vendor/purify.min.js',
      installedPath: 'node_modules/dompurify/dist/purify.min.js',
    },
    {
      packageName: 'markdown-it',
      resourceId: 'markdown-it',
      vendorPath: 'vendor/markdown-it.min.js',
      installedPath: 'node_modules/markdown-it/dist/markdown-it.min.js',
    },
    {
      packageName: 'katex',
      resourceId: 'katex',
      vendorPath: 'vendor/katex.min.js',
      installedPath: 'node_modules/katex/dist/katex.min.js',
    },
    {
      packageName: 'mermaid',
      resourceId: 'mermaid',
      vendorPath: 'vendor/mermaid.min.js',
      installedPath: 'node_modules/mermaid/dist/mermaid.min.js',
    },
  ];

  for (const item of cases) {
    const version = packageJson.devDependencies[item.packageName];
    assertExactVersion(version, item.packageName);
    assert.strictEqual(packageLock.packages[''].devDependencies[item.packageName], version,
      `${item.packageName} root lock metadata must match package.json`);
    assert.strictEqual(packageLock.packages[`node_modules/${item.packageName}`]?.version, version,
      `${item.packageName} installed lock version must match package.json`);

    const resource = dependencyLoader.resources.scripts.find(candidate => candidate.id === item.resourceId);
    assert.ok(resource, `${item.resourceId} must remain registered in the browser dependency loader`);
    assert.ok(resource.cdn.includes(`/${item.packageName}/${version}/`),
      `${item.resourceId} CDN fallback must use the package version shipped locally`);

    const vendor = fs.readFileSync(path.join(ROOT, item.vendorPath));
    const installed = fs.readFileSync(path.join(ROOT, item.installedPath));
    assert.strictEqual(Buffer.compare(vendor, installed), 0,
      `${item.vendorPath} must be byte-identical to the installed ${item.packageName} distribution`);
  }
}

function testKatexStylesAndFontsStayInSync() {
  const version = packageJson.devDependencies.katex;
  const cssResource = dependencyLoader.resources.styles.find(candidate => candidate.id === 'katex-css');
  assert.ok(cssResource, 'katex-css must remain registered in the browser dependency loader');
  assert.ok(cssResource.cdn.includes(`/katex/${version}/`),
    'the KaTeX CSS CDN fallback must use the package version shipped locally');

  const vendorCss = fs.readFileSync(path.join(ROOT, 'vendor/katex.min.css'));
  const installedCss = fs.readFileSync(path.join(ROOT, 'node_modules/katex/dist/katex.min.css'));
  assert.strictEqual(Buffer.compare(vendorCss, installedCss), 0,
    'vendor/katex.min.css must be byte-identical to the installed KaTeX distribution');

  const installedFontsDir = path.join(ROOT, 'node_modules/katex/dist/fonts');
  const vendorFontsDir = path.join(ROOT, 'vendor/fonts');
  const installedFonts = fs.readdirSync(installedFontsDir).sort();
  const vendorFonts = fs.readdirSync(vendorFontsDir).sort();
  assert.deepStrictEqual(vendorFonts, installedFonts,
    'vendor/fonts must contain exactly the KaTeX font set shipped by the installed package');
  for (const font of installedFonts) {
    assert.strictEqual(Buffer.compare(
      fs.readFileSync(path.join(vendorFontsDir, font)),
      fs.readFileSync(path.join(installedFontsDir, font)),
    ), 0, `vendor/fonts/${font} must match the installed KaTeX distribution`);
  }
}

function testModernScreenshotVendorMatchesInstalledVersion() {
  const version = packageJson.devDependencies['modern-screenshot'];
  assertExactVersion(version, 'modern-screenshot');
  assert.strictEqual(packageLock.packages[''].devDependencies['modern-screenshot'], version,
    'modern-screenshot root lock metadata must match package.json');
  assert.strictEqual(packageLock.packages['node_modules/modern-screenshot']?.version, version,
    'modern-screenshot installed lock version must match package.json');
  const vendor = fs.readFileSync(path.join(ROOT, 'vendor/modern-screenshot.min.js'));
  const installed = fs.readFileSync(path.join(ROOT, 'node_modules/modern-screenshot/dist/index.js'));
  assert.strictEqual(Buffer.compare(vendor, installed), 0,
    'vendor/modern-screenshot.min.js must be byte-identical to the installed browser bundle');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(indexHtml.includes(`vendor/modern-screenshot.min.js?v=${version}`),
    'index.html must cache-bust the exact vendored modern-screenshot version');
}
function testUndiciDependencyAndOverrideStayInSync() {
  const version = packageJson.dependencies.undici;
  assertExactVersion(version, 'undici');
  assert.strictEqual(packageJson.overrides.undici, version,
    'the direct undici dependency and npm override must not diverge');
  assert.strictEqual(packageLock.packages[''].dependencies.undici, version,
    'the root lock metadata must match the undici dependency');
  assert.strictEqual(packageLock.packages['node_modules/undici']?.version, version,
    'the resolved undici version must match the audited direct dependency');
}

function testDependencyLoaderHasExplicitCacheRevision() {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.match(indexHtml, /client\/app\/markdown\/dependency-loader\.js\?v=[0-9.]+/,
    'the browser dependency loader must keep an explicit cache-busting revision');
}

module.exports = [
  testBrowserVendorPackagesStayInSync,
  testKatexStylesAndFontsStayInSync,
  testModernScreenshotVendorMatchesInstalledVersion,
  testUndiciDependencyAndOverrideStayInSync,
  testDependencyLoaderHasExplicitCacheRevision,
];
