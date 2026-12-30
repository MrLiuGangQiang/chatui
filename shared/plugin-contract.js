'use strict';

const richText = require('./rich-text');

const SCHEMA_VERSION = 'mcp_servers.v2';
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_MCP_SERVERS = 64;
const MAX_HEADERS = 16;
const MAX_TOOL_NAME_LENGTH = 64;
const MAX_SCHEMA_DEPTH = 32;
const TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const JSON_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/;
const MAX_BUSINESS_DESCRIPTION_LENGTH = 2000;
const MAX_USAGE_INSTRUCTIONS_LENGTH = 4000;
const ROUTING_METADATA_SCHEMA_VERSION = 'mcp_routing_metadata.v2';
const LEGACY_ROUTING_METADATA_SCHEMA_VERSIONS = new Set(['mcp_routing_metadata.v1']);

function error(message, code = 'PLUGIN_CONFIG_INVALID', statusCode = 400) {
  const item = new Error(message);
  item.code = code;
  item.statusCode = statusCode;
  return item;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasHtmlMarkup(value) {
  return /<\s*\/?\s*[a-zA-Z][^>]*>/.test(String(value ?? ''));
}

function normalizeBusinessDescription(value) {
  const source = String(value ?? '');
  const normalized = hasHtmlMarkup(source)
    ? source
    : richText.normalizeMultilineText(source, MAX_BUSINESS_DESCRIPTION_LENGTH);
  return richText.sanitizeRichTextWithTextLimit(normalized, MAX_BUSINESS_DESCRIPTION_LENGTH);
}

function normalizeUsageInstructions(value) {
  const source = String(value ?? '');
  const normalized = hasHtmlMarkup(source)
    ? source
    : richText.normalizeMultilineText(source, MAX_USAGE_INSTRUCTIONS_LENGTH);
  return richText.sanitizeRichTextWithTextLimit(normalized, MAX_USAGE_INSTRUCTIONS_LENGTH);
}

function comparablePlainText(value) {
  return richText.richTextToPlainText(value).replace(/\s+/g, ' ').trim();
}

function mergeBusinessDescriptions(scopeValue, descriptionValue) {
  const scope = normalizeBusinessDescription(scopeValue);
  const description = normalizeBusinessDescription(descriptionValue);
  if (!scope) return description;
  if (!description) return scope;
  const scopeText = comparablePlainText(scope);
  const descriptionText = comparablePlainText(description);
  if (!scopeText) return description;
  if (!descriptionText) return scope;
  if (descriptionText.includes(scopeText)) return description;
  if (scopeText.includes(descriptionText)) return scope;
  const separator = /<\s*\/\s*(?:p|div|li|ul|ol)\s*>\s*$/i.test(scope) ? '' : '<br>';
  return normalizeBusinessDescription(scope + separator + description);
}

function normalizeServerBusinessDescription(value = {}) {
  if (!isPlainObject(value)) return '';
  return mergeBusinessDescriptions(value.businessScope, value.businessDescription);
}

function normalizeJsonSchemaTypes(value) {
  if (value === undefined) return [];
  const raw = Array.isArray(value) ? value : [value];
  if (!raw.length || raw.length > JSON_SCHEMA_TYPES.size) return null;
  const types = [];
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    const type = item.trim();
    if (!JSON_SCHEMA_TYPES.has(type) || types.includes(type)) return null;
    types.push(type);
  }
  return types;
}

