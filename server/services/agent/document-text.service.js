'use strict';

const JSZip = require('jszip');
const sharedFileInputs = require('../../../shared/file-inputs');

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MAX_DOCX_BYTES = 10 * 1024 * 1024;
const MAX_DOCX_XML_BYTES = 8 * 1024 * 1024;
const MAX_DOCX_TEXT_CHARS = 60000;
const MAX_TEXT_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_FILE_CHARS = 60000;
const TEXT_FILE_EXTENSIONS = new Set([...sharedFileInputs.CATEGORY_EXTENSIONS.text, '.csv', '.tsv', '.iif']);
const TEXT_APPLICATION_MIMES = new Set([
  'application/csv',
  'application/json',
  'application/json5',
  'application/x-json5',
  'application/javascript',
  'application/typescript',
  'application/xml',
  'application/xhtml+xml',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/x-toml',
  'application/graphql',
  'application/x-graphql',
  'application/x-ndjson',
  'application/x-sql',
  'application/x-iif',
  'application/x-subrip',
  'application/x-patch',
  'application/x-diff',
  'application/x-httpd-php',
  'application/x-httpd-php-source',
  'application/x-powershell',
  'message/rfc822',
]);

function isDocxResource(resource = {}) {
  if (!resource || resource.type !== 'file') return false;
  const mime = String(resource.mime || '').trim().toLowerCase();
  const name = String(resource.name || '').trim();
  return mime === DOCX_MIME || /\.docx$/i.test(name);
}

