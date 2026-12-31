'use strict';

const assert = require('assert');
const { Readable } = require('stream');
const { EventEmitter } = require('events');
const contract = require('../../shared/agent-contract');
const { publicJob } = require('../../server/jobs/events');
const { createAgentToolRuntime } = require('../../server/services/agent/tool-registry.service');
const { createAgentJob, runAgentJob, createAgentJobHandlers, publicAgentError, makeAgentJobId } = require('../../server/jobs/agent');
const { createAgentResourceBroker, releaseAgentResourceBroker } = require('../../server/jobs/agent-resource-broker');
const { buildJobSnapshot } = require('../../server/jobs/redis-state');
const { jobCancellationSignal } = require('../../server/jobs/cancellation');
const { createJobRoutes } = require('../../server/api/routes/jobs');
const { bindJobOwner, bindJobOwnerScope, findOwnedJob } = require('../../server/security/job-ownership');
const { makeTestPrincipal, attachTestPrincipal } = require('../helpers/request-principal-fixture');
const { sendJson, sendMethodNotAllowed } = require('../../server/http/response');

function makeRequest(overrides = {}) {
  return contract.assertAgentRunRequest({
    schema_version: 'agent_run.v1',
    model: { chat: 'gpt-test', image: 'image-test' },
    messages: [{ role: 'user', content: '测试请求' }],
    resources: [],
    mode: 'auto',
    capabilities: { webSearch: true, images: true, mcp: { enabled: false } },
    options: { reasoningEnabled: false },
    ...overrides,
  });
}

function createMockResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    ended: false,
    writeHead(status, headers = {}) { this.statusCode = status; this.headers = headers; },
    end(body = '') { this.body = body; this.ended = true; },
  };
}

function jsonBodyRequest(path, body, principal = makeTestPrincipal()) {
  const req = Readable.from([JSON.stringify(body || {})]);
  req.method = 'POST';
  req.url = path;
  req.headers = { 'content-type': 'application/json' };
  return attachTestPrincipal(req, principal);
}

function parseResponseJson(res) {
  return JSON.parse(String(res.body || '{}'));
}

function detachedAgentJobSnapshot(job, runnerInstanceId = 'instance-a') {
  const snapshot = buildJobSnapshot(job, 'agent');
  snapshot.runnerInstanceId = runnerInstanceId;
  bindJobOwnerScope(snapshot, snapshot.ownerScope);
  return snapshot;
}

function fakeDriver(handler) {
  return {
    createSession({ signal, onTextDelta, onReasoningDelta }) {
      return {
        async runTurn(input) {
          return handler({ ...input, signal, onTextDelta, onReasoningDelta });
        },
        close() {},
      };
    },
  };
}

