'use strict';

const assert = require('assert');
const JSZip = require('jszip');
const contract = require('../../shared/agent-contract');
const { createAgentJob, runAgentJob } = require('../../server/jobs/agent');
const { buildAgentInput } = require('../../server/services/agent/responses-driver.service');
const { prepareAgentRequestForModel } = require('../../server/services/agent/document-text.service');

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function makeRequest(resources) {
  return contract.assertAgentRunRequest({
    schema_version: 'agent_run.v1',
    model: { chat: 'gpt-test' },
    messages: [{ role: 'user', content: 'What is this?' }],
    resources,
    mode: 'auto',
    capabilities: { webSearch: false, images: false, mcp: { enabled: false } },
    options: { reasoningEnabled: false },
  });
}

async function docxDataUrl(xml) {
  const zip = new JSZip();
  zip.file('word/document.xml', xml);
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return `data:${DOCX_MIME};base64,${buffer.toString('base64')}`;
}

function sampleDocumentXml() {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>',
    '<w:p><w:r><w:t>CIAM OAuth2 Integration Manual</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>Field &amp; Value</w:t></w:r></w:p>',
    '<w:tbl><w:tr>',
    '<w:tc><w:p><w:r><w:t>Endpoint</w:t></w:r></w:p></w:tc>',
    '<w:tc><w:p><w:r><w:t>https://example.test/oauth</w:t></w:r></w:p></w:tc>',
    '</w:tr></w:tbl>',
    '<w:p><w:r><w:instrText> HYPERLINK "https://hidden.example" </w:instrText><w:t>Visible link</w:t></w:r></w:p>',
    '</w:body></w:document>',
  ].join('');
}

async function testPrepareAgentRequestConvertsDocxToReadableText() {
  const data = await docxDataUrl(sampleDocumentXml());
  const request = makeRequest([{
    id: 'file_current_1',
    type: 'file',
    name: 'manual.docx',
    mime: DOCX_MIME,
    source: 'current',
    data,
  }]);
  const prepared = await prepareAgentRequestForModel(request);
  const resource = prepared.resources[0];
  assert.strictEqual(resource.data, undefined, 'docx bytes must not stay as native input_file data');
  assert.ok(resource.text.includes('CIAM OAuth2 Integration Manual'));
  assert.ok(resource.text.includes('Field & Value'));
  assert.ok(resource.text.includes('Endpoint'));
  assert.ok(resource.text.includes('Visible link'));
  assert.ok(!resource.text.includes('HYPERLINK'), 'field instructions must not leak into document text');
  const serialized = JSON.stringify(buildAgentInput(prepared));
  assert.ok(serialized.includes('input_text'), 'docx text must reach the model as input_text');
  assert.ok(!serialized.includes('input_file'), 'docx content must not be sent as input_file');
}

async function testPrepareAgentRequestKeepsUnsupportedDocumentAsNativeFile() {
  const data = 'data:application/pdf;base64,AAAA';
  const request = makeRequest([{
    id: 'file_current_1',
    type: 'file',
    name: 'manual.pdf',
    mime: 'application/pdf',
    source: 'current',
    data,
  }]);
  const prepared = await prepareAgentRequestForModel(request);
  assert.strictEqual(prepared, request, 'non-docx resources must remain unchanged');
  assert.ok(JSON.stringify(buildAgentInput(prepared)).includes('input_file'));
}

async function testPrepareAgentRequestMarksInvalidDocxUnavailableAndKeepsNativeFile() {
  const data = `data:${DOCX_MIME};base64,${Buffer.from('not-a-zip').toString('base64')}`;
  const request = makeRequest([{
    id: 'file_current_1',
    type: 'file',
    name: 'broken.docx',
    mime: DOCX_MIME,
    source: 'current',
    data,
  }]);
  const prepared = await prepareAgentRequestForModel(request);
  assert.strictEqual(prepared.resources[0].textUnavailable, true, 'invalid docx data must be explicitly unavailable');
  assert.strictEqual(prepared.resources[0].data, data, 'the native input_file bytes must remain available to the model');
  assert.ok(JSON.stringify(buildAgentInput(prepared)).includes('input_file'));
  assert.ok(JSON.stringify(buildAgentInput(prepared)).includes('文件正文无法在服务端提取'));
}

async function testRunAgentJobConvertsDocxBeforeKernelStarts() {
  const data = await docxDataUrl(sampleDocumentXml());
  const request = makeRequest([{
    id: 'file_current_1',
    type: 'file',
    name: 'manual.docx',
    mime: DOCX_MIME,
    source: 'current',
    data,
  }]);
  const job = createAgentJob('agentjob-docx000001', {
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
  assert.ok(captured.resources[0].text.includes('CIAM OAuth2 Integration Manual'));
  assert.strictEqual(captured.resources[0].data, undefined);
  assert.ok(!JSON.stringify(buildAgentInput(captured)).includes('input_file'));
}

module.exports = [
  testPrepareAgentRequestConvertsDocxToReadableText,
  testPrepareAgentRequestKeepsUnsupportedDocumentAsNativeFile,
  testPrepareAgentRequestMarksInvalidDocxUnavailableAndKeepsNativeFile,
  testRunAgentJobConvertsDocxBeforeKernelStarts,
];