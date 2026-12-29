function normalizeReasoningText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(item => normalizeReasoningText(item?.text || item?.content || item?.summary || item?.summary_text || item?.reasoning || item?.reasoning_content || item?.output_text || item?.delta || item)).filter(Boolean).join('\n');
  }
  if (typeof value === 'object') {
    return normalizeReasoningText(value.text || value.content || value.summary || value.summary_text || value.reasoning || value.reasoning_content || value.output_text || value.delta || '');
  }
  return String(value || '');
}

function normalizeContentText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map(item => normalizeContentText(item?.text || item?.content || item?.output_text || item?.message || item?.delta || item))
      .filter(Boolean)
      .join('');
  }
  if (typeof value === 'object') {
    const output = Array.isArray(value.output)
      ? value.output.filter(item => !/reason/i.test(String(item?.type || item?.role || '')))
      : '';
    return normalizeContentText(
      value.text ||
      value.content ||
      value.output_text ||
      value.message ||
      value.delta ||
      value.response ||
      output ||
      ''
    );
  }
  return String(value || '');
}

function mergeReasoningText(...values) {
  let merged = '';
  for (const value of values) {
    const next = normalizeReasoningText(value).trim();
    if (!next) continue;
    if (!merged) {
      merged = next;
      continue;
    }
    const mergedComparable = merged.replace(/\s+/g, ' ');
    const nextComparable = next.replace(/\s+/g, ' ');
    if (mergedComparable.includes(nextComparable)) continue;
    if (nextComparable.includes(mergedComparable)) {
      merged = next;
      continue;
    }
    merged = `${merged}\n${next}`;
  }
  return merged;
}

module.exports = { normalizeReasoningText, mergeReasoningText, normalizeContentText };