async function testRunAgentJobDropsToolRoundNarrationAndSanitizesPublicSnapshot() {
  const request = makeRequest({
    resources: [{ id: 'img_input_1', type: 'image', name: 'input.png', mime: 'image/png', source: 'current', data: 'data:image/png;base64,AAAA' }],
  });
  const job = createAgentJob('agentjob-stream0001', {
    request,
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-secret-key-1234567890',
    extraHeaders: { Authorization: 'Bearer secret-header' },
    submissionId: 'submit-1',
  });
  const notifications = [];
  const liveContents = [];
  const liveProgress = [];
  const liveStates = [];
  let turn = 0;
  let runtimeArtifacts = null;
  const result = await runAgentJob(job, {
    notifyJob: notified => {
      notifications.push(notified.status);
      const content = notified.data?.choices?.[0]?.message?.content || '';
      const progressText = notified.agentTrace?.progressText || '';
      liveContents.push(content);
      liveProgress.push(progressText);
      liveStates.push({
        content,
        progressText,
        runningTool: (notified.agentTrace?.steps || []).some(step => (
          step?.stage === 'execute_capability' && step?.status === 'running'
        )),
      });
    },
    createDriver: () => fakeDriver(async ({ onTextDelta, onReasoningDelta, functionOutputs, finalize, requireToolCall }) => {
      turn += 1;
      if (turn === 1) {
        assert.notStrictEqual(requireToolCall, true);
        onTextDelta('我先查一下。', { phase: 'commentary' });
        return { text: '我先查一下。', streamedText: true, functionCalls: [{ callId: 'call_1', name: 'mcp__orders__query', arguments: '{"id":"42"}' }] };
      }
      assert.strictEqual(functionOutputs[0].callId, 'call_1');
      assert.strictEqual(finalize, false);
      onReasoningDelta('已拿到结果。');
      onTextDelta('订单', { phase: 'final_answer' });
      onTextDelta('已经发货。', { phase: 'final_answer' });
      return { text: '订单已经发货。', reasoning: '已拿到结果。', streamedText: true, streamedReasoning: true, functionCalls: [] };
    }),
    createRuntime: ({ artifacts }) => {
      runtimeArtifacts = artifacts;
      return {
        listTools: () => [{
          name: 'mcp__orders__query',
          title: '查询工单',
          description: '查询订单',
          capability: 'mcp',
          stage: 'execute_capability',
          inputSchema: { type: 'object' },
          source: 'mcp',
          risk: 'read',
          effect: 'none',
          cachePolicy: 'reuse',
          toolName: 'query',
          serverName: '订单服务',
          timeoutMs: contract.AGENT_RUN_TIMEOUT_DEFAULT_MS,
        }],
        async execute({ name, request: runRequest, args }) {
          assert.strictEqual(name, 'mcp__orders__query');
          assert.strictEqual(runRequest, request);
          assert.deepStrictEqual(args, { id: '42' });
          artifacts.push({ id: 'art_img_1', filename: 'result.png', mime: 'image/png', kind: 'image', width: 1, height: 1, byteLength: 4, buffer: Buffer.from([1, 2, 3, 4]) });
          return { content: '订单已发货', display: { capability: 'mcp', label: '查询工单', summary: '已完成能力调用：查询工单' } };
        },
      };
    },
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.data.choices[0].message.content, '订单已经发货。');
  assert.ok(
    liveStates.some(state => state.progressText.includes('我先查一下。') && state.content === ''),
    'tool-round narration must stream into the process card while the message body stays empty',
  );
  assert.ok(
    !liveContents.some(content => content.includes('我先查一下。')),
    'tool-round narration must never enter the message body, even transiently',
  );
  assert.ok(liveProgress.every(text => !text.includes('订单')), 'final answer must never stream into the process card');
  assert.ok(liveContents.includes('订单'), 'explicit final answer text must start streaming before the round completes');
  assert.ok(
    liveStates.some(state => state.runningTool && state.content === ''),
    'tool-round narration must clear once the running tool trace appears',
  );
  assert.ok(liveContents.includes('订单已经发货。'), 'the final answer must stream into the assistant message');
  assert.ok(
    !liveContents.includes('我先查一下。订单已经发货。'),
    'tool-round narration must not remain concatenated with the final answer',
  );
  assert.strictEqual(result.data.choices[0].message.reasoning_content, '已拿到结果。');
  assert.strictEqual(result.rounds, 2, 'one lookup and its answer need no separate handoff');
  assert.strictEqual(result.toolCalls, 1);
  assert.strictEqual(result.agentTrace.status, 'ready');
  assert.strictEqual(result.agentTrace.progressText, '我先查一下。');
  assert.ok(result.agentTrace.steps.some(step => step.id === 'tool-call_1' && step.status === 'completed'));
  assert.deepStrictEqual(result.data.artifacts, [{ id: 'art_img_1', filename: 'result.png', mime: 'image/png', kind: 'image', width: 1, height: 1, byteLength: 4 }]);
  assert.strictEqual(runtimeArtifacts.length, 1);
  assert.strictEqual(result.request, null);
  assert.deepStrictEqual(result.resources, []);
  assert.strictEqual(result.apiKey, '');
  assert.deepStrictEqual(result.extraHeaders, {});
  assert.strictEqual(result.baseUrl, '');
  assert.ok(notifications.length >= 2);

  const snapshot = publicJob(result);
  assert.strictEqual(snapshot.id, 'agentjob-stream0001');
  assert.ok(snapshot.agentTrace);
  assert.strictEqual(snapshot.agentTrace.progressText, '我先查一下。');
  assert.strictEqual(snapshot.data.choices[0].message.content, '订单已经发货。');
  const serialized = JSON.stringify(snapshot);
  assert.ok(!serialized.includes('sk-secret'));
  assert.ok(!serialized.includes('Bearer secret-header'));
  assert.ok(!serialized.includes('img_input_1'));
  assert.ok(!serialized.includes('base64'));
  assert.ok(!Object.prototype.hasOwnProperty.call(snapshot, 'request'));
  assert.ok(!Object.prototype.hasOwnProperty.call(snapshot, 'resources'));
  assert.ok(!Object.prototype.hasOwnProperty.call(snapshot, 'apiKey'));
}

async function testRunAgentJobShowsImagePlanInProgressBeforeTheToolCallIsKnown() {
  const job = createAgentJob('agentjob-image-plan', {
    request: makeRequest({ capabilities: { webSearch: false, images: true, mcp: { enabled: false } } }),
    baseUrl: 'https://api.example.com/v1',
    apiKey: '',
  });
  const snapshots = [];
  const prefix = '我将为你绘制首都海报，';
  const plan = prefix + '横版构图。';
  const result = await runAgentJob(job, {
    notifyJob(current) {
      const snapshot = publicJob(current);
      snapshots.push({
        content: snapshot.data.choices[0].message.content,
        progress: snapshot.agentTrace.progressText,
        runningImage: snapshot.agentTrace.steps.some(step => step.capability === 'image' && step.status === 'running'),
      });
    },
    createDriver: () => fakeDriver(({ onTextDelta, round }) => {
      assert.strictEqual(round, 1);
      onTextDelta(prefix);
      onTextDelta(plan.slice(prefix.length));
      return { text: plan, streamedText: true, functionCalls: [{
        callId: 'img_plan', name: 'image_generate',
        arguments: JSON.stringify({ prompt: '海报', count: 1, task_count: 1, image_only: true }),
      }] };
    }),
    createRuntime: options => ({
      listTools: createAgentToolRuntime(options).listTools,
      execute() {
        const image = { id: 'art_plan', kind: 'image', mime: 'image/png', filename: 'poster.png', byteLength: 4 };
        options.artifacts.push(image);
        return { content: 'ok', artifacts: [image] };
      },
    }),
  });
  assert.strictEqual(result.status, 'done', result.error);
  assert.deepStrictEqual([...new Set(snapshots.map(item => item.content))], [''], 'no snapshot may flash image narration in the body');
  assert.strictEqual(result.agentTextRevision, 0, 'tool selection must not retract an earlier answer');
  assert.ok(snapshots.some(item => item.progress === prefix && !item.runningImage));
  assert.ok(snapshots.some(item => item.progress === plan && item.runningImage));
  assert.strictEqual(result.agentTrace.progressText, plan);
}

async function testRunAgentJobAppliesTextResetBeforeReplacementAnswer() {
  const request = makeRequest({
    capabilities: { webSearch: false, images: false, mcp: { enabled: false } },
  });
  const job = createAgentJob('agentjob-reset000001', {
    request,
    baseUrl: 'https://api.example.com/v1',
    apiKey: '',
  });
  const liveContents = [];
  const result = await runAgentJob(job, {
    notifyJob: notified => {
      liveContents.push(notified.data?.choices?.[0]?.message?.content || '');
    },
    createDriver: () => ({}),
    createRuntime: () => ({
      listTools: () => ({ functionTools: [], providerTools: [] }),
      execute: async () => assert.fail('no tools should run'),
    }),
    runKernel: async ({ onEvent }) => {
      onEvent({ type: 'text_delta', delta: 'provisional' });
      onEvent({ type: 'text_reset' });
      onEvent({ type: 'text_delta', delta: 'final answer' });
      return {
        status: 'done',
        text: 'final answer',
        reasoning: '',
        trace: { schema_version: 'agent_trace.v1', status: 'ready', title: 'done', steps: [], updatedAt: Date.now() },
        rounds: 1,
        toolCalls: 0,
      };
    },
  });

  const provisionalIndex = liveContents.indexOf('provisional');
  const resetIndex = liveContents.findIndex((content, index) => index > provisionalIndex && content === '');
  const finalIndex = liveContents.findIndex((content, index) => index > resetIndex && content === 'final answer');
  assert.ok(provisionalIndex >= 0, 'provisional text must reach the live job');
  assert.ok(resetIndex > provisionalIndex, 'text_reset must visibly clear provisional text');
  assert.ok(finalIndex > resetIndex, 'the replacement answer must stream after the reset');
  assert.strictEqual(result.data.choices[0].message.content, 'final answer');
  assert.strictEqual(result.agentTextRevision, 1);
  assert.strictEqual(publicJob(result).agentTextRevision, 1, 'the reset revision must survive public job serialization');
}

async function testRunAgentJobKeepsToolNarrationInTraceAndNeverClearsBody() {
  const request = makeRequest({
    capabilities: { webSearch: false, images: false, mcp: { enabled: true } },
  });
  const job = createAgentJob('agentjob-select-narration', {
    request,
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-secret',
  });
  const snapshots = [];
  const narration = '我来查这几张单子的创建人。';
  const finalAnswer = '创建人是张三。';
  const understandStep = {
    id: 'stage-understand',
    stage: 'understand',
    status: 'completed',
    summary: '已完成理解',
  };
  const selectTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在处理你的请求',
    updatedAt: Date.now(),
    progressText: narration,
    steps: [
      understandStep,
      {
        id: 'tool-select',
        stage: 'select_capability',
        status: 'running',
        capability: 'mcp',
        label: '选择 MCP 服务',
        summary: '正在选择 MCP 服务',
      },
    ],
  };
  const executeTrace = {
    ...selectTrace,
    updatedAt: Date.now() + 1,
    steps: [
      understandStep,
      { ...selectTrace.steps[1], status: 'completed', summary: '已选择 MCP 服务' },
      {
        id: 'tool-query',
        stage: 'execute_capability',
        status: 'running',
        capability: 'mcp',
        label: '查询订单',
        serverName: '订单服务',
        toolName: 'query',
        summary: '正在调用能力：查询订单',
      },
    ],
  };
  const readyTrace = {
    ...executeTrace,
    status: 'ready',
    updatedAt: Date.now() + 2,
    steps: executeTrace.steps.map(step => ({ ...step, status: 'completed' })),
  };

  await runAgentJob(job, {
    notifyJob: notified => {
      snapshots.push({
        content: notified.data?.choices?.[0]?.message?.content || '',
        progressText: notified.agentTrace?.progressText || '',
        runningStages: (notified.agentTrace?.steps || [])
          .filter(step => step?.status === 'running'
            && ['select_capability', 'execute_capability'].includes(step?.stage))
          .map(step => step.stage),
      });
    },
    createDriver: () => ({}),
    createRuntime: () => ({
      listTools: () => ({ functionTools: [], providerTools: [] }),
      execute: async () => ({ content: 'ok' }),
    }),
    runKernel: async ({ onEvent, onTrace }) => {
      onTrace({ ...selectTrace, progressText: narration });
      onTrace({
        ...selectTrace,
        steps: selectTrace.steps.map(step => ({ ...step, status: 'completed' })),
      });
      onTrace(executeTrace);
      onTrace({
        ...executeTrace,
        steps: executeTrace.steps.map(step => ({ ...step, status: 'completed' })),
      });
      onEvent({ type: 'text_delta', delta: '创建人' });
      onEvent({ type: 'text_delta', delta: '是张三。' });
      return {
        status: 'done',
        text: finalAnswer,
        reasoning: '',
        trace: readyTrace,
        rounds: 3,
        toolCalls: 2,
      };
    },
  });

  assert.ok(
    snapshots.some(item => item.runningStages.includes('select_capability') && item.content === '' && item.progressText.includes(narration)),
    'MCP server selection must show narration in the execution card without writing the message body',
  );
  assert.ok(
    snapshots.some(item => item.runningStages.includes('execute_capability') && item.content === '' && item.progressText.includes(narration)),
    'MCP execution must keep narration in the execution card',
  );
  assert.ok(
    snapshots.every(item => !item.runningStages.length || item.content === ''),
    'running tool progress must never share the message body with narration',
  );
  assert.ok(
    snapshots.every(item => !item.content.includes(narration)),
    'tool-round narration must never enter the message body',
  );
  assert.ok(
    snapshots.some(item => item.content === '创建人'),
    'final answer must stream into the message body incrementally',
  );
  assert.ok(
    snapshots.some(item => item.content === finalAnswer),
    'final answer streaming must reach the complete text',
  );
  assert.strictEqual(job.data.choices[0].message.content, finalAnswer);
  assert.strictEqual(job.agentTrace.progressText, narration);
}
async function testRunAgentJobDeliversNonStreamingResponseAsOneCompleteUpdate() {
  const request = makeRequest({
    capabilities: { webSearch: false, images: false, mcp: { enabled: false } },
  });
  const job = createAgentJob('agentjob-nonstream001', {
    request,
    baseUrl: 'https://api.example.com/v1',
    apiKey: '',
    extraHeaders: {},
  });
  const liveContents = [];
  const result = await runAgentJob(job, {
    notifyJob: notified => {
      liveContents.push(notified.data?.choices?.[0]?.message?.content || '');
    },
    createDriver: () => fakeDriver(async () => ({
      text: '完整非流式回答',
      functionCalls: [],
      streamedText: false,
    })),
    createRuntime: () => ({
      listTools: () => ({ functionTools: [], providerTools: [] }),
      async execute() { throw new Error('unused'); },
    }),
  });

  assert.strictEqual(result.status, 'done');
  assert.strictEqual(result.data.choices[0].message.content, '完整非流式回答');
  const nonEmpty = liveContents.filter(Boolean);
  assert.ok(nonEmpty.length >= 1, 'non-streaming text must still reach the live job');
  assert.ok(
    nonEmpty.every(content => content === '完整非流式回答'),
    'non-streaming text must not be split into synthetic partial updates',
  );
}

