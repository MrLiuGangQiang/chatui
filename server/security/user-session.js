'use strict';

const { normalizeCookieSecureMode, shouldUseSecureCookie } = require('./request-principal');

const AUTH_SESSION_COOKIE_NAME = 'chatui_session';
const DEFAULT_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,128}$/;

function requestHeader(req, name) {
  const headers = req?.headers || {};
  const direct = headers[String(name).toLowerCase()];
  if (direct !== undefined) return Array.isArray(direct) ? direct.join('; ') : String(direct);
  const key = Object.keys(headers).find(item => String(item).toLowerCase() === String(name).toLowerCase());
  const value = key ? headers[key] : '';
  return Array.isArray(value) ? value.join('; ') : String(value || '');
}

function cookieValues(header, name) {
  const values = [];
  for (const part of String(header || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 1) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    values.push(part.slice(separator + 1).trim());
  }
  return values;
}

function readSessionToken(req) {
  const values = cookieValues(requestHeader(req, 'cookie'), AUTH_SESSION_COOKIE_NAME)
    .map(value => {
      try { return decodeURIComponent(value); } catch { return value; }
    })
    .filter(value => SESSION_TOKEN_PATTERN.test(value));
  return values.length ? values[values.length - 1] : '';
}

function secureCookieEnabled(req, options = {}) {
  const mode = normalizeCookieSecureMode(
    options.secureMode
      ?? process.env.CHATUI_SESSION_COOKIE_SECURE
      ?? process.env.CHATUI_PRINCIPAL_COOKIE_SECURE
      ?? 'auto',
  );
  const trustProxy = options.trustProxy === undefined
    ? process.env.CHATUI_TRUST_PROXY === '1'
    : options.trustProxy === true;
  return shouldUseSecureCookie(req, mode, trustProxy);
}

function serializeSessionCookie(token, req, options = {}) {
  const maxAgeSeconds = Math.max(1, Math.floor(Number(options.maxAgeSeconds) || DEFAULT_SESSION_MAX_AGE_SECONDS));
  return [
    `${AUTH_SESSION_COOKIE_NAME}=${encodeURIComponent(String(token || ''))}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSeconds}`,
    ...(secureCookieEnabled(req, options) ? ['Secure'] : []),
  ].join('; ');
}

function serializeClearedSessionCookie(req, options = {}) {
  return [
    `${AUTH_SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    ...(secureCookieEnabled(req, options) ? ['Secure'] : []),
  ].join('; ');
}

function isJsonRequest(req) {
  return /^application\/json(?:\s*;|$)/i.test(requestHeader(req, 'content-type').trim());
}

module.exports = {
  AUTH_SESSION_COOKIE_NAME,
  DEFAULT_SESSION_MAX_AGE_SECONDS,
  SESSION_TOKEN_PATTERN,
  readSessionToken,
  serializeSessionCookie,
  serializeClearedSessionCookie,
  isJsonRequest,
};