'use strict';

const contract = require('../../../../shared/agent-contract');

const MAX_RESOURCE_IDS = 4;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function resourceToolError(message, code = 'AGENT_RESOURCE_READ_FAILED', statusCode = 400, options = {}) {
  const error = new Error(String(message || '附件读取失败'));
  error.code = String(code || 'AGENT_RESOURCE_READ_FAILED');
  error.statusCode = Number(statusCode) || 400;
  if (options.fatal === true) error.fatal = true;
  if (options.fatal === false) error.fatal = false;
  if (options.toolMessage) error.toolMessage = String(options.toolMessage);
  if (options.toolTraceSummary) error.toolTraceSummary = String(options.toolTraceSummary);
  return error;
}

function isAbortLike(error, signal = null) {
  return !!signal?.aborted
    || error?.name === 'AbortError'
    || error?.cancelled === true
    || ['AGENT_CANCELLED', 'JOB_CANCELLED', 'JOB_STOPPED'].includes(String(error?.code || ''));
}

function validateResourceIds(args = {}) {
  if (!isPlainObject(args)) {
    throw resourceToolError('附件读取参数格式无效。', 'AGENT_INVALID_TOOL_ARGUMENTS', 400, {
      fatal: false,
      toolMessage: 'resource_read 参数必须是 JSON 对象，并提供 resource_ids 数组。',
    });
  }
  const unknown = Object.keys(args).filter(key => key !== 'resource_ids');
  if (unknown.length) {
    throw resourceToolError(`附件读取不支持参数：${unknown.join('、')}`, 'AGENT_INVALID_TOOL_ARGUMENTS', 400, {
      fatal: false,
      toolMessage: `resource_read 不支持参数：${unknown.join('、')}。`,
    });
  }
  if (!Array.isArray(args.resource_ids) || !args.resource_ids.length || args.resource_ids.length > MAX_RESOURCE_IDS) {
    throw resourceToolError(`resource_ids 必须是 1-${MAX_RESOURCE_IDS} 个资源 ID。`, 'AGENT_INVALID_TOOL_ARGUMENTS', 400, {
      fatal: false,
      toolMessage: `resource_ids 必须包含 1-${MAX_RESOURCE_IDS} 个资源清单中的 ID。`,
    });
  }
  const ids = [];
  for (const value of args.resource_ids) {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id)) {
      throw resourceToolError('resource_ids 包含非法 ID。', 'AGENT_INVALID_TOOL_ARGUMENTS', 400, {
        fatal: false,
        toolMessage: 'resource_ids 包含非法 ID，请只使用资源清单中的 ID。',
      });
    }
    if (ids.includes(id)) {
      throw resourceToolError('resource_ids 不能重复。', 'AGENT_INVALID_TOOL_ARGUMENTS', 400, {
        fatal: false,
        toolMessage: 'resource_ids 不能包含重复 ID。',
      });
    }
    ids.push(id);
  }
  return ids;
}

function resourceSummary(resource = {}) {
  const summary = {
    id: resource.id,
    type: resource.type,
    name: resource.name,
    mime: resource.mime,
    source: resource.source,
    available: resource.deferred !== true,
  };
  const textChars = Number(resource.textMeta?.totalChars ?? resource.textChars ?? (typeof resource.text === 'string' ? resource.text.length : 0));
  if (resource.type === 'file' && Number.isSafeInteger(textChars) && textChars > 0) summary.textChars = textChars;
  if (resource.textMeta?.truncated === true || resource.textTruncated === true) summary.textTruncated = true;
  if (resource.textUnavailable === true) summary.textUnavailable = true;
  if (resource.type === 'image' && Number(resource.width) > 0) summary.width = Math.floor(Number(resource.width));
  if (resource.type === 'image' && Number(resource.height) > 0) summary.height = Math.floor(Number(resource.height));
  return summary;
}

