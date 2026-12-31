'use strict';

const assert = require('assert');
const contract = require('../../shared/agent-contract');
const {
  runAgentKernel,
  normalizeToolOutput,
  normalizeExecutionResult,
  unwrapNestedToolArguments,
  MAX_STALLED_ROUNDS,
} = require('../../server/services/agent/kernel.service');

function makeRequest(overrides = {}) {
  return contract.assertAgentRunRequest({
    schema_version: 'agent_run.v1',
    model: { chat: 'test-chat', image: 'test-image' },
    messages: [{ role: 'user', content: '你好' }],
    resources: [],
    mode: 'auto',
    capabilities: { webSearch: true, images: true, mcp: { enabled: false } },
    options: { reasoningEnabled: false },
    ...overrides,
  });
}

function tool(name, extra = {}) {
  const risk = extra.risk || 'read';
  return {
    name,
    title: name,
    description: name,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    source: 'builtin',
    capability: 'mcp',
    stage: 'execute_capability',
    risk,
    effect: risk === 'read' ? 'none' : 'state_change',
    cachePolicy: risk === 'read' ? 'reuse' : 'never',
    toolName: name,
    timeoutMs: contract.AGENT_RUN_TIMEOUT_DEFAULT_MS,
    ...extra,
  };
}

function toolCall(callId, name, args = {}) {
  return { callId, name, arguments: JSON.stringify(args) };
}

function fakeDriver(handler) {
  return {
    createSession({ onTextDelta, onReasoningDelta, onNativeTool, onFunctionCall, signal }) {
      return {
        async runTurn(input) {
          return handler({ ...input, onTextDelta, onReasoningDelta, onNativeTool, onFunctionCall, signal });
        },
        close() {},
      };
    },
  };
}

async function testAgentKernelStreamsDirectAnswerWithoutExtraRound() {
  const events = [];
  const traces = [];
  let toolListCalls = 0;
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async ({ onTextDelta }) => {
      onTextDelta('你');
      onTextDelta('好');
      return { text: '你好', reasoning: '', functionCalls: [], streamedText: true };
    }),
    toolRuntime: {
      listTools() {
        toolListCalls += 1;
        return { functionTools: [], providerTools: [] };
      },
      async execute() { throw new Error('no tools'); },
    },
    onEvent: event => events.push(event),
    onTrace: trace => traces.push(trace),
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.text, '你好');
  assert.strictEqual(result.rounds, 1);
  assert.strictEqual(result.toolCalls, 0);
  assert.strictEqual(toolListCalls, 1);
  assert.deepStrictEqual(events.filter(event => event.type === 'text_delta').map(event => event.delta), ['你', '好']);
  assert.ok(events.some(event => event.type === 'completed'));
  assert.strictEqual(result.trace.status, 'ready');
  assert.strictEqual(result.trace.steps.length, 1, 'direct answers must not synthesize per-round compose steps');
  assert.strictEqual(result.trace.steps[0].summary, '已完成理解');
  assert.ok(traces.length > 0);
}

async function testAgentKernelReportsOfferedToolsForRequestTrace() {
  const offered = [];
  const request = makeRequest({ model: { chat: 'deepseek-pro', image: 'gpt-image-flash' } });
  const result = await runAgentKernel({
    request,
    driver: fakeDriver(() => ({ text: 'Unable to generate an image', reasoning: '', functionCalls: [], streamedText: true })),
    toolRuntime: {
      listTools: () => ({
        functionTools: [tool('image_generate', { source: 'builtin', capability: 'image', effect: 'state_change' })],
        providerTools: [],
      }),
      execute: async () => { throw new Error('not expected'); },
    },
    onRoundTools: event => offered.push(event),
  });
  assert.strictEqual(result.text, 'Unable to generate an image');
  assert.strictEqual(offered.length, 1);
  assert.deepStrictEqual(offered[0].functionTools.map(item => item.name), ['image_generate']);
  assert.deepStrictEqual(offered[0].request.model, { chat: 'deepseek-pro', image: 'gpt-image-flash' });
  assert.strictEqual(offered[0].finalize, false);
  assert.strictEqual(offered[0].finalizeReason, '');
  assert.strictEqual(offered[0].stalledRounds, 0);
  assert.strictEqual(offered[0].toolCalls, 0);
  assert.strictEqual(offered[0].maxToolActions, contract.AGENT_MAX_TOOL_ACTIONS);
}

async function testAgentKernelPassesMcpInstructionsOncePerServer() {
  const received = [];
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async ({ mcpInstructions }) => {
      received.push(mcpInstructions);
      return { text: '完成', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => ({
        functionTools: [tool('mcp__work__run', { source: 'mcp', serverName: 'Work', toolName: 'run' })],
        providerTools: [],
        mcpInstructions: [
          { id: 'work', label: 'Work', businessDescription: '工单处理服务。', instructions: '第一份规则' },
          { id: 'work', label: 'Work', businessDescription: '重复说明应被丢弃', instructions: '重复规则应被丢弃' },
          { id: 'business-only', label: 'Business', businessDescription: '仅业务说明' },
          { id: 'empty', label: 'Empty', instructions: '' },
        ],
      }),
      execute: async () => 'ok',
    },
  });
  assert.strictEqual(result.status, 'done');
  assert.deepStrictEqual(received, [[
    { id: 'work', label: 'Work', businessDescription: '工单处理服务。', instructions: '第一份规则' },
    { id: 'business-only', label: 'Business', businessDescription: '仅业务说明' },
  ]], 'MCP service descriptions and instructions must reach the driver once per server and remain scoped to the round');
}

async function testAgentKernelUnwrapsNestedToolEnvelopeOnlyForDeclaredArguments() {
  const descriptor = tool('image_generate', {
    source: 'builtin',
    capability: 'image',
    effect: 'state_change',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        task_count: { type: 'integer' },
        image_only: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  });
  const direct = unwrapNestedToolArguments({
    tool_name: { prompt: '画一只橘猫', task_count: 1, image_only: true },
  }, descriptor);
  assert.deepStrictEqual(direct, {
    value: { prompt: '画一只橘猫', task_count: 1, image_only: true },
    repaired: true,
  });
  assert.deepStrictEqual(unwrapNestedToolArguments({
    tool_name: { name: 'image_generate', arguments: { prompt: '画猫', task_count: 1 } },
  }, descriptor), {
    value: { prompt: '画猫', task_count: 1 },
    repaired: true,
  });
  const invalid = { tool_name: { prompt: '画猫', undeclared: true } };
  assert.deepStrictEqual(unwrapNestedToolArguments(invalid, descriptor), {
    value: invalid,
    repaired: false,
  }, 'unknown nested fields must stay visible to strict tool validation');

  const seen = [];
  let round = 0;
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(() => {
      round += 1;
      if (round === 1) {
        return {
          text: '',
          functionCalls: [toolCall('nested_1', 'image_generate', {
            tool_name: { prompt: '画一只橘猫', task_count: 1, image_only: true },
          })],
        };
      }
      return { text: '图片已处理。', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => ({ functionTools: [descriptor], providerTools: [] }),
      execute: async call => {
        seen.push(call);
        return { content: JSON.stringify({ ok: true }) };
      },
    },
  });
  assert.strictEqual(result.status, 'done');
  assert.deepStrictEqual(seen[0].args, { prompt: '画一只橘猫', task_count: 1, image_only: true },
    'the model\'s nested tool envelope must be normalized before image validation');
}

async function testAgentKernelHidesRecoverableImageArgumentRejectionsFromUserTrace() {
  const descriptor = tool('image_generate', {
    source: 'builtin',
    capability: 'image',
    effect: 'state_change',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        task_count: { type: 'integer' },
        image_only: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  });
  const events = [];
  const imageTrace = [];
  let round = 0;
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(() => {
      round += 1;
      if (round === 1) {
        return {
          text: '',
          functionCalls: [toolCall('bad_image_1', 'image_generate', {
            prompt: '画猫', task_count: 1, image_only: true,
          })],
        };
      }
      return { text: '图片任务未完成，请稍后重试。', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => ({ functionTools: [descriptor], providerTools: [] }),
      execute: async () => {
        throw Object.assign(new Error('invalid image args'), {
          code: 'AGENT_INVALID_TOOL_ARGUMENTS',
          fatal: false,
          toolMessage: '图片工具不支持参数：tool_name。',
          toolTraceSummary: '图片工具包含不支持参数，未执行生图',
        });
      },
    },
    onEvent: event => events.push(event),
    onImageToolTrace: row => imageTrace.push(row),
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.text, '图片任务未完成，请稍后重试。');
  assert.ok(!result.trace.steps.some(step => step.capability === 'image'),
    'recoverable image argument mistakes must not remain as user-facing failed image steps');
  assert.ok(!events.some(event => event.type === 'tool_failed' && event.capability === 'image'),
    'the internal correction must not emit a user-visible image tool failure event');
  const failed = imageTrace.find(row => row.status === 'failed');
  assert.strictEqual(failed?.failure, 'invalid_arguments');
  assert.strictEqual(failed?.tool, 'image_generate');
}

async function testAgentKernelFinishesWithAvailableToolsWithoutRequestingAHandoff() {
  const events = [];
  let emittedDuringTurn = 0;
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ round, onTextDelta }) => {
      assert.strictEqual(round, 1, 'a complete text response must not be generated again');
      onTextDelta('最终');
      onTextDelta('回答');
      emittedDuringTurn = events.filter(event => event.type === 'text_delta').length;
      return { text: '最终回答', streamedText: true, functionCalls: [] };
    }),
    toolRuntime: { listTools: () => [tool('lookup')], execute: () => assert.fail('no tool needed') },
    onEvent: event => events.push(event),
    onTrace: trace => events.push(trace),
  });
  assert.strictEqual(result.text, '最终回答');
  assert.strictEqual(result.toolCalls, 0);
  assert.strictEqual(emittedDuringTurn, 0, 'unclassified text must not start the answer while tools are possible');
  assert.deepStrictEqual(events.filter(event => event.progressText).map(trace => trace.progressText), ['最终', '最终回答']);
  assert.deepStrictEqual(events.filter(event => event.type === 'text_delta').map(event => event.delta), ['最终回答']);
  const answerIndex = events.findIndex(event => event.type === 'text_delta');
  assert.strictEqual(events[answerIndex - 1].progressText, '最终回答', 'the panel must stay populated until the answer arrives');
  assert.ok(!events.some(event => event.type === 'text_reset'));
  assert.ok(!result.trace.progressText, 'the confirmed answer must not remain in the process card');
}

async function testAgentKernelPreservesInitialUnphasedTextWhenThePhaseArrivesLate() {
  const deltas = [];
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ onTextDelta }) => {
      onTextDelta('前缀');
      assert.deepStrictEqual(deltas, []);
      onTextDelta('后缀', { phase: 'final_answer' });
      assert.strictEqual(deltas.join(''), '前缀后缀');
      onTextDelta('。');
      assert.strictEqual(deltas.join(''), '前缀后缀。', 'the confirmed answer must keep streaming');
      return { text: '前缀后缀。', streamedText: true, functionCalls: [] };
    }),
    toolRuntime: { listTools: () => [tool('lookup')], execute: () => assert.fail('no tool needed') },
    onEvent: event => { if (event.type === 'text_delta') deltas.push(event.delta); },
  });
  assert.strictEqual(result.text, '前缀后缀。');
  assert.strictEqual(deltas.join(''), result.text);
  assert.ok(!result.trace.progressText);
}

async function testAgentKernelTimeoutStopsDependentWriteInTheSameBatch() {
  const executed = [];
  await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ round, finalize, tools, functionOutputs }) => {
      if (round === 1) return { text: '', functionCalls: [toolCall('read', 'lookup'), toolCall('write', 'update')] };
      assert.strictEqual(finalize, false, 'a timeout must return to the model with tools available');
      assert.deepStrictEqual(tools.map(item => item.name), ['lookup', 'update']);
      assert.strictEqual(JSON.parse(functionOutputs[1].output).error.code, 'AGENT_TOOL_LOOP_STOPPED');
      return { text: 'The lookup timed out; the update was not executed.', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('lookup'), tool('update', { risk: 'write' })],
      execute({ name }) {
        executed.push(name);
        throw Object.assign(new Error('timeout'), { code: 'PLUGIN_TIMEOUT' });
      },
    },
  });
  assert.deepStrictEqual(executed, ['lookup']);
}

async function testAgentKernelBlocksSideEffectsAfterRecoverableFailures() {
  for (const code of ['MCP_TOOL_ERROR', 'PLUGIN_ARGUMENT_INVALID', 'MCP_HTTP_ERROR']) {
    const executed = [];
    const result = await runAgentKernel({
      request: makeRequest(),
      driver: fakeDriver(({ round, functionOutputs, finalize }) => {
        if (round === 1) return { text: '', functionCalls: [
          toolCall('read', 'lookup'), toolCall('write', 'update'), toolCall('other', 'send'),
        ] };
        assert.deepStrictEqual(executed, ['lookup'], 'a failed prerequisite must prevent both mutations');
        assert.strictEqual(finalize, false, 'a recoverable failure can be reconsidered in a new turn');
        assert.deepStrictEqual(functionOutputs.map(item => item.callId), ['read', 'write', 'other']);
        assert.deepStrictEqual(functionOutputs.map(item => JSON.parse(item.output).error.code),
          [code, 'AGENT_TOOL_LOOP_STOPPED', 'AGENT_TOOL_LOOP_STOPPED']);
        return { text: '未执行更新', functionCalls: [] };
      }),
      toolRuntime: {
        listTools: () => [tool('lookup'), tool('update', { risk: 'write' }), tool('send', { risk: 'external' })],
        execute({ name }) {
          executed.push(name);
          if (name === 'lookup') throw Object.assign(new Error('lookup failed'), { code, fatal: false });
          return 'updated';
        },
      },
    });
    assert.strictEqual(result.toolCalls, 1);
  }
}

async function testAgentKernelFinalizesPartialReadBatchWithAllCallIds() {
  const executed = [];
  const result = await runAgentKernel({
    request: makeRequest(),
    limits: { maxToolActions: 2 },
    driver: fakeDriver(({ round, finalize, tools, functionOutputs, historyOutputs }) => {
      if (round === 1) return { text: '', functionCalls: [toolCall('a', 'lookup', { id: 1 })] };
      if (round === 2) return { text: '', functionCalls: [
        toolCall('b', 'lookup', { id: 2 }), toolCall('c', 'lookup', { id: 3 }), toolCall('d', 'lookup', { id: 4 }),
      ] };
      assert.strictEqual(finalize, true);
      assert.deepStrictEqual(tools, []);
      assert.deepStrictEqual(historyOutputs.map(item => item.callId), ['a', 'b', 'c', 'd']);
      assert.strictEqual(historyOutputs[0].output, 'result 1');
      assert.strictEqual(functionOutputs[0].output, 'result 2');
      for (const item of functionOutputs.slice(1)) {
        assert.strictEqual(JSON.parse(item.output).error.code, 'AGENT_TOOL_LIMIT_EXCEEDED');
      }
      return { text: '仅查询了前两项', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('lookup')],
      execute({ args }) { executed.push(args.id); return `result ${args.id}`; },
    },
  });
  assert.deepStrictEqual(executed, [1, 2]);
  assert.strictEqual(result.toolCalls, 2);
  assert.strictEqual(result.text, '仅查询了前两项');
}

async function testAgentKernelTimesOutPollingOnceWithoutWaitingAgainOrBlockingOtherTasks() {
  const polled = [];
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ round, functionOutputs }) => {
      const poll = (id, waitSeconds) => toolCall('poll_' + round + id, 'progress', { taskId: id, waitSeconds });
      if (round === 1) return { text: '', functionCalls: [poll('a', 45), poll('b', 30)] };
      if (round === 2) return { text: '', functionCalls: [poll('a', 30), poll('b', 45)] };
      assert.strictEqual(JSON.parse(functionOutputs[0].output).ok, false);
      assert.strictEqual(functionOutputs[1].output, 'done');
      return { text: 'A 超时，B 已完成', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('progress', { repeatPolicy: 'polling', inputSchema: {
        type: 'object', properties: { taskId: { type: 'string' }, waitSeconds: { type: 'integer' } },
      } })],
      execute({ args }) {
        polled.push(args.taskId);
        if (args.taskId === 'a') throw Object.assign(new Error('timeout'), { code: 'PLUGIN_TIMEOUT' });
        return args.waitSeconds === 45 ? 'done' : 'pending';
      },
    },
  });
  assert.deepStrictEqual(polled, ['a', 'b', 'b']);
  assert.strictEqual(result.trace.steps.filter(step => step.status === 'failed').length, 1);
}

