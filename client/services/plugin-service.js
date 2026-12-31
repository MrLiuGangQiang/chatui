(function initChatUIPluginService(root) {
  'use strict';

  const SELECTED_TOOLS_KEY = 'chatui.plugins.selected-tools.v3';
  const ENABLED_PLUGINS_KEY = 'chatui.plugins.enabled.v3';
  const CLIENT_TOKENS_KEY = 'chatui.plugins.client-tokens.v1';
  const WEB_SEARCH_ENABLED_KEY = 'chatui.tools.web-search-enabled.v1';
  const MAX_ENABLED_PLUGIN_IDS = 64;
  const MAX_CLIENT_TOKENS = 64;
  const MAX_CLIENT_TOKEN_LENGTH = 4096;

  function normalizeClientToken(value = '') {
    const raw = String(value ?? '').trim();
    if (!raw) return '';
    const match = raw.match(/^Bearer(?:\s+([\s\S]+))?$/i);
    const token = String(match ? match[1] || '' : raw).trim();
    if (!token || token.length > MAX_CLIENT_TOKEN_LENGTH || /\s/.test(token)) return '';
    return token;
  }

  function storageError(message, code = 'PLUGIN_STORAGE_INVALID') {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function persistentTokenStorage() {
    return root?.window === root ? root.localStorage : null;
  }

  function normalizeIdList(value = [], limit = 0) {
    const normalized = [...new Set((Array.isArray(value) ? value : [])
      .map(item => String(item || '').trim())
      .filter(Boolean))];
    return limit > 0 ? normalized.slice(0, limit) : normalized;
  }

  function readStoredIdList(storage, key, limit = 0) {
    let raw;
    try {
      raw = storage?.getItem?.(key);
    } catch (error) {
      throw storageError('无法读取本地插件配置，请检查浏览器存储后重试', 'PLUGIN_STORAGE_UNAVAILABLE');
    }
    if (raw === null || raw === undefined) return null;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw storageError('本地插件配置格式无效，请打开插件面板重新保存', 'PLUGIN_STORAGE_INVALID');
    }
    if (!Array.isArray(parsed)) {
      throw storageError('本地插件配置格式无效，请打开插件面板重新保存', 'PLUGIN_STORAGE_INVALID');
    }
    return normalizeIdList(parsed, limit);
  }

  function enabledPluginIds(storage = root?.localStorage) {
    return readStoredIdList(storage, ENABLED_PLUGINS_KEY, MAX_ENABLED_PLUGIN_IDS);
  }

  function saveEnabledPluginIds(ids = [], storage = root?.localStorage) {
    const normalized = normalizeIdList(ids, MAX_ENABLED_PLUGIN_IDS);
    try { storage?.setItem?.(ENABLED_PLUGINS_KEY, JSON.stringify(normalized)); } catch {}
    return normalized;
  }

  function readSelectedToolPreference(storage = root?.localStorage) {
    const current = readStoredIdList(storage, SELECTED_TOOLS_KEY);
    return current !== null ? { stored: true, ids: current } : { stored: false, ids: [] };
  }

  function hasSelectedToolPreference(storage = root?.localStorage) {
    return readSelectedToolPreference(storage).stored;
  }

  function selectedToolIds(storage = root?.localStorage) {
    const selected = readSelectedToolPreference(storage).ids;
    const enabled = enabledPluginIds(storage);
    if (enabled === null) return selected;
    const allowed = new Set(enabled);
    return selected.filter(id => {
      const separator = id.lastIndexOf(':');
      return separator > 0 && allowed.has(id.slice(0, separator));
    });
  }

  function saveSelectedToolIds(ids = [], storage = root?.localStorage) {
    const normalized = normalizeIdList(ids);
    try { storage?.setItem?.(SELECTED_TOOLS_KEY, JSON.stringify(normalized)); } catch {}
    return normalized;
  }

  let webSearchServerPolicy = null;

  function normalizeWebSearchPolicy(value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return Object.freeze({
      configured: value.configured !== false,
      enabledByDefault: value.enabledByDefault !== false,
    });
  }

  function applyWebSearchPolicy(value = {}) {
    const normalized = normalizeWebSearchPolicy(value);
    if (!normalized) return null;
    webSearchServerPolicy = normalized;
    return { ...normalized };
  }

  function readWebSearchPreference(storage) {
    let raw;
    try { raw = storage?.getItem?.(WEB_SEARCH_ENABLED_KEY); } catch { return null; }
    if (raw === null || raw === undefined || raw === '') return null;
    let value = raw;
    try { value = JSON.parse(raw); } catch {}
    if (value === false || value === 0) return false;
    if (value === true || value === 1) return true;
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (/^(?:false|0|off|disabled)$/.test(normalized)) return false;
      if (/^(?:true|1|on|enabled)$/.test(normalized)) return true;
    }
    return null;
  }

  function webSearchState(storage = root?.localStorage, policy = null) {
    const effectivePolicy = normalizeWebSearchPolicy(policy)
      || webSearchServerPolicy
      || { configured: true, enabledByDefault: true };
    const explicit = readWebSearchPreference(storage);
    if (!effectivePolicy.configured) {
      return Object.freeze({
        configured: false,
        enabled: false,
        enabledByDefault: effectivePolicy.enabledByDefault,
        source: 'unconfigured',
      });
    }
    const enabled = explicit !== null ? explicit : effectivePolicy.enabledByDefault !== false;
    return Object.freeze({
      configured: true,
      enabled,
      enabledByDefault: effectivePolicy.enabledByDefault,
      source: explicit !== null ? 'user' : 'server-default',
    });
  }

  function webSearchEnabled(storage = root?.localStorage, policy = null) {
    return webSearchState(storage, policy).enabled;
  }

  function saveWebSearchEnabled(enabled, storage = root?.localStorage) {
    const normalized = enabled !== false;
    try { storage?.setItem?.(WEB_SEARCH_ENABLED_KEY, JSON.stringify(normalized)); } catch {}
    return normalized;
  }

  function readClientTokens(storage) {
    let raw;
    try {
      raw = storage?.getItem?.(CLIENT_TOKENS_KEY);
    } catch {
      throw storageError('无法读取浏览器保存的插件凭据，请检查浏览器存储后重试', 'PLUGIN_TOKEN_STORAGE_UNAVAILABLE');
    }
    if (!raw) return { present: false, tokens: {} };
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw storageError('浏览器保存的插件凭据格式无效，请重新设置用户 Token', 'PLUGIN_TOKEN_STORAGE_INVALID');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw storageError('浏览器保存的插件凭据格式无效，请重新设置用户 Token', 'PLUGIN_TOKEN_STORAGE_INVALID');
    }
    const entries = Object.entries(parsed);
    if (entries.length > MAX_CLIENT_TOKENS) {
      throw storageError('浏览器保存的插件凭据过多，请清理后重试', 'PLUGIN_TOKEN_STORAGE_INVALID');
    }
    const tokens = {};
    for (const [rawConnectionId, rawToken] of entries) {
      const connectionId = String(rawConnectionId || '').trim();
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(connectionId)) {
        throw storageError('浏览器保存的插件凭据包含无效连接标识，请重新设置用户 Token', 'PLUGIN_TOKEN_STORAGE_INVALID');
      }
      if (rawToken === undefined || rawToken === null || String(rawToken).trim() === '') continue;
      const token = normalizeClientToken(rawToken);
      if (!token) {
        throw storageError('浏览器保存的用户 Token 格式无效，请重新设置后重试', 'PLUGIN_CLIENT_TOKEN_INVALID');
      }
      tokens[connectionId] = token;
    }
    return { present: true, tokens };
  }

  function writeClientTokens(storage, tokens = {}) {
    try {
      if (!storage || typeof storage.setItem !== 'function') {
        throw new Error('storage unavailable');
      }
      if (Object.keys(tokens).length) storage.setItem(CLIENT_TOKENS_KEY, JSON.stringify(tokens));
      else if (typeof storage.removeItem === 'function') storage.removeItem(CLIENT_TOKENS_KEY);
      else storage.setItem(CLIENT_TOKENS_KEY, '{}');
    } catch {
      throw storageError('浏览器本地存储不可用，用户 Token 无法持久保存，请检查浏览器隐私设置后重试', 'PLUGIN_TOKEN_STORAGE_UNAVAILABLE');
    }
  }

  function clientTokens(storage = persistentTokenStorage()) {
    const current = readClientTokens(storage);
    if (current.present || storage !== persistentTokenStorage()) return current.tokens;
    let legacy = { present: false, tokens: {} };
    try {
      legacy = readClientTokens(root?.sessionStorage);
    } catch {
      return current.tokens;
    }
    if (!legacy.present) return current.tokens;
    if (Object.keys(legacy.tokens).length) writeClientTokens(storage, legacy.tokens);
    try { root?.sessionStorage?.removeItem?.(CLIENT_TOKENS_KEY); } catch {}
    return legacy.tokens;
  }

  function clientToken(connectionId, storage = persistentTokenStorage()) {
    return String(clientTokens(storage)[String(connectionId || '').trim()] || '');
  }

  function saveClientToken(connectionId, token, storage = persistentTokenStorage()) {
    const key = String(connectionId || '').trim();
    const value = normalizeClientToken(token);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(key) || !value) return '';
    const tokens = clientTokens(storage);
    tokens[key] = value;
    writeClientTokens(storage, Object.fromEntries(Object.entries(tokens).slice(0, MAX_CLIENT_TOKENS)));
    return value;
  }

  function clearClientToken(connectionId, storage = persistentTokenStorage()) {
    const key = String(connectionId || '').trim();
    const tokens = clientTokens(storage);
    delete tokens[key];
    writeClientTokens(storage, tokens);
  }

  async function listPlugins(fetchImpl = root?.fetch?.bind?.(root), options = {}) {
    if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
    const url = options.force === true ? '/api/plugins?refresh=1' : '/api/plugins';
    const response = await fetchImpl(url, { headers: { Accept: 'application/json' } });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error(payload?.error?.message || '插件配置暂时不可用，请稍后重试');
      error.code = payload?.error?.code || 'PLUGINS_REQUEST_FAILED';
      error.statusCode = response.status;
      throw error;
    }
    if (!payload || !Array.isArray(payload.plugins)) {
      const error = new Error('插件服务返回了无效数据，请稍后重试');
      error.code = 'PLUGINS_RESPONSE_INVALID';
      error.statusCode = response.status;
      throw error;
    }
    return payload.plugins.filter(plugin => plugin && plugin.enabled !== false);
  }

  function extractChatResult(job = {}) {
    const message = job?.data?.choices?.[0]?.message || {};
    return {
      content: String(message.content || job?.data?.content || ''),
      reasoning: String(message.reasoning_content || message.reasoning || ''),
      metrics: job?.metrics || {},
      pluginTrace: Array.isArray(job?.pluginTrace) ? job.pluginTrace : [],
    };
  }

  async function requestJobError(response) {
    const payload = await response.json().catch(() => null);
    const error = new Error(payload?.error?.message || '插件聊天任务创建失败，请稍后重试');
    error.code = payload?.error?.code || 'PLUGIN_CHAT_JOB_FAILED';
    error.statusCode = response.status;
    return error;
  }

  async function releaseJob(fetchImpl, jobId) {
    if (!jobId) return;
    try { await fetchImpl(`/api/chat-jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' }); } catch {}
  }

  async function runPluginChat(options = {}) {
    const fetchImpl = options.fetch || root?.fetch?.bind?.(root);
    if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
    const override = Array.isArray(options.pluginToolIds) ? normalizeIdList(options.pluginToolIds) : null;
    const selected = override !== null ? override : selectedToolIds(options.storage);
    if (!selected.length) throw new Error('请先选择至少一个可自动调用的插件工具');
    const pluginClientTokens = clientTokens(options.tokenStorage || options.storage || persistentTokenStorage());
    const body = {
      jobId: options.jobId,
      baseUrl: options.config?.baseUrl,
      apiKey: options.config?.apiKey,
      api: 'chat',
      payload: {
        model: options.model,
        messages: Array.isArray(options.messages) ? options.messages : [],
        stream: false,
      },
      pluginToolIds: selected,
      ...(Object.keys(pluginClientTokens).length ? { pluginClientTokens } : {}),
      ...(options.requestPurpose ? { requestPurpose: options.requestPurpose } : {}),
      ...(options.dispatchContract !== undefined ? { dispatchContract: options.dispatchContract } : {}),
      ...(options.bindingEvidence !== undefined ? { bindingEvidence: options.bindingEvidence } : {}),
      ...(options.submissionId ? { submissionId: String(options.submissionId) } : {}),
    };
    const startedAt = Date.now();
    const response = await fetchImpl('/api/chat-jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: options.signal,
    });
    if (!response.ok) throw await requestJobError(response);
    let job = await response.json().catch(() => null);
    const jobId = job?.id || options.jobId || '';
    for (;;) {
      if (options.signal?.aborted) {
        await releaseJob(fetchImpl, jobId);
        const abort = new Error('已停止');
        abort.name = 'AbortError';
        throw abort;
      }
      await new Promise(resolve => setTimeout(resolve, 700));
      const next = await fetchImpl(`/api/chat-jobs/${encodeURIComponent(jobId)}`, {
        headers: { Accept: 'application/json' },
        signal: options.signal,
      });
      if (!next.ok) throw await requestJobError(next);
      job = await next.json().catch(() => null);
      if (job?.status === 'error') {
        const error = new Error(job?.error?.message || '插件聊天任务失败，请稍后重试');
        error.code = job?.error?.code || 'PLUGIN_CHAT_JOB_FAILED';
        throw error;
      }
      if (job?.status === 'done') {
        const result = extractChatResult(job);
        result.metrics = {
          ...result.metrics,
          durationMs: Number.isFinite(result.metrics?.durationMs) ? result.metrics.durationMs : Date.now() - startedAt,
        };
        return result;
      }
    }
  }

  const api = Object.freeze({
    SELECTED_TOOLS_KEY,
    ENABLED_PLUGINS_KEY,
    CLIENT_TOKENS_KEY,
    WEB_SEARCH_ENABLED_KEY,
    applyWebSearchPolicy,
    webSearchState,
    webSearchEnabled,
    saveWebSearchEnabled,
    enabledPluginIds,
    saveEnabledPluginIds,
    hasSelectedToolPreference,
    selectedToolIds,
    saveSelectedToolIds,
    clientTokens,
    clientToken,
    saveClientToken,
    clearClientToken,
    listPlugins,
    runPluginChat,
    extractChatResult,
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root?.[Symbol.for('chatui.module-registry.v1')]?.get?.('moduleRegistry')?.register('pluginService', api);
})(typeof globalThis !== 'undefined' ? globalThis : this);
