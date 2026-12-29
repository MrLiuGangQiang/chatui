'use strict';

const crypto = require('crypto');

const IMAGE_CAPABILITY_CACHE_PREFIX = 'chatui:image-capability:v1:';
const IMAGE_CAPABILITY_CACHE_VERSION = 1;
const IMAGE_CAPABILITY_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;

const IMAGE_FORMAT_PROFILES = Object.freeze({
  'gpt-image-api': Object.freeze({
    id: 'gpt-image-api',
    transport: 'image_api',
    parameterFormat: 'gpt-image',
  }),
  'gpt-image-api-core': Object.freeze({
    id: 'gpt-image-api-core',
    transport: 'image_api',
    parameterFormat: 'minimal',
  }),
  'gpt-image-responses': Object.freeze({
    id: 'gpt-image-responses',
    transport: 'responses',
    parameterFormat: 'gpt-image',
  }),
  'gpt-image-responses-core': Object.freeze({
    id: 'gpt-image-responses-core',
    transport: 'responses',
    parameterFormat: 'minimal',
  }),
});

function normalizeImageCapabilityBaseUrl(value = '') {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    url.hash = '';
    if (!['http:', 'https:'].includes(url.protocol)) return raw.replace(/\/+$/, '');
    const pathname = url.pathname.replace(/\/+$/, '');
    return `${url.origin}${pathname}${url.search}`;
  } catch {
    return raw.replace(/\/+$/, '');
  }
}

function normalizeImageCapabilityModel(value = '') {
  return String(value ?? '').trim();
}

function normalizeImageCapabilityMode(value = '') {
  return String(value ?? '').trim().toLowerCase() === 'edit_image' ? 'edit_image' : 'image';
}

function imageCapabilityCacheKey({ baseUrl = '', model = '', mode = 'image' } = {}) {
  const endpoint = normalizeImageCapabilityBaseUrl(baseUrl);
  const modelName = normalizeImageCapabilityModel(model);
  if (!endpoint || !modelName) return '';
  const normalizedMode = normalizeImageCapabilityMode(mode);
  const digest = crypto
    .createHash('sha256')
    .update(`${endpoint}\n${modelName}\n${normalizedMode}`, 'utf8')
    .digest('hex');
  return `${IMAGE_CAPABILITY_CACHE_PREFIX}${digest}`;
}

function imageFormatProfiles({ mode = 'image', transport = 'image_api' } = {}) {
  const isEdit = normalizeImageCapabilityMode(mode) === 'edit_image';
  const apiProfiles = [
    IMAGE_FORMAT_PROFILES['gpt-image-api'],
    IMAGE_FORMAT_PROFILES['gpt-image-api-core'],
  ];
  const responsesProfiles = isEdit
    ? [
        IMAGE_FORMAT_PROFILES['gpt-image-responses'],
        IMAGE_FORMAT_PROFILES['gpt-image-responses-core'],
      ]
    : [];
  return String(transport ?? '').trim().toLowerCase() === 'responses' && isEdit
    ? [...responsesProfiles, ...apiProfiles]
    : [...apiProfiles, ...responsesProfiles];
}

function normalizeCachedImageFormat(cached, candidates = []) {
  if (!cached || cached.version !== IMAGE_CAPABILITY_CACHE_VERSION) return null;
  const profileId = String(cached.profile || '').trim();
  if (!profileId) return null;
  const selected = candidates.find(profile => profile.id === profileId);
  if (!selected) return null;
  return Object.freeze({
    ...selected,
    cacheHit: true,
  });
}

function createImageCapabilityService({
  cache = null,
  now = () => Date.now(),
  ttlSeconds = IMAGE_CAPABILITY_CACHE_TTL_SECONDS,
} = {}) {
  const parsedTtl = Math.floor(Number(ttlSeconds));
  const cacheTtlSeconds = Number.isFinite(parsedTtl) && parsedTtl > 0
    ? parsedTtl
    : IMAGE_CAPABILITY_CACHE_TTL_SECONDS;

  async function readCache(key) {
    if (!key || !cache || typeof cache.getJson !== 'function') return null;
    try { return await cache.getJson(key); } catch { return null; }
  }

  async function deleteCache(key) {
    if (!key || !cache || typeof cache.delete !== 'function') return false;
    try { return await cache.delete(key); } catch { return false; }
  }

  async function resolve({ baseUrl = '', model = '', mode = 'image', transport = 'image_api' } = {}) {
    const normalizedMode = normalizeImageCapabilityMode(mode);
    const candidates = imageFormatProfiles({ mode: normalizedMode, transport });
    const key = imageCapabilityCacheKey({ baseUrl, model, mode: normalizedMode });
    let selected = candidates[0];
    let cacheHit = false;
    if (key) {
      const cached = await readCache(key);
      const matched = normalizeCachedImageFormat(cached, candidates);
      if (matched) {
        selected = matched;
        cacheHit = true;
      }
    }
    const profiles = [
      selected,
      ...candidates.filter(profile => profile.id !== selected.id),
    ];
    return {
      key,
      cacheHit,
      profile: selected.id,
      transport: selected.transport,
      parameterFormat: selected.parameterFormat,
      profiles,
      candidates,
    };
  }

  async function remember({
    baseUrl = '',
    model = '',
    mode = 'image',
    transport = 'image_api',
    profile = '',
  } = {}) {
    const normalizedMode = normalizeImageCapabilityMode(mode);
    const candidates = imageFormatProfiles({ mode: normalizedMode, transport });
    const selected = candidates.find(item => item.id === String(profile || '').trim());
    const key = imageCapabilityCacheKey({ baseUrl, model, mode: normalizedMode });
    if (!key || !selected) return false;
    if (!cache || typeof cache.setJson !== 'function') return false;
    const updatedAt = Number(now());
    try {
      return await cache.setJson(key, {
        version: IMAGE_CAPABILITY_CACHE_VERSION,
        profile: selected.id,
        model: normalizeImageCapabilityModel(model),
        mode: normalizedMode,
        transport: selected.transport,
        parameterFormat: selected.parameterFormat,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : Date.now(),
      }, cacheTtlSeconds);
    } catch {
      return false;
    }
  }

  async function forget({ baseUrl = '', model = '', mode = 'image' } = {}) {
    return deleteCache(imageCapabilityCacheKey({ baseUrl, model, mode: normalizeImageCapabilityMode(mode) }));
  }

  return Object.freeze({
    resolve,
    remember,
    forget,
    cacheKey: imageCapabilityCacheKey,
    profiles: imageFormatProfiles,
    ttlSeconds: cacheTtlSeconds,
  });
}

module.exports = {
  IMAGE_CAPABILITY_CACHE_PREFIX,
  IMAGE_CAPABILITY_CACHE_VERSION,
  IMAGE_CAPABILITY_CACHE_TTL_SECONDS,
  IMAGE_FORMAT_PROFILES,
  normalizeImageCapabilityBaseUrl,
  normalizeImageCapabilityModel,
  normalizeImageCapabilityMode,
  imageCapabilityCacheKey,
  imageFormatProfiles,
  createImageCapabilityService,
};