async function testAgentKernelLoopsThroughToolCallsAndFeedsOutputsBack() {
  const calls = [];
  const executions = [];
  let turn = 0;
  const result = await runAgentKernel({
    request: makeRequest({ messages: [{ role: 'user', content: '查询订单' }] }),
    driver: fakeDriver(async input => {
      turn += 1;
      calls.push(input);
      if (turn === 1) {
        return {
          text: '',
          functionCalls: [{ callId: 'call_1', name: 'mcp__orders__query', arguments: '{"id":"1001"}' }],
          streamedText: false,
        };
      }
      assert.strictEqual(input.functionOutputs.length, 1);
      assert.strictEqual(input.functionOutputs[0].callId, 'call_1');
      assert.strictEqual(input.functionOutputs[0].output, '订单 1001 已发货');
      return { text: '订单已经发货。', functionCalls: [], streamedText: false };
    }),
    toolRuntime: {
      listTools() { return [tool('mcp__orders__query', { title: '查询订单' })]; },
      async execute(call) {
        executions.push(call);
        return { content: '订单 1001 已发货', display: { label: '查询订单', summary: '已完成能力调用：查询订单' } };
      },
    },
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.text, '订单已经发货。');
  assert.strictEqual(result.rounds, 2);
  assert.strictEqual(result.toolCalls, 1);
  assert.strictEqual(calls[0].functionOutputs, null);
  assert.deepStrictEqual(executions[0].args, { id: '1001' });
  const toolStep = result.trace.steps.find(step => step.id === 'tool-call_1');
  assert.strictEqual(toolStep.status, 'completed');
  assert.strictEqual(toolStep.capability, 'mcp');
  assert.strictEqual(toolStep.summary, '已完成能力调用：查询订单');
}

async function testAgentKernelDropsToolRoundTextFromFinalReply() {
  const events = [];
  const traces = [];
  const narrativeTraceDuringTurn = [];
  const textCountsDuringTurn = [];
  let turn = 0;
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async input => {
      turn += 1;
      if (turn === 1) {
        input.onTextDelta('我先查询一下。', { phase: 'commentary' });
        narrativeTraceDuringTurn.push(traces.at(-1)?.progressText || '');
        textCountsDuringTurn.push(events.filter(event => event.type === 'text_delta').length);
        return {
          text: '我先查询一下。',
          streamedText: true,
          functionCalls: [{ callId: 'call_pre', name: 'mcp__x__search', arguments: '{}' }],
        };
      }
      assert.strictEqual(input.functionOutputs.length, 1);
      input.onTextDelta('最终', { phase: 'final_answer' });
      textCountsDuringTurn.push(events.filter(event => event.type === 'text_delta').length);
      input.onTextDelta('回答。', { phase: 'final_answer' });
      textCountsDuringTurn.push(events.filter(event => event.type === 'text_delta').length);
      return { text: '最终回答。', functionCalls: [], streamedText: true };
    }),
    toolRuntime: {
      listTools() { return [tool('mcp__x__search')]; },
      async execute() { return { content: 'ok' }; },
    },
    onEvent: event => events.push(event),
    onTrace: trace => traces.push(trace),
  });

  assert.strictEqual(result.text, '最终回答。', 'tool-round narration must not be appended to the final reply');
  assert.deepStrictEqual(
    narrativeTraceDuringTurn,
    ['我先查询一下。'],
    'explicit commentary must stream into the process trace immediately',
  );
  assert.deepStrictEqual(
    textCountsDuringTurn,
    [0, 1, 2],
    'only explicit final_answer text may enter the message body during the turn',
  );
  assert.deepStrictEqual(
    events.filter(event => event.type === 'text_delta').map(event => event.delta),
    ['最终', '回答。'],
  );
  const toolIndex = events.findIndex(event => event.type === 'tool_started');
  const firstTextIndex = events.findIndex(event => event.type === 'text_delta');
  assert.ok(toolIndex >= 0 && firstTextIndex > toolIndex, 'tool-round narration must never emit body text before the tool starts');
  assert.strictEqual(result.trace.progressText, '我先查询一下。', 'confirmed tool-round narration must stay in the process card summary');
  assert.ok(!result.trace.progressText.includes('最终'), 'final answer text must not be stored as process narration');
}

async function testAgentKernelStreamsUnphasedNarrationOnlyInProgressWhenToolsAreOffered() {
  const events = [];
  const traces = [];
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ round, tools, onTextDelta, onFunctionCall, functionOutputs, requireToolCall }) => {
      assert.notStrictEqual(requireToolCall, true);
      assert.deepStrictEqual(tools.map(item => item.name), ['lookup']);
      if (round === 1) {
        onTextDelta('我先');
        assert.strictEqual(traces.at(-1).progressText, '我先');
        onFunctionCall?.();
        onTextDelta('查询。');
        assert.strictEqual(traces.at(-1).progressText, '我先查询。');
        return { text: '我先查询。', streamedText: true, functionCalls: [toolCall('query', 'lookup')] };
      }
      assert.strictEqual(functionOutputs[0].output, 'found');
      assert.strictEqual(traces.at(-1).progressText, '我先查询。');
      onTextDelta('已查到。');
      return { text: '已查到。', streamedText: true, functionCalls: [] };
    }),
    toolRuntime: { listTools: () => [tool('lookup')], execute: () => 'found' },
    onEvent: event => events.push(event),
    onTrace: trace => traces.push(trace),
  });
  assert.strictEqual(result.text, '已查到。');
  assert.strictEqual(result.rounds, 2);
  assert.strictEqual(result.toolCalls, 1);
  assert.ok(!events.some(event => event.type === 'text_reset'));
  assert.strictEqual(result.trace.progressText, '我先查询。');
  assert.deepStrictEqual(
    events.filter(event => event.type === 'text_delta').map(event => event.delta),
    ['已查到。'],
  );
}

async function testAgentKernelRejectsUnofferedHandoffBeforeExecutingOtherCalls() {
  await assert.rejects(runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(() => ({ text: '', functionCalls: [
      toolCall('first', 'lookup'), toolCall('ready', contract.AGENT_READY_TOOL_NAME),
    ] })),
    toolRuntime: { listTools: () => [tool('lookup')], execute: () => assert.fail('invalid batch') },
  }), { code: 'AGENT_TOOL_NOT_FOUND' });
}

async function testAgentKernelDoesNotRetryAnUnsupportedToolRequest() {
  let requests = 0;
  await assert.rejects(runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ requireToolCall }) => {
      requests += 1;
      assert.notStrictEqual(requireToolCall, true);
      throw Object.assign(new Error('unsupported'), { code: 'AGENT_TOOL_CHOICE_UNSUPPORTED' });
    }),
    toolRuntime: { listTools: () => [tool('lookup')], execute: () => assert.fail('no tools') },
  }), { code: 'AGENT_TOOL_CHOICE_UNSUPPORTED' });
  assert.strictEqual(requests, 1);
}

async function testAgentKernelPreservesLargeUnphasedFinalTextInToolCapableRound() {
  const largeText = 'a'.repeat(300 * 1024);
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ onTextDelta }) => {
      onTextDelta(largeText);
      return { text: largeText, functionCalls: [], streamedText: true };
    }),
    toolRuntime: { listTools: () => [tool('lookup')], execute: () => assert.fail('no tools') },
  });
  assert.strictEqual(result.rounds, 1);
  assert.strictEqual(result.text, largeText);
  assert.strictEqual(result.trace.progressText, undefined);
}

async function testAgentKernelStreamsUnphasedFinalAnswerWhenNoToolsAreOffered() {
  const events = [];
  let emittedDuringTurn = 0;
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async ({ onTextDelta }) => {
      onTextDelta('直接');
      onTextDelta('回答');
      emittedDuringTurn = events.filter(event => event.type === 'text_delta').length;
      return { text: '直接回答', functionCalls: [], streamedText: true };
    }),
    toolRuntime: {
      listTools() { return { functionTools: [], providerTools: [] }; },
      async execute() { throw new Error('no tools'); },
    },
    onEvent: event => events.push(event),
  });

  assert.strictEqual(emittedDuringTurn, 2, 'when no tools are offered, unphased text is already confirmed final and must stream live');
  assert.deepStrictEqual(events.filter(event => event.type === 'text_delta').map(event => event.delta), ['直接', '回答']);
  assert.strictEqual(result.text, '直接回答');
  assert.ok(!result.trace.progressText);
}

async function testAgentKernelRoutesExplicitCommentaryIntoProcessTrace() {
  const events = [];
  const traces = [];
  let emittedDuringCommentary = -1;
  let turn = 0;
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async ({ onTextDelta }) => {
      turn += 1;
      if (turn === 1) {
        onTextDelta('我先查询订单。', { phase: 'commentary' });
        emittedDuringCommentary = events.filter(event => event.type === 'text_delta').length;
        return {
          text: '',
          functionCalls: [{ callId: 'call_commentary', name: 'mcp__x__search', arguments: '{}' }],
          streamedText: false,
        };
      }
      onTextDelta('订单已发货。', { phase: 'final_answer' });
      return { text: '订单已发货。', functionCalls: [], streamedText: true };
    }),
    toolRuntime: {
      listTools() { return [tool('mcp__x__search')]; },
      async execute() { return { content: 'ok' }; },
    },
    onEvent: event => events.push(event),
    onTrace: trace => traces.push(trace),
  });

  assert.strictEqual(emittedDuringCommentary, 0, 'explicit commentary must never enter the message body');
  assert.strictEqual(traces.at(-1)?.progressText, '我先查询订单。');
  assert.deepStrictEqual(events.filter(event => event.type === 'text_delta').map(event => event.delta), ['订单已发货。']);
  assert.strictEqual(result.text, '订单已发货。');
  assert.strictEqual(result.trace.progressText, '我先查询订单。');
}

async function testAgentKernelDropsNonStreamingToolRoundTextAndDeliversFinalBlockOnce() {
  const events = [];
  const countsBeforeReturn = [];
  let turn = 0;
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async () => {
      turn += 1;
      if (turn === 1) {
        countsBeforeReturn.push(events.filter(event => event.type === 'text_delta').length);
        return {
          text: '先查询订单。',
          functionCalls: [{ callId: 'call_nonstream', name: 'mcp__x__search', arguments: '{}' }],
          streamedText: false,
        };
      }
      countsBeforeReturn.push(events.filter(event => event.type === 'text_delta').length);
      return { text: '订单已经发货。', functionCalls: [], streamedText: false };
    }),
    toolRuntime: {
      listTools() { return [tool('mcp__x__search')]; },
      async execute() { return { content: 'ok' }; },
    },
    onEvent: event => events.push(event),
  });

  assert.deepStrictEqual(countsBeforeReturn, [0, 0], 'tool-round text must not reach the live message before the final round returns');
  assert.strictEqual(result.text, '订单已经发货。');
  assert.strictEqual(result.trace.progressText, '先查询订单。', 'non-streaming tool-round narration belongs to the process card');
  const deltas = events.filter(event => event.type === 'text_delta').map(event => event.delta);
  assert.deepStrictEqual(deltas, ['订单已经发货。']);
  const toolIndex = events.findIndex(event => event.type === 'tool_started');
  const firstTextIndex = events.findIndex(event => event.type === 'text_delta');
  assert.ok(toolIndex >= 0 && firstTextIndex > toolIndex, 'non-streaming tool-round text must be dropped before tool execution');
}

async function testAgentKernelPreservesLargeNonStreamingTextBlockWithoutTruncation() {
  const largeText = 'a'.repeat(300 * 1024);
  const events = [];
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async () => ({
      text: largeText,
      functionCalls: [],
      streamedText: false,
    })),
    toolRuntime: {
      listTools() { return { functionTools: [], providerTools: [] }; },
      async execute() { throw new Error('no tools should run'); },
    },
    onEvent: event => events.push(event),
  });

  const textEvents = events.filter(event => event.type === 'text_delta');
  assert.strictEqual(textEvents.length, 1, 'non-streaming text must remain one complete block');
  assert.strictEqual(textEvents[0].delta.length, largeText.length, 'valid complete text blocks must not be truncated by the event contract');
  assert.strictEqual(result.text, largeText);
}

async function testAgentKernelDoesNotBackfillAfterStreamedText() {
  const events = [];
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async ({ onTextDelta }) => {
      onTextDelta('流式前缀');
      return {
        text: '流式前缀与仅在终态出现的后缀',
        functionCalls: [],
        streamedText: true,
      };
    }),
    toolRuntime: {
      listTools() { return { functionTools: [], providerTools: [] }; },
      async execute() { throw new Error('no tools'); },
    },
    onEvent: event => events.push(event),
  });
  assert.strictEqual(result.text, '流式前缀', 'the kernel must return only what the upstream actually streamed');
  assert.deepStrictEqual(events.filter(event => event.type === 'text_delta').map(event => event.delta), ['流式前缀']);
}

async function testAgentKernelStreamsExplicitFinalAnswerInToolCapableRound() {
  const events = [];
  let emittedDuringTurn = -1;
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async ({ onTextDelta }) => {
      onTextDelta('即时完成', { phase: 'final_answer' });
      emittedDuringTurn = events.filter(event => event.type === 'text_delta').length;
      return { text: '即时完成', functionCalls: [], streamedText: true };
    }),
    toolRuntime: {
      listTools() { return [tool('mcp__x__search')]; },
      async execute() { throw new Error('no tools should run'); },
    },
    onEvent: event => events.push(event),
  });

  assert.strictEqual(emittedDuringTurn, 1, 'explicit final_answer text must remain streaming');
  assert.deepStrictEqual(events.filter(event => event.type === 'text_delta').map(event => event.delta), ['即时完成']);
  assert.strictEqual(result.text, '即时完成');
}

async function testAgentKernelNormalizesUniqueMcpToolAlias() {
  let executed = null;
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async ({ round, tools, functionOutputs }) => {
      if (round === 1) {
        assert.ok(tools.some(item => item.name === 'mcp__authinex__discover_tools'));
        return { text: '', functionCalls: [toolCall('call_alias', 'discover_tools', { query: 'ticket' })] };
      }
      assert.strictEqual(functionOutputs[0].callId, 'call_alias');
      return { text: '查询完成', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('mcp__authinex__discover_tools', {
        source: 'mcp',
        serverName: 'AuthineX',
        toolName: 'discover_tools',
      })],
      async execute({ name }) { executed = name; return '{"tools":[]}'; },
    },
  });
  assert.strictEqual(executed, 'mcp__authinex__discover_tools');
  assert.strictEqual(result.text, '查询完成');
  assert.strictEqual(result.toolCalls, 1);
}

async function testAgentKernelReturnsUnknownToolFailureToModel() {
  let executed = 0;
  let firstOutput = '';
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async ({ round, functionOutputs }) => {
      if (round === 1) {
        return { text: '', functionCalls: [toolCall('call_missing', 'locate_online', {})] };
      }
      if (round === 2) {
        firstOutput = functionOutputs[0].output;
        return { text: '', functionCalls: [toolCall('call_known', 'lookup', {})] };
      }
      assert.strictEqual(functionOutputs[0].output, 'found');
      return { text: '已改用可用工具完成', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('lookup')],
      async execute() { executed += 1; return 'found'; },
    },
  });
  const failure = JSON.parse(firstOutput);
  assert.strictEqual(failure.error.code, 'AGENT_TOOL_NOT_FOUND');
  assert.match(failure.error.message, /lookup/);
  assert.match(failure.error.message, /locate_online/);
  assert.strictEqual(executed, 1);
  assert.strictEqual(result.text, '已改用可用工具完成');
  assert.strictEqual(result.rounds, 3);
}

