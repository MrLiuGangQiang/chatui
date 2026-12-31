'use strict';

const assert = require('assert');
const contract = require('../../shared/agent-contract');

function baseRequest(overrides = {}) {
  return {
    schema_version: 'agent_run.v1',
    model: { chat: 'test-chat', image: 'test-image' },
    messages: [{ role: 'user', content: '你好' }],
    resources: [],
    mode: 'auto',
    capabilities: { webSearch: false, images: true, mcp: { enabled: false } },
    options: { reasoningEnabled: false },
    ...overrides,
  };
}

function validDescriptor(overrides = {}) {
  return {
    name: 'mcp__orders__query',
    title: '查询订单',
    description: '按订单号查询状态',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    source: 'mcp',
    capability: 'mcp',
    stage: 'execute_capability',
    risk: 'read',
    effect: 'none',
    cachePolicy: 'reuse',
    toolName: 'query',
    timeoutMs: contract.AGENT_RUN_TIMEOUT_DEFAULT_MS,
    ...overrides,
  };
}

function testAgentContractRequiresExplicitModeResourcesAndReasoning() {
  const normalized = contract.normalizeAgentRunRequest(baseRequest());
  assert.ok(normalized);
  assert.strictEqual(normalized.mode, 'auto');
  assert.strictEqual(normalized.capabilities.webSearch, false, 'webSearch must default to off');
  assert.strictEqual(normalized.options.reasoningEnabled, false);
  assert.strictEqual(normalized.options.reasoningEffort, 'none');

  for (const invalid of [
    { mode: undefined },
    { mode: '' },
    { resources: undefined },
    { messages: [] },
    { capabilities: undefined },
    { options: { reasoningEnabled: true } },
    { options: { reasoningEnabled: true, reasoningEffort: 'auto' } },
    { options: { reasoningEnabled: false, reasoningEffort: 'high' } },
    { options: { reasoningEnabled: true, reasoning: 'high' } },
  ]) {
    assert.strictEqual(
      contract.normalizeAgentRunRequest(baseRequest(invalid)),
      null,
      'strict request contract must reject ' + JSON.stringify(invalid),
    );
  }

  const aliasOnly = contract.normalizeAgentRunRequest(baseRequest({ options: { reasoning: 'high' } }));
  assert.ok(aliasOnly);
  assert.strictEqual(aliasOnly.options.reasoningEnabled, false, 'legacy reasoning aliases must not enable thinking');
  const enabled = contract.normalizeAgentRunRequest(baseRequest({
    options: { reasoningEnabled: true, reasoningEffort: 'high' },
  }));
  assert.strictEqual(enabled.options.reasoningEffort, 'high');
}

