'use strict';

const assert = require('assert');
const directImageRoute = require('../../client/core/direct-image-route');
const imageExecution = require('../../client/core/image-execution');
const { compileDispatchContract } = require('../../shared/dispatch-contract');

function attachment(id, name, sourceIndex) {
  return { id, imageId: id, attachmentId: id, name, type: 'image/png', dataUrl: 'data:image/png;base64,AAAA', sourceIndex };
}

function binding(key, role, id) {
  return { key, type: 'image', role, resource_id: `res:image:${id}`, source: 'current' };
}

function testDirectImageRoutePreservesBindingOrderInExecutionProjection() {
  const attachments = [attachment('image-a', 'first.png', 1), attachment('image-b', 'second.png', 2)];
  const route = directImageRoute.compileDirectImageRoute({
    operation: 'image_reference_gen',
    relation: 'new',
    prompt: 'use both references',
    attachments,
    bindings: [
      binding('r1', 'reference', 'image-a'),
      binding('r2', 'reference', 'image-b'),
    ],
  });

  assert.strictEqual(directImageRoute.isRouteDispatchable(route), true);
  assert.deepStrictEqual(route.executionResources.imageInputs.map(item => item.id), ['image-a', 'image-b']);
  assert.deepStrictEqual(route.executionResources.images.map(item => item.index), [1, 2]);
  assert.deepStrictEqual(route.dispatchContract.bindings.map(item => item.key), ['r1', 'r2']);
}

function testDirectImageRouteSeparatesTargetAndMaskFromImageInputs() {
  const attachments = [attachment('image-target', 'target.png', 1), attachment('image-mask', 'mask.png', 2)];
  const route = directImageRoute.compileImageEditRoute({
    prompt: 'change the background',
    attachments,
    bindings: [
      binding('r1', 'target', 'image-target'),
      binding('r2', 'mask', 'image-mask'),
    ],
  });

  assert.strictEqual(directImageRoute.isRouteDispatchable(route), true);
  assert.deepStrictEqual(route.executionResources.targets.map(item => item.id), ['image-target']);
  assert.deepStrictEqual(route.executionResources.masks.map(item => item.id), ['image-mask']);
  assert.deepStrictEqual(route.executionResources.imageInputs.map(item => item.id), ['image-target']);
  assert.strictEqual(route.dispatchContract.bindings.length, 2);
}

function testImageRoleGuideLabelsImagesByTheSameOrderAsSubmission() {
  const guide = imageExecution.buildImageRoleGuide([
    { routeRole: 'reference', routeSource: 'current', routeResourceKey: 'r1' },
    { routeRole: 'target', routeSource: 'current', routeResourceKey: 'r2' },
  ], compileDispatchContract({
    operation: 'edit_image',
    relation: 'new',
    input: 'x',
    prompt: 'x',
    parameterInput: 'x',
    bindings: [
      { key: 'r1', type: 'image', role: 'reference', resource_id: 'res:image:r', source: 'current' },
      { key: 'r2', type: 'image', role: 'target', resource_id: 'res:image:t', source: 'current' },
    ],
  }));
  assert.ok(guide.includes('按发送顺序'), 'role guide must describe the submission order');
  assert.ok(!guide.includes('依上传顺序'), 'role guide must not claim a different order than it sends');
  const referenceLine = guide.split('\n').find(line => line.includes('内容参考'));
  const targetLine = guide.split('\n').find(line => line.includes('作为编辑目标图'));
  assert.ok(referenceLine && referenceLine.startsWith('- 图片1'), 'uploaded image 1 must be described as the reference');
  assert.ok(targetLine && targetLine.startsWith('- 图片2'), 'uploaded image 2 must be described as the edit target');
}

module.exports = [
  testDirectImageRoutePreservesBindingOrderInExecutionProjection,
  testDirectImageRouteSeparatesTargetAndMaskFromImageInputs,
  testImageRoleGuideLabelsImagesByTheSameOrderAsSubmission,
];