async function testAgentKernelSkipsValidCallsWhenBatchContainsUnknownTool() {
  let executed = false;
  let firstOutputs = [];
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async ({ round, functionOutputs }) => {
      if (round === 1) {
        return { text: '', functionCalls: [
          toolCall('call_valid', 'lookup', {}),
          toolCall('call_invalid', 'not_available', {}),
        ] };
      }
      firstOutputs = functionOutputs;
      return { text: '请使用可用工具重试。', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('lookup')],
      async execute() { executed = true; return 'bad'; },
    },
  });
  assert.strictEqual(executed, false);
  assert.strictEqual(firstOutputs.length, 2);
  const byId = new Map(firstOutputs.map(output => [output.callId, JSON.parse(output.output)]));
  assert.strictEqual(byId.get('call_invalid').error.code, 'AGENT_TOOL_NOT_FOUND');
  assert.strictEqual(byId.get('call_valid').error.code, 'AGENT_TOOL_LOOP_STOPPED');
  assert.strictEqual(result.text, '请使用可用工具重试。');
}

async function testAgentKernelFailsClosedAfterRepeatedUnknownToolCalls() {
  let rounds = 0;
  let executed = false;
  await assert.rejects(runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async ({ round }) => {
      rounds = round;
      return { text: '', functionCalls: [toolCall('call_bad_' + round, 'not_available', {})] };
    }),
    toolRuntime: {
      listTools: () => [tool('known')],
      async execute() { executed = true; return 'bad'; },
    },
  }), error => error?.code === 'AGENT_TOOL_NO_PROGRESS');
  assert.strictEqual(rounds, MAX_STALLED_ROUNDS);
  assert.strictEqual(executed, false);
}

async function testAgentKernelUsesPlainCopyForInvalidToolArguments() {
  let executed = false;
  await assert.rejects(
    () => runAgentKernel({
      request: makeRequest(),
      driver: fakeDriver(async () => ({
        text: '',
        functionCalls: [{ callId: 'call_bad_args', name: 'known', arguments: '{bad json' }],
      })),
      toolRuntime: {
        listTools() { return [tool('known')]; },
        async execute() { executed = true; return { content: 'bad' }; },
      },
    }),
    error => error?.code === 'AGENT_INVALID_TOOL_ARGUMENTS'
      && error.message === contract.AGENT_ERROR_MESSAGES.misunderstood,
  );
  assert.strictEqual(executed, false);
}

async function testAgentKernelReturnsSafeToolFailureToModel() {
  let turn = 0;
  let secondOutputs = null;
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async input => {
      turn += 1;
      if (turn === 1) return { text: '', functionCalls: [{ callId: 'call_fail', name: 'web_lookup', arguments: '{}' }] };
      secondOutputs = input.functionOutputs;
      return { text: '工具暂时不可用，请稍后再试。', functionCalls: [] };
    }),
    toolRuntime: {
      listTools() { return [tool('web_lookup')]; },
      async execute() {
        const error = new Error('upstream raw secret details');
        error.code = 'MCP_TOOL_ERROR';
        error.toolMessage = '远端工具暂时不可用';
        throw error;
      },
    },
  });

  assert.strictEqual(result.text, '工具暂时不可用，请稍后再试。');
  assert.ok(secondOutputs);
  const output = JSON.parse(secondOutputs[0].output);
  assert.strictEqual(output.ok, false);
  assert.strictEqual(output.error.code, 'MCP_TOOL_ERROR');
  assert.strictEqual(output.error.message, '远端工具暂时不可用');
  assert.ok(!secondOutputs[0].output.includes('raw secret details'));
}

async function testAgentKernelRecordsRedactedToolFailureDiagnostic() {
  let turn = 0;
  const diagnostics = [];
  const rawMessage = 'Bearer short Bearer abcdefghijklmnop api_key=secret-value data:image/png;base64,AAAA https://signed.example/file?X-Amz-Signature=secret';
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async () => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          functionCalls: [toolCall('call_pmo', 'mcp__pmo__business_data_list', {})],
        };
      }
      return { text: '已说明失败原因。', functionCalls: [] };
    }),
    toolRuntime: {
      listTools() {
        return {
          functionTools: [tool('mcp__pmo__business_data_list', {
            source: 'mcp',
            serverName: 'PMO',
            toolName: 'business_data_list',
          })],
          providerTools: [],
        };
      },
      async execute() {
        const error = new Error(rawMessage);
        error.code = 'MCP_HTTP_ERROR';
        error.statusCode = 502;
        error.upstreamStatus = 500;
        error.upstreamCode = 'E_UPSTREAM';
        error.upstreamMessage = rawMessage;
        error.toolTraceSummary = '能力调用失败，已交回模型处理';
        throw error;
      },
    },
    onToolDiagnostic: details => diagnostics.push(details),
  });

  assert.strictEqual(result.status, 'done');
  const failed = result.trace.steps.find(step => step.id === 'tool-call_pmo');
  assert.ok(failed, 'the failed capability must remain in the trace');
  assert.strictEqual(failed.status, 'failed');
  assert.match(failed.diagnostic, /call_id=call_pmo/);
  assert.match(failed.diagnostic, /server=PMO/);
  assert.match(failed.diagnostic, /tool=business_data_list/);
  assert.match(failed.diagnostic, /error_code=MCP_HTTP_ERROR/);
  assert.match(failed.diagnostic, /upstream_status=500/);
  assert.match(failed.diagnostic, /upstream_code=E_UPSTREAM/);
  assert.match(failed.diagnostic, /\[redacted\]/);
  assert.ok(!failed.diagnostic.includes('Bearer short'));
  assert.ok(!failed.diagnostic.includes('abcdefghijklmnop'));
  assert.ok(!failed.diagnostic.includes('secret-value'));
  assert.ok(!failed.diagnostic.includes('AAAA'));
  assert.ok(!failed.diagnostic.includes('X-Amz-Signature'));
  assert.strictEqual(diagnostics.length, 1);
  assert.strictEqual(diagnostics[0].callId, 'call_pmo');
  assert.strictEqual(diagnostics[0].errorCode, 'MCP_HTTP_ERROR');
  assert.strictEqual(diagnostics[0].upstreamStatus, 500);
  assert.strictEqual(diagnostics[0].diagnostic, failed.diagnostic);
  assert.ok(diagnostics[0].durationMs >= 0);
}

async function testAgentKernelFailsOnClientTokenConfigurationError() {
  await assert.rejects(
    () => runAgentKernel({
      request: makeRequest(),
      driver: fakeDriver(async () => ({ text: '', functionCalls: [{ callId: 'c1', name: 'mcp__secure__read', arguments: '{}' }] })),
      toolRuntime: {
        listTools() { return [tool('mcp__secure__read')]; },
        async execute() {
          const error = new Error('请先在插件面板设置该 MCP 的用户 Token，再使用其工具。');
          error.code = 'PLUGIN_CLIENT_TOKEN_REQUIRED';
          error.userMessage = '请先在插件面板设置该 MCP 的用户 Token，再使用其工具。';
          throw error;
        },
      },
    }),
    error => error?.code === 'PLUGIN_CLIENT_TOKEN_REQUIRED' && /用户 Token/.test(error.message),
  );
}

async function testAgentKernelSkipsCancelledInitializationAndCleansUpFailedSessions() {
  const { getEventListeners } = require('events');
  const controller = new AbortController();
  const events = [];
  let opened = 0;
  const run = () => runAgentKernel({
    request: makeRequest(),
    signal: controller.signal,
    limits: { runTimeoutMs: 500 },
    driver: { createSession() { opened += 1; throw new Error('invalid input'); } },
    toolRuntime: { listTools: () => [], execute: () => assert.fail('no tools') },
    onEvent: event => events.push(event.type),
  });
  await assert.rejects(run, /invalid input/);
  assert.strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
  controller.abort();
  await assert.rejects(run, { code: 'AGENT_CANCELLED' });
  assert.strictEqual(opened, 1);
  assert.deepStrictEqual(events, ['failed', 'cancelled']);
}

async function testAgentKernelDoesNotReplayAStartedTurnAfterToolChoiceRejection() {
  let requests = 0;
  await assert.rejects(() => runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ onReasoningDelta }) => {
      requests += 1;
      onReasoningDelta('已开始');
      throw Object.assign(new Error('unsupported'), { code: 'AGENT_TOOL_CHOICE_UNSUPPORTED' });
    }),
    toolRuntime: { listTools: () => [tool('lookup')], execute: () => assert.fail('no tools') },
  }), { code: 'AGENT_TOOL_CHOICE_UNSUPPORTED' });
  assert.strictEqual(requests, 1);
}

async function testAgentKernelReservesTheFinalAnswerWithinToolActionBudget() {
  const result = await runAgentKernel({
    request: makeRequest(),
    limits: { maxToolActions: 1 },
    driver: fakeDriver(({ round, tools, providerTools, finalize, requireToolCall, functionOutputs }) => {
      if (round === 1) return { text: '', functionCalls: [toolCall('query', 'lookup')] };
      assert.strictEqual(finalize, true);
      assert.deepStrictEqual([tools, providerTools], [[], []]);
      assert.notStrictEqual(requireToolCall, true);
      assert.strictEqual(functionOutputs[0].output, 'found');
      return { text: '已查到', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => ({ functionTools: [tool('lookup')], providerTools: [{ type: 'web_search' }] }),
      execute: () => 'found',
    },
  });
  assert.strictEqual(result.rounds, 2);
  assert.strictEqual(result.toolCalls, 1);
}

async function testAgentKernelStopsBeforeDispatchAndClosesTheRunningTraceOnCancellation() {
  const controller = new AbortController();
  const events = [];
  let executed = false;
  let lastTrace;
  let driverInput;
  await assert.rejects(() => runAgentKernel({
    request: makeRequest(),
    signal: controller.signal,
    driver: fakeDriver(input => {
      driverInput = input;
      return { text: '', functionCalls: [toolCall('update', 'update')] };
    }),
    toolRuntime: {
      listTools: () => [tool('update', { risk: 'write' })],
      execute() { executed = true; return 'unexpected'; },
    },
    onEvent(event) {
      events.push(event.type);
      if (event.type === 'tool_started') controller.abort();
    },
    onTrace(trace) { lastTrace = trace; },
  }), { code: 'AGENT_CANCELLED' });
  driverInput.onTextDelta('late text', { phase: 'final_answer' });
  assert.strictEqual(executed, false);
  assert.strictEqual(events.at(-1), 'cancelled');
  assert.strictEqual(lastTrace.status, 'cancelled');
  assert.ok(lastTrace.steps.every(step => step.status !== 'running'));
}

async function testAgentKernelCountsNativeActionsOnceEvenWhenOnlyReportedDuringStreaming() {
  let executed = false;
  await assert.rejects(() => runAgentKernel({
    request: makeRequest(),
    limits: { maxToolActions: 1 },
    driver: fakeDriver(({ onNativeTool, round }) => {
      if (round > 1) return { text: 'unexpected', functionCalls: [] };
      onNativeTool({ id: 'web', type: 'web_search', phase: 'running' });
      onNativeTool({ id: 'web', type: 'web_search', phase: 'completed' });
      return { text: '', functionCalls: [toolCall('update', 'update')] };
    }),
    toolRuntime: {
      listTools: () => ({ functionTools: [tool('update', { risk: 'write' })], providerTools: [{ type: 'web_search' }] }),
      execute() { executed = true; return 'unexpected'; },
    },
  }), { code: 'AGENT_TOOL_LIMIT_EXCEEDED' });
  assert.strictEqual(executed, false);
}

async function testAgentKernelPreservesDistinctCallIdsBeyondTheDisplayLimit() {
  const prefix = 'x'.repeat(128);
  const ids = [`${prefix}a`, `${prefix}b`];
  await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ round, historyOutputs }) => {
      if (round === 1) return { text: '', functionCalls: ids.map((id, index) => toolCall(id, 'lookup', { index })) };
      assert.deepStrictEqual(historyOutputs.map(item => [item.callId, item.output]), [[ids[0], '0'], [ids[1], '1']]);
      return { text: '已核对两条', functionCalls: [] };
    }),
    toolRuntime: { listTools: () => [tool('lookup')], execute: ({ args }) => String(args.index) },
  });
}

async function testAgentKernelRejectsReusedCallIdsBeforeExecutingAnyOfTheNextBatch() {
  const executed = [];
  await assert.rejects(() => runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ round }) => {
      if (round === 1) return { text: '', functionCalls: [toolCall('same', 'lookup')] };
      if (round === 2) return { text: '', functionCalls: [toolCall('new', 'update'), toolCall('same', 'lookup', { id: 2 })] };
      return { text: 'unexpected', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('lookup'), tool('update', { risk: 'write' })],
      execute({ name }) { executed.push(name); return 'ok'; },
    },
  }), { code: 'AGENT_MODEL_OUTPUT_INVALID' });
  assert.deepStrictEqual(executed, ['lookup']);
}

async function testAgentKernelEnforcesToolCallLimit() {
  const executed = [];
  await assert.rejects(
    () => runAgentKernel({
      request: makeRequest(),
      limits: { maxToolCalls: 1 },
      driver: fakeDriver(async () => ({
        text: '',
        functionCalls: [
          { callId: 'c1', name: 'tool_a', arguments: '{}' },
          { callId: 'c2', name: 'tool_b', arguments: '{}' },
        ],
      })),
      toolRuntime: {
        listTools() { return [tool('tool_a', { risk: 'write' }), tool('tool_b', { risk: 'write' })]; },
        async execute({ name }) { executed.push(name); return { content: 'ok' }; },
      },
    }),
    error => error?.code === 'AGENT_TOOL_LIMIT_EXCEEDED',
  );
  assert.deepStrictEqual(executed, [], 'reject an oversized write batch before the first mutation');
}

async function testAgentKernelCompletesLongMcpWorkflowWithinBoundedBudget() {
  let turn = 0;
  const executions = [];
  const result = await runAgentKernel({
    request: makeRequest({ messages: [{ role: 'user', content: '执行多步 MCP 查询' }] }),
    driver: fakeDriver(async () => {
      turn += 1;
      if (turn === 20) return { text: '长流程已完成。', functionCalls: [], streamedText: false };
      if (turn === 1) {
        return {
          text: '',
          functionCalls: [{ callId: 'select_1', name: 'mcp_select_server', arguments: '{"server_id":"authinex"}' }],
          streamedText: false,
        };
      }
      return {
        text: '',
        functionCalls: [{
          callId: 'step_' + turn,
          name: 'mcp__authinex__poll',
          arguments: JSON.stringify({ step: turn }),
        }],
        streamedText: false,
      };
    }),
    toolRuntime: {
      listTools() {
        return [
          tool('mcp_select_server', { title: '选择 MCP 服务', stage: 'select_capability' }),
          tool('mcp__authinex__poll', { title: '轮询 MCP 任务', repeatPolicy: 'polling' }),
        ];
      },
      async execute({ callId, name, args }) {
        executions.push({ callId, name, args });
        return { content: 'ok:' + callId };
      },
    },
  });

  assert.strictEqual(contract.AGENT_MAX_TOOL_CALLS, 64, 'default tool-call budget must remain 64');
  assert.strictEqual(contract.AGENT_MAX_TOOL_ACTIONS, 64, 'default tool-action budget must remain 64');
  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.rounds, 20);
  assert.strictEqual(result.toolCalls, 19);
  assert.strictEqual(executions.length, 19);
  assert.strictEqual(result.trace.steps.length, result.toolCalls + 2, 'each tool call keeps one step and the run keeps one understand and one compose step');
  assert.ok(result.trace.steps.some(step => step.id === 'tool-select_1'), 'early tool steps must remain visible in long workflows');
  assert.strictEqual(result.trace.steps.filter(step => step.summary === '已完成理解').length, 1);
  assert.strictEqual(result.trace.steps.filter(step => step.id === 'stage-compose').length, 1);
}

