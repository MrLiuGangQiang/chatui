'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { createApp } = require('../../server/app');
const { limiter } = require('../../server/concurrency');
const { PRINCIPAL_COOKIE_NAME } = require('../../server/security/request-principal');

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

function request(port, path, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(Buffer.from(chunk)));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function jsonRequest(port, path, value, cookie = '') {
  const body = JSON.stringify(value);
  return request(port, path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body,
  });
}

function sseEvent(value) {
  return `data: ${JSON.stringify(value)}\n\n`;
}

function jsonResponse(value, status = 200) {
  const body = JSON.stringify(value);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get(name) { return String(name).toLowerCase() === 'content-type' ? 'application/json' : null; } },
    body: Readable.from([Buffer.from(body, 'utf8')]),
  };
}

function sseResponse(text) {
  return {
    ok: true,
    status: 200,
    headers: { get(name) { return String(name).toLowerCase() === 'content-type' ? 'text/event-stream' : null; } },
    body: Readable.from([Buffer.from(text, 'utf8')]),
  };
}

async function waitForTerminal(store, id) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const job = store.get(id);
    if (job && (job.status === 'done' || job.status === 'error')) return job;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('agent job did not finish');
}

function parseSseSnapshots(buffer) {
  return String(buffer || '').split(/\r?\n\r?\n/)
    .map(block => block.split(/\r?\n/).find(line => line.startsWith('data:')))
    .filter(Boolean)
    .map(line => JSON.parse(line.slice(5).trim()))
    .filter(item => item && item.id);
}

