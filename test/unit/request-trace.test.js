'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Readable } = require('stream');

const {
  createRequestTraceLogger,
  requestKind,
  summarizeResponsePayload,
  summarizeRequestPayload,
} = require('../../server/logging/request-trace');
const { createOpenAiProxy } = require('../../server/proxy/openai');
const { runImageJob } = require('../../server/jobs/image');
const { makeDispatchContract } = require('../helpers/dispatch-contract-fixture');

async function withTempTrace(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-request-trace-'));
  try {
    return await run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function readTrace(file) {
  return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

async function testRequestTracePersistsCorrelatedChatEvidenceWithoutCredentialsOrBinary() {
  await withTempTrace(async root => {
    const file = path.join(root, 'request-trace.ndjson');
    const apiKey = 'sk-live-secret-value-123456789';
    const logger = createRequestTraceLogger({ enabled: true, root, filePath: file, onError: error => { throw error; } });
    const span = logger.begin({
      source: 'proxy',
      target: `https://user:password@example.com/v1/responses?api_key=${apiKey}`,
      targetPath: '/responses',
      payload: {
        model: 'chat-model',
        text: { format: { type: 'json_schema', name: 'chatui_agent_response_v1', strict: true, schema: { type: 'object' } } },
        input: [
          { role: 'system', content: 'private chat system prompt' },
          { role: 'user', content: `{"message":"有几个颜色","credential":"${apiKey}","image":"data:image/png;base64,${'A'.repeat(5000)}"}` },
        ],
      },
      headerNames: ['X-Trace-Id'],
      secrets: [apiKey],
    });
    logger.complete(span, {
      status: 200,
      response: {
        output_text: '{"answer":"统计颜色数量"}',
        usage: { input_tokens: 12, output_tokens: 8 },
      },
    });

    await logger.flush();
    const events = readTrace(file);
    assert.strictEqual(events.length, 2);
    assert.strictEqual(events[0].event, 'request.started');
    assert.strictEqual(events[1].event, 'request.completed');
    assert.strictEqual(events[0].trace_id, events[1].trace_id);
    assert.strictEqual(events[0].kind, 'chat');
    assert.strictEqual(events[0].target, 'https://example.com/v1/responses');
    assert.deepStrictEqual(events[0].header_names, ['X-Trace-Id']);
    assert.strictEqual(events[0].request.transport, 'responses');
    assert.deepStrictEqual(events[0].request.text_format, {
      type: 'json_schema', name: 'chatui_agent_response_v1', strict: true,
    });
    assert.match(events[0].request.messages.items[1].content.text, /有几个颜色/);
    assert.deepStrictEqual(JSON.parse(events[1].response.output_text.text), { answer: '统计颜色数量' });
    assert.deepStrictEqual(events[1].response.usage, {
      prompt_tokens: 12, completion_tokens: 8, total_tokens: 0,
    });

    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes(apiKey));
    assert.ok(!raw.includes('password@example.com'));
    assert.ok(!raw.includes('private chat system prompt'));
    assert.ok(!raw.includes('data:image/png;base64'));
    assert.ok(!raw.includes('A'.repeat(1000)));
  });
}

async function testFullRequestTraceIncludesCompleteSystemAndOutputWithoutCredentials() {
  await withTempTrace(async root => {
    const file = path.join(root, 'full.ndjson');
    const apiKey = 'sk-full-trace-secret-123456';
    const system = `full system ${'x'.repeat(2200)}`;
    const output = JSON.stringify({ answer: `full output ${'y'.repeat(2200)}` });
    const logger = createRequestTraceLogger({ enabled: true, fullText: true, root, filePath: file });
    const span = logger.begin({
      target: 'https://example.com/v1/responses',
      targetPath: '/responses',
      kind: 'chat',
      secrets: [apiKey],
      payload: {
        model: 'chat-model',
        input: [
          { role: 'system', content: `${system} ${apiKey}` },
          { role: 'user', content: '画一个中国美女 一个俄罗斯美女 给我两个图' },
        ],
      },
    });
    logger.complete(span, { status: 200, response: { output_text: output } });

    await logger.flush();
    const events = readTrace(file);
    const systemTrace = events[0].request.messages.items[0].content;
    assert.strictEqual(systemTrace.truncated, false);
    assert.ok(systemTrace.text.includes(system));
    assert.ok(!systemTrace.text.includes(apiKey));
    assert.strictEqual(events[1].response.output_text.truncated, false);
    assert.strictEqual(events[1].response.output_text.text, output);
  });
}

function testRequestTraceSummarizesResponsesOutputContentWithoutReasoning() {
  const answer = JSON.stringify({ answer: '联苯苄唑溶液可以携带，请遵循安检规定。' });
  const summary = summarizeResponsePayload({
    id: 'resp-output-content',
    model: 'gpt-5.6-terra',
    output: [
      {
        type: 'reasoning',
        content: [{ type: 'reasoning_text', text: 'private chain of thought must not be logged' }],
      },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: answer }],
      },
    ],
  }, { kind: 'chat', includeText: true });

  assert.strictEqual(summary.output_text.text, answer,
    'a standard Responses output envelope must retain the final answer in the trace');
  assert.ok(!summary.output_text.text.includes('private chain of thought'));
}

