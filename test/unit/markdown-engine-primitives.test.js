'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const primitives = require('../../client/app/markdown/engine-primitives');
const markdownEngine = require('../../client/app/markdown/markdown-engine');

function createToken(attributes = {}) {
  return {
    attrs: Object.entries(attributes),
    attrGet(name) {
      const entry = this.attrs.find(([key]) => key === name);
      return entry ? entry[1] : null;
    },
    attrSet(name, value) {
      const index = this.attrIndex(name);
      if (index >= 0) this.attrs[index][1] = value;
      else this.attrs.push([name, value]);
    },
    attrIndex(name) {
      return this.attrs.findIndex(([key]) => key === name);
    },
  };
}

function testSharedMarkdownEnginePrimitivesAreImmutableAndReusedByNodeEngine() {
  assert.strictEqual(Object.isFrozen(primitives), true);
  assert.strictEqual(markdownEngine.MERMAID_LANGS, primitives.MERMAID_LANGS);
  assert.strictEqual(markdownEngine.normalizeBlockquoteFencedCodeContent, primitives.normalizeBlockquoteFencedCodeContent);
  assert.strictEqual(markdownEngine.decodeHtmlEntities, primitives.decodeHtmlEntities);
  assert.strictEqual(markdownEngine.highlightedTextMatchesSource, primitives.highlightedTextMatchesSource);
}

function testTaskListFallbackAddsSemanticClassesWithoutChangingExistingMarkup() {
  assert.strictEqual(
    primitives.applyTaskListFallback('<ul><li>[x] done</li><li>[ ] todo</li></ul>'),
    '<ul class="contains-task-list">\n<li class="task-list-item"><input class="task-list-item-checkbox" type="checkbox" disabled checked> done</li><li class="task-list-item"><input class="task-list-item-checkbox" type="checkbox" disabled> todo</li></ul>'
  );
  const existing = '<ul class="contains-task-list"><li class="task-list-item">done</li></ul>';
  assert.strictEqual(primitives.applyTaskListFallback(existing), existing);
}

function testTableAlignmentMovesAllowedAlignmentToClassAndPreservesOtherStyle() {
  const token = createToken({ style: 'color: red; text-align: CENTER;', class: 'existing' });
  primitives.normalizeTableAlignToken(token);
  assert.strictEqual(token.attrGet('style'), 'color: red');
  assert.strictEqual(token.attrGet('class'), 'existing md-align-center');

  primitives.normalizeTableAlignToken(token);
  assert.strictEqual(token.attrGet('class'), 'existing md-align-center', 'normalization must be idempotent');

  const defaultToken = createToken();
  primitives.normalizeTableAlignToken(defaultToken);
  assert.strictEqual(defaultToken.attrGet('class'), 'md-align-left');
}

function testBlockquoteFenceNormalizationPreservesMixedAndReplContent() {
  assert.strictEqual(
    primitives.normalizeBlockquoteFencedCodeContent('> const a = 1;\n> console.log(a);\n'),
    'const a = 1;\nconsole.log(a);\n'
  );
  assert.strictEqual(primitives.normalizeBlockquoteFencedCodeContent('> quoted\nplain\n'), '> quoted\nplain\n');
  assert.strictEqual(primitives.normalizeBlockquoteFencedCodeContent('>>> prompt\n>>> next\n'), '>>> prompt\n>>> next\n');
}

function testHighlightValidationDecodesOnlyRenderedTextEntities() {
  assert.strictEqual(primitives.decodeHtmlEntities('&lt;a&gt;&#x1F600;&#39;'), "<a>😀'");
  assert.strictEqual(primitives.highlightedTextMatchesSource('<span>&lt;a&gt;</span>', '<a>'), true);
  assert.strictEqual(primitives.highlightedTextMatchesSource('<span>changed</span>', '<a>'), false);
}

function testSharedMarkdownEngineHelpersKeepBrowserAndNodeRulesAligned() {
  assert.strictEqual(primitives.escapeHtml('<a "x">'), '&lt;a &quot;x&quot;&gt;');
  assert.strictEqual(primitives.markdownPluginExport({ default: { name: 'plugin' } }).name, 'plugin');

  const hljs = {
    getLanguage(language) { return language === 'js'; },
    highlight() { return { value: '<span class="hljs-keyword">const</span>' }; },
    highlightAuto() { return { value: '<span class="hljs-string">auto</span>' }; },
  };
  const highlight = primitives.createMarkdownHighlight(hljs);
  assert.strictEqual(
    highlight('const', 'js'),
    '<pre><code class="hljs language-js"><span class="hljs-keyword">const</span></code></pre>',
  );
  assert.strictEqual(
    highlight('<tag>', ''),
    '<pre><code class="hljs">&lt;tag&gt;</code></pre>',
    'unmatched highlighted output must fall back to escaped source',
  );
  assert.strictEqual(
    primitives.createMarkdownHighlight(null)('<tag>', ''),
    '<pre><code>&lt;tag&gt;</code></pre>',
  );

  const md = {
    renderer: {
      rules: {
        fence: () => 'default-fence',
        link_open: () => 'default-link',
        th_open: () => 'default-th',
        td_open: () => 'default-td',
      },
    },
  };
  primitives.installMarkdownEngineRules(md);
  const mermaidToken = { info: 'mermaid', content: 'graph TD\nA-->B' };
  const mermaid = md.renderer.rules.fence([mermaidToken], 0, {}, {}, { renderToken: () => 'fallback' });
  assert.ok(mermaid.includes('mermaid-block markdown-mermaid-pending'));
  assert.ok(mermaid.includes('graph TD'));
  const link = createToken({ href: 'https://example.com/path' });
  md.renderer.rules.link_open([link], 0, {}, {}, { renderToken: () => 'link' });
  assert.strictEqual(link.attrGet('target'), '_blank');
  assert.strictEqual(link.attrGet('rel'), 'noopener noreferrer');
  const cell = createToken({ style: 'text-align: center;' });
  md.renderer.rules.th_open([cell], 0, {}, {}, { renderToken: () => 'th' });
  assert.strictEqual(cell.attrGet('class'), 'md-align-center');
}

