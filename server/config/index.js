const path = require('path');
const { createPublicConfigReader } = require('./public-config');
const agentContract = require('../../shared/agent-contract');

const PORT = Number(process.env.PORT || 8765);
const HOST = process.env.HOST || '0.0.0.0';
const DEFAULT_UPSTREAM_BASE_URL = String(process.env.DEFAULT_UPSTREAM_BASE_URL || 'https://ingress.lfans.cn/v1').trim().replace(/\/+$/, '');
// Shared presence store for multi-instance deployments. Keep this server-side:
// the URL may contain credentials and must never be exposed through
// /api/config/public or any static asset.
const REDIS_URL = String(process.env.REDIS_URL || '').trim() || null;
const ROOT = path.resolve(__dirname, '../..');
const ROOT_WITH_SEP = ROOT.endsWith(path.sep) ? ROOT : ROOT + path.sep;
const ANNOUNCEMENTS_DIR = path.resolve(ROOT, String(process.env.CHATUI_ANNOUNCEMENTS_DIR || '').trim() || 'data/announcements');
const MODEL_RECOMMENDATION_FILE = path.join(ANNOUNCEMENTS_DIR, 'model-recommendation.json');
const PLUGINS_FILE = path.resolve(ROOT, String(process.env.CHATUI_PLUGINS_FILE || '').trim() || 'data/plugins.json');
const AUTH_DB_FILE = path.resolve(ROOT, String(process.env.CHATUI_AUTH_DB_FILE || '').trim() || 'data/chatui.sqlite');
const PRINCIPAL_SECRET_FILE = path.resolve(
  ROOT,
  String(process.env.CHATUI_PRINCIPAL_SECRET_FILE || '').trim() || 'data/chatui-principal-secret',
);
const DEFAULT_UPSTREAM_TIMEOUT_MS = 10 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || DEFAULT_UPSTREAM_TIMEOUT_MS);
const DEFAULT_AGENT_RUN_TIMEOUT_MS = agentContract.AGENT_RUN_TIMEOUT_DEFAULT_MS;
const RAW_AGENT_RUN_TIMEOUT_MS = Number(
  process.env.CHATUI_AGENT_RUN_TIMEOUT_MS
  || process.env.AGENT_RUN_TIMEOUT_MS
  || DEFAULT_AGENT_RUN_TIMEOUT_MS,
);
const AGENT_RUN_TIMEOUT_MS = Number.isFinite(RAW_AGENT_RUN_TIMEOUT_MS) && RAW_AGENT_RUN_TIMEOUT_MS > 0
  ? Math.max(1000, Math.min(Math.floor(RAW_AGENT_RUN_TIMEOUT_MS), agentContract.AGENT_RUN_TIMEOUT_MAX_MS))
  : DEFAULT_AGENT_RUN_TIMEOUT_MS;

const DEFAULT_AGENT_MAX_TOOL_CALLS = agentContract.AGENT_MAX_TOOL_CALLS;
const DEFAULT_AGENT_MAX_TOOL_ACTIONS = agentContract.AGENT_MAX_TOOL_ACTIONS;
const MAX_AGENT_TOOL_LIMIT = agentContract.AGENT_TOOL_LIMIT_MAX;

function readEnvValue(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && String(value).trim() !== '') return value;
  }
  return null;
}

function normalizeAgentToolLimit(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return Math.max(1, Math.min(Math.floor(number), MAX_AGENT_TOOL_LIMIT));
}

const configuredAgentMaxToolCalls = normalizeAgentToolLimit(
  readEnvValue('CHATUI_AGENT_MAX_TOOL_CALLS', 'AGENT_MAX_TOOL_CALLS'),
);
const configuredAgentMaxToolActions = normalizeAgentToolLimit(
  readEnvValue('CHATUI_AGENT_MAX_TOOL_ACTIONS', 'AGENT_MAX_TOOL_ACTIONS'),
);
const AGENT_MAX_TOOL_CALLS = configuredAgentMaxToolCalls
  ?? configuredAgentMaxToolActions
  ?? DEFAULT_AGENT_MAX_TOOL_CALLS;
