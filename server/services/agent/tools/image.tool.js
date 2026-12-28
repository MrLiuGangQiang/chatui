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

function buildImagePrompts({ prompt, prompts, count, isEdit, stylePrompt = '' }) {
  const commonPrompt = stringValue(prompt);
  const taskPrompts = Array.isArray(prompts) && prompts.length ? prompts : [commonPrompt];
  const normalizedCommon = normalizePromptComparison(commonPrompt);
  return Array.from({ length: count }, (_, index) => {
    const taskPrompt = stringValue(taskPrompts[index]) || commonPrompt;
    let composed = commonPrompt;
    if (count > 1 || normalizePromptComparison(taskPrompt) !== normalizedCommon) {
      const taskKind = isEdit ? '独立改图任务' : '独立生图任务';
      const focus = isEdit
        ? '最终只输出这一张编辑结果，不要生成多张、拼图或网格，不要把其他任务合并进来。'
        : '最终只输出这一张图片，不要生成多张、拼图或网格，不要把其他任务合并进来。';
      composed = `${commonPrompt}\n\n本次只执行第 ${index + 1}/${count} 个${taskKind}，必须与其他图片不同：\n${taskPrompt}\n\n${focus}`;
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
  const invalid = (toolMessage, toolTraceSummary = '') => {
    throw imageToolError(toolMessage, 'AGENT_INVALID_TOOL_ARGUMENTS', 400, {
      fatal: false,
      toolMessage,
      ...(toolTraceSummary ? { toolTraceSummary } : {}),
    });
  };
  if (!isPlainObject(args)) invalid('图片工具参数格式无效，请使用 JSON 对象。');
  if (!['image', 'edit_image'].includes(mode)) invalid('图片工具模式无效。');
  const action = mode === 'edit_image' ? '改图' : '生图';
  const allowed = mode === 'edit_image'
    ? new Set(['prompt', 'prompts', 'target_image_id', 'reference_image_ids', 'style_reference_image_ids', 'mask_image_id', 'count', 'task_count', 'image_only', 'size', 'quality', 'background', 'output_format'])
    : new Set(['prompt', 'prompts', 'count', 'task_count', 'image_only', 'size', 'quality', 'background', 'output_format']);
  const unknown = Object.keys(args).filter(key => !allowed.has(key));
  if (unknown.length) invalid(`图片工具不支持参数：${unknown.join('、')}`);
  if (typeof args.prompt !== 'string' || !args.prompt.trim()) invalid('缺少 prompt。');
  if (args.prompt.length > MAX_PROMPT_CHARS) invalid(`prompt 不能超过 ${MAX_PROMPT_CHARS} 个字符。`);
  // This is a kernel decision, not a parameter for the image provider. Legacy calls may omit it.
  if (args.image_only !== undefined && typeof args.image_only !== 'boolean') invalid('image_only 必须是布尔值。');

  let count = null;
  if (args.count !== undefined) {
    if (!Number.isInteger(args.count) || args.count < 1 || args.count > MAX_IMAGE_COUNT) {
      invalid(`count 必须是 1 到 ${MAX_IMAGE_COUNT} 的整数。`);
    }
    count = args.count;
  }
  let prompts = null;
  if (args.prompts !== undefined) {
    if (!Array.isArray(args.prompts) || args.prompts.length < 1 || args.prompts.length > MAX_IMAGE_COUNT) {
      invalid(`prompts 必须包含 1-${MAX_IMAGE_COUNT} 条逐图独立任务说明。`, `逐图任务列表无效，未执行${action}`);
    }
    const seen = new Set();
    prompts = args.prompts.map((item, index) => {
      if (typeof item !== 'string' || !item.trim()) {
        invalid(`prompts[${index}] 必须是非空字符串。`, `逐图任务列表无效，未执行${action}`);
      }
      const value = item.trim();
      if (value.length > MAX_TASK_PROMPT_CHARS) {
        invalid(`prompts[${index}] 不能超过 ${MAX_TASK_PROMPT_CHARS} 个字符，请精简该张图片的任务说明。`, `逐图任务说明过长，未执行${action}`);
      }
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
  let taskCount = null;
  if (args.task_count !== undefined) {
    const numeric = Number(args.task_count);
    if (Number.isInteger(numeric) && numeric > 0) {
      taskCount = Math.min(MAX_IMAGE_ARTIFACTS, numeric);
    }
  }
  if (count === null) {
    count = prompts
      ? prompts.length
      : Math.min(MAX_IMAGE_COUNT, taskCount ?? DEFAULT_IMAGE_COUNT);
  }
  if (taskCount === null) taskCount = count;
  if (count > 1 && !prompts) {
    invalid(
      `count 大于 1 时必须通过 prompts 提供 ${count} 个互不相同的独立图片任务；不能把同一个 prompt 并发重复生成 ${count} 次。`,
      `并发任务缺少逐图说明，未执行${action}`,
    );
  }
  if (prompts && prompts.length !== count) {
    invalid(
      `prompts 数量必须等于 count（当前 prompts ${prompts.length} 条，count ${count}）；每个并发任务都要有一项独立说明。`,
      `逐图任务数量与并发数不一致，未执行${action}`,
    );
  }

  const optionalEnum = (name, values) => {
    if (args[name] === undefined) return '';
    if (typeof args[name] !== 'string' || !values.includes(args[name])) {
      invalid(`${name} 必须是以下值之一：${values.join('、')}。`);
    }
    return args[name] === 'auto' ? '' : args[name];
  };
  let size = '';
  if (args.size !== undefined) {
    if (typeof args.size !== 'string' || args.size !== args.size.trim()) invalid('size 必须是合法的尺寸字符串。');
    if (args.size !== 'auto') {
      const checked = imageSizePolicy.validateImageSize(args.size);
      if (!checked.valid || checked.size !== args.size) invalid('size 不在允许的尺寸范围内。');
      size = args.size;
    }
  }

  const normalized = {
    prompt: args.prompt,
    prompts: prompts || [],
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
    normalized.reference_image_ids = validateResourceIdArray(args.reference_image_ids, 'reference_image_ids');
    normalized.style_reference_image_ids = validateResourceIdArray(args.style_reference_image_ids, 'style_reference_image_ids');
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
} = {}) {
  const mutableResources = Array.isArray(resources) ? resources : [];
  const mutableArtifacts = Array.isArray(artifacts) ? artifacts : [];
  let artifactCounter = 0;
  let totalArtifactBytes = mutableArtifacts.reduce((sum, item) => sum + (Number(item?.byteLength) || 0), 0);
  let sequence = 0;
  const completedTaskSignatures = new Map();

  function imageTaskEntries(kind, validated) {
    const taskPrompts = validated.prompts.length ? validated.prompts : [validated.prompt];
    return taskPrompts.map((taskPrompt, index) => ({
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
    const imageOnly = {
      type: 'boolean',
      description: '本任务只需图片，交付 task_count 张即可结束时每批均填 true。还需文字、超限说明、其他操作或不确定时填 false。',
    };
    if (modeAllows('generate')) {
      tools.push({
        name: contract.AGENT_TOOL_NAMES.imageGenerate,
        title: '生成图片',
        description: `仅当最后一条用户消息明确要求生成图片时调用；不得因历史消息或历史图片而调用。根据文本提示生成 1-${MAX_IMAGE_COUNT} 张图片。count 表示本次并发执行的独立图片任务数量；多张时必须在 prompts 中提供长度等于 count 的逐图任务说明（每项写清该张不同的主体、品种、场景、视角或风格，内容不能重复，也不能只改序号），严禁把同一个 prompt 并发重复 count 次；首次调用前先为 task_count 张规划互不重复的清单，跨批次也不得复用同一项。每次调用都必须按用户要求用 count 明确本次数量（用户未指定时填 ${DEFAULT_IMAGE_COUNT} 张；用户明确或隐含要求多张、多版本时，应在一次调用中把 count 设为不超过剩余额度的并发批次数量，最多 ${MAX_IMAGE_COUNT} 张，不要拆成多次 count=1 的串行调用），同时必须提供 task_count 表示本轮用户要求的图片总数（1-${MAX_IMAGE_ARTIFACTS}，达到或超过 ${MAX_IMAGE_ARTIFACTS} 张时填 ${MAX_IMAGE_ARTIFACTS}，未指定时填本次 count）；单个 Agent 任务累计最多 ${MAX_IMAGE_ARTIFACTS} 张，从首次调用前就按已生成 0 张开始计算，整体规划与每次调用都不得超过剩余额度。如果用户要求的数量超过 ${MAX_IMAGE_ARTIFACTS} 张，必须告知“单条消息最多生成 ${MAX_IMAGE_ARTIFACTS} 张”，只按上限规划，不得在过程说明、计划或最终回答中承诺或描述超过 ${MAX_IMAGE_ARTIFACTS} 张的总量。过程说明中的数量与批次必须与实际调用一致。同一轮的多张或多版本请求应优先在一次调用中并发执行；超过 ${MAX_IMAGE_COUNT} 张时按每批最多 ${MAX_IMAGE_COUNT} 张分批并发执行。用户没有明确指定尺寸/质量/格式时不要猜测，直接省略对应参数。图片结果会立即返回页面展示，服务端不保留图片；不要在同一次运行中再次编辑刚生成的图片。`,
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', minLength: 1, maxLength: MAX_PROMPT_CHARS, description: '单张图片共享的整体画风或基础约束；不要在这里写总数量、生成多张或某一张的具体主体，每张独立内容必须分别写进 prompts' },
            prompts: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_IMAGE_COUNT,
              items: { type: 'string', minLength: 1, maxLength: MAX_TASK_PROMPT_CHARS },
              description: `逐图独立任务说明，数组长度必须等于 count；每项都要写清该张不同的主体、品种、场景、视角或风格，不能重复或只改序号。count>1 时绝不能只传同一个 prompt；跨批次也不得复用已执行过的任务说明`,
            },
            count: { type: 'integer', minimum: 1, maximum: MAX_IMAGE_COUNT, description: `本次并发执行的独立图片任务数量，1-${MAX_IMAGE_COUNT}，用户未指定且未要求多张/多版本时填 ${DEFAULT_IMAGE_COUNT}；识别为多张或多版本请求时应填本轮可并发的批次数量（最多 ${MAX_IMAGE_COUNT}），不要拆成多次 count=1 串行调用；每个并发任务必须对应 prompts 中的一项独立任务；不得超过剩余额度（单任务累计最多 ${MAX_IMAGE_ARTIFACTS} 张）` },
            task_count: { type: 'integer', minimum: 1, maximum: MAX_IMAGE_ARTIFACTS, description: `本轮用户要求的图片总数，1-${MAX_IMAGE_ARTIFACTS}；达到或超过 ${MAX_IMAGE_ARTIFACTS} 张时填 ${MAX_IMAGE_ARTIFACTS}，未指定时填本次 count。用于等待面板立即显示目标进度并规划本轮并发批次` },
            image_only: imageOnly,
            size: { type: 'string', enum: capabilityRegistry.IMAGE_SIZES, description: '可选尺寸，省略则使用配置默认值' },
            quality: { type: 'string', enum: capabilityRegistry.IMAGE_QUALITIES, description: '可选质量' },
            background: { type: 'string', enum: capabilityRegistry.IMAGE_BACKGROUNDS, description: '可选背景' },
            output_format: { type: 'string', enum: capabilityRegistry.IMAGE_OUTPUT_FORMATS, description: '可选输出格式' },
          },
          required: ['prompt', 'prompts', 'count', 'task_count', 'image_only'],
          additionalProperties: false,
        },
        source: 'builtin',
        risk: 'write',
        effect: 'state_change',
        cachePolicy: 'never',
        timeoutMs: contract.AGENT_BUILTIN_TOOL_TIMEOUT_MS,
        outputBudgetBytes: contract.AGENT_TOOL_OUTPUT_BUDGET,
        toolName: contract.AGENT_TOOL_NAMES.imageGenerate,
        capability: 'image',
        stage: 'execute_capability',
      });
    }
    if (modeAllows('edit')) {
      tools.push({
        name: contract.AGENT_TOOL_NAMES.imageEdit,
        title: '编辑图片',
        description: `仅当最后一条用户消息明确要求编辑图片时调用；不得因历史消息或历史图片而调用。只能编辑 PNG、JPEG、WebP、GIF 格式；资源清单中出现 BMP、SVG、AVIF、HEIC 或 HEIF 时只能查看，不得调用 image_edit，应直接说明需要转换为上述可编辑格式后重新上传。target_image_id 必须是当前运行资源清单中的图片资源 ID（由前端在本轮重新上传）；参考图、风格图和蒙版也只能使用清单中的 ID。每次调用生成 1-${MAX_IMAGE_COUNT} 张独立变体。count 表示本次并发执行的独立改图任务数量；多张时必须在 prompts 中提供长度等于 count 的逐图修改任务（每项写清该张不同的修改方向、场景、视角或风格，内容不能重复，也不能只改序号），严禁把同一个 prompt 并发重复 count 次；首次调用前先为 task_count 张规划互不重复的清单，跨批次也不得复用同一项。按用户要求用 count 明确本次数量（用户未指定时填 ${DEFAULT_IMAGE_COUNT} 张；用户明确或隐含要求多张、多版本时，应在一次调用中把 count 设为不超过剩余额度的并发批次数量，最多 ${MAX_IMAGE_COUNT} 张，不要拆成多次 count=1 的串行调用），同时必须提供 task_count 表示本轮用户要求的总数（1-${MAX_IMAGE_ARTIFACTS}，达到或超过 ${MAX_IMAGE_ARTIFACTS} 张时填 ${MAX_IMAGE_ARTIFACTS}，未指定时填本次 count）；单个 Agent 任务累计最多 ${MAX_IMAGE_ARTIFACTS} 张，从首次调用前就按已生成 0 张开始计算，整体规划与每次调用都不得超过剩余额度。如果用户要求的数量超过 ${MAX_IMAGE_ARTIFACTS} 张，必须告知“单条消息最多生成 ${MAX_IMAGE_ARTIFACTS} 张”，只按上限规划，不得在过程说明、计划或最终回答中承诺或描述超过 ${MAX_IMAGE_ARTIFACTS} 张的总量。过程说明中的数量与批次必须与实际调用一致。同一轮的多张或多版本请求应优先在一次调用中并发执行；超过 ${MAX_IMAGE_COUNT} 张时按每批最多 ${MAX_IMAGE_COUNT} 张分批并发执行。`,
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', minLength: 1, maxLength: MAX_PROMPT_CHARS, description: '单张改图共享的基准约束；不要在这里写总数量、生成多张或某一张的具体修改，每张不同的修改方向或风格必须分别写进 prompts' },
            prompts: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_IMAGE_COUNT,
              items: { type: 'string', minLength: 1, maxLength: MAX_TASK_PROMPT_CHARS },
              description: `逐图独立改图任务说明，数组长度必须等于 count；每项都要写清该张不同的修改方向、场景、视角或风格，不能重复或只改序号。count>1 时绝不能只传同一个 prompt；跨批次也不得复用已执行过的任务说明`,
            },
            target_image_id: { type: 'string', minLength: 1, maxLength: 128, description: '要修改的目标图片资源 ID' },
            reference_image_ids: { type: 'array', maxItems: MAX_RESOURCE_IDS, items: { type: 'string', minLength: 1, maxLength: 128 }, description: '内容参考图片资源 ID，可省略' },
            style_reference_image_ids: { type: 'array', maxItems: MAX_RESOURCE_IDS, items: { type: 'string', minLength: 1, maxLength: 128 }, description: '风格参考图片资源 ID，可省略' },
            mask_image_id: { type: 'string', maxLength: 128, description: '蒙版图片资源 ID，可省略' },
            count: { type: 'integer', minimum: 1, maximum: MAX_IMAGE_COUNT, description: `本次并发执行的独立改图任务数量，1-${MAX_IMAGE_COUNT}，用户未指定且未要求多张/多版本时填 ${DEFAULT_IMAGE_COUNT}；识别为多张或多版本请求时应填本轮可并发的批次数量（最多 ${MAX_IMAGE_COUNT}），不要拆成多次 count=1 串行调用；每个并发任务必须对应 prompts 中的一项独立任务；不得超过剩余额度（单任务累计最多 ${MAX_IMAGE_ARTIFACTS} 张）` },
            task_count: { type: 'integer', minimum: 1, maximum: MAX_IMAGE_ARTIFACTS, description: `本轮用户要求的图片总数，1-${MAX_IMAGE_ARTIFACTS}；达到或超过 ${MAX_IMAGE_ARTIFACTS} 张时填 ${MAX_IMAGE_ARTIFACTS}，未指定时填本次 count。用于等待面板立即显示目标进度并规划本轮并发批次` },
            image_only: imageOnly,
            size: { type: 'string', enum: capabilityRegistry.IMAGE_SIZES, description: '可选输出尺寸' },
            quality: { type: 'string', enum: capabilityRegistry.IMAGE_QUALITIES, description: '可选质量' },
            background: { type: 'string', enum: capabilityRegistry.IMAGE_BACKGROUNDS, description: '可选背景' },
            output_format: { type: 'string', enum: capabilityRegistry.IMAGE_OUTPUT_FORMATS, description: '可选输出格式' },
          },
          required: ['prompt', 'prompts', 'target_image_id', 'count', 'task_count', 'image_only'],
          additionalProperties: false,
        },
        source: 'builtin',
        risk: 'write',
        effect: 'state_change',
        cachePolicy: 'never',
        timeoutMs: contract.AGENT_BUILTIN_TOOL_TIMEOUT_MS,
        outputBudgetBytes: contract.AGENT_TOOL_OUTPUT_BUDGET,
        toolName: contract.AGENT_TOOL_NAMES.imageEdit,
        capability: 'image',
        stage: 'execute_capability',
      });
    }
    return tools;
  }
  function createArtifactStaging() {
    return {
      artifacts: [],
      artifactCounter,
      totalArtifactBytes,
    };
  }

  function assertDistinctStagedImages(staging) {
    if (staging.artifacts.length <= 1) return;
    const digests = new Set();
    for (const artifact of staging.artifacts) {
      const digest = crypto.createHash('sha256').update(artifact.buffer).digest('hex');
      if (digests.has(digest)) {
        throw imageToolError(
          '同一批并发任务返回了完全相同的图片，本次结果未交付。',
          'AGENT_IMAGE_DUPLICATE_RESULT',
          502,
          {
            fatal: false,
            toolMessage: '图片服务对不同的并发任务返回了完全相同的图片，本次结果未交付。请为每张图补充不同的主体、品种、场景、构图或风格后重试，不要重复相同提示词。',
            toolTraceSummary: '并发任务返回重复图片，未交付结果',
          },
        );
      }
      digests.add(digest);
    }
  }

  function commitArtifactStaging(staging) {
    if (!staging.artifacts.length) return;
    if (typeof onArtifactsReady !== 'function') {
      throw imageToolError('图片结果无法实时送达页面，请重试。', 'AGENT_IMAGE_DELIVERY_UNAVAILABLE', 502, {
        fatal: true,
        userMessage: '图片结果无法实时送达页面，请刷新页面后重试。',
      });
    }
    const committed = staging.artifacts.map(item => ({ ...item }));
    onArtifactsReady(committed);
    mutableArtifacts.push(...committed.map(({ buffer, ...metadata }) => metadata));
    artifactCounter = staging.artifactCounter;
    totalArtifactBytes = staging.totalArtifactBytes;
    // The delivery callback now owns the Buffer references; drop the staging
    // array so a long-running kernel does not keep duplicate references alive.
    staging.artifacts.length = 0;
  }

  function stageImageArtifact(buffer, mimeHint, kind, format, staging) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      throw imageToolError('图片结果为空，请重试。', 'AGENT_IMAGE_RESULT_INVALID', 502);
    }
    if (mutableArtifacts.length + staging.artifacts.length >= MAX_IMAGE_ARTIFACTS) {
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
    const nextTotalBytes = staging.totalArtifactBytes + buffer.length;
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
    const dimensions = imageDimensions(buffer, mime);
    const nextCounter = staging.artifactCounter + 1;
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
      buffer,
    };
    staging.artifacts.push(artifact);
    staging.artifactCounter = nextCounter;
    staging.totalArtifactBytes = nextTotalBytes;
    return {
      id,
      filename,
      mime,
      kind,
      width: dimensions.width || 0,
      height: dimensions.height || 0,
      byteLength: buffer.length,
      status: 'ready',
    };
  }

  async function materializeItems(items, { kind, format, signal, staging }) {
    const results = [];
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
        results.push(stageImageArtifact(buffer, '', kind, format, staging));
        continue;
      }
      if (typeof item.image_base64 === 'string' && item.image_base64.trim()) {
        const buffer = decodeBase64Image(item.image_base64);
        results.push(stageImageArtifact(buffer, '', kind, format, staging));
        continue;
      }
      if (typeof item.data === 'string' && item.data.trim()) {
        const buffer = decodeBase64Image(item.data);
        results.push(stageImageArtifact(buffer, '', kind, format, staging));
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
          results.push(stageImageArtifact(buffer, responseMime, kind, format, staging));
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
    if (!results.length) {
      throw imageToolError('图片能力没有返回可用图片。', 'AGENT_IMAGE_RESULT_MISSING', 502, {
        fatal: false,
        toolMessage: '图片能力没有返回可用图片，请重试或向用户说明。',
        toolTraceSummary: '图片结果为空，已交回模型处理',
      });
    }
    return results;
  }

  async function runOneImage({ kind, args, signal }) {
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
    const taskPrompts = buildImagePrompts({
      prompt: args.prompt,
      prompts: args.prompts,
      count: args.count,
      isEdit,
      stylePrompt: isEdit ? '' : stringValue(request.options?.imageStylePrompt),
    });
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

    // Run this call's images through the shared limiter. A sibling failure
    // cancels the rest, and nothing is delivered unless every job succeeds.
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

    const staging = createArtifactStaging();
    const indexedResults = new Array(jobs.length);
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
          indexedResults[index] = await materializeItems(dataItems, {
            kind,
            format: args.output_format,
            signal: batchController.signal,
            staging,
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
    if (firstFailure) throw firstFailure;
    const rejected = settled.find(item => item.status === 'rejected');
    if (rejected) throw rejected.reason;

    // Completion order may differ from request order; restore it before the
    // single delivery commit so the trace and tool output stay deterministic.
    const results = indexedResults.flat();
    const stagedById = new Map(staging.artifacts.map(item => [item.id, item]));
    staging.artifacts = results.map(item => stagedById.get(item.id)).filter(Boolean);
    assertDistinctStagedImages(staging);
    commitArtifactStaging(staging);
    return results;
  }
  async function execute({ name = '', args = {}, signal = null } = {}) {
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
    const taskEntries = imageTaskEntries(kind, validated);
    try {
      assertUnusedImageTasks(kind, taskEntries);
      if (isEdit) await ensureEditResourcesLoaded(validated, signal);
      assertImageTaskBudget(validated.count);
      const artifactsResult = await runOneImage({ kind, args: validated, signal });
      for (const entry of taskEntries) completedTaskSignatures.set(entry.signature, entry.taskPrompt);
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
        content: JSON.stringify({
          ok: true,
          requestedCount: validated.count,
          generatedCount: generatedThisCall,
          taskGeneratedCount,
          taskLimit: MAX_IMAGE_ARTIFACTS,
          remainingCount,
          limitReached: remainingCount === 0,
          budgetNotice,
          completedTasks: taskEntries.map(entry => ({ index: entry.index + 1, prompt: entry.taskPrompt })),
          artifacts: artifactsResult,
        }),
        artifacts: artifactsResult.map(item => ({
          id: item.id,
          filename: item.filename,
          mime: item.mime,
          kind: item.kind,
          width: item.width,
          height: item.height,
          byteLength: item.byteLength,
        })),
        display: {
          capability: 'image',
          label,
          summary,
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
