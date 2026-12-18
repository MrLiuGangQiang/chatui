(function initChatUIImageService(root) {
  'use strict';

  const MODULE_REGISTRY_SYMBOL = Symbol.for('chatui.module-registry.v1');
  const dispatchContractModule = root?.[MODULE_REGISTRY_SYMBOL]?.get('dispatchContract')
    || root?.ChatUIDispatchContract
    || (typeof require === 'function' ? require('../../shared/dispatch-contract') : {});

  function currentDispatchContractModule() {
    return root?.[MODULE_REGISTRY_SYMBOL]?.get('dispatchContract')
      || root?.ChatUIDispatchContract
      || dispatchContractModule;
  }

  function routeBindingTransportFields(attachment = {}) {
    const contract = currentDispatchContractModule();
    if (typeof contract?.routeBindingTransportFields !== 'function') {
      const hasBinding = [
        attachment?.routeResourceKey, attachment?.route_resource_key,
        attachment?.routeRole, attachment?.route_role,
        attachment?.routeResourceId, attachment?.route_resource_id,
        attachment?.routeSource, attachment?.route_source,
      ].some(value => String(value || '').trim());
      if (hasBinding) throw new TypeError('Dispatch-contract binding serializer is unavailable');
      return {};
    }
    return contract.routeBindingTransportFields(attachment);
  }

function stringValue(value = '') {
  return typeof value === 'string' ? value.trim() : '';
}

function nestedImageValue(value, fields = []) {
  if (typeof value === 'string') return stringValue(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  for (const field of fields) {
    const candidate = value[field];
    const normalized = typeof candidate === 'string'
      ? stringValue(candidate)
      : nestedImageValue(candidate, fields);
    if (normalized) return normalized;
  }
  return '';
}

function imageUrlFromItem(rawItem = {}) {
  return nestedImageValue(rawItem, ['url', 'src', 'image_url', 'image', 'href']);
}

function imageBase64FromItem(rawItem = {}) {
  return nestedImageValue(rawItem, ['b64_json', 'image_base64', 'base64', 'data']);
}

const IMAGE_MIME_PATTERN = /^image\/[a-z0-9][a-z0-9.+-]*$/i;

function normalizeImageMime(value = '') {
  const mime = String(value || '').split(';')[0].trim().toLowerCase().replace(/^image\/jpg$/, 'image/jpeg');
  return IMAGE_MIME_PATTERN.test(mime) ? mime : '';
}

function imageMimeFromDataUrl(value = '') {
  const match = /^data:([^;,]+)(?:;[^,]*)?,/i.exec(String(value || '').trim());
  return match ? normalizeImageMime(match[1]) : '';
}

function decodeBase64Prefix(value = '', maxBytes = 16) {
  const compact = String(value || '').replace(/\s+/g, '');
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) return new Uint8Array();
  const prefixLength = Math.min(compact.length, Math.ceil(maxBytes / 3) * 4);
  const prefix = compact.slice(0, prefixLength);
  try {
    if (typeof Buffer !== 'undefined') {
      return new Uint8Array(Buffer.from(prefix, 'base64')).subarray(0, maxBytes);
    }
    if (typeof atob === 'function') {
      const binary = atob(prefix);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      return bytes.subarray(0, maxBytes);
    }
  } catch {}
  return new Uint8Array();
}

function imageMimeFromBase64(value = '') {
  const raw = String(value || '').trim();
  if (/^data:/i.test(raw)) return imageMimeFromDataUrl(raw);
  const bytes = decodeBase64Prefix(raw, 16);
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp';
  }
  if (bytes.length >= 6) {
    const header = String.fromCharCode(...bytes.subarray(0, 6));
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif';
  }
  return '';
}

function imageMimeType(rawItem = {}) {
  return normalizeImageMime(nestedImageValue(rawItem, ['mime_type', 'mimeType', 'media_type', 'content_type', 'contentType', 'type']));
}

function imageDataUrlFromBase64(value, mimeType = '') {
  const encoded = stringValue(value);
  if (!encoded) return '';
  if (/^data:image\//i.test(encoded)) return encoded;
  const mime = normalizeImageMime(mimeType) || imageMimeFromBase64(encoded);
  if (!mime) return '';
  return `data:${mime};base64,${encoded.replace(/\s+/g, '')}`;
}

function imageItemToResult(item) {
  const rawItem = typeof item === 'string'
    ? (/^(?:https?:\/\/|data:)/i.test(item) ? { url: item } : { b64_json: item })
    : item || {};
  const url = imageUrlFromItem(rawItem);
  const b64 = imageBase64FromItem(rawItem);
  const explicitMime = imageMimeType(rawItem);
  const src = url || imageDataUrlFromBase64(b64, explicitMime);
  const mime = explicitMime || imageMimeFromDataUrl(src);
  const revisedPrompt = String(rawItem.revised_prompt || rawItem.revisedPrompt || rawItem.prompt || '').trim();
  return src ? { src, url, b64, raw: url || '[base64 image]', revisedPrompt, ...(mime ? { mime } : {}) } : null;
}

function extractImageResult(result) {
  const rawItems = Array.isArray(result)
    ? result
    : Array.isArray(result?.data)
      ? result.data
      : Array.isArray(result?.images)
        ? result.images
        : Array.isArray(result?.output)
          ? result.output
          : [];
  const items = rawItems.map(imageItemToResult).filter(Boolean);
  if (!items.length) {
    const raw = JSON.stringify(result, null, 2);
    return result?.data?.length ? { kind: 'raw', url: '', b64: '', raw } : { kind: 'empty', url: '', b64: '', raw };
  }
  const first = items[0];
  return {
    kind: 'image',
    src: first.src,
    url: first.url,
    b64: first.b64,
    mime: first.mime || '',
    raw: items.map(item => item.raw).join('\n'),
    images: items,
  };
}

function buildImageCompletionMessage({ prompt = '', mode = 'image' } = {}) {
  return mode === 'edit_image' ? `[图片编辑完成] ${prompt}` : `[图片生成完成] ${prompt}`;
}

async function imageFileToJobPayload(attachment, readFileAsDataURL) {
  let file = attachment?.file;
  if (file && typeof root?.compressImageIfNeeded === 'function') {
    const compressed = await root.compressImageIfNeeded(file);
    if (compressed?.file) {
      file = compressed.file;
      attachment = { ...attachment, file, name: file.name || attachment.name, type: file.type || attachment.type };
    }
  }
  const existingDataUrl = String(attachment?.dataUrl || attachment?.src || attachment?.previewUrl || '');
  const dataUrl = file ? await readFileAsDataURL(file) : existingDataUrl;
  if (!String(dataUrl || '').startsWith('data:')) return null;
  const data = String(dataUrl || '').split(',')[1] || '';
  if (!data) return null;
  const mime = normalizeImageMime(attachment?.type || file?.type || imageMimeFromDataUrl(dataUrl));
  if (!mime) return null;
  const binding = routeBindingTransportFields(attachment);
  const routeId = String(attachment.routeId || attachment.imageId || attachment.image_id || attachment.id || '').trim();
  const routeReferenceId = String(attachment.routeReferenceId || attachment.referenceId || attachment.reference_id || '').trim();
  return {
    name: attachment.name || file?.name || 'image',
    type: mime,
    data,
    ...binding,
    ...(routeId ? { routeId } : {}),
    ...(routeReferenceId ? { routeReferenceId } : {}),
  };
}

async function imageFilesToJobPayload(attachments = [], readFileAsDataURL) {
  const result = [];
  for (const attachment of attachments) {
    const payload = await imageFileToJobPayload(attachment, readFileAsDataURL);
    if (payload) result.push(payload);
  }
  return result;
}

const api = Object.freeze({ extractImageResult, buildImageCompletionMessage, imageFileToJobPayload, imageFilesToJobPayload });

if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (root) root.ChatUIImageService = api;
if (root?.window) root.window.ChatUIImageService = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
