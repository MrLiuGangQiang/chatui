'use strict';

function parseStreamId(value) {
  const [time, sequence] = String(value || '0-0').split('-');
  return [Number(time) || 0, Number(sequence) || 0];
}

function compareStreamIds(left, right) {
  const [leftTime, leftSequence] = parseStreamId(left);
  const [rightTime, rightSequence] = parseStreamId(right);
  if (leftTime !== rightTime) return leftTime - rightTime;
  return leftSequence - rightSequence;
}

function serializeStreamEntry(entry) {
  return [entry.id, ['payload', JSON.stringify(entry.payload)]];
}

function isCommandStream(stream) {
  return String(stream || '').endsWith(':commands:v1');
}

function makeRedisJobStateFake() {
  const strings = new Map();
  const ttls = new Map();
  const events = [];
  const streams = new Map();
  const xdelCalls = [];
  const xreadCalls = [];
  const xrevrangeCalls = [];
  let nextStreamId = 0;

  function put(key, value, ttl) {
    strings.set(key, String(value));
    if (ttl !== undefined && ttl !== null) ttls.set(key, Number(ttl));
    else ttls.delete(key);
  }

  function remove(key) {
    ttls.delete(key);
    return strings.delete(key);
  }

  function entriesFor(stream) {
    return streams.get(String(stream || '')) || [];
  }

  function appendEntry(stream, payload) {
    const name = String(stream || '');
    nextStreamId += 1;
    const entry = { id: `${nextStreamId}-0`, payload: JSON.parse(JSON.stringify(payload)) };
    if (!streams.has(name)) streams.set(name, []);
    streams.get(name).push(entry);
    if (!isCommandStream(name)) events.push(entry.payload);
    return entry;
  }

  return {
    status: 'ready',
    strings,
    ttls,
    events,
    streams,
    xdelCalls,
    xreadCalls,
    xrevrangeCalls,
    async set(key, value, mode, ttl) {
      if (mode === 'PX') put(key, value, ttl);
      else if (mode === 'NX' && strings.has(key)) return null;
      else put(key, value, undefined);
      return 'OK';
    },
    async get(key) { return strings.get(key) || null; },
    async del(key) { return remove(key) ? 1 : 0; },
    async xadd(stream, _maxLenMode, _maxLen, _star, _trimMarker, field, value) {
      if (field !== 'payload') throw new Error('unexpected xadd field');
      return appendEntry(stream, JSON.parse(value)).id;
    },
    async xdel(stream, ...ids) {
      const name = String(stream || '');
      const removeIds = new Set(ids.map(String));
      xdelCalls.push({ stream: name, ids: [...removeIds] });
      const entries = streams.get(name);
      if (!entries) return 0;
      const kept = entries.filter(entry => !removeIds.has(entry.id));
      const removed = entries.length - kept.length;
      if (kept.length) streams.set(name, kept);
      else streams.delete(name);
      return removed;
    },
    async xrevrange(stream, end, start, ...args) {
      const name = String(stream || '');
      xrevrangeCalls.push({ stream: name, end: String(end), start: String(start), args: args.map(String) });
      const entries = [...entriesFor(name)].reverse();
      const countIndex = args.findIndex(value => String(value).toUpperCase() === 'COUNT');
      const count = countIndex >= 0 ? Math.max(0, Number(args[countIndex + 1]) || 0) : entries.length;
      return entries.slice(0, count).map(serializeStreamEntry);
    },
    async xread(...args) {
      xreadCalls.push(args.map(value => String(value)));
      const streamsIndex = args.findIndex(value => String(value).toUpperCase() === 'STREAMS');
      if (streamsIndex < 0) return null;
      const tail = args.slice(streamsIndex + 1).map(String);
      if (tail.length % 2 !== 0) throw new Error('unexpected xread streams arguments');
      const half = tail.length / 2;
      const keys = tail.slice(0, half);
      const cursors = tail.slice(half);
      const countIndex = args.findIndex(value => String(value).toUpperCase() === 'COUNT');
      const count = countIndex >= 0 ? Math.max(1, Number(args[countIndex + 1]) || 100) : 100;
      const response = [];
      for (let index = 0; index < keys.length; index += 1) {
        const key = keys[index];
        const cursor = cursors[index];
        if (cursor === '$') continue;
        const entries = entriesFor(key)
          .filter(entry => compareStreamIds(entry.id, cursor) > 0)
          .slice(0, count);
        if (entries.length) response.push([key, entries.map(serializeStreamEntry)]);
      }
      if (response.length) return response;
      await new Promise(resolve => setTimeout(resolve, 5));
      return null;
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
