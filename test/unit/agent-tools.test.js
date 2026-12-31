'use strict';

const assert = require('assert');
const contract = require('../../shared/agent-contract');
const { createPluginService } = require('../../server/services/plugin.service');
const { createAgentToolRuntime } = require('../../server/services/agent/tool-registry.service');
const { runAgentKernel } = require('../../server/services/agent/kernel.service');
const { createMcpToolAdapter, namespacedToolName, SELECT_SERVER_TOOL, mcpFailureFrom } = require('../../server/services/agent/tools/mcp.tool');
const {
  validateImageRunArgs,
  imageMimeForFormat,
  createImageToolAdapter,
} = require('../../server/services/agent/tools/image.tool');
const { createResourceToolAdapter, MAX_RESOURCE_IDS } = require('../../server/services/agent/tools/resource.tool');
const { ConcurrencyLimiter, DEFAULT_IMAGE_CONCURRENCY } = require('../../server/concurrency');
const { jobCancellationSignal } = require('../../server/jobs/cancellation');

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG_DATA_URL = `data:image/png;base64,${PNG_BASE64}`;
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');

function uniquePngBase64(index = 0) {
  const suffix = Buffer.alloc(1);
  suffix[0] = (index % 250) + 1;
  return Buffer.concat([PNG_BYTES, suffix]).toString('base64');
}

function makeRequest(overrides = {}) {
  return contract.assertAgentRunRequest({
    schema_version: 'agent_run.v1',
    model: { chat: 'gpt-test', image: 'image-test' },
    messages: [{ role: 'user', content: '测试' }],
    resources: [],
    mode: 'auto',
    capabilities: { webSearch: true, images: true, mcp: { enabled: false } },
    options: { reasoningEnabled: false },
    ...overrides,
  });
}

function plugin(id, overrides = {}) {
  return {
    id,
    type: 'mcp',
    label: overrides.label || id,
    connectionId: `mcp-${id}`,
    enabled: true,
    availability: overrides.availability || 'ready',
    auth: overrides.auth || { type: 'server', token: 'server-token' },
    toolsDefaultEnabled: overrides.toolsDefaultEnabled !== false,
    businessDescription: overrides.businessDescription || '',
    businessDescriptionText: overrides.businessDescriptionText || '',
    usageInstructions: overrides.usageInstructions || '',
    tools: overrides.tools || [],
  };
}

function tool(name, overrides = {}) {
  return {
    name,
    title: overrides.title || name,
    description: overrides.description || `${name} tool`,
    descriptionText: overrides.descriptionText || '',
    risk: overrides.risk || 'read',
    inputSchema: overrides.inputSchema || { type: 'object', properties: {}, additionalProperties: false },
    ...(overrides.repeatPolicy ? { repeatPolicy: overrides.repeatPolicy } : {}),
  };
}

function makePluginService(plugins, { callResults = {} } = {}) {
  const calls = [];
  const byId = new Map(plugins.map(item => [item.id, item]));
  return {
    calls,
    resolveSelectedTools(toolIds = []) {
      const selected = [];
      for (const raw of Array.isArray(toolIds) ? toolIds : []) {
        const separator = String(raw).lastIndexOf(':');
        if (separator <= 0) continue;
        const pluginId = String(raw).slice(0, separator);
        const toolName = String(raw).slice(separator + 1);
        const foundPlugin = byId.get(pluginId);
        const foundTool = foundPlugin?.tools?.find(item => item.name === toolName);
        if (foundPlugin && foundTool) selected.push({ plugin: foundPlugin, tool: foundTool, toolId: `${pluginId}:${toolName}` });
      }
      return selected;
    },
    async ensureTools() { return plugins; },
    routingMetadata() {
      return plugins.map(item => ({
        id: item.id,
        label: item.label,
        connectionId: item.connectionId,
        connectionLabel: item.label,
        businessDescription: item.businessDescription,
        businessDescriptionText: item.businessDescriptionText,
        usageInstructions: item.usageInstructions,
        usageInstructionsText: item.usageInstructions,
      }));
    },
    async callTool(toolId, args, context) {
      calls.push({ toolId, args, context });
      const result = callResults[toolId] || { content: 'ok' };
      if (typeof result === 'function') return result({ toolId, args, context });
      return result;
    },
  };
}

async function expectReject(promise, predicate, message) {
  let error = null;
  try { await promise; } catch (caught) { error = caught; }
  assert.ok(error, message || 'expected rejection');
  if (predicate) assert.ok(predicate(error), `${message || 'rejection'}: got ${error.code || error.name || error.message}`);
  return error;
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, message = 'condition not met', timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

function makeTools(prefix, count) {
  return Array.from({ length: count }, (_, index) => tool(`${prefix}_${String(index + 1).padStart(3, '0')}`));
}

function makeLargeMultiServerFixture() {
  const orderTools = makeTools('order', 70);
  const crmTools = makeTools('customer', 60);
  const orders = plugin('orders', {
    label: 'AuthineX',
    businessDescriptionText: '订单与工单',
    tools: orderTools,
  });
  const crm = plugin('crm', {
    label: 'CRM',
    businessDescriptionText: '客户资料',
    tools: crmTools,
  });
  const service = makePluginService([orders, crm]);
  const request = makeRequest({
    capabilities: {
      mcp: {
        enabled: true,
        allowedToolIds: [
          ...orderTools.map(item => 'orders:' + item.name),
          ...crmTools.map(item => 'crm:' + item.name),
        ],
        clientTokens: {},
      },
    },
  });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  return { orders, crm, orderTools, crmTools, service, request, adapter };
}

function makeLongPollRuntime({ timeoutMs, fetchTool } = {}) {
  const status = {
    name: 'task_status',
    description: '查询后台任务，建议等待 30–45 秒。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' }, waitSeconds: { type: 'integer' } },
      required: ['taskId'],
    },
  };
  const tools = [status, { ...status, name: 'lookup', inputSchema: { type: 'object' } }];
  const service = createPluginService({
    initialConfig: { mcpServers: { work: { type: 'http', url: 'https://mcp.example.com/work', authMode: 'none' } } },
    timeoutMs,
    assertUrl: async () => true,
    async fetchImpl(url, { body, signal }) {
      const { id, method, params } = JSON.parse(body);
      if (method === 'notifications/initialized') return new Response('', { status: 202 });
      if (method === 'tools/call') return fetchTool({ id, signal, args: params.arguments });
      const result = method === 'tools/list' ? { tools } : { capabilities: {} };
      return Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'Mcp-Session-Id': 'work-session' } });
    },
  });
  const request = makeRequest({ capabilities: {
    mcp: { enabled: true, allowedToolIds: ['work:task_status', 'work:lookup'] },
  } });
  return { request, runtime: createAgentToolRuntime({ pluginService: service, request }) };
}

async function testAgentRunDefaultsToThirtyMinutesWithoutExtendingBuiltinToolCalls() {
  assert.strictEqual(contract.AGENT_RUN_TIMEOUT_DEFAULT_MS, 30 * 60 * 1000);
  assert.strictEqual(contract.AGENT_RUN_TIMEOUT_MAX_MS, 30 * 60 * 1000);
  const runtime = createAgentToolRuntime({
    request: makeRequest(),
    resources: [{ id: 'img_deferred', type: 'image', deferred: true }],
    webSearchConfig: { baseUrl: 'https://search.example/v1', apiKey: 'test', model: 'search-test' },
  });
  const { functionTools } = await runtime.listTools();
  const { imageGenerate, imageEdit, resourceRead, webSearch } = contract.AGENT_TOOL_NAMES;
  for (const name of [imageGenerate, imageEdit, resourceRead, webSearch]) {
    assert.strictEqual(functionTools.find(item => item.name === name)?.timeoutMs, 10 * 60 * 1000, name);
  }
}

async function testMcpLongPollSurvivesOrdinaryTimeoutAndReturnsFreshProgress() {
  const calls = [];
  const timers = new Map();
  const originalSet = global.setTimeout;
  const originalClear = global.clearTimeout;
  // Advance just the in-flight MCP request past 30 s, without a wall-clock sleep.
  const { request, runtime } = makeLongPollRuntime({
    fetchTool({ id, signal, args }) {
      calls.push(args);
      for (const [timer, ms] of [...timers]) if (ms <= 45000) timer();
      assert.ok(!signal.aborted, 'the transport must outlive the requested wait');
      const content = [{ type: 'text', text: calls.length === 1 ? 'pending' : 'done' }];
      return Response.json({ jsonrpc: '2.0', id, result: { content } });
    },
  });
  const { functionTools } = await runtime.listTools();
  assert.strictEqual(functionTools.find(item => item.toolName === 'lookup').timeoutMs, 30000);
  global.setTimeout = (fn, ms) => { timers.set(fn, ms); return fn; };
  global.clearTimeout = fn => timers.delete(fn);
  try {
    const args = { taskId: 'task:a', waitSeconds: 45 };
    const result = await runAgentKernel({
      request, toolRuntime: runtime,
      driver: { createSession: () => ({ runTurn({ round, functionOutputs }) {
        if (round > 1) assert.strictEqual(functionOutputs[0].output, round === 2 ? 'pending' : 'done');
        if (round === 3) return { text: '已取得结果', functionCalls: [] };
        return { text: '', functionCalls: [{ callId: 'poll_' + round, name: 'mcp__work__task_status', arguments: JSON.stringify(args) }] };
      } }) },
    });
    assert.deepStrictEqual(calls, [args, args]);
    assert.strictEqual(result.rounds, 3);
    assert.ok(result.trace.steps.every(step => step.status === 'completed'));
    assert.strictEqual(timers.size, 0);
  } finally {
    global.setTimeout = originalSet;
    global.clearTimeout = originalClear;
  }
}

async function testMcpCancellationAfterHeadersAbortsTheOpenToolStream() {
  const controller = new AbortController();
  let transport;
  let opened;
  const reading = new Promise(resolve => { opened = resolve; });
  const { runtime } = makeLongPollRuntime({ fetchTool({ signal }) {
    transport = signal;
    const body = new ReadableStream({
      start(stream) {
        signal.addEventListener('abort', () => stream.error(signal.reason), { once: true });
      },
      pull() { opened(); },
    });
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  const { functionTools } = await runtime.listTools();
  const descriptor = functionTools.find(item => item.toolName === 'task_status');
  const pending = runtime.execute({ name: descriptor.name, signal: controller.signal, args: { taskId: 'task:a', waitSeconds: 45 } });
  try {
    await reading;
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await assert.rejects(pending, { code: 'AGENT_CANCELLED' });
    assert.ok(transport.aborted, 'receiving HTTP headers must not detach the transport from cancellation');
  } finally {
    controller.abort();
  }
}

async function testMcpExplicitWaitIsFreshOnlyAcrossTurnsAndNeverInferredForOrdinaryReads() {
  const calls = [];
  const { request, runtime } = makeLongPollRuntime({ fetchTool({ id, args }) {
    calls.push(args);
    return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'pending' }] } });
  } });
  const result = await runAgentKernel({
    request, toolRuntime: runtime,
    driver: { createSession: () => ({ runTurn({ round, functionOutputs, finalize }) {
      if (round === 3) {
        assert.strictEqual(finalize, false, 'waitable MCP polling must not force a tool-free final answer');
        return { text: '仍在处理中', functionCalls: [] };
      }
      if (round === 2) assert.strictEqual(functionOutputs.length, 3);
      const call = (id, args) => ({ callId: id, name: 'mcp__work__task_status', arguments: JSON.stringify(args) });
      return { text: '', functionCalls: round === 1 ? [
        call('first', { taskId: 'a', waitSeconds: 45 }), call('again', { taskId: 'a', waitSeconds: 30 }), call('other', { taskId: 'b' }),
      ] : [call('poll', { taskId: 'a', waitSeconds: 30 }), call('other_again', { taskId: 'b' })] };
    } }) },
  });
  assert.deepStrictEqual(calls, [{ taskId: 'a', waitSeconds: 45 }, { taskId: 'b' }, { taskId: 'a', waitSeconds: 30 }]);
  assert.strictEqual(result.toolCalls, 3);
}

async function testMcpWaitRespectsAdminAndRemainingRunDeadlines() {
  const waits = [];
  const { runtime } = makeLongPollRuntime({ timeoutMs: 15000, fetchTool({ id, args }) {
    waits.push(args.waitSeconds);
    return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'pending' }] } });
  } });
  const { functionTools } = await runtime.listTools();
  const descriptor = functionTools.find(item => item.toolName === 'task_status');
  assert.strictEqual(descriptor.timeoutMs, 15000);
  const args = { taskId: 'task:b', waitSeconds: 45 };
  for (const timeoutMs of [15000, 8000]) {
    await runtime.execute({ name: descriptor.name, args, descriptor, timeoutMs });
  }
  assert.ok(waits[0] > 0 && waits[0] < 15);
  assert.ok(waits[1] >= 0 && waits[1] < 8);
  assert.strictEqual(args.waitSeconds, 45);
}

async function testAgentKernelStopsMcpSelectorCyclesWithoutBlockingUsefulSwitches() {
  const { request, adapter, service } = makeLargeMultiServerFixture();
  const result = await runAgentKernel({
    request, toolRuntime: adapter,
    driver: { createSession: () => ({ runTurn({ round, finalize, tools, functionOutputs }) {
      assert.strictEqual(finalize, false, 'a selector cycle must not force a tool-free final answer');
      assert.ok(tools.length > 0, 'the model must keep its tool choice after a blocked cycle');
      if (round <= 4) {
        return { text: '', functionCalls: [{ callId: 'select_' + round, name: SELECT_SERVER_TOOL,
          arguments: JSON.stringify({ server_id: round % 2 ? 'orders' : 'crm' }) }] };
      }
      assert.ok(functionOutputs[0].output.includes('AGENT_TOOL_NO_PROGRESS'));
      return { text: 'No suitable tool was found.', functionCalls: [] };
    } }) },
  });
  assert.strictEqual(result.toolCalls, 3);
  assert.strictEqual(service.calls.length, 0);
  assert.strictEqual(result.rounds, 5);
}

async function testMcpSingleServerAutoLoadsAllowedToolsWithBusinessMetadata() {
  const orders = plugin('orders', {
    label: 'AuthineX 工单',
    businessDescriptionText: '查询工单、客户与售后状态，用于售后问题定位。' + '甲'.repeat(500),
    tools: [tool('query', { title: '查询工单' }), tool('close', { title: '关闭工单', risk: 'write' })],
  });
  const service = makePluginService([orders]);
  const request = makeRequest({ capabilities: { mcp: { enabled: true, allowedToolIds: ['orders:query'], clientTokens: {} } } });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const descriptors = await adapter.listTools();
  assert.strictEqual(descriptors.length, 1);
  assert.strictEqual(descriptors[0].name, 'mcp__orders__query');
  assert.strictEqual(descriptors[0].title, '查询工单');
  assert.strictEqual(descriptors[0].serverName, 'AuthineX 工单');
  assert.strictEqual(descriptors[0].toolName, 'query');
  assert.strictEqual(descriptors[0].description.includes('业务说明'), false,
    'the MCP business description must not be repeated in each tool description');
  assert.ok(descriptors[0].description.includes('所属 MCP：AuthineX 工单（orders）。'));
  const [instructions] = adapter.mcpInstructions();
  assert.deepStrictEqual(instructions, {
    id: 'orders',
    label: 'AuthineX 工单',
    businessDescription: '查询工单、客户与售后状态，用于售后问题定位。' + '甲'.repeat(500),
  });
  assert.strictEqual(descriptors[0].description.includes('业务范围'), false,
    'Agent tool context must not revive the retired businessScope concept');
  assert.ok(!descriptors.some(item => item.name === SELECT_SERVER_TOOL));
  const result = await adapter.execute({ name: 'mcp__orders__query', args: { id: '42' } });
  assert.strictEqual(result.display.capability, 'mcp');
  assert.strictEqual(result.display.label, '查询工单');
  assert.strictEqual(result.display.serverName, 'AuthineX 工单');
  assert.strictEqual(result.display.toolName, 'query');
  assert.strictEqual(service.calls.length, 1);
  assert.strictEqual(service.calls[0].toolId, 'orders:query');
}

async function testMcpBusinessDescriptionIsRenderedAsMarkdown() {
  const orders = plugin('orders', {
    label: 'AuthineX',
    businessDescription: '<p><strong>订单与工单服务</strong></p><ul><li>查询订单</li><li>创建工单</li></ul>',
    businessDescriptionText: '订单与工单服务\n查询订单\n创建工单',
    tools: [tool('query')],
  });
  const service = makePluginService([orders]);
  const request = makeRequest({ capabilities: { mcp: { enabled: true, allowedToolIds: ['orders:query'], clientTokens: {} } } });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const descriptors = await adapter.listTools();
  const [instructions] = adapter.mcpInstructions();
  assert.strictEqual(instructions.businessDescription, '**订单与工单服务**\n\n- 查询订单\n- 创建工单');
  assert.strictEqual(descriptors[0].description.includes('订单与工单服务'), false);
}

