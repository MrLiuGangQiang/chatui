'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const chatService = require('../../client/services/chat-service');
const feedbackReview = require('../../server/services/feedback-review.service');
const imageEditPayload = require('../../server/services/image-edit-payload.service');

const ROOT = path.resolve(__dirname, '../..');

function source(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function sourceFiles(rootRelative) {
  const root = path.join(ROOT, rootRelative);
  const output = [];
  const visit = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && entry.name.endsWith('.js')) {
        output.push(path.relative(ROOT, absolute).replace(/\\/g, '/'));
      }
    }
  };
  visit(root);
  return output;
}

function testRuntimeTextPayloadBuildersUseResponsesContract() {
  const finalChatPayload = chatService.buildResponsesPayload('chat-model', [
    { role: 'system', content: 'Answer concisely.' },
    { role: 'user', content: 'Hello.' },
  ], {
    stream: false,
    reasoningEnabled: true,
    reasoningEffort: 'high',
    webSearch: true,
    toolChoice: 'auto',
  });
  const feedbackPayload = feedbackReview.createFeedbackReviewPayload({ model: 'review-model', content: '问题、复现和期望均已描述。' });

  for (const [label, payload] of [
    ['final chat', finalChatPayload],
    ['feedback review', feedbackPayload],
  ]) {
    assert.ok(Array.isArray(payload.input), `${label} must use Responses input`);
    assert.strictEqual(Object.hasOwn(payload, 'messages'), false, `${label} must not emit Chat Completions messages`);
  }
  assert.strictEqual(finalChatPayload.stream, false, 'explicit non-streaming Responses calls must serialize stream=false');
  assert.deepStrictEqual(finalChatPayload.reasoning, { effort: 'high', summary: 'auto' });
  assert.deepStrictEqual(finalChatPayload.tools, [{ type: 'web_search' }]);
  assert.strictEqual(finalChatPayload.tool_choice, 'auto');
  assert.ok(feedbackPayload.text?.format?.schema, 'feedback review must use Responses text.format');
}

function testActiveTextCallsitesKeepResponsesPrimaryWithoutIntentRouteFallback() {
  const expectedLegacyChatCompletionFiles = [
    'server/jobs/chat.js',
    'server/logging/request-trace.js',
    'server/proxy/openai.js',
    'server/services/agent/responses-driver.service.js',
    'server/validators/dispatch-contract.validator.js',
    'shared/config/context-budget.js',
  ];
  const actualLegacyChatCompletionFiles = [
    ...sourceFiles('client'),
    ...sourceFiles('server'),
    ...sourceFiles('scripts'),
    ...sourceFiles('shared'),
  ].filter(relativePath => source(relativePath).includes('/chat/completions'))
    .sort();
  assert.deepStrictEqual(actualLegacyChatCompletionFiles, expectedLegacyChatCompletionFiles,
    'only existing proxy/job boundaries and the DeepSeek native web-search transport may retain /chat/completions; ordinary agent execution must stay on Responses');

  const chatWorkflow = source('client/app/chat-workflow.js');
  const captionWorkflow = source('client/app/image-caption-workflow.js');
  const feedbackService = source('server/services/feedback-review.service.js');

  assert.ok(chatWorkflow.includes('chatApi="responses"'),
    'ordinary final chats must persist and stream with the Responses transport');
  assert.ok(chatWorkflow.includes('buildResponsesRequestPayload('),
    'ordinary final chats must use the shared Responses payload builder');
  assert.match(captionWorkflow, /\$\{baseUrl\}\/responses/,
    'background image tags must call Responses');
  assert.match(feedbackService, /\/responses/,
    'feedback review must call Responses');
  assert.strictEqual(fs.existsSync(path.join(ROOT, 'client/app/route-intent-workflow.js')), false,
    'retired intent routing must not remain as a hidden transport call site');
  assert.strictEqual(fs.existsSync(path.join(ROOT, 'scripts/evaluate-intent-routing.js')), false,
    'retired intent routing evaluator must not remain');
}

function testImagesRemainOnImagesApi() {
  assert.strictEqual(imageEditPayload.imageJobTargetPath('image'), '/images/generations');
  assert.strictEqual(imageEditPayload.imageJobTargetPath('edit_image'), '/images/edits');
}

module.exports = [
  testRuntimeTextPayloadBuildersUseResponsesContract,
  testActiveTextCallsitesKeepResponsesPrimaryWithoutIntentRouteFallback,
  testImagesRemainOnImagesApi,
];
