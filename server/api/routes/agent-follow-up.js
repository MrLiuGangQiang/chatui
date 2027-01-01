'use strict';

const contract = require('../../../shared/agent-contract');
const { readBody, parseJson } = require('../../http/body');
const { normalizeBaseUrl } = require('../../security/url-policy');
const { DEFAULT_UPSTREAM_BASE_URL } = require('../../config');
const { normalizeExtraHeaders } = require('../../proxy/headers');
const { JOB_RESPONSE_HEADERS } = require('../../jobs/http-contract');
const { rateLimitHeaders } = require('../../services/redis-rate-limit.service');
const { createResponsesDriver } = require('../../services/agent/responses-driver.service');
const {
  FOLLOW_UP_SUGGESTIONS_TIMEOUT_MS,
  normalizeFollowUpRequest,
} = require('../../services/agent/follow-up.service');
const { checkJobCreateRateLimit } = require('./jobs');

const AGENT_FOLLOW_UP_BODY_BYTES = 256 * 1024;
const AGENT_FOLLOW_UP_RESPONSE_HEADERS = Object.freeze({
  ...JOB_RESPONSE_HEADERS,
});

function followUpError(message, code = 'AGENT_FOLLOW_UP_INVALID', statusCode = 400) {
  const error = new Error(String(message || '快捷建议请求无效'));
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function publicFollowUpError(error = {}) {
  const code = String(error?.code || 'AGENT_FOLLOW_UP_FAILED');
  const status = Number(error?.statusCode || error?.status) || (
    ['INVALID_REQUEST_BODY', 'INVALID_JSON', 'PAYLOAD_TOO_LARGE', 'INVALID_BASE_URL', 'AGENT_FOLLOW_UP_INVALID'].includes(code)
      ? 400
      : 500
  );
  const controlled = ['INVALID_REQUEST_BODY', 'INVALID_JSON', 'PAYLOAD_TOO_LARGE', 'INVALID_BASE_URL', 'AGENT_FOLLOW_UP_INVALID'].includes(code);
  return {
    status,
    code,
    message: controlled
      ? String(error?.message || '快捷建议请求无效')
      : '快捷建议暂时不可用。',
  };
}

function createAgentFollowUpRoute({
  sendJson,
  sendMethodNotAllowed,
  rateLimiter = null,
  createDriver = createResponsesDriver,
  errorLog = null,
} = {}) {
  if (typeof sendJson !== 'function' || typeof sendMethodNotAllowed !== 'function') {
    throw new TypeError('createAgentFollowUpRoute requires sendJson and sendMethodNotAllowed');
  }

  async function routeAgentFollowUp(req, res) {
    if ((req.pathname || req.url) !== '/api/agent-follow-ups') return false;
    if (req.method !== 'POST') return sendMethodNotAllowed(res);

    const limited = await checkJobCreateRateLimit(req, rateLimiter, 'agent_follow_up');
    if (!limited.allowed) {
      return sendJson(res, 429, {
        error: {
          code: 'RATE_LIMITED',
          message: '快捷建议请求过于频繁，请稍后重试。',
        },
      }, {
        ...AGENT_FOLLOW_UP_RESPONSE_HEADERS,
        ...rateLimitHeaders(limited),
      });
    }

    const controller = new AbortController();
    const abortOnClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once?.('close', abortOnClose);

    try {
      const rawBody = await readBody(req, { maxBytes: AGENT_FOLLOW_UP_BODY_BYTES });
      const body = parseJson(rawBody);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw followUpError('快捷建议请求必须是 JSON 对象。', 'AGENT_FOLLOW_UP_INVALID', 400);
      }

      const input = normalizeFollowUpRequest(body);
      if (!input) {
        throw followUpError('快捷建议请求无效，请检查上下文和思考强度配置。', 'AGENT_FOLLOW_UP_INVALID', 400);
      }
      const baseUrl = normalizeBaseUrl(body.baseUrl || DEFAULT_UPSTREAM_BASE_URL);
      if (!baseUrl) {
        throw followUpError('缺少或非法 baseUrl', 'INVALID_BASE_URL', 400);
      }
      const apiKey = String(body.apiKey || '').trim();
      const extraHeaders = normalizeExtraHeaders(body.headers || body.extraHeaders || {});
      const driver = createDriver({
        baseUrl,
        apiKey,
        extraHeaders,
        upstreamTimeoutMs: FOLLOW_UP_SUGGESTIONS_TIMEOUT_MS,
        errorLog,
      });
      if (!driver || typeof driver.generateFollowUpSuggestions !== 'function') {
        throw followUpError('快捷建议服务暂不可用。', 'AGENT_FOLLOW_UP_FAILED', 503);
      }
      const suggestions = contract.normalizeFollowUpSuggestions(
        await driver.generateFollowUpSuggestions({ ...input, signal: controller.signal }),
      );
      return sendJson(res, 200, { suggestions }, AGENT_FOLLOW_UP_RESPONSE_HEADERS);
    } catch (error) {
      const failure = publicFollowUpError(error);
      if (!['INVALID_REQUEST_BODY', 'INVALID_JSON', 'PAYLOAD_TOO_LARGE', 'INVALID_BASE_URL', 'AGENT_FOLLOW_UP_INVALID'].includes(failure.code)) {
        try {
          const diagnostic = new Error('Agent follow-up request failed');
          diagnostic.name = 'AgentFollowUpError';
          diagnostic.code = failure.code;
          diagnostic.statusCode = failure.status;
          errorLog?.log?.(diagnostic, { source: 'agent-follow-up' });
        } catch {}
      }
      if (res.destroyed || res.writableEnded) return;
      return sendJson(res, failure.status, {
        error: {
          code: failure.code,
          message: failure.message,
        },
      }, AGENT_FOLLOW_UP_RESPONSE_HEADERS);
    } finally {
      res.off?.('close', abortOnClose);
    }
  }

  return Object.freeze({ routeAgentFollowUp });
}

module.exports = {
  AGENT_FOLLOW_UP_BODY_BYTES,
  AGENT_FOLLOW_UP_RESPONSE_HEADERS,
  createAgentFollowUpRoute,
};