async function testMcpToolDescriptionIsDeliveredInFullWithinDefinitionBudget() {
  const description = `提交成功后立即返回 taskId 并结束本轮，不要自动轮询。\n${'规范'.repeat(1200)}\nEND_OF_USAGE`;
  const businessTail = '委派后结束、不要轮询。';
  const usageInstructions = '创建异步任务并返回任务编号后立即结束本轮，不要自动等待或轮询；仅用户明确要求查询任务编号时才调用查询工具。';
  const work = plugin('work', {
    businessDescriptionText: '业务说明'.repeat(100) + businessTail,
    usageInstructions,
    tools: [tool('start_async_work', { description })],
  });
  work.serverInstructions = 'MCP 服务端标准说明。';
  const service = makePluginService([work]);
  const request = makeRequest({ capabilities: { mcp: { enabled: true, allowedToolIds: ['work:start_async_work'], clientTokens: {} } } });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const [descriptor] = await adapter.listTools();
  const [instructions] = adapter.mcpInstructions();
  assert.strictEqual(descriptor.description.includes(usageInstructions), false,
    'MCP usage instructions must not be repeated in every tool description');
  assert.strictEqual(descriptor.description.includes(work.serverInstructions), false,
    'MCP server instructions must not be repeated in every tool description');
  assert.ok(descriptor.description.includes(description), 'the complete MCP tool description must reach the model');
  assert.ok(descriptor.description.includes('END_OF_USAGE'));
  assert.strictEqual(descriptor.description.includes(businessTail), false,
    'the MCP business description must not be repeated in each tool description');
  assert.strictEqual(instructions.businessDescription, '业务说明'.repeat(100) + businessTail,
    'the complete server business description must reach the model once');
  assert.strictEqual(instructions.id, 'work');
  assert.ok(instructions.instructions.includes(usageInstructions));
  assert.ok(instructions.instructions.includes(work.serverInstructions));
  assert.ok(instructions.instructions.indexOf(usageInstructions) < instructions.instructions.indexOf(work.serverInstructions),
    'admin-configured MCP usage instructions must take precedence over server instructions');
}

async function testMcpUsageInstructionsUseQualifiedToolNames() {
  const auth = plugin('authinex', {
    usageInstructions: '先调用 discover_tools，再调用 invoke_tool；未在工具清单中的 locate_online 不能直接调用。',
    tools: [tool('discover_tools'), tool('invoke_tool')],
  });
  auth.serverInstructions = '服务端说明：使用 discover_tools 查找工具。';
  const service = makePluginService([auth]);
  const request = makeRequest({ capabilities: {
    mcp: { enabled: true, allowedToolIds: ['authinex:discover_tools', 'authinex:invoke_tool'], clientTokens: {} },
  } });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const descriptors = await adapter.listTools();
  const [instructions] = adapter.mcpInstructions();
  assert.ok(descriptors.some(item => item.name === 'mcp__authinex__discover_tools'));
  assert.ok(instructions.instructions.includes('mcp__authinex__discover_tools'));
  assert.ok(instructions.instructions.includes('mcp__authinex__invoke_tool'));
  assert.ok(!/(?<![A-Za-z0-9_-])discover_tools(?![A-Za-z0-9_-])/.test(instructions.instructions),
    'an offered MCP tool must be referenced by its exact model-facing name');
  assert.ok(!/(?<![A-Za-z0-9_-])invoke_tool(?![A-Za-z0-9_-])/.test(instructions.instructions));
}

async function testMcpUsageInstructionsStayScopedToTheirServer() {
  const work = plugin('work', {
    usageInstructions: '仅该服务在返回新任务编号后结束本轮，不要自动轮询。',
    tools: [tool('launch', { risk: 'write' })],
  });
  const other = plugin('other', {
    tools: [tool('launch', { risk: 'write' })],
  });
  const service = makePluginService([work, other]);
  const request = makeRequest({ capabilities: {
    mcp: { enabled: true, allowedToolIds: ['work:launch', 'other:launch'], clientTokens: {} },
  } });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const descriptors = await adapter.listTools();
  const instructions = adapter.mcpInstructions();
  const workDescriptor = descriptors.find(item => item.name === 'mcp__work__launch');
  const otherDescriptor = descriptors.find(item => item.name === 'mcp__other__launch');
  assert.deepStrictEqual(instructions.map(item => item.id), ['work']);
  assert.ok(instructions[0].instructions.includes(work.usageInstructions));
  assert.strictEqual(workDescriptor.description.includes(work.usageInstructions), false);
  assert.strictEqual(otherDescriptor.description.includes(work.usageInstructions), false,
    'one MCP server usage rule must not leak into another MCP server');
}

async function testAgentToolRuntimeCarriesMcpInstructionsOnce() {
  const work = plugin('work', {
    businessDescriptionText: '工单处理服务。',
    usageInstructions: '该服务返回任务编号后立即结束本轮。',
    tools: [tool('run', { risk: 'write' })],
  });
  const service = makePluginService([work]);
  const request = makeRequest({ capabilities: { mcp: { enabled: true, allowedToolIds: ['work:run'], clientTokens: {} } } });
  const runtime = createAgentToolRuntime({ pluginService: service, request });
  const listed = await runtime.listTools();
  assert.deepStrictEqual(listed.mcpInstructions, [{
    id: 'work',
    label: 'work',
    businessDescription: '工单处理服务。',
    instructions: work.usageInstructions,
  }]);
  const toolDescriptor = listed.functionTools.find(item => item.name === 'mcp__work__run');
  assert.ok(toolDescriptor);
  assert.strictEqual(toolDescriptor.description.includes(work.usageInstructions), false,
    'tool definitions must not repeat MCP-level instructions');
  assert.strictEqual(toolDescriptor.description.includes('工单处理服务。'), false,
    'tool definitions must not repeat the MCP business description');
}

async function testMcpMultipleServersExposeDirectlyWithinBudgetAndSelectOnlyWhenOverBudget() {
  const orders = plugin('orders', {
    label: 'AuthineX',
    businessDescriptionText: '订单与工单',
    tools: [tool('query', { title: '查询工单' })],
  });
  const crm = plugin('crm', {
    label: 'CRM',
    businessDescriptionText: '客户资料',
    tools: [tool('lookup', { title: '查询客户' })],
  });
  const service = makePluginService([orders, crm]);
  const request = makeRequest({
    capabilities: { mcp: { enabled: true, allowedToolIds: ['orders:query', 'crm:lookup'], clientTokens: {} } },
  });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const descriptors = await adapter.listTools();
  assert.deepStrictEqual(
    descriptors.map(item => item.name),
    ['mcp__orders__query', 'mcp__crm__lookup'],
    'a small MCP directory within the 512 KiB / 128-tool budget must be exposed directly without a selector round',
  );
  assert.ok(!descriptors.some(item => item.name === SELECT_SERVER_TOOL));
  const ordersDescriptor = descriptors.find(item => item.name === 'mcp__orders__query');
  const crmDescriptor = descriptors.find(item => item.name === 'mcp__crm__lookup');
  assert.ok(ordersDescriptor && crmDescriptor);
  assert.strictEqual(ordersDescriptor.description.includes('订单与工单'), false,
    'direct MCP business descriptions must not be repeated in tool definitions');
  assert.strictEqual(crmDescriptor.description.includes('客户资料'), false,
    'direct MCP business descriptions must not be repeated in tool definitions');
  const directInstructions = adapter.mcpInstructions();
  assert.deepStrictEqual(directInstructions.map(item => item.id), ['orders', 'crm']);
  assert.strictEqual(directInstructions[0].businessDescription, '订单与工单');
  assert.strictEqual(directInstructions[1].businessDescription, '客户资料');
  assert.strictEqual(ordersDescriptor.serverName, 'AuthineX');
  assert.strictEqual(ordersDescriptor.toolName, 'query');
  const ordersResult = await adapter.execute({ name: 'mcp__orders__query', args: { id: '1' } });
  assert.strictEqual(ordersResult.display.serverName, 'AuthineX');
  assert.strictEqual(ordersResult.display.toolName, 'query');
  await adapter.execute({ name: 'mcp__crm__lookup', args: { id: '2' } });
  assert.strictEqual(service.calls.at(-1).toolId, 'crm:lookup');

  const { adapter: largeAdapter } = makeLargeMultiServerFixture();
  const selectorOnly = await largeAdapter.listTools();
  assert.deepStrictEqual(selectorOnly.map(item => item.name), [SELECT_SERVER_TOOL]);
  assert.ok(selectorOnly[0].description.includes('AuthineX'));
  assert.ok(selectorOnly[0].description.includes('业务说明：订单与工单'));
  assert.ok(selectorOnly[0].description.includes('CRM'));
  assert.ok(selectorOnly[0].description.includes('业务说明：客户资料'));
  assert.strictEqual(selectorOnly[0].description.includes('业务范围'), false);

  await largeAdapter.execute({ name: SELECT_SERVER_TOOL, args: { server_id: 'orders' } });
  const selected = await largeAdapter.listTools();
  assert.ok(selected.some(item => item.name === SELECT_SERVER_TOOL));
  assert.ok(selected.some(item => item.name === 'mcp__orders__order_001'));
  assert.ok(!selected.some(item => item.name === 'mcp__crm__customer_001'), 'tools from unselected MCPs must stay hidden');
  const toolResult = await largeAdapter.execute({ name: 'mcp__orders__order_001', args: { id: '1' } });
  assert.strictEqual(toolResult.display.serverName, 'AuthineX');
  await expectReject(
    largeAdapter.execute({ name: 'mcp__crm__customer_001', args: { id: '2' } }),
    error => error.code === 'PLUGIN_SERVER_SELECTION_INVALID' && error.fatal === true,
    'an unselected MCP tool must not run before the server is selected',
  );
}

async function testMcpSelectedServerToolsKeepGuidanceFirstAndMarkPollingTools() {
  const guidance = '只查 Java 后端；已有类名或方法名时优先精确检索，不要反复更换近义词。';
  const orders = plugin('orders', {
    label: 'AuthineX',
    businessDescriptionText: '源码检索与版本分析。' + '乙'.repeat(500),
    tools: [
      tool('search_java', { title: '检索 Java 源码', description: guidance }),
      tool('task_status', {
        title: '查询任务状态',
        description: '查询后台任务状态，可传 waitSeconds 长轮询等待终态。',
        repeatPolicy: 'polling',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: { type: 'string' },
            waitSeconds: { type: 'integer' },
          },
          required: ['taskId'],
          additionalProperties: false,
        },
      }),
    ],
  });
  const crm = plugin('crm', {
    label: 'CRM',
    businessDescriptionText: '客户资料',
    tools: [tool('lookup', { title: '查询客户' })],
  });
  const service = makePluginService([orders, crm]);
  const request = makeRequest({
    capabilities: {
      mcp: {
        enabled: true,
        allowedToolIds: ['orders:search_java', 'orders:task_status', 'crm:lookup'],
        clientTokens: {},
      },
    },
  });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const descriptors = await adapter.listTools();
  assert.ok(!descriptors.some(item => item.name === SELECT_SERVER_TOOL), 'small multi-server catalogs must not force a selection round');
  const search = descriptors.find(item => item.name === 'mcp__orders__search_java');
  const status = descriptors.find(item => item.name === 'mcp__orders__task_status');
  assert.ok(search && status);
  assert.ok(search.description.startsWith(guidance), 'tool-specific guidance must appear before repeated server context');
  assert.ok(search.description.includes('所属 MCP：AuthineX'));
  assert.strictEqual(search.description.includes('业务说明'), false,
    'the selected MCP business description must live in the service guidance, not every tool');
  const instructions = adapter.mcpInstructions();
  assert.deepStrictEqual(instructions.map(item => item.id), ['orders', 'crm']);
  assert.strictEqual(instructions[0].businessDescription, '源码检索与版本分析。' + '乙'.repeat(500));
  assert.strictEqual(instructions[1].businessDescription, '客户资料');
  assert.strictEqual(search.description.includes('业务范围'), false);
  assert.ok(search.description.length < 1000, 'tool descriptions must stay compact');
  assert.strictEqual(search.repeatPolicy, undefined);
  assert.strictEqual(status.repeatPolicy, 'polling', 'only an explicit repeatPolicy may mark a tool as polling; waitSeconds alone must not guess');
}

async function testMcpMultipleServersReplaceActiveBatchWhenSwitching() {
  const { adapter, orders, crm } = makeLargeMultiServerFixture();
  orders.usageInstructions = '订单服务使用规范。';
  orders.serverInstructions = '订单服务端说明。';
  let descriptors = await adapter.listTools();
  assert.deepStrictEqual(descriptors.map(item => item.name), [SELECT_SERVER_TOOL]);
  assert.deepStrictEqual(adapter.mcpInstructions(), [], 'MCP instructions must wait until a server is selected');
  assert.ok(descriptors[0].description.includes('AuthineX'));
  assert.ok(descriptors[0].description.includes('订单与工单'));
  assert.ok(descriptors[0].description.includes('CRM'));
  assert.ok(descriptors[0].description.includes('请按用户问题、各服务的业务说明选择'),
    'the first selector round must ask the model to choose a service');
  await adapter.execute({ name: SELECT_SERVER_TOOL, args: { server_id: 'orders' } });
  descriptors = await adapter.listTools();
  assert.strictEqual(descriptors.length, 71);
  assert.ok(descriptors.some(item => item.name === 'mcp__orders__order_001'));
  assert.ok(!descriptors.some(item => item.name === 'mcp__crm__customer_001'));
  const ordersSelector = descriptors.find(item => item.name === SELECT_SERVER_TOOL);
  assert.ok(ordersSelector);
  assert.strictEqual(ordersSelector.description.includes('订单与工单'), false,
    'the active server business description must not be repeated in the selector');
  assert.ok(ordersSelector.description.includes('客户资料'),
    'other MCP services must keep their business descriptions for switching');
  assert.ok(ordersSelector.description.includes('当前已选择 MCP 服务'),
    'an active selector must not ask the model to choose a service again');
  assert.strictEqual(ordersSelector.description.includes('请按用户问题、各服务的业务说明选择'), false,
    'an active selector must describe switching or paging, not initial selection');
  const ordersInstructions = adapter.mcpInstructions();
  assert.deepStrictEqual(ordersInstructions.map(item => item.id), ['orders']);
  assert.strictEqual(ordersInstructions[0].businessDescription, '订单与工单');
  assert.ok(ordersInstructions[0].instructions.includes(orders.usageInstructions));
  assert.ok(ordersInstructions[0].instructions.includes(orders.serverInstructions));
  assert.strictEqual(descriptors.find(item => item.name === 'mcp__orders__order_001').description.includes('订单与工单'), false,
    'the selected server business description must not be repeated in its tools');
  await adapter.execute({ name: SELECT_SERVER_TOOL, args: { server_id: 'crm' } });
  descriptors = await adapter.listTools();
  assert.strictEqual(descriptors.length, 61);
  assert.ok(descriptors.some(item => item.name === 'mcp__crm__customer_001'));
  assert.ok(!descriptors.some(item => item.name === 'mcp__orders__order_001'));
  const crmSelector = descriptors.find(item => item.name === SELECT_SERVER_TOOL);
  assert.ok(crmSelector);
  assert.strictEqual(crmSelector.description.includes('客户资料'), false,
    'the newly active server business description must not be repeated in the selector');
  assert.ok(crmSelector.description.includes('订单与工单'),
    'the previous server must remain selectable with its business description');
  assert.ok(crmSelector.description.includes('当前已选择 MCP 服务'),
    'the selector must remain in switching mode after changing services');
  const crmInstructions = adapter.mcpInstructions();
  assert.deepStrictEqual(crmInstructions, [{
    id: 'crm',
    label: 'CRM',
    businessDescription: '客户资料',
  }], 'switching MCPs must replace the round instructions');
  await expectReject(
    adapter.execute({ name: 'mcp__orders__order_001', args: {} }),
    error => error.code === 'PLUGIN_SERVER_SELECTION_INVALID' && error.fatal === true,
    'the previously active server batch must be replaced when switching services',
  );
  await adapter.execute({ name: SELECT_SERVER_TOOL, args: { server_id: 'orders' } });
  descriptors = await adapter.listTools();
  assert.strictEqual(descriptors.length, 71);
  assert.ok(descriptors.some(item => item.name === 'mcp__orders__order_001'));
}

async function testAgentKernelReselectsMcpServerAfterSwitchingAway() {
  const { request, adapter, service } = makeLargeMultiServerFixture();
  const selections = ['orders', 'crm', 'orders'];
  const result = await runAgentKernel({
    request,
    toolRuntime: adapter,
    driver: {
      createSession() {
        return {
          runTurn({ round, tools }) {
            const server = selections[round - 1];
            if (server) {
              return { text: '', functionCalls: [{
                callId: `select_${round}`, name: SELECT_SERVER_TOOL, arguments: JSON.stringify({ server_id: server }),
              }] };
            }
            if (round === 4) {
              const name = 'mcp__orders__order_001';
              assert.ok(tools.some(item => item.name === name), 'returning to orders must restore its live tool batch');
              assert.ok(!tools.some(item => item.name === 'mcp__crm__customer_001'));
              return { text: '', functionCalls: [{ callId: 'order', name, arguments: '{}' }] };
            }
            return { text: '已查询订单', functionCalls: [] };
          },
        };
      },
    },
  });
  assert.strictEqual(result.toolCalls, 4);
  assert.deepStrictEqual(service.calls.map(call => call.toolId), ['orders:order_001']);
}