function testAgentContractRejectsFallbackDefaultsForMessagesResourcesAndMcp() {
  const badMessages = [
    [{ role: 'user', content: [{ type: 'unknown_part' }] }],
    [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA', detail: 'ultra' } }] }],
    [{ role: 'user', content: [{ type: 'input_file', file_data: 'data:text/plain;base64,AA' }] }],
    [{ role: 'user', content: [{ type: 'input_file', filename: 'notes.txt' }] }],
    [{ role: 'tool', content: 'x' }],
  ];
  for (const messages of badMessages) {
    assert.strictEqual(
      contract.normalizeAgentRunRequest(baseRequest({ messages })),
      null,
      'invalid message parts must fail the whole request: ' + JSON.stringify(messages),
    );
  }

  const image = {
    id: 'img_current_1',
    type: 'image',
    name: 'cat.png',
    mime: 'image/png',
    source: 'current',
    data: 'data:image/png;base64,AAAA',
  };
  const badResources = [
    [{ ...image, source: undefined }],
    [{ ...image, mime: undefined }],
    [{ ...image, mime: 'image/tiff' }],
    [{ ...image, dataUrl: 'data:image/png;base64,BBBB' }],
    [{ ...image, source: 'context' }],
    [{ ...image, source: 'context', sourceIndex: 1 }],
    [image, { ...image, name: 'duplicate.png' }],
  ];
  for (const resources of badResources) {
    assert.strictEqual(
      contract.normalizeAgentRunRequest(baseRequest({ resources })),
      null,
      'invalid resources must fail closed: ' + JSON.stringify(resources),
    );
  }

  const contextImage = contract.normalizeAgentRunRequest(baseRequest({
    resources: [{ ...image, source: 'context', sourceIndex: 2, referenceId: 'imgref_generated5' }],
  }));
  assert.ok(contextImage);
  assert.strictEqual(contextImage.resources[0].sourceIndex, 2);
  assert.strictEqual(contextImage.resources[0].referenceId, 'imgref_generated5');

  const legacyMcp = contract.normalizeAgentRunRequest(baseRequest({
    capabilities: {
      webSearch: false,
      images: true,
      mcp: { enabled: true, toolIds: ['orders:query'] },
    },
  }));
  assert.ok(legacyMcp);
  assert.deepStrictEqual(legacyMcp.capabilities.mcp.allowedToolIds, [], 'the retired toolIds alias must not populate allowedToolIds');
  assert.strictEqual(legacyMcp.capabilities.mcp.enabled, false);

  const duplicateMcp = contract.normalizeAgentRunRequest(baseRequest({
    capabilities: {
      webSearch: false,
      images: true,
      mcp: { enabled: true, allowedToolIds: ['orders:query', 'orders:query'] },
    },
  }));
  assert.strictEqual(duplicateMcp, null, 'duplicate MCP tool ids must fail instead of being deduplicated silently');

  const invalidToken = contract.normalizeAgentRunRequest(baseRequest({
    capabilities: {
      webSearch: false,
      images: true,
      mcp: { enabled: true, allowedToolIds: ['orders:query'], clientTokens: { 'mcp-orders': 'Bearer bad token' } },
    },
  }));
  assert.strictEqual(invalidToken, null, 'malformed client token must fail the request');
}

function testAgentContractValidatesToolDescriptorAndProviderTools() {
  assert.strictEqual(Object.hasOwn(contract, 'AGENT_TOOL_OUTPUT_BUDGET'), false, 'tool output must not have a fixed budget');
  const descriptor = validDescriptor();
  assert.strictEqual(contract.assertAgentToolDescriptor(descriptor), descriptor);

  for (const missing of ['name', 'title', 'description', 'inputSchema', 'source', 'capability', 'stage', 'risk', 'effect', 'cachePolicy', 'toolName', 'timeoutMs']) {
    const candidate = validDescriptor();
    delete candidate[missing];
    assert.throws(
      () => contract.assertAgentToolDescriptor(candidate),
      error => error.code === 'AGENT_TOOL_DESCRIPTOR_INVALID',
      'missing descriptor field must fail: ' + missing,
    );
  }
  for (const override of [
    { timeoutMs: contract.AGENT_RUN_TIMEOUT_MAX_MS + 1 },
    { timeoutMs: 0 },
    { repeatPolicy: 'sometimes' },
    { name: 'bad name!' },
  ]) {
    assert.throws(
      () => contract.assertAgentToolDescriptor(validDescriptor(override)),
      error => error.code === 'AGENT_TOOL_DESCRIPTOR_INVALID',
      'invalid descriptor metadata must fail: ' + JSON.stringify(override),
    );
  }

  const functionTool = contract.serializedResponsesTool({
    type: 'function',
    name: 'orders_query',
    description: '查询订单',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  });
  assert.deepStrictEqual(functionTool, {
    type: 'function',
    name: 'orders_query',
    description: '查询订单',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  });
  assert.strictEqual(contract.serializedResponsesTool({ name: 'missing_type' }), null, 'missing tool type must not default to function');
  assert.deepStrictEqual(contract.serializedResponsesTool({ type: 'web_search_preview' }), { type: 'web_search' });
  assert.deepStrictEqual(contract.serializedResponsesTool({ type: 'deepseek_web_search' }), { type: 'deepseek_web_search' });
  assert.deepStrictEqual(contract.serializedResponsesTool({ type: 'deepseek_read_url' }), { type: 'deepseek_read_url' });
  assert.strictEqual(contract.AGENT_TOOL_NAMES.webSearch, 'search_web');
  assert.strictEqual(contract.AGENT_WEB_SEARCH_MAX_CALLS, 1);
  assert.deepStrictEqual(contract.webSearchProviderTools('deepseek-flash'), [
    { type: 'deepseek_web_search' },
    { type: 'deepseek_read_url' },
  ]);
  assert.deepStrictEqual(contract.webSearchProviderTools('deepseek-falsh'), [
    { type: 'deepseek_web_search' },
    { type: 'deepseek_read_url' },
  ]);
  assert.deepStrictEqual(contract.webSearchProviderTools('deepseek-pro'), [
    { type: 'deepseek_web_search' },
    { type: 'deepseek_read_url' },
  ]);
  assert.deepStrictEqual(contract.webSearchProviderTools('deepseek-v4-pro'), [
    { type: 'deepseek_web_search' },
    { type: 'deepseek_read_url' },
  ]);
  assert.deepStrictEqual(contract.webSearchProviderTools('gpt-test'), [{ type: 'web_search' }]);
  assert.ok(contract.responsesToolsByteLength([descriptor], []) > 0);
}

function testAgentContractOrdersWebSearchProviderCandidates() {
  const deepSeekCandidates = [
    { method: 'deepseek_web', tools: [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }] },
    { method: 'web_search', tools: [{ type: 'web_search' }] },
  ];
  const genericCandidates = [
    { method: 'web_search', tools: [{ type: 'web_search' }] },
    { method: 'deepseek_web', tools: [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }] },
  ];
  assert.deepStrictEqual(contract.webSearchProviderToolCandidates('deepseek-pro'), deepSeekCandidates);
  assert.deepStrictEqual(contract.webSearchProviderToolCandidates('deepseek-falsh'), deepSeekCandidates);
  assert.deepStrictEqual(contract.webSearchProviderToolCandidates('gpt-test'), genericCandidates);
  assert.strictEqual(contract.webSearchMethodForTools([{ type: 'deepseek_read_url' }]), 'deepseek_web');
  assert.strictEqual(contract.webSearchMethodForTools([{ type: 'web_search_preview' }]), 'web_search');
  assert.strictEqual(contract.webSearchMethodForTools([{ type: 'function' }]), '');
}