async function testAgentJobHttpLoopStreamsOwnedArtifactLiveAndReleasesIt() {
  const originalFetch = global.fetch;
  const originalAllowPrivate = process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
  process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = '1';
  const upstreamCalls = [];
  const slotsInUse = [];
  let responseTurn = 0;
  global.fetch = async (url, options = {}) => {
    const target = String(url);
    upstreamCalls.push(target);
    slotsInUse.push(limiter.active);
    if (target.endsWith('/responses')) {
      responseTurn += 1;
      const payload = JSON.parse(String(options.body || '{}'));
      if (responseTurn === 1) {
        assert.ok(Array.isArray(payload.tools));
        assert.ok(payload.tools.some(tool => tool.name === 'image_generate'));
        return sseResponse([
          sseEvent({ type: 'response.output_item.added', item: { id: 'fc_img', type: 'function_call', call_id: 'call_img_1', name: 'image_generate', arguments: '' } }),
          sseEvent({ type: 'response.function_call_arguments.done', item_id: 'fc_img', arguments: '{"prompt":"画一只猫"}' }),
          sseEvent({ type: 'response.completed', response: { status: 'completed', output: [{ id: 'fc_img', type: 'function_call', call_id: 'call_img_1', name: 'image_generate', arguments: '{"prompt":"画一只猫"}' }] } }),
        ].join(''));
      }
      assert.ok(payload.input.some(item => item.type === 'function_call_output' && item.call_id === 'call_img_1'));
      return sseResponse([
        sseEvent({ type: 'response.output_text.delta', delta: '图片已经生成。' }),
        sseEvent({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '图片已经生成。' }] }] } }),
      ].join(''));
    }
    if (target.endsWith('/images/generations')) {
      return jsonResponse({ data: [{ b64_json: PNG_BASE64 }] });
    }
    throw new Error(`unexpected upstream request: ${target}`);
  };

  const app = createApp();
  const port = await listen(app.server);
  try {
    const version = await request(port, '/api/version');
    const cookie = String(version.headers['set-cookie']?.[0] || '').split(';')[0];
    assert.ok(cookie.startsWith(`${PRINCIPAL_COOKIE_NAME}=`));

    const jobId = 'agentjob-http000001';
    const created = await jsonRequest(port, '/api/agent-jobs', {
      jobId,
      submissionId: 'submit-http-1',
      baseUrl: 'http://127.0.0.1:65534/v1',
      apiKey: 'sk-http-secret-1234567890',
      headers: { 'X-Trace-Test': '1' },
      request: {
        schema_version: 'agent_run.v1',
        model: { chat: 'gpt-test', image: 'image-test' },
        messages: [{ role: 'user', content: '画一只猫' }],
        resources: [],
        mode: 'auto',
        capabilities: { webSearch: false, images: true, mcp: { enabled: false } },
        options: { reasoningEnabled: false, imageSize: 'auto' },
      },
    }, cookie);
    assert.strictEqual(created.status, 202);
    const createdJson = JSON.parse(created.body.toString('utf8'));
    assert.strictEqual(createdJson.id, jobId);
    assert.strictEqual(createdJson.status, 'running');

    let liveArtifact = null;
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const current = app.stores.agentJobs.get(jobId);
      if (current?.data?.artifacts?.length) {
        const foreignVersion = await request(port, '/api/version');
        const foreignCookie = String(foreignVersion.headers['set-cookie']?.[0] || '').split(';')[0];
        assert.ok(foreignCookie && foreignCookie !== cookie, 'test setup must create a distinct foreign principal');
        const foreignArtifact = await request(port, `/api/agent-jobs/${jobId}/artifacts/${current.data.artifacts[0].id}`, {
          headers: { Cookie: foreignCookie },
        });
        assert.strictEqual(foreignArtifact.status, 404, 'non-owner artifact reads must fail closed without revealing existence');
        assert.strictEqual(current.pendingArtifacts.size, 1, 'unauthorized reads must not consume the owner one-shot image buffer');
        liveArtifact = await request(port, `/api/agent-jobs/${jobId}/artifacts/${current.data.artifacts[0].id}`, {
          headers: { Cookie: cookie },
        });
        assert.strictEqual(liveArtifact.status, 200, 'ready images must be downloadable while the job is still running');
        assert.strictEqual(liveArtifact.headers['content-type'], 'image/png');
        assert.deepStrictEqual(liveArtifact.body, PNG_BYTES);
        break;
      }
      if (current && (current.status === 'done' || current.status === 'error')) {
        throw new Error('job became terminal before live image delivery');
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(liveArtifact, 'generated image must be delivered through the live artifact endpoint');

    const job = await waitForTerminal(app.stores.agentJobs, jobId);
    assert.strictEqual(job.status, 'done', job.error);
    assert.strictEqual(job.data.choices[0].message.content, '图片已经生成。');
    assert.strictEqual(job.data.artifacts.length, 1);
    assert.strictEqual(job.data.artifacts[0].mime, 'image/png');
    assert.strictEqual(job.pendingArtifacts.size, 0, 'completed jobs must not retain image buffers');
    assert.ok(job.artifacts.every(item => !Object.prototype.hasOwnProperty.call(item, 'buffer')), 'completed job artifacts must be metadata only');
    assert.strictEqual(job.request, null);
    assert.deepStrictEqual(job.resources, []);
    assert.ok(job.agentTrace.steps.some(step => step.label === '生成图片（本次 1 张）'));
    assert.strictEqual(responseTurn, 2, 'a completed image answer must not be generated a second time');
    assert.strictEqual(upstreamCalls.filter(url => url.endsWith('/images/generations')).length, 1);
    assert.deepStrictEqual(slotsInUse, [1, 1, 1], 'each model/image request must occupy one slot without a parent reservation');
    assert.strictEqual(limiter.active, 0);

    const fetched = await request(port, `/api/agent-jobs/${jobId}`, { headers: { Cookie: cookie } });
    assert.strictEqual(fetched.status, 200);
    const fetchedJson = JSON.parse(fetched.body.toString('utf8'));
    assert.strictEqual(fetchedJson.status, 'done');
    assert.ok(fetchedJson.agentTrace);
    assert.strictEqual(fetchedJson.data.artifacts.length, 1);
    const publicText = fetched.body.toString('utf8');
    assert.ok(!publicText.includes('sk-http-secret'));
    assert.ok(!publicText.includes('X-Trace-Test'));
    assert.ok(!publicText.includes(PNG_BASE64));

    const releasedArtifact = await request(port, `/api/agent-jobs/${jobId}/artifacts/${job.data.artifacts[0].id}`, { headers: { Cookie: cookie } });
    assert.strictEqual(releasedArtifact.status, 404, 'delivered live images must be released and not cached on the server');

    const events = await request(port, `/api/agent-jobs/${jobId}/events`, { headers: { Cookie: cookie } });
    assert.strictEqual(events.status, 200);
    assert.match(String(events.headers['content-type']), /text\/event-stream/);
    const snapshots = parseSseSnapshots(events.body);
    assert.ok(snapshots.length >= 1);
    const terminal = snapshots.at(-1);
    assert.strictEqual(terminal.status, 'done');
    assert.ok(terminal.agentTrace);
    assert.ok(terminal.data.artifacts.length === 1);
  } finally {
    await close(app.server);
    global.fetch = originalFetch;
    if (originalAllowPrivate === undefined) delete process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
    else process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = originalAllowPrivate;
  }
}


