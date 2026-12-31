'use strict';

const assert = require('assert');
const JSZip = require('jszip');
const contract = require('../../shared/agent-contract');
const agentWorkflow = require('../../client/app/agent-workflow');
const messageRecords = require('../../client/app/message-records');
const { prepareAgentRequestForModel } = require('../../server/services/agent/document-text.service');
const { AGENT_SYSTEM_PROMPT, buildAgentInput, buildTurnTools } = require('../../server/services/agent/responses-driver.service');
const { createResourceToolAdapter } = require('../../server/services/agent/tools/resource.tool');

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const TERMINAL_DATA_URL = 'data:image/png;base64,iVBORw0KGgoVEVSTUlOQUw=';

function applyLoadedResource(request, resourceId, payload) {
  return {
    ...request,
    resources: request.resources.map(resource => {
      if (resource.id !== resourceId) return resource;
      const loaded = { ...resource, ...(payload || {}) };
      delete loaded.deferred;
      return loaded;
    }),
  };
}

async function docxDataUrl(text) {
  const zip = new JSZip();
  zip.file('word/document.xml', [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>',
    `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`,
    '</w:body></w:document>',
  ].join(''));
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return `data:${DOCX_MIME};base64,${buffer.toString('base64')}`;
}

function imageContext(name, referenceId, messageId) {
  return JSON.stringify({
    target: 'uploaded',
    referenceId,
    attachments: [{
      id: `img_${referenceId}_1`,
      name,
      type: 'image/png',
      src: `indexeddb://${messageId}-${name}`,
      referenceId,
      sourceIndex: 1,
      ordinal: 1,
    }],
  });
}

function attachmentContext(names) {
  return JSON.stringify({
    attachments: names.map((name, index) => ({
      id: `att_${index + 1}`,
      name,
      type: name.endsWith('.docx') ? DOCX_MIME : 'image/png',
      size: name.endsWith('.docx') ? 1024 : 128,
      src: `indexeddb://attachment-${index + 1}-${name}`,
      persistedSrc: `indexeddb://attachment-${index + 1}-${name}`,
      ...(name.endsWith('.docx') ? { inputFile: true, text: '' } : {}),
    })),
  });
}

function buildSession(messageCount) {
  const messages = Array.from({ length: messageCount }, (_, index) => index % 2 === 0
    ? { role: 'user', content: `用户问题 ${index}`, rawText: `用户问题 ${index}`, messageIndex: String(index) }
    : { role: 'assistant', content: `助手回答 ${index}`, rawText: `助手回答 ${index}`, responseIndex: String(index) });
  return { id: 'session-context-assembly', messages, display: [] };
}

function makeDeps(session, { uploadedContext = null, docDataUrl = '', terminalScreenshotSeen, counters = null } = {}) {
  const state = {
    activeSessionId: session.id,
    sessions: [session],
    messages: session.messages,
    models: ['gpt-test'],
    activeRuns: new Map(),
    stoppedSessions: new Map(),
    resumingJobs: new Set(),
    followingAgentJobs: new Set(),
    disposedSessionIds: new Set(),
    pageUnloading: false,
    autoMode: true,
    mode: 'auto',
  };
  return {
    state,
    getConfig: () => ({ baseUrl: 'https://upstream.test/v1', chatModel: 'gpt-test', imageModel: 'gpt-image-test' }),
    getSessionChatModel: () => 'gpt-test',
    getEffectiveImageStylePrompt: () => '',
    captureReasoningRequestSettings: () => ({ enabled: false, effort: 'none' }),
    pluginWorkflow: { shouldPrefetchForAgent: () => false },
    pluginService: { clientTokens: () => ({}) },
    sessionStorage: { getItem: () => null },
    prepareChatAttachments: async list => {
      if (counters) counters.prepare = (counters.prepare || 0) + 1;
      return list.map(item => item.name === '引言.docx'
        ? { ...item, inputFile: true, fileData: docDataUrl, text: '' }
        : item);
    },
    restoreUserAttachmentsFromContext: async context => {
      if (counters) counters.restoreUser = (counters.restoreUser || 0) + 1;
      return (context?.attachments || [])
        .filter(item => item?.name === '引言.docx')
        .map(item => ({
          ...item,
          type: DOCX_MIME,
          inputFile: true,
          file: { name: item.name, type: DOCX_MIME, size: Number(item.size) || 1024 },
          text: '',
        }));
    },
    getLatestUploadedImageContext: () => uploadedContext,
    getPreviousImageAttachments: async () => [],
    restoreImageAttachmentsFromContext: async context => {
      if (counters) counters.restoreImage = (counters.restoreImage || 0) + 1;
      if (terminalScreenshotSeen) terminalScreenshotSeen.count += 1;
      return (context?.attachments || []).map(item => ({
        ...item,
        name: String(item.name || 'image.png').replace(/^indexeddb:\/\/.*-/, ''),
        type: 'image/png',
        dataUrl: TERMINAL_DATA_URL,
        src: TERMINAL_DATA_URL,
        text: '',
      }));
    },
    imageRefToDataUrl: async value => {
      if (counters) counters.imageRef = (counters.imageRef || 0) + 1;
      return value;
    },
    imageSrcSize: async () => {
      if (counters) counters.imageSize = (counters.imageSize || 0) + 1;
      return { width: 100, height: 100 };
    },
  };
}