async function testRequestTraceDerivesElapsedDurationWhenNoExplicitDurationIsProvided() {
  await withTempTrace(async root => {
    const file = path.join(root, 'duration.ndjson');
    const logger = createRequestTraceLogger({ enabled: true, root, filePath: file });
    const span = logger.begin({
      target: 'https://example.com/v1/responses',
      targetPath: '/responses',
      payload: { model: 'chat-model', input: [] },
      kind: 'chat',
    });
    span.startedAt = Date.now() - 25;
    logger.complete(span, { status: 200, response: {} });
    await logger.flush();
    const events = readTrace(file);
    assert.ok(events[1].duration_ms >= 20, `derived duration must reflect elapsed time, got ${events[1].duration_ms}`);
  });
}

async function testDisabledRequestTraceDoesNotCreateAFile() {
  await withTempTrace(async root => {
    const file = path.join(root, 'disabled.ndjson');
    const logger = createRequestTraceLogger({ enabled: false, root, filePath: file });
    const span = logger.begin({ target: 'https://example.com/v1/chat/completions', payload: { model: 'test' } });
    assert.strictEqual(span, null);
    assert.strictEqual(logger.complete(span, { status: 200 }), false);
    assert.strictEqual(fs.existsSync(file), false);
  });
}

function testImageResponsesAreSummarizedWithoutPersistingBase64OrSignedQueries() {
  const base64 = `iVBOR${'A'.repeat(6000)}`;
  const summary = summarizeResponsePayload({
    data: [
      { b64_json: base64, revised_prompt: '一只橘色猫' },
      { url: 'https://images.example.com/output/cat.png?signature=private' },
    ],
  }, { kind: 'image_generation' });

  assert.strictEqual(summary.images.count, 2);
  assert.deepStrictEqual(summary.images.items[0].image, { source: 'base64', chars: base64.length, redacted: true });
  assert.strictEqual(summary.images.items[1].image.target, 'https://images.example.com/output/cat.png');
  assert.ok(!JSON.stringify(summary).includes(base64));
  assert.ok(!JSON.stringify(summary).includes('signature=private'));
}

function testRequestKindNeverReintroducesLegacyRouteIntentClassification() {
  const legacySchema = { text: { format: { type: 'json_schema', name: 'chatui_route_intent_v2' } } };
  assert.strictEqual(requestKind('/responses', legacySchema), 'chat',
    'legacy route-intent schema names must be traced as ordinary chat requests');
  assert.strictEqual(requestKind('/chat/completions', {
    response_format: { type: 'json_schema', json_schema: { name: 'chatui_route_intent_v3' } },
  }), 'chat');
  assert.strictEqual(requestKind('/responses', {
    input: [{ role: 'system', content: '只返回 route_intent.v3 JSON' }],
  }), 'chat');
  assert.strictEqual(requestKind('/responses', {
    input: [{ role: 'user', content: '你好' }],
  }), 'chat');
  assert.strictEqual(requestKind('/images/generations', { model: 'gpt-image-2' }), 'image_generation');
  assert.strictEqual(requestKind('/images/edits', { model: 'gpt-image-2' }), 'image_edit');
}

