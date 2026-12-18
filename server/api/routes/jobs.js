const { getJobIdFromUrl, isAbortJobUrl, isJobEventsUrl } = require('../../jobs/job-url');
const { JOB_RESPONSE_HEADERS, sendJobNotFound } = require('../../jobs/http-contract');

function createJobRouteHandler({ basePath, store, sendJson, sendMethodNotAllowed, abortJob, disposeJob, publicJob, subscribeJob, startJob, getJob }) {
  function abortJobByUrl(req, res) {
    const id = getJobIdFromUrl(req);
    const job = abortJob(store, id, req.authPrincipal);
    if (!job) return sendJobNotFound(res);
    return sendJson(res, 200, publicJob(job), JOB_RESPONSE_HEADERS);
  }

  function disposeJobByUrl(req, res) {
    const id = getJobIdFromUrl(req);
    const job = disposeJob(store, id, req.authPrincipal);
    return sendJson(res, 200, { disposed: true, existed: !!job }, JOB_RESPONSE_HEADERS);
  }

  return function routeJob(req, res) {
    if ((req.pathname || req.url) === basePath) {
      if (req.method !== 'POST') return sendMethodNotAllowed(res);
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

function createAgentJobRouteHandler({ sendJson, sendMethodNotAllowed, store, abortJob, disposeJob, publicJob, subscribeJob, startJob, getJob, getArtifact }) {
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
  });
  return function routeAgentJob(req, res) {
    const segments = String(req.pathname || req.url || '').split('?')[0].split('/').filter(Boolean);
    if (req.method === 'GET' && segments.length === 5 && segments[0] === 'api' && segments[1] === 'agent-jobs' && segments[3] === 'artifacts') {
      return getArtifact(req, res);
    }
    return genericRoute(req, res);
  };
}

function createJobRoutes({ sendJson, sendMethodNotAllowed, imageJobs, chatJobs, agentJobs, abortJob, disposeJob, publicJob, subscribeJob, startImageJob, getImageJob, startChatJob, getChatJob, startAgentJob, getAgentJob, getAgentArtifact, imageBatchJobs, startImageBatchJob, getImageBatchJob, publicImageBatchJob, subscribeImageBatchJob, abortImageBatchJob, disposeImageBatchJob }) {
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
  });

  return { routeChatJobs, routeImageJobs, routeImageBatches, routeAgentJobs };
}

module.exports = { createJobRoutes, createJobRouteHandler, createAgentJobRouteHandler };