async function testMcpRepeatSelectionOfActiveBatchReturnsGuidanceWithoutReset() {
  const { adapter } = makeLargeMultiServerFixture();
  const first = JSON.parse((await adapter.execute({ name: SELECT_SERVER_TOOL, args: { server_id: 'orders' } })).content);
  assert.strictEqual(first.selected_server_id, 'orders');
  assert.strictEqual(first.already_active, undefined);
  const repeated = JSON.parse((await adapter.execute({ name: SELECT_SERVER_TOOL, args: { server_id: 'orders' } })).content);
  assert.strictEqual(repeated.already_active, true);
  assert.ok(repeated.guidance.includes('不要重复调用 mcp_select_server'));
  assert.strictEqual(repeated.batch.offset, 0);
  let descriptors = await adapter.listTools();
  assert.strictEqual(descriptors.length, 71);
  assert.ok(descriptors.some(item => item.name === 'mcp__orders__order_001'));
  assert.ok(!descriptors.some(item => item.name === 'mcp__crm__customer_001'));
  await adapter.execute({ name: SELECT_SERVER_TOOL, args: { server_id: 'crm' } });
  descriptors = await adapter.listTools();
  assert.strictEqual(descriptors.length, 61);
  assert.ok(descriptors.some(item => item.name === 'mcp__crm__customer_001'));
}

async function testMcpFailsClosedWhenSelectedToolsCannotAllLoad() {
  const orders = plugin('orders', {
    tools: [tool('query'), tool('close', { title: '关闭工单', risk: 'destructive' })],
  });
  const service = makePluginService([orders]);
  const resolveCached = service.resolveSelectedTools.bind(service);
  service.resolveSelectedTools = toolIds => resolveCached(toolIds.filter(toolId => toolId !== 'orders:close'));
  service.ensureTools = async () => { throw new Error('remote tools/list failed'); };
  const request = makeRequest({
    capabilities: { mcp: { enabled: true, allowedToolIds: ['orders:query', 'orders:close'], clientTokens: {} } },
  });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const error = await expectReject(
    adapter.listTools(),
    caught => caught?.code === 'PLUGINS_UNAVAILABLE' && caught?.fatal === true,
    'partial MCP tool loading must fail closed',
  );
  assert.strictEqual(error.userMessage, '已选择的 MCP 工具当前无法全部加载，请检查插件配置和账号 Token 后重试。');
  assert.ok(!error.userMessage.includes('模型'));
  assert.ok(error.cause instanceof Error, 'refresh failure must be preserved as internal cause');
}

async function testMcpReconcilesRemovedToolsAfterReadyCatalogRefresh() {
  const schema = { type: 'object', properties: {}, additionalProperties: false };
  const service = createPluginService({
    initialConfig: {
      mcpServers: {
        authinex: { type: 'http', url: 'https://mcp.example.com/authinex', authMode: 'none' },
      },
    },
    discoveryTtlMs: 0,
    assertUrl: async () => true,
    async fetchImpl(url, { body }) {
      const { id, method } = JSON.parse(body);
      if (method === 'notifications/initialized') return new Response('', { status: 202 });
      const result = method === 'tools/list'
        ? { tools: [{ name: 'search_kb', description: 'Search', inputSchema: schema, annotations: { readOnlyHint: true } }] }
        : { capabilities: {} };
      return Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'Mcp-Session-Id': 'authinex-session' } });
    },
  });
  const request = makeRequest({
    capabilities: {
      mcp: {
        enabled: true,
        allowedToolIds: ['authinex:search_kb', 'authinex:nexus_publish_trigger'],
        clientTokens: {},
      },
    },
  });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const descriptors = await adapter.listTools();
  assert.deepStrictEqual(
    descriptors.map(item => item.toolName),
    ['search_kb'],
    'removed tools in a refreshed ready catalog must not block valid explicit selections',
  );
}

async function testMcpCatalogMigrationCarriesForwardNewReadTools() {
  const schema = { type: 'object', properties: {}, additionalProperties: false };
  const remoteTools = [
    { name: 'search_kb', description: 'Search', inputSchema: schema, annotations: { readOnlyHint: true } },
    { name: 'discover_tools', description: 'Discover', inputSchema: schema, annotations: { readOnlyHint: true } },
    { name: 'invoke_tool', description: 'Invoke', inputSchema: schema, annotations: { readOnlyHint: true } },
    { name: 'write_tool', description: 'Write', inputSchema: schema, annotations: { readOnlyHint: false } },
    { name: 'create_ticket', description: 'Create ticket', inputSchema: schema, annotations: { destructiveHint: true } },
  ];
  const service = createPluginService({
    initialConfig: {
      mcpServers: {
        authinex: { type: 'http', url: 'https://mcp.example.com/authinex', authMode: 'none' },
      },
    },
    discoveryTtlMs: 0,
    assertUrl: async () => true,
    async fetchImpl(_url, { body }) {
      const { id, method } = JSON.parse(body);
      if (method === 'notifications/initialized') return new Response('', { status: 202 });
      const result = method === 'tools/list' ? { tools: remoteTools } : { capabilities: {} };
      return Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'Mcp-Session-Id': 'authinex-session' } });
    },
  });
  const request = makeRequest({
    capabilities: {
      mcp: {
        enabled: true,
        allowedToolIds: ['authinex:search_kb', 'authinex:removed_tool'],
        clientTokens: {},
      },
    },
  });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const descriptors = await adapter.listTools();
  assert.deepStrictEqual(
    descriptors.map(item => item.toolName),
    ['search_kb', 'discover_tools', 'invoke_tool'],
    'a catalog migration must carry forward newly added default read-only tools without enabling new write tools',
  );
}

async function testMcpCatalogMigrationPreservesOmittedToolsWithoutStaleSelection() {
  const schema = { type: 'object', properties: {}, additionalProperties: false };
  const remoteTools = [
    { name: 'search_kb', description: 'Search', inputSchema: schema, annotations: { readOnlyHint: true } },
    { name: 'discover_tools', description: 'Discover', inputSchema: schema, annotations: { readOnlyHint: true } },
  ];
  const service = createPluginService({
    initialConfig: {
      mcpServers: {
        authinex: { type: 'http', url: 'https://mcp.example.com/authinex', authMode: 'none' },
      },
    },
    discoveryTtlMs: 0,
    assertUrl: async () => true,
    async fetchImpl(_url, { body }) {
      const { id, method } = JSON.parse(body);
      if (method === 'notifications/initialized') return new Response('', { status: 202 });
      const result = method === 'tools/list' ? { tools: remoteTools } : { capabilities: {} };
      return Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'Mcp-Session-Id': 'authinex-session' } });
    },
  });
  const request = makeRequest({
    capabilities: {
      mcp: {
        enabled: true,
        allowedToolIds: ['authinex:search_kb'],
        clientTokens: {},
      },
    },
  });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const descriptors = await adapter.listTools();
  assert.deepStrictEqual(
    descriptors.map(item => item.toolName),
    ['search_kb'],
    'without a stale selected tool, an explicit selection must remain explicit',
  );
}

async function testMcpCatalogMigrationForcesRefreshOfStaleDiscoveryCache() {
  const schema = { type: 'object', properties: {}, additionalProperties: false };
  let remoteTools = [
    { name: 'search_kb', description: 'Search', inputSchema: schema, annotations: { readOnlyHint: true } },
  ];
  let fetchCount = 0;
  const service = createPluginService({
    initialConfig: {
      mcpServers: {
        authinex: { type: 'http', url: 'https://mcp.example.com/authinex', authMode: 'none' },
      },
    },
    discoveryTtlMs: 60000,
    assertUrl: async () => true,
    async fetchImpl(_url, { body }) {
      const { id, method } = JSON.parse(body);
      if (method === 'notifications/initialized') return new Response('', { status: 202 });
      if (method === 'tools/list') fetchCount += 1;
      const result = method === 'tools/list' ? { tools: remoteTools } : { capabilities: {} };
      return Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'Mcp-Session-Id': 'authinex-session' } });
    },
  });
  await service.ensureTools();
  remoteTools = [
    { name: 'search_kb', description: 'Search', inputSchema: schema, annotations: { readOnlyHint: true } },
    { name: 'discover_tools', description: 'Discover', inputSchema: schema, annotations: { readOnlyHint: true } },
  ];
  const request = makeRequest({
    capabilities: {
      mcp: {
        enabled: true,
        allowedToolIds: ['authinex:search_kb', 'authinex:removed_tool'],
        clientTokens: {},
      },
    },
  });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const descriptors = await adapter.listTools();
  assert.deepStrictEqual(
    descriptors.map(item => item.toolName),
    ['search_kb', 'discover_tools'],
    'stale selected tools must force a fresh MCP discovery and recache the changed catalog',
  );
  assert.ok(fetchCount >= 2, 'force refresh must bypass the stale discovery cache');
}

async function testMcpFailsClosedWhenAllSelectedToolsWereRemoved() {
  const orders = plugin('orders', { tools: [tool('query')] });
  const service = makePluginService([orders]);
  service.publicPlugins = () => [orders];
  const request = makeRequest({
    capabilities: { mcp: { enabled: true, allowedToolIds: ['orders:removed'], clientTokens: {} } },
  });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  await expectReject(
    adapter.listTools(),
    caught => caught?.code === 'PLUGINS_UNAVAILABLE' && caught?.fatal === true,
    'a selection whose tools were all removed must fail closed instead of silently disabling MCP',
  );
}

async function testMcpFailsClosedWhenSelectedServerRemainsUnavailable() {
  const service = createPluginService({
    initialConfig: {
      mcpServers: {
        authinex: { type: 'http', url: 'https://mcp.example.com/authinex', authMode: 'none' },
      },
    },
    discoveryTtlMs: 0,
    assertUrl: async () => true,
    async fetchImpl() {
      throw new Error('network unavailable');
    },
  });
  const request = makeRequest({
    capabilities: {
      mcp: { enabled: true, allowedToolIds: ['authinex:search_kb'], clientTokens: {} },
    },
  });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  await expectReject(
    adapter.listTools(),
    caught => caught?.code === 'PLUGINS_UNAVAILABLE' && caught?.fatal === true,
    'an unavailable selected MCP server must still fail closed',
  );
}

async function testMcpRejectsUnselectedUnauthorizedAndInvalidSelection() {
  const { adapter } = makeLargeMultiServerFixture();
  await adapter.listTools();
  await expectReject(adapter.execute({ name: 'mcp__orders__order_001', args: {} }), error => error.code === 'PLUGIN_SERVER_SELECTION_INVALID' && error.fatal === true);
  await expectReject(adapter.execute({ name: 'mcp__missing__query', args: {} }), error => error.code === 'PLUGIN_TOOL_NOT_AUTHORIZED' && error.fatal === true);
  const invalidSelection = await expectReject(adapter.execute({ name: SELECT_SERVER_TOOL, args: { server_id: 'missing' } }), error => error.code === 'PLUGIN_SERVER_SELECTION_INVALID');
  assert.strictEqual(invalidSelection.userMessage, 'AI 请求了当前不可用的功能，请重试；如果反复失败，请检查插件配置或切换更强模型。');
  await adapter.execute({ name: SELECT_SERVER_TOOL, args: { server_id: 'orders' } });
  await expectReject(adapter.execute({ name: 'mcp__orders__order_001', args: {}, signal: { aborted: true } }), error => error.name === 'AbortError' && error.code === 'AGENT_CANCELLED');
}

async function testMcpClientAuthUsesPerRequestUserTokenAndNeverServerToken() {
  const clientServer = plugin('auth', {
    label: '用户服务',
    auth: { type: 'client', testToken: 'test-token' },
    tools: [tool('me')],
  });
  const service = makePluginService([clientServer]);
  let request = makeRequest({ capabilities: { mcp: { enabled: true, allowedToolIds: ['auth:me'], clientTokens: {} } } });
  let adapter = createMcpToolAdapter({ pluginService: service, request });
  await adapter.listTools();
  await expectReject(adapter.execute({ name: 'mcp__auth__me', args: {} }), error => error.code === 'PLUGIN_CLIENT_TOKEN_REQUIRED' && error.fatal === true);
  request = makeRequest({ capabilities: { mcp: { enabled: true, allowedToolIds: ['auth:me'], clientTokens: { 'mcp-auth': 'Bearer user-token-1' } } } });
  adapter = createMcpToolAdapter({ pluginService: service, request });
  await adapter.listTools();
  await adapter.execute({ name: 'mcp__auth__me', args: {} });
  assert.strictEqual(service.calls.at(-1).context.clientToken, 'user-token-1', 'a pasted Bearer prefix must be removed before MCP calls');
  assert.notStrictEqual(service.calls.at(-1).context.clientToken, 'test-token');
}

async function testMcpClientFirstAuthAllowsServerFallbackAndPrefersUserToken() {
  const clientFirstServer = plugin('auth', {
    label: '优先用户服务',
    auth: { type: 'client-first', token: 'server-fallback-token' },
    tools: [tool('me')],
  });
  const service = makePluginService([clientFirstServer]);
  let request = makeRequest({ capabilities: { mcp: { enabled: true, allowedToolIds: ['auth:me'], clientTokens: {} } } });
  let adapter = createMcpToolAdapter({ pluginService: service, request });
  await adapter.listTools();
  await adapter.execute({ name: 'mcp__auth__me', args: {} });
  assert.strictEqual(service.calls.at(-1).context.clientToken, '',
    'missing user token must be forwarded as empty so plugin.service can fall back to the server token');

  request = makeRequest({
    capabilities: {
      mcp: {
        enabled: true,
        allowedToolIds: ['auth:me'],
        clientTokens: { 'mcp-auth': 'Bearer user-token-1' },
      },
    },
  });
  adapter = createMcpToolAdapter({ pluginService: service, request });
  await adapter.listTools();
  await adapter.execute({ name: 'mcp__auth__me', args: {} });
  assert.strictEqual(service.calls.at(-1).context.clientToken, 'user-token-1',
    'a provided user token must be normalized and forwarded for client-first auth');
}

function testMcpFailureMappingDistinguishesUnauthorizedAndForbidden() {
  const unauthorized = mcpFailureFrom({ code: 'MCP_AUTH_FAILED', statusCode: 401, message: 'raw upstream error' }, '奥哲PMO系统');
  assert.strictEqual(unauthorized.code, 'PLUGIN_AUTH_FAILED');
  assert.strictEqual(unauthorized.statusCode, 401);
  assert.strictEqual(unauthorized.fatal, true);
  assert.match(unauthorized.userMessage, /确认.*Token/);
  assert.ok(!unauthorized.userMessage.includes('raw upstream'));

  const forbidden = mcpFailureFrom({ code: 'MCP_AUTH_FAILED', statusCode: 403, message: 'raw upstream error' }, '奥哲PMO系统');
  assert.strictEqual(forbidden.code, 'PLUGIN_AUTH_FAILED');
  assert.strictEqual(forbidden.statusCode, 403);
  assert.strictEqual(forbidden.fatal, true);
  assert.match(forbidden.userMessage, /权限/);
  assert.ok(!forbidden.userMessage.includes('raw upstream'));
}

function testMcpFailureMappingPreservesSafeUpstreamDiagnostic() {
  const mapped = mcpFailureFrom({
    code: 'MCP_HTTP_ERROR',
    statusCode: 500,
    upstreamStatus: 500,
    upstreamCode: 'E_PMO',
    upstreamMessage: 'database timeout Bearer abcdefghijklmnop api_key=secret-value',
    message: 'MCP 插件 PMO 返回 500',
  }, 'PMO');
  assert.strictEqual(mapped.code, 'MCP_HTTP_ERROR');
  assert.strictEqual(mapped.statusCode, 502);
  assert.strictEqual(mapped.fatal, false);
  assert.strictEqual(mapped.upstreamStatus, 500);
  assert.strictEqual(mapped.upstreamCode, 'E_PMO');
  assert.match(mapped.upstreamMessage, /\[redacted\]/);
  assert.ok(!mapped.upstreamMessage.includes('abcdefghijklmnop'));
  assert.ok(!mapped.upstreamMessage.includes('secret-value'));
  assert.match(mapped.toolMessage, /database timeout/,
    'recoverable MCP HTTP failures must pass their safe upstream reason back to the model');
  assert.match(mapped.toolMessage, /不要重复相同调用/);
  assert.ok(!mapped.toolMessage.includes('abcdefghijklmnop'));
  assert.ok(!mapped.message.includes('abcdefghijklmnop'));

  const network = mcpFailureFrom({ code: 'MCP_TOOL_FAILED', message: 'socket hang up' }, 'PMO');
  assert.strictEqual(network.upstreamMessage, 'socket hang up',
    'a network error without structured upstream details must retain its safe reason');

  const toolError = mcpFailureFrom({
    code: 'MCP_TOOL_ERROR',
    upstreamMessage: 'Invalid tool parameters: fieldFilters op must be Eq or Like: Gt token=top-secret',
    message: 'MCP 插件 PMO 调用失败',
  }, 'PMO');
  assert.strictEqual(toolError.fatal, false);
  assert.match(toolError.toolMessage, /fieldFilters op must be Eq or Like: Gt/,
    'the model must receive the actionable MCP parameter error instead of only a generic failure');
  assert.match(toolError.toolMessage, /不要重复相同调用/);
  assert.ok(!toolError.toolMessage.includes('top-secret'));
}

