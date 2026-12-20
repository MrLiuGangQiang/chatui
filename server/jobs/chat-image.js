const { createJobEvents, publicJob } = require('./common');
const { createChatJobHandlers } = require('./chat');
const { createImageJobHandlers } = require('./image');
const { createAgentJobHandlers } = require('./agent');

function createJobHandlers({ imageJobs, chatJobs, agentJobs, pluginService = null, jobSubscribers, upstreamTimeoutMs, agentRunTimeoutMs, contextWindowTokens, requestTrace, errorLog, idempotencyTable = null, providerCapabilities = null }) {
  const { notifyJob, subscribeJob, abortJob, disposeJob } = createJobEvents({ jobSubscribers });
  const imageHandlers = createImageJobHandlers({ imageJobs, notifyJob, upstreamTimeoutMs, requestTrace, errorLog, idempotencyTable, providerCapabilities });
  const chatHandlers = createChatJobHandlers({ chatJobs, notifyJob, upstreamTimeoutMs, contextWindowTokens, requestTrace, errorLog, idempotencyTable, providerCapabilities, pluginService });
  const agentHandlers = agentJobs
    ? createAgentJobHandlers({ agentJobs, pluginService, notifyJob, upstreamTimeoutMs, agentRunTimeoutMs, contextWindowTokens, errorLog, providerCapabilities })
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