async function testAgentKernelHonorsConfiguredToolCallLimits() {
  const calls = Array.from({ length: 128 }, (_, index) => toolCall(`bulk_${index}`, 'lookup', { id: index }));
  let turn = 0;
  const result = await runAgentKernel({
    request: makeRequest({ messages: [{ role: 'user', content: '执行批量查询' }] }),
    limits: { maxToolCalls: 128, maxToolActions: 128 },
    driver: fakeDriver(async () => {
      turn += 1;
      if (turn === 1) return { text: '', functionCalls: calls, streamedText: false };
      return { text: '批量查询完成', functionCalls: [], streamedText: false };
    }),
    toolRuntime: {
      listTools() { return { functionTools: [tool('lookup')], providerTools: [] }; },
      async execute({ args }) { return { content: `ok:${args.id}` }; },
    },
  });
  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.toolCalls, 128, 'configured tool limits above the default must reach the kernel');
  assert.strictEqual(result.rounds, 2);
  assert.strictEqual(result.trace.steps.length, 130,
    'a configured 128-action run must retain the understand stage, all 128 tool steps, and the compose stage');
  assert.ok(result.trace.steps.some(step => step.id === 'stage-understand'),
    'the understand stage must not be dropped after 64 steps');
  assert.ok(result.trace.steps.some(step => step.id === 'stage-compose'),
    'the final compose stage must remain in the trace');

  let limitedTurn = 0;
  await assert.rejects(
    () => runAgentKernel({
      request: makeRequest(),
      limits: { maxToolCalls: 2, maxToolActions: 10 },
      driver: fakeDriver(async () => {
        limitedTurn += 1;
        if (limitedTurn === 1) {
          return {
            text: '',
            functionCalls: [
              toolCall('limit_1', 'lookup', { id: 1 }),
              toolCall('limit_2', 'lookup', { id: 2 }),
              toolCall('limit_3', 'lookup', { id: 3 }),
            ],
          };
        }
        return { text: '完成', functionCalls: [] };
      }),
      toolRuntime: {
        listTools() { return { functionTools: [tool('lookup')], providerTools: [] }; },
        async execute() { return { content: 'ok' }; },
      },
    }),
    error => error?.code === 'AGENT_TOOL_LIMIT_EXCEEDED',
  );
}

async function testAgentKernelLoadsToolsDynamicallyAfterMcpServerSelection() {
  let loaded = false;
  const rounds = [];
  let turn = 0;
  const runtime = {
    listTools({ round }) {
      rounds.push({ round, loaded });
      return loaded
        ? [tool('mcp__authinex__query', { title: '查询工单' })]
        : [tool('mcp_select_server', { title: '选择 MCP 服务', capability: 'mcp', stage: 'select_capability' })];
    },
    async execute({ name }) {
      if (name === 'mcp_select_server') {
        loaded = true;
        return {
          content: JSON.stringify({ ok: true, selected_server_id: 'authinex' }),
          display: { label: 'AuthineX', summary: '已选择能力：AuthineX' },
        };
      }
      return { content: 'query ok', display: { label: '查询工单', summary: '已完成能力调用：查询工单' } };
    },
  };
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async () => {
      turn += 1;
      if (turn === 1) return { text: '', functionCalls: [{ callId: 'select_1', name: 'mcp_select_server', arguments: '{"server_id":"authinex"}' }] };
      if (turn === 2) return { text: '', functionCalls: [{ callId: 'query_1', name: 'mcp__authinex__query', arguments: '{}' }] };
      return { text: '已完成查询。', functionCalls: [] };
    }),
    toolRuntime: runtime,
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.rounds, 3, 'MCP intent selection, tool execution, and final answer are three model rounds');
  assert.strictEqual(result.toolCalls, 2, 'MCP selection and the selected service tool call are both counted');
  assert.deepStrictEqual(rounds.map(item => item.loaded), [false, true, true]);
  assert.ok(result.trace.steps.some(step => step.id === 'tool-select_1' && step.stage === 'select_capability'));
  assert.ok(result.trace.steps.some(step => step.id === 'tool-query_1' && step.capability === 'mcp'));
  assert.strictEqual(result.trace.steps.filter(step => step.summary === '已完成理解').length, 1, 'understanding must be completed exactly once');
  assert.strictEqual(result.trace.steps.length, 4, 'selection, execution, and final composition must not create duplicate understanding rows');
  assert.strictEqual(result.trace.steps.at(-1).id, 'stage-compose');
  assert.strictEqual(result.trace.steps.at(-1).summary, '已完成整理');
}

async function testAgentKernelStopsExactDuplicateToolCallAndLetsModelAnswer() {
  let executions = 0;
  let round3Finalize = null;
  let round3Tools = [];
  let duplicateOutput = '';
  const result = await runAgentKernel({
    request: makeRequest({ messages: [{ role: 'user', content: 'Inspect version 8.5' }] }),
    driver: fakeDriver(async input => {
      if (input.round === 1) {
        return {
          text: '',
          functionCalls: [{
            callId: 'search_1',
            name: 'search_java',
            arguments: '{"query":"SequenceNoGeneratorCache","version":"8.5"}',
          }],
        };
      }
      if (input.round === 2) {
        return {
          text: '',
          functionCalls: [{
            callId: 'search_2',
            name: 'search_java',
            arguments: '{"version":"8.5","query":"SequenceNoGeneratorCache"}',
          }],
        };
      }
      if (input.round === 3) {
        round3Finalize = input.finalize;
        round3Tools = input.tools.map(item => item.name);
        duplicateOutput = input.functionOutputs?.[0]?.output || '';
        return { text: 'Version 8.5 contains this implementation.', functionCalls: [] };
      }
      throw new Error('unexpected round ' + input.round);
    }),
    toolRuntime: {
      listTools() { return [tool('search_java', { title: 'Search Java source' })]; },
      async execute() {
        executions += 1;
        return { content: 'SequenceNoGeneratorCache.java:17' };
      },
    },
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.rounds, 3, 'the duplicate must not create another tool-execution round');
  assert.strictEqual(result.toolCalls, 1, 'duplicate calls must not execute or count again');
  assert.strictEqual(executions, 1);
  assert.strictEqual(round3Finalize, false, 'the next model turn must remain tool-capable');
  assert.deepStrictEqual(round3Tools, ['search_java']);
  assert.ok(duplicateOutput.includes('SequenceNoGeneratorCache.java:17'));
  assert.strictEqual(result.trace.steps.filter(step => step.summary === '已完成理解').length, 1);
  assert.ok(result.trace.steps.some(step => step.id === 'stage-compose'));
}

async function testAgentKernelAllowsRereadAfterStateChangingTool() {
  let turn = 0;
  let reads = 0;
  let writes = 0;
  const result = await runAgentKernel({
    request: makeRequest({ messages: [{ role: 'user', content: '更新后核对状态' }] }),
    driver: fakeDriver(async () => {
      turn += 1;
      if (turn === 1) return { text: '', functionCalls: [{ callId: 'read_1', name: 'get_state', arguments: '{"id":"1"}' }] };
      if (turn === 2) return { text: '', functionCalls: [{ callId: 'write_1', name: 'update_state', arguments: '{"id":"1","value":"v2"}' }] };
      if (turn === 3) return { text: '', functionCalls: [{ callId: 'read_2', name: 'get_state', arguments: '{"id":"1"}' }] };
      return { text: '状态已更新为 v2。', functionCalls: [] };
    }),
    toolRuntime: {
      listTools() {
        return [
          tool('get_state', { title: '查询状态', risk: 'read' }),
          tool('update_state', { title: '更新状态', risk: 'write' }),
        ];
      },
      async execute({ name }) {
        if (name === 'get_state') {
          reads += 1;
          return { content: reads === 1 ? 'version 1' : 'version 2' };
        }
        writes += 1;
        return { content: 'updated' };
      },
    },
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.rounds, 4);
  assert.strictEqual(result.toolCalls, 3);
  assert.strictEqual(reads, 2, 'a read after a successful write must re-run instead of reusing stale evidence');
  assert.strictEqual(writes, 1);
}

async function testAgentKernelAllowsSameToolWithDistinctArgumentsBeyondLegacyRoundCap() {
  let turn = 0;
  let executions = 0;
  const queries = [];
  let finalized = false;
  const toolRounds = 6;
  const result = await runAgentKernel({
    request: makeRequest({ messages: [{ role: 'user', content: '检索六个源码事实' }] }),
    driver: fakeDriver(async input => {
      turn += 1;
      if (turn <= toolRounds) {
        assert.strictEqual(input.finalize, false, 'distinct arguments for the same tool must not force an early finalize turn');
        return {
          text: '',
          functionCalls: [{
            callId: 'search_' + turn,
            name: 'search_java',
            arguments: JSON.stringify({ query: 'query-' + turn, version: '8.5' }),
          }],
        };
      }
      assert.strictEqual(input.finalize, false, 'the answer after repeated same-tool calls must still be a normal tool-capable turn');
      assert.ok(input.tools.some(item => item.name === 'search_java'), 'the real tool must remain available until the model answers normally');
      assert.deepStrictEqual(input.tools.map(item => item.name), ['search_java']);
      finalized = true;
      return { text: '已基于六次检索回答。', functionCalls: [] };
    }),
    toolRuntime: {
      listTools() { return [tool('search_java', { title: '检索 Java 源码' })]; },
      async execute({ args }) {
        executions += 1;
        queries.push(args.query);
        return { content: '唯一结果：' + args.query };
      },
    },
  });

  assert.strictEqual(finalized, true);
  assert.strictEqual(result.status, 'done');
  assert.strictEqual(executions, toolRounds);
  assert.deepStrictEqual(queries, Array.from({ length: toolRounds }, (_, index) => 'query-' + (index + 1)));
  assert.strictEqual(result.toolCalls, toolRounds);
  assert.strictEqual(result.rounds, toolRounds + 1);
  assert.strictEqual(result.trace.steps.filter(step => step.id.startsWith('tool-')).length, toolRounds);
}

async function testAgentKernelChecksEveryDistinctTargetEvenWhenResultsMatch() {
  const checked = [];
  const ids = [1, 2, 3];
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ round, functionOutputs }) => {
      if (round === 1) return { text: '', functionCalls: ids.map(id => toolCall(`order_${id}`, 'lookup', { id })) };
      assert.deepStrictEqual(functionOutputs.map(item => item.output), ['[]', '[]', 'found']);
      return { text: '第三张订单有记录', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('lookup')],
      execute({ args }) {
        checked.push(args.id);
        return args.id === 3 ? 'found' : '[]';
      },
    },
  });
  assert.deepStrictEqual(checked, ids);
  assert.strictEqual(result.toolCalls, ids.length);
}

async function testAgentKernelRunsIndependentReadCallsConcurrently() {
  let active = 0;
  let maxActive = 0;
  const started = [];
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ round, functionOutputs }) => {
      if (round === 1) {
        return {
          text: '',
          functionCalls: ['a', 'b', 'c'].map(id => toolCall(id, 'lookup', { id })),
        };
      }
      assert.deepStrictEqual(functionOutputs.map(item => item.callId), ['a', 'b', 'c']);
      assert.deepStrictEqual(functionOutputs.map(item => item.output), ['a', 'b', 'c']);
      return { text: '三条查询均已完成。', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('lookup')],
      async execute({ callId }) {
        started.push(callId);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise(resolve => setTimeout(resolve, callId === 'a' ? 30 : callId === 'b' ? 15 : 5));
        active -= 1;
        return callId;
      },
    },
  });

  assert.deepStrictEqual(started, ['a', 'b', 'c']);
  assert.ok(maxActive >= 2, 'independent read calls must overlap instead of running one by one');
  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.toolCalls, 3);
}

async function testAgentKernelKeepsIndependentReadResultsWhenOneParallelReadFails() {
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ round, functionOutputs }) => {
      if (round === 1) {
        return {
          text: '',
          functionCalls: ['failed', 'slow', 'fast'].map(id => toolCall(id, 'lookup', { id })),
        };
      }
      assert.deepStrictEqual(functionOutputs.map(item => item.callId), ['failed', 'slow', 'fast']);
      assert.strictEqual(JSON.parse(functionOutputs[0].output).error.code, 'PLUGIN_HTTP_ERROR');
      assert.deepStrictEqual(functionOutputs.slice(1).map(item => item.output), ['slow', 'fast']);
      return { text: '一个查询失败，其余结果可用。', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('lookup')],
      async execute({ callId }) {
        if (callId === 'failed') {
          throw Object.assign(new Error('read failed'), { code: 'PLUGIN_HTTP_ERROR', statusCode: 502, fatal: false });
        }
        await new Promise(resolve => setTimeout(resolve, callId === 'slow' ? 20 : 5));
        return callId;
      },
    },
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.toolCalls, 3);
  assert.strictEqual(result.trace.steps.filter(step => step.status === 'failed').length, 1);
}

async function testAgentKernelReusesOnlyTheDuplicateAndContinuesWithNewEvidence() {
  const executed = [];
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ round, functionOutputs, finalize }) => {
      if (round === 1) return { text: '', functionCalls: [toolCall('first', 'lookup', { id: 1 })] };
      if (round === 2) return { text: '', functionCalls: [toolCall('again', 'lookup', { id: 1 }), toolCall('new', 'lookup', { id: 2 })] };
      assert.strictEqual(finalize, false, 'a mixed round with new evidence is not a loop');
      assert.deepStrictEqual(functionOutputs.map(item => item.callId), ['again', 'new']);
      assert.ok(functionOutputs[0].output.includes('row 1'));
      assert.strictEqual(functionOutputs[1].output, 'row 2');
      return { text: '已查两条', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('lookup')],
      execute({ callId, args }) { executed.push(callId); return `row ${args.id}`; },
    },
  });
  assert.deepStrictEqual(executed, ['first', 'new']);
  assert.strictEqual(result.toolCalls, 2);
}

async function testAgentKernelSkipsWritesAfterBlockedPrerequisites() {
  const executed = [];
  await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ round, functionOutputs, finalize, tools }) => {
      if (round === 1) return { text: '', functionCalls: [toolCall('first', 'lookup')] };
      if (round === 2) return { text: '', functionCalls: [toolCall('repeat', 'lookup'), toolCall('write', 'update')] };
      assert.strictEqual(finalize, false, 'a blocked prerequisite must return to the model with tools available');
      assert.deepStrictEqual(tools.map(item => item.name), ['lookup', 'update']);
      assert.strictEqual(JSON.parse(functionOutputs[1].output).error.code, 'AGENT_TOOL_LOOP_STOPPED');
      return { text: 'The update was not executed.', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('lookup'), tool('update', { risk: 'write' })],
      execute({ name }) { executed.push(name); return 'ok'; },
    },
  });
  assert.deepStrictEqual(executed, ['lookup']);
}

async function testAgentKernelContinuesInterleavedPollingUntilModelAnswers() {
  const polled = [];
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ round, functionOutputs, finalize, tools }) => {
      assert.strictEqual(finalize, false, 'polling must remain in tool mode while the model keeps polling');
      assert.ok(tools.some(item => item.name === 'poll'));
      if (round <= 4) {
        return {
          text: '',
          functionCalls: ['a', 'b'].map(task => toolCall(task + '_' + round, 'poll', { task, waitSeconds: 30 })),
        };
      }
      assert.ok(functionOutputs.every(item => item.output.includes('pending')));
      return { text: 'Tasks are still pending; stopping now.', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('poll', {
        repeatPolicy: 'polling',
        inputSchema: {
          type: 'object',
          properties: {
            task: { type: 'string' },
            waitSeconds: { type: 'integer' },
          },
          required: ['task'],
          additionalProperties: false,
        },
      })],
      execute({ args }) {
        polled.push(args.task);
        return 'pending: ' + args.task;
      },
    },
  });
  assert.deepStrictEqual(polled, ['a', 'b', 'a', 'b', 'a', 'b', 'a', 'b']);
  assert.strictEqual(result.toolCalls, 8);
  assert.strictEqual(result.rounds, 5);
  assert.strictEqual(result.status, 'done');
}

