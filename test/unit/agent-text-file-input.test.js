'use strict';

const assert = require('assert');
const contract = require('../../shared/agent-contract');
const { createAgentJob, runAgentJob } = require('../../server/jobs/agent');
const { prepareAgentRequestForModel } = require('../../server/services/agent/document-text.service');
const {
  AGENT_SYSTEM_PROMPT,
  buildAgentInput,
} = require('../../server/services/agent/responses-driver.service');

function makeRequest(resources) {
  return contract.assertAgentRunRequest({
    schema_version: 'agent_run.v1',
    model: { chat: 'gpt-test' },
    messages: [
      { role: 'user', content: '上一轮问题' },
      { role: 'assistant', content: '上一轮回复，不应被当作本轮文件的总结对象' },
      { role: 'user', content: '总结一下这个结果' },
    ],
    resources,
    mode: 'auto',
    capabilities: { webSearch: false, images: false, mcp: { enabled: false } },
    options: { reasoningEnabled: false },
  });
}

function dataUrl(text, mime) {
  return `data:${mime};base64,${Buffer.from(text, 'utf8').toString('base64')}`;
}

function currentUserText(input) {
  const current = input.at(-1);
  assert.strictEqual(current.role, 'user');
  assert.ok(Array.isArray(current.content), 'current attachments must expand the current user content into parts');
  return current.content
    .filter(part => part.type === 'input_text')
    .map(part => part.text)
    .join('\n');
}

async function testAgentTextFileBecomesPrimaryCurrentTurnEvidence() {
  const content = '最终结果：\n- 收入 120 万元\n- 同比增长 15%';
  const request = makeRequest([{
    id: 'file_current_1',
    type: 'file',
    name: 'result.txt',
    mime: 'text/plain',
    source: 'current',
    data: dataUrl(content, 'text/plain'),
  }]);

  const prepared = await prepareAgentRequestForModel(request);
  assert.strictEqual(prepared.resources[0].data, undefined,
    'readable text files must not rely on upstream native input_file support');
  assert.strictEqual(prepared.resources[0].text, content);

  const input = buildAgentInput(prepared);
  const currentText = currentUserText(input);
  assert.ok(currentText.includes('总结一下这个结果'));
  assert.ok(currentText.includes(content), 'decoded file text must be sent as current-turn inline evidence');
  assert.ok(!JSON.stringify(input.at(-1)).includes('input_file'),
    'decoded text files must not also be sent as native input_file');
  assert.ok(AGENT_SYSTEM_PROMPT.includes('不得把历史截图、历史文件或历史助手回复当成当前任务对象'));
  assert.ok(AGENT_SYSTEM_PROMPT.includes('历史助手回复可能错误或包含幻觉'));
  assert.ok(currentText.includes('不能用历史助手回复或历史附件替代'));
  assert.ok(currentText.includes('若附件正文不可读，必须直接说明，不得猜测'));
  assert.ok(!input.slice(1, -1).some(message => JSON.stringify(message).includes(content)),
    'file text must belong to the current user turn rather than previous history');
}

async function testAgentCsvAttachmentWithGenericMimeIsDecodedIntoInlineText() {
  const content = '区域,销售额\n华东,120\n华南,95';
  const request = makeRequest([{
    id: 'file_current_2',
    type: 'file',
    name: 'sales.csv',
    mime: 'application/octet-stream',
    source: 'current',
    data: dataUrl(content, 'application/octet-stream'),
  }]);

  const prepared = await prepareAgentRequestForModel(request);
  assert.strictEqual(prepared.resources[0].data, undefined);
  assert.strictEqual(prepared.resources[0].text, content);
  const serialized = JSON.stringify(buildAgentInput(prepared));
  assert.ok(serialized.includes('华东,120'));
  assert.ok(!serialized.includes('input_file'));
}

async function testRunAgentJobDecodesTextFileBeforeKernelStarts() {
  const content = '最终结果：\n- 收入 120 万元\n- 同比增长 15%';
  const request = makeRequest([{
    id: 'file_current_4',
    type: 'file',
    name: 'result.txt',
    mime: 'text/plain',
    source: 'current',
    data: dataUrl(content, 'text/plain'),
  }]);
  const job = createAgentJob('agentjob-text000001', {
    request,
    baseUrl: 'https://api.example.com/v1',
    apiKey: '',
    extraHeaders: {},
  });
  let captured = null;
  await runAgentJob(job, {
    createDriver: () => ({}),
    createRuntime: () => ({
      listTools: () => ({ functionTools: [], providerTools: [] }),
      execute: async () => { throw new Error('unused'); },
    }),
    runKernel: async ({ request: preparedRequest }) => {
      captured = preparedRequest;
      return {
        status: 'done',
        text: 'done',
        reasoning: '',
        trace: contract.createAgentTrace({ title: 'done', status: 'ready' }),
        rounds: 1,
        toolCalls: 0,
      };
    },
  });
  assert.strictEqual(job.status, 'done');
  assert.ok(captured, 'kernel must receive the prepared request');
  assert.strictEqual(captured.resources[0].data, undefined);
  assert.strictEqual(captured.resources[0].text, content);
  const input = buildAgentInput(captured);
  assert.ok(currentUserText(input).includes(content));
  assert.ok(!JSON.stringify(input.at(-1)).includes('input_file'));
}