async function testMcpToolsDefaultEnabledDoesNotRestrictExplicitSelection() {
  const orders = plugin('orders', {
    tools: [tool('query')],
    toolsDefaultEnabled: false,
  });
  const service = makePluginService([orders]);
  const request = makeRequest({
    capabilities: { mcp: { enabled: true, allowedToolIds: ['orders:query'], clientTokens: {} } },
  });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const descriptors = await adapter.listTools();
  assert.deepStrictEqual(descriptors.map(item => item.name), ['mcp__orders__query'],
    'admin toolsDefaultEnabled=false must not hide an explicitly selected tool');
  await adapter.execute({ name: 'mcp__orders__query', args: {} });
  assert.strictEqual(service.calls.at(-1).toolId, 'orders:query');
}

async function testMcpRejectsNonMcpSelectionAndKeepsNamesSafeAndStable() {
  const httpPlugin = {
    id: 'legacy',
    type: 'http',
    label: 'Legacy',
    connectionId: 'legacy',
    availability: 'ready',
    auth: { type: 'none' },
    tools: [tool('ping')],
  };
  const service = makePluginService([httpPlugin]);
  const request = makeRequest({ capabilities: { mcp: { enabled: true, allowedToolIds: ['legacy:ping'] } } });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  await expectReject(
    adapter.listTools(),
    error => error.code === 'PLUGINS_UNAVAILABLE' && error.fatal === true,
    'a selected MCP tool id that resolves to a non-MCP plugin must fail closed',
  );
  const longName = namespacedToolName('server-with-a-long-name', 'tool-with-a-very-long-name-that-would-exceed-the-limit');
  assert.ok(longName.length <= 64);
  assert.strictEqual(longName, namespacedToolName('server-with-a-long-name', 'tool-with-a-very-long-name-that-would-exceed-the-limit'));
  assert.notStrictEqual(longName, namespacedToolName('server-with-a-long-name', 'tool-with-another-very-long-name-that-would-exceed'));
}

function imageResource(id, overrides = {}) {
  return {
    id,
    type: 'image',
    name: overrides.name || `${id}.png`,
    mime: 'image/png',
    source: overrides.source || 'current',
    data: PNG_DATA_URL,
  };
}

function existingImageArtifacts(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `existing_img_${index + 1}`,
    filename: `existing-${index + 1}.png`,
    mime: 'image/png',
    kind: 'image',
    width: 1,
    height: 1,
    byteLength: 1,
  }));
}

function makeImageJobRunner(captured) {
  return async (job, options) => {
    const index = captured.length;
    captured.push({
      job,
      options,
    });
    job.status = 'done';
    job.data = { data: [{ b64_json: uniquePngBase64(index) }] };
    return job;
  };
}

function testImageToolUsesGptImageCompatibleParameterEnums() {
  const gptAdapter = createImageToolAdapter({
    request: makeRequest({ model: { chat: 'deepseek-pro', image: 'gpt-image-2.6' } }),
  });
  for (const descriptor of gptAdapter.listTools()) {
    assert.deepStrictEqual(descriptor.inputSchema.properties.quality.enum, ['auto', 'low', 'medium', 'high'],
      'gpt-image models must only be offered their supported quality values');
    assert.deepStrictEqual(descriptor.inputSchema.properties.background.enum, ['auto', 'transparent', 'opaque'],
      'gpt-image models must only be offered their supported background values');
  }
  const generic = createImageToolAdapter({
    request: makeRequest({ model: { chat: 'deepseek-pro', image: 'image-model' } }),
  }).listTools()[0];
  assert.ok(generic.inputSchema.properties.quality.enum.includes('hd'));
  assert.ok(generic.inputSchema.properties.background.enum.includes('white'));
}

function testImageToolsKeepBatchArgumentsInTheSchemaAndActionsInTheDescription() {
  const descriptors = createImageToolAdapter({ request: makeRequest() }).listTools();
  assert.deepStrictEqual(descriptors.map(item => item.name), ['image_generate', 'image_edit']);
  for (const { description, inputSchema } of descriptors) {
    assert.ok(description.length <= 200, 'avoid repeating the batch contract in each image tool description');
    assert.ok(!description.includes('task_count') && !description.includes('image_only'));
    const { count, task_count, image_only, prompts } = inputSchema.properties;
    assert.match(count.description, /可选本批张数.*prompts.*为准/);
    assert.match(task_count.description, /总.*不是.*本批/);
    assert.match(image_only.description, /纯图.*true.*超限.*false/);
    assert.match(prompts.description, /本条.*不能重复.*序号|实质差异.*不能重复.*序号/);
    assert.strictEqual(prompts.maxItems, contract.AGENT_IMAGE_TASK_MAX);
    assert.match(prompts.description, /一次提交.*服务端.*分批/);
    assert.doesNotMatch(description + prompts.description, /多次调用/);
  }
  const editDescriptor = descriptors.find(item => item.name === 'image_edit');
  assert.match(editDescriptor.description, /不要重复/);
  assert.match(editDescriptor.inputSchema.properties.reference_image_ids.description, /不要填写 target_image_id/);
  assert.match(editDescriptor.inputSchema.properties.mask_image_id.description, /不能与 target_image_id 相同/);
}

async function testImageToolGeneratesMultipleArtifactsWithoutLeakingBytesOrUrls() {
  const captured = [];
  const resources = [];
  const artifacts = [];
  const delivered = [];
  let changed = 0;
  const request = makeRequest({
    model: { chat: 'gpt-test', image: 'image-model' },
    options: { reasoningEnabled: false, imageSize: '1024x1024', imageStylePrompt: '水彩风格' },
  });
  const imageCapability = { sentinel: true };
  const adapter = createImageToolAdapter({
    request,
    resources,
    artifacts,
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    imageCapability,
    onArtifactsReady: staged => { changed += 1; delivered.push(...staged); },
    runImageJobImpl: makeImageJobRunner(captured),
  });
  const descriptors = adapter.listTools();
  assert.ok(descriptors.some(item => item.name === 'image_generate'));
  assert.ok(descriptors.some(item => item.name === 'image_edit'));
  const generateDescriptor = descriptors.find(item => item.name === 'image_generate');
  const editDescriptor = descriptors.find(item => item.name === 'image_edit');
  assert.ok(generateDescriptor.description.includes('仅当最后一条用户消息明确要求生成图片时调用'));
  assert.ok(generateDescriptor.description.includes('不得因历史消息或历史图片而调用'));
  assert.ok(editDescriptor.description.includes('仅当最后一条用户消息明确要求编辑图片时调用'));
  assert.ok(editDescriptor.description.includes('不得因历史消息或历史图片而调用'));
  for (const descriptor of [generateDescriptor, editDescriptor]) {
    assert.strictEqual(descriptor.inputSchema.properties.count.minimum, 1);
    assert.strictEqual(descriptor.inputSchema.properties.task_count.minimum, 1);
    assert.strictEqual(descriptor.inputSchema.properties.count.maximum, contract.AGENT_IMAGE_PER_CALL_MAX);
    assert.strictEqual(descriptor.inputSchema.properties.task_count.maximum, contract.AGENT_IMAGE_TASK_MAX);
    assert.ok(descriptor.inputSchema.required.includes('task_count'),
      'image tool schemas must request the task total so the waiting panel can show it immediately');
    assert.ok(!descriptor.inputSchema.required.includes('prompts'),
      'image tool schemas must not force a wrapper prompts array for single-image calls');
    assert.strictEqual(descriptor.inputSchema.properties.prompts.type, 'array');
    assert.strictEqual(descriptor.inputSchema.properties.prompts.maxItems, contract.AGENT_IMAGE_TASK_MAX);
    assert.strictEqual(descriptor.inputSchema.properties.prompts.items.type, 'string');
  }
  const result = await adapter.execute({
    name: 'image_generate',
    args: {
      prompt: '画一只猫，两张图姿态不同',
      prompts: ['蜷缩睡觉', '伸懒腰'],
      count: 2,
      task_count: 16,
    },
  });
  assert.strictEqual(captured.length, 2);
  assert.strictEqual(captured[0].options.imageCapability, imageCapability,
    'image jobs must receive the shared global format capability service');
  assert.ok(captured[0].job.payload.prompt.includes('画一只猫'));
  assert.ok(captured[0].job.payload.prompt.includes('水彩风格'));
  assert.ok(captured[0].job.payload.prompt.includes('蜷缩睡觉'));
  assert.ok(captured[1].job.payload.prompt.includes('伸懒腰'));
  assert.notStrictEqual(captured[0].job.payload.prompt, captured[1].job.payload.prompt,
    'concurrent image jobs must not reuse the same concrete prompt');
  assert.strictEqual(captured[0].job.payload.size, '1024x1024');
  assert.strictEqual(artifacts.length, 2);
  assert.strictEqual(resources.length, 0, 'generated results must not become server-retained resources for same-run editing');
  assert.ok(artifacts.every(item => !Object.prototype.hasOwnProperty.call(item, 'buffer')), 'job artifact metadata must not retain image buffers');
  assert.strictEqual(delivered.length, 2);
  assert.ok(delivered.every(item => Buffer.isBuffer(item.buffer) && item.buffer.length > 0));
  assert.strictEqual(changed, 2, 'each ready image must trigger its own notification');
  assert.strictEqual(result.artifacts.length, 2);
  assert.ok(!result.content.includes(PNG_BASE64));
  assert.ok(!result.content.includes('http'));
  assert.ok(!JSON.stringify(result.display).includes(PNG_BASE64));
  assert.match(result.display.label, /本次 2 张/);
  assert.strictEqual(result.display.requestedCount, 2);
  assert.strictEqual(result.display.requestedTotal, 16);
  assert.strictEqual(result.display.generatedCount, 2);
  assert.strictEqual(result.display.taskLimit, 16);
  const output = JSON.parse(result.content);
  assert.strictEqual(output.generatedCount, 2);
  assert.strictEqual(output.taskGeneratedCount, 2);
  assert.strictEqual(output.taskLimit, contract.AGENT_IMAGE_TASK_MAX);
  assert.strictEqual(output.remainingCount, 14);
  assert.match(output.budgetNotice, /2 \/ 16 张/);
  assert.match(output.budgetNotice, /剩余 14 张/);
}

function testImageToolDefaultsAndGuidesConcurrentBatchesForMultiImageRequests() {
  const request = makeRequest({
    model: { chat: 'gpt-test', image: 'image-model' },
    resources: [imageResource('target_1')],
  });
  const adapter = createImageToolAdapter({
    request,
    resources: request.resources,
    artifacts: [],
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    runImageJobImpl: makeImageJobRunner([]),
  });
  const descriptors = adapter.listTools();
  for (const name of ['image_generate', 'image_edit']) {
    const descriptor = descriptors.find(item => item.name === name);
    assert.ok(!descriptor.inputSchema.required.includes('count'), name + ' must derive count from prompts instead of repeating it');
    assert.ok(!descriptor.inputSchema.required.includes('prompts'), name + ' must allow single-image calls without a wrapper array');
    assert.ok(descriptor.inputSchema.required.includes('task_count'));
    assert.ok(descriptor.inputSchema.required.includes('image_only'));
    assert.strictEqual(descriptor.inputSchema.properties.image_only.type, 'boolean');
    const mode = name === 'image_edit' ? 'edit_image' : 'image';
    const args = { prompt: '猫', count: 1, task_count: 1, ...(mode === 'edit_image' ? { target_image_id: 'target_1' } : {}) };
    for (const image_only of [true, false]) {
      assert.doesNotThrow(() => validateImageRunArgs({ ...args, image_only }, mode));
    }
    assert.throws(() => validateImageRunArgs({ ...args, image_only: 'true' }, mode),
      error => error.code === 'AGENT_INVALID_TOOL_ARGUMENTS');
    assert.match(descriptor.inputSchema.properties.count.description, /prompts.*为准/);
    assert.match(descriptor.inputSchema.properties.prompts.description, /不能重复/);
    assert.match(descriptor.inputSchema.properties.prompts.description, /每批最多/);
  }
  const fourPrompts = ['水彩风海边', '赛博朋克夜景', '黑白胶片人像', '扁平插画草地'];
  assert.strictEqual(validateImageRunArgs({ prompt: '多做几版各种风格的', prompts: fourPrompts, task_count: 4 }, 'image').count, 4);
  assert.strictEqual(validateImageRunArgs({ prompt: '生成十张', prompts: fourPrompts, task_count: 10 }, 'image').count, 4);
  assert.strictEqual(validateImageRunArgs({
    prompt: '多做几版各种风格的',
    prompts: fourPrompts,
    target_image_id: 'target_1',
    task_count: 4,
  }, 'edit_image').count, 4);
  assert.strictEqual(validateImageRunArgs({ prompt: '画一只猫' }, 'image').count, 1);
}


function testImageToolTreatsPromptsAsAuthoritativeAndExplainsBatchOverflow() {
  const prompts = ['北京', '巴黎', '伦敦', '东京'];
  const normalized = validateImageRunArgs({
    prompt: '生成16个国家首都宽屏海报',
    prompts,
    count: 16,
    task_count: 16,
    image_only: true,
  }, 'image');
  assert.strictEqual(normalized.count, 4, 'valid prompts must define the per-call batch size when count carries the task total');
  assert.strictEqual(normalized.task_count, 16);
  assert.deepStrictEqual(normalized.prompts, prompts);
  assert.strictEqual(validateImageRunArgs({
    prompt: '生成首都海报',
    prompts,
    count: 2,
    task_count: 4,
  }, 'image').count, 4, 'prompts must remain authoritative when the redundant count disagrees');

  const descriptor = createImageToolAdapter({ request: makeRequest() })
    .listTools().find(item => item.name === 'image_generate');
  assert.ok(!descriptor.inputSchema.required.includes('count'),
    'count is redundant when prompts already defines the batch');
  assert.ok(!descriptor.inputSchema.required.includes('prompts'),
    'single-image calls must not be forced to synthesize a prompts array');
  assert.ok(descriptor.inputSchema.required.includes('task_count'));
  assert.ok(descriptor.inputSchema.required.includes('image_only'));
  assert.match(descriptor.inputSchema.properties.count.description, /prompts/i);
  assert.match(descriptor.inputSchema.properties.prompts.description, /每批最多 4 张/);
  assert.match(descriptor.inputSchema.properties.task_count.description, /总.*不是.*本批/);

  assert.throws(
    () => validateImageRunArgs({ prompt: '画16张海报', count: 16, task_count: 16, image_only: true }, 'image'),
    error => error.code === 'AGENT_INVALID_TOOL_ARGUMENTS'
      && error.fatal === false
      && /prompts/.test(error.toolMessage)
      && !/分批调用/.test(error.toolMessage)
      && /逐图/.test(error.toolTraceSummary || ''),
    'a count alone must request a real plan, not more calls',
  );
}

async function testImageToolExecutesPromptDefinedBatchWhenCountCarriesTaskTotal() {
  const captured = [];
  const adapter = createImageToolAdapter({
    request: makeRequest(),
    resources: [],
    artifacts: [],
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    onArtifactsReady: () => {},
    runImageJobImpl: makeImageJobRunner(captured),
  });
  const prompts = ['北京', '巴黎', '伦敦', '东京'];
  const result = await adapter.execute({
    name: 'image_generate',
    args: { prompt: '16个国家首都宽屏海报', prompts, count: 16, task_count: 16, image_only: true },
  });
  assert.strictEqual(captured.length, 4, 'the valid four-prompt batch must run instead of failing before upstream');
  assert.strictEqual(result.artifacts.length, 4);
  assert.strictEqual(result.display.requestedCount, 4);
  assert.strictEqual(result.display.requestedTotal, 16);
  assert.strictEqual(result.display.generatedCount, 4);
  assert.strictEqual(JSON.parse(result.content).remainingCount, 12);
}

async function runCapitalPosterPlan(prompts, { existing = 0, limits = {}, args = {}, failAt = 0, onImageToolTrace } = {}) {
  const request = makeRequest({ messages: [{ role: 'user', content: '给我画16个国家真实的首都海报，我要宽屏的' }] });
  const captured = [];
  const deliveries = [];
  const running = new Map();
  const outputs = [];
  const runJob = makeImageJobRunner(captured);
  const adapter = createImageToolAdapter({
    request,
    artifacts: existingImageArtifacts(existing),
    upstream: { baseUrl: 'https://api.example.com/v1' },
    async runImageJobImpl(job, options) {
      const fail = captured.length + 1 === failAt;
      await runJob(job, options);
      if (fail) job.status = 'error';
    },
    onArtifactsReady: batch => deliveries.push(batch.map(item => item.id)),
  });
  const result = await runAgentKernel({
    request,
    toolRuntime: adapter,
    limits,
    onImageToolTrace,
    driver: {
      createSession: () => ({
        runTurn({ round, functionOutputs }) {
          if (round > 1) {
            outputs.push(...functionOutputs);
            return { text: '已处理图片请求。', functionCalls: [] };
          }
          return { text: '', functionCalls: [{
            callId: 'capitals', name: 'image_generate',
            arguments: JSON.stringify({ prompt: '真实的首都海报', size: '1536x1024', prompts, count: 16, task_count: 16, image_only: true, ...args }),
          }] };
        },
      }),
    },
    onTrace(trace) {
      for (const step of trace.steps) {
        if (step.capability === 'image' && step.status === 'running') running.set(step.id, [step.requestedCount, step.requestedTotal]);
      }
    },
  });
  return { captured, result, running, deliveries, outputs };
}