async function testAgentJobHttpImageOnlyFinishesBeforeArtifactDownload() {
  const originalFetch = global.fetch;
  const originalAllowPrivate = process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
  process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = '1';
  let turns = 0;
  let images = 0;
  global.fetch = async (url, options) => {
    if (String(url).endsWith('/responses')) {
      turns += 1;
      if (turns > 1) return jsonResponse({ status: 'completed', output_text: '多余的回复', output: [] });
      return sseResponse(sseEvent({ type: 'response.completed', response: {
        status: 'completed',
        output: [{
          type: 'function_call', call_id: 'img_1', name: 'image_generate', status: 'completed',
          arguments: JSON.stringify({ prompt: '画猫', prompts: ['蓝猫'], count: 1, task_count: 1, image_only: true }),
        }],
      } }));
    }
    assert.ok(String(url).endsWith('/images/generations'));
    images += 1;
    assert.ok(!Object.hasOwn(JSON.parse(options.body), 'image_only'));
    return jsonResponse({ data: [{ b64_json: PNG_BASE64 }] });
  };
  const app = createApp();
  const port = await listen(app.server);
  try {
    const version = await request(port, '/api/version');
    const cookie = String(version.headers['set-cookie']?.[0] || '').split(';')[0];
    const jobId = 'agentjob-image-only-01';
    const created = await jsonRequest(port, '/api/agent-jobs', {
      jobId,
      baseUrl: 'http://127.0.0.1:65534/v1',
      request: {
        schema_version: 'agent_run.v1', mode: 'auto', resources: [],
        model: { chat: 'gpt-test', image: 'image-test' },
        messages: [{ role: 'user', content: '画一只蓝猫' }],
        capabilities: { webSearch: false, images: true, mcp: { enabled: false } },
        options: { reasoningEnabled: false },
      },
    }, cookie);
    assert.strictEqual(created.status, 202);
    const job = await waitForTerminal(app.stores.agentJobs, jobId);
    assert.strictEqual(turns, 1, 'fully delivered image-only jobs need no second response');
    assert.strictEqual(images, 1);
    assert.strictEqual(job.status, 'done', job.error);
    assert.strictEqual(job.agentTrace.status, 'ready');
    assert.strictEqual(job.data.choices[0].message.content, '');
    const artifact = await request(port, `/api/agent-jobs/${jobId}/artifacts/${job.data.artifacts[0].id}`, {
      headers: { Cookie: cookie },
    });
    assert.strictEqual(artifact.status, 200);
    assert.deepStrictEqual(artifact.body, PNG_BYTES);
    assert.strictEqual(job.pendingArtifacts.size, 0);
  } finally {
    await close(app.server);
    global.fetch = originalFetch;
    if (originalAllowPrivate === undefined) delete process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
    else process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = originalAllowPrivate;
  }
}

