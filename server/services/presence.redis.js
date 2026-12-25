'use strict';

// Redis-backed presence for multi-instance deployments.
//
// The global online set lives in a Redis sorted set keyed by the principal
// owner key (one slot per browser/device, not per tab): score is the last-seen
// timestamp. Each local SSE connection also owns a unique slot in a per-owner
// hash, so one instance can release only its own connection without deleting a
// principal that is still active on another instance. Stale slots expire with
// the same TTL as the global member and are pruned atomically on leave/sweep.

const {
  normalizePresenceClientId,
  presenceIdentity,
  presenceSessionKey,
  PRESENCE_TTL_MS,
} = require('./presence.service');

const DEFAULT_REDIS_KEY = 'chatui:presence:clients';
const DEFAULT_REDIS_CHANNEL = 'chatui:presence:events';

const JOIN_SCRIPT = `
-- PRESENCE_JOIN
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[3])
if ARGV[5] ~= '' then redis.call('HDEL', KEYS[2], ARGV[5]) end
redis.call('HSET', KEYS[2], ARGV[4], ARGV[1])
redis.call('PEXPIRE', KEYS[2], ARGV[2])
return 1
`;

const TOUCH_LOCAL_SCRIPT = `
-- PRESENCE_TOUCH_LOCAL
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[3])
redis.call('HSET', KEYS[2], ARGV[4], ARGV[1])
redis.call('PEXPIRE', KEYS[2], ARGV[2])
return 1
`;

const TOUCH_REMOTE_SCRIPT = `
-- PRESENCE_TOUCH_REMOTE
return redis.call('ZADD', KEYS[1], 'XX', ARGV[1], ARGV[2])
`;

const LEAVE_SCRIPT = `
-- PRESENCE_LEAVE
redis.call('HDEL', KEYS[2], ARGV[5])
local entries = redis.call('HGETALL', KEYS[2])
local fresh = 0
for index = 1, #entries, 2 do
  local slot = entries[index]
  local lastSeen = tonumber(entries[index + 1]) or 0
  if lastSeen <= tonumber(ARGV[3]) then
    redis.call('HDEL', KEYS[2], slot)
  else
    fresh = fresh + 1
  end
end
if fresh == 0 then
  redis.call('DEL', KEYS[2])
  redis.call('ZREM', KEYS[1], ARGV[4])
  return 0
end
redis.call('PEXPIRE', KEYS[2], ARGV[2])
return 1
`;

let presenceInstanceCounter = 0;
function makePresenceInstanceId() {
  const pid = typeof process !== 'undefined' && process.pid ? process.pid : 0;
  presenceInstanceCounter += 1;
  return String(pid) + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10) + '-' + presenceInstanceCounter;
}

function framePresence(payload) {
  return `event: presence\ndata: ${JSON.stringify(payload)}\n\n`;
}

function broadcastToLocal(sessions, payload) {
  const frame = framePresence(payload);
  let delivered = 0;
  for (const [sessionKey, session] of sessions) {
    if (!session?.res) {
      sessions.delete(sessionKey);
      continue;
    }
    try {
      session.res.write(frame);
      session.res.flushHeaders?.();
      delivered += 1;
    } catch {
      sessions.delete(sessionKey);
      try { session.res.end(); } catch {}
    }
  }
  return delivered;
}