async function testImagePlanRejectsUnexpectedFieldsBeforeBillingAndTracesOnlyTheirShape() {
  const prompts = ['北京', '东京', '巴黎', '柏林'];
  for (const [key, value] of [['image_generate', true], ['image_generate', { prompts }], ['private-unknown', 'private-text']]) {
    const traces = [];
    const { captured, outputs, result } = await runCapitalPosterPlan(prompts, {
      args: { [key]: value, count: 4 }, onImageToolTrace: row => traces.push(row),
    });
    assert.strictEqual(captured.length, 0, 'an undeclared field must never be silently stripped for a billable action');
    assert.strictEqual(result.trace.steps.some(step => step.capability === 'image'), false,
      'a recoverable image argument mistake must not remain as a user-facing failed image step');
    const failed = traces.find(row => row.status === 'failed');
    assert.strictEqual(failed.failure, 'invalid_arguments');
    assert.strictEqual(failed.unknown_field_count, 1);
    assert.strictEqual(failed.tool_name_field, key === 'image_generate' ? typeof value : 'missing');
    assert.doesNotMatch(JSON.stringify(traces), /private-|北京|真实的首都/);
    assert.match(JSON.parse(outputs[0].output).error.message, /工具名.*参数.*prompts/);
  }
}

async function testImagePlanDerivesMissingTotalFromCompleteListWithoutChangingExecutionLimits() {
  const prompts = ['北京', '东京', '巴黎', '柏林', '开罗', '伦敦'];
  const { captured, running, outputs } = await runCapitalPosterPlan(prompts, {
    args: { count: undefined, task_count: undefined, prompt: undefined },
  });
  assert.strictEqual(captured.length, 6);
  assert.deepStrictEqual([...running.values()], [[4, 6], [2, 6]]);
  assert.deepStrictEqual(outputs.map(item => item.callId), ['capitals']);
}

async function testAgentDeliversFullCapitalPosterPlanInBoundedBatches() {
  const prompts = ['北京', '巴黎', '东京', '柏林', '伦敦', '罗马', '首尔', '里斯本',
    '马德里', '曼谷', '维也纳', '开罗', '雅典', '渥太华', '莫斯科', '布宜诺斯艾利斯'];
  const { captured, result, running, deliveries } = await runCapitalPosterPlan(prompts);
  assert.strictEqual(captured.length, 16, result.text);
  assert.strictEqual(result.rounds, 1);
  assert.strictEqual(result.toolCalls, 4);
  assert.deepStrictEqual(deliveries.map(batch => batch.length), Array(16).fill(1));
  assert.deepStrictEqual([...running.values()], [[4, 16], [4, 16], [4, 16], [4, 16]]);
  assert.ok(result.trace.steps.every(step => step.status === 'completed'));
  assert.deepStrictEqual(result.artifacts.map(item => item.id), deliveries.flat());
  assert.strictEqual(new Set(deliveries.flat()).size, 16);
  captured.forEach(({ job }, index) => {
    assert.strictEqual(job.payload.size, '1536x1024');
    assert.ok(job.payload.prompt.includes(prompts[index]));
  });
}

async function testAgentStartsFourOfSixteenPostersWithOnlyPerImagePrompts() {
  const prompts = ['北京故宫晨光', '巴黎铁塔夜景', '东京街头雨景', '柏林勃兰登堡门日落'];
  const { captured, result, outputs } = await runCapitalPosterPlan(prompts, { args: { prompt: undefined, count: 4 } });
  const steps = result.trace.steps.filter(step => step.capability === 'image');
  assert.deepStrictEqual(steps.map(step => step.status), ['completed'], steps[0]?.summary);
  assert.strictEqual(steps[0].requestedCount, 4);
  assert.strictEqual(steps[0].requestedTotal, 16);
  assert.strictEqual(JSON.parse(outputs[0].output).remainingCount, 12);
  assert.strictEqual(captured.length, 4);
  captured.forEach(({ job }, i) => {
    assert.strictEqual(job.payload.size, '1536x1024');
    assert.deepStrictEqual(prompts.filter(prompt => job.payload.prompt.includes(prompt)), [prompts[i]]);
    assert.strictEqual(job.payload.prompt, job.payload.prompt.trim());
  });
}

async function testImageToolsRequireRealInstructionsButNotARedundantSharedPrompt() {
  const resources = [imageResource('target_1')];
  const captured = [];
  const adapter = createImageToolAdapter({
    request: makeRequest({ resources, options: { imageStylePrompt: '水彩' } }),
    resources,
    upstream: { baseUrl: 'https://api.example.com/v1' },
    onArtifactsReady: () => {},
    runImageJobImpl: makeImageJobRunner(captured),
  });
  for (const { name, inputSchema } of adapter.listTools()) {
    const edit = name === 'image_edit';
    const base = edit ? { target_image_id: 'target_1' } : {};
    assert.ok(!inputSchema.required.includes('prompt'));
    assert.strictEqual(inputSchema.required.includes('target_image_id'), edit);
    const before = captured.length;
    for (const invalid of [{}, { prompt: ' ' }, { prompts: [] }, { prompts: ['   '] },
      { prompts: ['猫', ' 猫 '] }, { prompt: 42, prompts: ['猫'] }]) {
      await assert.rejects(adapter.execute({ name, args: { ...base, ...invalid } }), { code: 'AGENT_INVALID_TOOL_ARGUMENTS' });
    }
    assert.strictEqual(captured.length, before);
    await adapter.execute({ name, args: { ...base, prompt: edit ? '  ' : null, prompts: ['蓝猫'] } });
    assert.strictEqual(captured.at(-1).job.payload.prompt, edit ? '蓝猫' : '蓝猫\n\n图片样式要求：\n水彩');
  }
}

async function testAgentValidatesWholeImagePlanBeforeStartingTheFirstBatch() {
  const prompts = ['北京', '巴黎', '东京', '柏林', '伦敦'];
  for (const last of [' 北京 ', '', 42, 'a'.repeat(2001)]) {
    const { captured } = await runCapitalPosterPlan([...prompts, last]);
    assert.strictEqual(captured.length, 0, 'invalid later tasks must block the whole plan');
  }
  const overBudget = await runCapitalPosterPlan(prompts, { existing: 12 });
  assert.strictEqual(overBudget.captured.length, 0);
  const overTarget = await runCapitalPosterPlan(prompts, { existing: 2, args: { task_count: 6, count: 5 } });
  assert.strictEqual(overTarget.captured.length, 0, 'splitting must not overrun the declared task total');
  const excessive = await runCapitalPosterPlan(Array.from({ length: 17 }, (_, i) => String(i)));
  assert.strictEqual(excessive.captured.length, 0);
  await assert.rejects(runCapitalPosterPlan(prompts, { limits: { maxToolActions: 1 } }), { code: 'AGENT_TOOL_LIMIT_EXCEEDED' });
}

async function testAgentReturnsOneReceiptForSplitImagePlansAndStopsAfterFailure() {
  const prompts = ['北京', '巴黎', '东京', '柏林', '伦敦', '罗马', '首尔', '里斯本', '马德里'];
  const success = await runCapitalPosterPlan(prompts, { args: { task_count: undefined, count: 9 } });
  assert.deepStrictEqual([...success.running.values()], [[4, 9], [4, 9], [1, 9]]);
  assert.deepStrictEqual(success.outputs.map(item => item.callId), ['capitals']);
  const receipt = JSON.parse(success.outputs[0].output);
  assert.deepStrictEqual(receipt.batches.map(item => item.taskGeneratedCount), [4, 8, 9]);
  const partial = await runCapitalPosterPlan(prompts, { failAt: 5 });
  assert.deepStrictEqual(partial.outputs.map(item => item.callId), ['capitals']);
  const { batches } = JSON.parse(partial.outputs[0].output);
  assert.deepStrictEqual(batches.map(batch => batch.ok), [true, false, false]);
  assert.strictEqual(partial.result.artifacts.length, partial.deliveries.length);
  assert.strictEqual(partial.deliveries.length, 4);
  assert.strictEqual(partial.result.toolCalls, 2);
  assert.ok(partial.captured.length <= 8);
  const interrupted = await runCapitalPosterPlan(prompts, { failAt: 6 });
  const incompleteBatch = JSON.parse(interrupted.outputs[0].output).batches[1];
  assert.strictEqual(incompleteBatch.ok, false);
  assert.deepStrictEqual(incompleteBatch.completedTasks, [{ index: 1, prompt: prompts[4] }]);
  assert.strictEqual(incompleteBatch.taskGeneratedCount, 5);
  assert.strictEqual(incompleteBatch.remainingCount, 11);
  assert.strictEqual(interrupted.result.artifacts.length, 5, 'the fifth image was delivered before its sibling failed');
  assert.strictEqual(interrupted.result.trace.steps.find(step => step.status === 'failed').generatedCount, 1);
}

async function testImageToolRequiresDistinctIndependentPromptsForConcurrentGeneration() {
  const captured = [];
  const adapter = createImageToolAdapter({
    request: makeRequest({ options: { reasoningEnabled: false, imageStylePrompt: '统一水彩插画' } }),
    resources: [],
    artifacts: [],
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    onArtifactsReady: () => {},
    runImageJobImpl: makeImageJobRunner(captured),
  });

  for (const invalidArgs of [
    { prompt: '画四只不同的狗', count: 4, task_count: 4 },
    { prompt: '画四只不同的狗', prompts: ['Golden Retriever', '  golden   retriever ', 'Husky', 'Corgi'], count: 4, task_count: 4 },
    { prompt: '画四只不同的狗', prompts: ['金毛', '法斗', 3, '柯基'], count: 4, task_count: 4 },
  ]) {
    await expectReject(
      adapter.execute({ name: 'image_generate', args: invalidArgs }),
      error => {
        assert.strictEqual(error.code, 'AGENT_INVALID_TOOL_ARGUMENTS');
        assert.strictEqual(error.fatal, false);
        assert.match(error.toolMessage, /prompts|不同|重复/);
        return true;
      },
    );
  }
  assert.strictEqual(captured.length, 0, 'invalid concurrent tasks must fail before starting any upstream job');
  const normalized = validateImageRunArgs({
    prompt: '画三只不同的狗',
    prompts: ['金毛', '法斗', '哈士奇'],
    count: 4,
    task_count: 4,
  }, 'image');
  assert.strictEqual(normalized.count, 3, 'valid prompts define the batch size when count disagrees');
  assert.strictEqual(normalized.task_count, 4, 'an over-batch count still preserves the task total');

  const commonPrompt = '每张图只画一只狗，写实摄影';
  const firstTasks = ['金毛寻回犬在草地奔跑', '法国斗牛犬坐在沙发上', '哈士奇在雪地正面特写', '柯基犬在海边侧身回望'];
  const first = await adapter.execute({
    name: 'image_generate',
    args: { prompt: commonPrompt, prompts: firstTasks, count: 4, task_count: 16 },
  });
  assert.strictEqual(captured.length, 4);
  assert.strictEqual(first.display.requestedTotal, 16);
  const payloadPrompts = captured.map(item => item.job.payload.prompt);
  assert.strictEqual(new Set(payloadPrompts).size, 4, 'each concurrent job must receive a distinct concrete prompt');
  firstTasks.forEach((task, index) => {
    assert.ok(payloadPrompts[index].includes(commonPrompt), `job ${index + 1} must retain the shared requirements`);
    assert.ok(payloadPrompts[index].includes(task), `job ${index + 1} must contain its own independent task`);
    assert.ok(payloadPrompts[index].includes('统一水彩插画'), `job ${index + 1} must retain the configured style`);
    for (const otherTask of firstTasks.filter((_, otherIndex) => otherIndex !== index)) {
      assert.ok(!payloadPrompts[index].includes(otherTask), 'one image task must not leak into another concurrent job');
    }
  });
  const firstOutput = JSON.parse(first.content);
  assert.deepStrictEqual(firstOutput.completedTasks.map(item => item.prompt), firstTasks);

  const secondTasks = ['贵宾犬在打网球', '德国牧羊犬在站岗', '秋田犬在赏樱', '边境牧羊犬在接飞盘'];
  await adapter.execute({
    name: 'image_generate',
    args: { prompt: commonPrompt, prompts: secondTasks, count: 4, task_count: 16 },
  });
  assert.strictEqual(captured.length, 8);
  assert.strictEqual(new Set(captured.map(item => item.job.payload.prompt)).size, 8,
    'later batches must not reuse a task prompt from an earlier batch');

  await expectReject(
    adapter.execute({
      name: 'image_generate',
      args: {
        prompt: '每张图只画一只狗，电影感摄影',
        prompts: [firstTasks[0], secondTasks[0], secondTasks[1], secondTasks[2]],
        count: 4,
        task_count: 16,
      },
    }),
    error => {
      assert.strictEqual(error.code, 'AGENT_INVALID_TOOL_ARGUMENTS');
      assert.strictEqual(error.fatal, false);
      assert.match(error.toolMessage, /重复/);
      assert.match(error.toolMessage, /真实差异/);
      return true;
    },
  );
  assert.strictEqual(captured.length, 8, 'a repeated task must reject the whole batch before starting any upstream job');
}

async function testImageToolKeepsEditTaskIdentityAnchoredToTargetImage() {
  const captured = [];
  const resources = [imageResource('target_1'), imageResource('target_2')];
  const adapter = createImageToolAdapter({
    request: makeRequest({ resources: resources.map(item => ({ ...item })) }),
    resources,
    artifacts: [],
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    onArtifactsReady: () => {},
    runImageJobImpl: makeImageJobRunner(captured),
  });
  await adapter.execute({
    name: 'image_edit',
    args: {
      prompt: '保持主体不变',
      prompts: ['换成海边日落', '换成赛博朋克夜景'],
      target_image_id: 'target_1',
      count: 2,
      task_count: 2,
    },
  });
  await adapter.execute({
    name: 'image_edit',
    args: {
      prompt: '保持主体不变',
      prompts: ['换成海边日落'],
      target_image_id: 'target_2',
      count: 1,
      task_count: 1,
    },
  });
  assert.strictEqual(captured.length, 3);
  assert.strictEqual(captured[2].job.files[0].routeId, 'target_2',
    'the same edit instruction must remain valid for a different target image');

  await expectReject(
    adapter.execute({
      name: 'image_edit',
      args: {
        prompt: '保持主体不变',
        prompts: ['换成海边日落'],
        target_image_id: 'target_1',
        count: 1,
        task_count: 1,
      },
    }),
    error => {
      assert.strictEqual(error.code, 'AGENT_INVALID_TOOL_ARGUMENTS');
      assert.strictEqual(error.fatal, false);
      assert.ok(error.toolMessage.includes('重复'));
      return true;
    },
  );
  assert.strictEqual(captured.length, 3, 'repeating the same task on the same target must not start another edit');
}

async function testImageToolRejectsDuplicateConcurrentImages() {
  let attemptCount = 0;
  let returnUnique = false;
  const artifacts = [];
  const delivered = [];
  const adapter = createImageToolAdapter({
    request: makeRequest(),
    resources: [],
    artifacts,
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    onArtifactsReady: staged => delivered.push(...staged),
    runImageJobImpl: async job => {
      attemptCount += 1;
      job.status = 'done';
      if (returnUnique) {
        job.data = { data: [{ b64_json: uniquePngBase64(attemptCount + 10) }] };
      } else {
        job.data = { data: [{ b64_json: PNG_BASE64 }] };
      }
      return job;
    },
  });
  const args = {
    prompt: '每张图只画一只狗，照片风格',
    prompts: ['金毛寻回犬在草地奔跑', '法国斗牛犬坐在沙发上'],
    count: 2,
    task_count: 2,
  };
  const partial = await adapter.execute({ name: 'image_generate', args });
  const receipt = JSON.parse(partial.content);
  assert.strictEqual(partial.failed, true);
  assert.strictEqual(receipt.error.code, 'AGENT_IMAGE_DUPLICATE_RESULT');
  assert.strictEqual(receipt.generatedCount, 1);
  assert.strictEqual(receipt.remainingCount, 15);
  assert.deepStrictEqual(receipt.completedTasks, [{ index: 1, prompt: args.prompts[0] }]);
  assert.strictEqual(attemptCount, 2);
  assert.strictEqual(delivered.length, 1, 'only the first distinct image is delivered');
  assert.strictEqual(artifacts.length, 1, 'only the delivered image consumes budget');

  returnUnique = true;
  await assert.rejects(adapter.execute({ name: 'image_generate', args }), { code: 'AGENT_INVALID_TOOL_ARGUMENTS' });
  assert.strictEqual(attemptCount, 2, 'a delivered task must never be resubmitted');
  const retried = await adapter.execute({ name: 'image_generate', args: { ...args, count: 1, prompts: args.prompts.slice(1) } });
  assert.strictEqual(retried.artifacts.length, 1);
  assert.strictEqual(delivered.length, 2);
  assert.strictEqual(artifacts.length, 2);
}