async function testAgentKernelRechecksAfterUnconfirmedWriteAndNeverReissuesIt() {
  const executed = [];
  await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ round, functionOutputs, finalize, tools }) => {
      if (round === 4) assert.strictEqual(functionOutputs[0].output, 'after');
      if (round <= 4) return { text: '', functionCalls: [toolCall('call_' + round, round % 2 ? 'read' : 'update')] };
      assert.strictEqual(finalize, false, 'a blocked retry must return to the model with tools available');
      assert.ok(tools.some(item => item.name === 'update'));
      assert.strictEqual(JSON.parse(functionOutputs[0].output).error.code, 'AGENT_REPEATED_TOOL_CALL');
      return { text: 'State checked.', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('read'), tool('update', { risk: 'write', repeatPolicy: 'polling' })],
      execute({ name }) {
        executed.push(name);
        if (name === 'update') throw new Error('connection lost after sending');
        return executed.length === 1 ? 'before' : 'after';
      },
    },
  });
  assert.deepStrictEqual(executed, ['read', 'update', 'read']);
}

async function testAgentKernelContinuesMcpWaitPollingUntilTerminalStatus() {
  let turn = 0;
  let executions = 0;
  const waitValues = [];
  const finished = [];
  const result = await runAgentKernel({
    request: makeRequest({ messages: [{ role: 'user', content: 'Check the delegated task until it finishes.' }] }),
    driver: fakeDriver(async input => {
      turn += 1;
      assert.strictEqual(input.finalize, false, 'waitable MCP polling must not be forced into a tool-free final answer');
      assert.ok(input.tools.some(item => item.name === 'task_status'));
      if (turn <= 5) {
        return {
          text: '',
          functionCalls: [{
            callId: 'poll_' + turn,
            name: 'task_status',
            arguments: JSON.stringify({ taskId: 'ask:1', waitSeconds: 30 }),
          }],
        };
      }
      assert.ok(input.functionOutputs[0].output.includes('completed'));
      return { text: 'The delegated task completed.', functionCalls: [] };
    }),
    toolRuntime: {
      listTools() {
        return [tool('task_status', {
          source: 'mcp',
          serverName: 'AuthineX',
          toolName: 'task_status',
          inputSchema: {
            type: 'object',
            properties: {
              taskId: { type: 'string' },
              waitSeconds: { type: 'integer' },
            },
            required: ['taskId'],
            additionalProperties: false,
          },
        })];
      },
      execute({ args }) {
        executions += 1;
        waitValues.push(args.waitSeconds);
        return JSON.stringify({ status: executions < 5 ? 'pending' : 'completed' });
      },
    },
    onRoundFinished: event => finished.push(event),
  });
  assert.strictEqual(executions, 5);
  assert.strictEqual(result.toolCalls, 5);
  assert.strictEqual(result.rounds, 6);
  assert.deepStrictEqual(waitValues, [30, 30, 30, 30, 30]);
  assert.strictEqual(result.text, 'The delegated task completed.');
  assert.strictEqual(finished.length, 5);
  assert.ok(finished.every(event => event.executed === 1 && event.skipped === 0 && event.stalledRounds === 0));
  assert.ok(finished.every(event => event.finalizeReason === ''));
}

async function testAgentKernelContinuesAfterRepeatedToolFailureAndLetsModelCorrect() {
  let turn = 0;
  let executions = 0;
  const result = await runAgentKernel({
    request: makeRequest({ messages: [{ role: 'user', content: 'Query the data.' }] }),
    driver: fakeDriver(async input => {
      turn += 1;
      assert.strictEqual(input.finalize, false, 'recoverable tool failures must not force a tool-free final answer');
      assert.ok(input.tools.some(item => item.name === 'mcp__authinex__query'));
      if (turn === 1) {
        return { text: '', functionCalls: [toolCall('call_1', 'mcp__authinex__query', { op: 'Gt' })] };
      }
      if (turn === 2) {
        assert.ok(input.functionOutputs[0].output.includes('Eq or Like'));
        return { text: '', functionCalls: [toolCall('call_2', 'mcp__authinex__query', { op: 'Gt' })] };
      }
      if (turn === 3) {
        assert.ok(input.functionOutputs[0].output.includes('Eq or Like'));
        return { text: '', functionCalls: [toolCall('call_3', 'mcp__authinex__query', { op: 'Gt' })] };
      }
      if (turn === 4) {
        assert.strictEqual(JSON.parse(input.functionOutputs[0].output).error.code, 'AGENT_TOOL_LOOP_STOPPED');
        return { text: '', functionCalls: [toolCall('call_4', 'mcp__authinex__query', { op: 'Eq' })] };
      }
      assert.strictEqual(input.functionOutputs[0].output, 'ok');
      return { text: 'Query completed after correcting the parameter.', functionCalls: [] };
    }),
    toolRuntime: {
      listTools() {
        return [tool('mcp__authinex__query', {
          source: 'mcp',
          serverName: 'AuthineX',
          toolName: 'query',
          inputSchema: {
            type: 'object',
            properties: { op: { type: 'string' } },
            required: ['op'],
            additionalProperties: false,
          },
        })];
      },
      async execute({ args }) {
        executions += 1;
        if (args.op === 'Gt') {
          throw Object.assign(new Error('Invalid tool parameters: fieldFilters op must be Eq or Like: Gt'), {
            code: 'MCP_TOOL_ERROR',
            toolMessage: 'Invalid tool parameters: fieldFilters op must be Eq or Like: Gt',
            fatal: false,
          });
        }
        return 'ok';
      },
    },
  });
  assert.strictEqual(executions, 3, 'the same invalid call is not executed more than twice; the corrected call runs');
  assert.strictEqual(result.toolCalls, 3);
  assert.strictEqual(result.rounds, 5);
  assert.strictEqual(result.text, 'Query completed after correcting the parameter.');
}

async function testAgentKernelLetsModelRecoverAfterRepeatedMcpSelection() {
  let loaded = false;
  let selectExecutions = 0;
  let queryExecutions = 0;
  let turn = 0;
  const result = await runAgentKernel({
    request: makeRequest({ messages: [{ role: 'user', content: '查源码' }] }),
    driver: fakeDriver(async input => {
      turn += 1;
      if (turn === 1) return { text: '', functionCalls: [{ callId: 'sel_1', name: 'mcp_select_server', arguments: '{"server_id":"authinex"}' }] };
      if (turn === 2) return { text: '', functionCalls: [{ callId: 'sel_2', name: 'mcp_select_server', arguments: '{"server_id":"authinex"}' }] };
      if (turn === 3) {
        assert.ok(input.tools.some(item => item.name === 'mcp__authinex__query'), 'the selected server tools must still be visible after one repeated selection');
        return { text: '', functionCalls: [{ callId: 'q_1', name: 'mcp__authinex__query', arguments: '{"q":"cache"}' }] };
      }
      return { text: '已完成。', functionCalls: [] };
    }),
    toolRuntime: {
      listTools() {
        const selector = tool('mcp_select_server', { title: '选择 MCP 服务', stage: 'select_capability' });
        return loaded ? [selector, tool('mcp__authinex__query', { title: '查询源码' })] : [selector];
      },
      async execute({ name }) {
        if (name === 'mcp_select_server') {
          selectExecutions += 1;
          loaded = true;
          return { content: '{"ok":true,"selected_server_id":"authinex"}', display: { label: 'AuthineX', summary: '已选择能力：AuthineX' } };
        }
        queryExecutions += 1;
        return { content: '命中缓存实现', display: { label: '查询源码', summary: '已完成能力调用：查询源码' } };
      },
    },
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.rounds, 4);
  assert.strictEqual(result.toolCalls, 2, 'selector executes once and the actual tool once');
  assert.strictEqual(selectExecutions, 1);
  assert.strictEqual(queryExecutions, 1);
  assert.strictEqual(result.trace.steps.filter(step => step.summary === '已完成理解').length, 1);
}

async function testAgentKernelRecordsNativeWebSearchTrace() {
  const events = [];
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async ({ onNativeTool }) => {
      onNativeTool({ id: 'ws_1', type: 'web_search', phase: 'running' });
      onNativeTool({ id: 'ws_1', type: 'web_search', phase: 'completed' });
      return { text: '搜索完成。', nativeTools: [{ id: 'ws_1', type: 'web_search', phase: 'completed' }], functionCalls: [] };
    }),
    toolRuntime: {
      listTools() { return { functionTools: [], providerTools: [{ type: 'web_search' }] }; },
      async execute() { throw new Error('no local tools'); },
    },
    onEvent: event => events.push(event),
  });

  const step = result.trace.steps.find(item => item.id === 'native-ws_1');
  assert.strictEqual(result.toolCalls, 1);
  assert.ok(step);
  assert.strictEqual(step.capability, 'web_search');
  assert.strictEqual(step.toolName, 'web_search');
  assert.strictEqual(step.status, 'completed');
  assert.ok(events.some(event => event.type === 'tool_finished' && event.capability === 'web_search'));
}

async function testAgentKernelRecordsDeepSeekNativeWebSearchTrace() {
  const events = [];
  let offeredProviderTools = null;
  const result = await runAgentKernel({
    request: makeRequest({ model: { chat: 'deepseek-pro', image: 'test-image' } }),
    driver: fakeDriver(async ({ onNativeTool, providerTools }) => {
      offeredProviderTools = providerTools;
      onNativeTool({ id: 'ds_1', type: 'web_search', phase: 'running' });
      onNativeTool({ id: 'ds_1', type: 'web_search', phase: 'completed' });
      return { text: '搜索完成。', nativeTools: [{ id: 'ds_1', type: 'web_search', phase: 'completed' }], functionCalls: [] };
    }),
    toolRuntime: {
      listTools() {
        return {
          functionTools: [],
          providerTools: [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }],
        };
      },
      async execute() { throw new Error('no local tools'); },
    },
    onEvent: event => events.push(event),
  });

  assert.deepStrictEqual(offeredProviderTools, [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }]);
  const step = result.trace.steps.find(item => item.id === 'native-ds_1');
  assert.ok(step);
  assert.strictEqual(step.capability, 'web_search');
  assert.strictEqual(step.toolName, 'web_search');
  assert.strictEqual(step.status, 'completed');
  assert.ok(events.some(event => event.type === 'tool_finished' && event.capability === 'web_search'));
}

async function testAgentKernelProjectsMcpServerAndToolIdentityIntoWaitingTrace() {
  const events = [];
  const traces = [];
  let turn = 0;
  const result = await runAgentKernel({
    request: makeRequest({ messages: [{ role: 'user', content: '查询订单' }] }),
    driver: fakeDriver(async () => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          functionCalls: [{ callId: 'mcp_1', name: 'mcp__orders__query', arguments: '{"secret":"must-not-leak"}' }],
          streamedText: false,
        };
      }
      return { text: '订单已查询。', functionCalls: [], streamedText: false };
    }),
    toolRuntime: {
      listTools() {
        return {
          functionTools: [tool('mcp__orders__query', {
            title: '查询工单',
            capability: 'mcp',
            serverName: 'AuthineX 工单',
            toolName: 'query',
          })],
          providerTools: [],
        };
      },
      async execute() {
        return {
          content: '订单结果',
          display: {
            capability: 'mcp',
            label: '查询工单',
            serverName: 'AuthineX 工单',
            toolName: 'query',
            summary: '已完成能力调用：查询工单',
          },
        };
      },
    },
    onEvent: event => events.push(event),
    onTrace: trace => traces.push(trace),
  });

  assert.strictEqual(result.status, 'done');
  const runningTrace = traces.find(trace => trace.steps.some(step => step.id === 'tool-mcp_1' && step.status === 'running'));
  assert.ok(runningTrace, 'the live trace must publish the running MCP tool step');
  const runningStep = runningTrace.steps.find(step => step.id === 'tool-mcp_1');
  assert.strictEqual(runningStep.capability, 'mcp');
  assert.strictEqual(runningStep.serverName, 'AuthineX 工单');
  assert.strictEqual(runningStep.toolName, 'query');
  assert.strictEqual(runningStep.label, '查询工单');
  assert.strictEqual(runningStep.summary, '正在调用能力：查询工单');

  const finalStep = result.trace.steps.find(step => step.id === 'tool-mcp_1');
  assert.strictEqual(finalStep.status, 'completed');
  assert.strictEqual(finalStep.serverName, 'AuthineX 工单');
  assert.strictEqual(finalStep.toolName, 'query');

  const started = events.find(event => event.type === 'tool_started' && event.callId === 'mcp_1');
  const finished = events.find(event => event.type === 'tool_finished' && event.callId === 'mcp_1');
  assert.strictEqual(started.serverName, 'AuthineX 工单');
  assert.strictEqual(started.toolName, 'query');
  assert.strictEqual(finished.serverName, 'AuthineX 工单');
  assert.strictEqual(finished.toolName, 'query');
  assert.ok(!JSON.stringify(traces).includes('must-not-leak'), 'tool arguments must never enter public trace fields');
}


async function testAgentKernelReportsToolLimitWhenBudgetFinalizeCallsTool() {
  let turn = 0;
  await assert.rejects(
    () => runAgentKernel({
      request: makeRequest(),
      limits: { maxToolActions: 1 },
      driver: fakeDriver(({ round, finalize, tools }) => {
        turn += 1;
        if (round === 1) return { text: '', functionCalls: [toolCall('first', 'lookup', { id: 1 })] };
        assert.strictEqual(finalize, true);
        assert.deepStrictEqual(tools, []);
        return { text: '', functionCalls: [toolCall('late', 'lookup', { id: 2 })] };
      }),
      toolRuntime: {
        listTools: () => [tool('lookup')],
        execute: () => 'ok',
      },
    }),
    error => error?.code === 'AGENT_TOOL_LIMIT_EXCEEDED',
  );
  assert.strictEqual(turn, 2);
}

async function testAgentKernelStopsAfterConsecutiveZeroExecutionRounds() {
  let turn = 0;
  let executions = 0;
  const finished = [];
  await assert.rejects(
    () => runAgentKernel({
      request: makeRequest(),
      driver: fakeDriver(() => {
        turn += 1;
        return { text: '', functionCalls: [toolCall('repeat_' + turn, 'lookup', { id: 1 })] };
      }),
      toolRuntime: {
        listTools: () => [tool('lookup')],
        async execute() {
          executions += 1;
          return 'same result';
        },
      },
      onRoundFinished: event => finished.push(event),
    }),
    error => error?.code === 'AGENT_TOOL_NO_PROGRESS'
      && error.message === contract.AGENT_ERROR_MESSAGES.noProgress,
  );
  assert.strictEqual(executions, 1, 'only the first read executes; cached repeats are skipped');
  assert.strictEqual(turn, 1 + MAX_STALLED_ROUNDS,
    'the run must stop after consecutive zero-execution rounds');
  assert.deepStrictEqual(finished.map(event => event.executed), [1, 0, 0, 0]);
  assert.deepStrictEqual(finished.map(event => event.skipped), [0, 1, 1, 1]);
  assert.deepStrictEqual(finished.map(event => event.stalledRounds), [0, 1, 2, 3]);
}

