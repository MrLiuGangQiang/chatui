'use strict';

const { readBody, parseJson } = require('../../http/body');
const { sendJson, sendError } = require('../../http/response');
const {
  readSessionToken,
  serializeSessionCookie,
  serializeClearedSessionCookie,
  isJsonRequest,
} = require('../../security/user-session');

const AUTH_HEADERS = Object.freeze({
  'Cache-Control': 'private, no-store, no-cache, max-age=0, must-revalidate',
  'Pragma': 'no-cache',
});
const MAX_AUTH_BODY_BYTES = 16 * 1024;
const PUBLIC_SERVER_ERROR_CODES = new Set(['AUTH_STORAGE_WRITE_FAILED', 'AUTH_DB_CORRUPT']);

function authRouteError(message, code, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function methodNotAllowed(res) {
  return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method Not Allowed' } }, AUTH_HEADERS);
}

function requireJson(req) {
  if (isJsonRequest(req)) return;
  throw authRouteError('请使用 application/json 提交', 'UNSUPPORTED_MEDIA_TYPE', 415);
}

function sendAuthRouteError(res, error, { errorLog, route } = {}) {
  const statusCode = Number(error?.statusCode || error?.status) || 500;
  if (statusCode >= 500 && !PUBLIC_SERVER_ERROR_CODES.has(String(error?.code || ''))) {
    const safeError = new Error('Auth route failed');
    safeError.code = String(error?.code || 'AUTH_REQUEST_FAILED');
    try { errorLog?.log?.(safeError, { source: 'auth-route', route: String(route || '') }); } catch {}
    return sendJson(res, 500, {
      error: { code: 'AUTH_REQUEST_FAILED', message: '账户操作失败，请稍后重试' },
    }, AUTH_HEADERS);
  }
  return sendError(res, error, { headers: AUTH_HEADERS });
}

function cookieMaxAgeSeconds(expiresAt) {
  const remaining = Math.floor((Number(expiresAt) - Date.now()) / 1000);
  return Number.isFinite(remaining) && remaining > 0 ? remaining : 30 * 24 * 60 * 60;
}

function createAuthRoutes({ accountService, errorLog } = {}) {
  async function requireAccountService() {
    if (!accountService || typeof accountService.getSessionInfo !== 'function') {
      throw authRouteError('账户服务暂不可用，请稍后重试', 'AUTH_UNAVAILABLE', 503);
    }
    return accountService;
  }

  async function routeAuth(req, res) {
    const pathname = String(req.url || '').split('?')[0];
    try {
      const service = await requireAccountService();

      if (pathname === '/api/auth/session') {
        if (req.method !== 'GET') return methodNotAllowed(res);
        const info = await service.getSessionInfo(readSessionToken(req));
        return sendJson(res, 200, info, AUTH_HEADERS);
      }

      if (pathname === '/api/auth/register' || pathname === '/api/auth/login') {
        if (req.method !== 'POST') return methodNotAllowed(res);
        requireJson(req);
        const body = parseJson(await readBody(req, { maxBytes: MAX_AUTH_BODY_BYTES }));
        const registering = pathname === '/api/auth/register';
        const result = registering ? await service.register(body) : await service.login(body);
        const cookie = serializeSessionCookie(result.token, req, {
          maxAgeSeconds: cookieMaxAgeSeconds(result.expiresAt),
        });
        return sendJson(res, registering ? 201 : 200, {
          authenticated: true,
          user: result.user,
          setupRequired: false,
        }, { ...AUTH_HEADERS, 'Set-Cookie': cookie });
      }

      if (pathname === '/api/auth/logout') {
        if (req.method !== 'POST') return methodNotAllowed(res);
        requireJson(req);
        await readBody(req, { maxBytes: MAX_AUTH_BODY_BYTES });
        const token = readSessionToken(req);
        if (token && typeof service.logout === 'function') await service.logout(token);
        return sendJson(res, 200, { authenticated: false }, {
          ...AUTH_HEADERS,
          'Set-Cookie': serializeClearedSessionCookie(req),
        });
      }

      return sendJson(res, 404, {
        error: { code: 'AUTH_ROUTE_NOT_FOUND', message: '认证接口不存在' },
      }, AUTH_HEADERS);
    } catch (error) {
      return sendAuthRouteError(res, error, { errorLog, route: pathname });
    }
  }

  return { routeAuth };
}

module.exports = { createAuthRoutes };