'use strict';

const assert = require('assert');
const directImageRoute = require('../../client/core/direct-image-route');
const dispatchContract = require('../../shared/dispatch-contract');

function imageAttachment(id, name, role, index) {
  return {
    id,
    imageId: id,
    attachmentId: id,
    name,
    type: 'image/png',
    src: 'data:image/png;base64,AAAA',
    routeRole: role,
    routeSource: 'current',
    sourceIndex: index,
  };
}

function imageBinding(key, role, id) {
  return {
    key,
    type: 'image',
    role,
    resource_id: `res:image:${id}`,
    source: 'current',
  };
}

function testExplicitTextToImageCompilesCanonicalExecutionContract() {
  const prompt = '生成一只橘猫，透明背景，输出 PNG，高质量';
  const route = directImageRoute.createExplicitTextToImageRoute(prompt);
  assert.ok(route);
  assert.strictEqual(route.status, 'ready');
  assert.strictEqual(route.operationType, 'text_to_image');
  assert.strictEqual(route.mode, 'image');
  assert.strictEqual(route.target, 'new');
  assert.strictEqual(route.executionPrompt, prompt);
  assert.strictEqual(route.contextualImagePrompt, prompt);
  assert.strictEqual(route.dispatchContract.operation, 'text_to_image');
  assert.strictEqual(route.dispatchContract.api, 'image_generation');
  assert.strictEqual(route.dispatchContract.arguments.prompt, prompt);
  assert.strictEqual(route.dispatchContract.arguments.background, 'transparent');
  assert.strictEqual(route.dispatchContract.arguments.output_format, 'png');
  assert.strictEqual(route.dispatchContract.arguments.quality, 'high');
  assert.strictEqual(route.executionResources.version, 'execution_resources.v2');
  assert.strictEqual(route.executionResources.operation, 'text_to_image');
  assert.strictEqual(dispatchContract.hasExactDispatchContract(route.dispatchContract), true);
  assert.strictEqual(directImageRoute.isRouteDispatchable(route), true);
  assert.strictEqual(directImageRoute.createExplicitTextToImageRoute('   '), null);
}

function testImageEditCompilesTargetReferenceAndMaskProjectionInStableOrder() {
  const attachments = [
    imageAttachment('target-1', 'target.png', 'target', 1),
    imageAttachment('mask-1', 'mask.png', 'mask', 2),
    imageAttachment('reference-1', 'reference.png', 'reference', 3),
  ];
  const bindings = [
    imageBinding('r1', 'target', 'target-1'),
    imageBinding('r2', 'mask', 'mask-1'),
    imageBinding('r3', 'reference', 'reference-1'),
  ];
  const route = directImageRoute.compileImageEditRoute({
    prompt: '只修改目标图的背景，保留人物',
    bindings,
    attachments,
    overrides: {
      size: '1536x1024',
      background: 'transparent',
      output_format: 'webp',
    },
  });

  assert.strictEqual(route.status, 'ready');
  assert.strictEqual(route.operationType, 'edit_image');
  assert.strictEqual(route.mode, 'edit_image');
  assert.strictEqual(route.target, 'uploaded');
  assert.strictEqual(route.dispatchContract.api, 'image_edit');
  assert.deepStrictEqual(route.dispatchContract.bindings.map(item => item.key), ['r1', 'r2', 'r3']);
  assert.strictEqual(route.dispatchContract.arguments.size, '1536x1024');
  assert.strictEqual(route.dispatchContract.arguments.background, 'transparent');
  assert.strictEqual(route.dispatchContract.arguments.output_format, 'webp');
  assert.deepStrictEqual(route.executionResources.targets.map(item => item.id), ['target-1']);
  assert.deepStrictEqual(route.executionResources.masks.map(item => item.id), ['mask-1']);
  assert.deepStrictEqual(route.executionResources.references.map(item => item.id), ['reference-1']);
  assert.deepStrictEqual(route.executionResources.imageInputs.map(item => item.id), ['target-1', 'reference-1']);
  assert.strictEqual(directImageRoute.isRouteDispatchable(route), true);
  assert.deepStrictEqual(route.imageRefs.map(item => item.key), ['r1', 'r2', 'r3']);
}

function testDirectImageRouteFailsClosedForMissingBindingsAndTampering() {
  const invalid = directImageRoute.compileImageEditRoute({
    prompt: '修改这张图',
    bindings: [],
    attachments: [],
  });
  assert.strictEqual(invalid.status, 'failed');
  assert.strictEqual(invalid.dispatchContract, null);
  assert.ok(invalid.errorMessage);
  assert.strictEqual(directImageRoute.isRouteDispatchable(invalid), false);

  const attachments = [imageAttachment('target-1', 'target.png', 'target', 1)];
  const route = directImageRoute.compileImageEditRoute({
    prompt: '修改这张图',
    bindings: [imageBinding('r1', 'target', 'target-1')],
    attachments,
  });
  assert.strictEqual(directImageRoute.isRouteDispatchable(route), true);
  assert.strictEqual(directImageRoute.isRouteDispatchable({ ...route, status: 'failed' }), false);
  assert.strictEqual(directImageRoute.isRouteDispatchable({ ...route, dispatchContract: null }), false);
  assert.strictEqual(directImageRoute.isRouteDispatchable({
    ...route,
    dispatchContract: { ...route.dispatchContract, bindings: [] },
  }), false);

  assert.throws(
    () => directImageRoute.compileDirectImageRoute({
      operation: 'edit_image',
      relation: 'followup',
      prompt: '修改这张图',
      bindings: [{ key: 'r1', type: 'image', role: 'target', source: 'current' }],
      attachments: [],
    }),
    error => error?.code === 'DIRECT_IMAGE_BINDING_INVALID',
  );
  assert.throws(
    () => directImageRoute.compileDirectImageRoute({
      operation: 'unknown_operation',
      relation: 'new',
      prompt: 'x',
    }),
    error => error?.code === 'DIRECT_IMAGE_OPERATION_UNSUPPORTED',
  );
}

function testDirectImageRouteContainsNoLegacyIntentClarificationFields() {
  const route = directImageRoute.createExplicitTextToImageRoute('生成一张雪山日出');
  for (const retired of [
    'intent',
    'needClarification',
    'dispatchAuthorized',
    'readiness',
    'confidence',
    'semanticAuthority',
    'taskShape',
    'multiTask',
    'clarificationQuestion',
  ]) {
    assert.strictEqual(Object.hasOwn(route, retired), false, `retired direct-route field must not remain: ${retired}`);
  }
}

module.exports = [
  testExplicitTextToImageCompilesCanonicalExecutionContract,
  testImageEditCompilesTargetReferenceAndMaskProjectionInStableOrder,
  testDirectImageRouteFailsClosedForMissingBindingsAndTampering,
  testDirectImageRouteContainsNoLegacyIntentClarificationFields,
];
