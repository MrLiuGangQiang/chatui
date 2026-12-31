'use strict';

const assert = require('assert');
const { publicJob } = require('../../server/jobs/events');
const {
  createAgentResourceBroker,
  acceptAgentResourceDelivery,
  releaseAgentResourceBroker,
  DEFAULT_RESOURCE_DELIVERY_TIMEOUT_MS,
} = require('../../server/jobs/agent-resource-broker');

function deferredImage(id, overrides = {}) {
  return {
    id,
    type: 'image',
    name: `${id}.png`,
    mime: 'image/png',
    source: 'current',
    deferred: true,
    bytes: 24,
    ...overrides,
  };
}

function deferredFile(id, overrides = {}) {
  return {
    id,
    type: 'file',
    name: `${id}.txt`,
    mime: 'text/plain',
    source: 'history',
    deferred: true,
    bytes: 32,
    ...overrides,
  };
}

function makeJob(resources) {
  return {
    id: 'agentjob-resource-broker',
    kind: 'agent',
    status: 'running',
    createdAt: 1,
    updatedAt: 1,
    resources,
    resourceRequest: null,
    data: { choices: [{ message: { content: '', reasoning_content: '' } }] },
  };
}

async function expectReject(promise, predicate, message = '') {
  let rejected = false;
  try {
    await promise;
  } catch (error) {
    rejected = true;
    assert.ok(predicate(error), `${message || 'unexpected rejection'}: ${error.code || ''} ${error.message || error}`);
    return error;
  }
  assert.fail(message || 'expected promise to reject');
}

async function testAgentResourceBrokerPublishesRequestAndHydratesDeliveredContent() {
  const resource = deferredImage('img_current_1');
  const job = makeJob([resource]);
  let notifications = 0;
  const broker = createAgentResourceBroker(job, {
    notifyJob: notified => {
      assert.strictEqual(notified, job);
      notifications += 1;
    },
    timeoutMs: 500,
    now: () => 1234,
  });

  const pending = broker.load([resource.id], { signal: new AbortController().signal });
  assert.ok(job.resourceRequest, 'waiting for browser content must publish a resource request');
  const request = broker.request;
  assert.match(request.id, /^resource-req-/);
  assert.deepStrictEqual(request.resourceIds, [resource.id]);
  assert.deepStrictEqual(publicJob(job).resourceRequest, request,
    'public job snapshots must expose only the request ID list');
  assert.ok(!JSON.stringify(publicJob(job)).includes('AAAA'),
    'public snapshots must not contain delivered raw resource bytes');

  const accepted = await acceptAgentResourceDelivery(job, {
    requestId: request.id,
    resources: [{ resourceId: resource.id, data: 'data:image/png;base64,AAAA' }],
  });
  assert.deepStrictEqual(accepted, {
    requestId: request.id,
    accepted: 1,
    remainingResourceIds: [],
  });
  assert.deepStrictEqual(await pending, { loaded: [resource.id], failed: [] });
  assert.strictEqual(job.resources[0].deferred, undefined);
  assert.strictEqual(job.resources[0].data, 'data:image/png;base64,AAAA');
  assert.strictEqual(job.resourceRequest, null);
  assert.strictEqual(publicJob(job).resourceRequest, undefined);
  assert.ok(notifications >= 2, 'request publication and completion must both notify subscribers');

  releaseAgentResourceBroker(job);
  await expectReject(
    acceptAgentResourceDelivery(job, { requestId: request.id, resources: [{ id: resource.id, data: 'data:image/png;base64,AAAA' }] }),
    error => error.code === 'AGENT_RESOURCE_REQUEST_EXPIRED' && error.statusCode === 409,
    'a closed broker must reject late delivery',
  );
}

async function testAgentResourceBrokerRejectsUnrequestedMalformedAndStaleDeliveries() {
  const requested = deferredImage('img_requested');
  const unrequested = deferredImage('img_unrequested');
  const job = makeJob([requested, unrequested]);
  const broker = createAgentResourceBroker(job, { timeoutMs: 500 });
  const pending = broker.load([requested.id], { signal: new AbortController().signal });
  const request = job.resourceRequest;

  await expectReject(
    acceptAgentResourceDelivery(job, {
      requestId: request.id,
      resources: [{ id: unrequested.id, data: 'data:image/png;base64,AAAA' }],
    }),
    error => error.code === 'AGENT_RESOURCE_NOT_REQUESTED' && error.statusCode === 409,
  );
  await expectReject(
    acceptAgentResourceDelivery(job, {
      requestId: 'resource-req-stale',
      resources: [{ id: requested.id, data: 'data:image/png;base64,AAAA' }],
    }),
    error => error.code === 'AGENT_RESOURCE_REQUEST_EXPIRED' && error.statusCode === 409,
  );
  await expectReject(
    acceptAgentResourceDelivery(job, {
      requestId: request.id,
      resources: [{ id: requested.id, data: 'data:image/png;base64,AAAA', deferred: true }],
    }),
    error => error.code === 'AGENT_RESOURCE_DELIVERY_INVALID' && error.statusCode === 400,
  );
  await expectReject(
    acceptAgentResourceDelivery(job, {
      requestId: request.id,
      resources: [{ id: requested.id, data: 'data:image/jpeg;base64,AAAA', mime: 'image/png' }],
    }),
    error => error.code === 'AGENT_RESOURCE_DELIVERY_INVALID' && error.statusCode === 400,
  );
  assert.strictEqual(requested.deferred, true, 'invalid deliveries must not mutate the pending resource');
  assert.strictEqual(unrequested.deferred, true);

  await acceptAgentResourceDelivery(job, {
    requestId: request.id,
    resources: [{ id: requested.id, data: 'data:image/png;base64,AAAA' }],
  });
  assert.strictEqual((await pending).loaded[0], requested.id);
  releaseAgentResourceBroker(job);
}