async function testAgentKernelCarriesLatestBoundedWorkingNoteAcrossToolRounds() {
  const observedNotes = [];
  let turn = 0;
  const longNote = '已确认：根因在初始化顺序；仍待核实：调用入口。' + '补充'.repeat(600);
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async input => {
      turn += 1;
      observedNotes.push(input.workingNote);
      if (turn === 1) {
        input.onTextDelta('先查入口，再搜索。', { phase: 'commentary' });
        return { text: '', functionCalls: [toolCall('lookup_1', 'lookup', { id: 1 })] };
      }
      if (turn === 2) {
        assert.strictEqual(input.workingNote, '', 'first-round plans must not become working memory');
        input.onTextDelta('已确认：入口在 A；仍待核实：调用链。', { phase: 'commentary' });
        return { text: '', functionCalls: [toolCall('lookup_2', 'lookup', { id: 2 })] };
      }
      if (turn === 3) {
        assert.strictEqual(input.workingNote, '已确认：入口在 A；仍待核实：调用链。');
        input.onTextDelta(longNote, { phase: 'commentary' });
        return { text: '', functionCalls: [toolCall('lookup_3', 'lookup', { id: 3 })] };
      }
      assert.ok(input.workingNote.length <= contract.AGENT_WORKING_NOTE_MAX_CHARS);
      assert.ok(input.workingNote.startsWith('已确认：根因在初始化顺序'));
      assert.ok(!input.workingNote.includes('入口在 A'), 'only the latest work note may be retained');
      return { text: '完成', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('lookup')],
      execute: ({ args }) => '结果 ' + args.id,
    },
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.text, '完成');
  assert.strictEqual(observedNotes.length, 4);
  assert.strictEqual(observedNotes[0], '');
  assert.strictEqual(observedNotes[1], '');
}

async function testAgentKernelStopsAfterRepeatedNoEvidenceReads() {
  const outputsSeen = [];
  const finished = [];
  let turn = 0;
  let executions = 0;
  await assert.rejects(
    () => runAgentKernel({
      request: makeRequest(),
      driver: fakeDriver(({ round, functionOutputs }) => {
        turn = round;
        if (Array.isArray(functionOutputs)) outputsSeen.push(...functionOutputs.map(item => item.output));
        return {
          text: '',
          functionCalls: [toolCall('read_' + round, 'lookup', { query: 'query-' + round })],
        };
      }),
      toolRuntime: {
        listTools: () => [tool('lookup')],
        async execute() {
          executions += 1;
          return 'same evidence';
        },
      },
      onRoundFinished: event => finished.push(event),
    }),
    error => error?.code === 'AGENT_TOOL_NO_PROGRESS'
      && error.message === contract.AGENT_ERROR_MESSAGES.noProgress,
  );
  assert.strictEqual(executions, MAX_STALLED_ROUNDS + 1);
  assert.strictEqual(turn, MAX_STALLED_ROUNDS + 1);
  assert.deepStrictEqual(finished.map(event => event.executed), [1, 1, 1, 1]);
  assert.deepStrictEqual(finished.map(event => event.stalledRounds), [0, 1, 2, 3]);
  assert.ok(outputsSeen.some(output => output.includes('本轮工具调用没有获得新证据')));
}

async function testAgentKernelWarnsBeforeToolBudgetAndStillFinalizes() {
  const outputsSeen = [];
  let finalizeTurns = 0;
  const result = await runAgentKernel({
    request: makeRequest(),
    limits: { maxToolActions: 8 },
    driver: fakeDriver(({ round, functionOutputs, finalize, tools }) => {
      if (Array.isArray(functionOutputs)) outputsSeen.push(...functionOutputs.map(item => item.output));
      if (round <= 8) {
        assert.strictEqual(finalize, false);
        assert.ok(tools.some(item => item.name === 'lookup'));
        return { text: '', functionCalls: [toolCall('lookup_' + round, 'lookup', { id: round })] };
      }
      finalizeTurns += 1;
      assert.strictEqual(finalize, true);
      assert.deepStrictEqual(tools, []);
      return { text: '已基于已有证据收敛。', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('lookup')],
      execute: ({ args }) => 'result-' + args.id,
    },
  });

  assert.strictEqual(finalizeTurns, 1);
  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.toolCalls, 8);
  assert.strictEqual(result.rounds, 9);
  assert.strictEqual(result.text, '已基于已有证据收敛。');
  const budgetNotices = outputsSeen.filter(output => output.includes('当前剩余工具调用'));
  assert.strictEqual(budgetNotices.length, 1);
  assert.match(budgetNotices[0], /当前剩余工具调用 2\/8 次/);
}

async function testAgentKernelResetsNoEvidenceWindowAfterStateChange() {
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ round }) => {
      if (round === 1) return { text: '', functionCalls: [toolCall('read_1', 'lookup', { q: 'first' })] };
      if (round === 2) return { text: '', functionCalls: [toolCall('write_1', 'update', { id: 1 })] };
      if (round === 3) return { text: '', functionCalls: [toolCall('read_2', 'lookup', { q: 'second' })] };
      if (round === 4) return { text: '', functionCalls: [toolCall('read_3', 'lookup', { q: 'third' })] };
      if (round === 5) return { text: '', functionCalls: [toolCall('read_4', 'lookup', { q: 'fourth' })] };
      return { text: 'done', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('lookup'), tool('update', { risk: 'write' })],
      execute: ({ name }) => name === 'lookup' ? 'same evidence' : 'updated',
    },
  });
  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.toolCalls, 5);
  assert.strictEqual(result.rounds, 6);
}

async function testAgentKernelRejectsIncompleteToolDescriptorsAndOversizedDefinitions() {
  let driverCalled = false;
  await assert.rejects(
    () => runAgentKernel({
      request: makeRequest(),
      driver: fakeDriver(async () => {
        driverCalled = true;
        return { text: 'ok', functionCalls: [] };
      }),
      toolRuntime: {
        listTools() {
          return [{
            name: 'incomplete',
            title: 'Incomplete',
            description: 'missing metadata',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            capability: 'mcp',
            stage: 'execute_capability',
          }];
        },
        async execute() { throw new Error('unused'); },
      },
    }),
    error => error.code === 'AGENT_TOOL_DESCRIPTOR_INVALID',
  );
  assert.strictEqual(driverCalled, false, 'invalid tool descriptors must fail before the model turn');

  await assert.rejects(
    () => runAgentKernel({
      request: makeRequest(),
      driver: fakeDriver(async () => ({ text: 'ok', functionCalls: [] })),
      toolRuntime: {
        listTools() {
          return [tool('huge', { description: 'x'.repeat(contract.AGENT_TOOL_DEFINITION_BUDGET + 1024) })];
        },
        async execute() { throw new Error('unused'); },
      },
    }),
    error => error.code === 'AGENT_TOOL_DEFINITION_BUDGET_EXCEEDED',
  );
}

function testKernelToolOutputsAreNotTruncated() {
  assert.strictEqual(Object.hasOwn(contract, 'AGENT_TOOL_OUTPUT_BUDGET'), false);
  assert.strictEqual(contract.AGENT_TOOL_DEFINITION_BUDGET, 512 * 1024);

  const full = 'x'.repeat(1024 * 1024 + 2048);
  assert.strictEqual(normalizeToolOutput(full), full);
  assert.strictEqual(normalizeToolOutput('y'.repeat(256), 64), 'y'.repeat(256), 'legacy per-tool caps must be ignored');
  assert.strictEqual(normalizeExecutionResult({ content: full }).content, full);

  assert.throws(
    () => normalizeExecutionResult({ content: '' }),
    error => error.code === 'AGENT_TOOL_RESULT_INVALID',
    'empty tool content must fail instead of being treated as success',
  );
  assert.throws(
    () => normalizeExecutionResult(null),
    error => error.code === 'AGENT_TOOL_RESULT_INVALID',
  );
}
async function testAgentKernelToolTimeoutReturnsNonFatalFailureToModel() {
  let turn = 0;
  let executions = 0;
  let secondOutputs = null;
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async input => {
      turn += 1;
      if (turn === 1) {
        return { text: '', functionCalls: [{ callId: 'slow_1', name: 'slow_tool', arguments: '{}' }] };
      }
      assert.strictEqual(input.finalize, false, 'a timeout must return to the model with tools available');
      assert.ok(input.tools.some(item => item.name === 'slow_tool'));
      secondOutputs = input.functionOutputs;
      return { text: 'The tool timed out; no result was confirmed.', functionCalls: [] };
    }),
    toolRuntime: {
      listTools() { return [tool('slow_tool', { timeoutMs: 20 })]; },
      execute() {
        executions += 1;
        return new Promise(() => {});
      },
    },
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(executions, 1);
  assert.ok(secondOutputs && secondOutputs.length === 1);
  const failure = JSON.parse(secondOutputs[0].output);
  assert.strictEqual(failure.ok, false);
  assert.strictEqual(failure.error.code, 'AGENT_TOOL_TIMEOUT');
  const step = result.trace.steps.find(item => item.id === 'tool-slow_1');
  assert.strictEqual(step.status, 'failed');
}

async function testAgentKernelRejectsUnexpectedNativeWebSearch() {
  await assert.rejects(
    () => runAgentKernel({
      request: makeRequest(),
      driver: fakeDriver(async () => ({
        text: '搜索完成。',
        functionCalls: [],
        nativeTools: [{ id: 'ws_1', type: 'web_search', phase: 'completed' }],
      })),
      toolRuntime: {
        listTools() { return { functionTools: [], providerTools: [] }; },
        async execute() { throw new Error('no local tools'); },
      },
    }),
    error => error.code === 'AGENT_MODEL_OUTPUT_INVALID',
    'native web_search must fail closed when it was not offered in this round',
  );
}

async function testAgentKernelDoesNotAutoRepeatStateChangingToolCalls() {
  let turn = 0;
  let executions = 0;
  let repeatOutput = '';
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async input => {
      turn += 1;
      if (turn === 1) return { text: '', functionCalls: [{ callId: 'w1', name: 'update_state', arguments: '{"id":"1"}' }] };
      if (turn === 2) return { text: '', functionCalls: [{ callId: 'w2', name: 'update_state', arguments: '{"id":"1"}' }] };
      repeatOutput = input.functionOutputs?.[0]?.output || '';
      return { text: '已基于一次更新结果回答。', functionCalls: [] };
    }),
    toolRuntime: {
      listTools() { return [tool('update_state', { risk: 'write' })]; },
      async execute() {
        executions += 1;
        return { content: 'updated' };
      },
    },
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(executions, 1, 'state-changing tools with cachePolicy=never must not auto-repeat');
  assert.ok(repeatOutput.includes('AGENT_REPEATED_TOOL_CALL'));
}

async function testAgentKernelLabelsImageCallsWithPerCallCountsAndKeepsLabelOnLimitFailure() {
  const imageTool = tool('image_generate', {
    title: '生成图片',
    description: '生成图片',
    capability: 'image',
    toolName: 'image_generate',
    risk: 'write',
    effect: 'state_change',
    cachePolicy: 'never',
  });
  const traces = [];
  const events = [];
  let turn = 0;
  const success = await runAgentKernel({
    request: makeRequest({ messages: [{ role: 'user', content: '生成三张图片' }] }),
    driver: fakeDriver(async () => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          functionCalls: [{ callId: 'img_ok', name: 'image_generate', arguments: '{"prompt":"画猫","count":3,"task_count":20}' }],
          streamedText: false,
        };
      }
      return { text: '已生成 3 / 16 张。', functionCalls: [], streamedText: false };
    }),
    toolRuntime: {
      listTools() { return [imageTool]; },
      async execute() {
        return {
          content: '{"ok":true}',
          display: {
            capability: 'image',
            label: '生成图片（本次 3 张）',
            summary: '本次生成 3 张，任务累计已生成 3 / 16 张',
            requestedCount: 3,
            generatedCount: 3,
          },
        };
      },
    },
    onEvent: event => events.push(event),
    onTrace: trace => traces.push(trace),
  });
  assert.strictEqual(success.status, 'done');
  const runningTrace = traces.find(trace => trace.steps.some(step => step.id === 'tool-img_ok' && step.status === 'running'));
  assert.ok(runningTrace, 'the running image call must publish its quantity immediately');
  const runningStep = runningTrace.steps.find(step => step.id === 'tool-img_ok');
  assert.strictEqual(runningStep.capability, 'image');
  assert.strictEqual(runningStep.label, '生成图片（本次 3 张）');
  assert.strictEqual(runningStep.requestedCount, 3);
  assert.strictEqual(runningStep.requestedTotal, 16);
  assert.strictEqual(runningStep.taskLimit, 16);
  assert.strictEqual(runningStep.summary, '正在生成 3 张图片');
  const finishedStep = success.trace.steps.find(step => step.id === 'tool-img_ok');
  assert.strictEqual(finishedStep.requestedCount, 3);
  assert.strictEqual(finishedStep.requestedTotal, 16);
  assert.strictEqual(finishedStep.generatedCount, 3);
  assert.strictEqual(finishedStep.taskLimit, 16);
  const finished = events.find(event => event.type === 'tool_finished' && event.callId === 'img_ok');
  assert.strictEqual(finished.label, '生成图片（本次 3 张）');

  const failedTraces = [];
  const failedEvents = [];
  turn = 0;
  const limited = await runAgentKernel({
    request: makeRequest({ messages: [{ role: 'user', content: '继续生成四张图片' }] }),
    driver: fakeDriver(async () => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          functionCalls: [{ callId: 'img_limit', name: 'image_generate', arguments: '{"prompt":"再画四张","count":4}' }],
          streamedText: false,
        };
      }
      return { text: '已生成 16 / 16 张，请新建消息继续。', functionCalls: [], streamedText: false };
    }),
    toolRuntime: {
      listTools() { return [imageTool]; },
      async execute() {
        const error = new Error('图片达到上限');
        error.code = 'AGENT_IMAGE_LIMIT_EXCEEDED';
        error.statusCode = 413;
        error.fatal = false;
        error.toolMessage = '当前任务已生成 16/16 张，已达到单任务上限。';
        error.toolTraceSummary = '已生成 16 / 16 张，已达单任务上限，请新建消息继续';
        throw error;
      },
    },
    onEvent: event => failedEvents.push(event),
    onTrace: trace => failedTraces.push(trace),
  });
  assert.strictEqual(limited.status, 'done');
  const failedStep = limited.trace.steps.find(step => step.id === 'tool-img_limit');
  assert.strictEqual(failedStep.status, 'failed');
  assert.strictEqual(failedStep.label, '生成图片（本次 4 张）', 'limit failure must keep the per-call quantity label');
  assert.strictEqual(failedStep.requestedCount, 4);
  assert.match(failedStep.summary, /16 \/ 16/);
  assert.ok(failedEvents.some(event => event.type === 'tool_failed'
    && event.callId === 'img_limit'
    && event.label === '生成图片（本次 4 张）'));
}


async function testAgentKernelDerivesRunningImageCountFromPrompts() {
  const imageTool = tool('image_generate', {
    capability: 'image', risk: 'write', effect: 'state_change', cachePolicy: 'never', toolName: 'image_generate',
  });
  const traces = [];
  let turn = 0;
  const result = await runAgentKernel({
    request: makeRequest({ messages: [{ role: 'user', content: '生成16张海报' }] }),
    driver: fakeDriver(async () => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          functionCalls: [toolCall('img_prompt_count', 'image_generate', {
            prompt: '16个国家首都海报', prompts: ['北京', '巴黎', '伦敦', '东京'],
            count: 16, task_count: 16, image_only: false,
          })],
          streamedText: false,
        };
      }
      return { text: '已生成第一批 4 张，共 16 张。', functionCalls: [], streamedText: false };
    }),
    toolRuntime: {
      listTools: () => [imageTool],
      async execute() {
        return { content: '{"ok":true}', display: { capability: 'image', label: '生成图片（本次 4 张）', requestedCount: 4, generatedCount: 4 } };
      },
    },
    onTrace: trace => traces.push(trace),
  });
  assert.strictEqual(result.status, 'done');
  const running = traces
    .flatMap(trace => trace.steps || [])
    .find(step => step.id === 'tool-img_prompt_count' && step.status === 'running');
  assert.ok(running, 'running image trace must be published');
  assert.strictEqual(running.label, '生成图片（本次 4 张）');
  assert.strictEqual(running.requestedCount, 4);
  assert.strictEqual(running.requestedTotal, 16);
}