async function testRunAgentJobSanitizesErrorsAndMarksCancellation() {
  const request = makeRequest();
  const failedJob = createAgentJob('agentjob-fail00001', { request, baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret-key-1234567890', extraHeaders: {} });
  await runAgentJob(failedJob, {
    createDriver: () => ({ createSession() { return { async runTurn() { throw new Error('https://internal.example/v1 Authorization: Bearer secret-header-value sk-secret-key-1234567890'); }, close() {} }; } }),
    createRuntime: () => ({ listTools: () => ({ functionTools: [], providerTools: [] }), async execute() { throw new Error('unused'); } }),
  });
  assert.strictEqual(failedJob.status, 'error');
  assert.strictEqual(failedJob.agentTrace.status, 'failed');
  assert.ok(!failedJob.error.includes('https://'));
  assert.ok(!failedJob.error.includes('sk-secret'));
  assert.ok(!failedJob.error.includes('secret-header-value'));

  const cancelledJob = createAgentJob('agentjob-cancel0001', { request, baseUrl: 'https://api.example.com/v1', apiKey: '', extraHeaders: {} });
  await runAgentJob(cancelledJob, {
    createDriver: () => ({
      createSession() {
        return {
          async runTurn() {
            const error = new Error('用户停止');
            error.name = 'AbortError';
            error.code = 'JOB_STOPPED';
            error.cancelled = true;
            throw error;
          },
          close() {},
        };
      },
    }),
    createRuntime: () => ({ listTools: () => ({ functionTools: [], providerTools: [] }), async execute() { throw new Error('unused'); } }),
  });
  assert.strictEqual(cancelledJob.status, 'error');
  assert.strictEqual(cancelledJob.agentTrace.status, 'cancelled');
}

function testPublicAgentErrorMapsProtocolFailuresToPlainCopy() {
  const cases = [
    ['AGENT_TOOL_NOT_FOUND', '模型请求了不可用的能力，已停止执行。', contract.AGENT_ERROR_MESSAGES.unavailableCapability],
    ['AGENT_INVALID_TOOL_ARGUMENTS', '模型生成的工具参数无效，请重试。', 'AI 没理解这条请求，请重试；如果还无法理解，请切换更强模型。'],
    ['AGENT_MODEL_OUTPUT_INVALID', '模型返回了无法解析的响应，请重试。', 'AI 返回的内容无法理解，请重试；如果反复失败，请切换模型。'],
    ['PLUGIN_SERVER_SELECTION_INVALID', '模型选择了不可用的 MCP 服务，已停止执行。', 'AI 请求了当前不可用的功能，请重试；如果反复失败，请检查插件配置或切换更强模型。'],
    ['PLUGIN_TOOL_NOT_AUTHORIZED', '模型请求了不可用的 MCP 工具，已停止执行。', 'AI 请求了当前不可用的功能，请重试；如果反复失败，请检查插件配置或切换更强模型。'],
    ['AGENT_REPEATED_TOOL_CALL', '模型重复调用同一个工具，已停止执行。', contract.AGENT_ERROR_MESSAGES.repeatedToolCall],
    ['AGENT_TOOL_NO_PROGRESS', 'AI stalled without executing tools.', contract.AGENT_ERROR_MESSAGES.noProgress],
    ['CONTEXT_REQUIRED_CONTENT_TOO_LARGE', '模型上下文溢出', '本轮上下文超出模型窗口，已停止发送。请缩短问题、减少附件或减少历史上下文后重试。'],
  ];
  for (const [code, rawMessage, expected] of cases) {
    const error = new Error(rawMessage);
    error.code = code;
    const copy = publicAgentError(error);
    assert.strictEqual(copy, expected, code + ' must use plain public copy');
    assert.ok(!/模型(?:返回|生成|请求|选择)/.test(copy), code + ' must not expose internal model diagnostics');
  }
  const configError = new Error('internal detail');
  configError.code = 'PLUGIN_CLIENT_TOKEN_REQUIRED';
  configError.userMessage = '请先在插件面板为「工单」设置用户 Token，再重试。';
  assert.strictEqual(publicAgentError(configError), '请先在插件面板为该 MCP 设置用户 Token，再重试。');

  const unknownError = new Error('internal secret detail that must not leak');
  unknownError.code = 'UNKNOWN_INTERNAL_FAILURE';
  assert.strictEqual(publicAgentError(unknownError), '任务失败，请稍后重试。');
}

async function testAgentArtifactClaimIsSingleUseAndReleasesBufferOnAbort() {
  const agentJobs = new Map();
  const owner = makeTestPrincipal();
  const job = createAgentJob('agentjob-artifact02', {
    request: makeRequest(),
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    extraHeaders: {},
  });
  const metadata = { id: 'art_abort', filename: 'abort.png', mime: 'image/png', kind: 'image', width: 1, height: 1, byteLength: 4 };
  job.pendingArtifacts.set('art_abort', {
    metadata,
    buffer: Buffer.from([1, 2, 3, 4]),
    claimed: false,
    expiryTimer: null,
    transferTimer: null,
  });
  bindJobOwner(job, owner);
  agentJobs.set(job.id, job);
  const handlers = createAgentJobHandlers({ agentJobs, runJobImpl: async item => item });

  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.body = null;
  res.writeHead = function writeHead(status, headers = {}) { this.statusCode = status; this.headers = headers; };
  res.end = function end(body = '') { this.body = body; };

  handlers.getAgentArtifact({ url: `/api/agent-jobs/${job.id}/artifacts/art_abort`, authPrincipal: owner }, res);
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(res.body, Buffer.from([1, 2, 3, 4]));
  const claimed = job.pendingArtifacts.get('art_abort');
  assert.ok(claimed?.claimed === true, 'the artifact must be claimed before response flush');
  assert.strictEqual(claimed.buffer, null, 'the buffer must leave the Map before the socket finishes flushing');

  const duplicate = createMockResponse();
  handlers.getAgentArtifact({ url: `/api/agent-jobs/${job.id}/artifacts/art_abort`, authPrincipal: owner }, duplicate);
  assert.strictEqual(duplicate.statusCode, 404, 'a claimed one-shot artifact must not be served concurrently');

  res.emit('close');
  assert.strictEqual(job.pendingArtifacts.has('art_abort'), false, 'an aborted response must release the pending entry');
  assert.strictEqual(job.artifactDeliveryError, undefined, 'artifact transfer state must stay scoped to the pending lease');
}

async function testAgentArtifactTransferTimeoutReleasesLease() {
  const agentJobs = new Map();
  const owner = makeTestPrincipal();
  const job = createAgentJob('agentjob-artifact03', {
    request: makeRequest(),
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    extraHeaders: {},
  });
  job.pendingArtifacts.set('art_timeout', {
    metadata: { id: 'art_timeout', filename: 'timeout.png', mime: 'image/png', kind: 'image', width: 1, height: 1, byteLength: 4 },
    buffer: Buffer.from([1, 2, 3, 4]),
    claimed: false,
    expiryTimer: null,
    transferTimer: null,
  });
  bindJobOwner(job, owner);
  agentJobs.set(job.id, job);
  const handlers = createAgentJobHandlers({ agentJobs, imageDeliveryTimeoutMs: 10, runJobImpl: async item => item });

  let destroyed = false;
  const res = new EventEmitter();
  res.writeHead = function writeHead(status, headers = {}) { this.statusCode = status; this.headers = headers; };
  res.end = function end() {};
  res.destroy = function destroy() { destroyed = true; };

  handlers.getAgentArtifact({ url: `/api/agent-jobs/${job.id}/artifacts/art_timeout`, authPrincipal: owner }, res);
  assert.strictEqual(job.pendingArtifacts.has('art_timeout'), true);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.strictEqual(job.pendingArtifacts.has('art_timeout'), false, 'a stalled transfer must release its one-shot lease');
  assert.strictEqual(destroyed, true, 'a stalled response must be destroyed after the transfer timeout');
}

async function testAgentJobHandlersCreateReuseValidateAndIsolateOwners() {
  const agentJobs = new Map();
  const runs = [];
  let runOptions = null;
  const handlers = createAgentJobHandlers({
    agentJobs,
    agentMaxToolCalls: 96,
    agentMaxToolActions: 128,
    runJobImpl: async (job, options) => {
      runOptions = options;
      runs.push(job.id);
      job.status = 'done';
      job.updatedAt = Date.now();
      return job;
    },
  });
  const owner = makeTestPrincipal();
  const foreign = makeTestPrincipal();
  const body = {
    jobId: 'agentjob-handler0001',
    submissionId: 'submit-handler',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    headers: { 'X-Test': '1' },
    request: makeRequest(),
  };

  let res = createMockResponse();
  await handlers.startAgentJob(jsonBodyRequest('/api/agent-jobs', body, owner), res);
  assert.strictEqual(res.statusCode, 202);
  let payload = parseResponseJson(res);
  assert.strictEqual(payload.id, body.jobId);
  assert.strictEqual(payload.status, 'running');
  assert.ok(payload.agentTrace);
  assert.ok(!Object.prototype.hasOwnProperty.call(payload, 'request'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepStrictEqual(runs, [body.jobId]);
  assert.strictEqual(runOptions.agentMaxToolCalls, 96, 'agentMaxToolCalls must reach the runner');
  assert.strictEqual(runOptions.agentMaxToolActions, 128, 'agentMaxToolActions must reach the runner');
  const stored = agentJobs.get(body.jobId);
  assert.strictEqual(stored.submissionId, 'submit-handler');
  assert.strictEqual(stored.targetUrl, 'https://api.example.com/v1/responses');
  assert.strictEqual(stored.extraHeaders['X-Test'], '1');
  assert.ok(findOwnedJob(agentJobs, body.jobId, owner));

  res = createMockResponse();
  await handlers.startAgentJob(jsonBodyRequest('/api/agent-jobs', body, owner), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(parseResponseJson(res).id, body.jobId);

  res = createMockResponse();
  await handlers.startAgentJob(jsonBodyRequest('/api/agent-jobs', body, foreign), res);
  assert.strictEqual(res.statusCode, 409);
  assert.strictEqual(parseResponseJson(res).error.code, 'JOB_ID_CONFLICT');

  res = createMockResponse();
  await handlers.startAgentJob(jsonBodyRequest('/api/agent-jobs', { ...body, jobId: 'agentjob-invalid001', request: { schema_version: 'bad' } }, owner), res);
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(parseResponseJson(res).error.code, 'AGENT_RUN_INVALID');

  res = createMockResponse();
  await handlers.startAgentJob(jsonBodyRequest('/api/agent-jobs', { ...body, jobId: 'agentjob-invalid002', baseUrl: 'not-a-url' }, owner), res);
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(parseResponseJson(res).error.code, 'INVALID_BASE_URL');
}

async function testAgentJobRejectsMalformedMcpClientTokensBeforeCreatingJobs() {
  const base = {
    schema_version: 'agent_run.v1',
    model: { chat: 'gpt-test' },
    messages: [{ role: 'user', content: '测试请求' }],
    resources: [],
    mode: 'auto',
    capabilities: {
      webSearch: true,
      images: true,
      mcp: {
        enabled: true,
        allowedToolIds: ['pmo:query'],
        clientTokens: { 'mcp-pmo': 'Bearer user-secret-token' },
      },
    },
    options: { reasoningEnabled: false },
  };

  const normalized = contract.assertAgentRunRequest(base);
  assert.deepStrictEqual(normalized.capabilities.mcp.clientTokens, { 'mcp-pmo': 'user-secret-token' });

  const blank = contract.assertAgentRunRequest({
    ...base,
    capabilities: {
      ...base.capabilities,
      mcp: { ...base.capabilities.mcp, clientTokens: { 'mcp-pmo': '   ' } },
    },
  });
  assert.deepStrictEqual(blank.capabilities.mcp.clientTokens, {},
    'blank user token must stay missing so client-first can use server fallback');

  for (const clientTokens of [
    { 'mcp-pmo': 'Bearer invalid token' },
    { 'mcp-pmo': 'Bearer' },
    ['bad'],
  ]) {
    const invalidRequest = {
      ...base,
      capabilities: {
        ...base.capabilities,
        mcp: { ...base.capabilities.mcp, clientTokens },
      },
    };
    assert.strictEqual(contract.normalizeAgentRunRequest(invalidRequest), null,
      'explicit invalid client tokens must fail the Agent contract');
    const agentJobs = new Map();
    const handlers = createAgentJobHandlers({ agentJobs, runJobImpl: async job => job });
    const res = createMockResponse();
    await handlers.startAgentJob(jsonBodyRequest('/api/agent-jobs', {
      jobId: 'agentjob-invalid-token001',
      baseUrl: 'https://api.example.com/v1',
      request: invalidRequest,
    }, makeTestPrincipal()), res);
    assert.strictEqual(res.statusCode, 400, 'invalid client token must return 400 before creating a job');
    assert.strictEqual(parseResponseJson(res).error.code, 'AGENT_RUN_INVALID');
    assert.strictEqual(agentJobs.size, 0, 'invalid client token must fail closed instead of falling back to server auth');
  }
}

async function testAgentJobHandlersReturnArtifactsOnlyToOwner() {
  const agentJobs = new Map();
  const owner = makeTestPrincipal();
  const foreign = makeTestPrincipal();
  const job = createAgentJob('agentjob-artifact01', { request: makeRequest(), baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', extraHeaders: {} });
  const metadata = { id: 'art_img_1', filename: '结果.png', mime: 'image/png', kind: 'image', width: 1, height: 1, byteLength: 4 };
  const pendingArtifact = () => ({
    metadata,
    buffer: Buffer.from([1, 2, 3, 4]),
    claimed: false,
    expiryTimer: null,
    transferTimer: null,
  });
  job.pendingArtifacts.set('art_img_1', pendingArtifact());
  bindJobOwner(job, owner);
  agentJobs.set(job.id, job);
  const handlers = createAgentJobHandlers({ agentJobs, runJobImpl: async item => item });

  let res = createMockResponse();
  handlers.getAgentArtifact({ url: `/api/agent-jobs/${job.id}/artifacts/art_img_1`, authPrincipal: owner }, res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.headers['Content-Type'], 'image/png');
  assert.strictEqual(res.headers['Cache-Control'], 'private, no-store');
  assert.deepStrictEqual(res.body, Buffer.from([1, 2, 3, 4]));
  assert.strictEqual(job.pendingArtifacts.size, 0, 'delivered image buffers must be released immediately');

  res = createMockResponse();
  handlers.getAgentArtifact({ url: `/api/agent-jobs/${job.id}/artifacts/art_img_1`, authPrincipal: owner }, res);
  assert.strictEqual(res.statusCode, 404, 'single-use live artifacts must not be served twice');

  job.pendingArtifacts.set('art_img_1', pendingArtifact());
  res = createMockResponse();
  handlers.getAgentArtifact({ url: `/api/agent-jobs/${job.id}/artifacts/art_img_1`, authPrincipal: owner }, res);
  assert.strictEqual(res.statusCode, 200);

  job.pendingArtifacts.set('art_img_1', pendingArtifact());
  job.status = 'error';
  res = createMockResponse();
  handlers.getAgentArtifact({ url: `/api/agent-jobs/${job.id}/artifacts/art_img_1`, authPrincipal: owner }, res);
  assert.strictEqual(res.statusCode, 404, 'failed jobs must not serve partially generated artifacts');

  job.status = 'running';
  res = createMockResponse();
  handlers.getAgentArtifact({ url: `/api/agent-jobs/${job.id}/artifacts/art_img_1`, authPrincipal: foreign }, res);
  assert.strictEqual(res.statusCode, 404);

  const originalMime = job.pendingArtifacts.get('art_img_1').metadata.mime;
  job.pendingArtifacts.get('art_img_1').metadata.mime = '';
  res = createMockResponse();
  handlers.getAgentArtifact({ url: `/api/agent-jobs/${job.id}/artifacts/art_img_1`, authPrincipal: owner }, res);
  assert.strictEqual(res.statusCode, 404, 'artifacts with missing MIME must fail closed instead of being served as octet-stream');
  job.pendingArtifacts.get('art_img_1').metadata.mime = originalMime;

  res = createMockResponse();
  handlers.getAgentArtifact({ url: `/api/agent-jobs/${job.id}/artifacts/missing`, authPrincipal: owner }, res);
  assert.strictEqual(res.statusCode, 404);

  job.status = 'done';
  res = createMockResponse();
  handlers.getAgentArtifact({ url: `/api/agent-jobs/${job.id}/artifacts/art_img_1`, authPrincipal: owner }, res);
  assert.strictEqual(res.statusCode, 200, 'completed jobs must still allow the page to claim a pending artifact');
  assert.deepStrictEqual(res.body, Buffer.from([1, 2, 3, 4]));
  assert.strictEqual(job.pendingArtifacts.size, 0, 'claiming after completion must release the one-shot buffer');

  res = createMockResponse();
  handlers.getAgentJob({ url: `/api/agent-jobs/${job.id}`, authPrincipal: owner }, res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(parseResponseJson(res).id, job.id);

  res = createMockResponse();
  handlers.getAgentJob({ url: `/api/agent-jobs/${job.id}`, authPrincipal: foreign }, res);
  assert.strictEqual(res.statusCode, 404);
}

async function testAgentJobHandlersForwardCrossInstanceResourceAndAbort() {
  const owner = makeTestPrincipal();
  const image = {
    id: 'img_current_1',
    type: 'image',
    name: 'current.png',
    mime: 'image/png',
    source: 'current',
    deferred: true,
    bytes: 4,
  };
  const runnerJob = createAgentJob('agentjob-cross00001', {
    request: makeRequest({ resources: [image] }),
    baseUrl: 'https://api.example.com/v1',
    apiKey: '',
    extraHeaders: {},
  });
  bindJobOwner(runnerJob, owner);
  runnerJob.runnerInstanceId = 'instance-a';
  const runnerHandlers = createAgentJobHandlers({
    agentJobs: new Map([[runnerJob.id, runnerJob]]),
    runJobImpl: async job => job,
  });
  const broker = createAgentResourceBroker(runnerJob, { timeoutMs: 500 });
  const pendingLoad = broker.load([image.id]);
  const resourceRequest = runnerJob.resourceRequest;
  assert.ok(resourceRequest, 'the runner broker must publish a pending resource request');
  let forwardedRunner = '';
  let startedRunnerJobs = 0;
  const gatewayHandlers = createAgentJobHandlers({
    agentJobs: new Map(),
    loadJob: async (kind, id) => (
      kind === 'agent' && id === runnerJob.id ? detachedAgentJobSnapshot(runnerJob) : null
    ),
    forwardCommand: async (runner, name, payload) => {
      forwardedRunner = runner;
      return runnerHandlers.handleRunnerCommand(name, payload);
    },
    runJobImpl: async job => {
      startedRunnerJobs += 1;
      return job;
    },
  });

  const duplicateStart = createMockResponse();
  await gatewayHandlers.startAgentJob(jsonBodyRequest('/api/agent-jobs', {
    jobId: runnerJob.id,
    baseUrl: runnerJob.baseUrl,
    request: runnerJob.request,
  }, owner), duplicateStart);
  assert.strictEqual(duplicateStart.statusCode, 200);
  assert.strictEqual(startedRunnerJobs, 0, 'an idempotent create routed to another instance must reuse the persisted job');

  const res = createMockResponse();
  await gatewayHandlers.submitAgentResources(jsonBodyRequest(`/api/agent-jobs/${runnerJob.id}/resources`, {
    requestId: resourceRequest.id,
    resources: [{
      id: image.id,
      data: 'data:image/png;base64,AQIDBA==',
      mime: 'image/png',
      width: 1,
      height: 1,
    }],
  }, owner), res);
  assert.strictEqual(res.statusCode, 200, String(res.body));
  assert.deepStrictEqual(parseResponseJson(res), {
    accepted: true,
    requestId: resourceRequest.id,
    remainingCount: 0,
  });
  await pendingLoad;
  assert.strictEqual(forwardedRunner, 'instance-a');
  assert.strictEqual(runnerJob.resources[0].data, 'data:image/png;base64,AQIDBA==',
    'resource bytes accepted through another instance must hydrate the runner job in place');

  const aborted = await gatewayHandlers.abortAgentJob(new Map(), runnerJob.id, owner);
  assert.strictEqual(aborted.status, 'error');
  assert.strictEqual(aborted.error, '任务已停止');
  assert.strictEqual(jobCancellationSignal(runnerJob).aborted, true,
    'a stop request handled by another instance must cancel the real runner signal');
  releaseAgentResourceBroker(runnerJob);
}

async function testAgentJobHandlersClaimCrossInstanceArtifactOnlyForOwner() {
  const owner = makeTestPrincipal();
  const foreign = makeTestPrincipal();
  const runnerJob = createAgentJob('agentjob-cross-art01', {
    request: makeRequest(),
    baseUrl: 'https://api.example.com/v1',
    apiKey: '',
    extraHeaders: {},
  });
  bindJobOwner(runnerJob, owner);
  runnerJob.runnerInstanceId = 'instance-a';
  const metadata = {
    id: 'art_img_cross',
    filename: '结果.png',
    mime: 'image/png',
    kind: 'image',
    width: 1,
    height: 1,
    byteLength: 4,
  };
  runnerJob.pendingArtifacts.set(metadata.id, {
    metadata,
    buffer: Buffer.from([1, 2, 3, 4]),
    claimed: false,
    expiryTimer: null,
    transferTimer: null,
  });
  const runnerHandlers = createAgentJobHandlers({
    agentJobs: new Map([[runnerJob.id, runnerJob]]),
    runJobImpl: async job => job,
  });
  const forwarded = [];
  const gatewayHandlers = createAgentJobHandlers({
    agentJobs: new Map(),
    loadJob: async (kind, id) => (
      kind === 'agent' && id === runnerJob.id ? detachedAgentJobSnapshot(runnerJob) : null
    ),
    forwardCommand: async (runner, name, payload) => {
      forwarded.push([runner, name]);
      return runnerHandlers.handleRunnerCommand(name, payload);
    },
    runJobImpl: async job => job,
  });

  let res = createMockResponse();
  await gatewayHandlers.getAgentArtifact({
    url: `/api/agent-jobs/${runnerJob.id}/artifacts/${metadata.id}`,
    authPrincipal: foreign,
  }, res);
  assert.strictEqual(res.statusCode, 404);
  assert.strictEqual(forwarded.length, 0, 'foreign artifact reads must fail before forwarding to the runner');

  res = createMockResponse();
  await gatewayHandlers.getAgentArtifact({
    url: `/api/agent-jobs/${runnerJob.id}/artifacts/${metadata.id}`,
    authPrincipal: owner,
  }, res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.headers['Content-Type'], 'image/png');
  assert.deepStrictEqual(res.body, Buffer.from([1, 2, 3, 4]));
  assert.deepStrictEqual(forwarded, [['instance-a', 'agent.claimArtifact']]);
  assert.strictEqual(runnerJob.pendingArtifacts.size, 0, 'a remote claim must consume the runner-side one-shot buffer');

  res = createMockResponse();
  await gatewayHandlers.getAgentArtifact({
    url: `/api/agent-jobs/${runnerJob.id}/artifacts/${metadata.id}`,
    authPrincipal: owner,
  }, res);
  assert.strictEqual(res.statusCode, 404);
}

async function testAgentJobRoutesDispatchArtifactBeforeGenericJobRead() {
  const calls = [];
  const routes = createJobRoutes({
    sendJson,
    sendMethodNotAllowed,
    imageJobs: new Map(),
    chatJobs: new Map(),
    agentJobs: new Map(),
    imageBatchJobs: new Map(),
    abortJob(store, id) { calls.push(['abortJob', id]); return store.get(id) || null; },
    disposeJob(store, id) { calls.push(['disposeJob', id]); return store.get(id) || null; },
    publicJob(job) { return { id: job.id, status: job.status }; },
    subscribeJob(req, res) { calls.push(['subscribeJob', req.url]); sendJson(res, 200, { subscribed: true }); },
    startImageJob() { throw new Error('unused'); },
    getImageJob() { throw new Error('unused'); },
    startChatJob() { throw new Error('unused'); },
    getChatJob() { throw new Error('unused'); },
    startAgentJob(req, res) { calls.push(['startAgentJob', req.url]); sendJson(res, 200, { started: 'agent' }); },
    getAgentJob(req, res) { calls.push(['getAgentJob', req.url]); sendJson(res, 200, { got: 'agent' }); },
    getAgentArtifact(req, res) { calls.push(['getAgentArtifact', req.url]); sendJson(res, 200, { artifact: true }); },
    startImageBatchJob() { throw new Error('unused'); },
    getImageBatchJob() { throw new Error('unused'); },
    publicImageBatchJob(job) { return job; },
    subscribeImageBatchJob() { throw new Error('unused'); },
    abortImageBatchJob() { return null; },
    disposeImageBatchJob() { return null; },
  });
  let res = createMockResponse();
  await routes.routeAgentJobs({ method: 'POST', url: '/api/agent-jobs' }, res);
  assert.deepStrictEqual(parseResponseJson(res), { started: 'agent' });
  res = createMockResponse();
  await routes.routeAgentJobs({ method: 'GET', url: '/api/agent-jobs/a/artifacts/art_img_1' }, res);
  assert.deepStrictEqual(parseResponseJson(res), { artifact: true });
  res = createMockResponse();
  await routes.routeAgentJobs({ method: 'GET', url: '/api/agent-jobs/a/events' }, res);
  assert.deepStrictEqual(parseResponseJson(res), { subscribed: true });
  assert.deepStrictEqual(calls.map(item => item[0]), ['startAgentJob', 'getAgentArtifact', 'subscribeJob']);
}

function testAgentContractAcceptsDedicatedAgentModelAndRejectsMissingModels() {
  const base = makeRequest();
  const dedicated = contract.normalizeAgentRunRequest({
    ...base,
    model: { chat: 'chat-fallback', agent: 'agent-main' },
  });
  assert.deepStrictEqual(dedicated.model, { chat: 'chat-fallback', agent: 'agent-main' });

  const agentOnly = contract.normalizeAgentRunRequest({
    ...base,
    model: { agent: 'agent-only' },
  });
  assert.deepStrictEqual(agentOnly.model, { agent: 'agent-only' });

  const missing = contract.normalizeAgentRunRequest({
    ...base,
    model: { image: 'image-only' },
  });
  assert.strictEqual(missing, null, 'Agent requests need model.agent or model.chat');
}

function testPublicJobNormalizesAgentTraceAndDropsUnknownFields() {
  const snapshot = publicJob({
    id: 'agentjob-public0001',
    status: 'running',
    createdAt: 1,
    updatedAt: 2,
    request: { secret: 'raw' },
    resources: [{ data: 'base64-secret' }],
    apiKey: 'sk-secret',
    data: { choices: [{ message: { content: 'hi', reasoning_content: '' } }] },
    agentTrace: {
      schema_version: 'agent_trace.v1',
      status: 'running',
      title: '正在处理',
      steps: [{ id: 'step-1', stage: 'execute_capability', status: 'running', summary: '正在调用能力', capability: 'mcp', label: '查询工单', serverName: 'AuthineX 工单', toolName: 'query', arguments: '{"secret":"do-not-expose"}', result: 'raw result' }],
    },
  });
  assert.deepStrictEqual(snapshot.agentTrace.steps[0], { id: 'step-1', stage: 'execute_capability', status: 'running', summary: '正在调用能力', capability: 'mcp', label: '查询工单', serverName: 'AuthineX 工单', toolName: 'query' });
  const text = JSON.stringify(snapshot);
  assert.ok(!text.includes('raw result'));
  assert.ok(!text.includes('do-not-expose'));
  assert.ok(!text.includes('sk-secret'));
  assert.ok(!text.includes('base64-secret'));
}


function testAgentJobIdValidationAcceptsDisplayIdsAndRejectsInvalid() {
  const generated = makeAgentJobId();
  assert.match(generated, /^agentjob-[a-z0-9][a-z0-9-]{0,86}$/);
  assert.strictEqual(makeAgentJobId('agentjob-display'), 'agentjob-display');
  assert.strictEqual(makeAgentJobId('agentjob-a'), 'agentjob-a');
  for (const invalid of ['', '   ', 'bad-1', 'agentjob-', 'agentjob--x', 'agentjob-' + 'a'.repeat(88), 123, {}]) {
    assert.throws(
      () => makeAgentJobId(invalid),
      error => error.code === 'INVALID_JOB_ID' && error.statusCode === 400,
      'must reject invalid job id ' + JSON.stringify(invalid),
    );
  }
}

async function testRunAgentJobDropsPartialArtifactsOnFailure() {
  const request = makeRequest();
  for (const scenario of [
    { id: 'agentjob-timeout0001', code: 'AGENT_RUN_TIMEOUT', statusCode: 504, expectedTrace: 'failed' },
    { id: 'agentjob-cancel00001', code: 'JOB_STOPPED', statusCode: 499, cancelled: true, expectedTrace: 'cancelled' },
  ]) {
    const job = createAgentJob(scenario.id, { request, baseUrl: 'https://api.example.com/v1', apiKey: '', extraHeaders: {} });
    await runAgentJob(job, {
      createDriver: () => ({ createSession() { return { async runTurn() { throw new Error('unused'); }, close() {} }; } }),
      createRuntime: ({ artifacts }) => {
        artifacts.push({
          id: 'art_partial',
          filename: 'partial.png',
          mime: 'image/png',
          kind: 'image',
          width: 1,
          height: 1,
          byteLength: 4,
          buffer: Buffer.from([1, 2, 3, 4]),
        });
        return {
          listTools: () => ({ functionTools: [], providerTools: [] }),
          async execute() { throw new Error('unused'); },
        };
      },
      runKernel: async () => {
        const error = new Error('simulated failure');
        error.code = scenario.code;
        error.statusCode = scenario.statusCode;
        if (scenario.cancelled) {
          error.name = 'AbortError';
          error.cancelled = true;
        }
        throw error;
      },
    });
    assert.strictEqual(job.status, 'error');
    assert.strictEqual(job.agentTrace.status, scenario.expectedTrace);
    assert.ok(
      !job.data || !Object.prototype.hasOwnProperty.call(job.data, 'artifacts'),
      'failed or cancelled jobs must not expose partial artifacts',
    );
    if (scenario.code === 'AGENT_RUN_TIMEOUT') {
      assert.strictEqual(job.error, '任务运行时间过长，已停止。请缩小问题范围后重试。');
    }
  }

  let capturedLimits = null;
  const doneJob = createAgentJob('agentjob-done000001', { request, baseUrl: 'https://api.example.com/v1', apiKey: '', extraHeaders: {} });
  await runAgentJob(doneJob, {
    agentRunTimeoutMs: 123456,
    agentMaxToolCalls: 96,
    agentMaxToolActions: 128,
    createDriver: () => ({ createSession() { return { async runTurn() {}, close() {} }; } }),
    createRuntime: ({ artifacts }) => {
      artifacts.push({
        id: 'art_done',
        filename: 'done.png',
        mime: 'image/png',
        kind: 'image',
        width: 1,
        height: 1,
        byteLength: 4,
        buffer: Buffer.from([1, 2, 3, 4]),
      });
      return {
        listTools: () => ({ functionTools: [], providerTools: [] }),
        async execute() { throw new Error('unused'); },
      };
    },
    runKernel: async ({ limits }) => {
      capturedLimits = limits;
      return {
        status: 'done',
        text: '完成',
        reasoning: '',
        trace: { schema_version: 'agent_trace.v1', status: 'ready', title: '完成', steps: [], updatedAt: Date.now() },
        rounds: 1,
        toolCalls: 0,
      };
    },
  });
  assert.strictEqual(doneJob.status, 'done');
  assert.strictEqual(capturedLimits.runTimeoutMs, 123456, 'agentRunTimeoutMs must reach the kernel run limit');
  assert.strictEqual(capturedLimits.maxToolCalls, 96, 'agentMaxToolCalls must reach the kernel limit');
  assert.strictEqual(capturedLimits.maxToolActions, 128, 'agentMaxToolActions must reach the kernel limit');
  assert.deepStrictEqual(doneJob.data.artifacts.map(item => item.id), ['art_done']);
  assert.strictEqual(doneJob.pendingArtifacts.size, 0, 'completed jobs must not retain pending image buffers');
  assert.ok(doneJob.artifacts.every(item => !Object.prototype.hasOwnProperty.call(item, 'buffer')), 'completed job metadata must not retain image buffers');
}

async function testRunAgentJobReleasesLiveArtifactsOnDeliveryOrTimeout() {
  const request = makeRequest();
  const liveJob = createAgentJob('agentjob-live000001', { request, baseUrl: 'https://api.example.com/v1', apiKey: '', extraHeaders: {} });
  const notifications = [];
  const liveMetadata = { id: 'art_live', filename: 'live.png', mime: 'image/png', kind: 'image', width: 1, height: 1, byteLength: 4 };
  await runAgentJob(liveJob, {
    notifyJob: job => notifications.push(Array.isArray(job.data?.artifacts) ? job.data.artifacts.length : 0),
    createRuntime: ({ artifacts, onArtifactsReady }) => {
      onArtifactsReady([{ ...liveMetadata, buffer: Buffer.from([1, 2, 3, 4]) }]);
      artifacts.push(liveMetadata);
      setTimeout(() => {
        if (!liveJob.pendingArtifacts.has('art_live')) return;
        liveJob.pendingArtifacts.delete('art_live');
      }, 5);
      return {
        listTools: () => ({ functionTools: [], providerTools: [] }),
        async execute() { throw new Error('unused'); },
      };
    },
    runKernel: async () => ({
      status: 'done',
      text: '完成',
      reasoning: '',
      trace: { schema_version: 'agent_trace.v1', status: 'ready', title: '完成', steps: [], updatedAt: Date.now() },
      rounds: 1,
      toolCalls: 0,
    }),
  });

  assert.strictEqual(liveJob.status, 'done');
  assert.ok(notifications.includes(1), 'artifact metadata must be published immediately when the image is ready');
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.strictEqual(liveJob.pendingArtifacts.size, 0);
  assert.deepStrictEqual(liveJob.data.artifacts.map(item => item.id), ['art_live']);
  assert.ok(liveJob.artifacts.every(item => !Object.prototype.hasOwnProperty.call(item, 'buffer')));

  const timeoutJob = createAgentJob('agentjob-timeout00001', { request, baseUrl: 'https://api.example.com/v1', apiKey: '', extraHeaders: {} });
  const timeoutMetadata = { id: 'art_unfetched', filename: 'unfetched.png', mime: 'image/png', kind: 'image', width: 1, height: 1, byteLength: 4 };
  await runAgentJob(timeoutJob, {
    imageDeliveryTimeoutMs: 20,
    createRuntime: ({ artifacts, onArtifactsReady }) => {
      onArtifactsReady([{ ...timeoutMetadata, buffer: Buffer.from([1, 2, 3, 4]) }]);
      artifacts.push(timeoutMetadata);
      return {
        listTools: () => ({ functionTools: [], providerTools: [] }),
        async execute() { throw new Error('unused'); },
      };
    },
    runKernel: async () => ({
      status: 'done',
      text: '完成',
      reasoning: '',
      trace: { schema_version: 'agent_trace.v1', status: 'ready', title: '完成', steps: [], updatedAt: Date.now() },
      rounds: 1,
      toolCalls: 0,
    }),
  });

  assert.strictEqual(timeoutJob.status, 'done', 'artifact retention expiry must not turn a completed model result into a failed job');
  assert.strictEqual(timeoutJob.pendingArtifacts.size, 1, 'the completed job must keep the artifact available while the page can still claim it');
  assert.deepStrictEqual(timeoutJob.data.artifacts.map(item => item.id), ['art_unfetched']);
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.strictEqual(timeoutJob.status, 'done');
  assert.strictEqual(timeoutJob.pendingArtifacts.size, 0, 'an unclaimed artifact must expire independently after the retention window');
  assert.strictEqual(timeoutJob.artifactDeliveryError, undefined, 'retention expiry must not turn a completed job into a delivery failure');
  assert.deepStrictEqual(timeoutJob.data.artifacts.map(item => item.id), ['art_unfetched'], 'expiry must not erase the completed public metadata');
}

async function testRunAgentJobPassesContextWindowToResponsesDriver() {
  const job = createAgentJob('agentjob-context-window01', {
    request: makeRequest(),
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    extraHeaders: {},
  });
  let driverOptions = null;
  await runAgentJob(job, {
    contextWindowTokens: 8192,
    summarizeOmitted: true,
    createDriver: options => {
      driverOptions = options;
      return {
        createSession() {
          return { async runTurn() {}, close() {} };
        },
      };
    },
    createRuntime: () => ({
      listTools: () => ({ functionTools: [], providerTools: [] }),
      async execute() { throw new Error('unused'); },
    }),
    runKernel: async () => ({
      status: 'done',
      text: '完成',
      reasoning: '',
      trace: { schema_version: 'agent_trace.v1', status: 'ready', title: '完成', steps: [], updatedAt: Date.now() },
      rounds: 0,
      toolCalls: 0,
    }),
  });
  assert.strictEqual(driverOptions?.contextWindowTokens, 8192, 'the configured context window must reach the Responses driver');
  assert.strictEqual(driverOptions?.summarizeOmitted, true, 'the configured summary policy must reach the Responses driver');
  assert.strictEqual(job.status, 'done');
}

async function testRunAgentJobLogsToolFailureDiagnostic() {
  const job = createAgentJob('agentjob-tool-log0001', {
    request: makeRequest(),
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    extraHeaders: {},
  });
  const errorLogs = [];
  const traceEvents = [];
  const diagnostic = 'call_id=call_pmo\nserver=PMO\ntool=business_data_list\nerror_code=MCP_HTTP_ERROR\nupstream_status=503\nreason=database unavailable';
  await runAgentJob(job, {
    errorLog: {
      log(error, context) {
        errorLogs.push({ error, context });
      },
    },
    requestTrace: {
      enabled: true,
      record(event) {
        traceEvents.push(event);
      },
    },
    createDriver: () => ({
      createSession() {
        return { async runTurn() {}, close() {} };
      },
    }),
    createRuntime: () => ({
      listTools: () => ({ functionTools: [], providerTools: [] }),
      async execute() { throw new Error('unused'); },
    }),
    runKernel: async ({ onToolDiagnostic }) => {
      onToolDiagnostic({
        callId: 'call_pmo',
        capability: 'mcp',
        serverName: 'PMO',
        toolName: 'business_data_list',
        stage: 'execute_capability',
        errorCode: 'MCP_HTTP_ERROR',
        statusCode: 502,
        upstreamStatus: 503,
        upstreamCode: 'E_PMO',
        reason: 'database unavailable',
        diagnostic,
        attempt: 1,
        round: 2,
        durationMs: 180,
      });
      return {
        status: 'done',
        text: '已说明失败原因。',
        reasoning: '',
        trace: {
          schema_version: 'agent_trace.v1',
          status: 'ready',
          title: '已完成处理',
          steps: [{
            id: 'tool-call_pmo',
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
          updatedAt: Date.now(),
        },
        rounds: 2,
        toolCalls: 1,
      };
    },
  });

  assert.strictEqual(job.status, 'done');
  assert.strictEqual(errorLogs.length, 1);
  assert.strictEqual(errorLogs[0].context.source, 'agent-tool');
  assert.strictEqual(errorLogs[0].context.stage, 'execute_capability');
  assert.match(errorLogs[0].error.message, new RegExp(`job_id=${job.id}`));
  assert.ok(errorLogs[0].error.message.includes(diagnostic));
  assert.strictEqual(errorLogs[0].error.code, 'MCP_HTTP_ERROR');
  assert.strictEqual(traceEvents.length, 1);
  assert.strictEqual(traceEvents[0].event, 'agent.tool.failed');
  assert.strictEqual(traceEvents[0].job_id, job.id);
  assert.strictEqual(traceEvents[0].call_id, 'call_pmo');
  assert.strictEqual(traceEvents[0].upstream_status, 503);
  assert.strictEqual(traceEvents[0].diagnostic, diagnostic);
}

async function testRunAgentJobWiresGlobalWebSearchCapabilityWithServerSearchConfig() {
  const request = makeRequest({
    model: { chat: 'chat-main' },
    capabilities: { webSearch: true, images: false, mcp: { enabled: false } },
  });
  const job = createAgentJob('agentjob-websearch0001', {
    request,
    baseUrl: 'https://chat-endpoint.example/v1',
    apiKey: '',
    extraHeaders: {},
  });
  const capability = {
    async resolve() { return null; },
    async remember() { return true; },
    async forget() { return true; },
  };
  const serverSearchConfig = {
    baseUrl: 'https://search.example/v1',
    apiKey: 'sk-search',
    model: 'deepseek-pro',
    enabledByDefault: true,
    configured: true,
  };
  const pluginService = { webSearchConfig: () => ({ ...serverSearchConfig }) };
  const errorLog = { log() {} };
  let runtimeWebSearchConfig = null;
  let runtimeCapability = null;
  let runtimeErrorLog = null;
  let acceptedTools = null;
  await runAgentJob(job, {
    pluginService,
    webSearchCapability: capability,
    errorLog,
    createDriver: () => fakeDriver(async () => ({
      text: '完成',
      functionCalls: [],
      nativeTools: [{ id: 'ws_1', type: 'web_search', phase: 'completed' }],
    })),
    createRuntime: ({ webSearchConfig, webSearchCapability, errorLog: runtimeLog }) => {
      runtimeWebSearchConfig = webSearchConfig;
      runtimeCapability = webSearchCapability;
      runtimeErrorLog = runtimeLog;
      return {
        listTools: () => ({ functionTools: [], providerTools: [{ type: 'web_search' }] }),
        execute: async () => { throw new Error('unused'); },
        markWebSearchAccepted: ({ providerTools }) => { acceptedTools = providerTools; },
      };
    },
  });
  assert.strictEqual(job.status, 'done');
  assert.deepStrictEqual(runtimeWebSearchConfig, serverSearchConfig,
    'runtime search must use the admin-configured endpoint, key, and model');
  assert.strictEqual(runtimeCapability, capability, 'the shared Redis capability service must reach the runtime');
  assert.strictEqual(runtimeErrorLog, errorLog, 'candidate search diagnostics must reach the runtime logger');
  assert.deepStrictEqual(acceptedTools, [{ type: 'web_search' }], 'a successful response must confirm the selected search method');
}

async function testRunAgentJobPublishesLiveSearchTraceBeforeKernelCompletion() {
  const job = createAgentJob('agentjob-searchlive0001', {
    request: makeRequest(),
    baseUrl: 'https://endpoint.example/v1',
    apiKey: '',
    extraHeaders: {},
  });
  const notifications = [];
  let sawLiveBeforeReturn = false;
  const runningTrace = {
    schema_version: 'agent_trace.v1',
    status: 'running',
    title: '正在处理你的请求',
    steps: [{
      id: 'tool-search_1',
      stage: 'execute_capability',
      status: 'running',
      capability: 'web_search',
      label: '联网搜索',
      toolName: 'search_web',
      summary: '正在调用能力：联网搜索',
      liveText: '实时搜索结果',
      liveReasoning: '先核对来源。',
      liveSourceCount: 2,
    }],
  };

  await runAgentJob(job, {
    notifyJob: notified => {
      notifications.push({
        status: notified.status,
        content: notified.data?.choices?.[0]?.message?.content || '',
        trace: contract.normalizeTrace(notified.agentTrace),
      });
    },
    createDriver: () => ({
      createSession() { return { close() {} }; },
      async searchWeb() { throw new Error('unused'); },
      async searchDeepSeekWeb() { throw new Error('unused'); },
    }),
    createRuntime: () => ({
      listTools: () => ({ functionTools: [], providerTools: [] }),
      async execute() { throw new Error('unused'); },
    }),
    runKernel: async ({ onTrace }) => {
      onTrace(runningTrace);
      sawLiveBeforeReturn = notifications.some(item => (
        item.status === 'running'
        && item.content === ''
        && item.trace.steps.some(step => step.liveText === '实时搜索结果' && step.liveReasoning === '先核对来源。' && step.liveSourceCount === 2)
      ));
      return {
        status: 'done',
        text: '最终回答',
        reasoning: '',
        trace: {
          ...runningTrace,
          status: 'ready',
          steps: runningTrace.steps.map(step => ({ ...step, status: 'completed' })),
        },
        rounds: 1,
        toolCalls: 1,
      };
    },
  });

  assert.strictEqual(job.status, 'done');
  assert.strictEqual(sawLiveBeforeReturn, true, 'live search text must be published to job subscribers before the kernel completes');
  assert.ok(notifications.length >= 2);
  assert.strictEqual(notifications[0].content, '', 'search live output must not be inserted into the final answer body');
  assert.strictEqual(job.agentTrace.steps[0].liveText, '实时搜索结果');
  assert.strictEqual(job.agentTrace.steps[0].liveReasoning, '先核对来源。');
  assert.strictEqual(job.agentTrace.steps[0].liveSourceCount, 2);
}

async function testAgentJobHandlersCoalesceConcurrentStartsForSameJobId() {
  const agentJobs = new Map();
  const runs = [];
  const handlers = createAgentJobHandlers({
    agentJobs,
    loadJob: async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return null;
    },
    syncJob: async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      return true;
    },
    runJobImpl: async job => {
      runs.push(job.id);
      await new Promise(resolve => setTimeout(resolve, 5));
      job.status = 'done';
      job.updatedAt = Date.now();
      return job;
    },
  });
  const owner = makeTestPrincipal();
  const body = {
    jobId: 'agentjob-concurrent0001',
    submissionId: 'submit-concurrent',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    request: makeRequest(),
  };
  const first = createMockResponse();
  const second = createMockResponse();
  await Promise.all([
    handlers.startAgentJob(jsonBodyRequest('/api/agent-jobs', body, owner), first),
    handlers.startAgentJob(jsonBodyRequest('/api/agent-jobs', body, owner), second),
  ]);
  assert.deepStrictEqual([first.statusCode, second.statusCode].sort(), [200, 202],
    'one caller must create the job and the concurrent retry must reuse it');
  assert.deepStrictEqual(runs, [body.jobId], 'a concurrent refresh replay must start exactly one model run');
  assert.strictEqual(agentJobs.size, 1);
  assert.strictEqual(parseResponseJson(first).id, body.jobId);
  assert.strictEqual(parseResponseJson(second).id, body.jobId);
}

async function testAgentJobRequiresConfirmedClaimWhenWinnerCannotBeLoaded() {
  const agentJobs = new Map();
  let runs = 0;
  let confirmed = false;
  let notifyStart;
  const started = new Promise(resolve => { notifyStart = resolve; });
  const handlers = createAgentJobHandlers({
    agentJobs,
    loadJob: async () => null,
    syncJob: async () => confirmed,
    runJobImpl: async job => { runs += 1; notifyStart(); return job; },
  });
  const owner = makeTestPrincipal();
  const start = async () => {
    const res = createMockResponse();
    await handlers.startAgentJob(jsonBodyRequest('/api/agent-jobs', {
      jobId: 'agentjob-unconfirmed0001', baseUrl: 'https://api.example.com/v1', request: makeRequest(),
    }, owner), res);
    return res;
  };
  const first = await Promise.all([start(), start()]);
  assert.strictEqual(runs, 0, 'a missing winner is not permission to run locally');
  assert.strictEqual(agentJobs.size, 0);
  assert.deepStrictEqual(first.map(res => res.statusCode), [503, 503]);
  confirmed = true;
  assert.strictEqual((await start()).statusCode, 202, 'a later confirmed retry must not reuse a failed claim');
  await started;
  assert.strictEqual(runs, 1);
}

async function testAgentJobHandlersDoNotRunLosingRedisClaim() {
  const owner = makeTestPrincipal();
  const jobId = 'agentjob-redisclaim0001';
  const runnerJob = createAgentJob(jobId, {
    request: makeRequest(),
    baseUrl: 'https://api.example.com/v1',
    apiKey: '',
    extraHeaders: {},
  });
  bindJobOwner(runnerJob, owner);
  const winner = detachedAgentJobSnapshot(runnerJob, 'instance-winner');
  const agentJobs = new Map();
  let loadCalls = 0;
  let runs = 0;
  const handlers = createAgentJobHandlers({
    agentJobs,
    loadJob: async () => {
      loadCalls += 1;
      return loadCalls === 1 ? null : winner;
    },
    syncJob: async () => false,
    runJobImpl: async job => {
      runs += 1;
      return job;
    },
  });
  const res = createMockResponse();
  await handlers.startAgentJob(jsonBodyRequest('/api/agent-jobs', {
    jobId,
    submissionId: 'submit-redis-claim',
    baseUrl: 'https://api.example.com/v1',
    request: makeRequest(),
  }, owner), res);
  assert.strictEqual(res.statusCode, 200, 'a losing Redis claim must reuse the persisted winner');
  assert.strictEqual(parseResponseJson(res).id, jobId);
  assert.strictEqual(runs, 0, 'a losing Redis claim must never start a duplicate runner');
  assert.strictEqual(agentJobs.has(jobId), false, 'a losing local placeholder must not shadow the persisted winner');
}

async function testRunAgentJobPreservesStreamedReasoningWhenFinalResultIsEmpty() {
  const job = createAgentJob('agentjob-reasoning-empty', {
    request: makeRequest({ capabilities: { webSearch: false, images: true, mcp: { enabled: false } } }),
    baseUrl: 'https://api.example.com/v1',
    apiKey: '',
  });
  const liveReasoning = [];
  const result = await runAgentJob(job, {
    notifyJob(current) {
      liveReasoning.push(current.data?.choices?.[0]?.message?.reasoning_content || '');
    },
    createDriver: () => fakeDriver(({ onReasoningDelta }) => {
      onReasoningDelta('先分析构图');
      return {
        text: '',
        reasoning: '',
        streamedText: true,
        streamedReasoning: true,
        functionCalls: [{
          callId: 'img_reasoning_empty',
          name: 'image_generate',
          arguments: JSON.stringify({ prompt: '猫', count: 1, task_count: 1, image_only: true }),
        }],
      };
    }),
    createRuntime: options => ({
      listTools: createAgentToolRuntime(options).listTools,
      execute() {
        const image = { id: 'art_reasoning_empty', kind: 'image', mime: 'image/png', filename: 'cat.png', byteLength: 4 };
        options.artifacts.push(image);
        return { content: 'ok', artifacts: [image] };
      },
    }),
  });

  assert.strictEqual(result.status, 'done', result.error);
  assert.ok(liveReasoning.includes('先分析构图'), 'the live agent job must expose streamed reasoning');
  assert.strictEqual(result.data.choices[0].message.reasoning_content, '先分析构图',
    'terminal finalization must not overwrite streamed reasoning with an empty final result');
}

async function testRunAgentJobKeepsEarlierRoundReasoningAtCompletion() {
  let round = 0;
  const job = createAgentJob('agentjob-reasoning-rounds', {
    request: makeRequest({ capabilities: { webSearch: false, images: true, mcp: { enabled: false } } }),
    baseUrl: 'https://api.example.com/v1',
    apiKey: '',
  });
  const result = await runAgentJob(job, {
    createDriver: () => fakeDriver(({ onReasoningDelta }) => {
      round += 1;
      if (round === 1) {
        onReasoningDelta('先分析构图');
        return {
          text: '',
          reasoning: '先分析构图',
          streamedText: true,
          streamedReasoning: true,
          functionCalls: [{
            callId: 'img_reasoning_rounds',
            name: 'image_generate',
            arguments: JSON.stringify({ prompt: '猫', count: 1, task_count: 1, image_only: false }),
          }],
        };
      }
      onReasoningDelta('\n再整理说明');
      return {
        text: '图片已生成',
        reasoning: '再整理说明',
        streamedText: true,
        streamedReasoning: true,
        functionCalls: [],
      };
    }),
    createRuntime: options => ({
      listTools: createAgentToolRuntime(options).listTools,
      execute() {
        const image = { id: 'art_reasoning_rounds', kind: 'image', mime: 'image/png', filename: 'cat.png', byteLength: 4 };
        options.artifacts.push(image);
        return { content: 'ok', artifacts: [image] };
      },
    }),
  });

  assert.strictEqual(result.status, 'done', result.error);
  assert.strictEqual(result.data.choices[0].message.reasoning_content, '先分析构图\n再整理说明',
    'completion must preserve reasoning accumulated from earlier tool rounds');
}

module.exports = [
  testRunAgentJobDropsToolRoundNarrationAndSanitizesPublicSnapshot,
  testRunAgentJobPreservesStreamedReasoningWhenFinalResultIsEmpty,
  testRunAgentJobKeepsEarlierRoundReasoningAtCompletion,
  testRunAgentJobShowsImagePlanInProgressBeforeTheToolCallIsKnown,
  testRunAgentJobAppliesTextResetBeforeReplacementAnswer,
  testRunAgentJobKeepsToolNarrationInTraceAndNeverClearsBody,
  testRunAgentJobDeliversNonStreamingResponseAsOneCompleteUpdate,
  testRunAgentJobSanitizesErrorsAndMarksCancellation,
  testPublicAgentErrorMapsProtocolFailuresToPlainCopy,
  testAgentJobHandlersCreateReuseValidateAndIsolateOwners,
  testAgentJobHandlersCoalesceConcurrentStartsForSameJobId,
  testAgentJobHandlersDoNotRunLosingRedisClaim,
  testAgentJobRequiresConfirmedClaimWhenWinnerCannotBeLoaded,
  testAgentArtifactClaimIsSingleUseAndReleasesBufferOnAbort,
  testAgentArtifactTransferTimeoutReleasesLease,
  testAgentJobRejectsMalformedMcpClientTokensBeforeCreatingJobs,
  testAgentContractAcceptsDedicatedAgentModelAndRejectsMissingModels,
  testAgentJobHandlersReturnArtifactsOnlyToOwner,
  testAgentJobHandlersForwardCrossInstanceResourceAndAbort,
  testAgentJobHandlersClaimCrossInstanceArtifactOnlyForOwner,
  testAgentJobRoutesDispatchArtifactBeforeGenericJobRead,
  testPublicJobNormalizesAgentTraceAndDropsUnknownFields,
  testAgentJobIdValidationAcceptsDisplayIdsAndRejectsInvalid,
  testRunAgentJobDropsPartialArtifactsOnFailure,
  testRunAgentJobReleasesLiveArtifactsOnDeliveryOrTimeout,
  testRunAgentJobPassesContextWindowToResponsesDriver,
  testRunAgentJobLogsToolFailureDiagnostic,
  testRunAgentJobWiresGlobalWebSearchCapabilityWithServerSearchConfig,
  testRunAgentJobPublishesLiveSearchTraceBeforeKernelCompletion,
];