function testAgentContractSupportsExplicitTextResetEvent() {
  assert.ok(contract.AGENT_EVENT_TYPES.includes('text_reset'));
  assert.deepStrictEqual(
    contract.makeAgentEvent({ type: 'text_reset' }),
    { schema_version: 'agent_event.v1', type: 'text_reset' },
  );
  assert.deepStrictEqual(
    contract.makeAgentEvent({ type: 'text_delta', delta: '完整块' }),
    { schema_version: 'agent_event.v1', type: 'text_delta', delta: '完整块' },
  );
}

function testAgentContractPreservesUnboundedTextDelta() {
  const delta = 'x'.repeat(8 * 1024 * 1024 + 1);
  const event = contract.makeAgentEvent({ type: 'text_delta', delta });
  assert.strictEqual(event.delta, delta, 'streamed model output must not be truncated by an event byte cap');
  assert.strictEqual(Object.hasOwn(contract, 'AGENT_MAX_EVENT_DELTA'), false,
    'the contract must not expose a fixed model output delta cap');
}

function testAgentContractDropsLegacyClientSearchModel() {
  const normalized = contract.normalizeAgentRunRequest(baseRequest({
    model: {
      chat: 'chat-main',
      agent: 'agent-main',
      search: 'client-search-model',
      image: 'image-main',
    },
  }));
  assert.deepStrictEqual(normalized.model, {
    chat: 'chat-main',
    agent: 'agent-main',
    image: 'image-main',
  });
  assert.strictEqual(Object.hasOwn(normalized.model, 'search'), false,
    'search model must come only from server admin configuration');
  assert.strictEqual(Object.hasOwn(contract, 'searchModelFor'), false);
}

function testAgentContractSupportsBackendDefaultMcpSelection() {
  const normalized = contract.normalizeAgentRunRequest(baseRequest({
    capabilities: {
      webSearch: false,
      images: true,
      mcp: { enabled: true, selectionMode: 'default', allowedToolIds: [], clientTokens: {} },
    },
  }));
  assert.ok(normalized);
  assert.strictEqual(normalized.capabilities.mcp.enabled, true);
  assert.strictEqual(normalized.capabilities.mcp.selectionMode, 'default');
  assert.deepStrictEqual(normalized.capabilities.mcp.allowedToolIds, []);
}

