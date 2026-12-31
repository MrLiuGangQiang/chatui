const http = require('http');
const Redis = require('ioredis');
const { APP_VERSION, BUILD_IDENTITY, ROOT, ROOT_WITH_SEP, ANNOUNCEMENTS_DIR, MODEL_RECOMMENDATION_FILE, PLUGINS_FILE, AUTH_DB_FILE, PLUGIN_TIMEOUT_MS, UPSTREAM_TIMEOUT_MS, AGENT_RUN_TIMEOUT_MS, AGENT_MAX_TOOL_CALLS, AGENT_MAX_TOOL_ACTIONS, CONTEXT_WINDOW_TOKENS, CONTEXT_SUMMARIZE_OMITTED, PROVIDER_CAPABILITIES, ALLOWED_PROXY_METHODS, ALLOWED_PROXY_PATHS, REDIS_URL, readPublicConfig } = require('./config');
const { createJobStores, startJobSweeper } = require('./jobs/store');
const { serveStatic } = require('./http/static');
const { send, sendJson, sendMethodNotAllowed } = require('./http/response');
const { createJobHandlers } = require('./jobs/chat-image');
const { closeJobSubscribers, closeJobSubscribersForId } = require('./jobs/events');
const { createImageBatchJobHandlers } = require('./jobs/image-batch');
const { createOpenAiProxy } = require('./proxy/openai');
const { createRouter } = require('./api/router');
const { createPostgresConfig, createPostgresPool } = require('./db/postgres');
const { createUsageStatsRepository } = require('./usage/stats-repository');
const { createPresenceService, startPresenceSweeper } = require('./services/presence.service');
const { createRedisPresenceService } = require('./services/presence.redis');
const { createDingTalkFeedbackSender } = require('./services/dingtalk-feedback.service');
const { createFeedbackReviewer } = require('./services/feedback-review.service');
const { createUsageAccessValidator } = require('./services/usage-access.service');
const { readReleaseNotes } = require('./services/release-notes.service');
const { readAnnouncements } = require('./services/announcements.service');
const { createAnnouncementEvents } = require('./services/announcement-events.service');
const { readModelRecommendation } = require('./services/model-recommendation.service');
const { createPluginService } = require('./services/plugin.service');
const { createAccountService } = require('./services/account.service');
const { createRedisCacheService } = require('./services/redis-cache.service');
const { createRedisIdempotencyService } = require('./services/redis-idempotency.service');
const { createRedisRateLimitService } = require('./services/redis-rate-limit.service');
const { createRedisJobStateService, buildJobSnapshot } = require('./jobs/redis-state');
const { createWebSearchCapabilityService } = require('./services/agent/web-search-capability.service');
const { createImageCapabilityService } = require('./services/image-capability.service');
const { createLoggers } = require('./logging');
const { createRequestPrincipalService } = require('./security/request-principal');

