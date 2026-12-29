'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const packageJson = require('../../package.json');
const { readVersion } = require('../../scripts/version-source');
const {
  REQUIRED_RUNTIME_FILES,
  REQUIRED_SCRIPTS,
  REQUIRED_STATIC_FILES,
  checkProject,
} = require('../../scripts/check-project');
const { checkArchitecture, readBaseline } = require('../../scripts/check-architecture');
const { SOURCE_ROOTS, checkSyntax } = require('../../scripts/check-syntax');
const { releaseVersion, verifyRelease } = require('../../scripts/verify-release');

function writeFixtureFile(root, relativePath, contents = '') {
  const filePath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents, 'utf8');
}

function createProjectFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-project-check-'));
  const fixturePackage = {
    name: 'chatui-project-check-fixture',
    version: '1.2.3',
    private: true,
    scripts: Object.fromEntries(REQUIRED_SCRIPTS.map(script => [script, `node ${script}.js`])),
  };
  writeFixtureFile(root, 'package.json', `${JSON.stringify(fixturePackage, null, 2)}\n`);
  writeFixtureFile(root, 'version.json', `${JSON.stringify({ version: fixturePackage.version }, null, 2)}\n`);
  writeFixtureFile(root, 'package-lock.json', `${JSON.stringify({
    name: fixturePackage.name,
    version: fixturePackage.version,
    lockfileVersion: 3,
    packages: { '': { name: fixturePackage.name, version: fixturePackage.version } },
  }, null, 2)}\n`);
  writeFixtureFile(root, 'Dockerfile', 'COPY server.js ./server.js\n');
  writeFixtureFile(root, 'server/http/static.js', "const PUBLIC_PREFIXES = ['/client/'];\n");
  for (const file of [...REQUIRED_STATIC_FILES, ...REQUIRED_RUNTIME_FILES]) {
    writeFixtureFile(root, file, `${file}\n`);
  }
  return { root, fixturePackage };
}

function writeFixturePackage(root, fixturePackage) {
  writeFixtureFile(root, 'package.json', `${JSON.stringify(fixturePackage, null, 2)}\n`);
}

function createSyntaxFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-syntax-check-'));
  for (const directory of SOURCE_ROOTS) fs.mkdirSync(path.join(root, directory), { recursive: true });
  writeFixtureFile(root, 'app.js', "'use strict';\n");
  writeFixtureFile(root, 'server.js', "'use strict';\n");
  return root;
}

function createArchitectureFixture(baselineOverrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-architecture-check-'));
  for (const directory of [
    'client/core',
    'client/services',
    'client/ui',
    'client/features',
    'client/app',
    'server',
    'shared',
  ]) {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
  }
  writeFixtureFile(root, 'app.js', 'ok');
  return {
    root,
    baseline: {
      appJsMaxBytes: 2,
      maxGlobalNamespaceExports: 10,
      legacyWithScopes: {},
      legacyForbiddenDependencies: {},
      ...baselineOverrides,
    },
  };
}

function testProjectToolingChecksStaticAndPackageContracts() {
  const result = checkProject();
  assert.strictEqual(result.version, readVersion());
  assert.strictEqual(result.version, packageJson.version);
  assert.strictEqual(result.staticFiles, 4);
  assert.strictEqual(result.runtimeFiles, 1);
  assert.strictEqual(packageJson.scripts['check:syntax'], 'node scripts/check-syntax.js');
}