function testAgentContractPreservesLiveSearchTraceStreams() {
  assert.ok(contract.AGENT_MAX_TRACE_STREAM_TEXT >= 64 * 1024);
  const oversized = 'x'.repeat(contract.AGENT_MAX_TRACE_STREAM_TEXT + 12) + 'TAIL';
  const step = contract.normalizeTraceStep({
    id: 'tool-search',
    stage: 'execute_capability',
    status: 'running',
    capability: 'web_search',
    summary: '正在联网搜索',
    liveText: oversized,
    liveReasoning: ' 先核对来源。\n',
    liveSourceCount: 3,
  });
  assert.strictEqual(step.liveText.length, contract.AGENT_MAX_TRACE_STREAM_TEXT);
  assert.ok(step.liveText.endsWith('TAIL'), 'oversized live text must keep the newest tail for realtime display');
  assert.strictEqual(step.liveReasoning, ' 先核对来源。\n', 'live reasoning must preserve whitespace while streaming');
  assert.strictEqual(step.liveSourceCount, 3);
  const cleared = contract.normalizeTraceStep({ ...step, liveSourceCount: 0 });
  assert.strictEqual(Object.hasOwn(cleared, 'liveSourceCount'), false, 'empty live source counts must not render');
  const trace = contract.upsertAgentTraceStep(
    { schema_version: 'agent_trace.v1', status: 'running', title: '处理中', steps: [step] },
    { id: 'tool-search', stage: 'execute_capability', status: 'running', capability: 'web_search', summary: '正在联网搜索' },
  );
  assert.strictEqual(trace.steps[0].liveText, step.liveText, 'partial trace upserts must preserve already streamed search text');
  assert.strictEqual(trace.steps[0].liveReasoning, step.liveReasoning);
}

function testAgentContractPreservesImageTraceCounts() {
  const step = contract.normalizeTraceStep({
    id: 'tool-image',
    stage: 'execute_capability',
    status: 'completed',
    capability: 'image',
    summary: '本次生成 2 张',
    requestedCount: 2,
    requestedTotal: 16,
    generatedCount: 2,
    taskLimit: 16,
  });
  assert.strictEqual(step.requestedCount, 2);
  assert.strictEqual(step.requestedTotal, 16);
  assert.strictEqual(step.generatedCount, 2);
  assert.strictEqual(step.taskLimit, 16);
  const running = contract.upsertAgentTraceStep(
    { schema_version: 'agent_trace.v1', status: 'running', title: '处理中', steps: [step] },
    {
      id: 'tool-image-next',
      stage: 'execute_capability',
      status: 'running',
      capability: 'image',
      summary: '正在生成 1 张图片',
      requestedCount: 1,
    },
  );
  assert.strictEqual(running.steps[1].requestedCount, 1);
  const invalid = contract.normalizeTraceStep({
    stage: 'execute_capability',
    status: 'completed',
    capability: 'image',
    summary: '无效数量',
    requestedCount: 0,
    requestedTotal: 0,
    generatedCount: -1,
    taskLimit: -1,
  });
  assert.strictEqual(Object.hasOwn(invalid, 'requestedCount'), false);
  assert.strictEqual(Object.hasOwn(invalid, 'requestedTotal'), false);
  assert.strictEqual(Object.hasOwn(invalid, 'generatedCount'), false);
  assert.strictEqual(Object.hasOwn(invalid, 'taskLimit'), false);
}