async function testAgentDocumentFollowUpUsesDocumentNotStaleScreenshot() {
  const session = buildSession(32);
  session.messages[0] = {
    ...session.messages[0],
    imageContext: imageContext('ui.png', 'imgref_uploaded_0', 'm0'),
    attachmentContext: attachmentContext(['ui.png']),
  };
  session.messages[17] = {
    ...session.messages[17],
    role: 'user',
    messageIndex: '17',
    responseIndex: undefined,
    content: '这是什么',
    rawText: '这是什么',
    imageContext: imageContext('屏幕截图 2026-08-08 140830.png', 'imgref_uploaded_17', 'm17'),
    attachmentContext: attachmentContext(['屏幕截图 2026-08-08 140830.png']),
  };
  session.messages[18] = {
    ...session.messages[18],
    role: 'assistant',
    responseIndex: '18',
    messageIndex: undefined,
    content: '这是一张终端截图。',
    rawText: '这是一张终端截图。',
  };
  const docDataUrl = await docxDataUrl('唯一文档内容：AI 选品与销售预测需求说明书。');
  session.messages[27] = {
    ...session.messages[27],
    role: 'user',
    messageIndex: '27',
    responseIndex: undefined,
    content: '总结一下这个\n\n[file name=引言.docx]',
    rawText: '总结一下这个',
    attachmentContext: attachmentContext(['引言.docx']),
  };
  session.messages[28] = {
    ...session.messages[28],
    role: 'assistant',
    responseIndex: '28',
    messageIndex: undefined,
    content: '这是文档摘要。',
    rawText: '这是文档摘要。',
  };
  session.messages[31] = {
    ...session.messages[31],
    role: 'user',
    content: '总结下我的文档',
    rawText: '总结下我的文档',
    messageIndex: '31',
    responseIndex: undefined,
  };
  const uploadedContext = JSON.parse(session.messages[17].imageContext);
  let screenshotSeen = 0;
  const workflow = agentWorkflow.createAgentWorkflow(makeDeps(session, {
    uploadedContext,
    docDataUrl,
    terminalScreenshotSeen: { get count() { return screenshotSeen; }, set count(value) { screenshotSeen = value; } },
  }));

  const prepared = await workflow.buildAgentRequest({
    sessionId: session.id,
    promptText: '总结下我的文档',
    rawPromptText: '总结下我的文档',
    currentUserMessageIndex: 31,
    responseIndex: 32,
  });

  const documentResource = prepared.request.resources.find(resource => resource.source === 'history' && resource.name === '引言.docx');
  assert.ok(
    documentResource,
    'the recently uploaded document must stay available as a historical attachment',
  );
  assert.ok(prepared.request.resources.every(resource => resource.deferred === true));
  assert.ok(!JSON.stringify(prepared.request).includes('唯一文档内容'),
    'intent understanding must receive document metadata without the document body');
  assert.ok(!JSON.stringify(prepared.request).includes('VEVSTUlOQUw'));
  assert.ok(
    prepared.request.resources.every(resource => !JSON.stringify(resource).includes('VEVSTUlOQUw')),
    'an old screenshot outside the recent visual turn must not be reattached as current evidence',
  );
  assert.strictEqual(screenshotSeen, 0, 'stale screenshot blobs must not be restored for an unrelated document follow-up');

  const loaded = await prepared.resourceLoaders.get(documentResource.id)();
  assert.ok(loaded.data || loaded.text, 'the requested document must be materialized only on demand');
  assert.strictEqual(screenshotSeen, 0, 'loading the document must not materialize unrelated image context');
  const serverRequest = await prepareAgentRequestForModel(
    applyLoadedResource(prepared.request, documentResource.id, loaded),
  );
  const input = buildAgentInput(serverRequest);

  const current = input.at(-1);
  assert.strictEqual(current.role, 'user');
  assert.ok(!Array.isArray(current.content) || current.content.every(part => part.type !== 'input_image'),
    'the current user turn must not receive the old screenshot as current-turn image evidence');
  assert.ok(
    input.some(message => Array.isArray(message.content)
      && message.content.some(part => part.type === 'input_text'
        && part.text.includes('唯一文档内容')
        && part.text.includes('历史文件附件'))),
    'the historical document content must be attached to its original user turn',
  );
  assert.ok(!JSON.stringify(input).includes('VEVSTUlOQUw'), 'stale screenshot bytes must not be sent to the model');
}