function normalizeJsonSchema(value, { allowTypeless = false, depth = 0 } = {}) {
  if (!isPlainObject(value) || depth > MAX_SCHEMA_DEPTH) return null;
  const types = normalizeJsonSchemaTypes(value.type);
  if (!types) return null;
  const hasAnyOf = Array.isArray(value.anyOf) && value.anyOf.length > 0 && value.anyOf.length <= 16;
  if (value.anyOf !== undefined && !hasAnyOf) return null;
  const schema = {};
  if (types.length === 1) schema.type = types[0];
  else if (types.length > 1) schema.type = types;
  if (hasAnyOf) {
    schema.anyOf = [];
    for (const item of value.anyOf) {
      const child = normalizeJsonSchema(item, { allowTypeless: true, depth: depth + 1 });
      if (!child) return null;
      schema.anyOf.push(child);
    }
  }
  let hasConstraint = hasAnyOf;
  if (value.required !== undefined) {
    if (!Array.isArray(value.required) || value.required.length > MAX_TOOL_NAME_LENGTH) return null;
    const required = [];
    const seenRequired = new Set();
    for (const item of value.required) {
      if (typeof item !== 'string') return null;
      const name = item.trim();
      if (!name || name.length > MAX_TOOL_NAME_LENGTH || seenRequired.has(name)) return null;
      seenRequired.add(name);
      required.push(name);
    }
    if (required.length) schema.required = required;
    hasConstraint = true;
  }
  if (value.enum !== undefined) {
    if (!Array.isArray(value.enum) || value.enum.length === 0 || value.enum.length > 100) return null;
    schema.enum = value.enum.map(item => item);
    hasConstraint = true;
  }
  if (Object.prototype.hasOwnProperty.call(value, 'additionalProperties')) {
    if (typeof value.additionalProperties === 'boolean') {
      schema.additionalProperties = value.additionalProperties;
    } else {
      const child = normalizeJsonSchema(value.additionalProperties, { allowTypeless: true, depth: depth + 1 });
      if (!child) return null;
      schema.additionalProperties = child;
    }
    hasConstraint = true;
  }
  for (const [key, limit] of [['description', 1000], ['title', 120], ['format', 64], ['contentEncoding', 64]]) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== 'string') return null;
    const text = value[key].slice(0, limit);
    if (text) schema[key] = text;
  }
  if (value.properties !== undefined) {
    if (!isPlainObject(value.properties)) return null;
    const entries = Object.entries(value.properties);
    if (entries.length > 64) return null;
    const properties = {};
    for (const [key, item] of entries) {
      const child = normalizeJsonSchema(item, { allowTypeless: true, depth: depth + 1 });
      if (!child || !/^[A-Za-z0-9_.-]{1,64}$/.test(key)) return null;
      properties[key] = child;
    }
    schema.properties = properties;
    hasConstraint = true;
  }
  if (value.items !== undefined) {
    const items = normalizeJsonSchema(value.items, { allowTypeless: true, depth: depth + 1 });
    if (!items) return null;
    schema.items = items;
    hasConstraint = true;
  }
  for (const key of ['maxItems', 'minItems', 'minLength', 'maxLength']) {
    if (value[key] === undefined) continue;
    if (!Number.isSafeInteger(value[key]) || value[key] < 0) return null;
    schema[key] = value[key];
    hasConstraint = true;
  }
  for (const key of ['minimum', 'maximum']) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== 'number' || !Number.isFinite(value[key])) return null;
    schema[key] = value[key];
    hasConstraint = true;
  }
  if (types.length === 0 && !hasConstraint) return null;
  if (types.length === 0 && !hasAnyOf && !allowTypeless) return null;
  return schema;
}

function schemaAllowsObject(schema = null) {
  if (!isPlainObject(schema)) return false;
  if (schema.type === 'object' || (Array.isArray(schema.type) && schema.type.includes('object'))) return true;
  if (!schema.type && Array.isArray(schema.anyOf)) return schema.anyOf.some(schemaAllowsObject);
  return false;
}

function valueMatchesSchemaType(value, type) {
  if (type === 'null') return value === null;
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return isPlainObject(value);
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === type;
}

function validateValue(value, schema, path = 'arguments') {
  if (!isPlainObject(schema)) return 'invalid schema';
  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some(branch => validateValue(value, branch, path) === '');
    if (!matched) return `${path} does not match any allowed schema`;
  }
  const types = Array.isArray(schema.type) ? schema.type : (schema.type ? [schema.type] : []);
  if (types.length && !types.some(type => valueMatchesSchemaType(value, type))) {
    return `${path} must be ${types.join(' or ')}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) {
    return `${path} is not in the allowed values`;
  }
  if (isPlainObject(value) && (!types.length || types.includes('object'))) {
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    const allowed = Object.keys(properties);
    if (schema.additionalProperties === false && Object.keys(value).some(key => !allowed.includes(key))) {
      return `${path} contains unsupported fields`;
    }
    for (const key of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) return `${path}.${key} is required`;
    }
    for (const [key, child] of Object.entries(properties)) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const failure = validateValue(value[key], child, `${path}.${key}`);
      if (failure) return failure;
    }
    if (isPlainObject(schema.additionalProperties)) {
      for (const [key, item] of Object.entries(value)) {
        if (Object.prototype.hasOwnProperty.call(properties, key)) continue;
        const failure = validateValue(item, schema.additionalProperties, `${path}.${key}`);
        if (failure) return failure;
      }
    }
  }
  if (Array.isArray(value) && (!types.length || types.includes('array'))) {
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path} has too many items`;
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${path} has too few items`;
    if (isPlainObject(schema.items)) {
      for (let index = 0; index < value.length; index += 1) {
        const failure = validateValue(value[index], schema.items, `${path}[${index}]`);
        if (failure) return failure;
      }
    }
  }
  if (typeof value === 'string' && (!types.length || types.includes('string'))) {
    if (schema.minLength !== undefined && value.length < schema.minLength) return `${path} is too short`;
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path} is too long`;
  }
  if (typeof value === 'number' && Number.isFinite(value) && (
    !types.length || types.includes('number') || (types.includes('integer') && Number.isInteger(value))
  )) {
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} is below the minimum`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} is above the maximum`;
  }
  return '';
}
function validateArguments(value, schema) {
  if (!isPlainObject(value)) return 'tool arguments must be a JSON object';
  const normalized = normalizeJsonSchema(schema);
  if (!normalized) return 'tool inputSchema is invalid';
  return validateValue(value, normalized);
}

