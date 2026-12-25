'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const appContext = require('../../client/app/app-context');
const messageScreenshot = require('../../client/features/messages/message-screenshot');
const messageWorkflow = require('../../client/app/message-workflow');

function createDom(bodyHtml = '') {
  return new JSDOM(`<!doctype html><html><head></head><body>${bodyHtml}</body></html>`, {
    url: 'https://chatui.example/',
  });
}

function createMessageDom(role, contentHtml) {
  const dom = createDom(`
    <article class="message ${role}">
      <div class="bubble-wrap">
        <div class="bubble"><div class="content markdown-body">${contentHtml}</div></div>
        <div class="msg-actions"></div>
      </div>
    </article>
  `);
  return { dom, message: dom.window.document.querySelector('.message') };
}

function createAssistantScreenshotWorkflowDom() {
  const dom = new JSDOM(`
    <template id="messageTemplate">
      <article class="message">
        <div class="avatar"></div>
        <div class="bubble-wrap">
          <div class="bubble"><div class="content markdown-body"></div></div>
          <div class="msg-actions">
            <button class="quote-btn icon-action-btn" type="button"></button>
            <button class="edit-btn icon-action-btn" type="button"></button>
            <button class="force-image-btn icon-action-btn" type="button"></button>
            <button class="refresh-btn icon-action-btn" type="button"></button>
            <button class="copy-btn icon-action-btn" type="button"></button>
            <button class="screenshot-btn icon-action-btn" type="button"></button>
            <button class="download-answer-btn icon-action-btn" type="button"></button>
          </div>
        </div>
      </article>
    </template>
    <main id="messages">
      <article class="message assistant" data-actions-state="ready">
        <div class="bubble-wrap">
          <div class="bubble"><div class="content markdown-body"></div></div>
          <div class="msg-actions"></div>
        </div>
      </article>
    </main>
  `);
  const document = dom.window.document;
  return {
    dom,
    document,
    message: document.querySelector('.message.assistant'),
    content: document.querySelector('.message.assistant .content'),
  };
}

