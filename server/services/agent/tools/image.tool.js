'use strict';

const crypto = require('crypto');
const { createUpstreamFetch } = require('../../../jobs/common');
const { jobCancellationSignal, requestJobCancellation } = require('../../../jobs/cancellation');
const {
  prepareImageJobRequest,
  createImageJobFromRequestBody,
  runImageJob,
} = require('../../../jobs/image');
const { imageLimiter: defaultImageLimiter, withImageLimiter } = require('../../../concurrency');
const { MAX_IMAGE_PROXY_BYTES } = require('../../../proxy/openai');
const contract = require('../../../../shared/agent-contract');
const capabilityRegistry = require('../../../../shared/capability-registry');
const imageSizePolicy = require('../../../../shared/image-size-policy');
const { assertProviderCapability } = require('../../../validators/provider-capability.validator');

const MAX_IMAGE_ARTIFACTS = contract.AGENT_IMAGE_TASK_MAX;
const MAX_ARTIFACT_BYTES = contract.AGENT_IMAGE_TASK_MAX_BYTES;
const DEFAULT_IMAGE_COUNT = contract.AGENT_IMAGE_PER_CALL_DEFAULT;
const MAX_IMAGE_COUNT = contract.AGENT_IMAGE_PER_CALL_MAX;
const MAX_ARTIFACT_MEGABYTES = Math.round(MAX_ARTIFACT_BYTES / (1024 * 1024));
const MAX_PROMPT_CHARS = 8000;
const MAX_TASK_PROMPT_CHARS = 2000;
const MAX_RESOURCE_IDS = 4;
const MAX_IMAGE_EDGE = 100000;
const SUPPORTED_IMAGE_MIMES = new Set(
  Array.isArray(contract.AGENT_EDITABLE_IMAGE_MIMES) && contract.AGENT_EDITABLE_IMAGE_MIMES.length
    ? contract.AGENT_EDITABLE_IMAGE_MIMES
    : ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
);

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value = '') {
  return String(value ?? '').trim();
}

function isEditableImageMime(value = '') {
  const mime = stringValue(value).toLowerCase();
  return typeof contract.isEditableImageMime === 'function'
    ? contract.isEditableImageMime(mime)
    : SUPPORTED_IMAGE_MIMES.has(mime);
}

function normalizePromptComparison(value = '') {
  return stringValue(value).normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();
}

function buildImagePrompts({ prompt, prompts, isEdit, stylePrompt = '' }) {
  const normalizedCommon = normalizePromptComparison(prompt);
  return prompts.map((taskPrompt, index) => {
    let composed = prompt || taskPrompt;
    if (prompts.length > 1 || (prompt && normalizePromptComparison(taskPrompt) !== normalizedCommon)) {
      const taskKind = isEdit ? '独立改图任务' : '独立生图任务';
      const focus = isEdit
        ? '最终只输出这一张编辑结果，不要生成多张、拼图或网格，不要把其他任务合并进来。'
        : '最终只输出这一张图片，不要生成多张、拼图或网格，不要把其他任务合并进来。';
      const instruction = `本次只执行第 ${index + 1}/${prompts.length} 个${taskKind}，必须与其他图片不同：\n${taskPrompt}`;
      composed = [prompt, instruction, focus].filter(Boolean).join('\n\n');
    }
    if (!isEdit && stylePrompt) {
      composed = `${composed}\n\n图片样式要求：\n${stylePrompt}`;
    }
    if (composed.length > MAX_PROMPT_CHARS) {
      throw imageToolError(
        `第 ${index + 1} 个图片任务拼接后的提示词超过 ${MAX_PROMPT_CHARS} 个字符。`,
        'AGENT_INVALID_TOOL_ARGUMENTS',
        400,
        {
          fatal: false,
          toolMessage: `第 ${index + 1} 个任务的最终提示词超过 ${MAX_PROMPT_CHARS} 个字符，请精简 prompt 或 prompts 后重试；本次未生成任何图片。`,
          toolTraceSummary: '逐图任务提示词过长，未执行生成',
        },
      );
    }
    return composed;
  });
}

function imageTaskSignature({ kind, args, taskPrompt }) {
  const references = Array.isArray(args.reference_image_ids) ? [...args.reference_image_ids].sort() : [];
  const styleReferences = Array.isArray(args.style_reference_image_ids) ? [...args.style_reference_image_ids].sort() : [];
  return JSON.stringify([
    kind,
    stringValue(args.target_image_id),
    references,
    styleReferences,
    stringValue(args.mask_image_id),
    normalizePromptComparison(taskPrompt),
  ]);
}

function imageToolError(message, code = 'AGENT_IMAGE_FAILED', statusCode = 502, options = {}) {
  const error = new Error(String(message || '图片能力调用失败'));
  error.code = String(code || 'AGENT_IMAGE_FAILED');
  error.statusCode = Number(statusCode) || 502;
  if (options.fatal === true) error.fatal = true;
  if (options.fatal === false) error.fatal = false;
  if (options.userMessage) error.userMessage = String(options.userMessage);
  if (options.toolMessage) error.toolMessage = String(options.toolMessage);
  if (options.toolTraceSummary) error.toolTraceSummary = String(options.toolTraceSummary);
  if (options.cause) error.cause = options.cause;
  return error;
}

function abortError(message = '任务已停止') {
  const error = new Error(message);
  error.name = 'AbortError';
  error.code = 'AGENT_CANCELLED';
  error.statusCode = 499;
  error.cancelled = true;
  return error;
}

function imageToolErrorFromJob(job = {}) {
  const status = Number(job.errorStatus) || 0;
  const authFailure = status === 401 || status === 403;
  const message = stringValue(job.error) || '图片能力调用失败，请稍后重试。';
  return imageToolError(message, job.errorCode || 'AGENT_IMAGE_FAILED', status || 502, {
    fatal: authFailure,
    userMessage: authFailure ? '图片服务鉴权失败，请检查 API Key 或模型权限后重试。' : message,
    toolMessage: authFailure ? undefined : '图片能力调用失败，请根据现有信息继续处理或向用户说明。',
    toolTraceSummary: '图片能力调用失败，已交回模型处理',
  });
}

function imageMagicMime(buffer = Buffer.alloc(0)) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buffer.length >= 6 && /^GIF8[79]a$/.test(buffer.subarray(0, 6).toString('ascii'))) return 'image/gif';
  return '';
}

function validateImageBuffer(buffer, mime) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || !SUPPORTED_IMAGE_MIMES.has(mime)) return false;
  if (mime === 'image/png') {
    if (buffer.length < 33 || imageMagicMime(buffer) !== 'image/png') return false;
    if (buffer.subarray(12, 16).toString('ascii') !== 'IHDR') return false;
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    return width > 0 && height > 0 && width <= MAX_IMAGE_EDGE && height <= MAX_IMAGE_EDGE;
  }
  if (mime === 'image/gif') {
    if (buffer.length < 10 || imageMagicMime(buffer) !== 'image/gif') return false;
    const width = buffer.readUInt16LE(6);
    const height = buffer.readUInt16LE(8);
    return width > 0 && height > 0 && width <= MAX_IMAGE_EDGE && height <= MAX_IMAGE_EDGE;
  }
  if (mime === 'image/jpeg') {
    if (buffer.length < 4 || imageMagicMime(buffer) !== 'image/jpeg') return false;
    return buffer.indexOf(Buffer.from([0xff, 0xd9]), 2) >= 0;
  }
  if (mime === 'image/webp') {
    if (buffer.length < 16 || imageMagicMime(buffer) !== 'image/webp') return false;
    const chunk = buffer.subarray(12, 16).toString('ascii');
    if (!['VP8 ', 'VP8L', 'VP8X'].includes(chunk)) return false;
    const riffSize = buffer.readUInt32LE(4);
    return riffSize >= 4 && riffSize + 8 <= buffer.length;
  }
  return false;
}

