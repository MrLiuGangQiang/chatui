'use strict';

const JSZip = require('jszip');

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MAX_DOCX_BYTES = 10 * 1024 * 1024;
const MAX_DOCX_XML_BYTES = 8 * 1024 * 1024;
const MAX_DOCX_TEXT_CHARS = 60000;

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

function extractDocxXmlText(xml = '') {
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
    .trim()
    .slice(0, MAX_DOCX_TEXT_CHARS);
}

function docxBufferFromDataUrl(dataUrl = '') {
  const raw = String(dataUrl || '').trim();
  const comma = raw.indexOf(',');
  if (comma <= 0 || !/^data:[^,]+;base64$/i.test(raw.slice(0, comma))) return null;
  const payload = raw.slice(comma + 1).replace(/\s+/g, '');
  if (!payload || payload.length > Math.ceil(MAX_DOCX_BYTES * 4 / 3) + 16) return null;
  const buffer = Buffer.from(payload, 'base64');
  if (!buffer.length || buffer.length > MAX_DOCX_BYTES) return null;
  return buffer;
}

async function extractDocxTextFromBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_DOCX_BYTES) return '';
  try {
    const zip = await JSZip.loadAsync(buffer);
    const entry = zip.file('word/document.xml');
    if (!entry) return '';
    const declaredSize = Number(entry?._data?.uncompressedSize);
    if (Number.isFinite(declaredSize) && declaredSize > MAX_DOCX_XML_BYTES) return '';
    const xmlBytes = await entry.async('uint8array');
    if (!xmlBytes || xmlBytes.byteLength > MAX_DOCX_XML_BYTES) return '';
    const xml = Buffer.from(xmlBytes).toString('utf8');
    return extractDocxXmlText(xml);
  } catch {
    return '';
  }
}

async function extractDocxTextFromDataUrl(dataUrl = '') {
  const buffer = docxBufferFromDataUrl(dataUrl);
  if (!buffer) return '';
  return extractDocxTextFromBuffer(buffer);
}

async function prepareAgentRequestForModel(request = {}) {
  const resources = Array.isArray(request?.resources) ? request.resources : [];
  if (!resources.some(resource => isDocxResource(resource) && resource.data)) return request;
  const prepared = await Promise.all(resources.map(async resource => {
    if (!isDocxResource(resource) || !resource.data) return resource;
    const extracted = await extractDocxTextFromDataUrl(resource.data);
    const existingText = typeof resource.text === 'string' ? resource.text.trim() : '';
    if (!extracted && !existingText) return resource;
    const { data: _data, ...withoutData } = resource;
    return { ...withoutData, text: extracted || resource.text };
  }));
  if (prepared.every((resource, index) => resource === resources[index])) return request;
  return { ...request, resources: prepared };
}

module.exports = {
  DOCX_MIME,
  MAX_DOCX_BYTES,
  MAX_DOCX_XML_BYTES,
  MAX_DOCX_TEXT_CHARS,
  isDocxResource,
  decodeXmlEntities,
  extractDocxXmlText,
  extractDocxTextFromBuffer,
  extractDocxTextFromDataUrl,
  prepareAgentRequestForModel,
};