async function settleScreenshotWorkflow() {
  for (let index = 0; index < 4; index += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

function testScreenshotCardSanitizesRenderedMessageAndIncludesChatUiSignature() {
  require('../../client/features/messages/message-model');
  require('../../client/features/messages/message-domain');
  const { dom, message } = createMessageDom('assistant', `
    <div class="reasoning-panel"><div class="reasoning-content">内部思考过程</div></div>
    <div class="agent-live-trace">Agent 内部轨迹</div>
    <div class="intent-reasoning-trace">意图轨迹</div>
    <div class="pending-feedback">等待状态</div>
    <div class="route-execution-preview">路由预览</div>
    <h2>结论</h2>
    <p>正文 <strong>重点</strong> <a href="https://example.com/docs">链接</a></p>
    <div class="code-block code-block-collapsed">
      <span class="code-lang">javascript</span>
      <button class="inline-copy code-copy-icon" type="button" data-copy-text="const answer = 42;">复制</button>
      <button class="code-expand-toggle" type="button">展开</button>
      <pre><code class="hljs"><span class="hljs-keyword">const</span> answer = 42;</code></pre>
    </div>
    <div class="table-wrap"><table><thead><tr><th>名称</th></tr></thead><tbody><tr><td>值</td></tr></tbody></table></div>
    <div class="generated-image-grid">
      <div class="generated-image-item">
        <img class="generated-thumb" src="data:image/png;base64,AAAA" data-original-width="2048" data-original-height="1024" width="360" height="120" alt="生成图片" />
        <button class="image-edit-entry" type="button" data-image-edit-entry="1">编辑</button>
      </div>
    </div>
    <div class="katex">E = mc²</div>
    <details><summary>更多</summary><p>折叠内容</p></details>
    <!-- rendered comment -->
  `);
  try {
    assert.strictEqual(appContext.getWorkflowModule('messageScreenshot'), messageScreenshot,
      'the screenshot module must register with the browser workflow registry');
    const now = new Date(2026, 11, 24, 9, 8, 7);
    const card = messageScreenshot.createScreenshotCard(message, { now });

    assert.strictEqual(card.querySelector('.chatui-screenshot-brand strong').textContent, 'ChatUI');
    assert.strictEqual(card.querySelector('.chatui-screenshot-signature-copy span').textContent, '由 ChatUI 生成 · 对话截图');
    assert.strictEqual(card.querySelector('.chatui-screenshot-role').textContent, 'AI 回答');
    assert.strictEqual(card.querySelector('.chatui-screenshot-date').textContent, '2026.12.24');
    assert.strictEqual(card.querySelector('.chatui-screenshot-brand-logo').getAttribute('src'), 'https://chatui.example/favicon.svg');

    const capturedContent = card.querySelector('.chatui-screenshot-content');
    assert.ok(capturedContent, 'the card must contain the cloned message body');
    assert.match(capturedContent.textContent, /结论/);
    assert.match(capturedContent.textContent, /折叠内容/);
    assert.strictEqual(capturedContent.querySelectorAll('.reasoning-panel,.agent-live-trace,.intent-reasoning-trace,.pending-feedback,.route-execution-preview').length, 0,
      'reasoning, agent traces, waiting states, and internal route previews must not enter the screenshot');
    assert.strictEqual(capturedContent.querySelectorAll('.code-copy-icon,.code-expand-toggle,.image-edit-entry,[data-image-edit-entry]').length, 0,
      'interactive code and image action chrome must be removed');
    assert.strictEqual(capturedContent.querySelector('.code-block').classList.contains('code-block-expanded'), true);
    assert.strictEqual(capturedContent.querySelector('.code-block').classList.contains('code-block-collapsed'), false);
    assert.strictEqual(capturedContent.querySelector('.code-block').classList.contains('chatui-screenshot-code-has-lang'), true);
    assert.strictEqual(capturedContent.querySelector('details').open, true);
    assert.strictEqual(capturedContent.querySelector('img.generated-thumb').style.getPropertyValue('--chatui-screenshot-img-ratio'), '2048 / 1024');
    assert.ok(capturedContent.querySelector('.table-wrap table'));
    assert.ok(capturedContent.querySelector('.katex'));

    assert.ok(message.querySelector('.reasoning-panel'), 'the live message must not be mutated');
    assert.ok(message.querySelector('.code-block-collapsed'), 'code collapse state in the transcript must stay intact');
  } finally {
    dom.window.close();
  }
}

function testUserScreenshotCardKeepsQuoteAndAttachmentsWithoutInteractiveControls() {
  const { dom, message } = createMessageDom('user', `
    <button class="sent-quote-preview" type="button" data-quote-context="{&quot;content&quot;:&quot;原消息&quot;}" title="点击跳转">
      <span class="sent-quote-label">引用</span><span class="sent-quote-text">原消息</span>
    </button>
    <div class="plain-text">这是我的问题</div>
    <div class="user-attachment-preview-grid">
      <img class="user-attachment-image" src="data:image/png;base64,AAAA" data-original-width="1200" data-original-height="800" width="180" height="120" alt="附件" />
    </div>
    <button class="file-chip" type="button" onclick="alert(1)">报告.pdf</button>
    <script>window.__screenshotLeak = true;</script>
    <iframe src="https://example.com/embed"></iframe>
    <input type="text" value="secret" />
    <input type="checkbox" class="task-list-item-checkbox" checked />
    <!-- internal comment -->
  `);
  try {
    const card = messageScreenshot.createScreenshotCard(message, { now: new Date(2026, 11, 24) });
    assert.strictEqual(card.classList.contains('chatui-screenshot-card--user'), true);
    assert.strictEqual(card.querySelector('.chatui-screenshot-role').textContent, '我的消息');

    const quote = card.querySelector('.sent-quote-preview');
    assert.strictEqual(quote.tagName, 'DIV', 'the quote preview must become non-interactive in the screenshot');
    assert.match(quote.textContent, /引用.*原消息/);
    assert.strictEqual(quote.hasAttribute('data-quote-context'), false);
    assert.strictEqual(quote.hasAttribute('title'), false);

    const fileChip = card.querySelector('.file-chip');
    assert.strictEqual(fileChip.tagName, 'SPAN');
    assert.strictEqual(fileChip.textContent, '报告.pdf');
    assert.strictEqual(fileChip.hasAttribute('onclick'), false);

    const capturedContent = card.querySelector('.chatui-screenshot-content');
    assert.strictEqual(capturedContent.querySelectorAll('script,iframe,input[type="text"]').length, 0);
    assert.match(capturedContent.textContent, /这是我的问题/);
    assert.doesNotMatch(capturedContent.textContent, /__screenshotLeak|secret|internal comment/);
    assert.strictEqual(capturedContent.querySelector('img.user-attachment-image').style.getPropertyValue('--chatui-screenshot-img-ratio'), '1200 / 800');

    const checkbox = capturedContent.querySelector('input.task-list-item-checkbox');
    assert.ok(checkbox, 'task list checkboxes are message content and must remain visible');
    assert.strictEqual(checkbox.hasAttribute('disabled'), true);

    const walker = dom.window.document.createTreeWalker(capturedContent, 128);
    assert.strictEqual(walker.nextNode(), null, 'HTML comments must not be carried into the screenshot DOM');
  } finally {
    dom.window.close();
  }
}

function testScreenshotActionUsesSimpleLabelAndPreviewStylesExist() {
  const root = path.join(__dirname, '..', '..');
  const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'styles/message-screenshot.css'), 'utf8');
  assert.match(index, /class="screenshot-btn[^"]*"[^>]*data-tooltip="截图"[^>]*aria-label="截图"/,
    'the message action must be named simply 截图');
  assert.ok(!index.includes('title="复制截图"'), 'the old 复制截图 action label must be removed');
  assert.ok(index.includes('styles/message-actions-text.css?v=0.4.0-canonical-toolbar'));
  assert.ok(index.includes('client/app/message-workflow.js?v=1.3.55-canonical-action-order'));
  assert.ok(index.includes('styles/message-screenshot.css?v=1.2.10-screenshot-progress-spinner'));
  assert.ok(index.includes('client/features/messages/message-screenshot.js?v=1.2.9-consistent-camera-icon'));
  assert.ok(!css.includes('.chatui-screenshot-shutter'), 'the capture animation must stay removed');
  assert.ok(!css.includes('.chatui-screenshot-kaleidoscope'), 'the decorative kaleidoscope effect must stay removed');
  assert.ok(css.includes('.chatui-screenshot-preview-copy'), 'the preview must provide a one-click copy action');
  assert.ok(css.includes('.chatui-screenshot-preview-secondary svg'), 'preview close actions must expose icon styling');
  assert.ok(!css.includes('.chatui-screenshot-preview-close {'), 'the preview must not style a duplicate header close button');
  assert.ok(css.includes('.chatui-screenshot-progress-backdrop'), 'generation progress must use a fullscreen mask');
  assert.ok(css.includes('.chatui-screenshot-progress-content'), 'generation progress must keep a centered content group');
  assert.ok(!css.includes('.chatui-screenshot-progress-panel'), 'generation progress must not render a card panel');
  assert.ok(css.includes('.chatui-screenshot-progress-spinner'), 'generation progress must render a circular spinner');
  assert.ok(css.includes('.chatui-screenshot-progress-title'), 'generation progress must render a title');
  assert.ok(css.includes('.chatui-screenshot-progress-hint'), 'generation progress must render a supporting hint');
  assert.ok(css.includes('.chatui-screenshot-progress-ring-track'), 'the spinner must include a full ring track');
  assert.ok(css.includes('.chatui-screenshot-progress-ring-arc'), 'the spinner must include a colored arc');
  assert.ok(css.includes('animation: chatui-screenshot-progress-spin'), 'the spinner must rotate continuously');
  assert.ok(css.includes('@keyframes chatui-screenshot-progress-spin'), 'spinner rotation keyframes must exist');
  assert.ok(!css.includes('.chatui-screenshot-progress-track'), 'the old progress bar must stay removed');
  assert.ok(css.includes('backdrop-filter: blur('), 'the progress mask must softly blur the page behind it');
  const arcRuleStart = css.indexOf('.chatui-screenshot-progress-ring-arc');
  const arcRuleEnd = css.indexOf('@keyframes chatui-screenshot-progress-spin', arcRuleStart);
  const arcRule = css.slice(arcRuleStart, arcRuleEnd);
  assert.ok(arcRuleStart >= 0 && arcRuleEnd > arcRuleStart, 'spinner arc styles must exist');
  assert.ok(arcRule.includes('stroke: #2563eb !important;'), 'the spinner arc must use the accent color');
  assert.ok(arcRule.includes('stroke-linecap: round !important;'), 'the spinner arc must have rounded ends');
  assert.ok(arcRule.includes('animation: chatui-screenshot-progress-spin'), 'the spinner arc must animate');
  const progressRuleStart = css.indexOf('.chatui-screenshot-progress[data-chatui-screenshot-progress]');
  const progressRuleEnd = css.indexOf('.chatui-screenshot-progress-backdrop', progressRuleStart);
  const progressRule = css.slice(progressRuleStart, progressRuleEnd);
  assert.ok(progressRuleStart >= 0 && progressRuleEnd > progressRuleStart, 'progress overlay styles must exist');
  assert.ok(progressRule.includes('position: fixed !important;'), 'generation progress must be fixed to the viewport');
  assert.ok(progressRule.includes('inset: 0 !important;'), 'generation progress must cover the full viewport');
  const contentRuleStart = css.indexOf('.chatui-screenshot-progress-content');
  const contentRuleEnd = css.indexOf('.chatui-screenshot-progress-spinner', contentRuleStart);
  const contentRule = css.slice(contentRuleStart, contentRuleEnd);
  assert.ok(contentRule.includes('background: transparent !important;'), 'progress content must not render a card surface');
  assert.ok(contentRule.includes('box-shadow: none !important;'), 'progress content must not render a shadow');
  assert.ok(!css.includes('linear-gradient(145deg, #f3f7fe'), 'the exported screenshot must not add a framed background');
  assert.ok(!css.includes('border: 1px solid #d8e4f2'), 'the exported screenshot must not add an outer card border');
  assert.ok(!css.includes('border: 1px solid #dbe4ef'), 'exported images and table cells must not add box borders');
  assert.ok(!css.includes('border-bottom: 1px solid #e8eef6'), 'the exported header must not add a divider border');
  assert.ok(!css.includes('border-top: 1px solid #e8eef6'), 'the exported footer must not add a divider border');
}

