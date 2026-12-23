'use strict';

const assert = require('assert');
const contract = require('../../shared/agent-contract');
const taskContinuity = require('../../shared/task-continuity');
const coreAttachments = require('../../client/core/attachments');
const imageGenerationService = require('../../client/services/image-generation-service');
const imageContextWorkflow = require('../../client/app/image-context-workflow');
const imageResultWorkflow = require('../../client/app/image-result-workflow');
const messageRecords = require('../../client/app/message-records');

function isImageFile(item = {}) {
  return String(item.type || '').startsWith('image/') || /\.(?:png|jpe?g|webp)$/i.test(String(item.name || item.filename || ''));
}

function contextWorkflow() {
  return imageContextWorkflow.createImageContextWorkflow({
    getState: () => ({ activeSessionId: 'task-state-session', sessions: [] }),
    getActiveSession: () => ({}),
    isImageFile,
    imageRefToFile: async (src, name) => ({ name, type: 'image/png', size: 1, src }),
    imageRefToDataUrl: async src => src,
    makeImageItemId: (reference, index) => `img_${reference}_${index}`,
    normalizeImageSelection: value => Array.isArray(value) ? value : [],
    normalizeSelectedImageIds: value => Array.isArray(value) ? value : [],
  });
}

function imageResultDeps() {
  let persistedCount = 0;
  return {
    extractImageResult: value => value,
    getConfig: () => ({}),
    persistImageSrc: async (_src, filename) => ({
      persistedSrc: `indexeddb://result-${++persistedCount}-${filename}`,
      displaySrc: `blob:result-${persistedCount}-${filename}`,
    }),
    settleWithin: async value => value,
    imageSrcSize: async () => ({ width: 1024, height: 768 }),
    splitPromptSubjects: () => [],
    imageCandidateLabels: () => [],
    makeImageItemId: (referenceId, ordinal) => `img_${referenceId}_${ordinal}`,
    escapeHtml: value => String(value),
    downloadAllImagesButtonHtml: () => '',
    saveLatestGeneratedImage: () => {},
  };
}

function completedResultMessage(imageContext, prompt = '') {
  return {
    id: 'task-state-session:assistant:2',
    role: 'assistant',
    content: `[图片生成完成] ${prompt}`,
    rawText: `[图片生成完成] ${prompt}`,
    responseIndex: '2',
    kind: 'image',
    imageContext: JSON.stringify(imageContext),
  };
}

async function testTaskStateSurvivesGenerationStorageAndResultLineage() {
  const base = '18米×8米住宅户型，严格左右镜像，中央堂屋，底部双开主入口。';
  const firstRevision = '堂屋入口保持无遮挡，卫生间与餐厅不得相邻。';
  const taskState = taskContinuity.transitionTaskContinuity({
    goalMode: 'amend',
    goal: firstRevision,
    previousState: taskContinuity.transitionTaskContinuity({ goalMode: 'replace', goal: base }),
  });
  const resolvedGoal = taskContinuity.renderTaskContinuity(taskState);

  const requestContext = imageGenerationService.createImageContext({
    prompt: resolvedGoal,
    routePrompt: firstRevision,
    resolvedGoal,
    taskState,
    mode: 'image',
    target: 'new',
  });
  assert.deepStrictEqual(requestContext.taskState, taskState);

  const workflow = contextWorkflow();
  const appStoredRequest = workflow.normalizeImageContextForStorage(requestContext);
  const coreStoredRequest = coreAttachments.normalizeImageContextForStorage(appStoredRequest);
  assert.deepStrictEqual(coreStoredRequest.taskState, taskState);
  assert.strictEqual(coreStoredRequest.resolvedGoal, resolvedGoal);

  const rendered = await imageResultWorkflow.imageResultToHtml({
    kind: 'image',
    images: [{ src: 'data:image/png;base64,result' }],
  }, '1s', {
    resultId: 'imgres-task-state',
    prompt: resolvedGoal,
    routePrompt: firstRevision,
    resolvedGoal,
    taskState,
    sessionId: 'task-state-session',
  }, imageResultDeps());
  assert.deepStrictEqual(rendered.imageContext.taskState, taskState);
  assert.strictEqual(rendered.imageContext.taskLineage.entries.length, 1);
  assert.deepStrictEqual(rendered.imageContext.taskLineage.entries[0].task_state, taskState);

  const persisted = coreAttachments.normalizeImageContextForStorage(
    workflow.normalizeImageContextForStorage(rendered.imageContext),
  );
  const canonical = messageRecords.normalizeCanonicalMessage(completedResultMessage(persisted, resolvedGoal), {
    sessionId: 'task-state-session',
    sequence: 2,
  });
  const restored = JSON.parse(canonical.imageContext);
  assert.deepStrictEqual(restored.taskState, taskState);
  assert.deepStrictEqual(restored.taskLineage, rendered.imageContext.taskLineage);
  assert.strictEqual(taskContinuity.renderTaskContinuity(restored.taskState), resolvedGoal);
}

