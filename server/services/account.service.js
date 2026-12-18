'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');

const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_CACHE_TTL_SECONDS = 300;
const MIN_USERNAME_LENGTH = 2;
const MAX_USERNAME_LENGTH = 64;
const MIN_PASSWORD_LENGTH = 6;
const MAX_PASSWORD_LENGTH = 128;
const SCRYPT_KEY_BYTES = 64;
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 128 * 1024 * 1024;
const SQL_WASM_DIR = path.dirname(require.resolve('sql.js/dist/sql-wasm.wasm'));
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,128}$/;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS auth_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_key TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin', 'user')),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
`;

function accountError(message, code = 'AUTH_ERROR', statusCode = 400) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function registrationClosedError() {
  return accountError('管理员账号已创建，注册已关闭，请直接登录', 'REGISTRATION_CLOSED', 403);
}

function normalizeUsername(value) {
  const username = String(value ?? '').trim().normalize('NFKC');
  if (username.length < MIN_USERNAME_LENGTH || username.length > MAX_USERNAME_LENGTH) {
    throw accountError(`用户名长度需为 ${MIN_USERNAME_LENGTH}-${MAX_USERNAME_LENGTH} 个字符`, 'INVALID_USERNAME', 400);
  }
  if (/[\s\u0000-\u001f\u007f]/u.test(username)) {
    throw accountError('用户名不能包含空白或控制字符', 'INVALID_USERNAME', 400);
  }
  return username;
}

function normalizePassword(value) {
  const password = String(value ?? '');
  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    throw accountError(`密码长度需为 ${MIN_PASSWORD_LENGTH}-${MAX_PASSWORD_LENGTH} 个字符`, 'INVALID_PASSWORD', 400);
  }
  return password;
}

function scryptAsync(password, salt, keylen, options) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT_KEY_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

function parsePasswordHash(value) {
  const parts = String(value || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return null;
  if (N < 2 || N > (1 << 18) || (N & (N - 1)) !== 0 || r < 1 || r > 16 || p < 1 || p > 8) return null;
  let salt;
  let key;
  try {
    salt = Buffer.from(parts[4], 'base64url');
    key = Buffer.from(parts[5], 'base64url');
  } catch {
    return null;
  }
  if (salt.length < 8 || key.length !== SCRYPT_KEY_BYTES) return null;
  return { N, r, p, salt, key };
}

async function verifyPassword(password, encodedHash) {
  const parsed = parsePasswordHash(encodedHash);
  if (!parsed) return false;
  try {
    const supplied = await scryptAsync(String(password), parsed.salt, parsed.key.length, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      maxmem: SCRYPT_MAXMEM,
    });
    return supplied.length === parsed.key.length && crypto.timingSafeEqual(supplied, parsed.key);
  } catch {
    return false;
  }
}

async function dummyPasswordVerify(password) {
  try {
    await scryptAsync(String(password || '').slice(0, MAX_PASSWORD_LENGTH), Buffer.alloc(16), SCRYPT_KEY_BYTES, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAXMEM,
    });
  } catch {}
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token || ''), 'utf8').digest('hex');
}

function publicUser(row = {}) {
  return {
    id: String(row.id || ''),
    username: String(row.username || ''),
    role: row.role === 'admin' ? 'admin' : 'user',
  };
}

function validCachedUser(value) {
  return !!value
    && typeof value === 'object'
    && typeof value.id === 'string' && value.id.length > 0
    && typeof value.username === 'string' && value.username.length > 0
    && (value.role === 'admin' || value.role === 'user');
}

function validCachedSession(value, nowMs = Date.now()) {
  if (!value || typeof value !== 'object') return null;
  const expiresAt = Number(value.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= Number(nowMs)) return null;
  return validCachedUser(value.user) ? publicUser(value.user) : null;
}

function createAccountService(options = {}) {
  const filePath = path.resolve(String(options.filePath || path.join(process.cwd(), 'data', 'chatui.sqlite')));
  const fsImpl = options.fsImpl || fs;
  const initSqlJsImpl = options.initSqlJsImpl || initSqlJs;
  const cache = options.cache || null;
  const errorLog = options.errorLog || null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const parsedTtl = Number(options.sessionTtlMs);
  const sessionTtlMs = Number.isFinite(parsedTtl) && parsedTtl >= 60 * 1000
    ? Math.floor(parsedTtl)
    : DEFAULT_SESSION_TTL_MS;

  let db = null;
  let sessionEpoch = '';
  let initError = null;
  let writeTail = Promise.resolve();

  function report(error, operation) {
    if (!errorLog || typeof errorLog.log !== 'function') return;
    const safeError = new Error('Account service operation failed');
    safeError.code = String(error?.code || 'AUTH_STORAGE_ERROR');
    try { errorLog.log(safeError, { source: 'account-service', operation }); } catch {}
  }

  function queryAll(sql, params = []) {
    if (!db) throw accountError('账户服务暂时不可用，请稍后重试', 'AUTH_DB_UNAVAILABLE', 500);
    const statement = db.prepare(sql);
    const rows = [];
    try {
      statement.bind(params);
      while (statement.step()) rows.push(statement.getAsObject());
    } finally {
      statement.free();
    }
    return rows;
  }

  function queryOne(sql, params = []) {
    return queryAll(sql, params)[0] || null;
  }

  function run(sql, params = []) {
    if (!db) throw accountError('账户服务暂时不可用，请稍后重试', 'AUTH_DB_UNAVAILABLE', 500);
    const statement = db.prepare(sql);
    try {
      statement.run(params);
    } finally {
      statement.free();
    }
  }

  function hasAdminAccount() {
    return !!queryOne("SELECT id FROM users WHERE role = 'admin' LIMIT 1");
  }

  async function persist() {
    if (!db) throw accountError('账户服务暂时不可用，请稍后重试', 'AUTH_DB_UNAVAILABLE', 500);
    const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await fsImpl.promises.mkdir(path.dirname(filePath), { recursive: true });
      await fsImpl.promises.writeFile(tempPath, Buffer.from(db.export()), { mode: 0o600 });
      await fsImpl.promises.rename(tempPath, filePath);
    } catch (error) {
      try { await fsImpl.promises.unlink(tempPath); } catch {}
      report(error, 'persist');
      throw accountError('账户数据保存失败，请检查服务端写入权限', 'AUTH_STORAGE_WRITE_FAILED', 500);
    }
  }

  async function initialize() {
    try {
      const SQL = await initSqlJsImpl({
        locateFile: file => path.join(SQL_WASM_DIR, file),
      });
      let bytes = null;
      try {
        bytes = await fsImpl.promises.readFile(filePath);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      try {
        db = bytes && bytes.length ? new SQL.Database(new Uint8Array(bytes)) : new SQL.Database();
      } catch {
        throw accountError('账户数据库文件无法读取，请检查 data/chatui.sqlite', 'AUTH_DB_CORRUPT', 500);
      }
      db.run('PRAGMA foreign_keys = ON');
      db.exec(SCHEMA_SQL);
      const epochRow = queryOne("SELECT value FROM auth_meta WHERE key = 'session_epoch'");
      if (epochRow && String(epochRow.value || '').length >= 16) {
        sessionEpoch = String(epochRow.value);
      } else {
        sessionEpoch = crypto.randomBytes(16).toString('hex');
        if (epochRow) run("UPDATE auth_meta SET value = ? WHERE key = 'session_epoch'", [sessionEpoch]);
        else run("INSERT INTO auth_meta(key, value) VALUES ('session_epoch', ?)", [sessionEpoch]);
        await persist();
      }
    } catch (error) {
      initError = error;
      if (db) {
        try { db.close(); } catch {}
        db = null;
      }
      report(error, 'initialize');
    }
  }

  let readyPromise = null;

  function ensureInitialized() {
    if (!readyPromise) readyPromise = initialize();
    return readyPromise;
  }

  async function ensureReady() {
    await ensureInitialized();
    if (initError || !db) {
      throw accountError('账户服务暂时不可用，请稍后重试', initError?.code || 'AUTH_DB_UNAVAILABLE', 500);
    }
  }

  function withWrite(task) {
    const next = writeTail.then(task, task);
    writeTail = next.catch(() => {});
    return next;
  }

  function sessionCacheKey(hash) {
    return `chatui:auth:session:${sessionEpoch}:${hash}`;
  }

  async function cacheSession(user, sessionRecord) {
    if (!cache || cache.enabled === false || typeof cache.setJson !== 'function') return;
    try {
      const remainingSeconds = Math.floor((sessionRecord.expiresAt - now()) / 1000);
      const ttl = Math.min(SESSION_CACHE_TTL_SECONDS, remainingSeconds);
      if (ttl <= 0) return;
      await cache.setJson(sessionCacheKey(sessionRecord.tokenHash), {
        user: publicUser(user),
        expiresAt: Number(sessionRecord.expiresAt),
      }, ttl);
    } catch {}
  }

  async function removeCachedSession(tokenHashValue) {
    if (!cache || cache.enabled === false || typeof cache.delete !== 'function') return;
    try { await cache.delete(sessionCacheKey(tokenHashValue)); } catch {}
  }

  function createSessionRecord(user, currentMs) {
    const token = crypto.randomBytes(32).toString('base64url');
    const hash = tokenHash(token);
    const expiresAt = currentMs + sessionTtlMs;
    run('DELETE FROM sessions WHERE expires_at <= ?', [currentMs]);
    run('INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', [
      hash,
      user.id,
      currentMs,
      expiresAt,
    ]);
    return { token, tokenHash: hash, expiresAt };
  }

  async function isSetupRequired() {
    await ensureReady();
    return !hasAdminAccount();
  }

  async function register(input = {}) {
    await ensureReady();
    if (hasAdminAccount()) throw registrationClosedError();
    const username = normalizeUsername(input.username);
    const password = normalizePassword(input.password);
    const usernameKey = username.toLowerCase();
    const passwordHash = await hashPassword(password);

    return withWrite(async () => {
      run('BEGIN IMMEDIATE');
      let user;
      let sessionRecord;
      try {
        if (hasAdminAccount()) throw registrationClosedError();
        if (queryOne('SELECT id FROM users WHERE username_key = ?', [usernameKey])) {
          throw accountError('该用户名已被注册', 'USERNAME_TAKEN', 409);
        }
        const currentMs = now();
        user = {
          id: crypto.randomUUID(),
          username,
          role: 'admin',
          createdAt: currentMs,
        };
        run(
          'INSERT INTO users(id, username, username_key, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          [user.id, user.username, usernameKey, passwordHash, user.role, user.createdAt],
        );
        sessionRecord = createSessionRecord(user, currentMs);
        run('COMMIT');
      } catch (error) {
        try { run('ROLLBACK'); } catch {}
        throw error;
      }
      await persist();
      await cacheSession(user, sessionRecord);
      return {
        user: publicUser(user),
        token: sessionRecord.token,
        expiresAt: sessionRecord.expiresAt,
      };
    });
  }

  async function login(input = {}) {
    await ensureReady();
    const rawUsername = String(input.username ?? '').trim().normalize('NFKC');
    const password = String(input.password ?? '');
    const row = rawUsername
      ? queryOne('SELECT id, username, role, password_hash FROM users WHERE username_key = ?', [rawUsername.toLowerCase()])
      : null;
    if (!row) {
      await dummyPasswordVerify(password);
      throw accountError('用户名或密码错误', 'INVALID_CREDENTIALS', 401);
    }
    const verified = password.length > 0
      && password.length <= MAX_PASSWORD_LENGTH
      && await verifyPassword(password, row.password_hash);
    if (!verified) throw accountError('用户名或密码错误', 'INVALID_CREDENTIALS', 401);

    const user = publicUser(row);
    return withWrite(async () => {
      const currentMs = now();
      const sessionRecord = createSessionRecord(user, currentMs);
      await persist();
      await cacheSession(user, sessionRecord);
      return {
        user,
        token: sessionRecord.token,
        expiresAt: sessionRecord.expiresAt,
      };
    });
  }

  async function session(token) {
    await ensureReady();
    const rawToken = String(token || '');
    if (!SESSION_TOKEN_PATTERN.test(rawToken)) return null;
    const hash = tokenHash(rawToken);
    const cacheKey = sessionCacheKey(hash);
    if (cache && cache.enabled !== false && typeof cache.getJson === 'function') {
      let cached = null;
      try { cached = await cache.getJson(cacheKey); } catch {}
      const cachedUser = validCachedSession(cached, now());
      if (cachedUser) return cachedUser;
      if (cached !== null && cached !== undefined && typeof cache.delete === 'function') {
        try { await cache.delete(cacheKey); } catch {}
      }
    }
    const row = queryOne(
      'SELECT u.id, u.username, u.role, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?',
      [hash, now()],
    );
    if (!row) return null;
    const user = publicUser(row);
    await cacheSession(user, { tokenHash: hash, expiresAt: Number(row.expires_at) });
    return user;
  }

  async function logout(token) {
    await ensureReady();
    const rawToken = String(token || '');
    if (!SESSION_TOKEN_PATTERN.test(rawToken)) return false;
    const hash = tokenHash(rawToken);
    await withWrite(async () => {
      run('DELETE FROM sessions WHERE token_hash = ?', [hash]);
      await persist();
    });
    await removeCachedSession(hash);
    return true;
  }

  async function getSessionInfo(token) {
    const user = await session(token);
    const setupRequired = await isSetupRequired();
    return user
      ? { authenticated: true, user, setupRequired }
      : { authenticated: false, user: null, setupRequired };
  }

  async function close() {
    await writeTail.catch(() => {});
    if (readyPromise) await readyPromise.catch(() => {});
    if (!db) return;
    try { await persist(); } catch {}
    try { db.close(); } catch {}
    db = null;
  }

  return Object.freeze({
    filePath,
    register,
    login,
    logout,
    session,
    getSessionInfo,
    isSetupRequired,
    close,
  });
}

module.exports = {
  DEFAULT_SESSION_TTL_MS,
  MAX_PASSWORD_LENGTH,
  MAX_USERNAME_LENGTH,
  MIN_PASSWORD_LENGTH,
  MIN_USERNAME_LENGTH,
  SESSION_CACHE_TTL_SECONDS,
  createAccountService,
  hashPassword,
  normalizeUsername,
  normalizePassword,
  verifyPassword,
};