function testBrowserMarkdownEngineUsesSharedHighlightAndMermaidRules() {
  const browserEnginePath = require.resolve('../../client/app/markdown/browser-engine');
  const keys = [
    'markdownit', 'hljs', 'katex', 'markdownItTexmath', 'markdownitMultimdTable',
    'markdownItTaskLists', 'markdownitEmoji', 'markdownitFootnote', 'markdownitDeflist',
    'markdownitAbbr', 'markdownitMark', 'markdownitSub', 'markdownitSup',
    'ChatUIMarkdownSanitizer', 'ChatUIMarkdownSourceNormalizer', 'ChatUIMarkdownLinkPolicy',
    'ChatUICoreWebPreview', 'ChatUIMarkdownBrowserEngine',
  ];
  const previous = new Map(keys.map(key => [key, globalThis[key]]));
  try {
    globalThis.markdownit = require('markdown-it');
    globalThis.hljs = {
      getLanguage(language) { return language === 'js'; },
      highlight() { return { value: '<span class="hljs-keyword">const</span> x = 1;\n' }; },
      highlightAuto() { return { value: '' }; },
    };
    globalThis.katex = { renderToString() { return ''; } };
    const noopPlugin = md => md;
    for (const key of [
      'markdownItTexmath', 'markdownitMultimdTable', 'markdownItTaskLists', 'markdownitEmoji',
      'markdownitFootnote', 'markdownitDeflist', 'markdownitAbbr', 'markdownitMark',
      'markdownitSub', 'markdownitSup',
    ]) globalThis[key] = noopPlugin;
    globalThis.ChatUIMarkdownSanitizer = { sanitizeHtml: html => html };
    globalThis.ChatUIMarkdownSourceNormalizer = require('../../client/app/markdown/source-normalizer');
    globalThis.ChatUIMarkdownLinkPolicy = require('../../client/app/markdown/link-policy');
    globalThis.ChatUICoreWebPreview = {};
    delete require.cache[browserEnginePath];
    const browserEngine = require(browserEnginePath);
    const engine = browserEngine.createMarkdownEngine();
    assert.ok(engine, 'the browser engine must construct from browser globals');
    const highlighted = engine.render(['```js', 'const x = 1;', '```'].join('\n'));
    assert.ok(highlighted.includes('<code class="hljs language-js"><span class="hljs-keyword">const</span> x = 1;\n</code>'));
    const mermaid = engine.render(['```mermaid', 'graph TD', 'A-->B', '```'].join('\n'));
    assert.ok(mermaid.includes('data-mermaid-reserved-height='), 'browser Mermaid blocks must keep their reserved height');
    assert.ok(mermaid.includes('graph TD'));
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
    delete require.cache[browserEnginePath];
  }
}

function testBrowserMarkdownRuntimeRegistersNeutralRendererCapability() {
  const root = path.join(__dirname, '../..');
  const sandbox = { console };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const relativePath of [
    'client/runtime/module-registry.js',
    'client/app/markdown/browser.js',
  ]) {
    const filename = path.join(root, relativePath);
    vm.runInContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
  }

  const modules = sandbox[Symbol.for('chatui.module-registry.v1')];
  const capability = modules.get('moduleRegistry').resolve('markdownRenderer');
  assert.strictEqual(capability, sandbox.ChatUIMarkdown);
  assert.strictEqual(typeof capability.renderMarkdown, 'function');
  assert.strictEqual(typeof capability.hasCriticalMarkdownPlugins, 'function');
  assert.strictEqual(typeof capability.createStreamingRenderer, 'function');
}

module.exports = [
  testSharedMarkdownEnginePrimitivesAreImmutableAndReusedByNodeEngine,
  testTaskListFallbackAddsSemanticClassesWithoutChangingExistingMarkup,
  testTableAlignmentMovesAllowedAlignmentToClassAndPreservesOtherStyle,
  testBlockquoteFenceNormalizationPreservesMixedAndReplContent,
  testHighlightValidationDecodesOnlyRenderedTextEntities,
  testSharedMarkdownEngineHelpersKeepBrowserAndNodeRulesAligned,
  testBrowserMarkdownEngineUsesSharedHighlightAndMermaidRules,
  testBrowserMarkdownRuntimeRegistersNeutralRendererCapability,
];
