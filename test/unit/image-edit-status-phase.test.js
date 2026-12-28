'use strict';

const assert = require('assert');
const imageWorkflow = require('../../client/app/image-workflow');

function testImageEditStatusNeverRegressesFromGenerationBackToUpload() {
  const phase = imageWorkflow.createImageStatusPhase();
  assert.strictEqual(phase.current(), 'preparing');
  assert.strictEqual(phase.beginUpload(), true);
  assert.strictEqual(phase.current(), 'uploading');
  assert.strictEqual(phase.beginGeneration(), true);
  assert.strictEqual(phase.current(), 'generating');
  assert.strictEqual(phase.beginUpload(), false, 'a late XMLHttpRequest upload progress event must not replace the generation status');
  assert.strictEqual(phase.current(), 'generating');
  assert.strictEqual(phase.beginGeneration(), false, 'duplicate generation signals must not start another timer');
}

module.exports = [
  testImageEditStatusNeverRegressesFromGenerationBackToUpload,
];