async function testImageToolGeneratedImagesAreNotEditableUntilFrontendReuploadsThem() {
  const resources = [];
  const artifacts = [];
  const delivered = [];
  const request = makeRequest({
    model: { chat: 'gpt-test', image: 'image-model' },
    options: { reasoningEnabled: false, imageSize: '1024x1024' },
  });
  const adapter = createImageToolAdapter({
    request,
    resources,
    artifacts,
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    onArtifactsReady: staged => delivered.push(...staged),
    runImageJobImpl: makeImageJobRunner([]),
  });
  const generated = await adapter.execute({ name: 'image_generate', args: { prompt: '画一只猫' } });
  assert.strictEqual(delivered.length, 1);
  await expectReject(
    adapter.execute({
      name: 'image_edit',
      args: { prompt: '把背景改成蓝色', target_image_id: generated.artifacts[0].id },
    }),
    error => error.code === 'AGENT_RESOURCE_INVALID' && error.fatal === true,
  );
  assert.strictEqual(resources.length, 0, 'same-run generated images must not be retained in server memory for editing');
}

async function testImageToolEditMapsTargetReferenceStyleAndMaskRoles() {
  const captured = [];
  const resources = [
    imageResource('target_1'),
    imageResource('ref_1'),
    imageResource('style_1'),
    imageResource('mask_1'),
  ];
  const request = makeRequest({ resources: resources.map(item => ({ ...item })) });
  const adapter = createImageToolAdapter({
    request,
    resources,
    artifacts: [],
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    onArtifactsReady: () => {},
    runImageJobImpl: makeImageJobRunner(captured),
  });
  const result = await adapter.execute({
    name: 'image_edit',
    args: {
      prompt: '把背景换成海边',
      target_image_id: 'target_1',
      reference_image_ids: ['ref_1'],
      style_reference_image_ids: ['style_1'],
      mask_image_id: 'mask_1',
    },
  });
  assert.strictEqual(captured.length, 1);
  const job = captured[0].job;
  assert.strictEqual(job.mode, 'edit_image');
  assert.deepStrictEqual(job.files.map(file => file.routeRole), ['target', 'reference', 'style_reference']);
  assert.deepStrictEqual(job.masks.map(file => file.routeRole), ['mask']);
  const roleMap = JSON.parse(job.payload.image_role_map);
  assert.deepStrictEqual(roleMap.map(item => item.role), ['target', 'reference', 'style_reference']);
  assert.strictEqual(result.artifacts.length, 1);
  assert.strictEqual(result.artifacts[0].kind, 'edit_image');
}

async function testImageToolDropsRedundantTargetFromReferenceRoles() {
  const captured = [];
  const resources = [imageResource('target_1')];
  const adapter = createImageToolAdapter({
    request: makeRequest({ resources: resources.map(item => ({ ...item })) }),
    resources,
    artifacts: [],
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    onArtifactsReady: () => {},
    runImageJobImpl: makeImageJobRunner(captured),
  });
  const result = await adapter.execute({
    name: 'image_edit',
    args: {
      prompt: '给图片加一顶帽子',
      target_image_id: 'target_1',
      reference_image_ids: ['target_1'],
      style_reference_image_ids: ['target_1'],
      count: 1,
      task_count: 1,
    },
  });
  assert.strictEqual(captured.length, 1);
  assert.deepStrictEqual(captured[0].job.files.map(file => file.routeRole), ['target']);
  assert.strictEqual(result.artifacts.length, 1);
}

async function testImageToolRejectsInvalidParametersResourcesAndProviderCapabilities() {
  assert.throws(() => validateImageRunArgs({ prompt: 'x', target_image_id: 'target_1', mask_image_id: 'bad id!' }, 'edit_image'), error => error.code === 'AGENT_INVALID_TOOL_ARGUMENTS');
  assert.throws(() => validateImageRunArgs({ prompt: 123 }, 'image'), error => error.code === 'AGENT_INVALID_TOOL_ARGUMENTS');
  assert.throws(() => validateImageRunArgs({ prompt: 'x', count: '2' }, 'image'), error => error.code === 'AGENT_INVALID_TOOL_ARGUMENTS');
  assert.strictEqual(validateImageRunArgs({ prompt: 'x', prompts: ['a', 'b'], count: 2 }, 'image').task_count, 2,
    'missing task_count must fall back to the per-call count');
  assert.strictEqual(validateImageRunArgs({ prompt: 'x', prompts: ['a', 'b'], count: 2, task_count: 20 }, 'image').task_count,
    contract.AGENT_IMAGE_TASK_MAX, 'task totals at or above the cap must clamp to the task limit');
  assert.throws(() => validateImageRunArgs({ prompt: 'x', quality: 'ultra' }, 'image'), error => error.code === 'AGENT_INVALID_TOOL_ARGUMENTS');
  assert.throws(() => validateImageRunArgs({ prompt: 'x', unknown: true }, 'image'), error => error.code === 'AGENT_INVALID_TOOL_ARGUMENTS');
  const deduplicatedEdit = validateImageRunArgs({
    prompt: 'x',
    target_image_id: 'a',
    reference_image_ids: ['a'],
    style_reference_image_ids: ['a'],
  }, 'edit_image');
  assert.deepStrictEqual(deduplicatedEdit.reference_image_ids, []);
  assert.deepStrictEqual(deduplicatedEdit.style_reference_image_ids, []);
  assert.throws(() => validateImageRunArgs({ prompt: 'x', target_image_id: 'a', mask_image_id: 'a' }, 'edit_image'), error => error.code === 'AGENT_RESOURCE_INVALID');
  assert.throws(() => validateImageRunArgs({ prompt: 'x', target_image_id: 'a', reference_image_ids: ['b'], style_reference_image_ids: ['b'] }, 'edit_image'), error => error.code === 'AGENT_RESOURCE_INVALID');
  const captured = [];
  const resources = [imageResource('target_1')];
  const request = makeRequest({ resources: resources.map(item => ({ ...item })) });
  const adapter = createImageToolAdapter({
    request,
    resources,
    artifacts: [],
    upstream: { baseUrl: 'https://api.example.com/v1' },
    onArtifactsReady: () => {},
    providerCapabilities: { operations: { edit_image: { supported: false } } },
    runImageJobImpl: makeImageJobRunner(captured),
  });
  await expectReject(
    adapter.execute({ name: 'image_edit', args: { prompt: 'x', target_image_id: 'missing' } }),
    error => error.code === 'AGENT_RESOURCE_INVALID' && error.fatal === true,
  );
  await expectReject(
    adapter.execute({ name: 'image_edit', args: { prompt: 'x', target_image_id: 'target_1' } }),
    error => error.code === 'AGENT_IMAGE_CAPABILITY_UNSUPPORTED' && error.fatal === true,
  );
  const chatRequest = makeRequest({ mode: 'chat' });
  const chatAdapter = createImageToolAdapter({ request: chatRequest, resources: [], artifacts: [], upstream: {} });
  assert.deepStrictEqual(chatAdapter.listTools(), []);
  await expectReject(chatAdapter.execute({ name: 'image_generate', args: { prompt: 'x' } }), error => error.code === 'AGENT_MODE_FORBIDDEN');
}

async function testImageToolRejectsReadableButNonEditableMimeGracefully() {
  const bmp = {
    id: 'img_bmp_space',
    type: 'image',
    name: 'scan.bmp',
    mime: 'image/bmp',
    source: 'current',
    data: 'data:image/bmp;base64,Qk0=',
  };
  const captured = [];
  const adapter = createImageToolAdapter({
    request: makeRequest({ resources: [bmp] }),
    resources: [bmp],
    artifacts: [],
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    onArtifactsReady: () => {},
    runImageJobImpl: makeImageJobRunner(captured),
  });
  const descriptor = adapter.listTools().find(item => item.name === 'image_edit');
  assert.match(descriptor.description, /PNG|JPEG|WebP|GIF/,
    'the edit tool must state which image formats can actually be edited');

  await expectReject(
    adapter.execute({ name: 'image_edit', args: { prompt: '调亮', target_image_id: bmp.id } }),
    error => {
      assert.strictEqual(error.code, 'AGENT_IMAGE_FORMAT_UNSUPPORTED');
      assert.strictEqual(error.fatal, false);
      assert.match(error.toolMessage, /转换为|支持/);
      return true;
    },
  );
  assert.strictEqual(captured.length, 0, 'unsupported editable formats must fail before starting image jobs');
}

async function testImageToolReportsTaskLimitAndStopsBeforeExceedingIt() {
  const overBudgetCaptured = [];
  const nearLimitAdapter = createImageToolAdapter({
    request: makeRequest(),
    resources: [],
    artifacts: existingImageArtifacts(13),
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    onArtifactsReady: () => {},
    runImageJobImpl: makeImageJobRunner(overBudgetCaptured),
  });
  await expectReject(
    nearLimitAdapter.execute({
      name: 'image_generate',
      args: { prompt: '画四只狗', prompts: ['金毛', '法斗', '哈士奇', '柯基'], count: 4 },
    }),
    error => {
      assert.strictEqual(error.code, 'AGENT_IMAGE_LIMIT_EXCEEDED');
      assert.strictEqual(error.fatal, false);
      assert.match(error.toolMessage, /13\/16/);
      assert.match(error.toolMessage, /仅剩 3 张/);
      assert.match(error.toolMessage, /本次未生成/);
      assert.match(error.toolTraceSummary, /本次请求 4 张/);
      return true;
    },
  );
  assert.strictEqual(overBudgetCaptured.length, 0, 'an over-budget call must stop before starting upstream image jobs');

  const captured = [];
  const delivered = [];
  const artifacts = existingImageArtifacts(14);
  const adapter = createImageToolAdapter({
    request: makeRequest(),
    resources: [],
    artifacts,
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    onArtifactsReady: staged => delivered.push(...staged),
    runImageJobImpl: makeImageJobRunner(captured),
  });
  const completed = await adapter.execute({
    name: 'image_generate',
    args: { prompt: '最后两只狗', prompts: ['萨摩耶', '比熊'], count: 2 },
  });
  assert.strictEqual(captured.length, 2);
  assert.strictEqual(delivered.length, 2);
  assert.match(completed.display.label, /本次 2 张/);
  const completedOutput = JSON.parse(completed.content);
  assert.strictEqual(completedOutput.taskGeneratedCount, 16);
  assert.strictEqual(completedOutput.remainingCount, 0);
  assert.strictEqual(completedOutput.limitReached, true);
  assert.match(completedOutput.budgetNotice, /16 \/ 16 张，已达到单任务上限/);
  assert.match(completedOutput.budgetNotice, /不要再调用图片工具/);
  assert.match(completed.display.summary, /16 \/ 16/);
  await expectReject(
    adapter.execute({ name: 'image_generate', args: { prompt: '还能再画吗', count: 1 } }),
    error => {
      assert.strictEqual(error.code, 'AGENT_IMAGE_LIMIT_EXCEEDED');
      assert.strictEqual(error.fatal, false);
      assert.match(error.toolMessage, /16\/16/);
      assert.match(error.toolMessage, /新建一条消息/);
      assert.match(error.toolTraceSummary, /已生成 16 \/ 16 张/);
      return true;
    },
  );
  assert.strictEqual(captured.length, 2, 'a full task must not call upstream again');
}

