'use strict';

const assert = require('assert');
const directImageRoute = require('../../client/core/direct-image-route');
const taskContinuity = require('../../shared/task-continuity');

const BASE = '住宅户型总长18米、总宽8米，左右严格镜像对称，中央堂屋，两侧各有完整居住单元。';
const REVISION = '堂屋入口保持无遮挡，卫生间与餐厅不得相邻。';

function testDirectImageRouteStartsWithReplacementTaskState() {
  const route = directImageRoute.compileDirectImageRoute({
    operation: 'text_to_image',
    relation: 'new',
    prompt: BASE,
    bindings: [],
  });
  assert.deepStrictEqual(route.imageTaskState, {
    schema_version: 'task_continuity.v1',
    goal_mode: 'replace',
    segments: [{ kind: 'base', text: BASE }],
  });
  assert.strictEqual(route.resolvedImageGoal, BASE);
}

function testTaskContinuityAmendKeepsBaseAndRendersAllSegments() {
  const baseState = taskContinuity.transitionTaskContinuity({ goalMode: 'replace', goal: BASE });
  const amended = taskContinuity.transitionTaskContinuity({
    goalMode: 'amend',
    goal: REVISION,
    previousState: baseState,
  });
  assert.strictEqual(amended.goal_mode, 'amend');
  assert.deepStrictEqual(amended.segments, [
    { kind: 'base', text: BASE },
    { kind: 'amendment', text: REVISION },
  ]);
  const rendered = taskContinuity.renderTaskContinuity(amended);
  assert.ok(rendered.includes(BASE));
  assert.ok(rendered.includes(REVISION));
}

function testCorruptTaskContinuityFailsClosedAtContractBoundary() {
  assert.throws(
    () => taskContinuity.normalizeOptionalTaskContinuity({
      schema_version: 'task_continuity.v1',
      goal_mode: 'amend',
      segments: [],
    }),
    error => error?.code === 'TASK_CONTINUITY_INVALID',
  );
}

module.exports = [
  testDirectImageRouteStartsWithReplacementTaskState,
  testTaskContinuityAmendKeepsBaseAndRendersAllSegments,
  testCorruptTaskContinuityFailsClosedAtContractBoundary,
];