async function testHeterogeneousBatchKeepsChildTaskStatesWithoutInventingOnePreviousTask() {
  const dayState = taskContinuity.transitionTaskContinuity({ goalMode: 'replace', goal: '生成日间自然光户型材质方案。' });
  const nightState = taskContinuity.transitionTaskContinuity({ goalMode: 'replace', goal: '生成夜间暖光户型材质方案。' });
  const deps = imageResultDeps();
  const day = await imageResultWorkflow.imageResultToHtml({ kind: 'image', images: [{ src: 'data:image/png;base64,day' }] }, '', {
    resultId: 'imgres-day', prompt: '日间方案', resolvedGoal: '生成日间自然光户型材质方案。', taskState: dayState,
  }, deps);
  const night = await imageResultWorkflow.imageResultToHtml({ kind: 'image', images: [{ src: 'data:image/png;base64,night' }] }, '', {
    resultId: 'imgres-night', prompt: '夜间方案', resolvedGoal: '生成夜间暖光户型材质方案。', taskState: nightState,
  }, deps);

  const merged = imageResultWorkflow.mergeImageResultContexts(day.imageContext, night.imageContext);
  assert.strictEqual(merged.taskLineage.entries.length, 2);
  assert.strictEqual(Object.hasOwn(merged, 'taskState'), false);
  assert.deepStrictEqual(
    taskContinuity.taskContinuityFromImageTaskLineage(merged.taskLineage, { referenceId: day.imageContext.referenceId }),
    dayState,
  );
  assert.deepStrictEqual(
    taskContinuity.taskContinuityFromImageTaskLineage(merged.taskLineage, { imageId: night.imageContext.attachments[0].imageId }),
    nightState,
  );

  const persisted = coreAttachments.normalizeImageContextForStorage(
    contextWorkflow().normalizeImageContextForStorage(merged),
  );
  assert.strictEqual(persisted.taskLineage.entries.length, 2);
}

async function testAgentImageTaskLimitMetadataSurvivesWithoutCompletedMessageProgress() {
  const deps = imageResultDeps();
  const rendered = await imageResultWorkflow.imageResultToHtml({
    kind: 'image',
    images: [
      { src: 'data:image/png;base64,first' },
      { src: 'data:image/png;base64,second' },
    ],
  }, '', {
    resultId: 'imgres-agent-limit',
    prompt: '生成两张图',
    imageTaskLimit: contract.AGENT_IMAGE_TASK_MAX,
  }, deps);
  assert.strictEqual(rendered.imageContext.imageTaskLimit, contract.AGENT_IMAGE_TASK_MAX);
  assert.ok(!rendered.html.includes('image-task-progress'),
    'completed messages must not render a separate task-limit progress bar');
  assert.ok(!/单任务上限|已生成\s*2\s*\/\s*16\s*张/.test(rendered.html),
    'completed image messages must not repeat the task-limit hint');

  const persisted = coreAttachments.normalizeImageContextForStorage(
    contextWorkflow().normalizeImageContextForStorage(rendered.imageContext),
  );
  assert.strictEqual(persisted.imageTaskLimit, contract.AGENT_IMAGE_TASK_MAX);

  const canonical = messageRecords.normalizeCanonicalMessage(completedResultMessage(persisted, '生成两张图'), {
    sessionId: 'task-state-session',
    sequence: 2,
  });
  const restored = JSON.parse(canonical.imageContext);
  assert.strictEqual(restored.imageTaskLimit, contract.AGENT_IMAGE_TASK_MAX);
  const restoredHtml = imageResultWorkflow.renderImageResultContext(restored, {}, deps);
  assert.ok(!restoredHtml.includes('image-task-progress'),
    'restored history must not reintroduce the task-limit progress bar');
  assert.ok(!/单任务上限|已生成\s*2\s*\/\s*16\s*张/.test(restoredHtml),
    'restored completed messages must not repeat the task-limit hint');
}

async function testCorruptTaskStateFailsAtEveryPersistenceBoundary() {
  const corrupt = { schema_version: 'task_continuity.v1', goal_mode: 'amend', segments: [] };
  assert.throws(() => imageGenerationService.createImageContext({ prompt: 'x', taskState: corrupt }),
    error => error?.code === 'TASK_CONTINUITY_INVALID');
  assert.throws(() => contextWorkflow().normalizeImageContextForStorage({ prompt: 'x', taskState: corrupt }),
    error => error?.code === 'TASK_CONTINUITY_INVALID');
  assert.throws(() => coreAttachments.normalizeImageContextForStorage({ prompt: 'x', taskState: corrupt }),
    error => error?.code === 'TASK_CONTINUITY_INVALID');
  await assert.rejects(() => imageResultWorkflow.imageResultToHtml({}, '', { taskState: corrupt }, {}),
    error => error?.code === 'TASK_CONTINUITY_INVALID');
}

module.exports = [
  testTaskStateSurvivesGenerationStorageAndResultLineage,
  testHeterogeneousBatchKeepsChildTaskStatesWithoutInventingOnePreviousTask,
  testAgentImageTaskLimitMetadataSurvivesWithoutCompletedMessageProgress,
  testCorruptTaskStateFailsAtEveryPersistenceBoundary,
];
