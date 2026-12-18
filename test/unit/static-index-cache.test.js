'use strict';

// Static index/bundle render cache regression: every index.html request used
// to re-read index.html synchronously and re-stat every manifest asset twice
// (once per bundle kind), and every bundle request ran the same full scan
// again. The rendered page is now cached by (index content hash, css/js
// revisions) and bundle metadata carries a short TTL, so a repeat index
// request pays at most one stat (the index fingerprint itself).

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const staticHttp = require('../../server/http/static');
const staticBundle = require('../../server/services/static-bundle.service');

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-static-index-cache-'));
  fs.mkdirSync(path.join(root, 'client'), { recursive: true });
  fs.mkdirSync(path.join(root, 'styles'), { recursive: true });
  fs.writeFileSync(path.join(root, 'client', 'a.js'), 'window.__a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(root, 'styles', 'main.css'), 'body { margin: 0; }\n', 'utf8');
  fs.writeFileSync(path.join(root, 'styles', 'message-actions-text.css'), '.message-actions { display: block; }\n', 'utf8');
  fs.writeFileSync(path.join(root, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n', 'utf8');
  fs.writeFileSync(path.join(root, 'index.html'), [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="UTF-8" />',
    '  <link rel="icon" href="./favicon.svg?v=2" type="image/svg+xml" />',
    '  <link rel="stylesheet" href="./assets/chatui.bundle.css?v=legacy" />',
    '  <link rel="stylesheet" href="./styles/message-actions-text.css?v=1" />',
    '</head>',
    '<body>',
    '<template id="chatuiAssetManifest">',
    '  <link rel="stylesheet" href="./styles/main.css">',
    '  <script src="./client/a.js"></script>',
    '</template>',
    '<script src="./assets/chatui.bundle.js?v=legacy"></script>',
    '</body>',
    '</html>',
  ].join('\n'), 'utf8');
  return { root, rootWithSep: `${root}${path.sep}` };
}

function mockRes() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function requestStatic(staticContext, url) {
  return new Promise((resolve, reject) => {
    const response = mockRes();
    const finish = response.end.bind(response);
    response.end = body => {
      finish(body);
      resolve(response);
    };
    try {
      staticHttp.serveStatic({ headers: {}, method: 'GET', url }, response, staticContext);
    } catch (error) {
      reject(error);
    }
  });
}

function testRepeatServeIndexSkipsAssetRescan() {
  const { root, rootWithSep } = makeFixture();
  const context = { root, rootWithSep, buildIdentity: { version: '1.10.67', gitSha: 'abc123', sourceRevision: 'sha256:current-build' } };
  const originalStatSync = fs.statSync;
  let stats = 0;
  fs.statSync = function countedStatSync(...args) {
    stats += 1;
    return originalStatSync.apply(this, args);
  };
  try {
    const firstRes = mockRes();
    staticHttp.serveIndex({ headers: {}, method: 'GET', url: '/' }, firstRes, context);
    assert.strictEqual(firstRes.status, 200);
    assert.match(firstRes.body, /__CHATUI_ENTRY_IDENTITY/);
    assert.match(firstRes.body, /sha256:current-build/);
    const coldStats = stats;
    assert.ok(coldStats >= 4, `cold render must inspect the manifest assets, got ${coldStats}`);

    stats = 0;
    const secondRes = mockRes();
    staticHttp.serveIndex({ headers: {}, method: 'GET', url: '/' }, secondRes, context);
    assert.strictEqual(secondRes.status, 200);
    assert.ok(stats <= 1, `warm render must not re-stat every manifest asset, got ${stats} statSync calls`);
    assert.strictEqual(secondRes.body, firstRes.body);
    assert.strictEqual(secondRes.headers.ETag, firstRes.headers.ETag);

    // A matching If-None-Match still revalidates to a 304 without rescanning.
    stats = 0;
    const revalidatedRes = mockRes();
    staticHttp.serveIndex({ headers: { 'if-none-match': firstRes.headers.ETag }, method: 'GET', url: '/' }, revalidatedRes, context);
    assert.strictEqual(revalidatedRes.status, 304);
    assert.ok(stats <= 1, `revalidation must not re-stat every manifest asset, got ${stats} statSync calls`);
  } finally {
    fs.statSync = originalStatSync;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testBundleMetadataCacheHonoursTtl() {
  const { root, rootWithSep } = makeFixture();
  try {
    const options = { ttlMs: 500 };
    const first = staticBundle.bundleMetadataCached(root, rootWithSep, 'js', { ...options, now: 10_000 });

    // Change the bundled source; within the TTL the cached metadata is served.
    fs.writeFileSync(path.join(root, 'client', 'a.js'), 'window.__a = 2; // changed content\n', 'utf8');
    const withinTtl = staticBundle.bundleMetadataCached(root, rootWithSep, 'js', { ...options, now: 10_400 });
    assert.strictEqual(withinTtl.etag, first.etag, 'metadata within the TTL window must be reused');

    const afterTtl = staticBundle.bundleMetadataCached(root, rootWithSep, 'js', { ...options, now: 10_600 });
    assert.notStrictEqual(afterTtl.etag, first.etag, 'metadata must be recomputed once the TTL expires');

    // ttlMs 0 disables caching entirely.
    fs.writeFileSync(path.join(root, 'client', 'a.js'), 'window.__a = 3; // changed content again!\n', 'utf8');
    const uncached = staticBundle.bundleMetadataCached(root, rootWithSep, 'js', { ttlMs: 0, now: 10_700 });
    assert.notStrictEqual(uncached.etag, afterTtl.etag, 'ttlMs 0 must always recompute');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}


function testBuildAddressedEntryUsesCanonicalIndexRenderer() {
  const { root, rootWithSep } = makeFixture();
  try {
    const response = mockRes();
    staticHttp.serveStatic({ headers: {}, method: 'GET', url: '/__chatui/sha256%3Acurrent-build' }, response, {
      root, rootWithSep, buildIdentity: { version: '1.10.68', gitSha: 'abc123', sourceRevision: 'sha256:current-build' },
    });
    assert.strictEqual(response.status, 200);
    assert.match(response.body, /__CHATUI_ENTRY_IDENTITY/);
    assert.strictEqual(response.headers['Cache-Control'], staticHttp.NO_STORE);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testBuildAddressedEntryPinsRelativeAssetsToRoot() {
  const { root, rootWithSep } = makeFixture();
  const requestUrl = '/__chatui/sha256%3Acurrent-build';
  const context = {
    root,
    rootWithSep,
    buildIdentity: { version: '1.10.68', gitSha: 'abc123', sourceRevision: 'sha256:current-build' },
  };
  try {
    const entryResponse = mockRes();
    staticHttp.serveStatic({ headers: {}, method: 'GET', url: requestUrl }, entryResponse, context);
    assert.strictEqual(entryResponse.status, 200);

    const headMatch = entryResponse.body.match(/<head\b[^>]*>/i);
    const baseMatch = entryResponse.body.match(/<base\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/i);
    assert.ok(headMatch, 'fixture entry must keep a <head> element');
    assert.ok(baseMatch, 'build-addressed entry must declare a document base so relative assets still resolve');
    assert.ok(baseMatch.index > headMatch.index, 'document base must be emitted inside <head>');

    const firstRelativeAssetIndex = entryResponse.body.search(/(?:href|src)\s*=\s*["']\.\//i);
    assert.ok(firstRelativeAssetIndex > baseMatch.index, 'document base must precede the first relative asset URL');

    const documentBase = new URL(baseMatch[1], new URL(requestUrl, 'http://chatui.local'));
    assert.strictEqual(documentBase.pathname, '/', 'relative assets must resolve from the application root, not /__chatui/');

    const resolvedRefs = new Map();
    for (const match of entryResponse.body.matchAll(/(?:href|src)\s*=\s*["'](\.\/[^"']+)["']/gi)) {
      const ref = match[1];
      const resolved = new URL(ref, documentBase);
      assert.ok(!resolved.pathname.startsWith('/__chatui/'), `relative asset escaped under the entry route: ${ref} -> ${resolved.pathname}`);
      resolvedRefs.set(`${resolved.pathname}${resolved.search}`, ref);
    }
    const assetPaths = new Set([...resolvedRefs.keys()].map(url => new URL(url, 'http://chatui.local').pathname));
    for (const expected of [
      '/assets/chatui.bundle.css',
      '/assets/chatui.bundle.js',
      '/favicon.svg',
      '/styles/message-actions-text.css',
    ]) {
      assert.ok(assetPaths.has(expected), `build-addressed entry must resolve ${expected} from the root`);
    }
    for (const [url, ref] of resolvedRefs) {
      const assetResponse = await requestStatic(context, url);
      assert.strictEqual(assetResponse.status, 200, `${ref} resolved to ${url}, which must be served by the same static handler`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
module.exports = [
  testRepeatServeIndexSkipsAssetRescan,
  testBundleMetadataCacheHonoursTtl,
  testBuildAddressedEntryUsesCanonicalIndexRenderer,
  testBuildAddressedEntryPinsRelativeAssetsToRoot,
];
