
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MIN_SECRET_BYTES = 32;
const GENERATED_SECRET_BYTES = 48;

function principalSecretError(message, code, cause = null) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = 500;
  if (cause) error.cause = cause;
  return error;
}

function normalizePersistedSecret(value) {
  const secret = String(value ?? '').trim();
  if (Buffer.byteLength(secret, 'utf8') < MIN_SECRET_BYTES) {
    throw principalSecretError(
      `Principal secret file must contain at least ${MIN_SECRET_BYTES} bytes`,
      'PRINCIPAL_SECRET_FILE_INVALID',
    );
  }
  return secret;
}

function readExistingSecret(filePath, fsImpl) {
  return normalizePersistedSecret(fsImpl.readFileSync(filePath, 'utf8'));
}

function writeSecretAtomically(filePath, secret, fsImpl) {
  const directory = path.dirname(filePath);
  fsImpl.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fsImpl.writeFileSync(temporaryPath, `${secret}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    const copyMode = fsImpl.constants?.COPYFILE_EXCL || 1;
    fsImpl.copyFileSync(temporaryPath, filePath, copyMode);
    try { fsImpl.chmodSync(filePath, 0o600); } catch {}
  } catch (error) {
    // Another process may have created the file after our initial read. Reuse
    // that file instead of replacing a valid installation identity.
    if (error?.code === 'EEXIST' || error?.code === 'EPERM' || error?.code === 'EACCES') {
      try {
        return readExistingSecret(filePath, fsImpl);
      } catch {}
    }
    throw principalSecretError(
      'Unable to persist the ChatUI principal secret',
      'PRINCIPAL_SECRET_FILE_UNAVAILABLE',
      error,
    );
  } finally {
    try { fsImpl.unlinkSync(temporaryPath); } catch {}
  }
  return secret;
}

function readOrCreatePrincipalSecret(filePath, { fsImpl = fs, randomBytes = crypto.randomBytes } = {}) {
  const normalizedPath = String(filePath || '').trim();
  if (!normalizedPath) {
    throw principalSecretError('Principal secret file path is required', 'PRINCIPAL_SECRET_FILE_PATH_REQUIRED');
  }
  const resolvedPath = path.resolve(normalizedPath);
  try {
    return readExistingSecret(resolvedPath, fsImpl);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  const generated = Buffer.from(randomBytes(GENERATED_SECRET_BYTES)).toString('base64url');
  return writeSecretAtomically(resolvedPath, generated, fsImpl);
}

module.exports = {
  GENERATED_SECRET_BYTES,
  MIN_SECRET_BYTES,
  normalizePersistedSecret,
  readOrCreatePrincipalSecret,
};
