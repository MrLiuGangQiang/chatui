'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const executionStatus = require('../../client/app/execution-status');
const formatting = require('../../client/app/formatting');
const contract = require('../../shared/agent-contract');

const root = path.join(__dirname, '../..');
const WAITING_ROW_HEIGHT = 36;

function testPendingStatusRendersOneEscapedAtomicLine() {
  const html = formatting.pendingFeedbackHtml('<img src=x onerror=alert(1)>');

  assert.strictEqual((html.match(/class="pending-feedback"/g) || []).length, 1);
  assert.ok(html.includes('data-live-status="true"'));
  assert.ok(html.includes('role="status"'));
  assert.ok(html.includes('aria-live="polite"'));
  assert.ok(html.includes('aria-atomic="true"'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!html.includes('data-execution-map'));
  assert.ok(!html.includes('pending-map'));
  const multiline = formatting.pendingFeedbackHtml('任务 1/2：正在生成\n任务 2/2：等待开始');
  assert.ok(multiline.includes('pending-feedback-multiline'), 'multi-task progress must opt into multiline presentation');
  assert.strictEqual((multiline.match(/class="pending-feedback-row"/g) || []).length, 2,
    'multi-task progress must render one independently aligned row per task');
  assert.strictEqual((multiline.match(/class="pending-orb"/g) || []).length, 2,
    'every task row must have its own breathing orb');
  assert.strictEqual((multiline.match(/class="pending-dots"/g) || []).length, 2,
    'every task row must have its own trailing dot animation');
  assert.ok(multiline.includes('任务 1/2：正在生成') && multiline.includes('任务 2/2：等待开始'),
    'multi-task progress must preserve both task texts independently');
}

function testImageCompletionMarkerIsStrippedFromVisibleText() {
  assert.strictEqual(formatting.stripImageCompletionMarker('[图片生成完成] 水彩风格的小猫'), '水彩风格的小猫');
  assert.strictEqual(formatting.stripImageCompletionMarker('[图片编辑完成] 加一顶帽子'), '加一顶帽子');
  assert.strictEqual(formatting.stripImageCompletionMarker('[图片修改完成] 调整光线'), '调整光线');
  assert.strictEqual(formatting.stripImageCompletionMarker('[图片生成完成]'), '');
  assert.strictEqual(formatting.stripImageCompletionMarker('普通回答 [图片生成完成] 不是开头'), '普通回答 [图片生成完成] 不是开头');
  assert.strictEqual(formatting.stripImageCompletionStatus('\u56fe\u7247\u751f\u6210\u5b8c\u6210'), '');
  assert.strictEqual(formatting.stripImageCompletionStatus('\u56fe\u7247\u4fee\u6539\u5b8c\u6210\n\u8c03\u6574\u5149\u7ebf'), '\u8c03\u6574\u5149\u7ebf');
  assert.strictEqual(formatting.stripImageCompletionStatus('\u666e\u901a\u56de\u7b54'), '\u666e\u901a\u56de\u7b54');

  const dom = new JSDOM('<body></body>');
  try {
    const stripped = formatting.stripImageCompletionMarkerFromHtml(
      '<p>[图片生成完成]</p><figure><img src="indexeddb://cat"></figure>',
      dom.window.document,
    );
    assert.ok(!stripped.includes('[图片生成完成]'));
    assert.ok(stripped.includes('<figure>'));
    assert.ok(!stripped.includes('<p></p>'), 'marker-only text wrappers must not leave a blank line');
    const bareStripped = formatting.stripImageCompletionMarkerFromHtml(
      '<p>\u56fe\u7247\u4fee\u6539\u5b8c\u6210</p><figure><img src="indexeddb://cat"></figure>',
      dom.window.document,
      { includeBare: true },
    );
    assert.ok(!bareStripped.includes('\u56fe\u7247\u4fee\u6539\u5b8c\u6210'));
    assert.ok(!bareStripped.includes('<p></p>'));
    const suffixed = formatting.stripImageCompletionMarkerFromHtml(
      '<p><strong>[图片生成完成]</strong> 水彩风格的小猫</p><figure><img src="indexeddb://cat"></figure>',
      dom.window.document,
    );
    assert.ok(suffixed.includes('水彩风格的小猫'));
    assert.ok(!suffixed.includes('<strong></strong>'), 'empty marker wrappers must be removed when a suffix follows');
  } finally {
    dom.window.close();
  }
}

function testWaitingTraceStartsExpandedWithAllDetailsVisible() {
  const html = formatting.intentReasoningHtml({
    status: 'running',
    progressText: '\u6b63\u5728\u67e5\u8be2\u672c\u5468\u5de5\u5355',
    steps: [{
      stage: 'execute_capability',
      status: 'running',
      capability: 'mcp',
      label: '\u67e5\u8be2\u5de5\u5355',
      serverName: 'AuthineX',
      toolName: 'query',
      summary: '\u6b63\u5728\u8c03\u7528\u80fd\u529b\uff1a\u67e5\u8be2\u5de5\u5355',
    }],
  }).html;
  const dom = new JSDOM('<body>' + html + '</body>');
  try {
    const details = dom.window.document.querySelector('.intent-reasoning-trace');
    assert.ok(details.classList.contains('is-minimal'));
    assert.strictEqual(details.open, true, 'waiting details must start expanded');
    assert.strictEqual(details.hasAttribute('open'), true);
    assert.ok(details.querySelector('.intent-reasoning-heading'));
    assert.strictEqual(details.querySelector('.intent-reasoning-status-dot').getAttribute('aria-hidden'), 'true');
    assert.strictEqual(details.querySelector('.intent-reasoning-progress').textContent, '1 \u6b65');
    assert.strictEqual(details.querySelector('.intent-reasoning-progress').getAttribute('aria-hidden'), null);
    assert.match(details.querySelector('.intent-reasoning-progress-text').textContent, /\u6b63\u5728\u67e5\u8be2\u672c\u5468\u5de5\u5355/);
    assert.strictEqual(details.querySelectorAll('.intent-reasoning-step-status').length, 1);
    assert.strictEqual(details.querySelectorAll('.intent-reasoning-step-detail').length, 1);

    details.open = false;
    assert.strictEqual(details.open, false, 'the expanded trace must remain collapsible');
    details.open = true;
    assert.strictEqual(details.open, true, 'the trace can be reopened without losing its content');
    assert.strictEqual(details.querySelectorAll('.intent-reasoning-step').length, 1);
  } finally {
    dom.window.close();
  }
}

function testExecutionStatusUsesOperationSpecificLatestState() {
  assert.strictEqual(executionStatus.operationStatusText('plain_chat', 'execute'), '正在等待模型生成回答');
  assert.strictEqual(executionStatus.operationStatusText('ocr', 'execute'), '正在提取图片文字');
  assert.strictEqual(executionStatus.operationStatusText('image_compare', 'execute'), '正在比较所选图片');
  assert.strictEqual(executionStatus.operationStatusText('multimodal_qa', 'execute'), '正在结合图片和文件分析');
  assert.strictEqual(executionStatus.operationStatusText('image_reference_gen', 'execute'), '正在基于参考图生成图片');
  assert.strictEqual(executionStatus.operationStatusText('edit_image', 'execute'), '正在修改图片');
  assert.strictEqual(executionStatus.executionStageText('execution_ready', { operation: 'file_qa' }), '正在准备文件内容');
  assert.strictEqual(executionStatus.executionStageText('reading_context'), '正在读取当前对话上下文');
  assert.ok(formatting.isChatStatusText('正在比较所选图片'));
  assert.ok(formatting.isChatStatusText('正在基于参考图生成图片… 已等待 12 秒'));
}

function testHumanizeStatusTextHidesInternalIdentifiers() {
  assert.strictEqual(executionStatus.humanizeStatusText('agent_prepare'), '准备上下文');
  assert.strictEqual(executionStatus.humanizeStatusText('agent_run'), '任务处理');
  const html = formatting.pendingFeedbackHtml('agent_prepare');
  assert.ok(html.includes('准备上下文'));
  assert.ok(!html.includes('agent_prepare'));
}

function testLegacyIntentStatusesAreRemovedFromExecutionStatus() {
  assert.strictEqual(executionStatus.routeStageText, undefined);
  assert.strictEqual(executionStatus.emitRouteStage, undefined);
  for (const retired of [
    'understanding', 'compiling_shape', 'collecting_resources', 'recognizing_intent',
    'validating_route', 'repairing_route', 'retrying_route_model', 'planning_multi_tasks',
    'planning_image_tasks', 'materializing_image_instruction', 'preparing_clarification',
  ]) {
    assert.strictEqual(Object.hasOwn(executionStatus.EXECUTION_STAGE_TEXT, retired), false, `${retired} must not remain in execution status`);
  }
  for (const retired of ['intent_critic', 'route_repair', 'route_intent', 'route_intent.v3', 'intent_recognition', 'intent_understanding']) {
    assert.strictEqual(Object.hasOwn(executionStatus.HUMAN_TEXT_MAP, retired), false, `${retired} must not remain in status humanization`);
  }
}

function testAgentWaitingPanelRendersOneLineTimelineRows() {
  const trace = {
    status: 'running',
    title: '正在处理你的请求',
    steps: [
      { id: 'stage-understand', stage: 'understand', status: 'completed', summary: '已完成理解' },
      {
        id: 'tool-select', stage: 'select_capability', status: 'completed', capability: 'mcp',
        label: '选择 MCP 服务', serverName: 'AuthineX 工单', toolName: 'mcp_select_server',
        summary: '已选择能力：AuthineX 工单',
      },
      {
        id: 'tool-query', stage: 'execute_capability', status: 'running', capability: 'mcp',
        label: '查询工单', serverName: 'AuthineX 工单', toolName: 'query',
        summary: '正在调用能力：查询工单',
      },
    ],
  };
  const dom = new JSDOM('<body>' + formatting.intentReasoningHtml(trace).html + '</body>');
  try {
    const document = dom.window.document;
    const header = document.querySelector('.intent-reasoning-trace > summary');
    const heading = header.querySelector('.intent-reasoning-heading');
    const statusDot = heading.querySelector('.intent-reasoning-status-dot');
    assert.ok(statusDot, 'header must render a compact process status dot');
    assert.strictEqual(statusDot.getAttribute('aria-hidden'), 'true');
    assert.strictEqual(heading.querySelector('.intent-reasoning-title').textContent, '正在调用 MCP 工具');
    assert.strictEqual(header.querySelector('.intent-reasoning-progress').textContent, '3 步');
    assert.strictEqual(header.querySelector('.intent-reasoning-progress').getAttribute('aria-hidden'), null);
    for (const obsolete of [
      '.intent-reasoning-current-detail', '.intent-reasoning-detail', '.intent-reasoning-summary',
      '.intent-reasoning-status', '.intent-reasoning-capability', '.intent-reasoning-step-head',
      '.intent-reasoning-step-body',
    ]) {
      assert.strictEqual(document.querySelector(obsolete), null, obsolete + ' must be removed');
    }

    const steps = [...document.querySelectorAll('.intent-reasoning-step')];
    assert.strictEqual(steps.length, 3);
    assert.ok(steps.every(step => step.children.length === 2));
    assert.ok(steps.every(step => step.children[0].classList.contains('intent-reasoning-marker')));
    assert.ok(steps.every(step => step.children[1].classList.contains('intent-reasoning-step-content')));

    const understanding = steps[0];
    const completedMarker = understanding.querySelector('.intent-reasoning-marker');
    assert.strictEqual(completedMarker.textContent, '✓');
    assert.ok(completedMarker.querySelector('svg.intent-reasoning-marker-icon'),
      'completed marker must draw a geometry-centered check icon instead of relying on font metrics');
    assert.strictEqual(completedMarker.querySelector('.intent-reasoning-marker-icon')?.getAttribute('viewBox'), '0 0 16 16');
    assert.strictEqual(completedMarker.querySelector('.intent-reasoning-marker-label')?.textContent, '✓');
    const understandingContent = understanding.querySelector('.intent-reasoning-step-content');
    assert.strictEqual(understandingContent.children.length, 2,
      'a stage without capability detail keeps one main line plus its aligned status/time column');
    const understandingMain = understandingContent.children[0];
    const understandingMeta = understandingContent.children[1];
    assert.ok(understandingMain.classList.contains('intent-reasoning-step-main'));
    assert.ok(understandingMeta.classList.contains('intent-reasoning-step-meta'));
    const understandingStatus = understandingMeta.querySelector('.intent-reasoning-step-status');
    assert.strictEqual(understandingMain.querySelector('.intent-reasoning-step-title').textContent, '理解需求');
    assert.strictEqual(understandingStatus.textContent, '已完成');
    assert.strictEqual(understandingMeta.querySelector('.intent-reasoning-step-duration'), null,
      'steps without timing must not fabricate a duration');
    assert.ok(understandingStatus.classList.contains('intent-reasoning-step-status'));
    assert.ok(understandingStatus.classList.contains('is-completed'));
    assert.strictEqual(understanding.querySelector('.intent-reasoning-step-detail'), null,
      'stage copy must not duplicate 理解需求/已完成理解');
    assert.strictEqual(understanding.getAttribute('aria-label'), '已完成：理解需求');

    const selection = steps[1];
    assert.strictEqual(selection.querySelector('.intent-reasoning-step-status').textContent, '已完成');
    assert.strictEqual(selection.querySelector('.intent-reasoning-step-title').textContent, '选择 MCP 服务');
    assert.strictEqual(selection.querySelector('.intent-reasoning-step-detail').textContent,
      'MCP · AuthineX 工单 · 工具：mcp_select_server');

    const current = steps[2];
    assert.ok(current.classList.contains('is-current'));
    assert.strictEqual(current.dataset.status, 'running');
    assert.strictEqual(current.dataset.capability, 'mcp');
    assert.ok(current.querySelector('.intent-reasoning-marker').classList.contains('is-running'));
    assert.ok(current.querySelector('.intent-reasoning-pulse'));
    assert.strictEqual(current.querySelector('.intent-reasoning-step-status').textContent, '进行中');
    assert.ok(current.querySelector('.intent-reasoning-step-status').classList.contains('is-running'));
    assert.strictEqual(current.querySelector('.intent-reasoning-step-title').textContent, '查询工单');
    assert.strictEqual(current.querySelector('.intent-reasoning-step-detail').textContent,
      'MCP · AuthineX 工单 · 工具：query');
    assert.strictEqual(current.querySelector('.intent-reasoning-step-detail').getAttribute('title'),
      'MCP · AuthineX 工单 · 工具：query');
    assert.strictEqual(current.getAttribute('aria-label'),
      '进行中：查询工单，MCP · AuthineX 工单 · 工具：query');
    assert.strictEqual((current.textContent.match(/AuthineX 工单/g) || []).length, 1);
    assert.strictEqual((current.textContent.match(/查询工单/g) || []).length, 1);
    assert.strictEqual((current.textContent.match(/query/g) || []).length, 1);
    assert.ok(!current.textContent.includes('正在调用能力'));
    assert.ok(!current.textContent.includes('MCP：'));

    const variants = [
      [{ stage: 'execute_capability', status: 'running', capability: 'web_search', label: '联网搜索', toolName: 'web_search', summary: '正在联网搜索' }, '联网搜索', '工具：web_search'],
      [{ stage: 'execute_capability', status: 'running', capability: 'image', label: '生成图片', toolName: 'image_generate', summary: '正在调用能力：生成图片' }, '生成图片', '图片 · 工具：image_generate'],
      [{ stage: 'execute_capability', status: 'running', capability: 'image', label: '编辑图片', toolName: 'image_edit', summary: '正在调用能力：编辑图片' }, '编辑图片', '图片 · 工具：image_edit'],
    ];
    for (const [step, expectedTitle, expectedDetail] of variants) {
      const variant = new JSDOM('<body>' + formatting.intentReasoningHtml({ status: 'running', steps: [step] }).html + '</body>');
      try {
        const row = variant.window.document.querySelector('.intent-reasoning-step');
        assert.strictEqual(row.children.length, 2);
        assert.strictEqual(row.querySelector('.intent-reasoning-step-status').textContent, '进行中');
        assert.strictEqual(row.querySelector('.intent-reasoning-step-title').textContent, expectedTitle);
        assert.strictEqual(row.querySelector('.intent-reasoning-step-detail').textContent, expectedDetail);
      } finally {
        variant.window.close();
      }
    }

    const failedDom = new JSDOM('<body>' + formatting.intentReasoningHtml({
      status: 'failed',
      steps: [{
        stage: 'execute_capability',
        status: 'failed',
        capability: 'mcp',
        label: '删除记录',
        serverName: 'CRM',
        toolName: 'delete_record',
        summary: '能力调用失败，已交回模型处理',
      }],
    }).html + '</body>');
    try {
      const failed = failedDom.window.document.querySelector('.intent-reasoning-step');
      assert.ok(failed.classList.contains('is-failed'));
      const failedMarker = failed.querySelector('.intent-reasoning-marker');
      assert.strictEqual(failedMarker.textContent, '✕');
      assert.ok(failedMarker.querySelector('svg.intent-reasoning-marker-icon'),
        'failed marker must draw a geometry-centered cross icon');
      assert.strictEqual(failedMarker.querySelector('.intent-reasoning-marker-label')?.textContent, '✕');
      assert.strictEqual(failed.querySelector('.intent-reasoning-step-status').textContent, '未完成');
      assert.ok(failed.querySelector('.intent-reasoning-step-status').classList.contains('is-failed'));
      const failedDetail = failed.querySelector('.intent-reasoning-step-detail');
      assert.strictEqual(
        failedDetail.textContent,
        '能力调用失败，已交回模型处理 · MCP · CRM · 工具：delete_record',
        'failed tool rows must show the failure explanation ahead of tool metadata',
      );
      assert.strictEqual(
        failedDetail.getAttribute('title'),
        '能力调用失败，已交回模型处理 · MCP · CRM · 工具：delete_record',
      );
      assert.strictEqual(
        failed.getAttribute('aria-label'),
        '未完成：删除记录，能力调用失败，已交回模型处理 · MCP · CRM · 工具：delete_record',
      );
    } finally {
      failedDom.window.close();
    }

    const fallback = new JSDOM('<body>' + formatting.intentReasoningHtml({
      status: 'running', steps: [{ stage: 'execute_capability', status: 'running', summary: '正在调用能力：查询订单' }],
    }).html + '</body>');
    try {
      assert.strictEqual(fallback.window.document.querySelector('.intent-reasoning-step-title').textContent, '调用能力');
      assert.strictEqual(fallback.window.document.querySelector('.intent-reasoning-step-detail').textContent, '查询订单');
    } finally {
      fallback.window.close();
    }

    assert.match(formatting.intentReasoningHtml({ status: 'ready', steps: [] }).html, /已完成处理/);
    assert.match(formatting.intentReasoningHtml({ status: 'failed', steps: [] }).html, /处理未完成/);
    assert.match(formatting.intentReasoningHtml({ status: 'cancelled', steps: [] }).html, /任务已停止/);
  } finally {
    dom.window.close();
  }
}

function testAgentWaitingPanelScrollsAfterFiveRows() {
  const makeSteps = count => Array.from({ length: count }, (_, index) => ({
    id: 'step-' + index,
    stage: index === count - 1 ? 'execute_capability' : 'understand',
    status: index === count - 1 ? 'running' : 'completed',
    capability: index === count - 1 ? 'mcp' : '',
    serverName: index === count - 1 ? '知识库' : '',
    label: index === count - 1 ? '检索文档' : '',
    toolName: index === count - 1 ? 'search_docs' : '',
    summary: index === count - 1 ? '正在调用能力：检索文档' : '已完成理解',
  }));
  const fiveDom = new JSDOM('<body>' + formatting.intentReasoningHtml({ status: 'running', steps: makeSteps(5) }).html + '</body>');
  const fiveSteps = fiveDom.window.document.querySelector('.intent-reasoning-steps');
  assert.strictEqual(fiveSteps.classList.contains('is-scrollable'), false);
  assert.strictEqual(fiveSteps.hasAttribute('tabindex'), false);
  assert.strictEqual(fiveDom.window.document.querySelectorAll('.intent-reasoning-step').length, 5);
  fiveDom.window.close();

  const sixDom = new JSDOM('<body>' + formatting.intentReasoningHtml({ status: 'running', steps: makeSteps(6) }).html + '</body>');
  try {
    const document = sixDom.window.document;
    const trace = document.querySelector('.intent-reasoning-trace');
    const steps = document.querySelector('.intent-reasoning-steps');
    assert.strictEqual(trace.getAttribute('data-step-count'), '6');
    assert.strictEqual(steps.classList.contains('is-scrollable'), true);
    assert.strictEqual(steps.getAttribute('tabindex'), '0');
    assert.match(steps.getAttribute('aria-label'), /共 6 项/);
    assert.match(steps.getAttribute('aria-label'), /超过 5 项可滚动查看/);
    assert.strictEqual(document.querySelectorAll('.intent-reasoning-step').length, 6);
  } finally {
    sixDom.window.close();
  }

  const css = fs.readFileSync(path.join(root, 'styles/calm-theme.css'), 'utf8')
    .replace(/\s*:\s*/g, ':')
    .replace(/\s*\{\s*/g, '{')
    .replace(/\s*;\s*/g, ';');
  const stepsRule = css.match(/\.intent-reasoning-steps\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(stepsRule, /max-height:\s*calc\(var\(--intent-reasoning-row-height\) \* 5 \+ 12px\)/);
  assert.match(stepsRule, /position:\s*relative/);
  assert.match(stepsRule, /overflow-y:\s*auto/);
  assert.match(stepsRule, /scrollbar-gutter:\s*stable/);
  assert.match(stepsRule, /padding:\s*6px 14px/);
  assert.match(css, /\.intent-reasoning-steps\.is-scrollable\{\s*overflow-y:\s*scroll;\s*\}/);
  assert.match(css, /--intent-reasoning-row-height:40px/);
  assert.match(css, /--intent-reasoning-current-bg:\s*color-mix\(in srgb, var\(--intent-reasoning-accent\) 3%, transparent\)/);
  assert.match(css, /\.intent-reasoning-step\s*\{[^}]*min-height:\s*var\(--intent-reasoning-row-height\)/);
  assert.match(css, /\.intent-reasoning-step\s*\{[^}]*padding:\s*4px 8px\s*!important/);
  assert.match(css, /\.intent-reasoning-step\.is-current\{\s*background:var\(--intent-reasoning-current-bg\);\}/);
  assert.ok(!/\.intent-reasoning-step\.is-current\{[^}]*box-shadow:inset/.test(css), 'the current row must not add a decorative accent bar');
  assert.ok(!css.includes('.intent-reasoning-step.is-failed.is-current'),
    'the current row must stay neutral instead of showing a colored background');
  assert.ok(!/\.intent-reasoning-trace\s*\{[^}]*border-radius:999px/.test(css), 'the process card must not regress to a capsule treatment');
  assert.ok(!/\.intent-reasoning-trace\s*>\s*summary\s*\{[^}]*border-radius:999px/.test(css), 'the process header must not regress to a capsule treatment');
  assert.ok(!css.includes('.intent-reasoning-status.is-running'));
  assert.ok(!css.includes('.intent-reasoning-capability'));
  assert.ok(!css.includes('.intent-reasoning-current-detail'));
  assert.ok(!css.includes('.intent-reasoning-step-head'));
  assert.ok(!css.includes('.intent-reasoning-step-body'));

  const stepRule = css.match(/\.intent-reasoning-step\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(stepRule, /display:grid\s*!important/);
  assert.match(stepRule, /grid-template-columns:20px minmax\(0,\s*1fr\)\s*!important/);
  assert.match(stepRule, /align-items:center\s*!important/);
  assert.match(stepRule, /column-gap:10px\s*!important/);
  assert.match(css, /\.intent-reasoning-step::before\{[^}]*top:0[^}]*bottom:0[^}]*left:var\(--intent-reasoning-rail-x\)[^}]*transform:translateX\(-50%\)[^}]*repeating-linear-gradient/);
  assert.match(css, /\.intent-reasoning-step:first-child::before\{\s*top:50%/);
  assert.match(css, /\.intent-reasoning-step:last-child::before\{\s*bottom:50%/);
  assert.match(css, /\.intent-reasoning-step:only-child::before\{\s*display:none/);
  const stepProgressRule = css.match(/\.intent-reasoning-step-progress\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(stepProgressRule, /grid-column:1 \/ -1/);
  assert.match(stepProgressRule, /margin:1px 0 0/);
  assert.match(stepProgressRule, /padding:0/);
  assert.match(css, /\.intent-reasoning-step\.has-progress\{--intent-reasoning-marker-center:14px;align-items:start !important;\}/);
  assert.match(css, /\.intent-reasoning-step\.has-progress \.intent-reasoning-step-content\{row-gap:2px;\}/);
  assert.match(css, /\.intent-reasoning-step\.has-progress:first-child::before\{top:var\(--intent-reasoning-marker-center\);\}/,
    'an expanded first row must start its rail at the marker, not the row midpoint');
  assert.match(css, /\.intent-reasoning-step\.has-progress:last-child::before\{bottom:calc\(100% - var\(--intent-reasoning-marker-center\)\);\}/,
    'an expanded last row must end its rail at the marker, not the row midpoint');
  assert.match(css, /\.intent-reasoning-marker\{[^}]*justify-self:center/);
  assert.ok(!css.includes('@media (max-width:420px){.intent-reasoning-step-status,'),
    'phone rules must keep step status and detail visible');

  const contentRule = css.match(/\.intent-reasoning-step-content\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(contentRule, /display:grid\s*!important/);
  assert.match(contentRule, /grid-template-columns:minmax\(0, 1fr\) auto/);
  const mainRule = css.match(/\.intent-reasoning-step-main\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(mainRule, /display:flex/);
  assert.match(mainRule, /flex-wrap:wrap/);
  assert.match(css, /\.intent-reasoning-step-status\.is-completed\{/);
  assert.match(css, /\.intent-reasoning-step-status\.is-running\{/);
  assert.match(css, /\.intent-reasoning-step-status\.is-failed\{/);
  assert.match(css, /\.intent-reasoning-step-status\.is-pending\{/);
  assert.ok(!css.includes('.intent-reasoning-step-divider{'), 'status pills must not bring back separator chrome');
  const titleRule = css.match(/\.intent-reasoning-step-title\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(titleRule, /font-size:13px/);
  assert.match(titleRule, /white-space:normal/);
  assert.match(titleRule, /overflow-wrap:anywhere/);
  assert.doesNotMatch(titleRule, /text-overflow:ellipsis/);
  const detailRule = css.match(/\.intent-reasoning-step-detail\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(detailRule, /font-size:12px/);
  assert.match(detailRule, /text-align:left/);
  assert.match(detailRule, /white-space:normal/);
  assert.match(detailRule, /overflow-wrap:anywhere/);
  assert.doesNotMatch(detailRule, /text-overflow:ellipsis/);
  const markerRule = css.match(/\.intent-reasoning-marker\{([^}]*)\}/)?.[1] || '';
  assert.match(markerRule, /display:inline-flex/);
  assert.match(markerRule, /width:20px\s*!important/);
  assert.match(markerRule, /height:20px/);
  assert.match(markerRule, /border-radius:50%/);
  assert.match(markerRule, /background:var\(--intent-reasoning-success\)/);
  assert.match(markerRule, /line-height:0/);
  const markerIconRule = css.match(/\.intent-reasoning-marker-icon\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(markerIconRule, /display:block/);
  assert.match(markerIconRule, /width:12px/);
  assert.match(markerIconRule, /height:12px/);
  assert.match(markerIconRule, /fill:none/);
  assert.match(markerIconRule, /stroke:currentColor/);
  const markerLabelRule = css.match(/\.intent-reasoning-marker-label\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(markerLabelRule, /position:absolute/);
  assert.match(markerLabelRule, /clip-path:inset\(50%\)/);

}

function createAutoScrollDom(markup) {
  const dom = new JSDOM(markup);
  const proto = dom.window.HTMLElement.prototype;
  Object.defineProperty(proto, 'scrollHeight', {
    configurable: true,
    get() {
      if (!this.classList?.contains('intent-reasoning-steps')) return 0;
      if (!this.classList.contains('is-scrollable')) return 100;
      return this.children.length * WAITING_ROW_HEIGHT;
    },
  });
  Object.defineProperty(proto, 'clientHeight', {
    configurable: true,
    get() { return this.classList?.contains('intent-reasoning-steps') ? WAITING_ROW_HEIGHT * 5 + 12 : 0; },
  });
  Object.defineProperty(proto, 'offsetTop', {
    configurable: true,
    get() {
      const step = this.closest?.('.intent-reasoning-step');
      if (!step?.parentNode) return 0;
      return Math.max(0, [...step.parentNode.children].indexOf(step)) * WAITING_ROW_HEIGHT;
    },
  });
  Object.defineProperty(proto, 'offsetHeight', {
    configurable: true,
    get() { return this.classList?.contains('intent-reasoning-step') ? WAITING_ROW_HEIGHT : 0; },
  });
  return dom;
}

function testAgentWaitingPanelScrollsToCurrentStepOnAttach() {
  const dom = createAutoScrollDom('<body><div class="message"><details class="intent-reasoning-trace" open><div class="intent-reasoning-steps"></div></details></div></body>');
  try {
    const steps = Array.from({ length: 7 }, (_, index) => ({
      id: 'auto-step-' + index,
      stage: index === 6 ? 'execute_capability' : 'understand',
      status: index === 6 ? 'running' : 'completed',
      capability: index === 6 ? 'mcp' : '',
      serverName: index === 6 ? 'AuthineX 工单' : '',
      label: index === 6 ? '查询工单' : '',
      toolName: index === 6 ? 'query' : '',
      summary: index === 6 ? '正在调用能力：查询工单' : '已完成理解',
    }));
    const message = dom.window.document.querySelector('.message');
    assert.strictEqual(formatting.attachIntentReasoningTrace(message, { status: 'running', steps }), true);
    const list = dom.window.document.querySelector('.intent-reasoning-steps');
    assert.strictEqual(list.classList.contains('is-scrollable'), true);
    assert.ok(list.scrollTop > 0, 'reattaching a long trace must reveal the current step');
    assert.ok(list.scrollTop + list.clientHeight >= 6 * WAITING_ROW_HEIGHT + WAITING_ROW_HEIGHT,
      'the current step must be inside the visible viewport');
    const current = list.querySelector('.intent-reasoning-step.is-current');
    assert.strictEqual(current.querySelector('.intent-reasoning-step-status').textContent, '进行中');
    assert.strictEqual(current.querySelector('.intent-reasoning-step-title').textContent, '查询工单');
    assert.strictEqual(current.querySelector('.intent-reasoning-step-detail').textContent,
      'MCP · AuthineX 工单 · 工具：query');
  } finally {
    dom.window.close();
  }
}

function testAgentWaitingPanelAutoScrollSkipsShortLists() {
  const dom = createAutoScrollDom('<body>' + formatting.intentReasoningHtml({
    status: 'running',
    steps: [
      { stage: 'prepare', status: 'completed', summary: '准备上下文' },
      { stage: 'understand', status: 'running', summary: '理解需求' },
    ],
  }).html + '</body>');
  try {
    const list = dom.window.document.querySelector('.intent-reasoning-steps');
    list.scrollTop = 12;
    assert.strictEqual(formatting.scrollIntentReasoningToCurrent(dom.window.document), false);
    assert.strictEqual(list.scrollTop, 12, 'a short list must not be programmatically scrolled');
  } finally {
    dom.window.close();
  }
}

function testAgentWaitingPanelEscapesMcpIdentityAndToolText() {
  const trace = {
    status: 'running',
    steps: [{
      stage: 'execute_capability',
      status: 'running',
      capability: 'mcp',
      label: '<b>查询&工单</b>',
      serverName: '<img src=x onerror=alert(1)>',
      toolName: '<script>alert(2)</script>',
      summary: '<i>正在调用</i>',
    }],
  };
  const dom = new JSDOM('<body>' + formatting.intentReasoningHtml(trace).html + '</body>');
  try {
    const document = dom.window.document;
    assert.strictEqual(document.querySelector('img'), null);
    assert.strictEqual(document.querySelector('script'), null);
    assert.strictEqual(document.querySelector('b'), null);
    assert.strictEqual(document.querySelector('i'), null);
    assert.strictEqual(document.querySelector('.intent-reasoning-step-status').textContent, '进行中');
    assert.strictEqual(document.querySelector('.intent-reasoning-step-title').textContent, '<b>查询&工单</b>');
    assert.strictEqual(document.querySelector('.intent-reasoning-step-detail').textContent,
      'MCP · <img src=x onerror=alert(1)> · 工具：<script>alert(2)</script>');
    assert.strictEqual(document.querySelector('.intent-reasoning-summary'), null);
    assert.strictEqual(document.querySelector('.intent-reasoning-detail'), null);
  } finally {
    dom.window.close();
  }
}

function testWaitingPreviewsRenderSafeMarkdownForPlansAndSearchResults() {
  const result = [
    '### 排名', '', '| 国家 | 名次 |', '|:---|---:|', '| 甲 | **1** |', '| 乙 | 2 |', '',
    '> [来源](https://example.com/data)', '', '```js', 'const x = 1;', '```', '',
    '<img src=x onerror=alert(1)>', '![远程图片](https://example.com/a.png)',
    '[不安全](javascript:alert(1))', '<script>alert(1)</script>',
  ].join('\n');
  const trace = {
    status: 'running', progressText: '**准备**\n\n- `核对`\n- 整理',
    steps: [
      { id: 'understand', stage: 'understand', status: 'completed' },
      { id: 's', stage: 'execute_capability', capability: 'web_search', status: 'completed',
        liveReasoning: '核对*来源*', liveText: result, liveSourceCount: 2 },
    ],
  };
  const dom = new JSDOM('<body>' + formatting.intentReasoningHtml(trace).html + '</body>');
  try {
    const { document } = dom.window;
    const plan = document.querySelector('[data-intent-progress-text]');
    const output = document.querySelector('[data-live-field=text] .intent-reasoning-live-text');
    assert.strictEqual(plan.querySelector('strong')?.textContent, '准备');
    assert.strictEqual(plan.querySelector('li code')?.textContent, '核对');
    assert.strictEqual(document.querySelector('[data-live-field=reasoning] em')?.textContent, '来源');
    assert.strictEqual(output.querySelector('h3')?.textContent, '排名');
    assert.strictEqual(output.querySelectorAll('table tbody tr').length, 2);
    assert.strictEqual(output.querySelector('td.md-align-right strong')?.textContent, '1');
    assert.strictEqual(output.querySelector('pre code')?.textContent.trim(), 'const x = 1;');
    assert.strictEqual(output.querySelector('blockquote a')?.getAttribute('href'), 'https://example.com/data');
    assert.strictEqual(output.querySelector('script, img, [onerror], [href^=javascript]'), null);
    Object.defineProperties(output, { clientHeight: { value: 36 }, scrollHeight: { value: 200 } });
    formatting.scrollIntentReasoningToCurrent(document);
    const table = output.querySelector('table');
    const link = output.querySelector('a');
    link.addEventListener('click', event => event.preventDefault());
    link.click();
    assert.strictEqual(output.nextElementSibling.getAttribute('aria-expanded'), 'false', 'a source link must not toggle the panel');
    output.nextElementSibling.click();
    assert.strictEqual(output.querySelector('table'), table, 'expansion must reuse the formatted content');
    assert.strictEqual(output.scrollTop, 200);
    assert.strictEqual(trace.steps[1].liveText, result);
  } finally {
    dom.window.close();
  }
}

function testWaitingNarrationFollowsLatestLinesAndExpandsOnlyOnOverflow() {
  const dom = new JSDOM('<body><div class=agent-live-trace></div></body>');
  try {
    const { document } = dom.window;
    const host = document.querySelector('.agent-live-trace');
    function render(text, height) {
      host.innerHTML = formatting.intentReasoningHtml({
        status: 'running', progressText: text,
        steps: [{ stage: 'understand', status: 'running', summary: '理解需求' }],
      }, { variant: 'tool' }).html;
      const row = host.querySelector('.intent-reasoning-step-progress');
      const button = row.querySelector('button');
      const preview = row.querySelector('[data-intent-progress-text]');
      Object.defineProperties(preview, {
        clientHeight: { get() { return row.classList.contains('is-expanded') ? 180 : 36; } },
        scrollHeight: { value: height, writable: true },
      });
      formatting.scrollIntentReasoningToCurrent(host);
      return { button, preview };
    }
    const { button, preview } = render('两行以内', 36);
    assert.ok(button?.hidden, 'short text should not offer an expand action');
    preview.click();
    assert.strictEqual(document.querySelector('dialog'), null);

    const plan = '横版构图\n中文文案\n\n<img src=x onerror=alert(1)>\n\n';
    formatting.updateTracePreviewText(preview, plan);
    preview.scrollHeight = 54;
    formatting.scrollIntentReasoningToCurrent(host);
    assert.strictEqual(preview.scrollTop, 54, 'the compact view must follow the newest line');
    assert.strictEqual(preview.textContent, '横版构图\n中文文案\n<img src=x onerror=alert(1)>',
      'blank paragraphs must not push the last two lines out of the compact preview');
    assert.ok(!button.hidden);
    assert.strictEqual(button.textContent, '展开');
    assert.strictEqual(button.getAttribute('aria-expanded'), 'false');
    preview.click();
    assert.strictEqual(document.querySelector('dialog'), null, 'reading the plan must not cover the conversation');
    assert.strictEqual(button.getAttribute('aria-expanded'), 'true');
    assert.strictEqual(button.textContent, '收起');
    assert.strictEqual(preview.querySelectorAll('p').length, 2, 'inline reading preserves the paragraph structure');
    assert.strictEqual(preview.querySelectorAll('br').length, 1, 'line breaks inside a paragraph remain visible');
    assert.strictEqual(preview.scrollTop, 0);
    assert.strictEqual(host.querySelector('img'), null);
    const updated = render(plan + '\n现在生成：', 72);
    assert.strictEqual(updated.button.getAttribute('aria-expanded'), 'true', 'a step change must not collapse the plan');
    assert.strictEqual(updated.preview.querySelector('p:last-child')?.textContent, '现在生成：');
    updated.button.focus();
    updated.button.click();
    assert.strictEqual(updated.button.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(updated.preview.scrollTop, 72);
    assert.strictEqual(document.activeElement, updated.button);
    formatting.updateTracePreviewText(updated.preview, '一行很长的文字也可能因为窗口宽度不足而折行');
    formatting.scrollIntentReasoningToCurrent(host);
    assert.ok(!updated.button.hidden, 'wrapped lines must be measured using the displayed height');
    updated.preview.scrollHeight = 36;
    formatting.scrollIntentReasoningToCurrent(host);
    assert.ok(updated.button.hidden, 'a wider layout may fit all of the text again');
  } finally {
    dom.window.close();
  }
}

function testSearchAndNarrationFollowTheLatestLinesIndependentlyAfterRestore() {
  const dom = new JSDOM('<body><div class=agent-live-trace></div></body>');
  try {
    const host = dom.window.document.querySelector('.agent-live-trace');
    const search = { stage: 'execute_capability', capability: 'web_search', status: 'completed', toolName: 'search_web' };
    const trace = {
      status: 'running', progressText: '说明一\n说明二\n说明三',
      steps: [
        { stage: 'understand', status: 'completed' },
        { ...search, id: 'a', liveText: '结果一\n结果二\n结果三' },
        { ...search, id: 'b', liveText: '另一条搜索结果', status: 'running' },
      ],
    };
    const restore = () => {
      host.innerHTML = formatting.intentReasoningHtml(trace, { variant: 'tool' }).html;
      const bodies = [...host.querySelectorAll('[data-intent-progress-text], [data-live-field=text] .intent-reasoning-live-text')];
      for (const body of bodies) Object.defineProperties(body, {
        clientHeight: { value: 36 }, scrollHeight: { value: 126 },
      });
      formatting.scrollIntentReasoningToCurrent(host);
      return bodies;
    };
    const initial = restore();
    assert.deepStrictEqual(initial.map(body => body.scrollTop), [126, 126, 126]);
    initial[1].click();
    initial[1].scrollTop = 13;
    initial[1].dispatchEvent(new dom.window.Event('scroll'));
    trace.steps[2].status = 'completed';
    const restored = restore();
    assert.deepStrictEqual(restored.map(body => body.scrollTop), [126, 13, 126]);
    assert.deepStrictEqual(restored.map(body => body.nextElementSibling.textContent), ['展开', '收起', '展开']);
  } finally {
    dom.window.close();
  }
}

function testWaitingNarrationNestsUnderUnderstandStep() {
  const narration = '我会生成 20 张各不相同、彼此独立的龙形象图片。这需要分两批生成，每批 10 张。';
  const nestedDom = new JSDOM('<body>' + formatting.intentReasoningHtml({
    status: 'running',
    progressText: narration,
    steps: [
      { id: 'stage-prepare', stage: 'prepare', status: 'completed', summary: '准备上下文' },
      { id: 'stage-understand', stage: 'understand', status: 'completed', summary: '已完成理解' },
      {
        stage: 'execute_capability',
        status: 'running',
        capability: 'image',
        label: '生成图片（本次 2 张）',
        summary: '正在生成 2 张图片',
      },
    ],
  }, { headerTitle: '正在生成图片(0/2)' }).html + '</body>');
  try {
    const document = nestedDom.window.document;
    const trace = document.querySelector('.intent-reasoning-trace');
    const rows = [...document.querySelectorAll('.intent-reasoning-step')];
    const progressText = document.querySelector('.intent-reasoning-progress-text');
    const understandRow = rows.find(row => row.querySelector('.intent-reasoning-step-title')?.textContent === '理解需求');
    assert.deepStrictEqual(
      rows.map(row => row.querySelector('.intent-reasoning-step-title').textContent),
      ['准备上下文', '理解需求', '生成图片（本次 2 张）'],
      'moving narration into the row must not change the timeline rows or their order',
    );
    assert.ok(understandRow, 'the understand row must remain rendered');
    assert.ok(understandRow.classList.contains('has-progress'), 'the understand row must own the narration');
    assert.strictEqual(progressText.parentElement, understandRow.querySelector('.intent-reasoning-step-content'),
      'narration must sit inside the understand step content column');
    assert.ok(progressText.classList.contains('intent-reasoning-step-progress'));
    assert.ok(progressText.previousElementSibling?.classList.contains('intent-reasoning-step-meta'),
      'narration must render below the understand step header row');
    assert.strictEqual(
      [...trace.children].some(child => child.classList.contains('intent-reasoning-progress-text')),
      false,
      'narration must not float between the summary and the timeline',
    );
    assert.strictEqual(trace.querySelector('.intent-reasoning-title').textContent, '正在生成图片(0/2)',
      'the header keeps the generation quota while narration moves into the row');
    assert.strictEqual(progressText.textContent, narration);
  } finally {
    nestedDom.window.close();
  }

  const fallbackDom = new JSDOM('<body>' + formatting.intentReasoningHtml({
    status: 'running',
    progressText: '正在查询本周工单',
    steps: [{
      stage: 'execute_capability',
      status: 'running',
      capability: 'mcp',
      label: '查询工单',
      summary: '正在调用能力：查询工单',
    }],
  }).html + '</body>');
  try {
    const document = fallbackDom.window.document;
    assert.ok(document.querySelector('.intent-reasoning-trace > .intent-reasoning-progress-text'),
      'traces without an understand row keep the legacy narration slot');
    assert.strictEqual(document.querySelector('.intent-reasoning-step.has-progress'), null);
  } finally {
    fallbackDom.window.close();
  }
}

function testAgentWaitingStatusesAreClassifiedAsStatusCopy() {
  for (const status of [
    '正在选择 MCP 服务',
    '正在调用 MCP 工具',
    '正在联网搜索',
    '正在整理回答',
    '正在整理结果',
    '正在处理下一步',
    '已完成处理',
    '处理未完成',
    '任务已停止',
  ]) {
    assert.strictEqual(formatting.isChatStatusText(status), true, status + ' must remain a status projection');
  }
  assert.strictEqual(formatting.isChatStatusText('这是一段关于正在调用 MCP 工具的回答'), false,
    'real assistant content must never be classified as waiting status');
}

function testAgentTraceDoesNotDependOnLegacyIntentWorkflow() {
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const submitWorkflow = fs.readFileSync(path.join(root, 'client/app/submit-workflow.js'), 'utf8');
  const formattingSource = fs.readFileSync(path.join(root, 'client/app/formatting.js'), 'utf8');
  assert.ok(formattingSource.includes('intentReasoningHtml'), 'Agent waiting trace keeps its DOM/CSS surface');
  assert.ok(submitWorkflow.includes('executionStatus.executionStageText?.("reading_context")'));
  assert.ok(!app.includes('route-intent-workflow.js'));
  assert.ok(!submitWorkflow.includes('getEffectiveRoute'));
}

function testWebSearchLiveOutputStaysInsideItsTimelineStep() {
  const passwordLike = '<script>alert(1)</script>';
  const html = formatting.intentReasoningHtml({
    status: 'running',
    steps: [
      { id: 'stage-understand', stage: 'understand', status: 'completed', summary: '已完成理解' },
      {
        id: 'tool-search',
        stage: 'execute_capability',
        status: 'running',
        capability: 'web_search',
        label: '联网搜索',
        toolName: 'search_web',
        summary: '正在调用能力：联网搜索',
        liveReasoning: `先核对 ${passwordLike}`,
        liveText: `实时结果\n${passwordLike}`,
        liveSourceCount: 2,
      },
    ],
  }).html;
  assert.ok(!html.includes(passwordLike), 'live search text must be escaped before entering HTML');
  const dom = new JSDOM('<body>' + html + '</body>');
  try {
    const rows = [...dom.window.document.querySelectorAll('.intent-reasoning-step')];
    assert.strictEqual(rows.length, 2, 'live search output must not add or reorder timeline rows');
    assert.ok(dom.window.document.querySelector('.intent-reasoning-steps').classList.contains('has-live-output'),
      'the timeline must expand when a live output row is present');
    const searchRow = rows[1];
    assert.ok(searchRow.classList.contains('has-live'), 'a streaming search row must keep its marker aligned with expanded content');
    const live = searchRow.querySelector('.intent-reasoning-step-live');
    assert.ok(live, 'live search output must be owned by the web search step');
    assert.strictEqual(live.querySelector('[data-live-field="reasoning"] .intent-reasoning-live-text').textContent, `先核对 ${passwordLike}`);
    assert.strictEqual(live.querySelector('[data-live-field="text"] .intent-reasoning-live-text').textContent, `实时结果\n${passwordLike}`);
    assert.match(live.querySelector('.intent-reasoning-live-sources').textContent, /2 个来源/);
    assert.strictEqual(dom.window.document.querySelector('.intent-reasoning-progress-text'), null,
      'search live output must not reuse the understanding narration slot');
  } finally {
    dom.window.close();
  }

  const css = fs.readFileSync(path.join(root, 'styles/calm-theme.css'), 'utf8')
    .replace(/\s*:\s*/g, ':')
    .replace(/\s*\{\s*/g, '{')
    .replace(/\s*;\s*/g, ';');
  assert.match(css, /\.intent-reasoning-step\.has-live\{[^}]*align-items:start !important/);
  assert.match(css, /\.intent-reasoning-step-live\{[^}]*grid-column:1 \/ -1/);
  assert.match(css, /\.intent-reasoning-step\.has-live:first-child::before\{[^}]*top:var\(--intent-reasoning-marker-center\)/);
  assert.match(css, /\.intent-reasoning-step\.has-live:last-child::before\{[^}]*bottom:calc\(100% - var\(--intent-reasoning-marker-center\)\)/);
}

function testWaitingImageLimitPromptStaysInUnderstandStep() {
  const guidance = '单条消息最多生成 16 张，我先按 16 张处理。';
  const html = formatting.intentReasoningHtml({
    status: 'running',
    progressText: guidance,
    steps: [
      { id: 'stage-prepare', stage: 'prepare', status: 'completed', summary: '准备上下文' },
      { id: 'stage-understand', stage: 'understand', status: 'completed', summary: '已完成理解' },
      {
        id: 'tool-image',
        stage: 'execute_capability',
        status: 'running',
        capability: 'image',
        label: '生成图片（本次 4 张）',
        summary: '正在生成 4 张图片',
        toolName: 'image_generate',
        requestedCount: 4,
        requestedTotal: 16,
        taskLimit: 16,
      },
    ],
  }, { headerTitle: '正在生成图片(0/16)' }).html;
  const dom = new JSDOM('<body>' + html + '</body>');
  try {
    const rows = [...dom.window.document.querySelectorAll('.intent-reasoning-step')];
    assert.strictEqual(rows.length, 3, 'the image cap guidance must not add a separate timeline row');
    const guidanceNode = rows[1].querySelector('.intent-reasoning-step-progress');
    assert.ok(guidanceNode, 'the cap guidance must stay inside the understand step');
    assert.strictEqual(guidanceNode.textContent, guidance);
    const detail = rows[2].querySelector('.intent-reasoning-step-detail');
    assert.ok(detail, 'the current image step must keep its normal detail line');
    assert.match(detail.textContent, /工具：image_generate/);
    assert.doesNotMatch(detail.textContent, /单次上限只能\s*16\s*张/,
      'the image step must not repeat the cap already shown under understanding');
    assert.strictEqual(dom.window.document.querySelector('.intent-reasoning-title').textContent, '正在生成图片(0/16)');
  } finally {
    dom.window.close();
  }
}

function testWaitingTraceDisplaysPerStepDuration() {
  const trace = {
    status: 'running',
    steps: [
      {
        id: 'stage-prepare',
        stage: 'prepare',
        status: 'completed',
        summary: '准备上下文',
        startedAt: 1000,
        durationMs: 1200,
      },
      {
        id: 'stage-understand',
        stage: 'understand',
        status: 'running',
        summary: '理解需求',
        startedAt: 9000,
      },
      {
        id: 'stage-failed',
        stage: 'compose',
        status: 'failed',
        summary: '能力调用失败',
        startedAt: 9500,
        durationMs: 250,
      },
      {
        id: 'stage-legacy',
        stage: 'compose',
        status: 'completed',
        summary: '旧步骤',
      },
    ],
  };
  const rendered = formatting.intentReasoningHtml(trace, { now: 10500 });
  const dom = new JSDOM('<body>' + rendered.html + '</body>');
  try {
    const document = dom.window.document;
    const rows = [...document.querySelectorAll('.intent-reasoning-step')];
    assert.strictEqual(rows.length, 4);
    const totalDuration = document.querySelector('.intent-reasoning-total-duration');
    assert.ok(totalDuration, 'the waiting summary must show total elapsed time');
    assert.ok(totalDuration.closest('summary'), 'total elapsed time must live in the summary row');
    assert.ok(totalDuration.previousElementSibling.classList.contains('intent-reasoning-progress'),
      'total elapsed time must sit next to the step count');
    assert.strictEqual(totalDuration.textContent, '9.5s');
    assert.strictEqual(totalDuration.dataset.traceTotalStartedAt, '1000');
    assert.strictEqual(totalDuration.dataset.traceTotalEndedAt, undefined);
    assert.deepStrictEqual(
      rows.map(row => row.querySelector('.intent-reasoning-step-duration')?.textContent || ''),
      ['1.2s', '1.5s', '250ms', ''],
      'each measured step must show its elapsed time without adding duration to legacy steps',
    );
    const prepare = rows[0];
    const prepareMeta = prepare.querySelector('.intent-reasoning-step-meta');
    const prepareStatus = prepareMeta.querySelector('.intent-reasoning-step-status');
    const prepareDuration = prepareMeta.querySelector('.intent-reasoning-step-duration');
    assert.strictEqual(prepareStatus.textContent, '已完成',
      'elapsed time must live outside the status pill');
    assert.strictEqual(prepareDuration.textContent, '1.2s');
    assert.strictEqual(prepareDuration.dataset.stepDuration, 'true');
    assert.strictEqual(prepareStatus.contains(prepareDuration), false);
    assert.strictEqual(prepare.getAttribute('aria-label'), '已完成：准备上下文，耗时 1.2s');
    const running = rows[1];
    assert.strictEqual(running.dataset.stepStartedAt, '9000');
    const runningMeta = running.querySelector('.intent-reasoning-step-meta');
    const runningStatus = runningMeta.querySelector('.intent-reasoning-step-status');
    assert.strictEqual(runningStatus.classList.contains('is-running'), true);
    assert.strictEqual(runningMeta.querySelector('.intent-reasoning-step-duration').textContent, '1.5s');
    assert.strictEqual(rows[2].querySelector('.intent-reasoning-step-status').textContent, '未完成');
    assert.ok(rows[3].querySelector('.intent-reasoning-step-meta'),
      'steps without timing must keep the same status/time columns for alignment');
    assert.strictEqual(rows[3].querySelector('.intent-reasoning-step-duration'), null);

    assert.strictEqual(formatting.updateIntentReasoningDurations(document, 12000), true);
    assert.strictEqual(totalDuration.textContent, '11.0s',
      'the summary total must refresh with the same live timer as step durations');
    assert.strictEqual(running.querySelector('.intent-reasoning-step-duration').textContent, '3.0s',
      'the running step duration must refresh from its startedAt timestamp');
    assert.strictEqual(prepare.querySelector('.intent-reasoning-step-duration').textContent, '1.2s',
      'completed step durations must remain fixed while another step runs');
    assert.strictEqual(formatting.updateIntentReasoningDurations(document, 12000), false,
      'unchanged elapsed labels must not be rewritten');
  } finally {
    dom.window.close();
  }

  const terminal = formatting.intentReasoningHtml({
    status: 'ready',
    updatedAt: 12000,
    steps: [{ id: 'stage-complete', stage: 'compose', status: 'completed', summary: '已完成', startedAt: 1000 }],
  }, { now: 99999 });
  assert.match(terminal.html, />11\.0s</,
    'terminal traces must freeze total elapsed time at the trace completion timestamp');
  assert.ok(!terminal.html.includes('总耗时'), 'the total duration label must be omitted');

  const css = fs.readFileSync(path.join(root, 'styles/calm-theme.css'), 'utf8')
    .replace(/\s*:\s*/g, ':')
    .replace(/\s*\{\s*/g, '{')
    .replace(/\s*;\s*/g, ';');
  assert.match(css, /\.intent-reasoning-step-meta\{[^}]*display:grid[^}]*grid-template-columns:52px 46px[^}]*column-gap:8px/);
  assert.match(css, /\.intent-reasoning-step-duration\{[^}]*color:var\(--intent-reasoning-muted-strong\)[^}]*text-align:right/);
  assert.match(css, /\.intent-reasoning-total-duration\{[^}]*color:var\(--intent-reasoning-muted-strong\)[^}]*font-variant-numeric:tabular-nums/);
}

function testFailedToolStepShowsKeyErrorByDefault() {
  const diagnostic = [
    'call_id=call_1',
    'capability=mcp',
    'server=PMO',
    'tool=business_data_list',
    'error_code=MCP_TOOL_ERROR',
    'status=502',
    'upstream_status=503',
    'reason=<img src=x onerror=alert(1)> & token',
    'round=4',
    'attempt=1',
  ].join('\n');
  const trace = {
    status: 'failed',
    steps: [{
      id: 'tool-call_1',
      stage: 'execute_capability',
      status: 'failed',
      capability: 'mcp',
      label: '查询业务数据',
      serverName: 'PMO',
      toolName: 'business_data_list',
      summary: '能力调用失败，已交回模型处理',
      diagnostic,
      durationMs: 180,
    }],
  };
  const dom = new JSDOM('<body><div id=host>' + formatting.intentReasoningHtml(trace).html + '</div></body>');
  try {
    const document = dom.window.document;
    const host = document.querySelector('#host');
    formatting.scrollIntentReasoningToCurrent(host);
    const row = host.querySelector('.intent-reasoning-step');
    assert.ok(row.classList.contains('has-error-detail'));
    assert.strictEqual(row.querySelector('[data-step-log-toggle]'), null,
      'failure details must not require a log hyperlink');
    const detail = row.querySelector('[data-step-error-detail]');
    assert.ok(detail, 'failed capability rows must render key error details by default');
    assert.strictEqual(detail.hidden, false);
    assert.strictEqual(detail.hasAttribute('hidden'), false);
    assert.strictEqual(
      detail.textContent,
      '<img src=x onerror=alert(1)> & token（MCP_TOOL_ERROR · 上游 HTTP 503）',
    );
    assert.ok(detail.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(!detail.innerHTML.includes('<img'));
    assert.ok(!detail.textContent.includes('call_id='));
    assert.ok(!detail.textContent.includes('round='));
    assert.ok(!detail.textContent.includes('attempt='));
  } finally {
    dom.window.close();
  }

  const css = fs.readFileSync(path.join(root, 'styles/calm-theme.css'), 'utf8')
    .replace(/\s*:\s*/g, ':')
    .replace(/\s*\{\s*/g, '{')
    .replace(/\s*;\s*/g, ';');
  assert.match(css, /\.intent-reasoning-step-error\{[^}]*color:var\(--intent-reasoning-danger\)/,
    'default failure details must use the danger color');
}

function testAgentWaitingPanelShowsEveryActualStep() {
  const steps = Array.from({ length: 300 }, (_, index) => ({
    id: `tool-${index}`,
    stage: 'execute_capability',
    capability: 'mcp',
    status: 'completed',
    summary: `步骤 ${index}`,
    serverName: 'AuthineX平台',
    toolName: 'search_code',
  }));
  const trace = contract.normalizeTrace({
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '处理中',
    steps,
  });
  const rendered = formatting.intentReasoningHtml(trace);
  assert.strictEqual(trace.steps.length, 300, 'the normalized trace must keep every actual step');
  assert.ok(rendered.html.includes('data-step-count="300"'), 'the panel count must equal the actual step count');
  assert.ok(rendered.html.includes('>300 步<'), 'the visible count must not be capped');
  assert.strictEqual((rendered.html.match(/class="intent-reasoning-step(?:\s|")/g) || []).length, 300,
    'the panel must render every actual step row');
}

module.exports = [
  testPendingStatusRendersOneEscapedAtomicLine,
  testWaitingTraceDisplaysPerStepDuration,
  testFailedToolStepShowsKeyErrorByDefault,
  testAgentWaitingPanelShowsEveryActualStep,
  testWaitingImageLimitPromptStaysInUnderstandStep,
  testWaitingTraceStartsExpandedWithAllDetailsVisible,
  testWaitingPreviewsRenderSafeMarkdownForPlansAndSearchResults,
  testWaitingNarrationFollowsLatestLinesAndExpandsOnlyOnOverflow,
  testSearchAndNarrationFollowTheLatestLinesIndependentlyAfterRestore,
  testWaitingNarrationNestsUnderUnderstandStep,
  testImageCompletionMarkerIsStrippedFromVisibleText,
  testExecutionStatusUsesOperationSpecificLatestState,
  testHumanizeStatusTextHidesInternalIdentifiers,
  testLegacyIntentStatusesAreRemovedFromExecutionStatus,
  testAgentTraceDoesNotDependOnLegacyIntentWorkflow,
  testAgentWaitingPanelRendersOneLineTimelineRows,
  testAgentWaitingPanelScrollsAfterFiveRows,
  testAgentWaitingPanelScrollsToCurrentStepOnAttach,
  testAgentWaitingPanelAutoScrollSkipsShortLists,
  testAgentWaitingPanelEscapesMcpIdentityAndToolText,
  testAgentWaitingStatusesAreClassifiedAsStatusCopy,
  testWebSearchLiveOutputStaysInsideItsTimelineStep,
];
