(function initChatUIAgentService(root) {
  'use strict';

  const http = root?.ChatUICoreHttp
    || (typeof require === 'function' ? require('../core/http') : {});

  function makeClientAgentJobId(now = Date.now, random = Math.random) {
    return `agentjob-${Number(now()).toString(36).slice(-8)}${Number(random()).toString(36).slice(2, 6)}`;
  }

  function resolveFetch(fetchImpl) {
    if (typeof fetchImpl === 'function') return fetchImpl;
    const nativeFetch = root?.fetch?.bind?.(root) || (typeof fetch === 'function' ? fetch : null);
    if (!nativeFetch) throw new TypeError('fetch is required');
    return nativeFetch;
  }

  function responseError(response, payload, normalize) {
    const message = normalize(null, payload, response?.status) || '请求失败';
    const error = new Error(message);
    const status = Number(response?.status) || 0;
    if (status) {
      error.statusCode = status;
      error.status = status;
      error.retryable = typeof http.retryableHttpStatus === 'function'
        ? http.retryableHttpStatus(status)
        : status === 408 || status === 425 || status === 429 || status >= 500;
    }
    const code = String(payload?.error?.code || payload?.code || '').trim();
    if (code) error.code = code;
    return error;
  }

  async function readJson(response, parseResponseJson) {
    if (typeof parseResponseJson === 'function') return parseResponseJson(response);
    if (typeof response?.json === 'function') return response.json();
    const text = await response?.text?.();
    try { return text ? JSON.parse(text) : null; } catch { return { raw: text }; }
  }

  function normalizeFailure(fn) {
    return typeof fn === 'function'
      ? fn
      : http.normalizeError || ((_error, payload) => payload?.error?.message || payload?.message || '请求失败');
  }

  async function startAgentJob({
    request,
    config = {},
    jobId,
    submissionId = '',
    headers = {},
    signal,
    fetchImpl,
    parseResponseJson,
    normalizeError,
    onUploadProgress,
  } = {}) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw new TypeError('Agent request is required');
    }
    const fetchRequest = resolveFetch(fetchImpl);
    const normalize = normalizeFailure(normalizeError);
    const body = {
      jobId,
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      headers: headers && typeof headers === 'object' ? headers : {},
      ...(submissionId ? { submissionId: String(submissionId) } : {}),
      request,
    };
    const response = await fetchRequest('/api/agent-jobs', {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const payload = await readJson(response, parseResponseJson);
    if (!response.ok) throw responseError(response, payload, normalize);
    return payload;
  }

  async function getAgentJob({
    jobId,
    signal,
    fetchImpl,
    parseResponseJson,
    normalizeError,
  } = {}) {
    if (!jobId) throw new TypeError('jobId is required');
    const fetchRequest = resolveFetch(fetchImpl);
    const normalize = normalizeFailure(normalizeError);
    const response = await fetchRequest(`/api/agent-jobs/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      signal,
      headers: { Accept: 'application/json' },
    });
    const payload = await readJson(response, parseResponseJson);
    if (!response.ok) throw responseError(response, payload, normalize);
    return payload;
  }

  async function abortAgentJob({ jobId, fetchImpl } = {}) {
    if (!jobId) return null;
    const fetchRequest = resolveFetch(fetchImpl);
    const response = await fetchRequest(`/api/agent-jobs/${encodeURIComponent(jobId)}/abort`, {
      method: 'POST',
      keepalive: true,
    });
    if (!response.ok) {
      let payload = null;
      try { payload = await response.json(); } catch {}
      throw responseError(response, payload, (_error, body) => body?.error?.message || body?.message || '停止任务失败，请重试');
    }
    return response;
  }

  async function disposeAgentJob({ jobId, fetchImpl } = {}) {
    if (!jobId) return null;
    const fetchRequest = resolveFetch(fetchImpl);
    return fetchRequest(`/api/agent-jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE', keepalive: true });
  }

  async function getAgentArtifact({ jobId, artifactId, signal, fetchImpl } = {}) {
    if (!jobId || !artifactId) throw new TypeError('jobId and artifactId are required');
    const fetchRequest = resolveFetch(fetchImpl);
    const response = await fetchRequest(`/api/agent-jobs/${encodeURIComponent(jobId)}/artifacts/${encodeURIComponent(artifactId)}`, {
      method: 'GET',
      signal,
      headers: { Accept: 'image/*,application/octet-stream' },
    });
    if (!response.ok) {
      let payload = null;
      try { payload = await response.json(); } catch {}
      throw responseError(response, payload, (_error, body) => body?.error?.message || body?.message || '图片结果读取失败，请重试');
    }
    if (typeof response.blob === 'function') return response.blob();
    const buffer = await response.arrayBuffer();
    const type = response.headers?.get?.('content-type') || '';
    return new Blob([buffer], type ? { type } : undefined);
  }

  async function submitAgentResources({
    jobId,
    requestId,
    resources = [],
    signal,
    fetchImpl,
    parseResponseJson,
    normalizeError,
  } = {}) {
    if (!jobId) throw new TypeError('jobId is required');
    if (!requestId) throw new TypeError('requestId is required');
    if (!Array.isArray(resources) || !resources.length) throw new TypeError('resources are required');
    const fetchRequest = resolveFetch(fetchImpl);
    const normalize = normalizeFailure(normalizeError);
    const response = await fetchRequest(`/api/agent-jobs/${encodeURIComponent(jobId)}/resources`, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId, resources }),
    });
    const payload = await readJson(response, parseResponseJson);
    if (!response.ok) throw responseError(response, payload, normalize);
    return payload;
  }

  async function generateFollowUpSuggestions({
    config = {},
    headers = {},
    model = '',
    messages = [],
    finalText = '',
    reasoningEnabled = false,
    reasoningEffort = 'none',
    signal,
    fetchImpl,
    parseResponseJson,
    normalizeError,
  } = {}) {
    const fetchRequest = resolveFetch(fetchImpl);
    const normalize = normalizeFailure(normalizeError);
    const enabled = reasoningEnabled === true;
    const response = await fetchRequest('/api/agent-follow-ups', {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        headers: headers && typeof headers === 'object' ? headers : {},
        model,
        messages: Array.isArray(messages) ? messages : [],
        finalText,
        reasoningEnabled: enabled,
        reasoningEffort: enabled ? reasoningEffort : 'none',
      }),
    });
    const payload = await readJson(response, parseResponseJson);
    if (!response.ok) throw responseError(response, payload, normalize);
    return Array.isArray(payload?.suggestions) ? payload.suggestions : [];
  }

  function bytesToBase64(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    let binary = '';
    const chunkSize = 0x8000;
    for (let offset = 0; offset < view.length; offset += chunkSize) {
      binary += String.fromCharCode(...view.subarray(offset, offset + chunkSize));
    }
    if (typeof btoa === 'function') return btoa(binary);
    throw new Error('Base64 encoder is unavailable');
  }

  async function blobToDataUrl(blob, mime = '') {
    if (!blob) throw new TypeError('blob is required');
    const type = String(blob.type || mime || '').trim();
    if (!/^image\/[a-z0-9.+-]+$/i.test(type)) throw new TypeError('image MIME is required');
    if (typeof blob.arrayBuffer === 'function') {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return `data:${type};base64,${bytesToBase64(bytes)}`;
    }
    if (typeof FileReader === 'function') {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error || new Error('读取图片失败'));
        reader.readAsDataURL(blob);
      });
    }
    throw new Error('无法读取图片数据，请刷新页面后重试');
  }

  const api = Object.freeze({
    makeClientAgentJobId,
    startAgentJob,
    getAgentJob,
    abortAgentJob,
    disposeAgentJob,
    getAgentArtifact,
    submitAgentResources,
    generateFollowUpSuggestions,
    blobToDataUrl,
    artifactBlobToDataUrl: blobToDataUrl,
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root?.[Symbol.for('chatui.module-registry.v1')]?.get?.('moduleRegistry')?.register?.('agentService', api);
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
