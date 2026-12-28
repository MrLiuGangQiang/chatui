'use strict';

const { Agent, ProxyAgent, getGlobalDispatcher } = require('undici');
const { safeLog } = require('../logging/safe-log');
const { assertResolvedUpstreamUrl, createPublicLookup, privateUpstreamAllowed } = require('../security/url-policy');

const SAFE_CROSS_ORIGIN_HEADER_NAMES = new Set(['accept', 'accept-encoding', 'accept-language', 'cache-control', 'range', 'user-agent']);
const PUBLIC_UPSTREAM_DISPATCHER = new Agent({ connect: { lookup: createPublicLookup({ allowPrivate: false }) } });
let proxyDispatcher = null;
let proxyDispatcherUrl = '';

function configuredUpstreamProxyUrl() {
  return String(
    process.env.CHATUI_UPSTREAM_PROXY ||
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy || ''
  ).trim();
}

function upstreamDispatcher({ allowPrivate = false } = {}) {
  // Private upstreams are opt-in and use the direct connection path. Returning
  // no dispatcher prevents a future caller from accidentally installing the
  // public-only DNS guard after the URL policy explicitly allowed private hosts.
  if (allowPrivate) return null;
  const proxyUrl = configuredUpstreamProxyUrl();
  if (!proxyUrl) return PUBLIC_UPSTREAM_DISPATCHER;
  if (proxyDispatcher && proxyDispatcherUrl === proxyUrl) return proxyDispatcher;
  try {
    const parsed = new URL(proxyUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('only HTTP(S) proxy URLs are supported');
    proxyDispatcher = new ProxyAgent({ uri: parsed.toString() });
    proxyDispatcherUrl = proxyUrl;
    safeLog('[upstream-proxy] enabled', { protocol: parsed.protocol, host: parsed.host }, { always: true });
    return proxyDispatcher;
  } catch (err) {
    safeLog('[upstream-proxy] ignored invalid configuration', { message: err?.message || String(err) }, { always: true });
    return PUBLIC_UPSTREAM_DISPATCHER;
  }
}

function headerEntries(headers = {}) {
  if (headers && typeof headers.entries === 'function') return [...headers.entries()];
  return Object.entries(headers || {});
}

function safeCrossOriginHeaders(headers = {}) {
  const result = {};
  for (const [name, value] of headerEntries(headers)) {
    if (!SAFE_CROSS_ORIGIN_HEADER_NAMES.has(String(name).toLowerCase())) continue;
    result[name] = value;
  }
  return result;
}

function hasUnsafeCrossOriginHeaders(headers = {}) {
  return headerEntries(headers).some(([name]) => !SAFE_CROSS_ORIGIN_HEADER_NAMES.has(String(name).toLowerCase()));
}

async function fetchWithValidatedRedirects(url, options = {}, {
  allowPrivate = privateUpstreamAllowed(),
  maxRedirects = 5,
  fetchImpl = fetch,
  crossOriginRedirect = 'reject',
  assertUrlImpl = assertResolvedUpstreamUrl,
  dispatcherFor = upstreamDispatcher,
  globalDispatcherFor = getGlobalDispatcher,
  idleTimeoutMs,
} = {}) {
  const timeoutMs = Number(idleTimeoutMs);
  const initialUrl = new URL(String(url));
  let currentUrl = initialUrl;
  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    if (!await assertUrlImpl(currentUrl, { allowPrivate })) {
      const err = new Error('上游地址解析到非公网网络或无法解析');
      err.statusCode = 400;
      err.code = 'INVALID_UPSTREAM_ADDRESS';
      throw err;
    }
    if (initialUrl.protocol === 'https:' && currentUrl.protocol === 'http:') {
      const err = new Error('上游重定向不允许从 HTTPS 降级到 HTTP');
      err.statusCode = 400;
      err.code = 'UPSTREAM_REDIRECT_DOWNGRADE';
      throw err;
    }
    const crossOrigin = currentUrl.origin !== initialUrl.origin;
    if (crossOrigin && crossOriginRedirect !== 'safe' && hasUnsafeCrossOriginHeaders(options.headers)) {
      const err = new Error('上游重定向到了其他来源，已拒绝携带凭据');
      err.statusCode = 400;
      err.code = 'UPSTREAM_CROSS_ORIGIN_REDIRECT';
      throw err;
    }
    const requestOptions = {
      ...options,
      redirect: 'manual',
      headers: crossOrigin ? safeCrossOriginHeaders(options.headers) : options.headers,
    };
    const dispatcher = typeof dispatcherFor === 'function' ? dispatcherFor({ allowPrivate }) : null;
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      // Fetch does not forward timeout options. Apply the managed idle budget at
      // dispatch so Undici's five-minute defaults cannot end the request first.
      const transport = dispatcher || requestOptions.dispatcher
        || (typeof globalDispatcherFor === 'function' ? globalDispatcherFor() : getGlobalDispatcher());
      requestOptions.dispatcher = {
        dispatch(request, handler) {
          return transport.dispatch({ ...request, headersTimeout: timeoutMs, bodyTimeout: timeoutMs }, handler);
        },
      };
    } else if (dispatcher) {
      requestOptions.dispatcher = dispatcher;
    }
    const response = await fetchImpl(currentUrl, requestOptions);
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    if (!location) return response;
    try {
      const cancellation = response.body?.cancel?.();
      if (cancellation && typeof cancellation.catch === 'function') cancellation.catch(() => {});
    } catch {}
    if (redirects === maxRedirects) throw new Error('上游重定向次数过多');
    currentUrl = new URL(location, currentUrl);
  }
  throw new Error('上游重定向次数过多');
}

module.exports = {
  SAFE_CROSS_ORIGIN_HEADER_NAMES,
  configuredUpstreamProxyUrl,
  upstreamDispatcher,
  headerEntries,
  safeCrossOriginHeaders,
  hasUnsafeCrossOriginHeaders,
  fetchWithValidatedRedirects,
};
