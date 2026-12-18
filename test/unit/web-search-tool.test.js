'use strict';

const assert = require('assert');
const capabilityRegistry = require('../../shared/capability-registry');
const dispatchContract = require('../../shared/dispatch-contract');
const chatService = require('../../client/services/chat-service');
const { normalizeWebSearchJobError } = require('../../server/jobs/chat');
const { createAgentToolRuntime } = require('../../server/services/agent/tool-registry.service');

function testWebSearchCapabilityIsRegistered() {
  const capability = capabilityRegistry.capabilityFor('web_search');
  assert.deepStrictEqual({ api: capability.api, mode: capability.mode }, { api: 'chat', mode: 'chat' });
  assert.strictEqual(capabilityRegistry.CAPABILITIES.web_search.operation, 'web_search');
}

async function testAgentToolRuntimeAdvertisesWebSearchUnlessDisabled() {
  const enabled = createAgentToolRuntime({
    request: { capabilities: { webSearch: true } },
    pluginService: null,
  });
  assert.deepStrictEqual((await enabled.listTools()).providerTools, [{ type: 'web_search' }]);

  const disabled = createAgentToolRuntime({
    request: { capabilities: { webSearch: false } },
    pluginService: null,
  });
  assert.deepStrictEqual((await disabled.listTools()).providerTools, []);
}

function testResponsesPayloadAddsOnlyTheAuthorizedWebSearchTool() {
  const payload = chatService.buildResponsesPayload('search-model', [
    { role: 'user', content: '搜索最新的人工智能新闻' },
  ], { stream: true, webSearch: true });
  assert.deepStrictEqual(payload.tools, [{ type: 'web_search' }]);
  assert.strictEqual(payload.stream, true);

  const plan = dispatchContract.compileDispatchContract({
    operation: 'web_search',
    input: '搜索最新的人工智能新闻',
  });
  assert.strictEqual(dispatchContract.assertPayloadMatchesDispatchContract(plan, {
    payload,
    transportApi: 'responses',
    enforceContextPolicy: true,
  }), true);
  assert.throws(() => dispatchContract.assertPayloadMatchesDispatchContract(plan, {
    payload: { ...payload, tools: [] },
    transportApi: 'responses',
    enforceContextPolicy: true,
  }), error => error.code === 'EXECUTION_CONTEXT_TOOL_MISMATCH');
}

function testOrdinaryChatCannotInjectWebSearchTool() {
  const plan = dispatchContract.compileDispatchContract({
    operation: 'plain_chat',
    input: '解释一下什么是闭包',
  });
  const payload = chatService.buildResponsesPayload('chat-model', [
    { role: 'user', content: '解释一下什么是闭包' },
  ], { stream: true, webSearch: true });
  assert.throws(() => dispatchContract.assertPayloadMatchesDispatchContract(plan, {
    payload,
    transportApi: 'responses',
    enforceContextPolicy: true,
  }), error => error.code === 'EXECUTION_CONTEXT_CONTROL_FORBIDDEN');
}

function testUnsupportedProviderGetsExplicitWebSearchError() {
  const job = { payload: { tools: [{ type: 'web_search' }] } };
  assert.strictEqual(
    normalizeWebSearchJobError(job, new Error('Unknown tool: web_search')),
    '当前 Endpoint 或模型不支持 Responses API 的 web_search 工具，请更换支持联网搜索的模型或服务。',
  );
  assert.strictEqual(
    normalizeWebSearchJobError({ payload: {} }, new Error('upstream failed')),
    'upstream failed',
  );
}

module.exports = [
  testWebSearchCapabilityIsRegistered,
  testAgentToolRuntimeAdvertisesWebSearchUnlessDisabled,
  testResponsesPayloadAddsOnlyTheAuthorizedWebSearchTool,
  testOrdinaryChatCannotInjectWebSearchTool,
  testUnsupportedProviderGetsExplicitWebSearchError,
];
