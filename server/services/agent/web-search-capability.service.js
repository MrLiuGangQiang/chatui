'use strict';

const crypto = require('crypto');
const contract = require('../../../shared/agent-contract');

const WEB_SEARCH_CACHE_PREFIX = 'chatui:agent:web-search:v1:';
const WEB_SEARCH_CACHE_VERSION = 3;
const WEB_SEARCH_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;

function normalizeWebSearchBaseUrl(value = '') {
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

function normalizeWebSearchModel(value = '') {
  return String(value ?? '').trim();
}

function webSearchCacheKey({ baseUrl = '', model = '' } = {}) {
  const endpoint = normalizeWebSearchBaseUrl(baseUrl);
  const modelName = normalizeWebSearchModel(model);
  if (!endpoint || !modelName) return '';
  const digest = crypto
    .createHash('sha256')
    .update(`${endpoint}\n${modelName}`, 'utf8')
    .digest('hex');
  return `${WEB_SEARCH_CACHE_PREFIX}${digest}`;
}

function cloneTools(tools = []) {
  return (Array.isArray(tools) ? tools : []).map(tool => ({ ...tool }));
}

function webSearchCandidatesForModel(model = '') {
  return contract.webSearchProviderToolCandidates(model).map(plan => ({
    method: plan.method,
    tools: cloneTools(plan.tools),
  }));
}

function createWebSearchCapabilityService({
  cache = null,
  now = () => Date.now(),
  ttlSeconds = WEB_SEARCH_CACHE_TTL_SECONDS,
} = {}) {
  const parsedTtl = Math.floor(Number(ttlSeconds));
  const cacheTtlSeconds = Number.isFinite(parsedTtl) && parsedTtl > 0
    ? parsedTtl
    : WEB_SEARCH_CACHE_TTL_SECONDS;

  async function readCache(key) {
    if (!key || !cache || typeof cache.getJson !== 'function') return null;
    try { return await cache.getJson(key); } catch { return null; }
  }

  async function deleteCache(key) {
    if (!key || !cache || typeof cache.delete !== 'function') return false;
    try { return await cache.delete(key); } catch { return false; }
  }

  async function resolve({ baseUrl = '', model = '' } = {}) {
    const candidates = webSearchCandidatesForModel(model);
    const key = webSearchCacheKey({ baseUrl, model });
    if (!candidates.length) {
      return { key, method: '', tools: [], candidates: [], cacheHit: false };
    }

    let selectedIndex = 0;
    let cacheHit = false;
    if (key) {
      const cached = await readCache(key);
      const cachedMethod = cached && cached.version === WEB_SEARCH_CACHE_VERSION
        ? String(cached.method || '').trim()
        : '';
      const index = candidates.findIndex(plan => plan.method === cachedMethod);
      if (index >= 0) {
        selectedIndex = index;
        cacheHit = true;
      }
    }

    const selected = candidates[selectedIndex];
    return {
      key,
      method: selected.method,
      tools: cloneTools(selected.tools),
      candidates: candidates.map(plan => ({ method: plan.method, tools: cloneTools(plan.tools) })),
      cacheHit,
    };
  }

  async function remember({ baseUrl = '', model = '', method = '' } = {}) {
    const normalizedMethod = String(method || '').trim();
    const key = webSearchCacheKey({ baseUrl, model });
    const valid = webSearchCandidatesForModel(model).some(plan => plan.method === normalizedMethod);
    if (!key || !normalizedMethod || !valid) return false;
    if (!cache || typeof cache.setJson !== 'function') return false;
    const updatedAt = Number(now());
    try {
      return await cache.setJson(key, {
        version: WEB_SEARCH_CACHE_VERSION,
        method: normalizedMethod,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : Date.now(),
      }, cacheTtlSeconds);
    } catch {
      return false;
    }
  }

  async function forget({ baseUrl = '', model = '' } = {}) {
    return deleteCache(webSearchCacheKey({ baseUrl, model }));
  }

  return Object.freeze({
    resolve,
    remember,
    forget,
    cacheKey: webSearchCacheKey,
    candidatePlans: webSearchCandidatesForModel,
    ttlSeconds: cacheTtlSeconds,
  });
}

module.exports = {
  WEB_SEARCH_CACHE_PREFIX,
  WEB_SEARCH_CACHE_VERSION,
  WEB_SEARCH_CACHE_TTL_SECONDS,
  normalizeWebSearchBaseUrl,
  webSearchCacheKey,
  webSearchCandidatesForModel,
  createWebSearchCapabilityService,
};