function testAgentContractSupportsDeferredResourceMetadata() {
  const deferredImage = {
    id: 'img-current-1-cat.png',
    type: 'image',
    name: 'cat.png',
    mime: 'image/png',
    source: 'current',
    deferred: true,
    bytes: 2048,
    width: 640,
    height: 480,
  };
  const deferredFile = {
    id: 'file-history-1-doc.docx',
    type: 'file',
    name: 'doc.docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    source: 'history',
    deferred: true,
    bytes: 4096,
    textChars: 800,
    textTruncated: true,
    anchor: { messageIndex: 2, itemIndex: 1 },
  };
  const normalized = contract.normalizeAgentRunRequest(baseRequest({
    resources: [deferredImage, deferredFile],
  }));
  assert.ok(normalized, 'deferred metadata-only resources must satisfy the request contract');
  assert.strictEqual(normalized.resources[0].deferred, true);
  assert.strictEqual(normalized.resources[0].bytes, 2048);
  assert.strictEqual(Object.hasOwn(normalized.resources[0], 'data'), false);
  assert.strictEqual(normalized.resources[1].textChars, 800);
  assert.strictEqual(normalized.resources[1].textTruncated, true);
  assert.deepStrictEqual(normalized.resources[1].anchor, { messageIndex: 2, itemIndex: 1 });

  for (const invalid of [
    { ...deferredImage, data: 'data:image/png;base64,AAAA' },
    { ...deferredFile, text: '原文' },
    { ...deferredImage, deferred: false },
    { ...deferredFile, deferred: false },
    { ...deferredImage, deferred: 'yes' },
    { ...deferredImage, bytes: 0 },
    { ...deferredImage, anchor: { messageIndex: 0, itemIndex: 0 } },
  ]) {
    assert.strictEqual(
      contract.normalizeAgentRunRequest(baseRequest({ resources: [invalid] })),
      null,
      'deferred resources must not carry raw content or invalid metadata: ' + JSON.stringify(invalid),
    );
  }
  assert.strictEqual(contract.AGENT_TOOL_NAMES.resourceRead, 'resource_read');
}

function testAgentContractSeparatesReadableAndEditableImageMimes() {
  const readable = contract.AGENT_READABLE_IMAGE_MIMES;
  const editable = contract.AGENT_EDITABLE_IMAGE_MIMES;
  assert.ok(Array.isArray(readable) && readable.includes('image/bmp') && readable.includes('image/svg+xml'),
    'readable image MIME support must retain vision-only formats such as BMP and SVG');
  assert.ok(Array.isArray(editable) && editable.includes('image/png') && editable.includes('image/webp'));
  assert.ok(editable.every(mime => readable.includes(mime)),
    'every editable image format must also be readable');
  assert.ok(!editable.includes('image/bmp') && !editable.includes('image/svg+xml'),
    'image editing must not claim support for formats the edit tool cannot process');
  assert.strictEqual(contract.isReadableImageMime('image/bmp'), true);
  assert.strictEqual(contract.isEditableImageMime('image/bmp'), false);
  assert.strictEqual(contract.isEditableImageMime('image/png'), true);
  assert.ok(contract.normalizeResource({
    id: 'img_bmp_readable',
    type: 'image',
    name: 'scan.bmp',
    mime: 'image/bmp',
    source: 'current',
    deferred: true,
    bytes: 10,
  }), 'vision-only image formats must remain valid readable resources');
}

function testAgentContractPreservesTraceStepTiming() {
  const step = contract.normalizeTraceStep({
    id: 'step-timed',
    stage: 'execute_capability',
    status: 'completed',
    summary: '完成',
    startedAt: 1200.9,
    durationMs: 3456.7,
  });
  assert.strictEqual(step.startedAt, 1200);
  assert.strictEqual(step.durationMs, 3456);
  const trace = contract.normalizeTrace({
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '处理中',
    updatedAt: 9000,
    steps: [step],
  });
  assert.strictEqual(trace.steps[0].startedAt, 1200);
  assert.strictEqual(trace.steps[0].durationMs, 3456);

  const running = contract.normalizeTraceStep({
    id: 'step-running',
    stage: 'understand',
    status: 'running',
    summary: '理解需求',
    startedAt: 2000,
    durationMs: 500,
  });
  assert.strictEqual(running.startedAt, 2000);
  assert.strictEqual(Object.hasOwn(running, 'durationMs'), false,
    'running steps must derive live elapsed time from startedAt instead of exposing a stale duration');

  const carried = contract.upsertAgentTraceStep(
    { schema_version: 'agent_trace.v1', status: 'running', title: '处理中', steps: [step] },
    { id: 'step-timed', stage: 'execute_capability', status: 'completed', summary: '完成', liveText: 'still streaming' },
  );
  assert.strictEqual(carried.steps[0].startedAt, 1200, 'partial upserts must retain step start time');
  assert.strictEqual(carried.steps[0].durationMs, 3456, 'partial upserts must retain completed step duration');
  const restarted = contract.upsertAgentTraceStep(carried, {
    id: 'step-timed',
    stage: 'execute_capability',
    status: 'running',
    summary: '重新执行',
  });
  assert.strictEqual(restarted.steps[0].startedAt, 1200);
  assert.strictEqual(Object.hasOwn(restarted.steps[0], 'durationMs'), false,
    'a step that returns to running must not keep an old completed duration');

  for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY, '', '   ', null]) {
    const normalized = contract.normalizeTraceStep({
      id: 'step-invalid',
      stage: 'understand',
      status: 'completed',
      summary: '无效耗时',
      startedAt: invalid,
      durationMs: invalid,
    });
    assert.strictEqual(Object.hasOwn(normalized, 'startedAt'), false, 'invalid startedAt must be omitted');
    assert.strictEqual(Object.hasOwn(normalized, 'durationMs'), false, 'invalid durationMs must be omitted');
  }
}