function imageMimeForFormat(format = '', buffer = Buffer.alloc(0), mimeHint = '') {
  const magic = imageMagicMime(buffer);
  if (magic && validateImageBuffer(buffer, magic)) return magic;
  const hint = String(mimeHint || '').split(';')[0].trim().toLowerCase().replace(/^image\/jpg$/, 'image/jpeg');
  if (SUPPORTED_IMAGE_MIMES.has(hint) && validateImageBuffer(buffer, hint)) return hint;
  return '';
}

function extensionForMime(mime = '') {
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'image/gif') return 'gif';
  return mime === 'image/png' ? 'png' : '';
}

function imageDimensions(buffer = Buffer.alloc(0), mime = '') {
  if (mime === 'image/png' && buffer.length >= 24) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (mime === 'image/gif' && buffer.length >= 10) {
    return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
  }
  return { width: 0, height: 0 };
}

function decodeBase64Image(value = '') {
  const raw = String(value || '').trim();
  const base64 = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw;
  const compact = base64.replace(/\s+/g, '');
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) {
    throw imageToolError('图片数据无效，请重试。', 'AGENT_IMAGE_RESULT_INVALID', 502);
  }
  const buffer = Buffer.from(compact, 'base64');
  if (!buffer.length) throw imageToolError('图片数据为空，请重试。', 'AGENT_IMAGE_RESULT_INVALID', 502);
  return buffer;
}

function validBase64Payload(value = '') {
  const compact = String(value || '').replace(/\s+/g, '');
  return !!compact && /^[A-Za-z0-9+/]+={0,2}$/.test(compact) && compact.length % 4 !== 1;
}

function resourceDataUrl(resource = {}) {
  const mime = stringValue(resource.mime).toLowerCase();
  if (!SUPPORTED_IMAGE_MIMES.has(mime)) return '';
  if (typeof resource.data === 'string' && resource.data.trim()) {
    const raw = resource.data.trim();
    if (/^data:/i.test(raw)) {
      const comma = raw.indexOf(',');
      if (comma < 0) return '';
      const metadata = raw.slice(5, comma).split(';');
      const header = metadata.shift()?.trim().toLowerCase() || '';
      const hasBase64 = metadata.some(item => item.trim().toLowerCase() === 'base64');
      if (header !== mime || !hasBase64 || !validBase64Payload(raw.slice(comma + 1))) return '';
      return raw;
    }
    const compact = raw.replace(/\s+/g, '');
    if (!validBase64Payload(compact)) return '';
    return `data:${mime};base64,${compact}`;
  }
  if (Buffer.isBuffer(resource.buffer) && resource.buffer.length) {
    return `data:${mime};base64,${resource.buffer.toString('base64')}`;
  }
  return '';
}

function resourceImageFile(resource = {}, role = 'target') {
  const mime = typeof resource.mime === 'string' ? resource.mime.trim().toLowerCase() : '';
  if (!isEditableImageMime(mime)) {
    throw imageToolError('图片资源格式不受支持。', 'AGENT_IMAGE_FORMAT_UNSUPPORTED', 400, {
      fatal: false,
      toolMessage: '当前图片格式仅支持查看，不能直接编辑。请转换为 PNG、JPEG、WebP 或 GIF 后重新上传，再继续编辑。',
      toolTraceSummary: '图片格式不支持直接编辑，已交回模型处理',
    });
  }
  const dataUrl = resourceDataUrl({ ...resource, mime });
  if (!dataUrl) throw imageToolError('图片资源内容不可用，请重新上传或重新生成。', 'AGENT_RESOURCE_INVALID', 400, { fatal: true });
  const id = typeof resource.id === 'string' ? resource.id.trim() : '';
  const name = typeof resource.name === 'string' ? resource.name.trim() : '';
  if (!id || !name) {
    throw imageToolError('图片资源缺少合法标识或名称。', 'AGENT_RESOURCE_INVALID', 400, { fatal: true });
  }
  return {
    data: dataUrl,
    type: mime,
    name,
    routeRole: role,
    routeResourceKey: id,
    routeId: id,
    routeReferenceId: id,
  };
}

function validateResourceIdArray(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_RESOURCE_IDS) {
    throw imageToolError(`${label} 最多支持 ${MAX_RESOURCE_IDS} 个资源 ID。`, 'AGENT_RESOURCE_INVALID', 400, {
      fatal: false,
      toolMessage: `参数 ${label} 格式无效，最多支持 ${MAX_RESOURCE_IDS} 个资源 ID。`,
    });
  }
  const ids = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || item !== item.trim() || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(item)) {
      throw imageToolError(`${label} 包含无效的资源 ID。`, 'AGENT_RESOURCE_INVALID', 400, {
        fatal: false,
        toolMessage: `参数 ${label} 包含无效的资源 ID。`,
      });
    }
    if (seen.has(item)) {
      throw imageToolError(`${label} 包含重复的资源 ID。`, 'AGENT_RESOURCE_INVALID', 400, {
        fatal: false,
        toolMessage: `参数 ${label} 不能包含重复的资源 ID。`,
      });
    }
    seen.add(item);
    ids.push(item);
  }
  return ids;
}
async function readResponseBuffer(response, maxBytes = MAX_IMAGE_PROXY_BYTES, touch = null) {
  const body = response?.body;
  if (!body || typeof body[Symbol.asyncIterator] !== 'function') {
    const arrayBuffer = await response?.arrayBuffer?.();
    const buffer = Buffer.from(arrayBuffer || []);
    if (buffer.length > maxBytes) {
      throw imageToolError('上游返回的图片过大，无法保存。', 'AGENT_IMAGE_RESULT_TOO_LARGE', 413, {
        fatal: false,
        toolMessage: '上游返回的图片过大，无法保存。',
      });
    }
    return buffer;
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of body) {
    touch?.();
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maxBytes) {
      throw imageToolError('上游返回的图片过大，无法保存。', 'AGENT_IMAGE_RESULT_TOO_LARGE', 413, {
        fatal: false,
        toolMessage: '上游返回的图片过大，无法保存。',
      });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, bytes);
}

function validateImageRunArgs(args = {}, mode = 'image') {
  return validateImageArgs(args, mode, MAX_IMAGE_COUNT);
}

