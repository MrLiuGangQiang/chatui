const { getJobIdFromUrl, isAbortJobUrl, isJobEventsUrl } = require('../../jobs/job-url');
const { JOB_RESPONSE_HEADERS, sendJobNotFound } = require('../../jobs/http-contract');
const { jobOwnerScope } = require('../../security/job-ownership');
const { rateLimitHeaders } = require('../../services/redis-rate-limit.service');

const JOB_CREATE_RATE_LIMIT = Math.max(1, Number(process.env.CHATUI_JOB_RATE_LIMIT) || 30);
const JOB_CREATE_RATE_WINDOW_MS = Math.max(1000, Number(process.env.CHATUI_JOB_RATE_WINDOW_MS) || 60 * 1000);

async function checkJobCreateRateLimit(req, rateLimiter, scope) {
  if (!rateLimiter || typeof rateLimiter.check !== 'function') {
    return { allowed: true, limit: JOB_CREATE_RATE_LIMIT, remaining: JOB_CREATE_RATE_LIMIT, resetMs: JOB_CREATE_RATE_WINDOW_MS };
  }
  return rateLimiter.check({
    scope: `job:create:${scope}`,
    identity: jobOwnerScope(req.authPrincipal) || req.socket?.remoteAddress || 'unknown',
    limit: JOB_CREATE_RATE_LIMIT,
    windowMs: JOB_CREATE_RATE_WINDOW_MS,
  });
}

function createJobRouteHandler({ basePath, store, sendJson, sendMethodNotAllowed, abortJob, disposeJob, publicJob, subscribeJob, startJob, getJob, rateLimiter = null, rateLimitScope = 'job' }) {
  async function abortJobByUrl(req, res) {
    const id = getJobIdFromUrl(req);
    try {
      const job = await abortJob(store, id, req.authPrincipal);
      if (!job) return sendJobNotFound(res);
      return sendJson(res, 200, publicJob(job), JOB_RESPONSE_HEADERS);
    } catch (error) {
      const status = Number(error?.statusCode);
      return sendJson(res, Number.isInteger(status) && status >= 400 && status <= 599 ? status : 503, {
        error: {
          code: String(error?.code || 'JOB_ABORT_FAILED'),
          message: String(error?.message || '任务停止失败，请稍后重试'),
        },
      }, JOB_RESPONSE_HEADERS);
    }
  }

  function disposeJobByUrl(req, res) {
    const id = getJobIdFromUrl(req);
    const job = disposeJob(store, id, req.authPrincipal);
    return sendJson(res, 200, { disposed: true, existed: !!job }, JOB_RESPONSE_HEADERS);
  }

  return async function routeJob(req, res) {
    if ((req.pathname || req.url) === basePath) {
      if (req.method !== 'POST') return sendMethodNotAllowed(res);
      const limited = await checkJobCreateRateLimit(req, rateLimiter, rateLimitScope);
      if (!limited.allowed) {
        return sendJson(res, 429, {
          error: { code: 'RATE_LIMITED', message: '任务创建过于频繁，请稍后重试' },
        }, { ...JOB_RESPONSE_HEADERS, ...rateLimitHeaders(limited) });
      }
      return startJob(req, res);
    }
    const pathname = String(req.pathname || req.url || '').split('?')[0];
    if (!pathname.startsWith(`${basePath}/`)) return false;
    if (pathname === `${basePath}/events`) return sendJobNotFound(res);
    if (req.method === 'POST' && isAbortJobUrl(req.url)) return abortJobByUrl(req, res);
    if (req.method === 'DELETE' && !isAbortJobUrl(req.url) && !isJobEventsUrl(req.url)) return disposeJobByUrl(req, res);
    if (req.method !== 'GET') return sendMethodNotAllowed(res);
    if (isJobEventsUrl(req.url)) return subscribeJob(req, res, store);
    return getJob(req, res);
  };
}

function createAgentJobRouteHandler({ sendJson, sendMethodNotAllowed, store, abortJob, disposeJob, publicJob, subscribeJob, startJob, getJob, getArtifact, submitResources = null, rateLimiter = null }) {
  const genericRoute = createJobRouteHandler({
    basePath: '/api/agent-jobs',
    store,
    sendJson,
    sendMethodNotAllowed,
    abortJob,
    disposeJob,
    publicJob,
    subscribeJob,
    startJob,
    getJob,
    rateLimiter,
    rateLimitScope: 'agent',
  });
  return function routeAgentJob(req, res) {
    const segments = String(req.pathname || req.url || '').split('?')[0].split('/').filter(Boolean);
    if (req.method === 'GET' && segments.length === 5 && segments[0] === 'api' && segments[1] === 'agent-jobs' && segments[3] === 'artifacts') {
      return getArtifact(req, res);
    }
    if (req.method === 'POST' && segments.length === 4 && segments[0] === 'api' && segments[1] === 'agent-jobs' && segments[3] === 'resources') {
      if (typeof submitResources !== 'function') return sendMethodNotAllowed(res);
      return submitResources(req, res);
    }
    return genericRoute(req, res);
  };
}

function createJobRoutes({ sendJson, sendMethodNotAllowed, imageJobs, chatJobs, agentJobs, abortJob, disposeJob, publicJob, subscribeJob, startImageJob, getImageJob, startChatJob, getChatJob, startAgentJob, getAgentJob, getAgentArtifact, submitAgentResources = null, imageBatchJobs, startImageBatchJob, getImageBatchJob, publicImageBatchJob, subscribeImageBatchJob, abortImageBatchJob, disposeImageBatchJob, rateLimiter = null }) {
  const routeChatJobs = createJobRouteHandler({
    basePath: '/api/chat-jobs',
    store: chatJobs,
    sendJson,
    sendMethodNotAllowed,
    abortJob,
    disposeJob,
    publicJob,
    subscribeJob,
    startJob: startChatJob,
    getJob: getChatJob,
    rateLimiter,
    rateLimitScope: 'chat',
  });

  const routeImageJobs = createJobRouteHandler({
    basePath: '/api/image-jobs',
    store: imageJobs,
    sendJson,
    sendMethodNotAllowed,
    abortJob,
    disposeJob,
    publicJob,
    subscribeJob,
    startJob: startImageJob,
    getJob: getImageJob,
    rateLimiter,
    rateLimitScope: 'image',
  });

  const routeAgentJobs = agentJobs ? createAgentJobRouteHandler({
    sendJson,
    sendMethodNotAllowed,
    store: agentJobs,
    abortJob,
    disposeJob,
    publicJob,
    subscribeJob,
    startJob: startAgentJob,
    getJob: getAgentJob,
    getArtifact: getAgentArtifact,
    submitResources: submitAgentResources,
    rateLimiter,
  }) : null;

  const routeImageBatches = createJobRouteHandler({
    basePath: '/api/image-batches',
    store: imageBatchJobs,
    sendJson,
    sendMethodNotAllowed,
    abortJob: abortImageBatchJob,
    disposeJob: disposeImageBatchJob,
    publicJob: publicImageBatchJob,
    subscribeJob: subscribeImageBatchJob,
    startJob: startImageBatchJob,
    getJob: getImageBatchJob,
    rateLimiter,
    rateLimitScope: 'image_batch',
  });

  return { routeChatJobs, routeImageJobs, routeImageBatches, routeAgentJobs };
}

module.exports = { JOB_CREATE_RATE_LIMIT, JOB_CREATE_RATE_WINDOW_MS, checkJobCreateRateLimit, createJobRoutes, createJobRouteHandler, createAgentJobRouteHandler };