const AGENT_MAX_TOOL_ACTIONS = configuredAgentMaxToolActions
  ?? configuredAgentMaxToolCalls
  ?? DEFAULT_AGENT_MAX_TOOL_ACTIONS;
const ALLOWED_PROXY_METHODS = new Set(['GET', 'POST']);
const ALLOWED_PROXY_PATHS = [/^\/models\/?$/, /^\/chat\/completions\/?$/, /^\/responses\/?$/, /^\/images\/generations\/?$/, /^\/images\/edits\/?$/, /^\/openai\/image_edit\/?$/];
const { DEFAULT_CONTEXT_WINDOW_TOKENS, normalizeContextWindowTokens } = require('../../shared/config/context-budget');
const CONTEXT_WINDOW_TOKENS = normalizeContextWindowTokens(process.env.CHATUI_CONTEXT_WINDOW_TOKENS, DEFAULT_CONTEXT_WINDOW_TOKENS);
const CONTEXT_SUMMARIZE_OMITTED = String(process.env.CHATUI_CONTEXT_SUMMARIZE_OMITTED || '').trim() === '1';
const { readVersion } = require('../version-source');
const APP_VERSION = readVersion({ root: ROOT });
const { createBuildIdentity } = require('../build-identity');
const BUILD_IDENTITY = createBuildIdentity({ root: ROOT, version: APP_VERSION });

// The plugin service distinguishes an explicit operator limit from the ordinary RPC default.
const PLUGIN_TIMEOUT_MS = process.env.CHATUI_PLUGIN_TIMEOUT_MS || undefined;

const readPublicConfig = createPublicConfigReader({ root: ROOT, contextWindowTokens: CONTEXT_WINDOW_TOKENS, contextSummarizeOmitted: CONTEXT_SUMMARIZE_OMITTED });

// Image edits default to the Image API (/images/edits). Deployments whose
// upstream implements the Responses image_generation tool can opt into the
// Responses transport (action=edit, input_image_mask, previous_response_id)
// with CHATUI_IMAGE_EDIT_TRANSPORT=responses. The default keeps every
// existing deployment on the multipart Image API path.
const IMAGE_EDIT_TRANSPORT = String(process.env.CHATUI_IMAGE_EDIT_TRANSPORT || '').trim().toLowerCase() === 'responses'
  ? 'responses'
  : 'image_api';

// Optional provider capability descriptor (design doc v2.7 7.1). Absent or
// invalid JSON means "unconfigured" -> server gates treat the provider as
// unrestricted, preserving baseline behavior for existing deployments.
const PROVIDER_CAPABILITIES = (() => {
  const raw = String(process.env.CHATUI_PROVIDER_CAPABILITIES || '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
})();

module.exports = {
  PORT,
  HOST,
  DEFAULT_UPSTREAM_BASE_URL,
  REDIS_URL,
  ROOT,
  ROOT_WITH_SEP,
  ANNOUNCEMENTS_DIR,
  MODEL_RECOMMENDATION_FILE,
  PLUGINS_FILE,
  AUTH_DB_FILE,
  PRINCIPAL_SECRET_FILE,
  PLUGIN_TIMEOUT_MS,
  UPSTREAM_TIMEOUT_MS,
  AGENT_RUN_TIMEOUT_MS,
  AGENT_MAX_TOOL_CALLS,
  AGENT_MAX_TOOL_ACTIONS,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  CONTEXT_WINDOW_TOKENS,
  CONTEXT_SUMMARIZE_OMITTED,
  PROVIDER_CAPABILITIES,
  IMAGE_EDIT_TRANSPORT,
  ALLOWED_PROXY_METHODS,
  ALLOWED_PROXY_PATHS,
  APP_VERSION,
  BUILD_IDENTITY,
  readPublicConfig,
};