async function testContextRecallAndSummaryKeepHistoricalFileAnchored() {
  const docDataUrl = await docxDataUrl('唯一文档内容：历史文档在新一轮追问中仍需锚定原始轮次。');
  const filler = char => char.repeat(30000);
  const session = {
    id: 'session-recall-history-file',
    messages: [
      { role: 'user', content: '先给我几个迁移方案\n' + filler('a'), messageIndex: '0' },
      {
        role: 'assistant',
        content: '有三种方案：\n1. 停机迁移\n2. 增量同步并保留回滚记录\n3. 双写迁移\n' + filler('b'),
      },
      { role: 'user', content: '历史长文一\n' + filler('c'), messageIndex: '2' },
      { role: 'assistant', content: '历史长文二\n' + filler('d') },
      { role: 'user', content: '历史长文三\n' + filler('e'), messageIndex: '4' },
      { role: 'assistant', content: '历史长文四\n' + filler('f') },
      { role: 'user', content: '历史长文五\n' + filler('g'), messageIndex: '6' },
      { role: 'assistant', content: '历史长文六\n' + filler('h') },
      {
        role: 'user',
        content: '总结一下这个\n\n[file name=引言.docx]',
        rawText: '总结一下这个',
        messageIndex: '8',
        attachmentContext: attachmentContext(['引言.docx']),
      },
      { role: 'assistant', content: '这是文档摘要。', responseIndex: '9' },
      { role: 'user', content: '继续讲下一步', messageIndex: '10' },
      { role: 'assistant', content: '可以继续完善。', responseIndex: '11' },
      { role: 'user', content: '还有别的吗', messageIndex: '12' },
      { role: 'assistant', content: '暂时没有。', responseIndex: '13' },
      {
        role: 'user',
        content: '继续改之前说的第二种方案',
        rawText: '继续改之前说的第二种方案',
        messageIndex: '14',
      },
    ],
    display: [],
  };
  const deps = makeDeps(session, { docDataUrl });
  const originalConfig = deps.getConfig;
  deps.getConfig = () => ({ ...originalConfig(), context: { windowTokens: 8192, summarizeOmitted: true } });
  const workflow = agentWorkflow.createAgentWorkflow(deps);
  const prepared = await workflow.buildAgentRequest({
    sessionId: session.id,
    promptText: '继续改之前说的第二种方案',
    rawPromptText: '继续改之前说的第二种方案',
    currentUserMessageIndex: 14,
    responseIndex: 15,
  });

  const summary = prepared.request.messages.find(message => message.role === 'system');
  assert.ok(summary, 'omitted older history must be represented by a structured summary');
  assert.match(summary.content, /\[较早历史结构化摘要\]/);
  assert.match(summary.content, /增量同步并保留回滚记录/);
  const outboundCurrent = prepared.request.messages.at(-1);
  assert.strictEqual(outboundCurrent.role, 'user');
  assert.match(outboundCurrent.content, /\[历史指代承接/);
  assert.match(outboundCurrent.content, /增量同步并保留回滚记录/);
  const documentResource = prepared.request.resources.find(resource => resource.source === 'history' && resource.name === '引言.docx');
  assert.ok(
    documentResource,
    'the historical document must remain an anchored history resource',
  );
  assert.strictEqual(documentResource.deferred, true);
  assert.ok(!JSON.stringify(prepared.request).includes('唯一文档内容'));

  const loaded = await prepared.resourceLoaders.get(documentResource.id)();
  const serverRequest = await prepareAgentRequestForModel(
    applyLoadedResource(prepared.request, documentResource.id, loaded),
  );
  const input = buildAgentInput(serverRequest);
  const systemText = String(input[0]?.content || '');
  const agentRuleIndex = systemText.indexOf(AGENT_SYSTEM_PROMPT);
  const summaryIndex = systemText.indexOf('<history_summary>\n[较早历史结构化摘要]');
  assert.ok(agentRuleIndex >= 0 && summaryIndex > agentRuleIndex,
    'runtime priority rules must precede the older-history summary');
  const current = input.at(-1);
  assert.strictEqual(current.role, 'user');
  assert.match(JSON.stringify(current), /继续改之前说的第二种方案/);
  assert.ok(!JSON.stringify(current).includes('唯一文档内容'),
    'historical file content must not be promoted into the current turn by context recall');
  assert.ok(!JSON.stringify(current).includes('input_file'),
    'the current turn must not receive the historical document as current-turn evidence');
  assert.ok(
    input.slice(1, -1).some(message => Array.isArray(message.content)
      && message.content.some(part => part.type === 'input_text'
        && part.text.includes('唯一文档内容')
        && part.text.includes('历史文件附件'))),
    'historical document content must stay anchored to its original user turn',
  );
}
async function testUnknownUploadedImageContextDoesNotAttachToLatestUserTurn() {
  const session = buildSession(7);
  session.lastGeneratedImage = { src: 'indexeddb://unmapped', filename: 'unmapped.png' };
  let restoreCount = 0;
  const workflow = agentWorkflow.createAgentWorkflow(makeDeps(session, {
    uploadedContext: {
      referenceId: 'imgref_uploaded_unknown',
      attachments: [{
        id: 'img_unknown_1',
        name: 'unknown.png',
        type: 'image/png',
        src: 'indexeddb://unknown.png',
      }],
    },
    terminalScreenshotSeen: {
      get count() { return restoreCount; },
      set count(value) { restoreCount = value; },
    },
  }));

  const prepared = await workflow.buildAgentRequest({
    sessionId: session.id,
    promptText: '帮我查询工单',
    rawPromptText: '帮我查询工单',
    currentUserMessageIndex: 6,
  });

  assert.ok(
    prepared.request.resources.every(resource => resource.source !== 'history'),
    'an uploaded image without an exact historical turn must not be assigned to a recent user turn',
  );
  assert.strictEqual(restoreCount, 0, 'unanchored image blobs must not be restored');
}

async function testRecentHistoryImageAnchorsToOriginalTurnNotCurrentTurn() {
  const session = buildSession(3);
  session.messages[0] = {
    ...session.messages[0],
    content: '这是什么',
    rawText: '这是什么',
    imageContext: imageContext('terminal.png', 'imgref_uploaded_0', 'm0'),
    attachmentContext: attachmentContext(['terminal.png']),
  };
  session.messages[1] = {
    ...session.messages[1],
    content: '这是一张终端截图。',
    rawText: '这是一张终端截图。',
  };
  session.messages[2] = {
    ...session.messages[2],
    content: '帮我查询工单',
    rawText: '帮我查询工单',
    messageIndex: '2',
  };
  const uploadedContext = JSON.parse(session.messages[0].imageContext);
  const workflow = agentWorkflow.createAgentWorkflow(makeDeps(session, { uploadedContext }));

  const prepared = await workflow.buildAgentRequest({
    sessionId: session.id,
    promptText: '帮我查询工单',
    rawPromptText: '帮我查询工单',
    currentUserMessageIndex: 2,
    responseIndex: 3,
  });

  const historyResource = prepared.request.resources.find(resource => resource.source === 'history' && resource.type === 'image');
  assert.ok(
    historyResource,
    'a recent image should remain available as historical context',
  );
  assert.strictEqual(historyResource.deferred, true);
  const intentInput = buildAgentInput(await prepareAgentRequestForModel(prepared.request));
  assert.ok(!JSON.stringify(intentInput).includes(TERMINAL_DATA_URL),
    'the first intent round must not include historical image bytes');
  const loaded = await prepared.resourceLoaders.get(historyResource.id)();
  assert.strictEqual(loaded.data, TERMINAL_DATA_URL);
  const input = buildAgentInput(await prepareAgentRequestForModel(
    applyLoadedResource(prepared.request, historyResource.id, loaded),
  ));
  const historyUser = input.find(message => message.role === 'user');
  const currentUser = input.filter(message => message.role === 'user').at(-1);
  assert.ok(Array.isArray(historyUser.content)
    && historyUser.content.some(part => part.type === 'input_image' && part.image_url === TERMINAL_DATA_URL),
    'the historical image must be attached to the user turn where it was uploaded');
  assert.ok(!Array.isArray(currentUser.content) || currentUser.content.every(part => part.type !== 'input_image'),
    'the current user turn must not receive the historical image as current-turn evidence');
  const currentText = Array.isArray(currentUser.content)
    ? currentUser.content.filter(part => part.type === 'input_text').map(part => part.text).join('\n')
    : String(currentUser.content || '');
  assert.ok(currentText.includes('帮我查询工单'));
  assert.ok(currentText.includes('历史对话中的附件和助手回复只属于过去'),
    'the current turn must explicitly state that history attachments are not current evidence');
}

async function testMiddleRetryUsesOnlyPriorTurnsAndTargetEvidence() {
  const fileContext = (name, text) => JSON.stringify({
    attachments: [{ id: name, name, type: 'text/plain', size: text.length, text, src: 'indexeddb://' + name }],
  });
  const session = {
    id: 'session-middle-retry-context',
    messages: [
      { role: 'user', content: 'q1', rawText: 'q1', messageIndex: '0', attachmentContext: fileContext('before.txt', 'BEFORE EVIDENCE') },
      { role: 'assistant', content: 'a1', rawText: 'a1', responseIndex: '1' },
      { role: 'user', content: 'q2', rawText: 'q2', messageIndex: '2', attachmentContext: fileContext('target-old.txt', 'TARGET OLD EVIDENCE') },
      { role: 'assistant', content: 'TARGET OLD ANSWER', rawText: 'TARGET OLD ANSWER', responseIndex: '3' },
      { role: 'user', content: 'q3', rawText: 'q3', messageIndex: '4', attachmentContext: fileContext('after.txt', 'AFTER EVIDENCE') },
      { role: 'assistant', content: 'LATER ANSWER', rawText: 'LATER ANSWER', responseIndex: '5' },
    ],
    display: [],
  };
  const deps = makeDeps(session);
  deps.restoreUserAttachmentsFromContext = async context => (context?.attachments || []).map(item => ({ ...item }));
  const workflow = agentWorkflow.createAgentWorkflow(deps);
  const prepared = await workflow.buildAgentRequest({
    sessionId: session.id,
    promptText: 'q2',
    rawPromptText: 'q2',
    currentUserMessageIndex: 2,
    replacementIndex: 2,
    responseIndex: 3,
    attachments: [{ name: 'current.txt', type: 'text/plain', size: 13, text: 'CURRENT TARGET' }],
  });
  const serialized = JSON.stringify(prepared.request);
  assert.ok(serialized.includes('q1') && serialized.includes('a1'));
  assert.ok(!serialized.includes('CURRENT TARGET'), 'current attachment content must stay out of the intent round');
  assert.ok(!serialized.includes('TARGET OLD ANSWER'), 'the replaced answer must not enter its own retry context');
  assert.ok(!serialized.includes('q3') && !serialized.includes('LATER ANSWER'), 'turns after the retry target must not enter the retry context');
  assert.ok(!serialized.includes('BEFORE EVIDENCE'), 'historical attachment content must stay out of the intent round');
  assert.ok(!serialized.includes('TARGET OLD EVIDENCE') && !serialized.includes('AFTER EVIDENCE'), 'target and later attachments must not be injected as history');
  const currentResource = prepared.request.resources.find(resource => resource.source === 'current' && resource.name === 'current.txt');
  const beforeResource = prepared.request.resources.find(resource => resource.source === 'history' && resource.name === 'before.txt');
  assert.ok(currentResource);
  assert.ok(beforeResource);
  assert.ok(prepared.request.resources.every(resource => resource.deferred === true));
  assert.ok(!prepared.request.resources.some(resource => /target-old|after/.test(resource.name)));
  const loadedCurrent = await prepared.resourceLoaders.get(currentResource.id)();
  const loadedBefore = await prepared.resourceLoaders.get(beforeResource.id)();
  const loadedRequest = applyLoadedResource(
    applyLoadedResource(prepared.request, currentResource.id, loadedCurrent),
    beforeResource.id,
    loadedBefore,
  );
  const input = buildAgentInput(await prepareAgentRequestForModel(loadedRequest));
  const inputJson = JSON.stringify(input);
  assert.ok(inputJson.includes('BEFORE EVIDENCE'));
  assert.ok(inputJson.includes('CURRENT TARGET'));
  assert.ok(!inputJson.includes('TARGET OLD ANSWER'));
  assert.ok(!inputJson.includes('AFTER EVIDENCE'));
}

async function testDeferredResourcesLoadOnlyRequestedAttachment() {
  const session = {
    id: 'session-selective-load',
    messages: [
      {
        role: 'user',
        content: '先看历史图',
        rawText: '先看历史图',
        messageIndex: '0',
        imageContext: imageContext('history.png', 'imgref_history', 'm0'),
      },
      { role: 'assistant', content: '已看', rawText: '已看', responseIndex: '1' },
      { role: 'user', content: '现在处理当前图', rawText: '现在处理当前图', messageIndex: '2' },
    ],
    display: [],
  };
  const counters = {};
  const workflow = agentWorkflow.createAgentWorkflow(makeDeps(session, { counters }));
  const prepared = await workflow.buildAgentRequest({
    sessionId: session.id,
    promptText: '现在处理当前图',
    rawPromptText: '现在处理当前图',
    currentUserMessageIndex: 2,
    responseIndex: 3,
    attachments: [{
      name: 'current.png',
      type: 'image/png',
      size: 24,
      dataUrl: TERMINAL_DATA_URL,
      src: 'indexeddb://current.png',
    }],
  });

  assert.deepStrictEqual(prepared.request.resources.map(resource => resource.source), ['current', 'history']);
  assert.ok(prepared.request.resources.every(resource => resource.deferred === true && !resource.data && !resource.text));
  assert.ok(!JSON.stringify(prepared.request).includes('VEVSTUlOQUw'),
    'building the intent request must not embed attachment bytes');
  assert.deepStrictEqual(counters, {}, 'metadata construction must not read or prepare attachment content');

  const currentResource = prepared.request.resources.find(resource => resource.source === 'current');
  const historyResource = prepared.request.resources.find(resource => resource.source === 'history');
  const currentPayload = await prepared.resourceLoaders.get(currentResource.id)();
  assert.strictEqual(currentPayload.data, TERMINAL_DATA_URL);
  assert.ok((counters.prepare || 0) >= 1, 'the current attachment must be prepared when requested');
  assert.strictEqual(counters.restoreImage || 0, 0, 'loading the current image must not touch historical images');

  const historyPayload = await prepared.resourceLoaders.get(historyResource.id)();
  assert.strictEqual(historyPayload.data, TERMINAL_DATA_URL);
  assert.strictEqual(counters.restoreImage, 1, 'the historical image must be read only after it is requested');
}
async function testLatestGeneratedBatchKeepsAllImagesReadable() {
  const generated = Array.from({ length: contract.AGENT_IMAGE_TASK_MAX }, (_, index) => ({
    id: `img_generated_batch_${index + 1}`,
    imageId: `img_generated_batch_${index + 1}`,
    referenceId: 'imgref_generated_batch',
    sourceIndex: index + 1,
    ordinal: index + 1,
    name: `generated-${index + 1}.png`,
    type: 'image/png',
    width: 1024,
    height: 1024,
    src: `indexeddb://generated-${index + 1}.png`,
  }));
  const session = {
    id: 'session-generated-batch-history',
    messages: [
      { id: 'u-generate', role: 'user', content: 'Generate 16 images', rawText: 'Generate 16 images', messageIndex: '0' },
      {
        id: 'a-generate',
        role: 'assistant',
        content: 'Generated 16 images',
        rawText: 'Generated 16 images',
        responseIndex: '1',
        imageContext: JSON.stringify({
          schema_version: 'image_result.v1',
          mode: 'image',
          target: 'previous',
          referenceId: 'imgref_generated_batch',
          attachments: generated,
        }),
      },
      { id: 'u-followup', role: 'user', content: 'What is the second-to-last image?', rawText: 'What is the second-to-last image?', messageIndex: '2' },
    ],
    display: [],
  };
  const deps = makeDeps(session);
  const restoredNames = [];
  const restoreImage = deps.restoreImageAttachmentsFromContext;
  deps.restoreImageAttachmentsFromContext = async context => {
    restoredNames.push(...(context?.attachments || []).map(item => item.name));
    return restoreImage(context);
  };
  const workflow = agentWorkflow.createAgentWorkflow(deps);
  const prepared = await workflow.buildAgentRequest({
    sessionId: session.id,
    promptText: 'What is the second-to-last image?',
    rawPromptText: 'What is the second-to-last image?',
    currentUserMessageIndex: 2,
    responseIndex: 3,
  });
  const historyImages = prepared.request.resources.filter(resource => resource.source === 'history' && resource.type === 'image');
  assert.strictEqual(historyImages.length, contract.AGENT_IMAGE_TASK_MAX,
    'a follow-up must keep every image from the latest maximum-size image batch selectable');
  assert.deepStrictEqual(historyImages.map(resource => resource.sourceIndex),
    Array.from({ length: contract.AGENT_IMAGE_TASK_MAX }, (_, index) => index + 1));
  assert.ok(historyImages.every(resource => resource.deferred === true),
    'history images must remain metadata-only until resource_read requests them');
  assert.ok(!JSON.stringify(prepared.request).includes('VEVSTUlOQUw'),
    'building the follow-up request must not embed image bytes');
  assert.deepStrictEqual(restoredNames, [], 'building the request must not read browser image data');
  const secondToLast = historyImages.at(-2);
  assert.strictEqual(secondToLast.sourceIndex, contract.AGENT_IMAGE_TASK_MAX - 1);
  const loaded = await prepared.resourceLoaders.get(secondToLast.id)();
  assert.strictEqual(loaded.data, TERMINAL_DATA_URL);
  assert.deepStrictEqual(restoredNames, [`generated-${contract.AGENT_IMAGE_TASK_MAX - 1}.png`],
    'the loader must fetch the exact tail image from the browser store');
}

async function testGeneratedImageFollowUpKeepsCanonicalAssistantTextAndHistoryMapping() {
  const sessionId = 'session-generated-followup-context';
  const finalText = [
    '这轮共生成 16 张，已达到单条消息最多 16 张的上限，因此 20 张没有全部生成。',
    '',
    '已完成的 16 种恐龙（每张各一种）：',
    '',
    '1. 霸王龙',
    '16. 迷惑龙',
    '',
    '请再发一条消息，让我补上剩下的 4 张，比如原角龙、腔骨龙、双脊龙、橡树龙，我会接着生成。',
  ].join('\n');
  const referenceId = 'imgref_agent_agentjob_generated_batch';
  const generated = Array.from({ length: contract.AGENT_IMAGE_TASK_MAX }, (_, index) => {
    const ordinal = index + 1;
    return {
      id: `img_${referenceId}_${ordinal}`,
      imageId: `img_${referenceId}_${ordinal}`,
      referenceId,
      sourceIndex: ordinal,
      ordinal,
      name: `generated-${ordinal}.png`,
      filename: `generated-${ordinal}.png`,
      type: 'image/png',
      mime: 'image/png',
      width: 1024,
      height: 1024,
      src: `indexeddb://generated-${ordinal}.png`,
      prompt: `第 ${ordinal} 种恐龙`,
    };
  });
  const canonicalAssistant = messageRecords.normalizeCanonicalMessage({
    id: `${sessionId}:assistant:3`,
    messageId: `${sessionId}:assistant:3`,
    turnId: 'turn-generate-dinosaurs',
    replyToMessageId: `${sessionId}:user:2`,
    role: 'assistant',
    content: finalText,
    rawText: finalText,
    agentText: finalText,
    html: `<p>${finalText.replace(/\n/g, '<br>')}</p><div class="generated-image-grid"></div>`,
    responseIndex: '3',
    kind: 'image',
    imageContext: JSON.stringify({
      schema_version: 'image_result.v1',
      resultId: 'agent_agentjob_generated_batch',
      prompt: '帮我生成20张侏罗纪不同的恐龙照片 每种恐龙一张',
      mode: 'image',
      target: 'previous',
      referenceId,
      selectedReferenceId: referenceId,
      attachments: generated,
    }),
  }, { sessionId, sequence: 3 });
  assert.ok(canonicalAssistant.rawText.startsWith('[图片生成完成]'),
    'canonical image messages store a compact completion marker instead of the final answer text');
  assert.strictEqual(canonicalAssistant.agentText, finalText,
    'the canonical record must retain the real assistant answer separately');

  const session = {
    id: sessionId,
    messages: [
      { id: `${sessionId}:user:0`, role: 'user', content: '这是什么报错', rawText: '这是什么报错', messageIndex: '0' },
      { id: `${sessionId}:assistant:1`, role: 'assistant', content: '这是定时任务 401 报错。', rawText: '这是定时任务 401 报错。', responseIndex: '1' },
      { id: `${sessionId}:user:2`, role: 'user', content: '帮我生成20张侏罗纪不同的恐龙照片 每种恐龙一张', rawText: '帮我生成20张侏罗纪不同的恐龙照片 每种恐龙一张', messageIndex: '2' },
      canonicalAssistant,
      { id: `${sessionId}:user:4`, role: 'user', content: '最后一张是什么龙 有什么特征', rawText: '最后一张是什么龙 有什么特征', messageIndex: '4' },
    ],
    display: [],
  };
  const workflow = agentWorkflow.createAgentWorkflow(makeDeps(session));
  const prepared = await workflow.buildAgentRequest({
    sessionId,
    promptText: '最后一张是什么龙 有什么特征',
    rawPromptText: '最后一张是什么龙 有什么特征',
    currentUserMessageIndex: 4,
    responseIndex: 5,
  });
  const assistantMessages = prepared.request.messages.filter(message => message.role === 'assistant');
  assert.ok(assistantMessages.some(message => message.content === finalText),
    'the follow-up request must carry the real generated-image assistant reply, not only the completion marker');
  assert.ok(!assistantMessages.some(message => String(message.content).startsWith('[图片生成完成]')),
    'the completion marker must not replace the assistant answer seen by the next model turn');
  const historyImages = prepared.request.resources.filter(resource => resource.source === 'history' && resource.type === 'image');
  assert.strictEqual(historyImages.length, contract.AGENT_IMAGE_TASK_MAX);
  assert.ok(historyImages.every(resource => resource.deferred === true));
  assert.ok(!JSON.stringify(prepared.request).includes(TERMINAL_DATA_URL),
    'the lazy follow-up request must remain metadata-only until resource_read');

  const request = await prepareAgentRequestForModel(prepared.request);
  const turnTools = buildTurnTools(createResourceToolAdapter({ resources: request.resources }).listTools());
  const intentInput = buildAgentInput(request, { turnTools });
  const intentUsers = intentInput.filter(message => message.role === 'user');
  const generationUserText = JSON.stringify(intentUsers[1].content);
  const currentUserText = JSON.stringify(intentUsers.at(-1).content);
  const tailResource = historyImages.at(-1);
  assert.ok(generationUserText.includes('第 16 张') && generationUserText.includes(tailResource.id),
    'the generation turn must expose the sourceIndex-to-resource mapping to the model');
  assert.ok(generationUserText.includes('未加载') && generationUserText.includes('resource_read'),
    'deferred history images must tell the model to load the referenced resource');
  assert.ok(currentUserText.includes('最后一张是什么龙') && currentUserText.includes('resource_read'),
    'explicit last-image follow-ups must instruct the model to read the referenced resource');
  assert.ok(currentUserText.includes('不得回答没有图片') || currentUserText.includes('不得声称没有图片'),
    'the model must be forbidden from denying image availability before reading');
  assert.ok(intentInput[0].content.includes('最后一张') && intentInput[0].content.includes('resource_read'),
    'the system prompt must define how explicit generated-image references are resolved');
  assert.ok(!JSON.stringify(intentInput).includes(TERMINAL_DATA_URL) && !intentInput.some(message => Array.isArray(message.content)
    && message.content.some(part => part.type === 'input_image')));

  const loaded = await prepared.resourceLoaders.get(tailResource.id)();
  assert.strictEqual(loaded.data, TERMINAL_DATA_URL);
  const loadedInput = buildAgentInput(await prepareAgentRequestForModel(
    applyLoadedResource(prepared.request, tailResource.id, loaded),
  ));
  const loadedHistoryUser = loadedInput.filter(message => message.role === 'user')[1];
  const loadedCurrentUser = loadedInput.filter(message => message.role === 'user').at(-1);
  assert.ok(Array.isArray(loadedHistoryUser.content)
    && loadedHistoryUser.content.some(part => part.type === 'input_image' && part.image_url === TERMINAL_DATA_URL),
    'the loaded tail image must become visual evidence on the original generation turn');
  assert.ok(!Array.isArray(loadedCurrentUser.content)
    || loadedCurrentUser.content.every(part => part.type !== 'input_image'),
    'the loaded historical image must not be promoted into the current user turn');
  const loadedHistoryText = JSON.stringify(loadedHistoryUser.content);
  assert.ok(loadedHistoryText.includes('第 16 张') && loadedHistoryText.includes('已加载'),
    'the history image index must update to show that the referenced tail image is loaded');
}

module.exports = [
  testGeneratedImageFollowUpKeepsCanonicalAssistantTextAndHistoryMapping,
  testAgentDocumentFollowUpUsesDocumentNotStaleScreenshot,
  testContextRecallAndSummaryKeepHistoricalFileAnchored,
  testUnknownUploadedImageContextDoesNotAttachToLatestUserTurn,
  testRecentHistoryImageAnchorsToOriginalTurnNotCurrentTurn,
  testMiddleRetryUsesOnlyPriorTurnsAndTargetEvidence,
  testDeferredResourcesLoadOnlyRequestedAttachment,
  testLatestGeneratedBatchKeepsAllImagesReadable,
];
