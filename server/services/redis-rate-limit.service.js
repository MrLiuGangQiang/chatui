'use strict';

const crypto = require('crypto');

const WINDOW_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  ttl = tonumber(ARGV[2])
end
local allowed = 0
if count <= tonumber(ARGV[1]) then allowed = 1 end
local remaining = tonumber(ARGV[1]) - count
if remaining < 0 then remaining = 0 end
return {allowed, remaining, ttl}
`;

function positiveInteger(value, fallback, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < minimum) return fallback;
  return Math.min(maximum, Math.floor(parsed));
}

function digest(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function rateLimitHeaders(result = {}) {
  return {
    'X-RateLimit-Limit': String(result.limit || 0),
    'X-RateLimit-Remaining': String(result.remaining || 0),
    'Retry-After': String(Math.max(1, Math.ceil(Number(result.resetMs || 0) / 1000))),
  };
}

function createRedisRateLimitService({
  client = null,
  errorLog = null,
  keyPrefix = 'chatui:rate-limit:v1',
  now = () => Date.now(),
  maxLocalKeys = 4096,
} = {}) {
  const local = new Map();
  const boundedLocalKeys = positiveInteger(maxLocalKeys, 4096);

  function report(operation, error) {
    if (!errorLog || typeof errorLog.log !== 'function') return;
    const safeError = new Error('Redis rate limit operation failed');
    safeError.code = String(error?.code || 'REDIS_RATE_LIMIT_ERROR');
    try { errorLog.log(safeError, { source: 'redis-rate-limit', operation }); } catch {}
  }

  function ready() {
    return !!client && (client.status === undefined || client.status === 'ready');
  }

  function keyFor(scope, identity) {
    return `${keyPrefix}:${digest(scope).slice(0, 24)}:${digest(identity)}`;
  }

  function checkLocal(key, limit, windowMs, time) {
    let existing = local.get(key);
    if (!existing || existing.resetAt <= time) {
      if (local.size >= boundedLocalKeys) {
        const oldest = local.keys().next().value;
        if (oldest !== undefined) local.delete(oldest);
      }
      existing = { count: 0, resetAt: time + windowMs };
      local.delete(key);
      local.set(key, existing);
    }
    if (existing.count >= limit) {
      return Object.freeze({
        allowed: false,
        limit,
        remaining: 0,
        resetMs: Math.max(0, existing.resetAt - time),
      });
    }
    existing.count += 1;
    return Object.freeze({
      allowed: true,
      limit,
      remaining: Math.max(0, limit - existing.count),
      resetMs: Math.max(0, existing.resetAt - time),
    });
  }

  async function check({ scope = '', identity = '', limit = 1, windowMs = 60000 } = {}) {
    const boundedLimit = positiveInteger(limit, 1);
    const boundedWindowMs = positiveInteger(windowMs, 60000, 1000);
    const normalizedScope = String(scope || '').trim();
    const normalizedIdentity = String(identity || '').trim() || 'unknown';
    if (!normalizedScope) throw new TypeError('rate limit scope is required');
    const key = keyFor(normalizedScope, normalizedIdentity);
    if (!ready()) return checkLocal(key, boundedLimit, boundedWindowMs, now());
    try {
      const response = await client.eval(
        WINDOW_SCRIPT,
        1,
        key,
        String(boundedLimit),
        String(boundedWindowMs),
      );
      const allowed = Number(response?.[0]) === 1;
      const remaining = Math.max(0, Number(response?.[1]) || 0);
      const resetMs = Math.max(0, Number(response?.[2]) || 0);
      return Object.freeze({ allowed, limit: boundedLimit, remaining, resetMs });
    } catch (error) {
      report('check', error);
      return checkLocal(key, boundedLimit, boundedWindowMs, now());
    }
  }

  function clearLocal() {
    local.clear();
  }

  return Object.freeze({ enabled: true, check, clearLocal });
}

module.exports = { createRedisRateLimitService, rateLimitHeaders };