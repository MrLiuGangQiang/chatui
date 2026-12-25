'use strict';

function makeRedisJobStateFake() {
  const strings = new Map();
  const ttls = new Map();
  const events = [];

  function put(key, value, ttl) {
    strings.set(key, String(value));
    if (ttl !== undefined && ttl !== null) ttls.set(key, Number(ttl));
    else ttls.delete(key);
  }

  function remove(key) {
    ttls.delete(key);
    return strings.delete(key);
  }

  return {
    status: 'ready',
    strings,
    ttls,
    events,
    async set(key, value, mode, ttl) {
      if (mode === 'PX') put(key, value, ttl);
      else if (mode === 'NX' && strings.has(key)) return null;
      else put(key, value, undefined);
      return 'OK';
    },
    async get(key) { return strings.get(key) || null; },
    async del(key) { return remove(key) ? 1 : 0; },
    async xadd(_stream, _maxLenMode, _maxLen, _star, _trimMarker, field, value) {
      if (field !== 'payload') throw new Error('unexpected xadd field');
      events.push(JSON.parse(value));
      return `${events.length}-0`;
    },
    async eval(script, numKeys, ...args) {
      const keys = args.slice(0, numKeys).map(String);
      const argv = args.slice(numKeys).map(String);
      const [leaseKey, snapshotKey] = keys;
      const owner = strings.get(leaseKey) || '';
      if (String(script).includes('JOB_SAVE_RUNNING')) {
        const [instanceId, leaseMs, raw, snapshotTtl] = argv;
        if (owner) {
          if (owner !== instanceId) return 0;
        } else if (strings.has(snapshotKey)) {
          return 0;
        }
        put(leaseKey, instanceId, leaseMs);
        put(snapshotKey, raw, snapshotTtl);
        return 1;
      }
      if (String(script).includes('JOB_SAVE_TERMINAL')) {
        const [instanceId, snapshotTtl, raw] = argv;
        if (owner && owner !== instanceId) return 0;
        if (!owner && strings.has(snapshotKey)) {
          let existing = null;
          try { existing = JSON.parse(strings.get(snapshotKey)); } catch {}
          if (!existing || existing.status === 'running' || existing.runnerInstanceId !== instanceId) return 0;
        }
        put(snapshotKey, raw, snapshotTtl);
        if (owner) remove(leaseKey);
        return 1;
      }
      if (String(script).includes('JOB_MARK_INTERRUPTED')) {
        const [expectedRaw, interruptedRaw, snapshotTtl] = argv;
        if (strings.has(leaseKey)) return 0;
        if (strings.get(snapshotKey) !== expectedRaw) return 0;
        put(snapshotKey, interruptedRaw, snapshotTtl);
        return 1;
      }
      if (String(script).includes('JOB_REMOVE')) {
        const [instanceId] = argv;
        if (owner && owner !== instanceId) return 0;
        remove(snapshotKey);
        if (owner === instanceId) remove(leaseKey);
        return 1;
      }
      throw new Error('unexpected redis job-state script');
    },
  };
}

module.exports = { makeRedisJobStateFake };