function createRedisPresenceService({
  redis,
  subscriber = redis,
  ttlMs = PRESENCE_TTL_MS,
  now = Date.now,
  key = DEFAULT_REDIS_KEY,
  channel = DEFAULT_REDIS_CHANNEL,
  instanceId = makePresenceInstanceId(),
} = {}) {
  if (!redis) throw new TypeError('createRedisPresenceService requires a redis client');
  const local = new Map(); // sessionKey -> { res, clientId, identity, lastSeen, slotId }
  const boundedTtlMs = Math.max(1, Number(ttlMs) || PRESENCE_TTL_MS);
  const slotTtlMs = Math.max(1000, boundedTtlMs * 2);
  let slotSequence = 0;

  function normalizeClientId(value) {
    return normalizePresenceClientId(value);
  }

  function slotKeyFor(member) {
    return `${key}:slots:${member}`;
  }

  function nextSlotId() {
    slotSequence += 1;
    return `${instanceId}:${slotSequence}`;
  }

  function findLocalSession(clientId, res = null, principalKey = null) {
    const id = normalizeClientId(clientId);
    if (!id) return null;
    if (principalKey !== null && principalKey !== undefined) {
      const sessionKey = presenceSessionKey(id, principalKey);
      const session = local.get(sessionKey);
      if (!session || (res && session.res !== res)) return null;
      return { sessionKey, session };
    }
    if (res) {
      for (const [sessionKey, session] of local) {
        if (session.clientId === id && session.res === res) return { sessionKey, session };
      }
      return null;
    }
    const matches = [...local].filter(([, session]) => session.clientId === id);
    return matches.length === 1 ? { sessionKey: matches[0][0], session: matches[0][1] } : null;
  }

  async function count() {
    const value = Number(await redis.zcard(key));
    return Number.isFinite(value) ? value : 0;
  }

  async function snapshot() {
    return { count: await count(), timestamp: now() };
  }

  async function publishCount() {
    let payload;
    try {
      payload = await snapshot();
    } catch {
      return;
    }
    try {
      await redis.publish(channel, JSON.stringify({ ...payload, instanceId }));
    } catch {}
    // Local SSE subscribers must not wait for their own pub/sub message, and
    // self-published messages are filtered out by the subscriber below.
    broadcast(payload);
  }

  function broadcast(payload) {
    return broadcastToLocal(local, payload);
  }

  async function join(clientId, res, principalKey) {
    const id = normalizeClientId(clientId);
    if (!id || !res) return null;
    const member = presenceIdentity(id, principalKey);
    const sessionKey = presenceSessionKey(id, principalKey);
    if (!member || !sessionKey) return null;
    const existing = local.get(sessionKey);
    const previousSlotId = existing?.slotId || '';
    if (existing) {
      local.delete(sessionKey);
      try { existing.res?.end(); } catch {}
    }
    const slotId = nextSlotId();
    const lastSeen = now();
    local.set(sessionKey, { res, clientId: id, identity: member, lastSeen, slotId });
    const previous = await count();
    try {
      await redis.eval(
        JOIN_SCRIPT,
        2,
        key,
        slotKeyFor(member),
        String(lastSeen),
        String(slotTtlMs),
        member,
        slotId,
        previousSlotId,
      );
    } catch (error) {
      local.delete(sessionKey);
      throw error;
    }
    const current = await count();
    if (current !== previous) await publishCount();
    return { joined: !existing, count: current };
  }

  async function touch(clientId, principalKey, res = null) {
    const id = normalizeClientId(clientId);
    if (!id) return false;
    const member = presenceIdentity(id, principalKey);
    const sessionKey = presenceSessionKey(id, principalKey);
    if (!member || !sessionKey) return false;
    const nowMs = now();
    const session = local.get(sessionKey);
    if (res) {
      if (!session || session.res !== res) return false;
      session.lastSeen = nowMs;
      return Number(await redis.eval(
        TOUCH_LOCAL_SCRIPT,
        2,
        key,
        slotKeyFor(member),
        String(nowMs),
        String(slotTtlMs),
        member,
        session.slotId,
      )) > 0;
    }
    if (session) {
      session.lastSeen = nowMs;
      return Number(await redis.eval(
        TOUCH_LOCAL_SCRIPT,
        2,
        key,
        slotKeyFor(member),
        String(nowMs),
        String(slotTtlMs),
        member,
        session.slotId,
      )) > 0;
    }
    // A heartbeat may arrive on another instance. ZADD XX only refreshes an
    // already-online owner and can never create a phantom presence slot.
    return Number(await redis.eval(
      TOUCH_REMOTE_SCRIPT,
      1,
      key,
      String(nowMs),
      member,
    )) > 0;
  }

  async function leave(clientId, res = null, principalKey = null) {
    const found = findLocalSession(clientId, res, principalKey);
    if (!found) return false;
    local.delete(found.sessionKey);
    const session = found.session;
    const previous = await count();
    const nowMs = now();
    try {
      await redis.eval(
        LEAVE_SCRIPT,
        2,
        key,
        slotKeyFor(session.identity),
        String(nowMs),
        String(slotTtlMs),
        String(nowMs - boundedTtlMs),
        session.identity,
        session.slotId,
      );
    } catch {}
    const current = await count();
    if (current !== previous) await publishCount();
    return true;
  }

  async function sweep(nowMs = now()) {
    const cutoff = nowMs - boundedTtlMs;
    const previous = await count();
    let removed = 0;
    try {
      removed = Number(await redis.zremrangebyscore(key, '-inf', cutoff)) || 0;
    } catch {}
    for (const [sessionKey, session] of [...local]) {
      if (!session || nowMs - Number(session.lastSeen || 0) <= boundedTtlMs) continue;
      local.delete(sessionKey);
      try {
        await redis.eval(
          LEAVE_SCRIPT,
          2,
          key,
          slotKeyFor(session.identity),
          String(nowMs),
          String(slotTtlMs),
          String(cutoff),
          session.identity,
          session.slotId,
        );
      } catch {}
      try { session.res?.end(); } catch {}
    }
    const current = await count();
    if (current !== previous) await publishCount();
    return removed;
  }

  async function closeAll() {
    const sessions = [...local.values()];
    const closed = local.size;
    local.clear();
    const previous = await count();
    const nowMs = now();
    const cutoff = nowMs - boundedTtlMs;
    for (const session of sessions) {
      try { session?.res?.end(); } catch {}
      try {
        await redis.eval(
          LEAVE_SCRIPT,
          2,
          key,
          slotKeyFor(session.identity),
          String(nowMs),
          String(slotTtlMs),
          String(cutoff),
          session.identity,
          session.slotId,
        );
      } catch {}
    }
    const current = await count();
    if (current !== previous) await publishCount();
    return closed;
  }

  async function start() {
    const onMessage = (receivedChannel, message) => {
      if (receivedChannel !== channel) return;
      try {
        const payload = JSON.parse(message);
        if (payload?.instanceId === instanceId) return;
        const value = Number(payload?.count);
        if (Number.isFinite(value)) {
          broadcast({ count: value, timestamp: Number(payload?.timestamp) || now() });
        }
      } catch {}
    };
    subscriber.on('message', onMessage);
    await subscriber.subscribe(channel);
    return async function stop() {
      subscriber.off('message', onMessage);
      try { await subscriber.unsubscribe(channel); } catch {}
    };
  }

  return { count, snapshot, normalizeClientId, join, touch, leave, sweep, closeAll, broadcast, start };
}

module.exports = { createRedisPresenceService };