function testAgentTraceDoesNotCapActualSteps() {
  const steps = Array.from({ length: 300 }, (_, index) => ({
    id: `step-${index}`,
    stage: 'execute_capability',
    status: 'completed',
    summary: `step ${index}`,
  }));
  const normalized = contract.normalizeTrace({
    schema_version: 'agent_trace.v1',
    status: 'ready',
    title: '处理完成',
    steps,
  });
  assert.strictEqual(normalized.steps.length, 300, 'trace normalization must not drop actual steps');

  const appended = contract.appendAgentTraceStep(normalized, {
    id: 'step-300',
    stage: 'execute_capability',
    status: 'completed',
    summary: 'step 300',
  });
  assert.strictEqual(appended.steps.length, 301, 'appending a step must preserve the full trace');

  const upserted = contract.upsertAgentTraceStep(normalized, {
    id: 'step-299',
    stage: 'execute_capability',
    status: 'running',
    summary: 'step 299 running',
  });
  assert.strictEqual(upserted.steps.length, 300, 'updating an existing step must preserve the full trace');
}

function testAgentContractPreservesBoundedToolFailureDiagnostic() {
  const diagnostic = `call_id=call_1\nreason=${'x'.repeat(contract.AGENT_MAX_TRACE_DIAGNOSTIC + 20)}`;
  const failed = contract.normalizeTraceStep({
    id: 'tool-call_1',
    stage: 'execute_capability',
    status: 'failed',
    summary: '能力调用失败',
    diagnostic,
  });
  assert.strictEqual(failed.diagnostic.length, contract.AGENT_MAX_TRACE_DIAGNOSTIC);
  assert.ok(failed.diagnostic.startsWith('call_id=call_1\nreason='));

  const completed = contract.normalizeTraceStep({
    ...failed,
    status: 'completed',
    summary: '已完成',
  });
  assert.strictEqual(Object.hasOwn(completed, 'diagnostic'), false,
    'only failed steps may carry a failure diagnostic');

  const trace = contract.upsertAgentTraceStep(
    { schema_version: 'agent_trace.v1', status: 'running', title: '处理中', steps: [] },
    { id: 'tool-call_1', stage: 'execute_capability', status: 'failed', summary: '能力调用失败', diagnostic: 'first' },
  );
  const updated = contract.upsertAgentTraceStep(trace, {
    id: 'tool-call_1',
    stage: 'execute_capability',
    status: 'completed',
    summary: '已完成',
  });
  assert.strictEqual(Object.hasOwn(updated.steps[0], 'diagnostic'), false,
    'a completed step must not retain a stale failure log');
}

module.exports = [
  testAgentContractPreservesImageTraceCounts,
  testAgentContractPreservesTraceStepTiming,
  testAgentTraceDoesNotCapActualSteps,
  testAgentContractPreservesBoundedToolFailureDiagnostic,
  testAgentContractRequiresExplicitModeResourcesAndReasoning,
  testAgentContractSupportsBackendDefaultMcpSelection,
  testAgentContractRejectsFallbackDefaultsForMessagesResourcesAndMcp,
  testAgentContractValidatesToolDescriptorAndProviderTools,
  testAgentContractOrdersWebSearchProviderCandidates,
  testAgentContractDropsLegacyClientSearchModel,
  testAgentContractSupportsExplicitTextResetEvent,
  testAgentContractPreservesUnboundedTextDelta,
  testAgentContractPreservesLiveSearchTraceStreams,
  testAgentContractSupportsDeferredResourceMetadata,
  testAgentContractSeparatesReadableAndEditableImageMimes,
];