async function testAgentJobHttpTracesPromptOnlyBatchesWithoutRecordingImageContent() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatui-agent-image-'));
  const file = path.join(dir, 'trace.ndjson');
  const env = { CHATUI_ALLOW_PRIVATE_UPSTREAM: '1', CHATUI_REQUEST_TRACE: '1', CHATUI_REQUEST_TRACE_FILE: file };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]]);
  const originalFetch = global.fetch;
  const images = [];
  let imageSchema;
  let releaseOtherImages;
  const otherImages = new Promise(resolve => { releaseOtherImages = resolve; });
  let turns = 0;
  let app;
  try {
    Object.assign(process.env, env);
    global.fetch = async (url, options) => {
      if (String(url).endsWith('/responses')) {
        turns += 1;
        if (turns > 1) return jsonResponse({ status: 'completed', output_text: '多余的回复', output: [] });
        imageSchema = JSON.parse(options.body).tools.find(item => item.name === 'image_generate').parameters;
        const output = [{
          type: 'function_call', call_id: 'private-call-plan', name: 'image_generate', status: 'completed',
          arguments: JSON.stringify({
            prompts: Array.from({ length: 16 }, (_, i) => `private-poster-${i}`),
            task_count: 16, size: '1536x1024', image_only: true,
          }),
        }];
        return sseResponse(sseEvent({ type: 'response.completed', response: { status: 'completed', output } }));
      }
      assert.ok(String(url).endsWith('/images/generations'));
      images.push(JSON.parse(options.body));
      const data = Buffer.concat([PNG_BYTES, Buffer.from([images.length])]);
      if (images.length !== 1) await otherImages;
      return jsonResponse({ data: [{ b64_json: data.toString('base64') }] });
    };
    app = createApp();
    const port = await listen(app.server);
    const version = await request(port, '/api/version');
    const cookie = String(version.headers['set-cookie']?.[0] || '').split(';')[0];
    const jobId = 'agentjob-image-plan-16';
    const created = await jsonRequest(port, '/api/agent-jobs', {
      jobId, baseUrl: 'http://127.0.0.1:65534/v1', apiKey: 'private-api-key',
      request: {
        schema_version: 'agent_run.v1', mode: 'auto', resources: [],
        model: { chat: 'gpt-test', image: 'image-test' },
        messages: [{ role: 'user', content: 'private-message 16 张首都海报' }],
        capabilities: { webSearch: false, images: true, mcp: { enabled: false } },
        options: { reasoningEnabled: false },
      },
    }, cookie);
    assert.strictEqual(created.status, 202);
    for (let i = 0; i < 100 && !app.stores.agentJobs.get(jobId)?.data.artifacts?.length; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const snapshot = await request(port, `/api/agent-jobs/${jobId}`, { headers: { Cookie: cookie } });
    const live = JSON.parse(snapshot.body);
    assert.strictEqual(live.status, 'running');
    assert.strictEqual(imageSchema.properties.prompts.maxItems, 16, 'the actual model request must allow one complete plan');
    assert.strictEqual(imageSchema.additionalProperties, false);
    assert.ok(!Object.hasOwn(imageSchema.properties, 'image_generate'));
    assert.strictEqual(live.data.artifacts?.length, 1, 'first image must be available while the other three are still generating');
    const firstId = live.data.artifacts[0].id;
    const firstImage = await request(port, `/api/agent-jobs/${jobId}/artifacts/${firstId}`, { headers: { Cookie: cookie } });
    assert.strictEqual(firstImage.status, 200);
    assert.ok(firstImage.body.equals(Buffer.concat([PNG_BYTES, Buffer.from([1])])));
    releaseOtherImages();
    const job = await waitForTerminal(app.stores.agentJobs, jobId);
    assert.strictEqual(job.status, 'done', job.error);
    assert.strictEqual(turns, 1);
    assert.strictEqual(images.length, 16);
    assert.strictEqual(job.data.artifacts.length, 16);
    assert.ok(job.agentTrace.steps.every(step => step.status === 'completed'));
    for (const { id } of job.data.artifacts) {
      if (id === firstId) continue;
      const image = await request(port, `/api/agent-jobs/${jobId}/artifacts/${id}`, { headers: { Cookie: cookie } });
      assert.strictEqual(image.status, 200);
    }
    await app.requestTrace.flush();
    assert.ok(fs.existsSync(file), 'image tool calls must reach the enabled request trace');
    const log = fs.readFileSync(file, 'utf8');
    assert.ok(!log.includes('private-') && !log.includes(PNG_BASE64.slice(0, 32)));
    const records = log.trim().split(/\r?\n/).map(JSON.parse).filter(row => row.event === 'agent.image.tool');
    assert.strictEqual(records.length, 8);
    assert.ok(records.every(row => row.trace_id === job.parentTraceId && row.prompt_state === 'missing'
      && row.prompts_count === 16 && row.task_count === 16 && row.batch_count === 4));
    assert.deepStrictEqual(records.filter(row => row.status === 'completed').map(row => row.generated_count), [4, 4, 4, 4]);
  } finally {
    releaseOtherImages();
    global.fetch = originalFetch;
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (app?.server.listening) await close(app.server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testAgentJobHttpOnDemandResourceRoundTripKeepsRawBytesPrivate() {
  const originalFetch = global.fetch;
  const originalAllowPrivate = process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
  process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = '1';
  let responseTurn = 0;
  let firstPayload = null;
  let secondPayload = null;
  global.fetch = async (url, options = {}) => {
    const target = String(url);
    if (!target.endsWith('/responses')) throw new Error(`unexpected upstream request: ${target}`);
    const payload = JSON.parse(String(options.body || '{}'));
    responseTurn += 1;
    if (responseTurn === 1) {
      firstPayload = payload;
      return sseResponse([
        sseEvent({ type: 'response.output_item.added', item: { id: 'fc_resource', type: 'function_call', call_id: 'call_resource_1', name: 'resource_read', arguments: '' } }),
        sseEvent({ type: 'response.function_call_arguments.done', item_id: 'fc_resource', arguments: '{"resource_ids":["img_current_1"]}' }),
        sseEvent({ type: 'response.completed', response: { status: 'completed', output: [{ id: 'fc_resource', type: 'function_call', call_id: 'call_resource_1', name: 'resource_read', arguments: '{"resource_ids":["img_current_1"]}' }] } }),
      ].join(''));
    }
    secondPayload = payload;
    return sseResponse([
      sseEvent({ type: 'response.output_text.delta', delta: '图片里是一只猫。' }),
      sseEvent({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '图片里是一只猫。' }] }] } }),
    ].join(''));
  };

  const app = createApp();
  const port = await listen(app.server);
  try {
    const version = await request(port, '/api/version');
    const cookie = String(version.headers['set-cookie']?.[0] || '').split(';')[0];
    const jobId = 'agentjob-httpresources01';
    const created = await jsonRequest(port, '/api/agent-jobs', {
      jobId,
      baseUrl: 'http://127.0.0.1:65534/v1',
      apiKey: 'sk-resource-secret',
      request: {
        schema_version: 'agent_run.v1',
        model: { chat: 'gpt-test' },
        messages: [{ role: 'user', content: '描述这张图片' }],
        resources: [{
          id: 'img_current_1',
          type: 'image',
          name: 'current.png',
          mime: 'image/png',
          source: 'current',
          deferred: true,
          bytes: PNG_BYTES.length,
          width: 1,
          height: 1,
        }],
        mode: 'auto',
        capabilities: { webSearch: false, images: false, mcp: { enabled: false } },
        options: { reasoningEnabled: false },
      },
    }, cookie);
    assert.strictEqual(created.status, 202, created.body.toString('utf8'));

    let waitingJob = null;
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const current = app.stores.agentJobs.get(jobId);
      if (current?.resourceRequest?.resourceIds?.length) {
        waitingJob = current;
        break;
      }
      if (current && (current.status === 'done' || current.status === 'error')) {
        throw new Error('job became terminal before requesting deferred attachment content');
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(waitingJob, 'the tool must publish a resource request while waiting for browser content');
    assert.strictEqual(limiter.active, 0, 'waiting for a browser attachment must not reserve upstream capacity');
    const resourceRequest = waitingJob.resourceRequest;
    assert.deepStrictEqual(resourceRequest.resourceIds, ['img_current_1']);
    assert.ok(firstPayload, 'the first model round must have completed');
    assert.ok(Array.isArray(firstPayload.tools));
    assert.ok(firstPayload.tools.some(tool => tool.name === 'resource_read'),
      'deferred resources must expose the explicit on-demand read tool');
    assert.ok(!JSON.stringify(firstPayload).includes(PNG_BASE64),
      'the intent round must not upload or forward raw attachment bytes');
    assert.ok(String(firstPayload.input.find(item => item.role === 'system')?.content || '').includes('"deferred":true'),
      'the intent round must receive metadata flagged as deferred');

    const publicResponse = await request(port, `/api/agent-jobs/${jobId}`, { headers: { Cookie: cookie } });
    assert.strictEqual(publicResponse.status, 200);
    const publicText = publicResponse.body.toString('utf8');
    const publicJson = JSON.parse(publicText);
    assert.deepStrictEqual(publicJson.resourceRequest, resourceRequest);
    assert.strictEqual(Object.hasOwn(publicJson, 'resources'), false);
    assert.ok(!publicText.includes(PNG_BASE64), 'public job snapshots must never expose private attachment content');

    const foreignVersion = await request(port, '/api/version');
    const foreignCookie = String(foreignVersion.headers['set-cookie']?.[0] || '').split(';')[0];
    assert.ok(foreignCookie && foreignCookie !== cookie);
    const foreignDelivery = await jsonRequest(port, `/api/agent-jobs/${jobId}/resources`, {
      requestId: resourceRequest.id,
      resources: [{ id: 'img_current_1', data: `data:image/png;base64,${PNG_BASE64}`, mime: 'image/png' }],
    }, foreignCookie);
    assert.strictEqual(foreignDelivery.status, 404, 'non-owners must not submit attachment bytes');
    assert.deepStrictEqual(app.stores.agentJobs.get(jobId).resourceRequest, resourceRequest,
      'a rejected foreign delivery must not consume the pending request');

    const delivered = await jsonRequest(port, `/api/agent-jobs/${jobId}/resources`, {
      requestId: resourceRequest.id,
      resources: [{ id: 'img_current_1', data: `data:image/png;base64,${PNG_BASE64}`, mime: 'image/png', width: 1, height: 1 }],
    }, cookie);
    assert.strictEqual(delivered.status, 200, delivered.body.toString('utf8'));
    assert.deepStrictEqual(JSON.parse(delivered.body.toString('utf8')), {
      accepted: true,
      requestId: resourceRequest.id,
      remainingCount: 0,
    });

    const job = await waitForTerminal(app.stores.agentJobs, jobId);
    assert.strictEqual(job.status, 'done', job.error);
    assert.strictEqual(job.data.choices[0].message.content, '图片里是一只猫。');
    assert.strictEqual(responseTurn, 2);
    assert.ok(secondPayload, 'the model must continue in the same job after on-demand loading');
    const secondInput = JSON.stringify(secondPayload.input);
    assert.ok(secondInput.includes('input_image') && secondInput.includes(PNG_BASE64),
      'the next model round must receive the requested image as evidence');
    assert.ok(!Array.isArray(secondPayload.tools) || !secondPayload.tools.some(tool => tool.name === 'resource_read'),
      'the read tool must disappear once no deferred resources remain');
    assert.strictEqual(job.request, null);
    assert.deepStrictEqual(job.resources, []);

    const finalResponse = await request(port, `/api/agent-jobs/${jobId}`, { headers: { Cookie: cookie } });
    assert.strictEqual(finalResponse.status, 200);
    assert.ok(!finalResponse.body.toString('utf8').includes(PNG_BASE64));
  } finally {
    await close(app.server);
    global.fetch = originalFetch;
    if (originalAllowPrivate === undefined) delete process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM;
    else process.env.CHATUI_ALLOW_PRIVATE_UPSTREAM = originalAllowPrivate;
  }
}

module.exports = [
  testAgentJobHttpLoopStreamsOwnedArtifactLiveAndReleasesIt,
  testAgentJobHttpImageOnlyFinishesBeforeArtifactDownload,
  testAgentJobHttpTracesPromptOnlyBatchesWithoutRecordingImageContent,
  testAgentJobHttpOnDemandResourceRoundTripKeepsRawBytesPrivate,
];