async function testImageLimitReturnsToModelInsteadOfFailingAgentJob() {
  const captured = [];
  const artifacts = existingImageArtifacts(16);
  const request = makeRequest({ messages: [{ role: 'user', content: '再生成四张图片' }] });
  const adapter = createImageToolAdapter({
    request,
    resources: [],
    artifacts,
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    onArtifactsReady: () => {},
    runImageJobImpl: makeImageJobRunner(captured),
  });
  let toolOutput = '';
  const result = await runAgentKernel({
    request,
    toolRuntime: {
      listTools() { return { functionTools: adapter.listTools(), providerTools: [] }; },
      execute(call) { return adapter.execute(call); },
    },
    driver: {
      createSession: () => ({
        async runTurn({ round, functionOutputs }) {
          if (round === 1) {
            return {
              text: '',
              functionCalls: [{
                callId: 'img_over',
                name: 'image_generate',
                arguments: JSON.stringify({
                  prompt: '再画四只不同的狗',
                  prompts: ['金毛', '法斗', '哈士奇', '柯基'],
                  count: 4,
                }),
              }],
              streamedText: false,
            };
          }
          toolOutput = functionOutputs?.[0]?.output || '';
          return {
            text: '已生成 16 / 16 张，已达到单任务上限，请新建一条消息继续生成。',
            functionCalls: [],
            streamedText: false,
          };
        },
        close() {},
      }),
    },
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.toolCalls, 1);
  assert.strictEqual(captured.length, 0, 'limit checks must stop before any upstream image request');
  assert.ok(toolOutput.includes('AGENT_IMAGE_LIMIT_EXCEEDED'));
  assert.ok(toolOutput.includes('16/16'));
  const step = result.trace.steps.find(item => item.id === 'tool-img_over');
  assert.strictEqual(step.status, 'failed');
  assert.strictEqual(step.label, '生成图片（本次 4 张）');
  assert.match(step.summary, /已达单任务上限/);
  assert.match(result.text, /16 \/ 16/);
}

async function testImageToolRunsGenerationConcurrentlyUpToDefaultFour() {
  assert.strictEqual(DEFAULT_IMAGE_CONCURRENCY, 4, 'image generation must default to four concurrent jobs');
  const limiter = new ConcurrencyLimiter(4, { maxQueue: 10 });
  const started = [];
  const runs = new Map();
  const committedBatches = [];
  let active = 0;
  let maxActive = 0;
  const adapter = createImageToolAdapter({
    request: makeRequest(),
    resources: [],
    artifacts: [],
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    imageLimiter: limiter,
    upstreamLimiter: null,
    onArtifactsReady: staged => committedBatches.push(staged),
    runImageJobImpl: async job => {
      const index = started.length;
      started.push(job);
      active += 1;
      maxActive = Math.max(maxActive, active);
      const gate = makeDeferred();
      runs.set(job.id, { job, index, gate });
      await gate.promise;
      active -= 1;
      return job;
    },
  });
  const complete = ({ job, index, gate }) => {
    const bytes = Buffer.concat([Buffer.from(PNG_BASE64, 'base64'), Buffer.alloc(index + 1, index + 1)]);
    job.status = 'done';
    job.data = { data: [{ b64_json: bytes.toString('base64') }] };
    gate.resolve();
  };

  const execution = adapter.execute({
    name: 'image_generate',
    args: {
      prompt: 'concurrent four dog images',
      prompts: ['golden retriever in a park', 'french bulldog on a sofa', 'husky in snow', 'corgi at the beach'],
      count: 4,
      task_count: 4,
    },
  });
  await waitFor(() => started.length === 4, 'all four image jobs must start concurrently');
  assert.strictEqual(maxActive, 4);
  assert.strictEqual(runs.size, 4);
  assert.strictEqual(new Set(started.map(job => job.payload.prompt)).size, 4,
    'every concurrent generation job must receive its own task prompt');
  const reversed = [...runs.values()].reverse();
  for (const entry of reversed) {
    complete(entry);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(committedBatches.length, 4 - entry.index, 'a slow earlier sibling must not block ready images');
    assert.strictEqual(committedBatches.at(-1).length, 1);
  }

  const result = await execution;
  const baseLength = Buffer.from(PNG_BASE64, 'base64').length;
  assert.deepStrictEqual(
    result.artifacts.map(item => item.byteLength),
    [baseLength + 1, baseLength + 2, baseLength + 3, baseLength + 4],
    'concurrent image results must preserve request order',
  );
  assert.deepStrictEqual(
    committedBatches.flat().map(item => item.id),
    result.artifacts.map(item => item.id).reverse(),
    'delivery follows completion order, but the final result restores prompt order',
  );
  assert.strictEqual(limiter.active, 0);
  assert.strictEqual(limiter.pending, 0);
}

async function testImageToolRunsEditVariantsConcurrentlyUpToDefaultFour() {
  const limiter = new ConcurrencyLimiter(4, { maxQueue: 10 });
  const resources = [imageResource('target_1')];
  const started = [];
  const gates = [];
  const artifacts = [];
  let active = 0;
  let maxActive = 0;
  const adapter = createImageToolAdapter({
    request: makeRequest({ resources: resources.map(item => ({ ...item })) }),
    resources,
    artifacts,
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    imageLimiter: limiter,
    upstreamLimiter: null,
    onArtifactsReady: () => {},
    runImageJobImpl: async job => {
      const index = started.length;
      started.push(job);
      active += 1;
      maxActive = Math.max(maxActive, active);
      const gate = makeDeferred();
      gates.push(gate);
      await gate.promise;
      active -= 1;
      job.status = 'done';
      job.data = { data: [{ b64_json: uniquePngBase64(index) }] };
      return job;
    },
  });
  const execution = adapter.execute({
    name: 'image_edit',
    args: {
      prompt: '保持主体不变，分别改成不同场景和风格',
      prompts: ['海边日落暖色调', '霓虹都市赛博朋克', '雪山清晨冷色调', '复古胶片黑白'],
      target_image_id: 'target_1',
      count: 4,
      task_count: 4,
    },
  });
  await waitFor(() => started.length === 4, 'all four image edit jobs must start concurrently');
  assert.strictEqual(maxActive, 4);
  assert.ok(started.every(job => job.mode === 'edit_image' && job.files?.length === 1));
  assert.strictEqual(new Set(started.map(job => job.payload.prompt)).size, 4,
    'every concurrent edit job must receive its own modification task');
  for (const gate of gates.reverse()) gate.resolve();
  const result = await execution;
  assert.strictEqual(result.artifacts.length, 4);
  assert.ok(result.artifacts.every(item => item.kind === 'edit_image'));
  assert.strictEqual(artifacts.length, 4);
  assert.strictEqual(limiter.active, 0);
  assert.strictEqual(limiter.pending, 0);
}

async function testImageToolConcurrentFailureCancelsSiblingsWithoutPartialCommit() {
  const limiter = new ConcurrencyLimiter(4, { maxQueue: 10 });
  const started = [];
  const gates = new Map();
  const artifacts = [];
  const delivered = [];
  let active = 0;
  const adapter = createImageToolAdapter({
    request: makeRequest(),
    resources: [],
    artifacts,
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    imageLimiter: limiter,
    upstreamLimiter: null,
    onArtifactsReady: staged => delivered.push(...staged),
    runImageJobImpl: async job => {
      started.push(job);
      active += 1;
      const gate = makeDeferred();
      gates.set(job.id, gate);
      jobCancellationSignal(job).addEventListener('abort', () => {
        job.status = 'error';
        job.error = 'stopped';
        job.updatedAt = Date.now();
        gate.resolve();
      }, { once: true });
      await gate.promise;
      active -= 1;
      return job;
    },
  });

  const execution = adapter.execute({
    name: 'image_generate',
    args: {
      prompt: 'cancel siblings on failure',
      prompts: ['golden retriever', 'french bulldog', 'husky', 'corgi'],
      count: 4,
      task_count: 4,
    },
  });
  await waitFor(() => started.length === 4, 'four image jobs must start concurrently');
  const failed = started[0];
  failed.status = 'error';
  failed.error = 'upstream generation failed';
  failed.errorCode = 'AGENT_IMAGE_FAILED';
  failed.errorStatus = 502;
  gates.get(failed.id).resolve();

  await expectReject(execution, error => {
    assert.strictEqual(error.code, 'AGENT_IMAGE_FAILED');
    assert.match(error.message, /upstream generation failed/);
    assert.strictEqual(error.fatal, false);
    return true;
  });
  assert.strictEqual(started.length, 4, 'a sibling failure must not dispatch any additional image jobs');
  assert.strictEqual(active, 0);
  assert.ok(started.slice(1).every(job => job.status === 'error' && job.error === 'stopped'),
    'running siblings must be cancelled when one concurrent image fails');
  assert.strictEqual(limiter.active, 0);
  assert.strictEqual(limiter.pending, 0);
  assert.strictEqual(delivered.length, 0, 'partial concurrent results must never be delivered');
  assert.strictEqual(artifacts.length, 0, 'partial concurrent results must not consume task budget');
}

function testImageMimeDetectionUsesMagicBytesAndRejectsInvalidOrGuessedInput() {
  assert.strictEqual(imageMimeForFormat('', Buffer.from(PNG_BASE64, 'base64')), 'image/png');
  assert.strictEqual(imageMimeForFormat('', Buffer.from([1, 2, 3]), 'image/jpeg'), '', 'unknown bytes must never fall back to a hint');
  assert.strictEqual(imageMimeForFormat('webp', Buffer.alloc(0)), '', 'format names must never guess a MIME for empty bytes');
  assert.strictEqual(imageMimeForFormat('', Buffer.from([1, 2, 3]), 'text/html'), '', 'non-image hints must never fall back to image/png');
  const brokenPng = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(brokenPng);
  assert.strictEqual(imageMimeForFormat('', brokenPng, 'image/png'), '', 'a PNG signature without valid IHDR/dimensions must fail');
  const gif = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');
  assert.strictEqual(imageMimeForFormat('', gif), 'image/gif');
}


async function testMcpLargeSingleServerLoadsBatchesAcrossRounds() {
  const tools = Array.from({ length: 300 }, (_, index) => tool('tool_' + String(index + 1).padStart(3, '0')));
  const bulk = plugin('bulk', { label: '大服务', businessDescriptionText: '大批量工具', tools });
  const service = makePluginService([bulk]);
  const allowedToolIds = tools.map(item => 'bulk:' + item.name);
  const request = makeRequest({ capabilities: { mcp: { enabled: true, allowedToolIds, clientTokens: {} } } });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const mcpNames = descriptors => descriptors
    .filter(item => item.name !== SELECT_SERVER_TOOL)
    .map(item => item.name);

  let descriptors = await adapter.listTools();
  let names = mcpNames(descriptors);
  assert.strictEqual(names.length, 128, 'first batch must contain at most 128 MCP tools');
  assert.strictEqual(names[0], 'mcp__bulk__tool_001');
  assert.strictEqual(names[127], 'mcp__bulk__tool_128');
  const firstSelector = descriptors.find(item => item.name === SELECT_SERVER_TOOL);
  assert.ok(firstSelector, 'a large single MCP must expose the selector for paging');
  assert.strictEqual(firstSelector.description.includes('大批量工具'), false,
    'a single active MCP must not repeat its business description in the paging selector');
  assert.ok(firstSelector.inputSchema.properties.cursor, 'selector schema must accept an optional cursor');
  assert.deepStrictEqual(firstSelector.inputSchema.required, ['server_id']);
  const cursorMatch = firstSelector.description.match(/next_cursor=([A-Za-z0-9_.-]+)/);
  assert.ok(cursorMatch, 'the first batch must expose its opaque next cursor for multi-round paging');
  const firstCursor = cursorMatch[1];
  assert.notStrictEqual(firstCursor, '128', 'batch cursors must be signed opaque tokens, not raw offsets');

  const first = await adapter.execute({ name: 'mcp__bulk__tool_001', args: {} });
  assert.strictEqual(first.display.capability, 'mcp');
  assert.strictEqual(service.calls.at(-1).toolId, 'bulk:tool_001');

  const secondSelection = await adapter.execute({ name: SELECT_SERVER_TOOL, args: { server_id: 'bulk', cursor: firstCursor } });
  const second = JSON.parse(secondSelection.content);
  assert.strictEqual(second.ok, true);
  assert.strictEqual(second.selected_server_id, 'bulk');
  assert.strictEqual(second.selected_server_label, '大服务');
  assert.strictEqual(second.total_tools, 300);
  assert.deepStrictEqual(second.batch, { offset: 128, start: 129, end: 256, count: 128, has_more: true });
  assert.ok(typeof second.next_cursor === 'string' && second.next_cursor.length > 0);
  assert.notStrictEqual(second.next_cursor, '256');
  const secondCursor = second.next_cursor;
  descriptors = await adapter.listTools();
  names = mcpNames(descriptors);
  assert.strictEqual(names.length, 128);
  assert.strictEqual(names[0], 'mcp__bulk__tool_129');
  assert.strictEqual(names[127], 'mcp__bulk__tool_256');
  const secondSelector = descriptors.find(item => item.name === SELECT_SERVER_TOOL);
  assert.ok(secondSelector);
  assert.ok(secondSelector.description.includes('当前批次的工具'));
  assert.strictEqual(secondSelector.description.includes('第 1 批'), false,
    'a paged selector must not claim to still be on the first batch');
  await adapter.execute({ name: 'mcp__bulk__tool_129', args: {} });
  assert.strictEqual(service.calls.at(-1).toolId, 'bulk:tool_129');

  const thirdSelection = await adapter.execute({ name: SELECT_SERVER_TOOL, args: { server_id: 'bulk', cursor: secondCursor } });
  const third = JSON.parse(thirdSelection.content);
  assert.strictEqual(third.total_tools, 300);
  assert.deepStrictEqual(third.batch, { offset: 256, start: 257, end: 300, count: 44, has_more: false });
  assert.strictEqual(third.next_cursor, '');
  descriptors = await adapter.listTools();
  names = mcpNames(descriptors);
  assert.strictEqual(names.length, 44);
  assert.strictEqual(names[0], 'mcp__bulk__tool_257');
  assert.strictEqual(names.at(-1), 'mcp__bulk__tool_300');
  await adapter.execute({ name: 'mcp__bulk__tool_300', args: {} });
  assert.strictEqual(service.calls.at(-1).toolId, 'bulk:tool_300');
}

async function testMcpPagedDirectoryReusesSchemaSizesButRechecksAuthorizationAndBudget() {
  let serializations = 0;
  const inputSchema = {
    type: 'object',
    get properties() { serializations += 1; return { id: { type: 'string', description: '多字节'.repeat(50) } }; },
  };
  const tools = Array.from({ length: 129 }, (_, index) => tool('lookup_' + index, { inputSchema }));
  const bulk = plugin('bulk', { tools });
  const service = makePluginService([bulk]);
  const request = makeRequest({ capabilities: { mcp: {
    enabled: true, allowedToolIds: tools.map(item => 'bulk:' + item.name),
  } } });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const first = await adapter.listTools();
  assert.strictEqual(first.length, 129);
  assert.ok(serializations <= tools.length * 3, `schemas should not be serialized for every prefix: ${serializations}`);
  const initial = serializations;
  await adapter.listTools();
  await adapter.execute({ name: 'mcp__bulk__lookup_0', args: {} });
  assert.strictEqual(serializations, initial, 'listing and dispatch should reuse the compiled page');

  const reserved = [tool('reserved', { description: 'x'.repeat(contract.AGENT_TOOL_DEFINITION_BUDGET - 5000) })];
  const providers = [{ type: 'web_search' }];
  const smaller = await adapter.listTools({ reservedFunctionTools: reserved, reservedProviderTools: providers });
  assert.ok(smaller.length > 1 && smaller.length < first.length);
  assert.ok(contract.responsesToolsByteLength([...reserved, ...smaller], providers) <= contract.AGENT_TOOL_DEFINITION_BUDGET);
  await assert.rejects(adapter.execute({ name: 'mcp__bulk__lookup_127' }), { code: 'PLUGIN_TOOL_NOT_AUTHORIZED' });
  assert.strictEqual((await adapter.listTools()).length, first.length, 'releasing built-in space restores the larger page');
  service.resolveSelectedTools = () => [];
  await assert.rejects(adapter.execute({ name: 'mcp__bulk__lookup_0' }), { code: 'PLUGIN_TOOL_NOT_AUTHORIZED' });
  assert.strictEqual(service.calls.length, 1, 'cached pages cannot authorize removed tools');
}

async function testMcpBatchRejectsInvalidCursorAndStaleTools() {
  const tools = Array.from({ length: 300 }, (_, index) => tool('tool_' + String(index + 1).padStart(3, '0')));
  const bulk = plugin('bulk', { label: '大服务', tools });
  const service = makePluginService([bulk]);
  const request = makeRequest({
    capabilities: { mcp: { enabled: true, allowedToolIds: tools.map(item => 'bulk:' + item.name), clientTokens: {} } },
  });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  await adapter.listTools();
  const firstBatch = JSON.parse((await adapter.execute({ name: SELECT_SERVER_TOOL, args: { server_id: 'bulk' } })).content);
  const firstCursor = firstBatch.next_cursor;
  assert.ok(typeof firstCursor === 'string' && firstCursor.length > 0);
  const secondBatch = JSON.parse((await adapter.execute({ name: SELECT_SERVER_TOOL, args: { server_id: 'bulk', cursor: firstCursor } })).content);
  assert.strictEqual(secondBatch.batch.offset, 128);
  const tamperedCursor = firstCursor.slice(0, -1) + (firstCursor.endsWith('A') ? 'B' : 'A');

  await expectReject(
    adapter.execute({ name: 'mcp__bulk__tool_001', args: {} }),
    error => error.code === 'PLUGIN_TOOL_NOT_AUTHORIZED' && error.fatal === true,
    'tools from a previous batch must fail closed',
  );
  for (const cursor of ['abc', '1', '129', '384', 128, tamperedCursor]) {
    const error = await expectReject(
      adapter.execute({ name: SELECT_SERVER_TOOL, args: { server_id: 'bulk', cursor } }),
      caught => caught.code === 'PLUGIN_MCP_CURSOR_INVALID' && caught.fatal === false,
      'invalid cursor ' + String(cursor) + ' must be returned as a non-fatal tool error',
    );
    assert.ok(error.toolMessage.includes('next_cursor'));
  }
  assert.strictEqual(service.calls.length, 0, 'rejected batch calls must not reach the MCP service');
  let descriptors = await adapter.listTools();
  let names = descriptors.filter(item => item.name !== SELECT_SERVER_TOOL).map(item => item.name);
  assert.strictEqual(names[0], 'mcp__bulk__tool_129', 'invalid cursor must not change the active batch');

  await adapter.execute({ name: SELECT_SERVER_TOOL, args: { server_id: 'bulk' } });
  descriptors = await adapter.listTools();
  names = descriptors.filter(item => item.name !== SELECT_SERVER_TOOL).map(item => item.name);
  assert.strictEqual(names[0], 'mcp__bulk__tool_001');
  await adapter.execute({ name: 'mcp__bulk__tool_001', args: {} });
  assert.strictEqual(service.calls.at(-1).toolId, 'bulk:tool_001');
}

async function testMcpSelectorDescriptionCoversFiftyServersWithinBudget() {
  const plugins = Array.from({ length: 50 }, (_, index) => {
    const suffix = String(index + 1).padStart(2, '0');
    const serverTools = Array.from({ length: 3 }, (_, toolIndex) => tool(`query_${suffix}_${toolIndex + 1}`));
    return plugin('svc_' + suffix, {
      label: '业务服务 ' + suffix,
      businessDescriptionText: '说明' + suffix + '：' + '为客户提供完整查询流程'.repeat(50),
      tools: serverTools,
    });
  });
  const service = makePluginService(plugins);
  const request = makeRequest({
    capabilities: {
      mcp: {
        enabled: true,
        allowedToolIds: plugins.flatMap(item => item.tools.map(serverTool => item.id + ':' + serverTool.name)),
        clientTokens: {},
      },
    },
  });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const descriptors = await adapter.listTools();
  assert.deepStrictEqual(descriptors.map(item => item.name), [SELECT_SERVER_TOOL]);
  const selector = descriptors[0];
  assert.ok(selector.description.length <= 16000, 'selector description must stay within its budget');
  assert.ok(selector.description.length > 2000, '50-service selector must survive the old 2000-character driver cap');
  assert.ok(selector.description.includes('可选服务（50 个）'));
  assert.ok(selector.description.includes('当前 MCP 目录超过单轮工具预算'));
  assert.ok(selector.description.includes('按用户问题、各服务的业务说明选择最合适的服务'));
  assert.strictEqual(selector.description.includes('代表工具'), false,
    'MCP selection must use the service business description, not an arbitrary first-N tool preview');
  assert.ok(selector.description.includes('选定服务后再调用该服务提供的工具'));
  assert.ok(selector.description.includes('加载后当前批次已包含所需工具时请直接调用'),
    'selector must not treat a pre-selection batch as already loaded');
  assert.ok(selector.description.includes('用户明确点名系统时'), 'selector must direct the model to the named system');
  assert.ok(selector.description.includes('每轮最多提供 128 个 MCP 工具'));
  assert.ok(selector.description.includes('不要重复调用本工具'), 'selector must stop repeat selection once tools are loaded');
  assert.ok(selector.description.includes('仅在切换服务或按 next_cursor 翻页时再次调用'));
  assert.strictEqual(selector.inputSchema.properties.server_id.enum.length, 50);
  assert.strictEqual(selector.description.includes('业务范围'), false, 'selector must not revive the retired businessScope concept');
  for (const server of plugins) {
    const suffix = server.id.slice(-2);
    assert.ok(selector.description.includes(server.id), 'selector must include every server id');
    assert.ok(selector.description.includes(server.label), 'selector must include every server label');
    assert.strictEqual(selector.description.includes('可选工具'), false,
      'selector must not expose tool counts because tool volume is not service relevance');
    assert.ok(selector.description.includes('业务说明：说明' + suffix), 'selector must keep a business-description summary for every server');
  }
}

async function testImageToolAcceptsPublicCrossOriginResultWithoutForwardingCredentials() {
  const calls = [];
  const delivered = [];
  const request = makeRequest({
    model: { chat: 'gpt-test', image: 'image-model' },
    options: { reasoningEnabled: false },
  });
  const adapter = createImageToolAdapter({
    request,
    resources: [],
    artifacts: [],
    upstream: {
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-secret',
      extraHeaders: { Authorization: 'Bearer header-secret', 'X-Tenant': 'tenant-secret' },
    },
    onArtifactsReady: staged => delivered.push(...staged),
    runImageJobImpl: async job => {
      job.status = 'done';
      job.data = { data: [{ url: 'https://cdn.example.net/image.png' }] };
      return job;
    },
    upstreamFetch: (url, options) => {
      calls.push({ url, options });
      const response = {
        ok: true,
        status: 200,
        headers: { get: name => name.toLowerCase() === 'content-type' ? 'image/png' : null },
        body: (async function* body() { yield Buffer.from(PNG_BASE64, 'base64'); })(),
      };
      return {
        response: Promise.resolve(response),
        touch() {},
        cleanup() {},
      };
    },
  });

  const result = await adapter.execute({ name: 'image_generate', args: { prompt: 'draw a cat' } });
  assert.strictEqual(result.artifacts.length, 1);
  assert.strictEqual(delivered.length, 1);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'https://cdn.example.net/image.png');
  assert.deepStrictEqual(calls[0].options.headers, {}, 'cross-origin image reads must not forward API credentials or custom headers');
  assert.strictEqual(calls[0].options.crossOriginRedirect, 'safe');
}