function validateImageArgs(args, mode, promptLimit) {
  const invalid = (toolMessage, toolTraceSummary = '') => {
    throw imageToolError(toolMessage, 'AGENT_INVALID_TOOL_ARGUMENTS', 400, {
      fatal: false,
      toolMessage,
      ...(toolTraceSummary ? { toolTraceSummary } : {}),
    });
  };
  if (!isPlainObject(args)) invalid('图片工具参数格式无效，请使用 JSON 对象。', '图片工具参数无效，未执行操作');
  if (!['image', 'edit_image'].includes(mode)) invalid('图片工具模式无效。', '图片工具模式无效，未执行操作');
  const action = mode === 'edit_image' ? '改图' : '生图';
  const allowed = mode === 'edit_image'
    ? new Set(['prompt', 'prompts', 'target_image_id', 'reference_image_ids', 'style_reference_image_ids', 'mask_image_id', 'count', 'task_count', 'image_only', 'size', 'quality', 'background', 'output_format'])
    : new Set(['prompt', 'prompts', 'count', 'task_count', 'image_only', 'size', 'quality', 'background', 'output_format']);
  const unknown = Object.keys(args).filter(key => !allowed.has(key));
  if (unknown.length) invalid(
    `图片工具不支持参数：${unknown.join('、')}。工具名不属于参数。请只提交声明的字段，多张用 prompts 一次提交完整清单，不嵌套调用。本次未执行。`,
    `图片工具包含不支持参数，未执行${action}`,
  );
  const common = args.prompt ?? '';
  if (typeof common !== 'string') invalid('prompt 必须是字符串。', `图片任务说明格式无效，未执行${action}`);
  if (common.length > MAX_PROMPT_CHARS) invalid(`prompt 不能超过 ${MAX_PROMPT_CHARS} 个字符。`, `图片任务说明过长，未执行${action}`);
  const prompt = common.trim();
  if (args.image_only !== undefined && typeof args.image_only !== 'boolean') invalid('image_only 必须是布尔值。', `图片工具参数无效，未执行${action}`);

  let prompts = null;
  if (args.prompts !== undefined) {
    if (!Array.isArray(args.prompts) || args.prompts.length < 1 || args.prompts.length > promptLimit) {
      const overflow = Array.isArray(args.prompts) && args.prompts.length > MAX_IMAGE_COUNT;
      invalid(
        `prompts 应为逐图独立任务清单，最多 ${MAX_IMAGE_ARTIFACTS} 条，task_count 必须覆盖全部任务。`,
        overflow
          ? `图片清单超出任务张数，未执行${action}`
          : `逐图任务列表无效，未执行${action}`,
      );
    }
    const seen = new Set();
    prompts = args.prompts.map((item, index) => {
      if (typeof item !== 'string' || !item.trim()) invalid(`prompts[${index}] 必须是非空字符串。`, `逐图任务列表无效，未执行${action}`);
      const value = item.trim();
      if (value.length > MAX_TASK_PROMPT_CHARS) invalid(`prompts[${index}] 不能超过 ${MAX_TASK_PROMPT_CHARS} 个字符，请精简该张图片的任务说明。`, `逐图任务说明过长，未执行${action}`);
      const key = normalizePromptComparison(value);
      if (seen.has(key)) {
        invalid(
          `prompts 中每个独立任务必须不同，prompts[${index}] 与其他任务重复；请写出不同的主体、品种、场景、视角或风格，不能复制同一提示词或只改序号。`,
          `逐图任务说明重复，未执行${action}`,
        );
      }
      seen.add(key);
      return value;
    });
  }

  // prompts is authoritative for the batch task list; count is an optional hint and
  // must not reject a valid batch when a caller puts the task total there.
  let requestedCount = null;
  if (args.count !== undefined) {
    const numeric = Number(args.count);
    if (Number.isInteger(numeric) && numeric >= 1) requestedCount = numeric;
    else if (!prompts) invalid('count 必须是正整数。', `本批数量无效，未执行${action}`);
  }
  if (!prompts) {
    if (!prompt) {
      invalid('请提供单张图片的 prompt 或逐图任务列表 prompts，本次未执行。', `缺少任务说明，未执行${action}`);
    }
    if (requestedCount > DEFAULT_IMAGE_COUNT) {
      invalid(
        `多张图片请一次提交 prompts 清单，提供 ${Math.min(requestedCount, MAX_IMAGE_ARTIFACTS)} 个互不相同的独立图片任务，省略 count。`,
        `并发任务缺少逐图说明，未执行${action}`,
      );
    }
    prompts = [prompt];
  }
  const count = prompts.length;

  let taskCount = null;
  if (args.task_count !== undefined) {
    const numeric = Number(args.task_count);
    if (Number.isInteger(numeric) && numeric > 0) taskCount = Math.min(MAX_IMAGE_ARTIFACTS, numeric);
  }
  if (taskCount === null) {
    taskCount = requestedCount !== null && requestedCount > count
      ? Math.min(MAX_IMAGE_ARTIFACTS, requestedCount)
      : count;
  }

  const optionalEnum = (name, values) => {
    if (args[name] === undefined) return '';
    if (typeof args[name] !== 'string' || !values.includes(args[name])) {
      invalid(`${name} 必须是以下值之一：${values.join('、')}。`, `图片参数无效，未执行${action}`);
    }
    return args[name] === 'auto' ? '' : args[name];
  };
  let size = '';
  if (args.size !== undefined) {
    if (typeof args.size !== 'string' || args.size !== args.size.trim()) invalid('size 必须是合法的尺寸字符串。', `图片参数无效，未执行${action}`);
    if (args.size !== 'auto') {
      const checked = imageSizePolicy.validateImageSize(args.size);
      if (!checked.valid || checked.size !== args.size) invalid('size 不在允许的尺寸范围内。', `图片参数无效，未执行${action}`);
      size = args.size;
    }
  }

  const normalized = {
    prompt,
    prompts,
    count,
    task_count: taskCount,
    size,
    quality: optionalEnum('quality', capabilityRegistry.IMAGE_QUALITIES),
    background: optionalEnum('background', capabilityRegistry.IMAGE_BACKGROUNDS),
    output_format: optionalEnum('output_format', capabilityRegistry.IMAGE_OUTPUT_FORMATS),
  };

  if (mode === 'edit_image') {
    if (typeof args.target_image_id !== 'string'
      || args.target_image_id !== args.target_image_id.trim()
      || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(args.target_image_id)) {
      invalid('target_image_id 必须是资源清单中的图片资源 ID。');
    }
    normalized.target_image_id = args.target_image_id;
    // The target image is already the edit source. Models sometimes repeat it as a
    // content or style reference; drop that redundant alias before role validation.
    const withoutTarget = value => Array.isArray(value)
      ? value.filter(item => item !== normalized.target_image_id)
      : value;
    normalized.reference_image_ids = validateResourceIdArray(withoutTarget(args.reference_image_ids), 'reference_image_ids');
    normalized.style_reference_image_ids = validateResourceIdArray(withoutTarget(args.style_reference_image_ids), 'style_reference_image_ids');
    if (args.mask_image_id !== undefined) {
      if (typeof args.mask_image_id !== 'string'
        || args.mask_image_id !== args.mask_image_id.trim()
        || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(args.mask_image_id)) {
        invalid('mask_image_id 必须是资源清单中的图片资源 ID。');
      }
      normalized.mask_image_id = args.mask_image_id;
    } else {
      normalized.mask_image_id = '';
    }
    const allIds = [
      normalized.target_image_id,
      ...normalized.reference_image_ids,
      ...normalized.style_reference_image_ids,
      normalized.mask_image_id,
    ].filter(Boolean);
    if (new Set(allIds).size !== allIds.length) {
      throw imageToolError('图片资源 ID 不能在不同角色中重复。', 'AGENT_RESOURCE_INVALID', 400, {
        fatal: false,
        toolMessage: '同一张图片不能同时作为目标图、参考图或蒙版，请调整资源 ID。',
      });
    }
  }
  return normalized;
}
function createImageToolAdapter({
  request = {},
  resources = [],
  artifacts = [],
  upstream = {},
  onArtifactsReady = null,
  loadResources = null,
  runImageJobImpl = runImageJob,
  imageLimiter = defaultImageLimiter,
  upstreamLimiter,
  createImageJobImpl = createImageJobFromRequestBody,
  prepareImageJobRequestImpl = prepareImageJobRequest,
  upstreamFetch = createUpstreamFetch,
  providerCapabilities = null,
  imageCapability = null,
} = {}) {
  const mutableResources = Array.isArray(resources) ? resources : [];
  const mutableArtifacts = Array.isArray(artifacts) ? artifacts : [];
  let artifactCounter = 0;
  let totalArtifactBytes = mutableArtifacts.reduce((sum, item) => sum + (Number(item?.byteLength) || 0), 0);
  let sequence = 0;
  const completedTaskSignatures = new Map();

  function imageTaskEntries(kind, validated) {
    return validated.prompts.map((taskPrompt, index) => ({
      index,
      taskPrompt,
      signature: imageTaskSignature({ kind, args: validated, taskPrompt }),
    }));
  }

  function assertUnusedImageTasks(kind, entries) {
    const repeated = entries.filter(entry => completedTaskSignatures.has(entry.signature));
    if (!repeated.length) return;
    const action = kind === 'edit_image' ? '改图' : '生图';
    const positions = repeated.map(entry => `第 ${entry.index + 1} 个任务`).join('、');
    throw imageToolError(
      `${positions}与本轮已完成的${action}任务内容重复。`,
      'AGENT_INVALID_TOOL_ARGUMENTS',
      400,
      {
        fatal: false,
        toolMessage: `${positions}与本轮已完成的${action}任务内容重复。每个并发任务必须在主体、品种、场景、视角或风格上有真实差异，跨批次也不能复用相同任务说明，不能只改序号；请重新规划剩余任务后再调用。`,
        toolTraceSummary: `逐图任务内容重复，未执行${action}`,
      },
    );
  }

  function modeAllows(kind) {
    const mode = typeof request.mode === 'string' ? request.mode.trim() : '';
    if (!['auto', 'chat', 'image', 'edit_image'].includes(mode)) return false;
    if (request.capabilities?.images !== true) return false;
    if (mode === 'chat') return false;
    if (mode === 'image') return kind === 'generate';
    if (mode === 'edit_image') return kind === 'edit';
    return true;
  }

  function assertImageTaskBudget(requestedCount) {
    const generatedCount = mutableArtifacts.length;
    const remainingCount = Math.max(0, MAX_IMAGE_ARTIFACTS - generatedCount);
    if (remainingCount <= 0) {
      const summary = `已生成 ${generatedCount} / ${MAX_IMAGE_ARTIFACTS} 张，已达单任务上限`;
      throw imageToolError(
        `单个 Agent 任务最多生成 ${MAX_IMAGE_ARTIFACTS} 张图片，当前已生成 ${generatedCount} 张。`,
        'AGENT_IMAGE_LIMIT_EXCEEDED',
        413,
        {
          fatal: false,
          userMessage: `${summary}。请新建一条消息继续生成。`,
          toolMessage: `当前任务已生成 ${generatedCount}/${MAX_IMAGE_ARTIFACTS} 张，已达到单任务上限。不要再调用图片工具；请直接告诉用户“已生成 ${generatedCount} / ${MAX_IMAGE_ARTIFACTS} 张，已达到单任务上限”，并建议新建一条消息继续生成。`,
          toolTraceSummary: `${summary}，请新建消息继续`,
        },
      );
    }
    if (requestedCount > remainingCount) {
      throw imageToolError(
        `单个 Agent 任务最多生成 ${MAX_IMAGE_ARTIFACTS} 张图片，当前已生成 ${generatedCount} 张，仅剩 ${remainingCount} 张；本次请求 ${requestedCount} 张。`,
        'AGENT_IMAGE_LIMIT_EXCEEDED',
        413,
        {
          fatal: false,
          userMessage: `当前任务已生成 ${generatedCount} / ${MAX_IMAGE_ARTIFACTS} 张，本次请求 ${requestedCount} 张超过剩余额度 ${remainingCount} 张，本次未生成图片。请把本次数量调整到不超过 ${remainingCount} 张，或新建一条消息继续生成。`,
          toolMessage: `当前任务已生成 ${generatedCount}/${MAX_IMAGE_ARTIFACTS} 张，仅剩 ${remainingCount} 张额度；本次请求 ${requestedCount} 张，本次未生成任何图片。不要超过剩余额度；可将 count 调整为不超过 ${remainingCount} 张，或停止调用并明确告知用户已生成 ${generatedCount} / ${MAX_IMAGE_ARTIFACTS} 张、剩余 ${remainingCount} 张，并建议新建一条消息继续生成。`,
          toolTraceSummary: `本次请求 ${requestedCount} 张，仅剩 ${remainingCount} 张额度，未执行生成`,
        },
      );
    }
  }

  async function ensureEditResourcesLoaded(validated, signal) {
    if (!validated) return;
    const ids = [...new Set([
      validated.target_image_id,
      ...(validated.reference_image_ids || []),
      ...(validated.style_reference_image_ids || []),
      validated.mask_image_id,
    ].filter(Boolean))];
    const byId = new Map(mutableResources.map(resource => [stringValue(resource?.id), resource]));
    const deferredIds = ids.filter(id => {
      const resource = byId.get(id);
      return resource?.deferred === true && resource.type === 'image';
    });
    if (!deferredIds.length) return;
    if (signal?.aborted) throw abortError();
    if (typeof loadResources !== 'function') {
      throw imageToolError('编辑所需的图片内容暂时无法读取。', 'AGENT_RESOURCE_READ_UNAVAILABLE', 502, {
        fatal: false,
        toolMessage: '编辑所需的图片内容无法读取，请告知用户重新上传或稍后重试。',
        toolTraceSummary: '图片资源读取失败',
      });
    }
    try {
      await loadResources(deferredIds, { signal });
    } catch (error) {
      if (error?.name === 'AbortError' || error?.cancelled === true || error?.code === 'AGENT_CANCELLED') throw abortError();
      throw imageToolError('编辑所需的图片内容暂时无法读取。', 'AGENT_RESOURCE_READ_FAILED', 502, {
        fatal: false,
        toolMessage: '编辑所需的图片内容读取失败，请告知用户重新上传或稍后重试。',
        toolTraceSummary: '图片资源读取失败',
      });
    }
    if (signal?.aborted) throw abortError();
    const latestById = new Map(mutableResources.map(resource => [stringValue(resource?.id), resource]));
    const unavailable = deferredIds.filter(id => latestById.get(id)?.deferred === true);
    if (unavailable.length) {
      throw imageToolError('编辑所需的图片内容未能读取。', 'AGENT_RESOURCE_UNAVAILABLE', 400, {
        fatal: false,
        toolMessage: `以下图片内容不可用：${unavailable.join('、')}。请告知用户重新上传或稍后重试。`,
        toolTraceSummary: '图片资源不可用',
      });
    }
  }

  function listTools() {
    const tools = [];
    const imageModel = stringValue(request.model?.image);
    const gptImageModel = /^gpt-image(?:$|[-_.])/i.test(imageModel);
    const imageQualities = gptImageModel
      ? capabilityRegistry.IMAGE_QUALITIES.filter(value => ['auto', 'low', 'medium', 'high'].includes(value))
      : capabilityRegistry.IMAGE_QUALITIES;
    const imageBackgrounds = gptImageModel
      ? capabilityRegistry.IMAGE_BACKGROUNDS.filter(value => ['auto', 'transparent', 'opaque'].includes(value))
      : capabilityRegistry.IMAGE_BACKGROUNDS;
    const batchProperties = {
      prompts: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_IMAGE_ARTIFACTS,
        items: { type: 'string', minLength: 1, maxLength: MAX_TASK_PROMPT_CHARS },
        description: `多张必填，一次提交完整清单，每张一条说明，无共用 prompt 时每条须独立完整。各项须有实质差异，不能重复或只改序号。服务端自动分批，每批最多 ${MAX_IMAGE_COUNT} 张。`,
      },
      count: {
        type: 'integer', minimum: 1, maximum: MAX_IMAGE_COUNT,
        description: '可选本批张数；提供 prompts 时省略，以清单条数为准。',
      },
      task_count: {
        type: 'integer', minimum: 1, maximum: MAX_IMAGE_ARTIFACTS,
        description: `本轮请求总数（最多 ${MAX_IMAGE_ARTIFACTS}），不是本批张数。完整清单填写 prompts 的条数。`,
      },
      image_only: {
        type: 'boolean',
        description: '纯图交齐即结束时填 true；还需文字、超限提示、后续操作或不确定时填 false。',
      },
    };
    if (modeAllows('generate')) {
      tools.push({
        name: contract.AGENT_TOOL_NAMES.imageGenerate,
        title: '生成图片',
        description: '仅当最后一条用户消息明确要求生成图片时调用；不得因历史消息或历史图片而调用。结果直接展示，不可在同一次运行中再次编辑刚生成的图片。',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', minLength: 1, maxLength: MAX_PROMPT_CHARS, description: '单张生图说明；提供 prompts 时仅用于补充共用画风和约束，可省略。' },
            ...batchProperties,
            size: { type: 'string', enum: capabilityRegistry.IMAGE_SIZES, description: '可选尺寸，省略则使用配置默认值' },
            quality: { type: 'string', enum: imageQualities, description: '可选质量' },
            background: { type: 'string', enum: imageBackgrounds, description: '可选背景' },
            output_format: { type: 'string', enum: capabilityRegistry.IMAGE_OUTPUT_FORMATS, description: '可选输出格式' },
          },
          required: ['task_count', 'image_only'],
          additionalProperties: false,
        },
        source: 'builtin',
        risk: 'write',
        effect: 'state_change',
        cachePolicy: 'never',
        timeoutMs: contract.AGENT_BUILTIN_TOOL_TIMEOUT_MS,
        toolName: contract.AGENT_TOOL_NAMES.imageGenerate,
        capability: 'image',
        stage: 'execute_capability',
      });
    }
    if (modeAllows('edit')) {
      tools.push({
        name: contract.AGENT_TOOL_NAMES.imageEdit,
        title: '编辑图片',
        description: '仅当最后一条用户消息明确要求编辑图片时调用；不得因历史消息或历史图片而调用。目标、参考、风格图和蒙版只用清单中的 ID，自动读取原图，目标图 ID 不要重复填入参考、风格或蒙版字段。仅支持 PNG、JPEG、WebP、GIF；其他格式请用户转换后重新上传。',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', minLength: 1, maxLength: MAX_PROMPT_CHARS, description: '单张改图说明；提供 prompts 时仅用于补充共用修改要求和保留项，可省略。' },
            ...batchProperties,
            target_image_id: { type: 'string', minLength: 1, maxLength: 128, description: '要修改的目标图片资源 ID' },
            reference_image_ids: { type: 'array', maxItems: MAX_RESOURCE_IDS, items: { type: 'string', minLength: 1, maxLength: 128 }, description: '内容参考图片资源 ID，可省略；不要填写 target_image_id' },
            style_reference_image_ids: { type: 'array', maxItems: MAX_RESOURCE_IDS, items: { type: 'string', minLength: 1, maxLength: 128 }, description: '风格参考图片资源 ID，可省略；不要填写 target_image_id' },
            mask_image_id: { type: 'string', maxLength: 128, description: '蒙版图片资源 ID，可省略；不能与 target_image_id 相同' },
            size: { type: 'string', enum: capabilityRegistry.IMAGE_SIZES, description: '可选输出尺寸' },
            quality: { type: 'string', enum: imageQualities, description: '可选质量' },
            background: { type: 'string', enum: imageBackgrounds, description: '可选背景' },
            output_format: { type: 'string', enum: capabilityRegistry.IMAGE_OUTPUT_FORMATS, description: '可选输出格式' },
          },
          required: ['target_image_id', 'task_count', 'image_only'],
          additionalProperties: false,
        },
        source: 'builtin',
        risk: 'write',
        effect: 'state_change',
        cachePolicy: 'never',
        timeoutMs: contract.AGENT_BUILTIN_TOOL_TIMEOUT_MS,
        toolName: contract.AGENT_TOOL_NAMES.imageEdit,
        capability: 'image',
        stage: 'execute_capability',
      });
    }
    return tools;
  }
  function deliverImageArtifact(buffer, mimeHint, kind, format, digests, position) {
    if (typeof onArtifactsReady !== 'function') {
      throw imageToolError('图片结果无法实时送达页面，请重试。', 'AGENT_IMAGE_DELIVERY_UNAVAILABLE', 502, {
        fatal: true,
        userMessage: '图片结果无法实时送达页面，请刷新页面后重试。',
      });
    }
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      throw imageToolError('图片结果为空，请重试。', 'AGENT_IMAGE_RESULT_INVALID', 502);
    }
    if (mutableArtifacts.length >= MAX_IMAGE_ARTIFACTS) {
      throw imageToolError(
        `单个任务最多生成 ${MAX_IMAGE_ARTIFACTS} 张图片，本次结果超过上限。`,
        'AGENT_IMAGE_LIMIT_EXCEEDED',
        413,
        {
          fatal: false,
          userMessage: `单个任务最多生成 ${MAX_IMAGE_ARTIFACTS} 张图片，本次新增结果未保存；已有图片已保留。请新建一条消息继续生成。`,
          toolMessage: `单个任务最多保存 ${MAX_IMAGE_ARTIFACTS} 张图片，本次新增结果超过上限，本次结果未保存。已有图片已保留；请停止调用并告诉用户已达到单任务上限，建议新建一条消息继续生成。`,
          toolTraceSummary: `图片数量达到 ${MAX_IMAGE_ARTIFACTS} 张上限，本次结果未保存`,
        },
      );
    }
    const nextTotalBytes = totalArtifactBytes + buffer.length;
    if (nextTotalBytes > MAX_ARTIFACT_BYTES) {
      throw imageToolError(
        `图片结果总大小超过 ${MAX_ARTIFACT_MEGABYTES} MB 上限。`,
        'AGENT_IMAGE_LIMIT_EXCEEDED',
        413,
        {
          fatal: false,
          userMessage: `图片结果总大小超过 ${MAX_ARTIFACT_MEGABYTES} MB 上限，本次新增结果未保存；已有图片已保留。请新建一条消息继续生成。`,
          toolMessage: `单个任务图片总大小上限为 ${MAX_ARTIFACT_MEGABYTES} MB，本次新增结果未保存，已有图片已保留。请停止调用并向用户说明，建议新建一条消息继续生成。`,
          toolTraceSummary: `图片总大小达到 ${MAX_ARTIFACT_MEGABYTES} MB 上限，本次结果未保存`,
        },
      );
    }
    const mime = imageMimeForFormat(format, buffer, mimeHint);
    if (!mime) {
      throw imageToolError('图片结果格式无效或内容已损坏。', 'AGENT_IMAGE_RESULT_INVALID', 502, {
        fatal: false,
        toolMessage: '图片服务返回了无效或损坏的图片数据，请重试或更换图片模型。',
        toolTraceSummary: '图片结果无效，已交回模型处理',
      });
    }
    const digest = crypto.createHash('sha256').update(buffer).digest('hex');
    if (digests.has(digest)) {
      throw imageToolError('图片服务返回了重复图片。', 'AGENT_IMAGE_DUPLICATE_RESULT', 502, {
        fatal: false,
        toolMessage: '图片服务返回了完全相同的图片。已有图片已保留，请仅为未交付的任务补充不同的主体、场景、构图或风格。',
        toolTraceSummary: '已跳过重复图片，保留已交付的图片',
      });
    }
    const dimensions = imageDimensions(buffer, mime);
    const nextCounter = artifactCounter + 1;
    const id = `art_img_${nextCounter}`;
    const filename = `${kind === 'edit_image' ? 'edited' : 'generated'}-${Date.now().toString(36)}-${nextCounter}.${extensionForMime(mime)}`;
    const artifact = {
      id,
      filename,
      mime,
      kind,
      width: dimensions.width || 0,
      height: dimensions.height || 0,
      byteLength: buffer.length,
    };
    // The pending download owns the bytes. Commit only metadata here, in
    // request order, without awaiting any of the other image jobs.
    onArtifactsReady([{ ...artifact, buffer }]);
    mutableArtifacts.splice(position, 0, artifact);
    artifactCounter = nextCounter;
    totalArtifactBytes = nextTotalBytes;
    digests.add(digest);
    return artifact;
  }

  async function materializeItems(items, { signal, deliver }) {
    if (!items.length) {
      throw imageToolError('图片能力没有返回可用图片。', 'AGENT_IMAGE_RESULT_MISSING', 502, {
        fatal: false,
        toolMessage: '图片能力没有返回可用图片，请重试或向用户说明。',
        toolTraceSummary: '图片结果为空，已交回模型处理',
      });
    }
    const baseOrigin = (() => {
      try { return new URL(String(upstream.baseUrl || '')).origin; }
      catch { return ''; }
    })();
    for (const rawItem of Array.isArray(items) ? items : []) {
      const item = typeof rawItem === 'string'
        ? (/^https?:\/\//i.test(rawItem) ? { url: rawItem } : { b64_json: rawItem })
        : rawItem;
      if (!isPlainObject(item)) {
        throw imageToolError('图片服务返回的结果格式无效。', 'AGENT_IMAGE_RESULT_INVALID', 502);
      }
      if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
        const buffer = decodeBase64Image(item.b64_json);
        deliver(buffer, '');
        continue;
      }
      if (typeof item.image_base64 === 'string' && item.image_base64.trim()) {
        const buffer = decodeBase64Image(item.image_base64);
        deliver(buffer, '');
        continue;
      }
      if (typeof item.data === 'string' && item.data.trim()) {
        const buffer = decodeBase64Image(item.data);
        deliver(buffer, '');
        continue;
      }
      if (typeof item.url === 'string' && /^https?:\/\//i.test(item.url)) {
        let parsed;
        try { parsed = new URL(item.url); }
        catch { throw imageToolError('上游返回的图片地址无效。', 'AGENT_IMAGE_RESULT_INVALID', 502); }
        const sameOrigin = Boolean(baseOrigin) && parsed.origin === baseOrigin;
        if (!sameOrigin && parsed.protocol !== 'https:') {
          throw imageToolError('跨域图片地址必须使用 HTTPS。', 'AGENT_IMAGE_RESULT_INVALID', 502, {
            fatal: false,
            toolMessage: '跨域图片地址不是 HTTPS，无法安全读取。',
            toolTraceSummary: '图片结果地址协议不安全，已交回模型处理',
          });
        }
        // Never forward upstream credentials or custom headers to a CDN.
        // createUpstreamFetch also strips them if a same-origin URL redirects.
        const headers = sameOrigin
          ? {
            ...(upstream.extraHeaders || {}),
            ...(upstream.apiKey ? { Authorization: `Bearer ${upstream.apiKey}` } : {}),
          }
          : {};
        const request = upstreamFetch(parsed.toString(), {
          method: 'GET',
          headers,
          upstreamTimeoutMs: upstream.upstreamTimeoutMs,
          signal,
          crossOriginRedirect: 'safe',
        });
        try {
          const response = await request.response;
          if (!response?.ok) {
            throw imageToolError('上游返回的图片地址无法读取。', 'AGENT_IMAGE_RESULT_INVALID', 502, {
              fatal: false,
              toolMessage: '图片结果地址暂时无法读取，请重试或更换图片模型。',
              toolTraceSummary: '图片结果地址无法读取，已交回模型处理',
            });
          }
          const responseMime = String(response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
          const buffer = await readResponseBuffer(response, MAX_IMAGE_PROXY_BYTES, request.touch);
          deliver(buffer, responseMime);
        } finally {
          try { request.cleanup?.(); } catch {}
        }
        continue;
      }
      throw imageToolError('图片服务返回的结果格式无效。', 'AGENT_IMAGE_RESULT_INVALID', 502, {
        fatal: false,
        toolMessage: '图片服务返回了无法识别的图片结果，请重试或更换图片模型。',
        toolTraceSummary: '图片结果格式无效，已交回模型处理',
      });
    }
  }

  function batchPrompts({ prompt, prompts }, isEdit) {
    return buildImagePrompts({
      prompt, prompts, isEdit,
      stylePrompt: isEdit ? '' : stringValue(request.options?.imageStylePrompt),
    });
  }

  async function runImageBatch({ kind, args, entries, signal }) {
    const imageModel = stringValue(request.model?.image);
    if (!imageModel) {
      throw imageToolError('请先在设置里选择生图模型，再重试。', 'AGENT_IMAGE_MODEL_REQUIRED', 400, {
        fatal: true,
        userMessage: '请先在设置里选择生图模型，再重试。',
      });
    }
    if (!stringValue(upstream.baseUrl)) {
      throw imageToolError('模型 Endpoint 配置缺失。', 'AGENT_BASE_URL_REQUIRED', 400, {
        fatal: true,
        userMessage: '缺少模型 Endpoint 配置，请先在设置中完成配置。',
      });
    }
    const isEdit = kind === 'edit_image';
    const taskPrompts = batchPrompts(args, isEdit);
    const payload = {
      model: imageModel,
      prompt: taskPrompts[0],
    };
    const defaultSize = stringValue(request.options?.imageSize);
    const size = args.size || (defaultSize && defaultSize !== 'auto' ? defaultSize : '');
    if (size) payload.size = size;
    if (args.quality) payload.quality = args.quality;
    if (args.background) payload.background = args.background;
    if (args.output_format) payload.output_format = args.output_format;

    let files = [];
    let masks = [];
    if (isEdit) {
      const resourceById = new Map(mutableResources.map(resource => [stringValue(resource?.id), resource]));
      const byId = id => {
        const resource = resourceById.get(stringValue(id));
        return resource && resource.type === 'image' ? resource : null;
      };
      const target = byId(args.target_image_id);
      if (!target) {
        throw imageToolError('目标图片资源不存在或不属于当前任务。', 'AGENT_RESOURCE_INVALID', 400, {
          fatal: true,
          userMessage: '目标图片资源不存在或不属于当前任务，已停止执行。',
        });
      }
      const targetFile = resourceImageFile(target, 'target');
      const referenceFiles = args.reference_image_ids.map(id => {
        const resource = byId(id);
        if (!resource) {
          throw imageToolError('参考图片资源不存在或不属于当前任务。', 'AGENT_RESOURCE_INVALID', 400, {
            fatal: true,
            userMessage: '参考图片资源不存在或不属于当前任务，已停止执行。',
          });
        }
        return resourceImageFile(resource, 'reference');
      });
      const styleFiles = args.style_reference_image_ids.map(id => {
        const resource = byId(id);
        if (!resource) {
          throw imageToolError('风格参考图片资源不存在或不属于当前任务。', 'AGENT_RESOURCE_INVALID', 400, {
            fatal: true,
            userMessage: '风格参考图片资源不存在或不属于当前任务，已停止执行。',
          });
        }
        return resourceImageFile(resource, 'style_reference');
      });
      files = [targetFile, ...referenceFiles, ...styleFiles];
      if (files.length > 1) {
        payload.image_role_map = JSON.stringify(files.map((file, index) => ({
          position: index + 1,
          role: file.routeRole,
          resource_key: file.routeResourceKey,
          id: file.routeId,
          reference_id: file.routeReferenceId,
        })));
      }
      if (args.mask_image_id) {
        const mask = byId(args.mask_image_id);
        if (!mask) {
          throw imageToolError('蒙版图片资源不存在或不属于当前任务。', 'AGENT_RESOURCE_INVALID', 400, {
            fatal: true,
            userMessage: '蒙版图片资源不存在或不属于当前任务，已停止执行。',
          });
        }
        masks = [{ ...resourceImageFile(mask, 'mask'), field: 'mask' }];
      }
    }

    if (providerCapabilities) {
      try {
        assertProviderCapability({
          operation: isEdit ? 'edit_image' : 'text_to_image',
          bindings: files.map(file => ({ type: 'image', role: file.routeRole })),
          argumentsValue: payload,
          provider: providerCapabilities,
        });
      } catch (error) {
        throw imageToolError(
          '当前模型或服务商不支持该图片执行方式，请调整参数或更换模型后重试。',
          'AGENT_IMAGE_CAPABILITY_UNSUPPORTED',
          400,
          {
            fatal: true,
            userMessage: '当前模型或服务商不支持该图片执行方式，请调整参数或更换模型后重试。',
            cause: error,
          },
        );
      }
    }

    // Prepare every request before starting any upstream work.
    const jobs = [];
    for (let index = 0; index < args.count; index += 1) {
      if (signal?.aborted) throw abortError();
      sequence += 1;
      const body = {
        mode: isEdit ? 'edit_image' : 'image',
        payload: { ...payload, prompt: taskPrompts[index] },
        ...(files.length ? { files } : {}),
        ...(masks.length ? { masks } : {}),
      };
      const prepared = prepareImageJobRequestImpl(body);
      const jobId = `agent-img-${Date.now().toString(36)}-${sequence}`;
      const job = createImageJobImpl(jobId, body, {
        baseUrl: upstream.baseUrl,
        apiKey: upstream.apiKey || '',
        extraHeaders: upstream.extraHeaders || {},
        prepared,
      });
      jobs.push(job);
    }

    const batchController = new AbortController();
    let cancelledByParent = false;
    let firstFailure = null;
    const cancelBatch = reason => {
      if (!batchController.signal.aborted) batchController.abort(reason);
      for (const job of jobs) {
        requestJobCancellation(job, {
          message: '任务已停止',
          code: 'AGENT_CANCELLED',
          reason: 'agent',
        });
      }
    };
    const onParentAbort = () => {
      cancelledByParent = true;
      cancelBatch(abortError());
    };
    if (signal?.aborted) {
      onParentAbort();
      throw abortError();
    }
    signal?.addEventListener?.('abort', onParentAbort, { once: true });

    const digests = new Set();
    const batchStart = mutableArtifacts.length;
    const indexedResults = jobs.map(() => []);
    const runJob = async index => {
      const job = jobs[index];
      try {
        if (batchController.signal.aborted) throw batchController.signal.reason || abortError();
        await withImageLimiter(
          () => runImageJobImpl(job, {
            notifyJob: null,
            upstreamTimeoutMs: upstream.upstreamTimeoutMs,
            requestTrace: null,
            errorLog: null,
            imageCapability,
          }),
          {
            signal: jobCancellationSignal(job),
            imageLimiter,
            upstreamLimiter,
          },
        );
        if (batchController.signal.aborted) throw batchController.signal.reason || abortError();
        if (job.status !== 'done') throw imageToolErrorFromJob(job);
        try {
          const dataItems = Array.isArray(job.data?.data) ? job.data.data : [job.data];
          await materializeItems(dataItems, {
            signal: batchController.signal,
            deliver(buffer, mimeHint) {
              if (batchController.signal.aborted) throw batchController.signal.reason || abortError();
              const position = indexedResults.slice(0, index + 1).reduce((n, items) => n + items.length, batchStart);
              const artifact = deliverImageArtifact(buffer, mimeHint, kind, args.output_format, digests, position);
              indexedResults[index].push(artifact);
              completedTaskSignatures.set(entries[index].signature, entries[index].taskPrompt);
            },
          });
        } finally {
          job.data = null;
        }
      } catch (error) {
        if (!batchController.signal.aborted) {
          const failure = error?.name === 'AbortError' || error?.code === 'AGENT_CANCELLED'
            ? abortError()
            : error;
          firstFailure = failure;
          cancelBatch(failure);
          throw failure;
        }
        throw error;
      }
    };
    let settled;
    try {
      settled = await Promise.allSettled(jobs.map((_, index) => runJob(index)));
    } finally {
      signal?.removeEventListener?.('abort', onParentAbort);
    }
    if (signal?.aborted || cancelledByParent) throw abortError();
    const failure = firstFailure || settled.find(item => item.status === 'rejected')?.reason;
    const artifacts = indexedResults.flat();
    if (failure && (!artifacts.length || failure.fatal !== false)) throw failure;
    return {
      artifacts, failure,
      completedTasks: entries.filter(entry => indexedResults[entry.index]?.length)
        .map(entry => ({ index: entry.index + 1, prompt: entry.taskPrompt })),
    };
  }
  async function execute({ name = '', args = {}, imagePlanPrompts = null, signal = null } = {}) {
    const isEdit = name === contract.AGENT_TOOL_NAMES.imageEdit;
    const isGenerate = name === contract.AGENT_TOOL_NAMES.imageGenerate;
    if (!isEdit && !isGenerate) {
      throw imageToolError('未知的图片工具。', 'AGENT_TOOL_NOT_FOUND', 400, {
        fatal: true,
        userMessage: contract.AGENT_ERROR_MESSAGES.unavailableCapability,
      });
    }
    if (request.capabilities?.images !== true) {
      throw imageToolError('图片能力当前不可用。', 'AGENT_IMAGES_DISABLED', 400, {
        fatal: true,
        userMessage: '当前模式未启用图片能力。',
      });
    }
    const kind = isEdit ? 'edit_image' : 'image';
    if (!modeAllows(isEdit ? 'edit' : 'generate')) {
      throw imageToolError('当前模式不允许该图片能力。', 'AGENT_MODE_FORBIDDEN', 400, {
        fatal: true,
        userMessage: '当前输入模式不允许执行该图片能力。',
      });
    }
    const validated = validateImageRunArgs(args, kind);
    const plan = imagePlanPrompts
      ? validateImageArgs({ ...args, prompts: imagePlanPrompts }, kind, MAX_IMAGE_ARTIFACTS)
      : validated;
    const entries = imageTaskEntries(kind, plan);
    try {
      // Preflight the whole list before the first upstream job. Only delivered
      // batches consume the budget or enter the completed-task set.
      assertUnusedImageTasks(kind, entries);
      assertImageTaskBudget(plan.count);
      if (imagePlanPrompts && mutableArtifacts.length + plan.count > plan.task_count) {
        const message = `本轮已交付 ${mutableArtifacts.length} 张，再做 ${plan.count} 张会超过请求的 ${plan.task_count} 张。`;
        throw imageToolError(message, 'AGENT_INVALID_TOOL_ARGUMENTS', 400, {
          fatal: false,
          toolMessage: `${message}本次未执行，请只提交尚未完成的逐图任务。`,
          toolTraceSummary: '图片清单超过本轮剩余张数，未执行',
        });
      }
      for (let offset = MAX_IMAGE_COUNT; offset < plan.count; offset += MAX_IMAGE_COUNT) {
        const prompts = plan.prompts.slice(offset, offset + MAX_IMAGE_COUNT);
        batchPrompts({ prompt: plan.prompt, prompts }, isEdit);
      }
      if (isEdit) await ensureEditResourcesLoaded(validated, signal);
      const { artifacts: artifactsResult, completedTasks, failure } = await runImageBatch({ kind, args: validated, entries, signal });
      const generatedThisCall = artifactsResult.length;
      const taskGeneratedCount = mutableArtifacts.length;
      const remainingCount = Math.max(0, MAX_IMAGE_ARTIFACTS - taskGeneratedCount);
      const baseLabel = isEdit ? '编辑图片' : '生成图片';
      const actionLabel = isEdit ? '编辑' : '生成';
      const label = generatedThisCall === validated.count
        ? `${baseLabel}（本次 ${generatedThisCall} 张）`
        : `${baseLabel}（请求 ${validated.count} 张，实际 ${generatedThisCall} 张）`;
      const summary = remainingCount === 0
        ? `本次${actionLabel} ${generatedThisCall} 张，任务累计已生成 ${taskGeneratedCount} / ${MAX_IMAGE_ARTIFACTS} 张，已达单任务上限`
        : `本次${actionLabel} ${generatedThisCall} 张，任务累计已生成 ${taskGeneratedCount} / ${MAX_IMAGE_ARTIFACTS} 张`;
      const budgetNotice = remainingCount === 0
        ? `已生成 ${taskGeneratedCount} / ${MAX_IMAGE_ARTIFACTS} 张，已达到单任务上限；不要再调用图片工具，请明确告知用户并建议新建一条消息继续生成。`
        : `当前任务已生成 ${taskGeneratedCount} / ${MAX_IMAGE_ARTIFACTS} 张，剩余 ${remainingCount} 张；整体规划与后续调用总数不得超过 ${MAX_IMAGE_ARTIFACTS} 张，也不得超过剩余额度。`;
      return {
        ...(failure ? { failed: true } : {}),
        content: JSON.stringify({
          ok: !failure,
          ...(failure ? { error: { code: failure.code, message: failure.toolMessage || '部分图片未完成，已交付的图片已保留。' } } : {}),
          requestedCount: validated.count,
          generatedCount: generatedThisCall,
          taskGeneratedCount,
          taskLimit: MAX_IMAGE_ARTIFACTS,
          remainingCount,
          limitReached: remainingCount === 0,
          budgetNotice,
          completedTasks,
          artifacts: artifactsResult.map(item => ({ ...item, status: 'ready' })),
        }),
        artifacts: artifactsResult,
        display: {
          capability: 'image',
          label,
          summary: failure ? `本次已交付 ${generatedThisCall} 张，${failure.toolTraceSummary || '部分图片未完成'}` : summary,
          requestedCount: validated.count,
          requestedTotal: validated.task_count,
          generatedCount: generatedThisCall,
          taskLimit: MAX_IMAGE_ARTIFACTS,
        },
      };
    } catch (error) {
      if (error?.name === 'AbortError' || error?.cancelled === true || error?.code === 'AGENT_CANCELLED') throw abortError();
      if (String(error?.code || '').startsWith('AGENT_')) throw error;
      throw imageToolError(
        '图片能力调用失败，请根据现有信息继续处理或向用户说明。',
        error?.code || 'AGENT_IMAGE_FAILED',
        Number(error?.statusCode) || 502,
        {
          fatal: Number(error?.statusCode) === 401 || Number(error?.statusCode) === 403,
          userMessage: error?.userMessage || '图片能力调用失败，请稍后重试。',
          toolMessage: '图片能力调用失败，请根据现有信息继续处理或向用户说明。',
          toolTraceSummary: '图片能力调用失败，已交回模型处理',
          cause: error,
        },
      );
    }
  }

  return Object.freeze({ listTools, execute });
}

module.exports = {
  MAX_IMAGE_ARTIFACTS,
  MAX_ARTIFACT_BYTES,
  validateImageRunArgs,
  imageMimeForFormat,
  imageDimensions,
  createImageToolAdapter,
};
