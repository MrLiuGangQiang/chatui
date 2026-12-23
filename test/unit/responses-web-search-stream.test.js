'use strict';

const assert = require('assert');
const {
  createResponsesCompactStreamNormalizer,
  extractResponsesSources,
} = require('../../server/proxy/responses-stream');

function sse(data, event = '') {
  return `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`;
}

function compactUpdates(text = '') {
  return String(text || '')
    .split(/\r?\n\r?\n/)
    .map(eventText => eventText
      .split(/\r?\n/)
      .find(line => line.startsWith('data:')))
    .filter(Boolean)
    .map(line => JSON.parse(line.slice(5).trim()));
}

function testResponsesCompactStreamAppendsUniqueWebSearchSourcesBeforeDone() {
  const normalizer = createResponsesCompactStreamNormalizer({
    startedAt: 100,
    now: () => 175,
  });
  const upstream = [
    sse({ type: 'response.output_text.delta', delta: '最新结果' }),
    sse({
      type: 'response.output_text.annotation.added',
      annotation: { type: 'url_citation', url: 'https://example.com/news', title: '新闻来源' },
    }),
    sse({
      type: 'response.output_text.annotation.added',
      annotation: { type: 'url_citation', url: 'https://example.com/news', title: '重复来源' },
    }),
    sse({ type: 'response.completed', response: {} }),
  ].join('');

  const splitAt = Math.floor(upstream.length / 2);
  const output = normalizer.push(upstream.slice(0, splitAt))
    + normalizer.push(upstream.slice(splitAt))
    + normalizer.end();
  const updates = compactUpdates(output);
  const content = updates.map(update => update.d || '').join('');

  assert.match(content, /^最新结果/);
  assert.match(content, /### 来源/);
  assert.match(content, /\[新闻来源\]\(https:\/\/example\.com\/news\)/);
  assert.strictEqual((content.match(/example\.com\/news/g) || []).length, 1);
  assert.strictEqual(updates.filter(update => update.done === 1).length, 1);
  assert.strictEqual(updates.at(-1).done, 1, 'source markdown must be emitted before the terminal update');
  assert.strictEqual(updates.at(-1).rt, 75);
}


function testResponsesCompactStreamRejectsMalformedJsonInsteadOfEmittingDone() {
  const normalizer = createResponsesCompactStreamNormalizer({ startedAt: 0, now: () => 1 });
  assert.throws(() => normalizer.push('data: {bad json}\n\n'), error => error.code === 'RESPONSES_STREAM_INVALID_EVENT');
}

function testResponsesSourcesIncludeDeepSeekActionsPagesAndNestedCitations() {
  const sources = extractResponsesSources({
    output: [
      {
        type: 'web_search_call',
        id: 'srvtoolu_1',
        status: 'completed',
        action: {
          type: 'search',
          sources: [
            { type: 'url', url: 'https://example.com/a', title: '来源 A' },
            { type: 'url', url: 'https://example.com/b', title: '', site_name: '站点 B' },
          ],
        },
        page: { url: 'https://example.com/page', title: '已读页面' },
      },
      {
        type: 'message',
        role: 'assistant',
        content: [{
          type: 'output_text',
          text: '结论',
          annotations: [{
            type: 'url_citation',
            url_citation: { type: 'url_citation', url: 'https://example.com/cite', title: '引用来源' },
          }],
        }],
      },
    ],
  });
  assert.deepStrictEqual(sources, [
    { url: 'https://example.com/a', title: '来源 A' },
    { url: 'https://example.com/b', title: '站点 B' },
    { url: 'https://example.com/page', title: '已读页面' },
    { url: 'https://example.com/cite', title: '引用来源' },
  ]);
}

function testResponsesCompactStreamExtractsDeepSeekReasoningText() {
  const normalizer = createResponsesCompactStreamNormalizer({ startedAt: 100, now: () => 120 });
  const upstream = [
    sse({ type: 'response.reasoning_text.delta', delta: '先核对公开信息。' }),
    sse({ type: 'response.completed', response: {} }),
  ].join('');
  const updates = compactUpdates(normalizer.push(upstream) + normalizer.end());
  assert.strictEqual(updates.map(update => update.r || '').join(''), '先核对公开信息。');
}

module.exports = [
  testResponsesCompactStreamRejectsMalformedJsonInsteadOfEmittingDone,
  testResponsesCompactStreamAppendsUniqueWebSearchSourcesBeforeDone,
  testResponsesSourcesIncludeDeepSeekActionsPagesAndNestedCitations,
  testResponsesCompactStreamExtractsDeepSeekReasoningText,
];