async function testResourceToolLoadsOnlyRequestedDeferredResources() {
  const ready = imageResource('img_ready');
  const deferredImage = {
    id: 'img_deferred',
    type: 'image',
    name: 'deferred.png',
    mime: 'image/png',
    source: 'current',
    deferred: true,
    bytes: 24,
  };
  const failedImage = {
    id: 'img_failed',
    type: 'image',
    name: 'failed.png',
    mime: 'image/png',
    source: 'current',
    deferred: true,
    bytes: 24,
  };
  const deferredFile = {
    id: 'file_deferred',
    type: 'file',
    name: 'deferred.txt',
    mime: 'text/plain',
    source: 'history',
    deferred: true,
    bytes: 9,
    textChars: 4,
  };
  const resources = [ready, deferredImage, failedImage, deferredFile];
  const loadCalls = [];
  const adapter = createResourceToolAdapter({
    resources,
    loadResources: async ids => {
      loadCalls.push([...ids]);
      const loaded = [];
      const failed = [];
      for (const id of ids) {
        const resource = resources.find(item => item.id === id);
        if (!resource || resource.deferred !== true) continue;
        if (id === failedImage.id) {
          failed.push({ id, message: '附件已被清理' });
          continue;
        }
        delete resource.deferred;
        if (resource.type === 'image') resource.data = PNG_DATA_URL;
        else resource.text = '说明正文';
        loaded.push(id);
      }
      return { loaded, failed };
    },
  });

  assert.deepStrictEqual(adapter.listTools().map(item => item.name), ['resource_read']);
  const resourceTool = adapter.listTools()[0];
  assert.ok(resourceTool.description.includes('最后一张') && resourceTool.description.includes('sourceIndex'),
    'resource_read must explain how to resolve explicit references to recent generated images');
  assert.ok(resourceTool.description.includes('声称没有图片') || resourceTool.description.includes('没有图片或没有附件'),
    'resource_read must forbid denying image availability before loading');
  const result = await adapter.execute({
    name: 'resource_read',
    args: { resource_ids: [ready.id, deferredImage.id, failedImage.id] },
  });
  assert.deepStrictEqual(loadCalls, [[deferredImage.id, failedImage.id]],
    'already loaded resources and non-deferred evidence must not be requested from the browser again');
  const payload = JSON.parse(result.content);
  assert.strictEqual(payload.ok, false);
  assert.deepStrictEqual(payload.loaded.map(item => item.id), [ready.id, deferredImage.id]);
  assert.deepStrictEqual(payload.failed.map(item => item.id), [failedImage.id]);
  assert.match(payload.guidance, /重新上传|重试/);
  assert.strictEqual(deferredImage.deferred, undefined);
  assert.strictEqual(failedImage.deferred, true);
  assert.strictEqual(deferredFile.deferred, true);
  assert.ok(adapter.listTools().some(item => item.name === 'resource_read'),
    'remaining deferred resources must keep the read tool available');

  await expectReject(
    adapter.execute({ name: 'resource_read', args: { resource_ids: ['missing_resource'] } }),
    error => error.code === 'AGENT_INVALID_TOOL_ARGUMENTS' && error.fatal === false,
  );
  await expectReject(
    adapter.execute({ name: 'resource_read', args: { resource_ids: Array.from({ length: MAX_RESOURCE_IDS + 1 }, (_, i) => ready.id + i) } }),
    error => error.code === 'AGENT_INVALID_TOOL_ARGUMENTS' && error.fatal === false,
  );
  await expectReject(
    adapter.execute({ name: 'resource_read', args: { resource_ids: [deferredImage.id, deferredImage.id] } }),
    error => error.code === 'AGENT_INVALID_TOOL_ARGUMENTS' && error.fatal === false,
  );
  await expectReject(
    adapter.execute({ name: 'resource_read', args: { resource_ids: [deferredImage.id], extra: true } }),
    error => error.code === 'AGENT_INVALID_TOOL_ARGUMENTS' && error.fatal === false,
  );
  const unavailableAdapter = createResourceToolAdapter({ resources: [{ ...deferredFile }] });
  await expectReject(
    unavailableAdapter.execute({ name: 'resource_read', args: { resource_ids: [deferredFile.id] } }),
    error => error.code === 'AGENT_RESOURCE_READ_UNAVAILABLE' && error.fatal === false,
  );
}

async function testAgentPartialResourceReadKeepsEvidenceAndBlocksDependentMcpWrite() {
  const ready = imageResource('ready');
  const missing = { ...imageResource('missing'), deferred: true };
  delete missing.data;
  const service = makePluginService([plugin('demo', { tools: [tool('update', { risk: 'write' })] })]);
  const request = makeRequest({
    resources: [ready, missing],
    capabilities: { mcp: { enabled: true, allowedToolIds: ['demo:update'] } },
  });
  const runtime = createAgentToolRuntime({
    request, pluginService: service, resources: request.resources,
    loadResources: async () => ({ loaded: [], failed: [{ id: missing.id, message: 'unavailable' }] }),
  });
  const result = await runAgentKernel({
    request, toolRuntime: runtime,
    driver: { createSession: () => ({
      runTurn({ round, functionOutputs }) {
        if (round === 1) return { text: '', functionCalls: [
          { name: 'resource_read', callId: 'read', arguments: JSON.stringify({ resource_ids: [ready.id, missing.id] }) },
          { name: 'mcp__demo__update', callId: 'write', arguments: '{}' },
        ] };
        const partial = JSON.parse(functionOutputs[0].output);
        assert.strictEqual(partial.ok, false);
        assert.strictEqual(partial.loaded[0].id, ready.id);
        assert.strictEqual(JSON.parse(functionOutputs[1].output).error.code, 'AGENT_TOOL_LOOP_STOPPED');
        return { text: '未执行更新', functionCalls: [] };
      },
    }) },
  });
  assert.strictEqual(result.toolCalls, 1);
  assert.strictEqual(service.calls.length, 0);
}

async function testResourceToolDisappearsAfterAllDeferredResourcesLoad() {
  const image = {
    id: 'img_all',
    type: 'image',
    name: 'all.png',
    mime: 'image/png',
    source: 'current',
    deferred: true,
    bytes: 24,
  };
  const fileResource = {
    id: 'file_all',
    type: 'file',
    name: 'all.txt',
    mime: 'text/plain',
    source: 'quoted',
    deferred: true,
    bytes: 8,
  };
  const resources = [image, fileResource];
  const adapter = createResourceToolAdapter({
    resources,
    loadResources: async ids => {
      for (const id of ids) {
        const resource = resources.find(item => item.id === id);
        if (!resource) continue;
        delete resource.deferred;
        if (resource.type === 'image') resource.data = PNG_DATA_URL;
        else resource.text = '正文';
      }
      return { loaded: [...ids], failed: [] };
    },
  });
  const result = await adapter.execute({
    name: 'resource_read',
    args: { resource_ids: [image.id, fileResource.id] },
  });
  assert.strictEqual(JSON.parse(result.content).ok, true);
  assert.deepStrictEqual(adapter.listTools(), [],
    'the lifecycle tool must disappear once every resource has real content');
}

async function testImageToolAutoLoadsDeferredEditResources() {
  const resources = [
    { ...imageResource('target_1'), data: undefined, deferred: true, bytes: 24 },
    { ...imageResource('ref_1'), data: undefined, deferred: true, bytes: 24 },
    { ...imageResource('style_1'), data: undefined, deferred: true, bytes: 24 },
    { ...imageResource('mask_1'), data: undefined, deferred: true, bytes: 24 },
  ].map(resource => {
    delete resource.data;
    return resource;
  });
  const loadCalls = [];
  const captured = [];
  const request = makeRequest({ resources: resources.map(item => ({ ...item })) });
  const adapter = createImageToolAdapter({
    request,
    resources,
    artifacts: [],
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    loadResources: async ids => {
      loadCalls.push([...ids]);
      for (const id of ids) {
        const resource = resources.find(item => item.id === id);
        if (!resource) continue;
        resource.data = PNG_DATA_URL;
        delete resource.deferred;
      }
      return { loaded: [...ids], failed: [] };
    },
    onArtifactsReady: () => {},
    runImageJobImpl: makeImageJobRunner(captured),
  });

  const result = await adapter.execute({
    name: 'image_edit',
    args: {
      prompt: '同时生成两张海边版本',
      prompts: ['清晨薄雾中的海边', '夕阳下的海边'],
      target_image_id: 'target_1',
      reference_image_ids: ['ref_1'],
      style_reference_image_ids: ['style_1'],
      mask_image_id: 'mask_1',
      count: 2,
      task_count: 2,
    },
  });
  assert.deepStrictEqual(loadCalls, [['target_1', 'ref_1', 'style_1', 'mask_1']],
    'an edit call must load all referenced deferred images before starting the concurrent batch');
  assert.strictEqual(captured.length, 2, 'image edit variants must still run concurrently after loading');
  assert.ok(resources.every(item => item.deferred === undefined && item.data === PNG_DATA_URL));
  assert.ok(captured.every(entry => entry.job.files.length === 3 && entry.job.files.every(file => file.data === PNG_DATA_URL)));
  assert.ok(captured.every(entry => entry.job.masks.length === 1 && entry.job.masks[0].data === PNG_DATA_URL));
  assert.strictEqual(result.artifacts.length, 2);

  let nonImageLoadCalls = 0;
  const fileResource = {
    id: 'file_target',
    type: 'file',
    name: 'notes.txt',
    mime: 'text/plain',
    source: 'current',
    deferred: true,
    bytes: 5,
  };
  const fileAdapter = createImageToolAdapter({
    request: makeRequest({ resources: [fileResource] }),
    resources: [fileResource],
    artifacts: [],
    upstream: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
    loadResources: async () => {
      nonImageLoadCalls += 1;
      return { loaded: [], failed: [] };
    },
    runImageJobImpl: makeImageJobRunner([]),
  });
  await expectReject(
    fileAdapter.execute({ name: 'image_edit', args: { prompt: '编辑', target_image_id: fileResource.id } }),
    error => error.code === 'AGENT_RESOURCE_INVALID' && error.fatal === true,
  );
  assert.strictEqual(nonImageLoadCalls, 0, 'non-image resource IDs must fail without requesting attachment bytes');
}

async function testMcpDefaultSelectionIsResolvedByBackend() {
  const orders = plugin('orders', { tools: [tool('query')] });
  const service = makePluginService([orders]);
  service.defaultSelectedToolIds = () => ['orders:query'];
  const request = makeRequest({
    capabilities: { mcp: { enabled: true, selectionMode: 'default', allowedToolIds: [], clientTokens: {} } },
  });
  const adapter = createMcpToolAdapter({ pluginService: service, request });
  const descriptors = await adapter.listTools();
  assert.ok(descriptors.some(item => item.toolName === 'query'), 'backend default selection must resolve catalog tools without frontend IDs');
}

module.exports = [
  testAgentRunDefaultsToThirtyMinutesWithoutExtendingBuiltinToolCalls,
  testResourceToolLoadsOnlyRequestedDeferredResources,
  testResourceToolDisappearsAfterAllDeferredResourcesLoad,
  testAgentPartialResourceReadKeepsEvidenceAndBlocksDependentMcpWrite,
  testImageToolAutoLoadsDeferredEditResources,
  testMcpDefaultSelectionIsResolvedByBackend,
  testMcpLongPollSurvivesOrdinaryTimeoutAndReturnsFreshProgress,
  testMcpWaitRespectsAdminAndRemainingRunDeadlines,
  testMcpCancellationAfterHeadersAbortsTheOpenToolStream,
  testMcpExplicitWaitIsFreshOnlyAcrossTurnsAndNeverInferredForOrdinaryReads,
  testAgentKernelStopsMcpSelectorCyclesWithoutBlockingUsefulSwitches,
  testMcpSingleServerAutoLoadsAllowedToolsWithBusinessMetadata,
  testMcpBusinessDescriptionIsRenderedAsMarkdown,
  testMcpToolDescriptionIsDeliveredInFullWithinDefinitionBudget,
  testMcpUsageInstructionsUseQualifiedToolNames,
  testMcpUsageInstructionsStayScopedToTheirServer,
  testAgentToolRuntimeCarriesMcpInstructionsOnce,
  testMcpMultipleServersExposeDirectlyWithinBudgetAndSelectOnlyWhenOverBudget,
  testMcpSelectedServerToolsKeepGuidanceFirstAndMarkPollingTools,
  testMcpMultipleServersReplaceActiveBatchWhenSwitching,
  testAgentKernelReselectsMcpServerAfterSwitchingAway,
  testMcpRepeatSelectionOfActiveBatchReturnsGuidanceWithoutReset,
  testMcpLargeSingleServerLoadsBatchesAcrossRounds,
  testMcpPagedDirectoryReusesSchemaSizesButRechecksAuthorizationAndBudget,
  testMcpBatchRejectsInvalidCursorAndStaleTools,
  testMcpSelectorDescriptionCoversFiftyServersWithinBudget,
  testMcpRejectsUnselectedUnauthorizedAndInvalidSelection,
  testMcpClientAuthUsesPerRequestUserTokenAndNeverServerToken,
  testMcpClientFirstAuthAllowsServerFallbackAndPrefersUserToken,
  testMcpFailureMappingDistinguishesUnauthorizedAndForbidden,
  testMcpFailureMappingPreservesSafeUpstreamDiagnostic,
  testMcpToolsDefaultEnabledDoesNotRestrictExplicitSelection,
  testMcpRejectsNonMcpSelectionAndKeepsNamesSafeAndStable,
  testMcpFailsClosedWhenSelectedToolsCannotAllLoad,
  testMcpReconcilesRemovedToolsAfterReadyCatalogRefresh,
  testMcpCatalogMigrationCarriesForwardNewReadTools,
  testMcpCatalogMigrationForcesRefreshOfStaleDiscoveryCache,
  testMcpCatalogMigrationPreservesOmittedToolsWithoutStaleSelection,
  testMcpFailsClosedWhenSelectedServerRemainsUnavailable,
  testMcpFailsClosedWhenAllSelectedToolsWereRemoved,
  testImageToolUsesGptImageCompatibleParameterEnums,
  testImageToolsKeepBatchArgumentsInTheSchemaAndActionsInTheDescription,
  testImageToolGeneratesMultipleArtifactsWithoutLeakingBytesOrUrls,
  testImageToolAcceptsPublicCrossOriginResultWithoutForwardingCredentials,
  testImageToolGeneratedImagesAreNotEditableUntilFrontendReuploadsThem,
  testImageToolEditMapsTargetReferenceStyleAndMaskRoles,
  testImageToolDropsRedundantTargetFromReferenceRoles,
  testImageToolRejectsInvalidParametersResourcesAndProviderCapabilities,
  testImageToolRejectsReadableButNonEditableMimeGracefully,
  testImageToolReportsTaskLimitAndStopsBeforeExceedingIt,
  testImageLimitReturnsToModelInsteadOfFailingAgentJob,
  testImageToolDefaultsAndGuidesConcurrentBatchesForMultiImageRequests,
  testImageToolTreatsPromptsAsAuthoritativeAndExplainsBatchOverflow,
  testImageToolExecutesPromptDefinedBatchWhenCountCarriesTaskTotal,
  testAgentDeliversFullCapitalPosterPlanInBoundedBatches,
  testImagePlanRejectsUnexpectedFieldsBeforeBillingAndTracesOnlyTheirShape,
  testImagePlanDerivesMissingTotalFromCompleteListWithoutChangingExecutionLimits,
  testAgentStartsFourOfSixteenPostersWithOnlyPerImagePrompts,
  testImageToolsRequireRealInstructionsButNotARedundantSharedPrompt,
  testAgentValidatesWholeImagePlanBeforeStartingTheFirstBatch,
  testAgentReturnsOneReceiptForSplitImagePlansAndStopsAfterFailure,
  testImageToolRequiresDistinctIndependentPromptsForConcurrentGeneration,
  testImageToolKeepsEditTaskIdentityAnchoredToTargetImage,
  testImageToolRejectsDuplicateConcurrentImages,
  testImageToolRunsGenerationConcurrentlyUpToDefaultFour,
  testImageToolRunsEditVariantsConcurrentlyUpToDefaultFour,
  testImageToolConcurrentFailureCancelsSiblingsWithoutPartialCommit,
  testImageMimeDetectionUsesMagicBytesAndRejectsInvalidOrGuessedInput,
];