async function testUnreadableBinaryAttachmentFailsClosedWithoutReplacingCurrentRequestWithHistory() {
  const pdfData = 'data:application/pdf;base64,AAAA';
  const request = makeRequest([{
    id: 'file_current_3',
    type: 'file',
    name: 'scan.pdf',
    mime: 'application/pdf',
    source: 'current',
    data: pdfData,
  }]);

  const prepared = await prepareAgentRequestForModel(request);
  assert.strictEqual(prepared.resources[0].data, pdfData,
    'unsupported binary formats must remain native input_file rather than being dropped');
  const input = buildAgentInput(prepared);
  const currentText = currentUserText(input);
  assert.ok(JSON.stringify(input.at(-1)).includes('input_file'));
  assert.ok(currentText.includes('若附件正文不可读，必须直接说明，不得猜测'));
  assert.ok(currentText.includes('不能用历史助手回复或历史附件替代'));
}

async function testAgentFileEvidenceReportsPerFileTruncationAndBudgetOmission() {
  const resources = [
    { id: 'file_budget_a', type: 'file', name: 'a.txt', mime: 'text/plain', source: 'current', data: dataUrl('A'.repeat(60001), 'text/plain') },
    { id: 'file_budget_b', type: 'file', name: 'b.txt', mime: 'text/plain', source: 'current', data: dataUrl('B'.repeat(60001), 'text/plain') },
    { id: 'file_budget_c', type: 'file', name: 'c.txt', mime: 'text/plain', source: 'current', data: dataUrl('C'.repeat(60001), 'text/plain') },
  ];
  const request = makeRequest(resources);
  const prepared = await prepareAgentRequestForModel(request);
  assert.strictEqual(prepared.resources[0].textMeta.totalChars, 60001);
  assert.strictEqual(prepared.resources[0].textMeta.keptChars, 60000);
  assert.strictEqual(prepared.resources[0].textMeta.truncated, true);

  const currentText = currentUserText(buildAgentInput(prepared));
  assert.ok(currentText.includes('file_budget_a'));
  assert.ok(currentText.includes('file_budget_b'));
  assert.ok(currentText.includes('file_budget_c'), 'a budget-omitted file must still be identifiable in the current turn');
  assert.ok(currentText.includes('文件正文未纳入本轮上下文'), 'budget omission must be explicit');
  assert.ok(!currentText.includes('C'.repeat(100)), 'the third file body must not be silently injected after the evidence budget is exhausted');
  assert.ok((currentText.match(/文件内容已截断/g) || []).length >= 2, 'each truncated file must carry its own truncation marker');
}

async function testUnreadableConvertibleFileIsExplicitlyMarked() {
  const brokenDocx = 'data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,AAAA';
  const request = makeRequest([{
    id: 'file_broken_docx',
    type: 'file',
    name: 'broken.docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    source: 'current',
    data: brokenDocx,
  }]);
  const prepared = await prepareAgentRequestForModel(request);
  assert.strictEqual(prepared.resources[0].textUnavailable, true);
  assert.strictEqual(prepared.resources[0].data, brokenDocx);
  const input = buildAgentInput(prepared);
  const currentText = currentUserText(input);
  assert.ok(currentText.includes('文件正文无法在服务端提取'));
  assert.ok(JSON.stringify(input.at(-1)).includes('input_file'));
}

module.exports = [
  testAgentTextFileBecomesPrimaryCurrentTurnEvidence,
  testAgentCsvAttachmentWithGenericMimeIsDecodedIntoInlineText,
  testRunAgentJobDecodesTextFileBeforeKernelStarts,
  testUnreadableBinaryAttachmentFailsClosedWithoutReplacingCurrentRequestWithHistory,
  testAgentFileEvidenceReportsPerFileTruncationAndBudgetOmission,
  testUnreadableConvertibleFileIsExplicitlyMarked,
];
