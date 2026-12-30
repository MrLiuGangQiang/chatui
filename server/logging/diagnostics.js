'use strict';

const { redactString } = require('./logger');

const SENSITIVE_ASSIGNMENT_RE = /((?:authorization|x-api-key|x-auth-token|auth-token|api-key|api_key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|password|cookie)\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?[^\s,;&]+/gi;
const SENSITIVE_QUERY_RE = /([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|signature|sig|key|password)=)[^&\s"'<>]+/gi;
const URL_RE = /https?:\/\/[^\s"'<>]+/gi;

function redactDiagnosticText(value = '', { maxLength = 0, multiline = true } = {}) {
  let text = String(value ?? '').replace(URL_RE, match => {
    const queryIndex = match.indexOf('?');
    return queryIndex >= 0 ? `${match.slice(0, queryIndex)}?[redacted]` : match;
  });
  text = text
    .replace(SENSITIVE_ASSIGNMENT_RE, '$1[redacted]')
    .replace(SENSITIVE_QUERY_RE, '$1[redacted]')
    .replace(/\b(Bearer|Basic)\s+[^\s,;&]+/gi, '$1 [redacted]');
  text = redactString(text);
  if (multiline) {
    text = text.replace(/\r\n?/g, '\n')
      .replace(/[^\S\n]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n');
  } else {
    text = text.replace(/\s+/g, ' ');
  }
  text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ').trim();
  const limit = Math.max(0, Math.floor(Number(maxLength) || 0));
  if (limit > 0 && text.length > limit) {
    const marker = '…';
    text = `${text.slice(0, Math.max(0, limit - marker.length)).trimEnd()}${marker}`;
  }
  return text;
}

function diagnosticField(value = '', maxLength = 400) {
  return redactDiagnosticText(value, { maxLength, multiline: false });
}

module.exports = {
  redactDiagnosticText,
  diagnosticField,
};
