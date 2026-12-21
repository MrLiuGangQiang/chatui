'use strict';

const crypto = require('crypto');
const {
  createIdempotencyTable,
  IDEMPOTENCY_PENDING_TTL_MS,
  IDEMPOTENCY_TTL_MS,
  MAX_IDEMPOTENCY_ENTRIES,
} = require('../validators/idempotency.validator');

// Pending reservations expire quickly so a process crash between claim and job
// creation cannot block the same submission for the full idempotency window.
const CLAIM_SCRIPT = `
local keyValue = redis.call('GET', KEYS[1])
if keyValue then
  local current = cjson.decode(keyValue)
  if current.fingerprint ~= ARGV[2] then
    return {'conflict', keyValue, 'key'}
  end
  return {'consumed', keyValue, 'key'}
end
local fingerprintValue = redis.call('GET', KEYS[2])
if fingerprintValue then
  return {'consumed', fingerprintValue, 'content'}
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[3])
redis.call('SET', KEYS[2], ARGV[1], 'PX', ARGV[3])
return {'new', ARGV[1]}
`;

const CONSUME_SCRIPT = `
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[3])
redis.call('SET', KEYS[2], ARGV[1], 'PX', ARGV[3])
return 1
`;

const RELEASE_SCRIPT = `
local removed = 0
local function release(raw)
  if not raw then return false end
  local ok, record = pcall(cjson.decode, raw)
  if not ok then return true end
  if tostring(record.fingerprint or '') ~= ARGV[1] then return false end
  if ARGV[2] ~= '' and tostring(record.result or '') ~= ARGV[2] then return false end
  return true
end
if release(redis.call('GET', KEYS[1])) then
  removed = removed + redis.call('DEL', KEYS[1])
end
if release(redis.call('GET', KEYS[2])) then
  removed = removed + redis.call('DEL', KEYS[2])
end
return removed
`;

function digest(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function recordResult(raw) {
  try {
    const value = JSON.parse(String(raw || ''));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function createRedisIdempotencyService({
  client = null,
  errorLog = null,
  ttlMs = IDEMPOTENCY_TTL_MS,
  pendingTtlMs = IDEMPOTENCY_PENDING_TTL_MS,
  maxEntries = MAX_IDEMPOTENCY_ENTRIES,
  now = () => Date.now(),
  keyPrefix = 'chatui:idempotency:v1',
} = {}) {
  const fallback = createIdempotencyTable({ ttlMs, pendingTtlMs, maxEntries });
  const ttl = Math.max(1, Math.floor(Number(ttlMs) || IDEMPOTENCY_TTL_MS));
  const pendingTtl = Math.max(1, Math.floor(Number(pendingTtlMs) || IDEMPOTENCY_PENDING_TTL_MS));

  function report(operation, error) {
    if (!errorLog || typeof errorLog.log !== 'function') return;
    const safeError = new Error('Redis idempotency operation failed');
    safeError.code = String(error?.code || 'REDIS_IDEMPOTENCY_ERROR');
    try { errorLog.log(safeError, { source: 'redis-idempotency', operation }); } catch {}
  }

  function ready() {
    return !!client && (client.status === undefined || client.status === 'ready');
  }

  function scopedKeys({ key = '', fingerprint = '', scope = '' } = {}) {
    const scopeHash = digest(scope).slice(0, 24);
    return {
      keyKey: `${keyPrefix}:key:${scopeHash}:${digest(key)}`,
      fingerprintKey: `${keyPrefix}:fingerprint:${scopeHash}:${digest(fingerprint)}`,
    };
  }

  function buildRecord({ state, key = '', fingerprint = '', scope = '', result = null, at = now() } = {}) {
    return JSON.stringify({
      version: 1,
      state,
      keyHash: digest(key),
      scopeHash: digest(scope).slice(0, 24),
      fingerprint,
      result,
      at,
    });
  }

  function decodedStatus(status, raw, matchedBy = '') {
    const record = recordResult(raw);
    return Object.freeze({
      status: String(status || 'new'),
      result: record?.result,
      matchedBy: matchedBy || (String(status) === 'conflict' ? 'key' : undefined),
    });
  }

  async function claim({ key = '', fingerprint = '', scope = '', result = null } = {}) {
    if (!ready()) return fallback.claim({ key, fingerprint, scope, result });
    const { keyKey, fingerprintKey } = scopedKeys({ key, fingerprint, scope });
    const raw = buildRecord({ state: 'pending', key, fingerprint, scope, result });
    try {
      const response = await client.eval(
        CLAIM_SCRIPT,
        2,
        keyKey,
        fingerprintKey,
        raw,
        String(fingerprint || ''),
        String(pendingTtl),
      );
      const status = String(Array.isArray(response) ? response[0] : response || 'new');
      if (status === 'new') return Object.freeze({ status: 'new' });
      return decodedStatus(status, Array.isArray(response) ? response[1] : raw, Array.isArray(response) ? response[2] : '');
    } catch (error) {
      report('claim', error);
      return fallback.claim({ key, fingerprint, scope, result });
    }
  }

  async function consume({ key = '', fingerprint = '', scope = '', result = null } = {}) {
    if (!ready()) return fallback.consume({ key, fingerprint, scope, result });
    const { keyKey, fingerprintKey } = scopedKeys({ key, fingerprint, scope });
    const raw = buildRecord({ state: 'consumed', key, fingerprint, scope, result });
    try {
      return Number(await client.eval(
        CONSUME_SCRIPT,
        2,
        keyKey,
        fingerprintKey,
        raw,
        String(fingerprint || ''),
        String(ttl),
      )) > 0;
    } catch (error) {
      report('consume', error);
      return fallback.consume({ key, fingerprint, scope, result });
    }
  }

  async function check({ key = '', fingerprint = '', scope = '' } = {}) {
    if (!ready()) return fallback.check({ key, fingerprint, scope });
    const { keyKey, fingerprintKey } = scopedKeys({ key, fingerprint, scope });
    try {
      const values = await client.mget(keyKey, fingerprintKey);
      const keyRecord = recordResult(values?.[0]);
      if (keyRecord) {
        if (fingerprint && keyRecord.fingerprint !== String(fingerprint)) {
          return Object.freeze({ status: 'conflict', result: keyRecord.result, matchedBy: 'key' });
        }
        return Object.freeze({ status: 'consumed', result: keyRecord.result, matchedBy: 'key' });
      }
      const fingerprintRecord = recordResult(values?.[1]);
      if (fingerprintRecord) {
        return Object.freeze({ status: 'consumed', result: fingerprintRecord.result, matchedBy: 'content' });
      }
      return Object.freeze({ status: 'new' });
    } catch (error) {
      report('check', error);
      return fallback.check({ key, fingerprint, scope });
    }
  }

  async function release({ key = '', fingerprint = '', scope = '', result = undefined } = {}) {
    if (!ready()) return fallback.release({ key, fingerprint, scope, result });
    const { keyKey, fingerprintKey } = scopedKeys({ key, fingerprint, scope });
    try {
      const expectedResult = result === undefined || result === null ? '' : String(result);
      return Number(await client.eval(
        RELEASE_SCRIPT,
        2,
        keyKey,
        fingerprintKey,
        String(fingerprint || ''),
        expectedResult,
      )) > 0;
    } catch (error) {
      report('release', error);
      return fallback.release({ key, fingerprint, scope, result });
    }
  }

  return Object.freeze({
    enabled: true,
    claim,
    check,
    consume,
    release,
    size: fallback.size,
  });
}

module.exports = { createRedisIdempotencyService };