async function testAgentResourceBrokerCleansUpOnTimeoutAbortAndClose() {
  assert.strictEqual(DEFAULT_RESOURCE_DELIVERY_TIMEOUT_MS >= 60000, true,
    'slow local attachments must get enough time to load before timing out');

  let scheduled = null;
  let cleared = 0;
  const timeoutResource = deferredImage('img_timeout');
  const timeoutJob = makeJob([timeoutResource]);
  const timeoutBroker = createAgentResourceBroker(timeoutJob, {
    timeoutMs: 1234,
    setTimeoutImpl: (callback, delay) => {
      scheduled = { callback, delay };
      return 7;
    },
    clearTimeoutImpl: id => {
      assert.strictEqual(id, 7);
      cleared += 1;
    },
  });
  const timedOut = timeoutBroker.load([timeoutResource.id]);
  assert.strictEqual(scheduled.delay, 1234);
  scheduled.callback();
  const timeoutResult = await timedOut;
  assert.strictEqual(timeoutResult.failed[0].code, 'AGENT_RESOURCE_TIMEOUT');
  assert.strictEqual(timeoutJob.resourceRequest, null, 'timeout must clear the public resource request');
  assert.strictEqual(cleared, 1, 'timeout must clear its timer');
  releaseAgentResourceBroker(timeoutJob);

  const abortResource = deferredImage('img_abort');
  const abortJob = makeJob([abortResource]);
  const abortBroker = createAgentResourceBroker(abortJob, { timeoutMs: 500 });
  const controller = new AbortController();
  const aborted = abortBroker.load([abortResource.id], { signal: controller.signal });
  controller.abort();
  await expectReject(aborted, error => error.name === 'AbortError' || error.code === 'AGENT_CANCELLED');
  assert.strictEqual(abortJob.resourceRequest, null, 'cancellation must clear the public resource request');
  releaseAgentResourceBroker(abortJob);

  const closeResource = deferredImage('img_close');
  const closeJob = makeJob([closeResource]);
  const closeBroker = createAgentResourceBroker(closeJob, { timeoutMs: 500 });
  const closing = closeBroker.load([closeResource.id]);
  assert.ok(closeJob.resourceRequest);
  releaseAgentResourceBroker(closeJob);
  await expectReject(closing, error => error.code === 'AGENT_CANCELLED');
  assert.strictEqual(closeJob.resourceRequest, null, 'closing a job must reject waiters and clear the public request');
}

async function testAgentResourceBrokerPreparesTextAndUnreadableFilesBeforeNextRound() {
  const textResource = deferredFile('file_notes');
  const pdfResource = deferredFile('file_pdf', {
    name: 'doc.pdf',
    mime: 'application/pdf',
  });
  const job = makeJob([textResource, pdfResource]);
  const broker = createAgentResourceBroker(job, { timeoutMs: 500 });
  const pending = broker.load([textResource.id, pdfResource.id]);
  const request = job.resourceRequest;
  assert.deepStrictEqual(request.resourceIds, [textResource.id, pdfResource.id]);

  const textData = `data:text/plain;base64,${Buffer.from('Hello world').toString('base64')}`;
  const pdfData = `data:application/pdf;base64,${Buffer.from('%PDF-1.4\nprivate').toString('base64')}`;
  await acceptAgentResourceDelivery(job, {
    requestId: request.id,
    resources: [
      { id: textResource.id, data: textData },
      { id: pdfResource.id, data: pdfData },
    ],
  });
  await pending;

  assert.strictEqual(textResource.deferred, undefined);
  assert.strictEqual(Object.hasOwn(textResource, 'data'), false, 'readable text must not stay duplicated as raw bytes');
  assert.strictEqual(textResource.text, 'Hello world');
  assert.deepStrictEqual(textResource.textMeta, { totalChars: 11, keptChars: 11, truncated: false });
  assert.strictEqual(pdfResource.deferred, undefined);
  assert.strictEqual(pdfResource.data, pdfData, 'unreadable native files must remain available for input_file');
  assert.ok(!pdfResource.textUnavailable, 'native file handling is not failed text extraction');

  releaseAgentResourceBroker(job);
}

module.exports = [
  testAgentResourceBrokerPublishesRequestAndHydratesDeliveredContent,
  testAgentResourceBrokerRejectsUnrequestedMalformedAndStaleDeliveries,
  testAgentResourceBrokerCleansUpOnTimeoutAbortAndClose,
  testAgentResourceBrokerPreparesTextAndUnreadableFilesBeforeNextRound,
];
