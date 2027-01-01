'use strict';

const { createCoreRoutes } = require('./routes/core');
const { createJobRoutes } = require('./routes/jobs');
const { createUsageRoutes } = require('./routes/usage');
const { createPresenceRoutes } = require('./routes/presence');
const { createPluginRoutes } = require('./routes/plugins');
const { createAuthRoutes } = require('./routes/auth');
const { createAdminRoutes } = require('./routes/admin');
const { createMcpRoutes } = require('./routes/mcp');
const { createAgentFollowUpRoute } = require('./routes/agent-follow-up');
const { performance } = require('perf_hooks');
const { traceId } = require('../logging/logger');

function createRouter(deps) {
  const {
    appVersion,
    buildIdentity,
    readPublicConfig,
    readChangelog,
    readAnnouncements,
    subscribeAnnouncements,
    send,
    sendJson,
    sendMethodNotAllowed,
    serveStatic,
    root,
    rootWithSep,
    announcementsDir,
    proxy,
    proxyImage,
    imageJobs,
    chatJobs,
    agentJobs,
    abortJob,
    disposeJob,
    publicJob,
    subscribeJob,
    startImageJob,
    getImageJob,
    registerChatStreamJob,
    startChatJob,
    getChatJob,
    startAgentJob,
    getAgentJob,
    getAgentArtifact,
    submitAgentResources,
    imageBatchJobs,
    startImageBatchJob,
    getImageBatchJob,
    publicImageBatchJob,
    subscribeImageBatchJob,
    abortImageBatchJob,
    disposeImageBatchJob,
    usageStats,
    usageAccessValidator,
    rateLimiter,
    feedbackReviewer,
    feedbackSender,
    presence,
    pluginService,
    accountService,
    // Logging
    accessLog,
    errorLog,
    serverLog,
    requestTrace,
    newTrace,
    requestPrincipal,
  } = deps;

  if (!requestPrincipal || typeof requestPrincipal.attach !== 'function') {
    throw new TypeError('createRouter requires a requestPrincipal service');
  }

  const { routeCoreApi } = createCoreRoutes({
    appVersion,
    buildIdentity,
    readPublicConfig,
    readChangelog,
    readAnnouncements,
    subscribeAnnouncements,
    sendJson,
    sendMethodNotAllowed,
    proxyImage,
    registerChatStreamJob,
    requestTrace,
    rateLimiter,
  });

  const { routeChatJobs, routeImageJobs, routeImageBatches, routeAgentJobs } = createJobRoutes({
    sendJson,
    sendMethodNotAllowed,
    imageJobs,
    chatJobs,
    agentJobs,
    abortJob,
    disposeJob,
    publicJob,
    subscribeJob,
    startImageJob,
    getImageJob,
    startChatJob,
    getChatJob,
    startAgentJob,
    getAgentJob,
    getAgentArtifact,
    submitAgentResources,
    imageBatchJobs,
    startImageBatchJob,
    getImageBatchJob,
    publicImageBatchJob,
    subscribeImageBatchJob,
    abortImageBatchJob,
    disposeImageBatchJob,
    rateLimiter,
  });

  const { routeUsage } = createUsageRoutes({
    send,
    sendJson,
    sendMethodNotAllowed,
    usageStats,
    usageAccessValidator,
    rateLimiter,
    feedbackReviewer,
    feedbackSender,
  });

  const { routePlugins } = createPluginRoutes({ pluginService, requestTrace });
  const { routeAuth } = createAuthRoutes({ accountService, errorLog, rateLimiter });
  const { routeAdmin } = createAdminRoutes({ accountService, pluginService, errorLog });

  const { routeMcp } = createMcpRoutes({
    appVersion,
    usageStats,
    usageAccessValidator,
    feedbackReviewer,
    feedbackSender,
    readPublicConfig,
    errorLog,
  });

  const { routePresence } = createPresenceRoutes({
    presence,
    sendJson,
    sendMethodNotAllowed,
  });
  const { routeAgentFollowUp } = createAgentFollowUpRoute({
    sendJson,
    sendMethodNotAllowed,
    rateLimiter,
    errorLog,
  });

  // Wrap res to capture the response status code for access logging
  function instrumentResponse(res) {
    if (typeof res.getCapturedStatus === 'function') return res;
    const origWriteHead = res.writeHead.bind(res);
    let capturedStatus = Number(res.statusCode) || 200;
    let wroteHead = false;
    res.writeHead = function (code, ...args) {
      wroteHead = true;
      capturedStatus = Number(code) || capturedStatus;
      res.statusCode = capturedStatus;
      return origWriteHead(code, ...args);
    };
    res.getCapturedStatus = () => wroteHead ? capturedStatus : Number(res.statusCode) || capturedStatus || 200;
    return res;
  }

  function classifyRoute(pathname) {
    if (!pathname) return 'unknown';
    if (pathname === '/api/chat-jobs' || pathname.startsWith('/api/chat-jobs/')) return 'chat-job';
    if (pathname === '/api/image-jobs' || pathname.startsWith('/api/image-jobs/')) return 'image-job';
    if (pathname === '/api/image-batches' || pathname.startsWith('/api/image-batches/')) return 'image-batch';
    if (pathname === '/api/agent-jobs' || pathname.startsWith('/api/agent-jobs/')) return 'agent-job';
    if (pathname === '/api/agent-follow-ups') return 'agent-follow-up';
    if (pathname === '/api/usage' || pathname.startsWith('/api/usage/')) return 'usage';
    if (pathname === '/api/mcp' || pathname.startsWith('/api/mcp/')) return 'mcp';
    if (pathname === '/api/presence' || pathname.startsWith('/api/presence/')) return 'presence';
    if (pathname === '/api/plugins' || pathname.startsWith('/api/plugins/')) return 'plugin';
    if (pathname === '/api/auth' || pathname.startsWith('/api/auth/')) return 'auth';
    if (pathname === '/api/admin' || pathname.startsWith('/api/admin/')) return 'admin';
    if (pathname.startsWith('/api/')) return 'proxy';
    if (pathname.startsWith('/_core/') || pathname === '/api/core') return 'core';
    return 'static';
  }

  return async function route(req, res) {
    const startMs = performance.now();
    const reqTraceId = traceId();

    // Attach trace context so downstream handlers can correlate spans.
    req._traceId = reqTraceId;
    req._rootTraceId = reqTraceId;
    req._routeStartMs = startMs;

    instrumentResponse(res);
    let routeTag = 'unknown';
    let routeError = null;
    try {
      let pathname;
      try {
        pathname = new URL(req.url, 'http://chatui.local').pathname;
      } catch {
        routeTag = 'bad-request';
        return send(res, 400, 'Bad Request');
      }
      req.pathname = pathname;
      routeTag = classifyRoute(pathname);

      const isAccountRoute = routeTag === 'auth' || routeTag === 'admin';
      const isAdminPage = pathname === '/admin' || pathname === '/admin/' || pathname === '/admin.html';
      if (req.method !== 'OPTIONS' && routeTag !== 'mcp' && !isAccountRoute && !isAdminPage) requestPrincipal.attach(req, res);

      if (req.method === 'OPTIONS') {
        routeTag = 'options';
        if (isAccountRoute) {
          return send(res, 204, '', { 'Cache-Control': 'no-store' });
        }
        const optionsHeaders = {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS,PUT',
          'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-API-Key,Mcp-Protocol-Version,Mcp-Session-Id',
        };
        if (pathname === '/api/mcp' || pathname.startsWith('/api/mcp/')) optionsHeaders['Cache-Control'] = 'no-store';
        return send(res, 204, '', optionsHeaders);
      }

      const coreResult = routeCoreApi(req, res);
      if (coreResult !== false) {
        routeTag = String(res._routeTag || routeTag);
        res._routeTag = routeTag;
        return await coreResult;
      }

      if (pathname === '/api/chat-jobs' || pathname.startsWith('/api/chat-jobs/')) {
        return await routeChatJobs(req, res);
      }
      if (pathname === '/api/image-jobs' || pathname.startsWith('/api/image-jobs/')) {
        return await routeImageJobs(req, res);
      }
      if (pathname === '/api/image-batches' || pathname.startsWith('/api/image-batches/')) {
        return await routeImageBatches(req, res);
      }
      if (pathname === '/api/agent-follow-ups') {
        return await routeAgentFollowUp(req, res);
      }
      if (routeAgentJobs && (pathname === '/api/agent-jobs' || pathname.startsWith('/api/agent-jobs/'))) {
        return await routeAgentJobs(req, res);
      }
      if (pathname === '/api/plugins' || pathname.startsWith('/api/plugins/')) {
        return await routePlugins(req, res);
      }
      if (pathname === '/api/auth' || pathname.startsWith('/api/auth/')) {
        return await routeAuth(req, res);
      }
      if (pathname === '/api/admin' || pathname.startsWith('/api/admin/')) {
        return await routeAdmin(req, res);
      }
      if (pathname === '/api/mcp' || pathname.startsWith('/api/mcp/')) {
        return await routeMcp(req, res);
      }
      if (pathname === '/api/usage' || pathname.startsWith('/api/usage/')) {
        return await routeUsage(req, res);
      }
      if (pathname === '/api/presence' || pathname.startsWith('/api/presence/')) {
        return await routePresence(req, res);
      }
      if (pathname.startsWith('/api/')) {
        return req.method !== 'POST' ? sendMethodNotAllowed(res) : await proxy(req, res);
      }
      if (!['GET', 'HEAD'].includes(req.method)) return send(res, 405, 'Method Not Allowed');
      // A build-addressed entry path lets a stale CDN/browser HTML response
      // recover without relying on deprecated force-reload behavior. It maps to
      // the same canonical index handler, whose body carries the current build
      // identity and content-addressed bundle URLs.
      if (/^\/__chatui\/[a-z0-9:_-]{8,160}\/?$/i.test(pathname)) req.url = '/';
      return await serveStatic(req, res, { root, rootWithSep, buildIdentity, announcementsDir });
    } catch (error) {
      routeError = error;
      throw error;
    } finally {
      const capturedStatus = res.getCapturedStatus ? res.getCapturedStatus() : (res.statusCode || 200);
      const statusCode = routeError && Number(capturedStatus) < 400
        ? Number(routeError?.statusCode || routeError?.status) || 500
        : capturedStatus;
      const reportAccessLogFailure = error => {
        try {
          errorLog?.log?.(error, { source: 'access-log', route: routeTag, traceId: reqTraceId });
        } catch (loggingError) {
          console.error('[router] failed to report access-log failure', {
            name: String(loggingError?.name || 'Error'),
            code: String(loggingError?.code || 'ACCESS_LOG_ERROR_REPORT_FAILED'),
          });
        }
      };
      try {
        const logged = accessLog?.log(req, res, {
          statusCode,
          durationMs: performance.now() - startMs,
          route: routeTag,
          traceId: reqTraceId,
        });
        if (accessLog && accessLog.enabled !== false && logged === false) {
          const error = new Error('Access log write failed');
          error.code = 'ACCESS_LOG_WRITE_FAILED';
          reportAccessLogFailure(error);
        }
      } catch (error) {
        reportAccessLogFailure(error);
      }
    }
  };
}

module.exports = { createRouter };