async function testRequestTraceRotatesBoundedLocalFiles() {
  await withTempTrace(async root => {
    const file = path.join(root, 'bounded.ndjson');
    const logger = createRequestTraceLogger({
      enabled: true,
      root,
      filePath: file,
      maxBytes: 500,
      rotations: 1,
      onError: error => { throw error; },
    });
    for (let index = 0; index < 6; index += 1) {
      logger.record({ event: 'test.event', index, text: 'x'.repeat(180) });
    }
    await logger.flush();
    assert.ok(fs.existsSync(file));
    assert.ok(fs.existsSync(`${file}.1`));
    assert.ok(fs.statSync(file).size <= 800, 'the active trace file must remain bounded to roughly one event');
  });
}

function createProxyResponse() {
  const response = new EventEmitter();
  response.status = 0;
  response.headers = {};
  response.chunks = [];
  response.destroyed = false;
  response.writeHead = (status, headers) => { response.status = status; response.headers = headers; };
  response.write = chunk => { response.chunks.push(Buffer.from(chunk)); return true; };
  response.end = chunk => { if (chunk) response.chunks.push(Buffer.from(chunk)); };
  return response;
}

async function testDirectProxyWritesChatRequestAndResponseTrace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-request-trace-proxy-'));
  const originalFetch = global.fetch;
  const originalAllowPrivate = process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
  process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = '1';
  const apiKey = 'sk-proxy-secret-value-12345';
  try {
    const file = path.join(root, 'request-trace.ndjson');
    const logger = createRequestTraceLogger({ enabled: true, root, filePath: file, onError: error => { throw error; } });
    global.fetch = async () => ({
      status: 200,
      ok: true,
      headers: { get: name => String(name).toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null },
      text: async () => JSON.stringify({
        output_text: '{"answer":"ok"}',
      }),
    });
    const { proxy } = createOpenAiProxy({
      chatJobs: new Map(),
      makeChatJob: id => ({ id, status: 'running', createdAt: Date.now(), updatedAt: Date.now() }),
      notifyJob: () => {},
      updateChatJobFromStreamChunk: () => {},
      upstreamTimeoutMs: 1000,
      allowedProxyMethods: new Set(['POST']),
      allowedProxyPaths: [/^\/responses$/],
      requestTrace: logger,
    });
    const prompt = '你好，帮我看看这段内容';
    const body = JSON.stringify({
      baseUrl: 'http://127.0.0.1:18765/v1',
      apiKey,
      method: 'POST',
      requestPurpose: 'final_execution',
      dispatchContract: makeDispatchContract({ prompt }),
      bindingEvidence: [],
      submissionId: 'submit-chat-trace',
      payload: {
        model: 'chat-model',
        text: { format: { type: 'json_schema', name: 'chatui_agent_response_v1', strict: true, schema: { type: 'object' } } },
        input: [
          { role: 'system', content: 'chat system prompt' },
          { role: 'user', content: prompt },
        ],
      },
    });
    const request = Readable.from([body]);
    request.url = '/api/responses';
    request.method = 'POST';
    request.headers = { 'content-type': 'application/json' };
    const response = createProxyResponse();
    await proxy(request, response);
    await logger.flush();

    assert.strictEqual(response.status, 200);
    const events = readTrace(file);
    assert.deepStrictEqual(events.map(event => event.event), ['request.started', 'request.completed']);
    assert.strictEqual(events[0].kind, 'chat');
    assert.strictEqual(events[0].submission_id, 'submit-chat-trace');
    assert.strictEqual(events[1].submission_id, 'submit-chat-trace');
    assert.strictEqual(events[0].request.transport, 'responses');
    assert.match(events[0].request.messages.items[1].content.text, /帮我看看这段内容/);
    assert.match(events[1].response.output_text.text, /"answer":"ok"/);
    assert.ok(!fs.readFileSync(file, 'utf8').includes(apiKey));
  } finally {
    global.fetch = originalFetch;
    if (originalAllowPrivate === undefined) delete process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
    else process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = originalAllowPrivate;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testExecutionBoundaryTraceShowsPromptAndBindingAgreementWithoutSecretsOrBinary() {
  await withTempTrace(async root => {
    const file = path.join(root, 'request-trace.ndjson');
    const logger = createRequestTraceLogger({ enabled: true, root, filePath: file, onError: error => { throw error; } });
    const apiKey = 'sk-execution-boundary-secret-12345';
    const prompt = '候选 2：一位成年美国女性站在纽约街头';
    const acceptedPlan = makeDispatchContract({ prompt, operation: 'text_to_image' });
    logger.executionAccepted({
      traceId: 'trace-managed-image-accepted',
      rootTraceId: 'trace-managed-image-accepted',
      source: 'managed_image_execution',
      submissionId: 'submit-choice-2',
      jobId: 'imgjob-choice-2',
      body: {
        requestPurpose: 'final_execution',
        dispatchContract: acceptedPlan,
        bindingEvidence: [],
      },
      payload: { model: 'gpt-image-2', prompt },
      mode: 'image',
      secrets: [apiKey],
      stage: 'accepted',
    });

    const editPlan = makeDispatchContract({
      prompt: '只修改目标图的天空',
      operation: 'edit_image',
      resources: [{ key: 'r1', type: 'image', role: 'target', id: 'target-1' }],
    });
    const mismatch = new TypeError('Execution binding evidence disagrees with the execution plan');
    mismatch.code = 'DISPATCH_CONTRACT_PAYLOAD_MISMATCH';
    mismatch.statusCode = 400;
    logger.executionRejected({
      traceId: 'trace-managed-image-rejected',
      rootTraceId: 'trace-managed-image-rejected',
      source: 'managed_image_execution',
      submissionId: 'submit-binding-mismatch',
      jobId: 'imgjob-binding-mismatch',
      body: {
        requestPurpose: 'final_execution',
        dispatchContract: editPlan,
        bindingEvidence: [{ key: 'r2', type: 'image', role: 'target', resource_id: 'res:image:wrong', source: 'current' }],
      },
      payload: { model: 'gpt-image-2', prompt: '只修改目标图的天空' },
      mode: 'edit_image',
      files: [{
        routeResourceKey: 'r1', routeRole: 'target', routeResourceId: 'res:image:target-1', routeSource: 'current',
        data: `data:image/png;base64,${'A'.repeat(6000)}`,
      }],
      secrets: [apiKey],
      stage: 'execution_protocol',
      error: mismatch,
    });

    await logger.flush();
    const events = readTrace(file);
    assert.strictEqual(events.length, 2);
    const accepted = events[0];
    assert.strictEqual(accepted.event, 'execution.accepted');
    assert.strictEqual(accepted.submission_id, 'submit-choice-2');
    assert.strictEqual(accepted.dispatch_contract.prompt.text, prompt);
    assert.strictEqual(accepted.payload.prompt.text, prompt);
    assert.strictEqual(accepted.dispatch_contract.prompt.sha256, accepted.payload.prompt.sha256);
    assert.deepStrictEqual(accepted.checks, {
      validation_passed: true,
      plan_valid: true,
      prompt_match: true,
      binding_evidence_match: true,
      resource_binding_match: true,
    });

    const rejected = events[1];
    assert.strictEqual(rejected.event, 'execution.rejected');
    assert.strictEqual(rejected.validation_stage, 'execution_protocol');
    assert.strictEqual(rejected.error.code, 'DISPATCH_CONTRACT_PAYLOAD_MISMATCH');
    assert.strictEqual(rejected.checks.prompt_match, true);
    assert.strictEqual(rejected.checks.binding_evidence_match, false);
    assert.deepStrictEqual(rejected.binding_evidence.missing.map(item => item.key), ['r1']);
    assert.deepStrictEqual(rejected.binding_evidence.unexpected.map(item => item.key), ['r2']);
    assert.strictEqual(rejected.checks.resource_binding_match, true);

    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes(apiKey));
    assert.ok(!raw.includes('data:image/png;base64'));
    assert.ok(!raw.includes('A'.repeat(1000)));
  });
}