function serverId(key) {
  let id = String(key || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
  if (!id) return '';
  if (!/^[a-z]/.test(id)) id = `mcp-${id}`.slice(0, 63);
  return PLUGIN_ID_PATTERN.test(id) ? id : '';
}

function normalizeHeaders(value) {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > MAX_HEADERS) return null;
  const headers = {};
  for (const [rawName, rawValue] of entries) {
    const name = String(rawName || '').trim();
    const headerValue = String(rawValue || '').trim();
    if (!/^[A-Za-z0-9-]{1,64}$/.test(name) || !headerValue || headerValue.length > 4096 || /[\r\n]/.test(headerValue)) return null;
    headers[name] = headerValue;
  }
  return headers;
}

function headerValue(headers, target) {
  const entry = Object.entries(headers || {}).find(([name]) => name.toLowerCase() === target.toLowerCase());
  return entry ? entry[1] : '';
}

function bearerTokenFromHeader(value = '') {
  const match = String(value || '').trim().match(/^Bearer\s+([^\s]+)$/i);
  return match ? match[1].trim() : '';
}

function normalizeMcpToolList(value = []) {
  if (!Array.isArray(value)) throw error('MCP 工具列表格式无效', 'MCP_TOOL_LIST_INVALID', 502);
  const tools = [];
  const seen = new Set();
  for (const remote of value) {
    if (!isPlainObject(remote)) throw error('MCP 工具描述必须是对象', 'MCP_TOOL_SCHEMA_INVALID', 502);
    const name = String(remote.name || '').trim();
    if (!TOOL_NAME_PATTERN.test(name) || seen.has(name)) {
      throw error('MCP 工具名称无效或重复', 'MCP_TOOL_SCHEMA_INVALID', 502);
    }
    const inputSchema = normalizeJsonSchema(remote.inputSchema);
    if (!schemaAllowsObject(inputSchema)) {
      throw error(`MCP 工具 ${name} 的 inputSchema 无效`, 'MCP_TOOL_SCHEMA_INVALID', 502);
    }
    seen.add(name);
    const annotations = isPlainObject(remote.annotations) ? remote.annotations : {};
    const readOnly = annotations.readOnlyHint === true;
    const destructive = annotations.destructiveHint === true;
    const risk = readOnly ? 'read' : destructive ? 'destructive' : 'write';
    tools.push({
      name,
      description: String(remote.description || remote.title || '').trim(),
      risk,
      // Risk is shown as a label; the user's tool selection is the exposure boundary.
      requiresApproval: false,
      inputSchema,
      title: String(remote.title || '').trim().slice(0, 120),
    });
  }
  return tools;
}