function testScreenshotButtonUsesSharedActionPaletteWithoutPostSkinOverride() {
  const root = path.join(__dirname, '..', '..');
  const css = fs.readFileSync(path.join(root, 'styles/message-actions-text.css'), 'utf8').replace(/\r\n?/g, '\n');
  const paletteStart = css.indexOf('/* Message action color palette. */');
  const paletteEnd = css.indexOf('/* End message action color palette. */', paletteStart);
  assert.ok(paletteStart >= 0 && paletteEnd > paletteStart, 'canonical action palette markers must exist');
  const endOffset = paletteEnd + '/* End message action color palette. */'.length;
  const palette = css.slice(paletteStart, endOffset);
  const outside = css.slice(0, paletteStart) + css.slice(endOffset);
  assert.ok(palette.includes('.msg-actions .screenshot-btn'), 'the screenshot action must use the shared palette');
  assert.ok(!outside.includes('.screenshot-btn'),
    'the screenshot action must reuse the shared toolbar surface, icon sizing and interaction rules');
  const screenshotRule = palette.match(/\.msg-actions \.screenshot-btn\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(screenshotRule, /--message-action-color:/, 'the screenshot palette entry must only assign its color token');
  assert.ok(!/(?:width|height|border|background|box-shadow|transform)\s*:/.test(screenshotRule),
    'the screenshot palette entry must not override shared button geometry or surface styles');
}

function testScreenshotIconUsesSameLineStyleAsOtherMessageActions() {
  const root = path.join(__dirname, '..', '..');
  const css = fs.readFileSync(path.join(root, 'styles/message-actions-text.css'), 'utf8');
  const start = css.indexOf('.msg-actions button.icon-action-btn svg path');
  assert.ok(start >= 0, '消息操作图标线型规则必须存在');
  const end = css.indexOf('\n}', start);
  assert.ok(end > start, '消息操作图标线型规则必须完整');
  const rule = css.slice(start, end + 2);
  assert.ok(rule.includes('.msg-actions button.icon-action-btn svg circle'),
    '截图相机镜头的圆形节点必须使用同一套线型规则');
  assert.match(rule, /fill:\s*none\s*!important;/, '图标图形必须保持无填充线条风格');
  assert.match(rule, /stroke:\s*currentColor\s*!important;/, '图标描边必须跟随按钮颜色');
  assert.match(rule, /stroke-width:\s*1\.5\s*!important;/, '图标线条粗细必须与其他消息操作一致');
  assert.match(rule, /stroke-linecap:\s*round\s*!important;/, '图标端点必须使用圆角');
  assert.match(rule, /stroke-linejoin:\s*round\s*!important;/, '图标拐角必须使用圆角');
  assert.match(rule, /vector-effect:\s*non-scaling-stroke\s*!important;/,
    '图标缩放后描边粗细不能变化');
}

function testLongScreenshotContentNeverBecomesScrollContainer() {
  const root = path.join(__dirname, '..', '..');
  const css = fs.readFileSync(path.join(root, 'styles/message-screenshot.css'), 'utf8');
  const selector = '.chatui-screenshot-card[data-chatui-screenshot-card] .chatui-screenshot-content';
  const start = css.indexOf(selector + ' {');
  assert.ok(start >= 0, '消息正文截图容器样式必须存在');
  const end = css.indexOf('\n}', start);
  assert.ok(end > start, '消息正文截图容器样式规则必须完整');
  const rule = css.slice(start, end + 2);
  assert.match(rule, /overflow:\s*visible\s*!important;/, '截图正文必须显式关闭裁切与内部滚动条');
  const dom = new JSDOM(`<!doctype html><html><head><style>${rule}</style></head><body>
    <section class="chatui-screenshot-card" data-chatui-screenshot-card="1">
      <div class="chatui-screenshot-content markdown-body"><p>长内容</p></div>
    </section>
  </body></html>`, { url: 'https://chatui.example/' });
  try {
    const content = dom.window.document.querySelector('.chatui-screenshot-content');
    const style = dom.window.getComputedStyle(content);
    assert.strictEqual(style.overflowX, 'visible', '截图正文不能被横向裁切规则变成滚动容器');
    assert.strictEqual(style.overflowY, 'visible', '截图正文不能生成内部滚动条并重新换行裁切末行');
  } finally {
    dom.window.close();
  }
}

async function testRenderMessageScreenshotPreparesContentAndReturnsSignedPng() {
  const { dom, message } = createMessageDom('assistant', `
    <p>可复制的回答</p>
    <img data-persisted-src="indexeddb://image-1" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="生成图片" />
  `);
  try {
    const fakeBlob = { size: 4096, type: 'image/png' };
    const events = [];
    const result = await messageScreenshot.renderMessageScreenshot(message, {
      window: dom.window,
      document: dom.window.document,
      now: new Date(2026, 11, 24, 9, 8, 7),
      beforeRender: async () => {
        events.push('prepare');
        message.querySelector('img').setAttribute('src', 'data:image/png;base64,AAAA');
      },
      domToBlob: async card => {
        events.push('render');
        assert.strictEqual(card.isConnected, true, 'the card must be attached while rasterizing');
        assert.strictEqual(card.querySelector('.chatui-screenshot-content img').getAttribute('src'), 'data:image/png;base64,AAAA',
          'persisted images must be hydrated before the screenshot card is cloned');
        assert.match(card.querySelector('.chatui-screenshot-signature-copy span').textContent, /由 ChatUI 生成/);
        return fakeBlob;
      },
      waitForLayout: async () => { events.push('layout'); },
      measureCard: () => 900,
      setTimeout: () => 0,
    });

    assert.deepStrictEqual(events, ['prepare', 'layout', 'render']);
    assert.strictEqual(result.status, 'rendered');
    assert.strictEqual(result.blob, fakeBlob);
    assert.strictEqual(result.width, 760);
    assert.strictEqual(result.height, 900);
    assert.strictEqual(result.scale, 2);
    assert.strictEqual(dom.window.document.querySelector('[data-chatui-screenshot-card]'), null,
      'the temporary screenshot card must be removed after rendering');
  } finally {
    dom.window.close();
  }
}

async function testRenderMessageScreenshotRejectsOversizedContentAndCleansUp() {
  const { dom, message } = createMessageDom('assistant', '<p>超长回答</p>');
  try {
    let renders = 0;
    await assert.rejects(
      () => messageScreenshot.renderMessageScreenshot(message, {
        window: dom.window,
        document: dom.window.document,
        domToBlob: async () => { renders += 1; return { size: 1, type: 'image/png' }; },
        waitForLayout: async () => {},
        measureCard: () => messageScreenshot.MAX_SCREENSHOT_HEIGHT + 1,
        setTimeout: () => 0,
      }),
      /消息内容较长，暂时无法生成单张截图，请分段后重试/,
    );
    assert.strictEqual(renders, 0);
    assert.strictEqual(dom.window.document.querySelector('[data-chatui-screenshot-card]'), null,
      'the off-screen card must be removed even when the size guard rejects');
  } finally {
    dom.window.close();
  }
}

async function testRenderMessageScreenshotMapsRenderFailureToPlainMessage() {
  const { dom, message } = createMessageDom('assistant', '<p>回答</p>');
  try {
    const warnings = [];
    let cardWasConnected = false;
    await assert.rejects(
      () => messageScreenshot.renderMessageScreenshot(message, {
        window: dom.window,
        document: dom.window.document,
        domToBlob: async card => {
          cardWasConnected = card.isConnected;
          throw new Error('canvas tainted by upstream response');
        },
        logger: { warn: (...args) => warnings.push(args) },
        waitForLayout: async () => {},
        measureCard: () => 600,
        setTimeout: () => 0,
      }),
      error => error?.message === '截图生成失败，请重试' && !String(error.message).includes('canvas tainted'),
    );
    assert.strictEqual(cardWasConnected, true);
    assert.strictEqual(warnings.length, 1, 'internal render diagnostics stay in logs, not the toast message');
    assert.strictEqual(dom.window.document.querySelector('[data-chatui-screenshot-card]'), null);
  } finally {
    dom.window.close();
  }
}

async function testRenderMessageScreenshotRejectsUnsupportedRenderer() {
  const { dom, message } = createMessageDom('assistant', '<p>回答</p>');
  try {
    await assert.rejects(
      () => messageScreenshot.renderMessageScreenshot(message, {
        window: dom.window,
        document: dom.window.document,
      }),
      /当前浏览器暂不支持消息截图，请刷新页面后重试/,
    );
    assert.strictEqual(dom.window.document.querySelector('[data-chatui-screenshot-card]'), null);
  } finally {
    dom.window.close();
  }
}

async function testCopyScreenshotBlobWritesPngDuringClickGesture() {
  const dom = createDom();
  try {
    const fakeBlob = { size: 4096, type: 'image/png' };
    const supportedTypes = [];
    const written = [];
    let writeStarted = false;
    class FakeClipboardItem {
      constructor(items) {
        this.items = items;
        this.types = Object.keys(items);
      }
      static supports(type) {
        supportedTypes.push(type);
        return type === 'image/png';
      }
    }
    const navigatorRef = {
      clipboard: {
        write(items) {
          writeStarted = true;
          written.push(items[0]);
          assert.strictEqual(items[0].items['image/png'], fakeBlob,
            'preview copy must pass the already-rendered Blob directly');
          return Promise.resolve();
        },
      },
    };
    const pending = messageScreenshot.copyScreenshotBlob(fakeBlob, {
      window: dom.window,
      document: dom.window.document,
      navigator: navigatorRef,
      ClipboardItem: FakeClipboardItem,
    });
    assert.strictEqual(writeStarted, true, 'clipboard.write must start synchronously during the copy click');
    const result = await pending;
    assert.strictEqual(result.status, 'copied');
    assert.strictEqual(result.blob, fakeBlob);
    assert.deepStrictEqual(supportedTypes, ['image/png']);
    assert.strictEqual(written.length, 1);
  } finally {
    dom.window.close();
  }
}

async function testCopyScreenshotBlobRejectsUnsupportedClipboard() {
  const dom = createDom();
  try {
    await assert.rejects(
      () => messageScreenshot.copyScreenshotBlob({ size: 4096, type: 'image/png' }, {
        window: dom.window,
        document: dom.window.document,
        navigator: {},
        ClipboardItem: class {},
      }),
      /当前浏览器不支持复制图片，请使用受支持的浏览器并确保通过 HTTPS 访问/,
    );
  } finally {
    dom.window.close();
  }
}

async function testCopyScreenshotBlobReportsClipboardPermissionFailure() {
  const dom = createDom();
  try {
    class FakeClipboardItem {
      constructor(items) { this.items = items; }
      static supports() { return true; }
    }
    const navigatorRef = {
      clipboard: {
        write() { return Promise.reject(new Error('NotAllowedError')); },
      },
    };
    await assert.rejects(
      () => messageScreenshot.copyScreenshotBlob({ size: 4096, type: 'image/png' }, {
        window: dom.window,
        document: dom.window.document,
        navigator: navigatorRef,
        ClipboardItem: FakeClipboardItem,
      }),
      /复制失败，请检查剪贴板权限后重试/,
    );
  } finally {
    dom.window.close();
  }
}

async function testScreenshotPreviewClosesOnCopyAndEscapeWithoutHeaderCloseButton() {
  const dom = createDom('<button id="screenshotTrigger" type="button">截图</button>');
  const { window } = dom;
  const { document } = window;
  const trigger = document.getElementById('screenshotTrigger');
  trigger.focus();
  let preview = null;
  try {
    const fakeBlob = { size: 2048, type: 'image/png' };
    const created = [];
    const revoked = [];
    const URLRef = {
      createObjectURL(blob) { created.push(blob); return `blob:chatui-preview-${created.length}`; },
      revokeObjectURL(url) { revoked.push(url); },
    };
    const writes = [];
    class FakeClipboardItem {
      constructor(items) { this.items = items; }
      static supports(type) { return type === 'image/png'; }
    }
    const navigatorRef = {
      clipboard: {
        write(items) {
          writes.push(items[0].items['image/png']);
          return Promise.resolve();
        },
      },
    };
    const notifications = [];
    const openPreview = () => {
      preview = messageScreenshot.openScreenshotPreview(fakeBlob, {
        document,
        window,
        URL: URLRef,
        navigator: navigatorRef,
        ClipboardItem: FakeClipboardItem,
        trigger,
        width: 760,
        height: 900,
        scale: 2,
        notify: message => notifications.push(message),
      });
    };

    openPreview();
    assert.ok(document.querySelector('[data-chatui-screenshot-preview]'));
    assert.strictEqual(document.querySelector('[role="dialog"]').getAttribute('aria-labelledby'), 'chatuiScreenshotPreviewTitle');
    assert.strictEqual(document.getElementById('chatuiScreenshotPreviewTitle').textContent, '截图预览');
    assert.strictEqual(document.querySelector('.chatui-screenshot-preview-image').getAttribute('src'), 'blob:chatui-preview-1');
    assert.strictEqual(document.querySelector('.chatui-screenshot-preview-image').alt, '消息截图预览');
    assert.match(document.querySelector('.chatui-screenshot-preview-status').textContent, /PNG · 1520 × 1800/);
    assert.strictEqual(document.activeElement, document.querySelector('.chatui-screenshot-preview-dialog'));
    assert.strictEqual(document.body.classList.contains('modal-open'), true);
    assert.strictEqual(document.querySelector('.chatui-screenshot-preview-close'), null,
      'the preview header must not render a duplicate close button');

    const footerClose = document.querySelector('.chatui-screenshot-preview-secondary');
    assert.ok(footerClose.querySelector('svg'), 'the footer close button must have an icon');
    assert.strictEqual(footerClose.textContent.trim(), '关闭');

    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.strictEqual(document.querySelector('[data-chatui-screenshot-preview]'), null);
    assert.deepStrictEqual(revoked, ['blob:chatui-preview-1']);
    assert.strictEqual(document.body.classList.contains('modal-open'), false);
    assert.strictEqual(document.activeElement, trigger, 'closing the preview must return focus to the screenshot action');
    preview = null;
    revoked.length = 0;

    openPreview();
    const copyButton = document.querySelector('.chatui-screenshot-preview-copy');
    assert.strictEqual(copyButton.textContent.trim(), '复制');
    assert.strictEqual(copyButton.querySelectorAll('svg').length, 1, 'the copy button must show only one icon');
    assert.strictEqual(copyButton.querySelector('svg').classList.contains('chatui-screenshot-preview-copy-icon'), true);
    copyButton.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepStrictEqual(writes, [fakeBlob]);
    assert.strictEqual(document.querySelector('[data-chatui-screenshot-preview]'), null,
      'successful copy must close the preview immediately');
    assert.deepStrictEqual(revoked, ['blob:chatui-preview-2']);
    assert.strictEqual(document.body.classList.contains('modal-open'), false);
    assert.strictEqual(document.activeElement, trigger, 'closing after copy must return focus to the screenshot action');
    assert.deepStrictEqual(notifications, [], 'closing after copy must not add a duplicate success toast');
    preview = null;
    revoked.length = 0;

    openPreview();
    document.querySelector('.chatui-screenshot-preview-secondary').click();
    assert.strictEqual(document.querySelector('[data-chatui-screenshot-preview]'), null,
      'the single footer close action must close the preview');
    assert.deepStrictEqual(revoked, ['blob:chatui-preview-3']);
    assert.strictEqual(document.activeElement, trigger);
    preview = null;
  } finally {
    preview?.close?.({ restoreFocus: false });
    window.close();
  }
}
async function testScreenshotPreviewStaysOpenWhenClipboardIsUnavailable() {
  const dom = createDom();
  const { window } = dom;
  const { document } = window;
  let preview = null;
  try {
    const notifications = [];
    preview = messageScreenshot.openScreenshotPreview({ size: 1024, type: 'image/png' }, {
      document,
      window,
      URL: { createObjectURL: () => 'blob:chatui-preview-2', revokeObjectURL: () => {} },
      navigator: {},
      ClipboardItem: class {},
      notify: message => notifications.push(message),
    });
    const copyButton = document.querySelector('.chatui-screenshot-preview-copy');
    copyButton.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(document.querySelector('[data-chatui-screenshot-preview]'),
      'a clipboard failure must not close the preview the user is viewing');
    assert.match(document.querySelector('.chatui-screenshot-preview-status').textContent, /当前浏览器不支持复制图片/);
    assert.strictEqual(copyButton.disabled, false, 'a failed copy must keep the action retryable');
    assert.strictEqual(notifications.length, 1);
    assert.match(notifications[0], /当前浏览器不支持复制图片/);
  } finally {
    preview?.close?.({ restoreFocus: false });
    window.close();
  }
}

async function testCaptureMessageScreenshotOpensPreviewAfterRender() {
  const dom = createDom('<button id="captureTrigger" type="button">截图</button>');
  const { window } = dom;
  const { document } = window;
  dom.window.document.body.insertAdjacentHTML('beforeend', `
    <article class="message assistant">
      <div class="bubble-wrap">
        <div class="bubble"><div class="content markdown-body"><p>捕获预览</p></div></div>
        <div class="msg-actions"><button class="screenshot-btn icon-action-btn" type="button">截图</button></div>
      </div>
    </article>
  `);
  const message = document.querySelector('.message.assistant');
  try {
    let releaseRender;
    const renderGate = new Promise(resolve => { releaseRender = resolve; });
    const fakeBlob = { size: 5120, type: 'image/png' };
    const created = [];
    const revoked = [];
    let prepared = 0;
    let renders = 0;
    const pending = messageScreenshot.captureMessageScreenshot(message, {
      document,
      window,
      URL: {
        createObjectURL(blob) { created.push(blob); return 'blob:chatui-capture-1'; },
        revokeObjectURL(url) { revoked.push(url); },
      },
      beforeRender: async () => { prepared += 1; },
      domToBlob: async () => {
        renders += 1;
        await renderGate;
        return fakeBlob;
      },
      waitForLayout: async () => {},
      measureCard: () => 700,
      minimumProgressMs: 0,
      setTimeout: () => 0,
    });

    const progress = document.querySelector('[data-chatui-screenshot-progress]');
    assert.ok(progress, 'masked progress must appear as soon as capture starts');
    assert.strictEqual(progress.getAttribute('role'), 'status');
    assert.ok(progress.querySelector('.chatui-screenshot-progress-backdrop'),
      'progress must dim the full page with a backdrop');
    assert.ok(progress.querySelector('.chatui-screenshot-progress-content'),
      'progress must keep only the centered spinner and text group');
    assert.strictEqual(progress.querySelector('.chatui-screenshot-progress-title').textContent, '正在整理内容并生成截图');
    assert.strictEqual(progress.querySelector('.chatui-screenshot-progress-hint').textContent, '预计还需几秒，请稍候');
    const spinner = progress.querySelector('.chatui-screenshot-progress-spinner');
    assert.ok(spinner && spinner.tagName.toLowerCase() === 'svg', 'progress must render a circular SVG spinner');
    assert.strictEqual(spinner.getAttribute('aria-hidden'), 'true');
    assert.ok(spinner.querySelector('.chatui-screenshot-progress-ring-track'), 'spinner must draw a full ring track');
    assert.ok(spinner.querySelector('.chatui-screenshot-progress-ring-arc'), 'spinner must draw an animated accent arc');
    assert.strictEqual(progress.querySelector('.chatui-screenshot-progress-track'), null,
      'the old progress bar must be removed');
    assert.strictEqual(progress.querySelector('.chatui-screenshot-progress-panel'), null,
      'progress must not render a card panel');

    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(prepared, 1);
    assert.strictEqual(renders, 1);
    assert.strictEqual(document.querySelector('[data-chatui-screenshot-preview]'), null,
      'the preview must wait until screenshot rendering finishes');
    assert.strictEqual(document.querySelector('.chatui-screenshot-shutter'), null,
      'capturing must not add any shutter effect');
    assert.strictEqual(document.querySelector('.chatui-screenshot-kaleidoscope'), null,
      'capturing must not add any decorative effect');

    releaseRender();
    const result = await pending;
    assert.strictEqual(result.status, 'preview');
    assert.strictEqual(result.width, 760);
    assert.strictEqual(result.height, 700);
    assert.strictEqual(result.scale, 2);
    assert.strictEqual(document.querySelector('[data-chatui-screenshot-progress]'), null,
      'progress must disappear before the preview opens');
    assert.ok(document.querySelector('[data-chatui-screenshot-preview]'));
    assert.strictEqual(document.querySelector('.chatui-screenshot-shutter'), null);
    assert.strictEqual(document.querySelector('.chatui-screenshot-kaleidoscope'), null);
    assert.deepStrictEqual(created, [fakeBlob]);
    result.preview.close({ restoreFocus: false });
    assert.deepStrictEqual(revoked, ['blob:chatui-capture-1']);
  } finally {
    dom.window.close();
  }
}
async function testCaptureMessageScreenshotMasksUntilMinimumProgressAndCleansUpOnFailure() {
  const dom = createDom();
  const { window } = dom;
  const { document } = window;
  document.body.insertAdjacentHTML('beforeend', `
    <article class="message assistant">
      <div class="bubble-wrap">
        <div class="bubble"><div class="content markdown-body"><p>进度遮罩回归</p></div></div>
        <div class="msg-actions"><button class="screenshot-btn icon-action-btn" type="button">截图</button></div>
      </div>
    </article>
  `);
  const message = document.querySelector('.message.assistant');
  const created = [];
  const revoked = [];
  const waits = [];
  try {
    const fakeBlob = { size: 3072, type: 'image/png' };
    const pending = messageScreenshot.captureMessageScreenshot(message, {
      document,
      window,
      URL: {
        createObjectURL(blob) { created.push(blob); return 'blob:chatui-progress-1'; },
        revokeObjectURL(url) { revoked.push(url); },
      },
      domToBlob: async () => fakeBlob,
      waitForLayout: async () => {},
      measureCard: () => 500,
      waitForProgress: async ms => {
        waits.push(ms);
        assert.ok(ms > 0 && ms <= 500, 'progress must finish its remaining default minimum visible time');
        assert.ok(document.querySelector('[data-chatui-screenshot-progress]'),
          'the mask must remain visible during the minimum progress interval');
        assert.strictEqual(document.querySelector('[data-chatui-screenshot-preview]'), null,
          'the preview must not appear before the progress interval completes');
      },
      setTimeout: () => 0,
    });

    const result = await pending;
    assert.strictEqual(waits.length, 1);
    assert.strictEqual(result.status, 'preview');
    assert.strictEqual(document.querySelector('[data-chatui-screenshot-progress]'), null);
    result.preview.close({ restoreFocus: false });
    assert.deepStrictEqual(created, [fakeBlob]);
    assert.deepStrictEqual(revoked, ['blob:chatui-progress-1']);

    await assert.rejects(
      () => messageScreenshot.captureMessageScreenshot(message, {
        document,
        window,
        domToBlob: async () => { throw new Error('render failed'); },
        waitForLayout: async () => {},
        measureCard: () => 500,
        minimumProgressMs: 0,
        setTimeout: () => 0,
      }),
      /截图生成失败，请重试/,
    );
    assert.strictEqual(document.querySelector('[data-chatui-screenshot-progress]'), null,
      'failed captures must always remove the fullscreen mask');
    assert.strictEqual(document.querySelector('[data-chatui-screenshot-preview]'), null,
      'failed captures must not open a preview');
  } finally {
    window.close();
  }
}

async function testMessageWorkflowOnlyExposesScreenshotForReadyAssistantMessages() {
  const dom = new JSDOM(`
    <template id="messageTemplate">
      <article class="message">
        <div class="avatar"></div>
        <div class="bubble-wrap">
          <div class="bubble"><div class="content markdown-body"></div></div>
          <div class="msg-actions">
            <button class="quote-btn icon-action-btn" type="button"></button>
            <button class="edit-btn icon-action-btn" type="button"></button>
            <button class="force-image-btn icon-action-btn" type="button"></button>
            <button class="refresh-btn icon-action-btn" type="button"></button>
            <button class="copy-btn icon-action-btn" type="button"></button>
            <button class="screenshot-btn icon-action-btn" type="button"></button>
            <button class="download-answer-btn icon-action-btn" type="button"></button>
          </div>
        </div>
      </article>
    </template>
    <article class="message user" data-actions-state="ready">
      <div class="bubble-wrap">
        <div class="bubble"><div class="content markdown-body"><p>我发送的消息</p></div></div>
        <div class="msg-actions"><button class="screenshot-btn icon-action-btn" type="button"></button></div>
      </div>
    </article>
    <article class="message assistant" data-actions-state="pending" data-streaming="1">
      <div class="bubble-wrap">
        <div class="bubble"><div class="content markdown-body"><p>正在回答</p><img class="generated-thumb" data-persisted-src="indexeddb://image-1" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" /></div></div>
        <div class="msg-actions"><button class="screenshot-btn icon-action-btn" type="button"></button></div>
      </div>
    </article>
    <article class="message assistant" data-actions-state="ready">
      <div class="bubble-wrap">
        <div class="bubble"><div class="content markdown-body"><p>可以截图的回答</p><img class="generated-thumb" data-persisted-src="indexeddb://image-1" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" /></div></div>
        <div class="msg-actions"><button class="screenshot-btn icon-action-btn" type="button"></button></div>
      </div>
    </article>
    <article class="message error" data-actions-state="ready">
      <div class="bubble-wrap">
        <div class="bubble"><div class="content markdown-body"><p>错误信息</p></div></div>
        <div class="msg-actions"><button class="screenshot-btn icon-action-btn" type="button"></button></div>
      </div>
    </article>
  `);
  const document = dom.window.document;
  try {
    const events = [];
    const toasts = [];
    let busyMarks = 0;
    let busyResets = 0;
    const workflow = messageWorkflow.createMessageWorkflow({
      state: { activeSessionId: 'session-screenshot', userScrollLocked: true },
      document,
      $: id => document.getElementById(id),
      resetMessageActionStates: node => node.querySelectorAll('.icon-action-btn').forEach(button => { button.disabled = false; }),
      selectQuotedMessage: () => {},
      captureMessageScreenshot: async (node, options) => {
        events.push('capture');
        assert.strictEqual(options.trigger, node.querySelector('.screenshot-btn'));
        await options.beforeRender();
        events.push(`captured:${node.querySelector('img.generated-thumb')?.getAttribute('src')}`);
        return { status: 'preview' };
      },
      resolvePersistedImages: async node => {
        events.push('resolve');
        node.querySelector('img.generated-thumb')?.setAttribute('src', 'blob:resolved-image');
      },
      toast: message => toasts.push(message),
      markActionButtonBusy: button => { busyMarks += 1; button.disabled = true; },
      resetActionButtonState: button => { busyResets += 1; button.disabled = false; },
    });

    const [userNode, pendingNode, readyNode, errorNode] = document.querySelectorAll('.message');
    workflow.reconcileMessageActions(userNode, { state: 'ready', force: true });
    assert.strictEqual(userNode.querySelector('.screenshot-btn'), null,
      '用户发送的消息不应显示截图按钮');
    assert.ok(userNode.querySelector('.copy-btn'), '用户消息的其他操作仍应保留');

    workflow.reconcileMessageActions(pendingNode, { state: 'pending', force: true });
    const pendingButton = pendingNode.querySelector('.screenshot-btn');
    assert.ok(pendingButton);
    pendingButton.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepStrictEqual(toasts, ['消息生成完成后再截图']);
    assert.deepStrictEqual(events, [], 'pending messages must not start screenshot generation');

    workflow.reconcileMessageActions(readyNode, { state: 'ready', force: true });
    const readyButton = readyNode.querySelector('.screenshot-btn');
    assert.ok(readyButton);
    readyButton.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepStrictEqual(events, ['capture', 'resolve', 'captured:blob:resolved-image'],
      'persisted images must hydrate inside the capture render preparation');
    assert.deepStrictEqual(toasts, ['消息生成完成后再截图'],
      'opening the preview must not wait for clipboard access or show a copy toast');
    assert.strictEqual(busyMarks, 1);
    assert.strictEqual(busyResets, 1);
    assert.strictEqual(readyButton.disabled, false);

    workflow.reconcileMessageActions(errorNode, { state: 'ready', force: true });
    assert.strictEqual(errorNode.querySelector('.screenshot-btn'), null, 'error messages must not expose screenshot copying');
  } finally {
    dom.window.close();
  }
}

async function testScreenshotFinalizesProgressiveMarkdownBeforeCapture() {
  const { dom, document, message, content } = createAssistantScreenshotWorkflowDom();
  const rawText = '## 结论\n\n**重点内容**\n\n<img src="indexeddb://shot-image">';
  content.innerHTML = '<div class="markdown-preview-lite"><p>**重点内容**</p></div>';
  message.dataset.rawText = rawText;
  message.__chatuiRawText = rawText;
  message.dataset.rawHash = 'hash:progressive';
  message.dataset.renderedHash = 'hash:preview';
  message.dataset.progressiveRendering = '1';
  message.dataset.progressiveRenderToken = 'stale-token';

  const events = [];
  let capturedHtml = '';
  let capturedImageSrc = '';
  let progressiveCleanups = 0;
  let releaseEnhancement;
  const enhancementGate = new Promise(resolve => { releaseEnhancement = resolve; });
  message.__progressiveCleanup = () => {
    progressiveCleanups += 1;
    delete message.__progressiveCleanup;
    delete message.dataset.progressiveRendering;
    delete message.dataset.progressiveRenderToken;
  };

  const workflow = messageWorkflow.createMessageWorkflow({
    state: { activeSessionId: 'session-screenshot', userScrollLocked: true },
    document,
    $: id => document.getElementById(id),
    chatuiContentHash: () => 'hash:progressive',
    resetMessageActionStates: node => node.querySelectorAll('.icon-action-btn').forEach(button => { button.disabled = false; }),
    selectQuotedMessage: () => {},
    renderMarkdown: value => {
      events.push(`render:${value === rawText}`);
      return '<p><strong>重点内容</strong></p><div class="table-wrap"><table><tbody><tr><td data-enhanced="0">A</td></tr></tbody></table></div><img class="markdown-image" src="indexeddb://shot-image" data-persisted-src="indexeddb://shot-image" />';
    },
    enhanceRenderedMarkdown: async node => {
      events.push('enhance');
      await enhancementGate;
      node.querySelector('[data-enhanced="0"]')?.setAttribute('data-enhanced', '1');
    },
    bindInlineCopyButtons: () => {},
    hydrateMessageMedia: () => {},
    cleanupGeneratedImageNumberArtifacts: () => {},
    resolvePersistedImages: async node => {
      events.push('resolve');
      node.querySelector('img.markdown-image')?.setAttribute('src', 'blob:final-image');
    },
    captureMessageScreenshot: async (node, options) => {
      events.push('capture');
      await options.beforeRender?.();
      events.push('captured');
      capturedHtml = node.querySelector('.content').innerHTML;
      capturedImageSrc = node.querySelector('img.markdown-image')?.getAttribute('src') || '';
      return { status: 'preview' };
    },
    markActionButtonBusy: button => { button.disabled = true; },
    resetActionButtonState: button => { button.disabled = false; },
  });

  try {
    workflow.reconcileMessageActions(message, { state: 'ready', force: true });
    const screenshotButton = message.querySelector('.screenshot-btn');
    assert.ok(screenshotButton);
    screenshotButton.click();
    await settleScreenshotWorkflow();

    assert.strictEqual(progressiveCleanups, 1, 'screenshot preparation must cancel the in-flight progressive render');
    assert.strictEqual(capturedHtml, '', 'capture must wait until final Markdown enhancement completes');
    assert.ok(content.querySelector('strong'), 'the final Markdown must already replace the visible preview');
    assert.strictEqual(content.querySelector('.markdown-preview-lite'), null);
    assert.deepStrictEqual(events, ['capture', 'render:true', 'enhance']);

    releaseEnhancement();
    await settleScreenshotWorkflow();

    assert.deepStrictEqual(events, ['capture', 'render:true', 'enhance', 'resolve', 'captured']);
    assert.match(capturedHtml, /<strong>重点内容<\/strong>/);
    assert.match(capturedHtml, /data-enhanced="1"/);
    assert.ok(!capturedHtml.includes('**'), 'screenshot content must never contain unrendered Markdown syntax');
    assert.strictEqual(capturedImageSrc, 'blob:final-image', 'persisted images must hydrate after final Markdown replaces the preview');
    assert.strictEqual(message.dataset.progressiveRendering, undefined);
    assert.strictEqual(message.dataset.renderedHash, 'hash:progressive');
    assert.strictEqual(message.dataset.enhancedHash, 'hash:progressive');
  } finally {
    dom.window.close();
  }
}

async function testScreenshotFinalizesLazyMarkdownPlaceholderBeforeCapture() {
  const { dom, document, message, content } = createAssistantScreenshotWorkflowDom();
  const rawText = '# 标题\n\n**最终内容**';
  content.innerHTML = '<div class="plain-text markdown-lazy-placeholder">**原始语法**</div>';
  message.dataset.rawText = rawText;
  message.dataset.rawHash = 'hash:lazy';
  message.dataset.renderedHash = 'hash:stale';
  message.dataset.lazyMarkdown = '1';

  const events = [];
  let capturedHtml = '';
  const renderMarkdown = () => {
    events.push('render');
    return '<h1>标题</h1><p><strong>最终内容</strong></p>';
  };
  const workflow = messageWorkflow.createMessageWorkflow({
    state: { activeSessionId: 'session-screenshot', userScrollLocked: true },
    document,
    $: id => document.getElementById(id),
    chatuiContentHash: () => 'hash:lazy',
    resetMessageActionStates: node => node.querySelectorAll('.icon-action-btn').forEach(button => { button.disabled = false; }),
    selectQuotedMessage: () => {},
    renderMarkdown,
    chatuiRenderLazyMessage: (node, options = {}) => {
      events.push(`lazy:${options.force === true}`);
      node.dataset.lazyMarkdown = '0';
      const target = node.querySelector('.content');
      target.style.minHeight = '';
      target.innerHTML = renderMarkdown(node.dataset.rawText || '');
      node.dataset.renderedHash = node.dataset.rawHash;
    },
    enhanceRenderedMarkdown: async node => {
      events.push('enhance:start');
      await new Promise(resolve => setImmediate(resolve));
      node.querySelector('strong')?.setAttribute('data-enhanced', '1');
      events.push('enhance:done');
    },
    bindInlineCopyButtons: () => {},
    hydrateMessageMedia: () => {},
    cleanupGeneratedImageNumberArtifacts: () => {},
    resolvePersistedImages: async () => { events.push('resolve'); },
    captureMessageScreenshot: async (node, options) => {
      events.push('capture');
      await options.beforeRender?.();
      events.push('captured');
      capturedHtml = node.querySelector('.content').innerHTML;
      return { status: 'preview' };
    },
    markActionButtonBusy: button => { button.disabled = true; },
    resetActionButtonState: button => { button.disabled = false; },
  });

  try {
    workflow.reconcileMessageActions(message, { state: 'ready', force: true });
    message.querySelector('.screenshot-btn').click();
    await settleScreenshotWorkflow();

    assert.deepStrictEqual(events, ['capture', 'lazy:true', 'render', 'enhance:start', 'enhance:done', 'resolve', 'captured']);
    assert.ok(!content.querySelector('.markdown-lazy-placeholder'));
    assert.match(capturedHtml, /<h1>标题<\/h1>/);
    assert.match(capturedHtml, /<strong data-enhanced="1">最终内容<\/strong>/);
    assert.ok(!capturedHtml.includes('**'), 'lazy placeholders must not leak raw Markdown into screenshots');
    assert.strictEqual(message.dataset.lazyMarkdown, '0');
    assert.strictEqual(message.dataset.renderedHash, 'hash:lazy');
    assert.strictEqual(message.dataset.enhancedHash, 'hash:lazy');
  } finally {
    dom.window.close();
  }
}

async function testScreenshotFinalizesActiveStreamingMarkdownBeforeCapture() {
  const { dom, document, message, content } = createAssistantScreenshotWorkflowDom();
  const rawText = '**重点** 与 `const answer = 42`';
  content.innerHTML = '<p>**未完成**</p><span data-markdown-streaming-tail="1">**尾部</span>';
  content.classList.add('markdown-stream-fallback-text');
  message.dataset.rawText = rawText;
  message.dataset.rawHash = 'hash:stream';
  message.dataset.renderedHash = 'hash:stream';
  message.dataset.streamingMarkdownMode = 'incremental';

  const events = [];
  let capturedHtml = '';
  message.__markdownStreamingRenderer = {
    final(container, value) {
      events.push(`stream-final:${value === rawText}`);
      container.innerHTML = '<p><strong>重点</strong> 与 <code>const answer = 42</code></p>';
      return { enhanced: true };
    },
    dispose() {
      events.push('stream-dispose');
    },
  };

  const workflow = messageWorkflow.createMessageWorkflow({
    state: { activeSessionId: 'session-screenshot', userScrollLocked: true },
    document,
    $: id => document.getElementById(id),
    chatuiContentHash: () => 'hash:stream',
    resetMessageActionStates: node => node.querySelectorAll('.icon-action-btn').forEach(button => { button.disabled = false; }),
    selectQuotedMessage: () => {},
    enhanceRenderedMarkdown: async node => {
      events.push('enhance:start');
      await new Promise(resolve => setImmediate(resolve));
      node.querySelector('code')?.setAttribute('data-enhanced', '1');
      events.push('enhance:done');
    },
    bindInlineCopyButtons: () => {},
    hydrateMessageMedia: () => {},
    cleanupGeneratedImageNumberArtifacts: () => {},
    resolvePersistedImages: async () => { events.push('resolve'); },
    captureMessageScreenshot: async (node, options) => {
      events.push('capture');
      await options.beforeRender?.();
      events.push('captured');
      capturedHtml = node.querySelector('.content').innerHTML;
      return { status: 'preview' };
    },
    markActionButtonBusy: button => { button.disabled = true; },
    resetActionButtonState: button => { button.disabled = false; },
  });

  try {
    workflow.reconcileMessageActions(message, { state: 'ready', force: true });
    message.querySelector('.screenshot-btn').click();
    await settleScreenshotWorkflow();

    assert.deepStrictEqual(events, ['capture', 'stream-final:true', 'stream-dispose', 'enhance:start', 'enhance:done', 'resolve', 'captured']);
    assert.match(capturedHtml, /<strong>重点<\/strong>/);
    assert.match(capturedHtml, /<code data-enhanced="1">const answer = 42<\/code>/);
    assert.ok(!capturedHtml.includes('**'), 'streaming Markdown tails must be finalized before cloning the screenshot');
    assert.ok(!content.querySelector('[data-markdown-streaming-tail]'));
    assert.strictEqual(content.classList.contains('markdown-stream-fallback-text'), false);
    assert.strictEqual(message.dataset.streamingMarkdownMode, undefined);
    assert.strictEqual(message.__markdownStreamingRenderer, undefined);
    assert.strictEqual(message.dataset.renderedHash, 'hash:stream');
    assert.strictEqual(message.dataset.enhancedHash, 'hash:stream');
  } finally {
    dom.window.close();
  }
}

module.exports = [
  testScreenshotCardSanitizesRenderedMessageAndIncludesChatUiSignature,
  testUserScreenshotCardKeepsQuoteAndAttachmentsWithoutInteractiveControls,
  testScreenshotActionUsesSimpleLabelAndPreviewStylesExist,
  testScreenshotButtonUsesSharedActionPaletteWithoutPostSkinOverride,
  testScreenshotIconUsesSameLineStyleAsOtherMessageActions,
  testLongScreenshotContentNeverBecomesScrollContainer,
  testRenderMessageScreenshotPreparesContentAndReturnsSignedPng,
  testRenderMessageScreenshotRejectsOversizedContentAndCleansUp,
  testRenderMessageScreenshotMapsRenderFailureToPlainMessage,
  testRenderMessageScreenshotRejectsUnsupportedRenderer,
  testCopyScreenshotBlobWritesPngDuringClickGesture,
  testCopyScreenshotBlobRejectsUnsupportedClipboard,
  testCopyScreenshotBlobReportsClipboardPermissionFailure,
  testScreenshotPreviewClosesOnCopyAndEscapeWithoutHeaderCloseButton,
  testScreenshotPreviewStaysOpenWhenClipboardIsUnavailable,
  testCaptureMessageScreenshotOpensPreviewAfterRender,
  testCaptureMessageScreenshotMasksUntilMinimumProgressAndCleansUpOnFailure,
  testMessageWorkflowOnlyExposesScreenshotForReadyAssistantMessages,
  testScreenshotFinalizesProgressiveMarkdownBeforeCapture,
  testScreenshotFinalizesLazyMarkdownPlaceholderBeforeCapture,
  testScreenshotFinalizesActiveStreamingMarkdownBeforeCapture,
];