async function testManagedImageJobWritesPromptAndBinarySafeResultTrace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-request-trace-image-'));
  const originalFetch = global.fetch;
  const originalAllowPrivate = process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
  process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = '1';
  const apiKey = 'sk-image-secret-value-12345';
  const imageBase64 = `iVBOR${'A'.repeat(6000)}`;
  try {
    const file = path.join(root, 'request-trace.ndjson');
    const logger = createRequestTraceLogger({ enabled: true, root, filePath: file, onError: error => { throw error; } });
    global.fetch = async () => ({
      status: 200,
      ok: true,
      text: async () => JSON.stringify({ data: [{ b64_json: imageBase64 }] }),
    });
    const job = {
      id: 'imgjob-trace-test',
      mode: 'image',
      status: 'running',
      targetUrl: 'http://127.0.0.1:18765/v1/images/generations',
      apiKey,
      extraHeaders: { 'X-Trace': 'private-header-value' },
      payload: { model: 'gpt-image-2', prompt: '一只橘色猫', size: '1024x1024' },
      files: [],
      masks: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      data: null,
      error: '',
    };
    await runImageJob(job, { upstreamTimeoutMs: 1000, requestTrace: logger });
    await logger.flush();

    assert.strictEqual(job.status, 'done');
    const events = readTrace(file);
    assert.deepStrictEqual(events.map(event => event.event), ['request.started', 'request.completed']);
    assert.strictEqual(events[0].kind, 'image_generation');
    assert.strictEqual(events[0].request.prompt.text, '一只橘色猫');
    assert.deepStrictEqual(events[0].header_names, ['X-Trace']);
    assert.deepStrictEqual(events[1].response.images.items[0].image, {
      source: 'base64', chars: imageBase64.length, redacted: true,
    });
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes(apiKey));
    assert.ok(!raw.includes('private-header-value'));
    assert.ok(!raw.includes(imageBase64));
  } finally {
    global.fetch = originalFetch;
    if (originalAllowPrivate === undefined) delete process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
    else process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = originalAllowPrivate;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testStructuredChatTraceUsesTheSafeMessageSummarizer() {
  const summary = summarizeRequestPayload({
    model: 'chat-model',
    input: [{ role: 'user', content: '{"message":"检查请求"}' }],
    text: { format: { name: 'chatui_agent_response_v1' } },
  }, { kind: 'chat', includeText: true });
  assert.strictEqual(summary.text_format.name, 'chatui_agent_response_v1');
  assert.strictEqual(summary.messages.count, 1);
  assert.strictEqual(summary.messages.items[0].content.text, '{"message":"检查请求"}');
}

function testStructuredChatTracePreservesResponsesFunctionToolNames() {
  const summary = summarizeRequestPayload({
    model: 'deepseek-pro',
    input: [{ role: 'user', content: '生图' }],
    tools: [
      { type: 'function', name: 'image_generate', parameters: { type: 'object' } },
      { type: 'function', name: 'image_edit', parameters: { type: 'object' } },
    ],
  }, { kind: 'chat', includeText: false });
  assert.deepStrictEqual(summary.tools, {
    count: 2,
    names: ['image_generate', 'image_edit'],
  });
}

module.exports = [
  testStructuredChatTraceUsesTheSafeMessageSummarizer,
  testStructuredChatTracePreservesResponsesFunctionToolNames,
  testRequestTracePersistsCorrelatedChatEvidenceWithoutCredentialsOrBinary,
  testFullRequestTraceIncludesCompleteSystemAndOutputWithoutCredentials,
  testRequestTraceSummarizesResponsesOutputContentWithoutReasoning,
  testRequestTraceDerivesElapsedDurationWhenNoExplicitDurationIsProvided,
  testDisabledRequestTraceDoesNotCreateAFile,
  testImageResponsesAreSummarizedWithoutPersistingBase64OrSignedQueries,
  testRequestKindNeverReintroducesLegacyRouteIntentClassification,
  testRequestTraceRotatesBoundedLocalFiles,
  testDirectProxyWritesChatRequestAndResponseTrace,
  testExecutionBoundaryTraceShowsPromptAndBindingAgreementWithoutSecretsOrBinary,
  testManagedImageJobWritesPromptAndBinarySafeResultTrace,
];
