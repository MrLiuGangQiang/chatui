const { createJobEvents, publicJob } = require('./common');
const { createChatJobHandlers } = require('./chat');
const { createImageJobHandlers } = require('./image');
const { createAgentJobHandlers } = require('./agent');

function createJobHandlers({ imageJobs, chatJobs, agentJobs, pluginService = null, jobSubscribers, syncJob = null, loadJob = null, removeJob = null, forwardJobCommand = null, snapshotJob = null, upstreamTimeoutMs, agentRunTimeoutMs, agentMaxToolCalls, agentMaxToolActions, contextWindowTokens, summarizeOmitted = false, requestTrace, errorLog, idempotencyTable = null, providerCapabilities = null, webSearchCapability = null, imageCapability = null }) {
  const { notifyJob, subscribeJob, abortJob: abortLocalJob, disposeJob } = createJobEvents({ jobSubscribers, syncJob, loadJob, removeJob });
  const imageHandlers = createImageJobHandlers({ imageJobs, notifyJob, syncJob, loadJob, upstreamTimeoutMs, requestTrace, errorLog, idempotencyTable, providerCapabilities, imageCapability });
  const chatHandlers = createChatJobHandlers({ chatJobs, notifyJob, syncJob, loadJob, upstreamTimeoutMs, contextWindowTokens, requestTrace, errorLog, idempotencyTable, providerCapabilities, pluginService });
  const agentHandlers = agentJobs
    ? createAgentJobHandlers({
      agentJobs,
      pluginService,
      notifyJob,
      syncJob,
      loadJob,
      forwardCommand: forwardJobCommand,
      snapshotJob,
      localAbortJob: abortLocalJob,
      upstreamTimeoutMs,
      agentRunTimeoutMs,
      agentMaxToolCalls,
      agentMaxToolActions,
      contextWindowTokens,
      summarizeOmitted,
      requestTrace,
      errorLog,
      providerCapabilities,
      webSearchCapability,
      imageCapability,
    })
    : {};
  const abortJob = (store, id, principal, message) => (
    agentJobs && store === agentJobs && typeof agentHandlers.abortAgentJob === 'function'
      ? agentHandlers.abortAgentJob(store, id, principal, message)
      : abortLocalJob(store, id, principal, message)
  );

  return {
    ...chatHandlers,
    ...imageHandlers,
    ...agentHandlers,
    abortJob,
    disposeJob,
    publicJob,
    notifyJob,
    subscribeJob,
    handleRunnerCommand: agentHandlers.handleRunnerCommand || null,
  };
}

module.exports = { createJobHandlers };
