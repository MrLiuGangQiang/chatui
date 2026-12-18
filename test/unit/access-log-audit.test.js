'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { proxyAccessAudit } = require('../../server/jobs/common');
const { createAccessLogger } = require('../../server/logging/access-log');

function testProxyAccessAuditCorrelatesStructuredStagesWithoutPromptOrCredentials() {
  const audit = proxyAccessAudit({
    requestPurpose: 'final_execution',
    submissionId: 'submit-20260817-abc',
    apiKey: 'sk-should-never-appear',
    headers: { Authorization: 'Bearer secret-token' },
    payload: {
      model: 'chat-model',
      input: [{ role: 'user', content: '画一个中国美女 一个俄罗斯美女 给我两个图' }],
      text: { format: { name: 'chatui_agent_response_v1' } },
    },
  });

  assert.deepStrictEqual(audit, {
    request_purpose: 'final_execution',
    submission_id: 'submit-20260817-abc',
    model: 'chat-model',
    response_format: 'chatui_agent_response_v1',
  });
  const serialized = JSON.stringify(audit);
  assert.doesNotMatch(serialized, /中国美女|俄罗斯美女|sk-should-never-appear|secret-token/);
}

async function testAccessLogWritesTheSafeProxyAuditFields() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-access-audit-'));
  try {
    const logger = createAccessLogger({ root, enabled: true, maxBytes: 1024 * 1024, rotations: 1 });
    const written = logger.log({
      method: 'POST',
      url: '/api/responses',
      headers: {},
      _accessAudit: {
        request_purpose: 'final_execution',
        submission_id: 'submit-audit-1',
        model: 'chat-model',
        response_format: 'chatui_agent_response_v1',
      },
    }, {}, { statusCode: 200, route: 'proxy', traceId: 'trace-audit-1' });
    assert.strictEqual(written, true);
    await logger.flush();

    const [line] = fs.readFileSync(path.join(root, 'temp', 'logs', 'access.ndjson'), 'utf8')
      .trim().split(/\r?\n/).map(entry => JSON.parse(entry));
    assert.strictEqual(line.request_purpose, 'final_execution');
    assert.strictEqual(line.submission_id, 'submit-audit-1');
    assert.strictEqual(line.model, 'chat-model');
    assert.strictEqual(line.response_format, 'chatui_agent_response_v1');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testAccessLogRedactsMcpQueryTokens() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-access-mcp-'));
  try {
    const logger = createAccessLogger({ root, enabled: true, maxBytes: 1024 * 1024, rotations: 1 });
    const written = logger.log({
      method: 'POST',
      url: '/api/mcp?token=plain-user-token',
      pathname: '/api/mcp',
      headers: {},
    }, {}, { statusCode: 401, route: 'mcp' });
    assert.strictEqual(written, true);
    await logger.flush();

    const [line] = fs.readFileSync(path.join(root, 'temp', 'logs', 'access.ndjson'), 'utf8')
      .trim().split(/\r?\n/).map(entry => JSON.parse(entry));
    assert.strictEqual(line.query, '[redacted]');
    assert.doesNotMatch(JSON.stringify(line), /plain-user-token/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testProxyAccessAuditDropsRetiredRoutePurposeAndRepairFields() {
  const audit = proxyAccessAudit({
    requestPurpose: 'route_repair',
    submissionId: 'submit-retired-purpose',
    repairReasons: [
      { code: 'quoted_evidence_requires_followup', message: 'model-facing prose must never be audited' },
      'route_intent_invalid',
    ],
    payload: { model: 'chat-model' },
  });
  assert.deepStrictEqual(audit, {
    submission_id: 'submit-retired-purpose',
    model: 'chat-model',
  });
  assert.strictEqual(Object.hasOwn(audit, 'request_purpose'), false);
  assert.strictEqual(Object.hasOwn(audit, 'repair_reasons'), false);
}

async function testAccessLogDropsRetiredRepairFields() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-access-retired-'));
  try {
    const logger = createAccessLogger({ root, enabled: true, maxBytes: 1024 * 1024, rotations: 1 });
    const written = logger.log({
      method: 'POST', url: '/api/responses', headers: {},
      _accessAudit: {
        request_purpose: 'final_execution',
        submission_id: 'submit-clean-2',
        model: 'chat-model',
        response_format: 'chatui_agent_response_v1',
        repair_reasons: 'retired_route_code',
      },
    }, {}, { statusCode: 200, route: 'proxy', traceId: 'trace-clean-2' });
    assert.strictEqual(written, true);
    await logger.flush();
    const [line] = fs.readFileSync(path.join(root, 'temp', 'logs', 'access.ndjson'), 'utf8')
      .trim().split(/\r?\n/).map(entry => JSON.parse(entry));
    assert.strictEqual(line.request_purpose, 'final_execution');
    assert.strictEqual(Object.hasOwn(line, 'repair_reasons'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

module.exports = [
  testProxyAccessAuditCorrelatesStructuredStagesWithoutPromptOrCredentials,
  testAccessLogWritesTheSafeProxyAuditFields,
  testAccessLogRedactsMcpQueryTokens,
  testProxyAccessAuditDropsRetiredRoutePurposeAndRepairFields,
  testAccessLogDropsRetiredRepairFields,
];
