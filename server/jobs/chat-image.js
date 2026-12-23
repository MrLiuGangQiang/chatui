const { createJobEvents, publicJob } = require('./common');
const { createChatJobHandlers } = require('./chat');
const { createImageJobHandlers } = require('./image');
const { createAgentJobHandlers } = require('./agent');

function createJobHandlers({ imageJobs, chatJobs, agentJobs, pluginService = null, jobSubscribers, syncJob = null, loadJob = null, removeJob = null, upstreamTimeoutMs, agentRunTimeoutMs, contextWindowTokens, requestTrace, errorLog, idempotencyTable = null, providerCapabilities = null, webSearchCapability = null }) {
  const { notifyJob, subscribeJob, abortJob, disposeJob } = createJobEvents({ jobSubscribers, syncJob, loadJob, removeJob });
  const imageHandlers = createImageJobHandlers({ imageJobs, notifyJob, syncJob, loadJob, upstreamTimeoutMs, requestTrace, errorLog, idempotencyTable, providerCapabilities });
  const chatHandlers = createChatJobHandlers({ chatJobs, notifyJob, syncJob, loadJob, upstreamTimeoutMs, contextWindowTokens, requestTrace, errorLog, idempotencyTable, providerCapabilities, pluginService });
  const agentHandlers = agentJobs
    ? createAgentJobHandlers({ agentJobs, pluginService, notifyJob, syncJob, loadJob, upstreamTimeoutMs, agentRunTimeoutMs, contextWindowTokens, errorLog, providerCapabilities, webSearchCapability })
    : {};

  return {
    ...chatHandlers,
    ...imageHandlers,
    ...agentHandlers,
    abortJob,
    disposeJob,
    publicJob,
    notifyJob,
    subscribeJob,
  };
}

module.exports = { createJobHandlers };