function createResourceToolAdapter({ resources = [], loadResources = null } = {}) {
  const mutableResources = Array.isArray(resources) ? resources : [];

  function listTools() {
    if (!mutableResources.some(resource => resource?.deferred === true)) return [];
    return [{
      name: contract.AGENT_TOOL_NAMES.resourceRead,
      title: '读取附件',
      description: '仅当最后一条用户消息确实需要查看、总结、分析或辨认资源清单中的图片或文件内容时调用。若最后一条用户消息明确指代最近生成的图片（如“最后一张”“第 N 张”“上一张”“刚才那张”），必须按最近批次和 sourceIndex 定位对应资源 ID 并先调用本工具读取，不得因资源尚未加载或标为 source=history 就声称没有图片。先根据元数据判断哪些资源与当前任务直接相关，只传入这些资源 ID；不得为了未指代的无关历史资源调用。每次最多读取 4 个资源。加载成功后，原始内容会在下一轮按原始对话轮次作为附件证据提供；不要猜测未读取资源的内容。图片编辑工具会自动读取目标图、参考图、风格图和蒙版，不需要先调用本工具。',
      inputSchema: {
        type: 'object',
        properties: {
          resource_ids: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_RESOURCE_IDS,
            uniqueItems: true,
            items: {
              type: 'string',
              pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$',
            },
            description: '当前任务真正需要读取的资源 ID，必须是规范资源清单中存在的 ID',
          },
        },
        required: ['resource_ids'],
        additionalProperties: false,
      },
      source: 'builtin',
      risk: 'read',
      effect: 'none',
      cachePolicy: 'reuse',
      timeoutMs: contract.AGENT_BUILTIN_TOOL_TIMEOUT_MS,
      outputBudgetBytes: contract.AGENT_TOOL_OUTPUT_BUDGET,
      toolName: contract.AGENT_TOOL_NAMES.resourceRead,
      capability: 'chat',
      stage: 'execute_capability',
    }];
  }

  async function execute({ name = '', args = {}, signal = null } = {}) {
    if (name !== contract.AGENT_TOOL_NAMES.resourceRead) {
      throw resourceToolError('未知的附件读取工具。', 'AGENT_TOOL_NOT_FOUND', 400, {
        fatal: true,
        toolMessage: contract.AGENT_ERROR_MESSAGES.unavailableCapability,
      });
    }
    const ids = validateResourceIds(args);
    const byId = new Map(mutableResources.map(resource => [String(resource?.id || ''), resource]));
    const missing = ids.filter(id => !byId.has(id));
    if (missing.length) {
      throw resourceToolError('请求的资源不在本轮资源清单中。', 'AGENT_INVALID_TOOL_ARGUMENTS', 400, {
        fatal: false,
        toolMessage: `资源不存在或不属于本轮请求：${missing.join('、')}。请只使用资源清单中的 ID。`,
      });
    }
    const deferredIds = ids.filter(id => byId.get(id)?.deferred === true);
    let loadResult = { loaded: [], failed: [] };
    if (deferredIds.length) {
      if (typeof loadResources !== 'function') {
        throw resourceToolError('附件按需读取服务不可用。', 'AGENT_RESOURCE_READ_UNAVAILABLE', 502, {
          fatal: false,
          toolMessage: '当前无法读取附件原始内容，请直接向用户说明需要重新上传或稍后重试。',
        });
      }
      try {
        loadResult = await loadResources(deferredIds, { signal });
      } catch (error) {
        if (isAbortLike(error, signal)) {
          const abort = new Error('任务已停止');
          abort.name = 'AbortError';
          abort.code = 'AGENT_CANCELLED';
          abort.statusCode = 499;
          abort.cancelled = true;
          throw abort;
        }
        throw resourceToolError('读取附件失败。', 'AGENT_RESOURCE_READ_FAILED', 502, {
          fatal: false,
          toolMessage: '读取附件失败，请告知用户检查本地附件后重试或重新上传。',
          toolTraceSummary: '附件读取失败',
        });
      }
    }
    const failedById = new Map();
    for (const failure of Array.isArray(loadResult?.failed) ? loadResult.failed : []) {
      const id = String(failure?.id || '').trim();
      if (id) failedById.set(id, failure);
    }
    const loaded = [];
    const failed = [];
    for (const id of ids) {
      const resource = byId.get(id);
      if (resource && resource.deferred !== true) {
        loaded.push(resourceSummary(resource));
        continue;
      }
      const failure = failedById.get(id);
      failed.push({
        id,
        message: failure?.message || '附件内容暂时无法读取，请告知用户重新上传或稍后重试。',
      });
    }
    const payload = {
      ok: failed.length === 0,
      loaded,
      ...(failed.length ? { failed } : {}),
      guidance: failed.length
        ? '未能读取的资源不要猜测内容；请先基于已读取内容继续，若任务必需该资源则明确告知用户重新上传或稍后重试。'
        : '资源已加载，下一轮会按原始对话轮次提供为附件证据。请直接基于内容完成当前任务，不要重复调用 resource_read。',
    };
    const summary = failed.length
      ? (loaded.length ? `已读取 ${loaded.length} 个附件，${failed.length} 个不可用` : `未能读取 ${failed.length} 个附件`)
      : `已读取 ${loaded.length} 个附件`;
    return {
      content: JSON.stringify(payload),
      ...(failed.length ? { failed: true } : {}),
      display: {
        capability: 'chat',
        label: '读取附件',
        summary,
        toolName: contract.AGENT_TOOL_NAMES.resourceRead,
      },
    };
  }

  return Object.freeze({ listTools, execute });
}

module.exports = {
  MAX_RESOURCE_IDS,
  validateResourceIds,
  createResourceToolAdapter,
};
