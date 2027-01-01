'use strict';

const assert = require('assert');
const agentService = require('../../client/services/agent-service');

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

async function testStartAgentJobPostsProtocolBody() {
  let captured = null;
  const request = {
    schema_version: 'agent_run.v1',
    model: { chat: 'gpt-5' },
    messages: [{ role: 'user', content: 'hello' }],
    resources: [],
  };
  const result = await agentService.startAgentJob({
    jobId: 'agentjob-test-start',
    submissionId: 'submit-1',
    config: { baseUrl: 'https://upstream.test/v1', apiKey: 'secret-key' },
    headers: { 'X-Test': '1' },
    request,
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return jsonResponse(202, { id: 'agentjob-test-start', status: 'running' });
    },
    parseResponseJson: response => response.json(),
  });

  assert.strictEqual(result.id, 'agentjob-test-start');
  assert.strictEqual(captured.url, '/api/agent-jobs');
  assert.strictEqual(captured.init.method, 'POST');
  assert.strictEqual(captured.init.headers['Content-Type'], 'application/json');
  const body = JSON.parse(captured.init.body);
  assert.strictEqual(body.jobId, 'agentjob-test-start');
  assert.strictEqual(body.submissionId, 'submit-1');
  assert.strictEqual(body.baseUrl, 'https://upstream.test/v1');
  assert.strictEqual(body.apiKey, 'secret-key');
  assert.deepStrictEqual(body.headers, { 'X-Test': '1' });
  assert.deepStrictEqual(body.request, request);
}

async function testAgentServiceEndpointsAndArtifactConversion() {
  assert.match(agentService.makeClientAgentJobId(), /^agentjob-[a-z0-9]+$/);

  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' });
    if (url.includes('/artifacts/')) {
      return {
        ok: true,
        status: 200,
        blob: async () => ({ type: 'image/png', arrayBuffer: async () => new Uint8Array([1, 2, 3]) }),
      };
    }
    return jsonResponse(200, { id: 'agentjob-endpoint', status: 'running' });
  };

  await agentService.getAgentJob({ jobId: 'agentjob-endpoint', fetchImpl });
  await agentService.abortAgentJob({ jobId: 'agentjob-endpoint', fetchImpl });
  await agentService.disposeAgentJob({ jobId: 'agentjob-endpoint', fetchImpl });
  const blob = await agentService.getAgentArtifact({
    jobId: 'agentjob-endpoint',
    artifactId: 'artifact-1',
    fetchImpl,
  });
  const dataUrl = await agentService.blobToDataUrl(blob, 'image/png');

  assert.deepStrictEqual(calls, [
    { url: '/api/agent-jobs/agentjob-endpoint', method: 'GET' },
    { url: '/api/agent-jobs/agentjob-endpoint/abort', method: 'POST' },
    { url: '/api/agent-jobs/agentjob-endpoint', method: 'DELETE' },
    { url: '/api/agent-jobs/agentjob-endpoint/artifacts/artifact-1', method: 'GET' },
  ]);
  assert.strictEqual(dataUrl, 'data:image/png;base64,AQID');
}

async function testAgentServiceNormalizesRejectedRequests() {
  await assert.rejects(
    agentService.getAgentJob({
      jobId: 'agentjob-denied',
      fetchImpl: async () => jsonResponse(403, { error: { code: 'AGENT_FORBIDDEN', message: '无权访问该任务' } }),
      parseResponseJson: response => response.json(),
      normalizeError: (_error, payload) => payload?.error?.message || '失败',
    }),
    error => {
      assert.strictEqual(error.message, '无权访问该任务');
      assert.strictEqual(error.statusCode, 403);
      assert.strictEqual(error.status, 403);
      assert.strictEqual(error.code, 'AGENT_FORBIDDEN');
      assert.strictEqual(error.retryable, false);
      return true;
    },
  );
}


async function testSubmitAgentResourcesPostsScopedPayload() {
  let captured = null;
  const resources = [{ id: 'img_current_1', data: 'data:image/png;base64,AAAA', mime: 'image/png' }];
  const result = await agentService.submitAgentResources({
    jobId: 'agentjob-test-resource',
    requestId: 'resource-req-1',
    resources,
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return jsonResponse(200, { accepted: true, requestId: 'resource-req-1', remainingCount: 0 });
    },
    parseResponseJson: response => response.json(),
  });
  assert.deepStrictEqual(result, { accepted: true, requestId: 'resource-req-1', remainingCount: 0 });
  assert.strictEqual(captured.url, '/api/agent-jobs/agentjob-test-resource/resources');
  assert.strictEqual(captured.init.method, 'POST');
  assert.strictEqual(captured.init.headers['Content-Type'], 'application/json');
  assert.deepStrictEqual(JSON.parse(captured.init.body), {
    requestId: 'resource-req-1',
    resources,
  });

  await assert.rejects(
    agentService.submitAgentResources({
      jobId: 'agentjob-test-resource',
      requestId: 'resource-req-expired',
      resources,
      fetchImpl: async () => jsonResponse(409, {
        error: { code: 'AGENT_RESOURCE_REQUEST_EXPIRED', message: '附件请求已过期' },
      }),
      parseResponseJson: response => response.json(),
      normalizeError: (_error, payload) => payload?.error?.message || '失败',
    }),
    error => {
      assert.strictEqual(error.message, '附件请求已过期');
      assert.strictEqual(error.code, 'AGENT_RESOURCE_REQUEST_EXPIRED');
      assert.strictEqual(error.statusCode, 409);
      assert.strictEqual(error.status, 409);
      assert.strictEqual(error.retryable, false);
      return true;
    },
  );
  await assert.rejects(
    agentService.submitAgentResources({ jobId: 'agentjob-test-resource', requestId: '', resources }),
    /requestId is required/,
  );
}

async function testAgentServicePostsFollowUpRequestWithReasoning() {
  let captured = null;
  const result = await agentService.generateFollowUpSuggestions({
    config: { baseUrl: 'https://upstream.test/v1', apiKey: 'secret-key' },
    headers: { 'X-Test': '1' },
    model: 'agent-model',
    messages: [{ role: 'user', content: '查一下当前任务。' }],
    finalText: '当前任务已完成初步排查。',
    reasoningEnabled: true,
    reasoningEffort: 'high',
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return jsonResponse(200, { suggestions: ['最相关', '次相关', '第三相关', '第四相关'] });
    },
    parseResponseJson: response => response.json(),
  });

  assert.deepStrictEqual(result, ['最相关', '次相关', '第三相关', '第四相关']);
  assert.strictEqual(captured.url, '/api/agent-follow-ups');
  assert.strictEqual(captured.init.method, 'POST');
  assert.strictEqual(captured.init.headers['Content-Type'], 'application/json');
  assert.deepStrictEqual(JSON.parse(captured.init.body), {
    baseUrl: 'https://upstream.test/v1',
    apiKey: 'secret-key',
    headers: { 'X-Test': '1' },
    model: 'agent-model',
    messages: [{ role: 'user', content: '查一下当前任务。' }],
    finalText: '当前任务已完成初步排查。',
    reasoningEnabled: true,
    reasoningEffort: 'high',
  });
}

module.exports = [
  testStartAgentJobPostsProtocolBody,
  testAgentServiceEndpointsAndArtifactConversion,
  testAgentServiceNormalizesRejectedRequests,
  testSubmitAgentResourcesPostsScopedPayload,
  testAgentServicePostsFollowUpRequestWithReasoning,
];