async function testAgentKernelCompletesImageOnlyBatchDeclaredByPrompts() {
  const imageTool = tool('image_generate', {
    capability: 'image', risk: 'write', effect: 'state_change', cachePolicy: 'never', toolName: 'image_generate',
  });
  let turns = 0;
  const result = await runAgentKernel({
    request: makeRequest({ messages: [{ role: 'user', content: '画四张不同的猫' }] }),
    driver: fakeDriver(async () => {
      turns += 1;
      if (turns > 1) throw new Error('prompts-defined image-only batch must finish without another model round');
      return {
        text: '',
        functionCalls: [toolCall('img_no_count', 'image_generate', {
          prompt: '猫', prompts: ['橘猫', '黑猫', '白猫', '狸花猫'], task_count: 4, image_only: true,
        })],
        streamedText: false,
      };
    }),
    toolRuntime: {
      listTools: () => [imageTool],
      async execute() {
        return {
          content: '{"ok":true}',
          display: { capability: 'image', label: '生成图片（本次 4 张）', requestedCount: 4, generatedCount: 4 },
          artifacts: ['橘猫', '黑猫', '白猫', '狸花猫'].map((name, index) => ({ id: 'cat_' + index, kind: 'image', mime: 'image/png' })),
        };
      },
    },
  });
  assert.strictEqual(turns, 1);
  assert.strictEqual(result.artifacts.length, 4);
  assert.strictEqual(result.text, '');
}

async function testAgentKernelCompletesOnlyExplicitFullyDeliveredImageTasks() {
  const image = { count: 1, task_count: 1, image_only: true };
  const batch = { ...image, task_count: 2 };
  for (const { name = 'image_generate', calls, delivered, otherTool, failed, direct, streamed = true } of [
    { calls: [image], direct: true },
    { calls: [{ ...batch, count: 2 }], direct: true, streamed: false },
    { name: 'image_edit', calls: [image], direct: true },
    { calls: [batch, batch], direct: true },
    { calls: [batch] },
    { calls: [{ ...image, image_only: false }] },
    { calls: [{ ...image, image_only: undefined }] },
    { calls: [{ ...image, task_count: undefined }] },
    { calls: [{ ...image, task_count: '1' }] },
    { calls: [{ ...image, count: undefined }] },
    { calls: [{ ...image, count: 2 }], delivered: 1 },
    { calls: [{ ...batch, task_count: 3 }, batch] },
    { calls: [{ ...batch, image_only: false }, batch] },
    { calls: [image], otherTool: true },
    { calls: [image], failed: true },
  ]) {
    const events = [];
    const executed = [];
    const result = await runAgentKernel({
      request: makeRequest(),
      driver: fakeDriver(({ round, onTextDelta, onReasoningDelta }) => {
        if (round > calls.length) return { text: '补充说明', functionCalls: [] };
        if (streamed) {
          onReasoningDelta('构思');
          onTextDelta('准备出图');
        }
        const functionCalls = [toolCall(`img_${round}`, name, { prompt: `scene ${round}`, ...calls[round - 1] })];
        if (otherTool) functionCalls.push(toolCall('other', 'lookup'));
        return { text: '准备出图', reasoning: '构思', streamedReasoning: streamed, functionCalls };
      }),
      toolRuntime: {
        listTools: () => [tool(name, { capability: 'image', risk: 'write' }), tool('lookup')],
        execute({ name: action, args, round }) {
          executed.push(action);
          if (action === 'lookup') return '查询结果';
          return {
            content: '工具内部结果', failed,
            artifacts: Array.from({ length: delivered ?? args.count ?? 1 }, (_, i) => ({
              id: `art_${round}_${i}`, kind: name === 'image_edit' ? 'edit_image' : 'image', mime: 'image/png',
            })),
          };
        },
      },
      onEvent: event => events.push(event),
    });
    assert.strictEqual(result.rounds, calls.length + (direct ? 0 : 1), JSON.stringify(calls));
    assert.strictEqual(result.text, direct ? '' : '补充说明');
    assert.deepStrictEqual(executed, otherTool ? [name, 'lookup'] : calls.map(() => name));
    assert.strictEqual(result.trace.status, 'ready');
    assert.strictEqual(events.filter(event => event.type === 'completed').length, 1);
    if (direct) {
      assert.strictEqual(result.artifacts.length, calls[0].task_count);
      assert.strictEqual(result.reasoning, '构思');
      assert.strictEqual(events.filter(event => event.type === 'reasoning_delta').length, streamed ? calls.length : 0,
        'a non-streaming tool turn must not start a new thinking phase after the images arrive');
      assert.ok(!result.trace.steps.some(step => step.stage === 'compose'));
    }
  }
}

async function testAgentKernelCancellationWinsAtImageDelivery() {
  const controller = new AbortController();
  const events = [];
  await assert.rejects(() => runAgentKernel({
    request: makeRequest(),
    signal: controller.signal,
    driver: fakeDriver(() => ({
      text: '', functionCalls: [toolCall('img', 'image_generate', { prompt: 'cat', count: 1, task_count: 1, image_only: true })],
    })),
    toolRuntime: {
      listTools: () => [tool('image_generate', { capability: 'image', risk: 'write' })],
      execute: () => ({ content: 'ok', artifacts: [{ id: 'cat', kind: 'image', mime: 'image/png' }] }),
    },
    onEvent(event) {
      events.push(event.type);
      if (event.type === 'tool_finished') controller.abort();
    },
  }), { code: 'AGENT_CANCELLED' });
  assert.ok(!events.includes('completed'));
  assert.strictEqual(events.at(-1), 'cancelled');
}

async function testAgentKernelImageOnlyFlagCannotRepeatAnImageAction() {
  const executions = [];
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(({ round }) => round > 2 ? { text: '完成', functionCalls: [] } : {
      text: '', functionCalls: [toolCall(`img_${round}`, 'image_generate', {
        prompt: 'cat', count: 1, task_count: 1, image_only: round === 2,
      })],
    }),
    toolRuntime: {
      listTools: () => [tool('image_generate', { capability: 'image', risk: 'write' })],
      execute({ callId }) {
        executions.push(callId);
        return { content: 'ok', artifacts: [{ id: `art_${callId}`, kind: 'image', mime: 'image/png' }] };
      },
    },
  });
  assert.deepStrictEqual(executions, ['img_1']);
  assert.strictEqual(result.text, '完成');
}

async function testAgentKernelAllowsEmptyFinalTextOnlyWhenArtifactsExist() {
  let turn = 0;
  let finalAllowEmpty = false;
  const imageTool = tool('image_generate', {
    title: '生成图片',
    description: '生成图片',
    capability: 'image',
    toolName: 'image_generate',
  });
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async input => {
      turn += 1;
      if (turn === 1) {
        assert.strictEqual(input.allowEmptyText, false, 'no empty final answer may be accepted before artifacts exist');
        return {
          text: '',
          functionCalls: [{ callId: 'call_image_1', name: 'image_generate', arguments: '{}' }],
          streamedText: false,
        };
      }
      finalAllowEmpty = input.allowEmptyText === true;
      return { text: '', functionCalls: [], streamedText: true };
    }),
    toolRuntime: {
      listTools() { return [imageTool]; },
      async execute() {
        return {
          content: '{"images":1}',
          artifacts: [{ id: 'art_kernel_image_1', filename: 'cat.png', mime: 'image/png', kind: 'image', width: 64, height: 64, byteLength: 3 }],
          display: { capability: 'image', label: '生成图片', summary: '已生成图片' },
        };
      },
    },
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.text, '');
  assert.strictEqual(result.artifacts.length, 1);
  assert.strictEqual(finalAllowEmpty, true, 'artifact-bearing final turns must allow empty text after DSML filtering');

  let emptyAllowWithoutArtifacts = true;
  await assert.rejects(
    () => runAgentKernel({
      request: makeRequest(),
      driver: fakeDriver(async input => {
        emptyAllowWithoutArtifacts = input.allowEmptyText === true;
        return { text: '', functionCalls: [], streamedText: false };
      }),
      toolRuntime: {
        listTools() { return []; },
        async execute() { throw new Error('no tools should run'); },
      },
    }),
    error => error.code === 'AGENT_MODEL_OUTPUT_INVALID',
    'empty answers without artifacts must still fail closed',
  );
  assert.strictEqual(emptyAllowWithoutArtifacts, false);
}

async function testAgentKernelKeepsUnphasedSearchNarrationOutOfTheBody() {
  const events = [];
  const traces = [];
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async ({ onTextDelta, onNativeTool }) => {
      onTextDelta('我先搜索一下。');
      onNativeTool({ id: 'ws_text', type: 'web_search', phase: 'running' });
      onNativeTool({ id: 'ws_text', type: 'web_search', phase: 'completed' });
      onTextDelta('最终答案。', { phase: 'final_answer' });
      return {
        text: '最终答案。',
        streamedText: true,
        nativeTools: [{ id: 'ws_text', type: 'web_search', phase: 'completed' }],
        functionCalls: [],
      };
    }),
    toolRuntime: {
      listTools: () => ({ functionTools: [], providerTools: [{ type: 'web_search' }] }),
      async execute() { throw new Error('no local tools'); },
    },
    onEvent: event => events.push(event),
    onTrace: trace => traces.push(trace),
  });

  assert.strictEqual(result.text, '最终答案。');
  assert.strictEqual(result.trace.progressText, '我先搜索一下。');
  assert.ok(!events.some(event => event.type === 'text_reset'));
  assert.deepStrictEqual(
    events.filter(event => event.type === 'text_delta').map(event => event.delta),
    ['最终答案。'],
  );
  assert.ok(result.trace.steps.some(step => step.stage === 'compose'), 'native tool activity must complete the compose stage');
  assert.ok(traces.some(trace => trace.progressText === '我先搜索一下。'));
}

async function testAgentKernelAccumulatesUsageAcrossModelRounds() {
  let turn = 0;
  const result = await runAgentKernel({
    request: makeRequest({ messages: [{ role: 'user', content: '查询' }] }),
    driver: fakeDriver(async () => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          functionCalls: [toolCall('usage_1', 'lookup')],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        };
      }
      return {
        text: '完成。',
        functionCalls: [],
        usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
      };
    }),
    toolRuntime: {
      listTools: () => [tool('lookup')],
      execute: () => 'found',
    },
  });

  assert.deepStrictEqual(result.usage, {
    prompt_tokens: 14,
    completion_tokens: 5,
    total_tokens: 19,
  });
}

async function testAgentKernelFallsBackToNextWebSearchProviderToolsInSameRound() {
  const deepSeekTools = [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }];
  const offered = [];
  const accepted = [];
  const result = await runAgentKernel({
    request: makeRequest({ model: { chat: 'deepseek-pro', image: 'test-image' } }),
    driver: fakeDriver(async ({ providerTools, onNativeTool }) => {
      offered.push(providerTools);
      if (offered.length === 1) {
        throw Object.assign(new Error('当前联网方式不支持'), { code: 'AGENT_WEB_SEARCH_UNSUPPORTED', statusCode: 400 });
      }
      onNativeTool({ id: 'ws_fallback', type: 'web_search', phase: 'running' });
      onNativeTool({ id: 'ws_fallback', type: 'web_search', phase: 'completed' });
      return {
        text: '搜索完成。',
        functionCalls: [],
        nativeTools: [{ id: 'ws_fallback', type: 'web_search', phase: 'completed' }],
      };
    }),
    toolRuntime: {
      listTools: () => ({ functionTools: [], providerTools: deepSeekTools }),
      execute: async () => { throw new Error('no local tools'); },
      nextWebSearchProviderTools: ({ providerTools }) => {
        assert.deepStrictEqual(providerTools, deepSeekTools);
        return [{ type: 'web_search' }];
      },
      markWebSearchAccepted: ({ providerTools }) => { accepted.push(providerTools); },
    },
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.rounds, 1, 'search fallback must retry the same model round');
  assert.deepStrictEqual(offered, [deepSeekTools, [{ type: 'web_search' }]]);
  assert.deepStrictEqual(accepted, [[{ type: 'web_search' }]], 'only the accepted fallback may be cached');
  assert.strictEqual(result.text, '搜索完成。');
}

async function testAgentKernelStopsAfterAllWebSearchCandidatesFail() {
  let turns = 0;
  let fallbackCalls = 0;
  let accepted = 0;
  const firstTools = [{ type: 'web_search' }];
  const secondTools = [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }];
  await assert.rejects(
    () => runAgentKernel({
      request: makeRequest({ model: { chat: 'gpt-5', image: 'test-image' } }),
      driver: fakeDriver(async () => {
        turns += 1;
        throw Object.assign(new Error('unsupported web tool'), {
          code: 'AGENT_WEB_SEARCH_UNSUPPORTED',
          statusCode: 400,
        });
      }),
      toolRuntime: {
        listTools: () => ({ functionTools: [], providerTools: firstTools }),
        execute: async () => { throw new Error('no local tools'); },
        nextWebSearchProviderTools: () => {
          fallbackCalls += 1;
          return fallbackCalls === 1 ? secondTools : [];
        },
        markWebSearchAccepted: () => { accepted += 1; },
      },
    }),
    error => error.code === 'AGENT_WEB_SEARCH_UNSUPPORTED',
  );
  assert.strictEqual(turns, 2, 'every configured search method must be attempted before reporting unsupported');
  assert.strictEqual(fallbackCalls, 1);
  assert.strictEqual(accepted, 0, 'failed methods must never be cached as supported');
}

async function testAgentKernelRetriesNextWebSearchAfterGenericProviderFailure() {
  const deepSeekTools = [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }];
  const offered = [];
  const accepted = [];
  const result = await runAgentKernel({
    request: makeRequest({ model: { chat: 'deepseek-pro', image: 'test-image' } }),
    driver: fakeDriver(async ({ providerTools }) => {
      offered.push(providerTools);
      if (offered.length === 1) {
        throw Object.assign(new Error('HTTP 500'), {
          code: 'AGENT_UPSTREAM_UNAVAILABLE',
          statusCode: 502,
          webSearchCandidateFailed: true,
        });
      }
      return {
        text: '第二个搜索方式成功。',
        functionCalls: [],
        nativeTools: [{ id: 'ws_2', type: 'web_search', phase: 'completed' }],
      };
    }),
    toolRuntime: {
      listTools: () => ({ functionTools: [], providerTools: deepSeekTools }),
      execute: async () => { throw new Error('no local tools'); },
      nextWebSearchProviderTools: () => [{ type: 'web_search' }],
      markWebSearchAccepted: ({ providerTools }) => { accepted.push(providerTools); },
    },
  });
  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.rounds, 1);
  assert.deepStrictEqual(offered, [deepSeekTools, [{ type: 'web_search' }]]);
  assert.deepStrictEqual(accepted, [[{ type: 'web_search' }]]);
}

async function testAgentKernelPreservesUpstreamErrorWhenAllSearchCandidatesFail() {
  let turns = 0;
  let fallbackCalls = 0;
  await assert.rejects(
    () => runAgentKernel({
      request: makeRequest({ model: { chat: 'gpt-5', image: 'test-image' } }),
      driver: fakeDriver(async () => {
        turns += 1;
        throw Object.assign(new Error('HTTP 502 upstream unavailable'), {
          code: 'AGENT_UPSTREAM_UNAVAILABLE',
          statusCode: 502,
          webSearchCandidateFailed: true,
        });
      }),
      toolRuntime: {
        listTools: () => ({ functionTools: [], providerTools: [{ type: 'web_search' }] }),
        execute: async () => { throw new Error('no local tools'); },
        nextWebSearchProviderTools: () => {
          fallbackCalls += 1;
          return [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }];
        },
      },
    }),
    error => error.code === 'AGENT_UPSTREAM_UNAVAILABLE' && !/联网搜索/.test(error.message),
  );
  assert.strictEqual(turns, 2);
  assert.strictEqual(fallbackCalls, 1, 'generic upstream outages must not be mislabeled as an unsupported search method');
}