function normalizeServer(key, value) {
  if (!isPlainObject(value)) return null;
  const id = serverId(key);
  const label = String(value.label || key || '').trim().slice(0, 80);
  if (!id || !label) return null;
  if (String(value.type || '').trim().toLowerCase() !== 'http') return null;
  const serverUrl = String(value.url || '').trim();
  if (!/^https:\/\/[^\s]+$/i.test(serverUrl)) return null;
  const headers = normalizeHeaders(value.headers);
  if (!headers) return null;
  const authHeader = headerValue(headers, 'authorization');
  const requestedMode = String(value.authMode || '').trim().toLowerCase();
  if (requestedMode && !['server', 'client', 'client-first', 'none'].includes(requestedMode)) return null;
  const authMode = requestedMode || (authHeader ? 'server' : 'none');
  let auth = { type: 'none' };
  if (authMode !== 'none') {
    const token = bearerTokenFromHeader(authHeader);
    if (!token || token.length > 4096) return null;
    if (authMode === 'client') auth = { type: 'client', testToken: token };
    else if (authMode === 'client-first') auth = { type: 'client-first', token };
    else auth = { type: 'server', token };
  } else if (authHeader) {
    return null;
  }
  const extraHeaders = {};
  for (const [name, headerValueItem] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'authorization') extraHeaders[name] = headerValueItem;
  }
  const toolsDefaultEnabled = value.toolsDefaultEnabled;
  if (toolsDefaultEnabled !== undefined && typeof toolsDefaultEnabled !== 'boolean') return null;
  return {
    id,
    type: 'mcp',
    label,
    businessDescription: normalizeServerBusinessDescription(value),
    usageInstructions: normalizeUsageInstructions(value.usageInstructions),
    enabled: value.enabled !== false,
    toolsDefaultEnabled: toolsDefaultEnabled !== false,
    serverUrl,
    auth,
    extraHeaders,
    connectionId: `mcp-${id}`,
    connectionLabel: label,
    discoverTools: true,
    tools: [],
  };
}

function normalizeCachedMcpToolList(value = []) {
  if (!Array.isArray(value)) throw error('MCP 缓存工具列表格式无效', 'MCP_TOOL_LIST_INVALID', 502);
  const tools = [];
  const seen = new Set();
  for (const cached of value) {
    if (!isPlainObject(cached)) throw error('MCP 缓存工具描述必须是对象', 'MCP_TOOL_SCHEMA_INVALID', 502);
    const name = String(cached.name || '').trim();
    if (!TOOL_NAME_PATTERN.test(name) || seen.has(name)) {
      throw error('MCP 缓存工具名称无效或重复', 'MCP_TOOL_SCHEMA_INVALID', 502);
    }
    const risk = String(cached.risk || '').trim();
    if (!['read', 'write', 'destructive', 'external'].includes(risk)) {
      throw error('MCP 缓存工具风险等级无效', 'MCP_TOOL_SCHEMA_INVALID', 502);
    }
    const inputSchema = normalizeJsonSchema(cached.inputSchema);
    if (!schemaAllowsObject(inputSchema)) {
      throw error(`MCP 缓存工具 ${name} 的 inputSchema 无效`, 'MCP_TOOL_SCHEMA_INVALID', 502);
    }
    seen.add(name);
    tools.push({
      name,
      description: String(cached.description || '').trim(),
      risk,
      requiresApproval: false,
      inputSchema,
      title: String(cached.title || '').trim().slice(0, 120),
    });
  }
  return tools;
}

function normalizePluginConfig(value = {}) {
  if (!isPlainObject(value) || !isPlainObject(value.mcpServers)) return null;
  const entries = Object.entries(value.mcpServers);
  if (entries.length > MAX_MCP_SERVERS) return null;
  const normalized = entries.map(([key, server]) => normalizeServer(key, server));
  if (normalized.some(plugin => !plugin)) return null;
  const ids = new Set(normalized.map(plugin => plugin.id));
  if (ids.size !== normalized.length) return null;
  return { schemaVersion: SCHEMA_VERSION, plugins: normalized };
}

function publicPlugin(plugin = {}) {
  if (!isPlainObject(plugin)) throw error('插件视图数据无效', 'PLUGIN_CONFIG_INVALID', 500);
  const authType = String(plugin.auth?.type || '').trim();
  if (!['server', 'client', 'client-first', 'none'].includes(authType)) {
    throw error('MCP 鉴权配置无效', 'PLUGIN_CONFIG_INVALID', 500);
  }
  if (!Array.isArray(plugin.tools)) {
    throw error('MCP 工具目录无效', 'MCP_TOOL_LIST_INVALID', 502);
  }
  const toolsDefaultEnabled = plugin.toolsDefaultEnabled !== false;
  const tools = plugin.tools.map(tool => {
    if (!isPlainObject(tool)) throw error('MCP 工具描述无效', 'MCP_TOOL_SCHEMA_INVALID', 502);
    const risk = String(tool.risk || '').trim();
    if (!['read', 'write', 'destructive', 'external'].includes(risk)) {
      throw error('MCP 工具风险等级无效', 'MCP_TOOL_SCHEMA_INVALID', 502);
    }
    return {
      name: tool.name,
      description: tool.description || '',
      risk,
      requiresApproval: false,
      inputSchema: tool.inputSchema,
      defaultEnabled: toolsDefaultEnabled && risk !== 'destructive',
    };
  });
  return {
    id: plugin.id,
    type: plugin.type,
    label: plugin.label,
    enabled: plugin.enabled !== false,
    availability: plugin.availability === 'ready' ? 'ready' : 'unavailable',
    authType,
    connectionId: plugin.connectionId || plugin.id,
    connectionLabel: plugin.connectionLabel || plugin.label,
    tools,
  };
}