function createApp({ principalSecretFile = '' } = {}) {
  const loggers = createLoggers({ root: ROOT });
  const { accessLog, errorLog, serverLog, requestTrace, newTrace } = loggers;
  const requestPrincipal = createRequestPrincipalService({ secretFile: principalSecretFile });
  const redisCache = createRedisCacheService({ url: REDIS_URL, errorLog });
  let redisCoordinationClient = null;
  let redisJobReader = null;
  if (REDIS_URL) {
    redisCoordinationClient = new Redis(REDIS_URL, {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 3000,
      retryStrategy: times => Math.min(1000 * Math.max(1, Number(times) || 1), 15000),
    });
    redisJobReader = new Redis(REDIS_URL, {
      enableOfflineQueue: false,
      maxRetriesPerRequest: null,
      connectTimeout: 3000,
      retryStrategy: times => Math.min(1000 * Math.max(1, Number(times) || 1), 15000),
    });
    for (const client of [redisCoordinationClient, redisJobReader]) {
      client.on('error', error => {
        try { errorLog.log(error, { source: 'redis-coordination' }); } catch {}
      });
    }
  }
  const idempotencyTable = createRedisIdempotencyService({ client: redisCoordinationClient, errorLog });
  const rateLimiter = createRedisRateLimitService({ client: redisCoordinationClient, errorLog });
  const accountService = createAccountService({ filePath: AUTH_DB_FILE, cache: redisCache, errorLog });
  const announcementEvents = createAnnouncementEvents({ runtimeDir: ANNOUNCEMENTS_DIR });
  const pluginService = createPluginService({ configPath: PLUGINS_FILE, timeoutMs: PLUGIN_TIMEOUT_MS, cache: redisCache });
  const webSearchCapability = createWebSearchCapabilityService({ cache: redisCache });
  const imageCapability = createImageCapabilityService({ cache: redisCache });
  const readRuntimePublicConfig = () => ({ ...readPublicConfig(), modelRecommendation: readModelRecommendation({ filePath: MODEL_RECOMMENDATION_FILE }), webSearch: pluginService.publicWebSearchConfig() });
  const postgresConfig = createPostgresConfig();
  const postgresPool = createPostgresPool(postgresConfig);
  const usageStats = postgresPool ? createUsageStatsRepository(postgresPool) : null;
  const feedbackSender = createDingTalkFeedbackSender();
  const feedbackReviewer = createFeedbackReviewer();
  const usageAccessValidator = createUsageAccessValidator();
  let presenceRedis = null;
  let presenceRedisSubscriber = null;
  let presence = createPresenceService();
  if (REDIS_URL) {
    presenceRedis = new Redis(REDIS_URL, { enableOfflineQueue: false, maxRetriesPerRequest: 2, connectTimeout: 5000 });
    presenceRedisSubscriber = new Redis(REDIS_URL, { enableOfflineQueue: true });
    presence = createRedisPresenceService({ redis: presenceRedis, subscriber: presenceRedisSubscriber });
    for (const client of [presenceRedis, presenceRedisSubscriber]) {
      client.on('error', error => {
        try { errorLog.log(error, { source: 'presence-redis' }); } catch {}
      });
    }
    Promise.resolve(presence.start()).catch(error => {
      try { errorLog.log(error, { source: 'presence-redis-subscribe' }); } catch {}
    });
  }
  const presenceSweeper = startPresenceSweeper(presence);
  const jobSubscribers = new Map();
  let applyRemoteJobUpdate = () => {};
  let handleRunnerCommand = async () => {
    const error = new Error('任务执行实例尚未就绪，请稍后重试。');
    error.code = 'JOB_RUNNER_COMMAND_UNAVAILABLE';
    error.statusCode = 503;
    throw error;
  };
  const redisJobState = createRedisJobStateService({
    client: redisCoordinationClient,
    reader: redisJobReader,
    errorLog,
    onUpdate: (kind, job) => applyRemoteJobUpdate(kind, job),
    onDelete: (kind, id) => closeJobSubscribersForId(jobSubscribers, id),
    onCommand: (name, payload) => handleRunnerCommand(name, payload),
    hasLocalSubscriber: (_kind, id) => {
      const subscribers = jobSubscribers.get(String(id));
      return !!(subscribers && subscribers.size);
    },
  });
  const syncJob = (job, { flush = false } = {}) => {
    if (!job?.kind) return false;
    return flush ? redisJobState.saveNow(job, { kind: job.kind }) : redisJobState.schedule(job, { kind: job.kind });
  };
  const loadJob = (kind, id) => redisJobState.load(kind, id);
  const removeJob = (kind, id) => redisJobState.remove(kind, id);
  const forwardJobCommand = (runnerInstanceId, name, payload, options) => (
    redisJobState.command(runnerInstanceId, name, payload, options)
  );
  // Late-bound so the job stores can be created before the job handlers that
  // own notifyJob. A store evicting a still-running job (TTL timeout or the
  // max-jobs bound) must surface a terminal state to its SSE subscribers;
  // without this the subscription hangs until client-side polling
  // rediscovers the job is gone.
  const jobEviction = { notify: null };
  const handleJobEvicted = (job, reason, store) => {
    const evictionError = new Error(`job evicted from ${store?.name || 'unknown'} store: ${reason}`);
    evictionError.code = 'JOB_EVICTED';
    errorLog.log(evictionError, { source: 'job-store', jobId: String(job?.id || ''), reason: String(reason || '') });
    try { jobEviction.notify?.(job); } catch {}
  };
  const { imageJobs, chatJobs, imageBatchJobs, agentJobs } = createJobStores({ onEvict: handleJobEvicted });
  const sweeper = startJobSweeper([imageJobs, chatJobs, imageBatchJobs, agentJobs]);
  const jobHandlers = createJobHandlers({
    imageJobs,
    chatJobs,
    agentJobs,
    pluginService,
    webSearchCapability,
    imageCapability,
    jobSubscribers,
    syncJob: redisJobState.enabled ? syncJob : null,
    loadJob,
    removeJob,
    forwardJobCommand,
    snapshotJob: job => buildJobSnapshot(job, job?.kind),
    upstreamTimeoutMs: UPSTREAM_TIMEOUT_MS,
    agentRunTimeoutMs: AGENT_RUN_TIMEOUT_MS,
    agentMaxToolCalls: AGENT_MAX_TOOL_CALLS,
    agentMaxToolActions: AGENT_MAX_TOOL_ACTIONS,
    contextWindowTokens: CONTEXT_WINDOW_TOKENS,
    summarizeOmitted: CONTEXT_SUMMARIZE_OMITTED,
    requestTrace,
    errorLog,
    idempotencyTable,
    providerCapabilities: PROVIDER_CAPABILITIES,
  });
  const {
    makeChatJob,
    abortJob,
    disposeJob,
    publicJob,
    notifyJob,
    subscribeJob,
    startImageJob,
    getImageJob,
    registerChatStreamJob,
    startChatJob,
    getChatJob,
    updateChatJobFromStreamChunk,
    startAgentJob,
    getAgentJob,
    getAgentArtifact,
    submitAgentResources,
  } = jobHandlers;
  jobEviction.notify = notifyJob;
  const imageBatchHandlers = createImageBatchJobHandlers({
    imageJobs,
    imageBatchJobs,
    jobSubscribers,
    upstreamTimeoutMs: UPSTREAM_TIMEOUT_MS,
    requestTrace,
    errorLog,
    idempotencyTable,
    providerCapabilities: PROVIDER_CAPABILITIES,
    imageCapability,
    notifyJob,
    syncJob,
    loadJob,
    removeJob,
  });
  const {
    startImageBatchJob,
    getImageBatchJob,
    subscribeImageBatchJob,
    abortImageBatchJob,
    disposeImageBatchJob,
    publicImageBatchJob,
    notifyImageBatchJob,
  } = imageBatchHandlers;
  applyRemoteJobUpdate = (kind, job) => {
    if (kind === 'image_batch') notifyImageBatchJob(job, { remote: true });
    else notifyJob(job, { remote: true });
  };
  if (typeof jobHandlers.handleRunnerCommand === 'function') {
    handleRunnerCommand = jobHandlers.handleRunnerCommand;
  }
  redisJobState.start();
  const { proxy, proxyImage } = createOpenAiProxy({
    chatJobs,
    makeChatJob,
    notifyJob,
    updateChatJobFromStreamChunk,
    upstreamTimeoutMs: UPSTREAM_TIMEOUT_MS,
    contextWindowTokens: CONTEXT_WINDOW_TOKENS,
    allowedProxyMethods: ALLOWED_PROXY_METHODS,
    allowedProxyPaths: ALLOWED_PROXY_PATHS,
    requestTrace,
    errorLog,
  });
  const route = createRouter({
    appVersion: APP_VERSION,
    buildIdentity: BUILD_IDENTITY,
    readPublicConfig: readRuntimePublicConfig,
    // Logging
    accessLog,
    errorLog,
    serverLog,
    requestTrace,
    newTrace,
    requestPrincipal,
    readChangelog: () => readReleaseNotes({ root: ROOT }),
    readAnnouncements: () => readAnnouncements({ runtimeDir: ANNOUNCEMENTS_DIR }),
    subscribeAnnouncements: announcementEvents.subscribe,
    send,
    sendJson,
    sendMethodNotAllowed,
    serveStatic,
    root: ROOT,
    rootWithSep: ROOT_WITH_SEP,
    announcementsDir: ANNOUNCEMENTS_DIR,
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
  });
  const server = http.createServer(route);

  // Long-lived SSE subscriptions would otherwise keep server.close() waiting
  // until the upstream job finishes. End them before delegating to Node's
  // close so local restarts and container graceful shutdown are prompt.
  const originalClose = server.close.bind(server);
  let closeLogsPromise = null;
  function closeLogsOnce() {
    if (!closeLogsPromise) closeLogsPromise = Promise.resolve().then(() => loggers.close());
    return closeLogsPromise;
  }
  server.close = function closeServer(callback) {
    announcementEvents.close();
    closeJobSubscribers(jobSubscribers);
    return Promise.resolve()
      .then(() => Promise.allSettled([
        Promise.resolve(presence.closeAll()),
        Promise.resolve(redisJobState.stop()),
        Promise.resolve(redisCache.close()),
        Promise.resolve(accountService.close()),
      ]))
      .then(() => {
        originalClose(error => {
          closeLogsOnce().then(
            () => callback?.(error),
            loggingError => {
              console.error('[logging] graceful close failed:', loggingError?.message || loggingError);
              callback?.(error || loggingError);
            },
          );
        });
      });
  };

  serverLog.started({ host: '0.0.0.0', port: 8765 });

  server.on('close', () => {
    announcementEvents.close();
    serverLog.stopped({ reason: 'server.close' });
    clearInterval(sweeper);
    clearInterval(presenceSweeper);
    if (presenceRedisSubscriber) { try { Promise.resolve(presenceRedisSubscriber.disconnect()).catch(() => {}); } catch {} }
    if (presenceRedis) { try { Promise.resolve(presenceRedis.disconnect()).catch(() => {}); } catch {} }
    if (redisJobReader) { try { Promise.resolve(redisJobReader.disconnect()).catch(() => {}); } catch {} }
    if (redisCoordinationClient) { try { Promise.resolve(redisCoordinationClient.disconnect()).catch(() => {}); } catch {} }
    postgresPool?.end?.().catch(err => {
      console.error('[postgres] failed to close pool:', err);
      errorLog.log(err, { source: 'postgres' });
    });
  });
  return { server, stores: { imageJobs, chatJobs, imageBatchJobs, agentJobs }, accountService, sweeper, requestTrace, accessLog, errorLog, serverLog, flushLogs: loggers.flush, closeLogs: closeLogsOnce };
}

module.exports = { createApp };