function decodeXmlEntities(value = '') {
  return String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (match, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(/&#([0-9]+);/g, (match, decimal) => {
      const code = Number(decimal);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractDocxXmlTextFull(xml = '') {
  const source = String(xml || '');
  const tokenPattern = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:(tab|br|cr)\b[^>]*\/>|<\/w:(p|tc|tr)>|<[^>]+>/g;
  let result = '';
  for (const match of source.matchAll(tokenPattern)) {
    if (match[1] !== undefined) result += decodeXmlEntities(match[1]);
    else if (match[2] === 'tab') result += '\t';
    else if (match[2] === 'br' || match[2] === 'cr') result += '\n';
    else if (match[3] === 'p' || match[3] === 'tr') result += '\n';
    else if (match[3] === 'tc') result += '\t';
  }
  return result
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function textMetadata(text = '', limit = 0) {
  const full = String(text || '');
  const max = Math.max(0, Number(limit) || 0);
  return {
    text: max > 0 ? full.slice(0, max) : full,
    totalChars: full.length,
    keptChars: max > 0 ? Math.min(full.length, max) : full.length,
    truncated: max > 0 && full.length > max,
  };
}

function extractDocxXmlText(xml = '') {
  return textMetadata(extractDocxXmlTextFull(xml), MAX_DOCX_TEXT_CHARS).text;
}

function resourceDataBuffer(data, maxBytes) {
  const raw = String(data || '').trim();
  if (!raw) return null;
  let payload = raw;
  if (/^data:/i.test(raw)) {
    const comma = raw.indexOf(',');
    if (comma <= 0 || !/^data:[^,]*;base64\s*$/i.test(raw.slice(0, comma))) return null;
    payload = raw.slice(comma + 1);
  }
  payload = payload.replace(/\s+/g, '');
  if (!payload || payload.length > Math.ceil(maxBytes * 4 / 3) + 16) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return null;
  const buffer = Buffer.from(payload, 'base64');
  return buffer.length && buffer.length <= maxBytes ? buffer : null;
}

function docxBufferFromDataUrl(dataUrl = '') {
  return resourceDataBuffer(dataUrl, MAX_DOCX_BYTES);
}

async function extractDocxTextFromBufferDetailed(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_DOCX_BYTES) {
    return textMetadata('', MAX_DOCX_TEXT_CHARS);
  }
  try {
    const zip = await JSZip.loadAsync(buffer);
    const entry = zip.file('word/document.xml');
    if (!entry) return textMetadata('', MAX_DOCX_TEXT_CHARS);
    const declaredSize = Number(entry?._data?.uncompressedSize);
    if (Number.isFinite(declaredSize) && declaredSize > MAX_DOCX_XML_BYTES) {
      return textMetadata('', MAX_DOCX_TEXT_CHARS);
    }
    const xmlBytes = await entry.async('uint8array');
    if (!xmlBytes || xmlBytes.byteLength > MAX_DOCX_XML_BYTES) {
      return textMetadata('', MAX_DOCX_TEXT_CHARS);
    }
    const xml = Buffer.from(xmlBytes).toString('utf8');
    return textMetadata(extractDocxXmlTextFull(xml), MAX_DOCX_TEXT_CHARS);
  } catch {
    return textMetadata('', MAX_DOCX_TEXT_CHARS);
  }
}

async function extractDocxTextFromBuffer(buffer) {
  return (await extractDocxTextFromBufferDetailed(buffer)).text;
}

async function extractDocxTextFromDataUrlDetailed(dataUrl = '') {
  const buffer = docxBufferFromDataUrl(dataUrl);
  if (!buffer) return textMetadata('', MAX_DOCX_TEXT_CHARS);
  return extractDocxTextFromBufferDetailed(buffer);
}

async function extractDocxTextFromDataUrl(dataUrl = '') {
  return (await extractDocxTextFromDataUrlDetailed(dataUrl)).text;
}

function isTextFileResource(resource = {}) {
  if (!resource || resource.type !== 'file') return false;
  const name = String(resource.name || '').trim();
  const mime = sharedFileInputs.normalizeMime(resource.mime || sharedFileInputs.inferMimeType(name));
  if (mime.startsWith('text/') || TEXT_APPLICATION_MIMES.has(mime)) return true;
  if (sharedFileInputs.categoryForFile({ name, type: mime }) === 'text') return true;
  return TEXT_FILE_EXTENSIONS.has(sharedFileInputs.extensionFromName(name));
}

function decodeTextBufferFull(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return '';
  let text;
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    text = buffer.subarray(2).toString('utf16le');
  } else if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.from(buffer.subarray(2));
    for (let index = 0; index + 1 < swapped.length; index += 2) {
      const value = swapped[index];
      swapped[index] = swapped[index + 1];
      swapped[index + 1] = value;
    }
    text = swapped.toString('utf16le');
  } else {
    text = buffer.toString('utf8');
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  text = text.replace(/\r\n?/g, '\n');
  if (!text.trim() || text.includes('\u0000')) return '';
  const replacements = (text.match(/\ufffd/g) || []).length;
  if (replacements > Math.max(8, Math.floor(text.length * 0.02))) return '';
  let controls = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if ((code < 32 || code === 127) && code !== 9 && code !== 10 && code !== 13) controls += 1;
  }
  if (controls > Math.max(4, Math.floor(text.length * 0.02))) return '';
  return text;
}

function decodeTextBuffer(buffer) {
  return textMetadata(decodeTextBufferFull(buffer), MAX_TEXT_FILE_CHARS).text;
}

function extractTextFileFromDataDetailed(data) {
  const buffer = resourceDataBuffer(data, MAX_TEXT_FILE_BYTES);
  return buffer ? textMetadata(decodeTextBufferFull(buffer), MAX_TEXT_FILE_CHARS) : textMetadata('', MAX_TEXT_FILE_CHARS);
}

function extractTextFileFromData(data) {
  return extractTextFileFromDataDetailed(data).text;
}

async function prepareAgentResourceForModel(resource) {
  if (!resource || resource.type !== 'file' || !resource.data) return resource;
  const existingText = typeof resource.text === 'string' ? resource.text.trim() : '';
  let extracted = textMetadata('', MAX_TEXT_FILE_CHARS);
  if (isDocxResource(resource)) extracted = await extractDocxTextFromDataUrlDetailed(resource.data);
  else if (isTextFileResource(resource)) extracted = extractTextFileFromDataDetailed(resource.data);
  const { data: _data, deferred: _deferred, ...withoutData } = resource;
  if (!extracted.text && !existingText) return { ...withoutData, data: resource.data, textUnavailable: true };
  return {
    ...withoutData,
    text: extracted.text || resource.text,
    ...(extracted.text ? {
      textMeta: {
        totalChars: extracted.totalChars,
        keptChars: extracted.keptChars,
        truncated: extracted.truncated,
      },
    } : {}),
  };
}

async function prepareAgentRequestForModel(request = {}) {
  const resources = Array.isArray(request?.resources) ? request.resources : [];
  const hasConvertibleFile = resources.some(resource => resource?.type === 'file' && resource.data
    && (isDocxResource(resource) || isTextFileResource(resource)));
  if (!hasConvertibleFile) return request;
  const prepared = await Promise.all(resources.map(prepareAgentResourceForModel));
  if (prepared.every((resource, index) => resource === resources[index])) return request;
  return { ...request, resources: prepared };
}

module.exports = {
  DOCX_MIME,
  MAX_DOCX_BYTES,
  MAX_DOCX_XML_BYTES,
  MAX_DOCX_TEXT_CHARS,
  MAX_TEXT_FILE_BYTES,
  MAX_TEXT_FILE_CHARS,
  isDocxResource,
  isTextFileResource,
  decodeXmlEntities,
  decodeTextBuffer,
  extractDocxXmlText,
  extractDocxTextFromBuffer,
  extractDocxTextFromBufferDetailed,
  extractDocxTextFromDataUrl,
  extractDocxTextFromDataUrlDetailed,
  extractTextFileFromData,
  extractTextFileFromDataDetailed,
  prepareAgentResourceForModel,
  prepareAgentRequestForModel,
};
