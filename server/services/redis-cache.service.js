'use strict';

const Redis = require('ioredis');

function disabledCacheService() {
  return Object.freeze({
    enabled: false,
    async getJson() { return null; },
    async setJson() { return false; },
    async delete() { return false; },
    async close() {},
  });
}

function createRedisCacheService({ url = '', errorLog = null, clientFactory = null } = {}) {
  const normalizedUrl = String(url || '').trim();
  if (!normalizedUrl) return disabledCacheService();

  const factory = typeof clientFactory === 'function'
    ? clientFactory
    : (target, options) => new Redis(target, options);
  const client = factory(normalizedUrl, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 3000,
    retryStrategy: times => Math.min(1000 * Math.max(1, Number(times) || 1), 15000),
  });

  let closed = false;
  function report(operation, error) {
    if (!errorLog || typeof errorLog.log !== 'function') return;
    const safeError = new Error('Redis cache operation failed');
    safeError.code = String(error?.code || 'REDIS_CACHE_ERROR');
    try { errorLog.log(safeError, { source: 'redis-cache', operation }); } catch {}
  }

  if (client && typeof client.on === 'function') {
    client.on('error', error => report('connection', error));
  }
  if (client && typeof client.connect === 'function') {
    Promise.resolve().then(() => client.connect()).catch(error => report('connect', error));
  }

  function isReady() {
    return !closed && client && (client.status === undefined || client.status === 'ready');
  }

  async function getJson(key) {
    if (!isReady() || !key) return null;
    try {
      const raw = await client.get(String(key));
      if (!raw) return null;
      return JSON.parse(String(raw));
    } catch (error) {
      report('get', error);
      return null;
    }
  }

  async function setJson(key, value, ttlSeconds) {
    if (!isReady() || !key) return false;
    const ttl = Math.floor(Number(ttlSeconds));
    if (!Number.isFinite(ttl) || ttl <= 0) return false;
    try {
      await client.set(String(key), JSON.stringify(value), 'EX', ttl);
      return true;
    } catch (error) {
      report('set', error);
      return false;
    }
  }

  async function del(key) {
    if (!isReady() || !key) return false;
    try {
      await client.del(String(key));
      return true;
    } catch (error) {
      report('del', error);
      return false;
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    if (!client) return;
    try {
      if (typeof client.disconnect === 'function') client.disconnect();
      else if (typeof client.quit === 'function') await client.quit();
    } catch {}
  }

  return Object.freeze({
    enabled: true,
    getJson,
    setJson,
    delete: del,
    close,
  });
}

module.exports = { createRedisCacheService };