function testProjectCheckRejectsInvalidPrivateAndScriptContracts() {
  const { root, fixturePackage } = createProjectFixture();
  try {
    fixturePackage.private = 'false';
    writeFixturePackage(root, fixturePackage);
    assert.throws(
      () => checkProject({ root }),
      /package\.json must declare private: true/
    );

    fixturePackage.private = true;
    fixturePackage.scripts.test = '   ';
    writeFixturePackage(root, fixturePackage);
    assert.throws(
      () => checkProject({ root }),
      /package\.json must define a non-empty test script/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testProjectCheckRejectsVersionMirrorDrift() {
  const { root } = createProjectFixture();
  try {
    writeFixtureFile(root, 'package.json', JSON.stringify({
      name: 'chatui-project-check-fixture', version: '1.2.4', private: true,
      scripts: Object.fromEntries(REQUIRED_SCRIPTS.map(script => [script, `node ${script}.js`])),
    }, null, 2));
    assert.throws(() => checkProject({ root }), /package\.json version 1\.2\.4 must match canonical 1\.2\.3/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testProjectCheckRequiresRegularStaticAndRuntimeFiles() {
  const { root } = createProjectFixture();
  try {
    fs.rmSync(path.join(root, 'server.js'));
    assert.throws(
      () => checkProject({ root }),
      /required runtime file is missing: server\.js/
    );

    fs.mkdirSync(path.join(root, 'server.js'));
    assert.throws(
      () => checkProject({ root }),
      /required runtime file must be a regular file: server\.js/
    );
    fs.rmSync(path.join(root, 'server.js'), { recursive: true });
    writeFixtureFile(root, 'server.js', "'use strict';\n");

    fs.rmSync(path.join(root, 'index.html'));
    fs.mkdirSync(path.join(root, 'index.html'));
    assert.throws(
      () => checkProject({ root }),
      /required static file must be a regular file: index\.html/
    );
    fs.rmSync(path.join(root, 'index.html'), { recursive: true });
    writeFixtureFile(root, 'index.html', '<!doctype html>\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testReleaseVerificationRequiresMatchingSemverTag() {
  const tag = `v${readVersion()}`;
  assert.strictEqual(releaseVersion(tag), readVersion());
  assert.strictEqual(verifyRelease(tag).tag, tag);
  assert.throws(() => releaseVersion(packageJson.version), /vMAJOR\.MINOR\.PATCH/);
}
function testReleaseVerificationRequiresVersionedReleaseNotes() {
  const { root } = createProjectFixture();
  const tag = 'v1.2.3';
  try {
    assert.throws(
      () => verifyRelease(tag, { root }),
      /release notes are missing: docs\/releases\/v1\.2\.3\.md/
    );

    fs.mkdirSync(path.join(root, 'docs', 'releases', 'v1.2.3.md'), { recursive: true });
    assert.throws(
      () => verifyRelease(tag, { root }),
      /release notes must be a regular file: docs\/releases\/v1\.2\.3\.md/
    );

    fs.rmSync(path.join(root, 'docs', 'releases', 'v1.2.3.md'), { recursive: true });
    writeFixtureFile(root, 'docs/releases/v1.2.3.md', ' \n');
    assert.throws(
      () => verifyRelease(tag, { root }),
      /release notes are empty: docs\/releases\/v1\.2\.3\.md/
    );

    writeFixtureFile(root, 'docs/releases/v1.2.3.md', '# ChatUI v1.2.3\n');
    assert.throws(
      () => verifyRelease(tag, { root }),
      /release notes must include user-readable details/
    );

    writeFixtureFile(root, 'docs/releases/v1.2.3.md', '# ChatUI v1.2.4\n\n错误版本\n');
    assert.throws(
      () => verifyRelease(tag, { root }),
      /release notes heading must be "# ChatUI v1\.2\.3"/
    );

    writeFixtureFile(root, 'docs/releases/v1.2.3.md', '# ChatUI v1.2.3\n\n用户可读的更新说明。\n');
    assert.strictEqual(verifyRelease(tag, { root }).releaseNotes, 'docs/releases/v1.2.3.md');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}


function testArchitectureCheckFreezesLegacyGrowth() {
  const current = checkArchitecture();
  assert.ok(current.appJsBytes <= current.appJsMaxBytes);
  const baseline = readBaseline();
  assert.strictEqual(current.withScopes, Object.values(baseline.legacyWithScopes).reduce((sum, count) => sum + count, 0));
  assert.ok(current.globalNamespaceExports <= baseline.maxGlobalNamespaceExports);
  assert.strictEqual(
    current.forbiddenDependencies,
    Object.values(baseline.legacyForbiddenDependencies).reduce((sum, targets) => sum + targets.length, 0)
  );

  const { root, baseline: fixtureBaseline } = createArchitectureFixture({ maxGlobalNamespaceExports: 0 });
  try {
    assert.doesNotThrow(() => checkArchitecture({ root, baseline: fixtureBaseline }));

    fs.writeFileSync(path.join(root, 'client', 'new-workflow.js'), 'with (deps) {}', 'utf8');
    assert.throws(() => checkArchitecture({ root, baseline: fixtureBaseline }), /New or expanded with-scopes are forbidden/);

    fs.writeFileSync(path.join(root, 'client', 'new-workflow.js'), '', 'utf8');
    const staleWithBaseline = { ...fixtureBaseline, legacyWithScopes: { 'client/new-workflow.js': 1 } };
    assert.throws(() => checkArchitecture({ root, baseline: staleWithBaseline }), /Update the baseline when removing recorded legacy debt/);

    fs.writeFileSync(path.join(root, 'client', 'new-workflow.js'), 'window.ChatUINewFeature = {};', 'utf8');
    assert.throws(() => checkArchitecture({ root, baseline: fixtureBaseline }), /browser global namespace exports grew/);

    fs.writeFileSync(path.join(root, 'client', 'new-workflow.js'), '', 'utf8');
    fs.writeFileSync(path.join(root, 'app.js'), 'too large', 'utf8');
    assert.throws(() => checkArchitecture({ root, baseline: fixtureBaseline }), /root app\.js grew/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testArchitectureCheckRejectsForbiddenDependencyDirections() {
  const { root, baseline } = createArchitectureFixture();
  try {
    writeFixtureFile(root, 'client/app/state.js', 'window.ChatUIAppState = Object.freeze({});\n');
    writeFixtureFile(root, 'client/core/browser.js', 'window.ChatUICore = Object.freeze({});\n');
    writeFixtureFile(root, 'client/features/usage/helpers.js', 'window.ChatUIUsageHelpers = Object.freeze({});\n');
    assert.doesNotThrow(() => checkArchitecture({ root, baseline }));

    const cases = [
      ['client/features/messages/workflow.js', 'const app = root?.ChatUIAppState;\n', /forbidden dependency features -> app/],
      ['client/ui/usage-stats.js', 'const helpers = window.ChatUIUsageHelpers;\n', /forbidden dependency ui -> features/],
      ['client/ui/announcement-center.js', 'const app = window.ChatUIAppState;\n', /forbidden dependency ui -> app/],
      ['client/services/runtime.js', 'const app = root?.ChatUIAppState;\n', /forbidden dependency services -> app/],
      ['client/core/rules.js', "require('../services/runtime');\n", /forbidden dependency core -> services/],
      ['shared/file-inputs.js', 'const core = root?.ChatUICore;\n', /forbidden dependency shared -> core/],
      ['shared/server-bridge.js', "require('../server/app');\n", /forbidden dependency shared -> server/],
      ['server/app.js', "require('../client/app/state');\n", /forbidden dependency server -> app/],
      ['client/ui/server-bridge.js', "require('../../server/app');\n", /forbidden dependency ui -> server/],
    ];
    for (const [relativePath, source, expected] of cases) {
      writeFixtureFile(root, relativePath, source);
      assert.throws(() => checkArchitecture({ root, baseline }), expected);
      fs.rmSync(path.join(root, relativePath));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testArchitectureCheckIgnoresCommentsAndLiteralsInDependencyScan() {
  const { root, baseline } = createArchitectureFixture();
  try {
    writeFixtureFile(root, 'client/app/state.js', 'window.ChatUIAppState = Object.freeze({});\n');
    const relativePath = 'client/features/messages/comment-only.js';
    writeFixtureFile(root, relativePath, [
      '// root?.ChatUIAppState',
      "/* require('../../app/state'); window.ChatUIAppState */",
      'const stringLiteral = "root?.ChatUIAppState require(\'../../app/state\')";',
      "const templateLiteral = `root?.ChatUIAppState require('../../app/state')`;",
      '',
    ].join('\n'));
    assert.doesNotThrow(() => checkArchitecture({ root, baseline }));

    writeFixtureFile(root, relativePath, 'const active = `${root?.ChatUIAppState ? "yes" : "no"}`;\n');
    assert.throws(() => checkArchitecture({ root, baseline }), /forbidden dependency features -> app/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testArchitectureCheckTracksDependenciesAfterDivisionAndTemplateExpressions() {
  const { root, baseline } = createArchitectureFixture();
  try {
    writeFixtureFile(root, 'client/app/state.js', [
      'function format(value) {',
      '  return `${(value / 1024).toFixed(1)} KB`;',
      '}',
      'window.ChatUIAppState = Object.freeze({ format });',
      '',
    ].join('\n'));
    const featureFile = 'client/features/messages/after-template.js';
    writeFixtureFile(root, featureFile, [
      'function label(value) {',
      '  return `${(value / 1024).toFixed(1)} KB`;',
      '}',
      "require('../../app/state');",
      '',
    ].join('\n'));
    assert.throws(() => checkArchitecture({ root, baseline }), /forbidden dependency features -> app/);
    fs.rmSync(path.join(root, featureFile));

    writeFixtureFile(root, 'client/ui/after-template.js', [
      'function label(value) {',
      '  return `${(value / 1024).toFixed(1)} KB`;',
      '}',
      'const app = root?.ChatUIAppState;',
      '',
    ].join('\n'));
    assert.throws(() => checkArchitecture({ root, baseline }), /forbidden dependency ui -> app/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testArchitectureCheckBaselineOnlyAllowsRecordedForbiddenDependencies() {
  const { root, baseline } = createArchitectureFixture();
  try {
    writeFixtureFile(root, 'client/app/state.js', 'window.ChatUIAppState = Object.freeze({});\n');
    const legacyFile = 'client/features/messages/legacy.js';
    writeFixtureFile(root, legacyFile, 'const app = root?.ChatUIAppState;\n');
    assert.throws(() => checkArchitecture({ root, baseline }), /forbidden dependency features -> app/);

    const legacyBaseline = {
      ...baseline,
      legacyForbiddenDependencies: { [legacyFile]: ['app'] },
    };
    assert.doesNotThrow(() => checkArchitecture({ root, baseline: legacyBaseline }));

    writeFixtureFile(root, 'client/core/rules.js', "require('../ui/legacy-ui');\n");
    assert.throws(() => checkArchitecture({ root, baseline: legacyBaseline }), /forbidden dependency core -> ui/);
    fs.rmSync(path.join(root, 'client/core/rules.js'));

    fs.rmSync(path.join(root, legacyFile));
    assert.throws(
      () => checkArchitecture({ root, baseline: legacyBaseline }),
      /no longer has the recorded forbidden dependency to app/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testSyntaxCheckRecursivelyIncludesControlledSourcesAndExcludesGeneratedDirectories() {
  const root = createSyntaxFixture();
  try {
    fs.mkdirSync(path.join(root, 'client', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(root, 'client', 'nested', 'source.js'), 'const nestedSource = true;\n', 'utf8');

    for (const directory of ['node_modules', 'vendor', 'coverage', 'dist', 'temp', 'test-results']) {
      const excluded = path.join(root, 'client', directory);
      fs.mkdirSync(excluded, { recursive: true });
      fs.writeFileSync(path.join(excluded, 'invalid.js'), 'const = ;\n', 'utf8');
    }

    const result = checkSyntax({ root });
    assert.deepStrictEqual(result.files, ['app.js', 'client/nested/source.js', 'server.js']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testSyntaxCheckRejectsInvalidNestedControlledJavaScript() {
  const root = createSyntaxFixture();
  try {
    fs.mkdirSync(path.join(root, 'server', 'api'), { recursive: true });
    fs.writeFileSync(path.join(root, 'server', 'api', 'invalid.js'), 'const = ;\n', 'utf8');

    assert.throws(
      () => checkSyntax({ root }),
      /JavaScript syntax check failed for 1 file\(s\):[\s\S]*server\/api\/invalid\.js/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testSyntaxCheckFailsClosedWhenControlledPathsAreMissingOrWrongType() {
  const root = createSyntaxFixture();
  try {
    fs.rmSync(path.join(root, 'server.js'));
    assert.throws(
      () => checkSyntax({ root }),
      /required root JavaScript file is missing: server\.js/
    );

    fs.mkdirSync(path.join(root, 'server.js'));
    assert.throws(
      () => checkSyntax({ root }),
      /required root JavaScript file has the wrong type: server\.js/
    );
    fs.rmSync(path.join(root, 'server.js'), { recursive: true });
    writeFixtureFile(root, 'server.js', "'use strict';\n");
    fs.rmSync(path.join(root, 'shared'), { recursive: true });
    assert.throws(
      () => checkSyntax({ root }),
      /required source directory is missing: shared/
    );

    writeFixtureFile(root, 'shared', 'not a directory\n');
    assert.throws(
      () => checkSyntax({ root }),
      /required source directory has the wrong type: shared/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testSyntaxCheckFastPathStaysEquivalentToNodeCheckOracle() {
  // Regression: the in-process vm fast path must never reject a file that
  // `node --check` accepts (top-level return, ESM-await retry), and must still
  // report real syntax errors through the authoritative oracle diagnostic.
  const root = createSyntaxFixture();
  try {
    fs.writeFileSync(path.join(root, 'client', 'top-return.js'), 'return undefined;\n', 'utf8');
    fs.writeFileSync(path.join(root, 'server', 'esm-await.js'), 'const value = await fetch;\nexport {};\n', 'utf8');
    const accepted = checkSyntax({ root });
    assert.ok(accepted.files.includes('client/top-return.js'));
    assert.ok(accepted.files.includes('server/esm-await.js'));

    fs.writeFileSync(path.join(root, 'shared', 'broken.js'), 'const = ;\n', 'utf8');
    assert.throws(
      () => checkSyntax({ root }),
      /JavaScript syntax check failed for 1 file\(s\):[\s\S]*shared\/broken\.js/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

module.exports = [
  testProjectToolingChecksStaticAndPackageContracts,
  testProjectCheckRejectsInvalidPrivateAndScriptContracts,
  testProjectCheckRejectsVersionMirrorDrift,
  testProjectCheckRequiresRegularStaticAndRuntimeFiles,
  testArchitectureCheckFreezesLegacyGrowth,
  testArchitectureCheckRejectsForbiddenDependencyDirections,
  testArchitectureCheckIgnoresCommentsAndLiteralsInDependencyScan,
  testArchitectureCheckTracksDependenciesAfterDivisionAndTemplateExpressions,
  testArchitectureCheckBaselineOnlyAllowsRecordedForbiddenDependencies,
  testReleaseVerificationRequiresMatchingSemverTag,
  testReleaseVerificationRequiresVersionedReleaseNotes,
  testSyntaxCheckRecursivelyIncludesControlledSourcesAndExcludesGeneratedDirectories,
  testSyntaxCheckRejectsInvalidNestedControlledJavaScript,
  testSyntaxCheckFailsClosedWhenControlledPathsAreMissingOrWrongType,
  testSyntaxCheckFastPathStaysEquivalentToNodeCheckOracle,
];