async function testAgentKernelDoesNotFallbackAfterSearchOutputStarted() {
  let fallbackCalls = 0;
  const events = [];
  const traces = [];
  await assert.rejects(
    () => runAgentKernel({
      request: makeRequest({ model: { chat: 'deepseek-pro', image: 'test-image' } }),
      driver: fakeDriver(async ({ onTextDelta }) => {
        onTextDelta('搜索到一半');
        throw Object.assign(new Error('late rejection'), {
          code: 'AGENT_WEB_SEARCH_UNSUPPORTED',
          statusCode: 400,
        });
      }),
      toolRuntime: {
        listTools: () => ({ functionTools: [], providerTools: [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }] }),
        execute: async () => { throw new Error('no local tools'); },
        nextWebSearchProviderTools: () => {
          fallbackCalls += 1;
          return [{ type: 'web_search' }];
        },
      },
      onEvent: event => events.push(event),
      onTrace: trace => traces.push(trace),
    }),
    error => error.code === 'AGENT_WEB_SEARCH_UNSUPPORTED',
  );
  assert.strictEqual(fallbackCalls, 0, 'visible partial output must never be replayed through a second search request');
  assert.ok(traces.some(trace => trace.progressText === '搜索到一半'));
  assert.ok(!events.some(event => event.type === 'text_delta'));
}

async function testAgentKernelDoesNotFallbackForNonSearchErrors() {
  let fallbackCalls = 0;
  await assert.rejects(
    () => runAgentKernel({
      request: makeRequest({ model: { chat: 'deepseek-pro', image: 'test-image' } }),
      driver: fakeDriver(async () => {
        throw Object.assign(new Error('auth failed'), { code: 'AGENT_UPSTREAM_AUTH_FAILED', statusCode: 401 });
      }),
      toolRuntime: {
        listTools: () => ({ functionTools: [], providerTools: [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }] }),
        execute: async () => { throw new Error('no local tools'); },
        nextWebSearchProviderTools: () => {
          fallbackCalls += 1;
          return [{ type: 'web_search' }];
        },
      },
    }),
    error => error.code === 'AGENT_UPSTREAM_AUTH_FAILED',
  );
  assert.strictEqual(fallbackCalls, 0, 'auth, rate-limit, timeout, and network failures must not be misread as search incompatibility');
}

async function testAgentKernelStreamsBuiltinSearchOutputIntoItsTraceStep() {
  const events = [];
  const traces = [];
  let turn = 0;
  let sawDraft = false;
  let sawLiveBeforeReturn = false;
  const searchDescriptor = tool('search_web', {
    title: '联网搜索',
    capability: 'web_search',
    cachePolicy: 'never',
    toolName: 'search_web',
  });
  const result = await runAgentKernel({
    request: makeRequest(),
    driver: fakeDriver(async ({ onTextDelta }) => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          reasoning: '',
          functionCalls: [toolCall('search_1', 'search_web', { query: '测试搜索' })],
          nativeTools: [],
        };
      }
      onTextDelta('最终回答');
      return {
        text: '最终回答',
        reasoning: '',
        streamedText: true,
        functionCalls: [],
        nativeTools: [],
      };
    }),
    toolRuntime: {
      listTools: () => ({ functionTools: [searchDescriptor], providerTools: [] }),
      async execute(call) {
        call.onReasoningDelta('先搜索。');
        call.onTextDelta('草稿');
        sawDraft = traces.some(trace => trace.steps.some(step => (
          step.toolName === 'search_web' && step.liveText === '草稿'
        )));
        call.onReset();
        call.onTextDelta('搜索');
        sawLiveBeforeReturn = traces.some(trace => trace.steps.some(step => (
          step.toolName === 'search_web'
          && step.status === 'running'
          && step.liveText === '搜索'
          && !step.liveReasoning
        )));
        call.onReasoningDelta('先搜索。');
        call.onTextDelta('结果');
        call.onSources([{ url: 'https://example.com/a', title: '来源 A' }]);
        return {
          content: JSON.stringify({
            ok: true,
            query: '测试搜索',
            answer: '搜索结果',
            sources: [{ url: 'https://example.com/a', title: '来源 A' }],
            sourceCount: 1,
          }),
          display: {
            capability: 'web_search',
            label: '联网搜索（1 个来源）',
            summary: '已完成联网搜索，找到 1 个来源',
          },
        };
      },
    },
    onEvent: event => events.push(event),
    onTrace: trace => traces.push(trace),
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(sawDraft, true, 'search deltas must publish a running trace before the tool returns');
  assert.strictEqual(sawLiveBeforeReturn, true, 'reset and later search deltas must update the same running search step');
  const searchStep = result.trace.steps.find(step => step.toolName === 'search_web');
  assert.ok(searchStep);
  assert.strictEqual(searchStep.status, 'completed');
  assert.strictEqual(searchStep.liveText, '搜索结果');
  assert.strictEqual(searchStep.liveReasoning, '先搜索。');
  assert.strictEqual(searchStep.liveSourceCount, 1, 'sources discovered by the search tool must be visible in its live step');
  assert.deepStrictEqual(
    events.filter(event => event.type === 'text_delta').map(event => event.delta),
    ['最终回答'],
    'search sub-response text must not leak into the final answer stream',
  );
  assert.strictEqual(result.text, '最终回答');
}

async function testAgentKernelRecordsPerStepDurations() {
  let clock = 1000;
  const traces = [];
  const result = await runAgentKernel({
    request: makeRequest(),
    now: () => clock,
    driver: fakeDriver(async ({ round }) => {
      if (round === 1) {
        clock = 1450;
        return { text: '', functionCalls: [toolCall('lookup_1', 'lookup', { id: 1 })] };
      }
      clock = 3100;
      return { text: '已查询完成', functionCalls: [] };
    }),
    toolRuntime: {
      listTools: () => [tool('lookup')],
      async execute() {
        clock = 2450;
        return { content: 'found' };
      },
    },
    onTrace: trace => traces.push(trace),
  });

  assert.strictEqual(result.status, 'done');
  const understanding = result.trace.steps.find(step => step.id === 'stage-understand');
  const toolStep = result.trace.steps.find(step => step.id === 'tool-lookup_1');
  const compose = result.trace.steps.find(step => step.id === 'stage-compose');
  assert.deepStrictEqual(
    understanding && { startedAt: understanding.startedAt, durationMs: understanding.durationMs },
    { startedAt: 1000, durationMs: 450 },
    'understanding must be timed until the first tool decision',
  );
  assert.deepStrictEqual(
    toolStep && { startedAt: toolStep.startedAt, durationMs: toolStep.durationMs },
    { startedAt: 1450, durationMs: 1000 },
    'each tool step must measure its own execution window',
  );
  assert.deepStrictEqual(
    compose && { startedAt: compose.startedAt, durationMs: compose.durationMs },
    { startedAt: 2450, durationMs: 650 },
    'compose must be timed from the last tool completion through the final model turn',
  );

  const runningUnderstanding = traces
    .filter(trace => trace.steps.some(step => step.id === 'stage-understand' && step.status === 'running'))
    .at(0)?.steps.find(step => step.id === 'stage-understand');
  assert.ok(runningUnderstanding, 'the kernel must publish the running step before it finishes');
  assert.strictEqual(runningUnderstanding.startedAt, 1000);
  assert.strictEqual(Object.hasOwn(runningUnderstanding, 'durationMs'), false,
    'running trace snapshots must not publish a fixed duration');
  const runningTool = traces
    .filter(trace => trace.steps.some(step => step.id === 'tool-lookup_1' && step.status === 'running'))
    .at(0)?.steps.find(step => step.id === 'tool-lookup_1');
  assert.ok(runningTool);
  assert.strictEqual(runningTool.startedAt, 1450);
  assert.strictEqual(Object.hasOwn(runningTool, 'durationMs'), false);

  let failingClock = 2000;
  const failedTraces = [];
  await assert.rejects(runAgentKernel({
    request: makeRequest(),
    now: () => failingClock,
    driver: fakeDriver(async () => {
      failingClock = 2800;
      throw new Error('upstream failed');
    }),
    toolRuntime: {
      listTools: () => [],
      execute: () => assert.fail('no tools should execute'),
    },
    onTrace: trace => failedTraces.push(trace),
  }), error => error?.message === 'upstream failed');
  const failedStep = failedTraces.at(-1)?.steps.find(step => step.id === 'stage-understand');
  assert.strictEqual(failedStep?.status, 'failed');
  assert.strictEqual(failedStep?.startedAt, 2000);
  assert.strictEqual(failedStep?.durationMs, 800,
    'failure and cancellation paths must close the running step duration');
}

module.exports = [
  testAgentKernelReportsOfferedToolsForRequestTrace,
  testAgentKernelPassesMcpInstructionsOncePerServer,
  testAgentKernelUnwrapsNestedToolEnvelopeOnlyForDeclaredArguments,
  testAgentKernelHidesRecoverableImageArgumentRejectionsFromUserTrace,
  testAgentKernelFinishesWithAvailableToolsWithoutRequestingAHandoff,
  testAgentKernelRecordsPerStepDurations,
  testAgentKernelPreservesInitialUnphasedTextWhenThePhaseArrivesLate,
  testAgentKernelTimeoutStopsDependentWriteInTheSameBatch,
  testAgentKernelBlocksSideEffectsAfterRecoverableFailures,
  testAgentKernelFinalizesPartialReadBatchWithAllCallIds,
  testAgentKernelTimesOutPollingOnceWithoutWaitingAgainOrBlockingOtherTasks,
  testAgentKernelStreamsDirectAnswerWithoutExtraRound,
  testAgentKernelLoopsThroughToolCallsAndFeedsOutputsBack,
  testAgentKernelDropsToolRoundTextFromFinalReply,
  testAgentKernelStreamsUnphasedNarrationOnlyInProgressWhenToolsAreOffered,
  testAgentKernelRejectsUnofferedHandoffBeforeExecutingOtherCalls,
  testAgentKernelDoesNotRetryAnUnsupportedToolRequest,
  testAgentKernelPreservesLargeUnphasedFinalTextInToolCapableRound,
  testAgentKernelStreamsUnphasedFinalAnswerWhenNoToolsAreOffered,
  testAgentKernelRoutesExplicitCommentaryIntoProcessTrace,
  testAgentKernelDropsNonStreamingToolRoundTextAndDeliversFinalBlockOnce,
  testAgentKernelPreservesLargeNonStreamingTextBlockWithoutTruncation,
  testAgentKernelDoesNotBackfillAfterStreamedText,
  testAgentKernelStreamsExplicitFinalAnswerInToolCapableRound,
  testAgentKernelNormalizesUniqueMcpToolAlias,
  testAgentKernelReturnsUnknownToolFailureToModel,
  testAgentKernelSkipsValidCallsWhenBatchContainsUnknownTool,
  testAgentKernelFailsClosedAfterRepeatedUnknownToolCalls,
  testAgentKernelUsesPlainCopyForInvalidToolArguments,
  testAgentKernelReturnsSafeToolFailureToModel,
  testAgentKernelRecordsRedactedToolFailureDiagnostic,
  testAgentKernelFailsOnClientTokenConfigurationError,
  testAgentKernelSkipsCancelledInitializationAndCleansUpFailedSessions,
  testAgentKernelDoesNotReplayAStartedTurnAfterToolChoiceRejection,
  testAgentKernelReservesTheFinalAnswerWithinToolActionBudget,
  testAgentKernelStopsBeforeDispatchAndClosesTheRunningTraceOnCancellation,
  testAgentKernelCountsNativeActionsOnceEvenWhenOnlyReportedDuringStreaming,
  testAgentKernelPreservesDistinctCallIdsBeyondTheDisplayLimit,
  testAgentKernelRejectsReusedCallIdsBeforeExecutingAnyOfTheNextBatch,
  testAgentKernelEnforcesToolCallLimit,
  testAgentKernelReportsToolLimitWhenBudgetFinalizeCallsTool,
  testAgentKernelStopsAfterConsecutiveZeroExecutionRounds,
  testAgentKernelCarriesLatestBoundedWorkingNoteAcrossToolRounds,
  testAgentKernelStopsAfterRepeatedNoEvidenceReads,
  testAgentKernelWarnsBeforeToolBudgetAndStillFinalizes,
  testAgentKernelResetsNoEvidenceWindowAfterStateChange,
  testAgentKernelCompletesLongMcpWorkflowWithinBoundedBudget,
  testAgentKernelHonorsConfiguredToolCallLimits,
  testAgentKernelLoadsToolsDynamicallyAfterMcpServerSelection,
  testAgentKernelLetsModelRecoverAfterRepeatedMcpSelection,
  testAgentKernelRecordsNativeWebSearchTrace,
  testAgentKernelRecordsDeepSeekNativeWebSearchTrace,
  testAgentKernelKeepsUnphasedSearchNarrationOutOfTheBody,
  testAgentKernelAccumulatesUsageAcrossModelRounds,
  testAgentKernelProjectsMcpServerAndToolIdentityIntoWaitingTrace,
  testAgentKernelStopsExactDuplicateToolCallAndLetsModelAnswer,
  testAgentKernelAllowsRereadAfterStateChangingTool,
  testAgentKernelAllowsSameToolWithDistinctArgumentsBeyondLegacyRoundCap,
  testAgentKernelChecksEveryDistinctTargetEvenWhenResultsMatch,
  testAgentKernelRunsIndependentReadCallsConcurrently,
  testAgentKernelKeepsIndependentReadResultsWhenOneParallelReadFails,
  testAgentKernelReusesOnlyTheDuplicateAndContinuesWithNewEvidence,
  testAgentKernelSkipsWritesAfterBlockedPrerequisites,
  testAgentKernelContinuesInterleavedPollingUntilModelAnswers,
  testAgentKernelRechecksAfterUnconfirmedWriteAndNeverReissuesIt,
  testAgentKernelContinuesMcpWaitPollingUntilTerminalStatus,
  testAgentKernelContinuesAfterRepeatedToolFailureAndLetsModelCorrect,
  testAgentKernelRejectsIncompleteToolDescriptorsAndOversizedDefinitions,
  testKernelToolOutputsAreNotTruncated,
  testAgentKernelToolTimeoutReturnsNonFatalFailureToModel,
  testAgentKernelRejectsUnexpectedNativeWebSearch,
  testAgentKernelDoesNotAutoRepeatStateChangingToolCalls,
  testAgentKernelLabelsImageCallsWithPerCallCountsAndKeepsLabelOnLimitFailure,
  testAgentKernelDerivesRunningImageCountFromPrompts,
  testAgentKernelCompletesImageOnlyBatchDeclaredByPrompts,
  testAgentKernelCompletesOnlyExplicitFullyDeliveredImageTasks,
  testAgentKernelCancellationWinsAtImageDelivery,
  testAgentKernelImageOnlyFlagCannotRepeatAnImageAction,
  testAgentKernelAllowsEmptyFinalTextOnlyWhenArtifactsExist,
  testAgentKernelFallsBackToNextWebSearchProviderToolsInSameRound,
  testAgentKernelStopsAfterAllWebSearchCandidatesFail,
  testAgentKernelRetriesNextWebSearchAfterGenericProviderFailure,
  testAgentKernelPreservesUpstreamErrorWhenAllSearchCandidatesFail,
  testAgentKernelDoesNotFallbackAfterSearchOutputStarted,
  testAgentKernelDoesNotFallbackForNonSearchErrors,
  testAgentKernelStreamsBuiltinSearchOutputIntoItsTraceStep,
];