function routingMetadata(plugin = {}) {
  if (!isPlainObject(plugin)) return null;
  const id = serverId(plugin.id);
  if (!id) return null;
  const label = String(plugin.label || id).trim().slice(0, 80) || id;
  let businessDescription = normalizeServerBusinessDescription(plugin);
  if (!businessDescription) {
    const legacyText = plugin.businessDescriptionText ?? plugin.businessScopeText ?? '';
    businessDescription = normalizeBusinessDescription(legacyText);
  }
  const usageInstructions = normalizeUsageInstructions(plugin.usageInstructions);
  return {
    id,
    label,
    businessDescription,
    businessDescriptionText: richText.richTextToPlainText(businessDescription),
    usageInstructions,
    usageInstructionsText: richText.richTextToPlainText(usageInstructions),
    connectionId: String(plugin.connectionId || `mcp-${id}`).trim().slice(0, 128) || `mcp-${id}`,
    connectionLabel: String(plugin.connectionLabel || label).trim().slice(0, 80) || label,
  };
}

function buildRoutingMetadataPayload(plugins = []) {
  const servers = [];
  const seen = new Set();
  for (const plugin of (Array.isArray(plugins) ? plugins : [])) {
    if (!isPlainObject(plugin) || plugin.enabled === false) continue;
    const item = routingMetadata(plugin);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    servers.push(item);
  }
  return { schemaVersion: ROUTING_METADATA_SCHEMA_VERSION, servers };
}

function normalizeRoutingMetadataPayload(value) {
  if (!isPlainObject(value)) return null;
  if (value.schemaVersion !== ROUTING_METADATA_SCHEMA_VERSION
    && !LEGACY_ROUTING_METADATA_SCHEMA_VERSIONS.has(value.schemaVersion)) return null;
  if (!Array.isArray(value.servers) || value.servers.length > MAX_MCP_SERVERS) return null;
  const servers = [];
  const seen = new Set();
  for (const raw of value.servers) {
    if (!isPlainObject(raw)) return null;
    const item = routingMetadata(raw);
    if (!item || seen.has(item.id)) return null;
    seen.add(item.id);
    servers.push(item);
  }
  return { schemaVersion: ROUTING_METADATA_SCHEMA_VERSION, servers };
}

function chatCompletionsTool(tool = {}) {
  if (!isPlainObject(tool)) throw error('MCP 工具描述无效', 'MCP_TOOL_SCHEMA_INVALID', 502);
  const name = typeof tool.name === 'string' ? tool.name.trim() : '';
  if (!TOOL_NAME_PATTERN.test(name)) throw error('MCP 工具名称无效', 'MCP_TOOL_SCHEMA_INVALID', 502);
  if (tool.description !== undefined && typeof tool.description !== 'string') {
    throw error('MCP 工具说明无效', 'MCP_TOOL_SCHEMA_INVALID', 502);
  }
  if (!isPlainObject(tool.inputSchema)) throw error('MCP 工具 inputSchema 无效', 'MCP_TOOL_SCHEMA_INVALID', 502);
  return {
    type: 'function',
    function: {
      name,
      description: tool.description || '',
      parameters: tool.inputSchema,
    },
  };
}

module.exports = {
  SCHEMA_VERSION,
  MAX_CONFIG_BYTES,
  MAX_MCP_SERVERS,
  MAX_HEADERS,
  MAX_BUSINESS_DESCRIPTION_LENGTH,
  MAX_USAGE_INSTRUCTIONS_LENGTH,
  ROUTING_METADATA_SCHEMA_VERSION,
  TOOL_NAME_PATTERN,
  serverId,
  normalizeHeaders,
  normalizePluginConfig,
  normalizeMcpToolList,
  normalizeCachedMcpToolList,
  normalizeBusinessDescription,
  normalizeUsageInstructions,
  mergeBusinessDescriptions,
  normalizeServerBusinessDescription,
  publicPlugin,
  routingMetadata,
  buildRoutingMetadataPayload,
  normalizeRoutingMetadataPayload,
  chatCompletionsTool,
  validateArguments,
  normalizeJsonSchema,
  error,
};
