'use strict';

const { readBody, parseJson } = require('../../http/body');
const { sendJson, sendError } = require('../../http/response');
const { readSessionToken, isJsonRequest } = require('../../security/user-session');

const ADMIN_HEADERS = Object.freeze({
  'Cache-Control': 'private, no-store, no-cache, max-age=0, must-revalidate',
  'Pragma': 'no-cache',
});
const MAX_ADMIN_BODY_BYTES = 300 * 1024;
const PUBLIC_SERVER_ERROR_CODES = new Set([
  'AUTH_DB_CORRUPT',
  'AUTH_STORAGE_WRITE_FAILED',
  'AUTH_UNAVAILABLE',
  'MCP_ADMIN_UNAVAILABLE',
  'MCP_CONFIG_PATH_MISSING',
  'MCP_CONFIG_WRITE_FAILED',
  'WEB_SEARCH_ADMIN_UNAVAILABLE',
  'WEB_SEARCH_CONFIG_PATH_MISSING',
  'WEB_SEARCH_CONFIG_WRITE_FAILED',
]);

function adminRouteError(message, code, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function methodNotAllowed(res) {
  return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method Not Allowed' } }, ADMIN_HEADERS);
}

function requireJson(req) {
  if (isJsonRequest(req)) return;
  throw adminRouteError('请使用 application/json 提交', 'UNSUPPORTED_MEDIA_TYPE', 415);
}

function sendAdminRouteError(res, error, { errorLog, route } = {}) {
  const statusCode = Number(error?.statusCode || error?.status) || 500;
  if (statusCode >= 500 && !PUBLIC_SERVER_ERROR_CODES.has(String(error?.code || ''))) {
    const safeError = new Error('Admin route failed');
    safeError.code = String(error?.code || 'ADMIN_REQUEST_FAILED');
    try { errorLog?.log?.(safeError, { source: 'admin-route', route: String(route || '') }); } catch {}
    return sendJson(res, 500, {
      error: { code: 'ADMIN_REQUEST_FAILED', message: '后台操作失败，请稍后重试' },
    }, ADMIN_HEADERS);
  }
  return sendError(res, error, { headers: ADMIN_HEADERS });
}

function createAdminRoutes({ accountService, pluginService, errorLog } = {}) {
  async function requireAdmin(req) {
    if (!accountService || typeof accountService.session !== 'function') {
      throw adminRouteError('账户服务暂不可用，请稍后重试', 'AUTH_UNAVAILABLE', 503);
    }
    const token = readSessionToken(req);
    if (!token) throw adminRouteError('请先登录管理员账号', 'AUTH_REQUIRED', 401);
    const user = await accountService.session(token);
    if (!user) throw adminRouteError('请先登录管理员账号', 'AUTH_REQUIRED', 401);
    if (user.role !== 'admin') {
      throw adminRouteError('当前账号不是管理员，无法访问后台配置', 'ADMIN_REQUIRED', 403);
    }
    return user;
  }

  function requirePluginAdmin() {
    if (!pluginService
      || typeof pluginService.adminServers !== 'function'
      || typeof pluginService.saveMcpServers !== 'function'
      || typeof pluginService.testMcpServer !== 'function') {
      throw adminRouteError('MCP 后台配置暂不可用，请稍后重试', 'MCP_ADMIN_UNAVAILABLE', 503);
    }
    return pluginService;
  }

  function requireWebSearchAdmin() {
    if (!pluginService
      || typeof pluginService.adminWebSearchConfig !== 'function'
      || typeof pluginService.saveWebSearchConfig !== 'function') {
      throw adminRouteError('联网搜索后台配置暂不可用，请稍后重试', 'WEB_SEARCH_ADMIN_UNAVAILABLE', 503);
    }
    return pluginService;
  }

  async function routeAdmin(req, res) {
    const pathname = String(req.url || '').split('?')[0];
    try {
      await requireAdmin(req);

      if (pathname === '/api/admin/web-search') {
        const webSearchService = requireWebSearchAdmin();
        if (req.method === 'GET') {
          const webSearch = await Promise.resolve(webSearchService.adminWebSearchConfig());
          return sendJson(res, 200, { webSearch }, ADMIN_HEADERS);
        }
        if (req.method === 'PUT') {
          requireJson(req);
          const body = parseJson(await readBody(req, { maxBytes: MAX_ADMIN_BODY_BYTES }));
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw adminRouteError('请提交有效的联网搜索配置', 'WEB_SEARCH_CONFIG_INVALID', 400);
          }
          const webSearch = await webSearchService.saveWebSearchConfig(body);
          return sendJson(res, 200, { webSearch }, ADMIN_HEADERS);
        }
        return methodNotAllowed(res);
      }

      const service = requirePluginAdmin();

      if (pathname === '/api/admin/mcp-servers') {
        if (req.method === 'GET') {
          const servers = await Promise.resolve(service.adminServers());
          return sendJson(res, 200, { servers }, ADMIN_HEADERS);
        }
        if (req.method === 'PUT') {
          requireJson(req);
          const body = parseJson(await readBody(req, { maxBytes: MAX_ADMIN_BODY_BYTES }));
          if (!body || typeof body !== 'object' || !Array.isArray(body.servers)) {
            throw adminRouteError('请提交有效的 MCP 服务列表', 'MCP_SERVERS_INVALID', 400);
          }
          const servers = await service.saveMcpServers(body.servers, { replaceInvalid: body.replaceInvalid === true });
          return sendJson(res, 200, { servers }, ADMIN_HEADERS);
        }
        return methodNotAllowed(res);
      }

      if (pathname === '/api/admin/mcp-servers/test') {
        if (req.method !== 'POST') return methodNotAllowed(res);
        requireJson(req);
        const body = parseJson(await readBody(req, { maxBytes: MAX_ADMIN_BODY_BYTES }));
        const server = body && typeof body === 'object' && !Array.isArray(body) && body.server
          && typeof body.server === 'object' && !Array.isArray(body.server)
          ? body.server
          : null;
        if (!server) throw adminRouteError('请提交要测试的 MCP 服务', 'MCP_SERVER_INVALID', 400);
        const result = await service.testMcpServer(server);
        return sendJson(res, 200, result, ADMIN_HEADERS);
      }

      return sendJson(res, 404, {
        error: { code: 'ADMIN_ROUTE_NOT_FOUND', message: '后台接口不存在' },
      }, ADMIN_HEADERS);
    } catch (error) {
      return sendAdminRouteError(res, error, { errorLog, route: pathname });
    }
  }

  return { routeAdmin };
}

module.exports = { createAdminRoutes };