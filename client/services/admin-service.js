(function initChatUIAdminService(root) {
  'use strict';

  function adminError(message, code = 'ADMIN_REQUEST_FAILED', statusCode = 0) {
    const error = new Error(message);
    error.code = code;
    error.statusCode = statusCode;
    return error;
  }

  async function requestJson(path, options = {}, fetchImpl = root?.fetch?.bind?.(root)) {
    if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
    const method = String(options.method || 'GET').toUpperCase();
    const hasBody = options.body !== undefined;
    const response = await fetchImpl(path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      ...options,
      headers: {
        Accept: 'application/json',
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw adminError(
        payload?.error?.message || '后台请求失败，请稍后重试',
        payload?.error?.code || 'ADMIN_REQUEST_FAILED',
        response.status,
      );
    }
    return payload || {};
  }

  function getSession(fetchImpl) {
    return requestJson('/api/auth/session', { method: 'GET' }, fetchImpl);
  }

  function register(username, password, fetchImpl) {
    return requestJson('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }, fetchImpl);
  }

  function login(username, password, fetchImpl) {
    return requestJson('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }, fetchImpl);
  }

  function logout(fetchImpl) {
    return requestJson('/api/auth/logout', {
      method: 'POST',
      body: '{}',
    }, fetchImpl);
  }

  function listMcpServers(fetchImpl) {
    return requestJson('/api/admin/mcp-servers', { method: 'GET' }, fetchImpl);
  }

  function saveMcpServers(payload, fetchImpl) {
    const body = payload && typeof payload === 'object' && Array.isArray(payload.servers)
      ? payload
      : { servers: Array.isArray(payload) ? payload : [] };
    return requestJson('/api/admin/mcp-servers', {
      method: 'PUT',
      body: JSON.stringify(body),
    }, fetchImpl);
  }

  function testMcpServer(server, fetchImpl) {
    return requestJson('/api/admin/mcp-servers/test', {
      method: 'POST',
      body: JSON.stringify({ server }),
    }, fetchImpl);
  }

  function getWebSearchConfig(fetchImpl) {
    return requestJson('/api/admin/web-search', { method: 'GET' }, fetchImpl);
  }

  function saveWebSearchConfig(config, fetchImpl) {
    return requestJson('/api/admin/web-search', {
      method: 'PUT',
      body: JSON.stringify(config && typeof config === 'object' ? config : {}),
    }, fetchImpl);
  }

  const api = Object.freeze({
    getSession,
    register,
    login,
    logout,
    listMcpServers,
    saveMcpServers,
    testMcpServer,
    getWebSearchConfig,
    saveWebSearchConfig,
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root?.[Symbol.for('chatui.module-registry.v1')]?.get?.('moduleRegistry')?.register('adminService', api);
})(typeof globalThis !== 'undefined' ? globalThis : this);