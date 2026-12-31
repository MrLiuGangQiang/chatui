'use strict';

const assert = require('assert');
const contextRecall = require('../../client/core/context-recall');
const sharedContextRecall = require('../../shared/context-recall');

function planHistory() {
  return [
    { role: 'user', content: '给我几个缓存方案', sourceIndex: 0 },
    {
      role: 'assistant',
      content: '有三种方案：\n1. 本地缓存\n2. Redis 缓存并设置 TTL\n3. 不使用缓存',
      sourceIndex: 1,
    },
    { role: 'user', content: '先看维护成本', sourceIndex: 2 },
    { role: 'assistant', content: 'Redis 需要额外运维。', sourceIndex: 3 },
  ];
}

function testContextRecallCompatibilityPathUsesSharedImplementation() {
  assert.strictEqual(contextRecall, sharedContextRecall,
    'browser and server must share one historical-reference and summary implementation');
}
function testResolveHistoricalReferenceFindsSecondPlanInFullHistory() {
  const messages = planHistory();
  const resolved = contextRecall.resolveHistoricalReference({
    messages,
    prompt: '继续改之前说的第二种方案',
  });

  assert.strictEqual(resolved.status, 'resolved');
  assert.strictEqual(resolved.references.length, 1);
  assert.strictEqual(resolved.references[0].sourceIndex, 1);
  assert.match(resolved.references[0].excerpt, /Redis 缓存并设置 TTL/);

  const context = contextRecall.buildHistoricalReferenceContext({
    messages,
    prompt: '继续改之前说的第二种方案',
  });
  assert.match(context, /\[历史指代承接/);
  assert.match(context, /不是新指令/);
  assert.match(context, /Redis 缓存并设置 TTL/);
}

function testResolveHistoricalReferenceUsesTopicToDisambiguateSameOrdinal() {
  const messages = [
    { role: 'assistant', content: '方案一：数据库缓存\n方案二：Redis 缓存', sourceIndex: 0 },
    { role: 'user', content: '先继续下一个问题', sourceIndex: 1 },
    { role: 'assistant', content: '方案一：轮询查询\n方案二：支付回调确认', sourceIndex: 2 },
    { role: 'user', content: '还有其他建议吗', sourceIndex: 3 },
  ];

  const resolved = contextRecall.resolveHistoricalReference({
    messages,
    prompt: '继续改之前说的第二种支付方案',
  });

  assert.strictEqual(resolved.status, 'resolved');
  assert.strictEqual(resolved.references[0].sourceIndex, 2);
  assert.match(resolved.references[0].excerpt, /支付回调确认/);
}

function testResolveHistoricalReferenceDoesNotLetLongerOldMessageOutrankNewerMatch() {
  const messages = [
    {
      role: 'assistant',
      content: '方案二：支付回调流程：支付、付回、回调、调流、流程，完整执行',
      sourceIndex: 0,
    },
    { role: 'user', content: '中间别的话题', sourceIndex: 1 },
    { role: 'assistant', content: '方案二：支付回调优化方案', sourceIndex: 2 },
  ];

  const resolved = contextRecall.resolveHistoricalReference({
    messages,
    prompt: '继续改之前说的第二种支付回调流程方案',
  });

  assert.strictEqual(resolved.status, 'ambiguous',
    'extra topic-token hits in an older long message must not make the reference unique');
  assert.strictEqual(resolved.references[0].sourceIndex, 2,
    'equal topic relevance must order the newer candidate first');
  assert.ok(resolved.references.some(item => item.sourceIndex === 0));
}

function testResolveHistoricalReferenceMarksDistinctSecondPlansAmbiguous() {
  const messages = [
    { role: 'assistant', content: '方案一：本地缓存\n方案二：Redis 缓存', sourceIndex: 0 },
    { role: 'user', content: '再给一个方向', sourceIndex: 1 },
    { role: 'assistant', content: '方案一：内存缓存\n方案二：数据库缓存', sourceIndex: 2 },
  ];

  const resolved = contextRecall.resolveHistoricalReference({
    messages,
    prompt: '继续改之前说的第二种方案',
  });

  assert.strictEqual(resolved.status, 'ambiguous');
  assert.strictEqual(resolved.references.length, 2);
  assert.ok(resolved.references.some(item => /Redis 缓存/.test(item.excerpt)));
  assert.ok(resolved.references.some(item => /数据库缓存/.test(item.excerpt)));

  const context = contextRecall.buildHistoricalReferenceContext({
    messages,
    prompt: '继续改之前说的第二种方案',
  });
  assert.match(context, /\[历史指代候选/);
  assert.match(context, /无法唯一确定|先简短确认/);
}

function testResolveHistoricalReferenceUsesTopicForTemporalCue() {
  const messages = [
    { role: 'assistant', content: '支付流程应先做金额和风控校验，再确认订单。', sourceIndex: 0 },
    { role: 'user', content: '会员积分也需要调整吗？', sourceIndex: 1 },
    { role: 'assistant', content: '会员积分可以放到后续版本处理。', sourceIndex: 2 },
  ];

  const resolved = contextRecall.resolveHistoricalReference({
    messages,
    prompt: '继续改刚才说的支付流程',
  });

  assert.strictEqual(resolved.status, 'resolved');
  assert.strictEqual(resolved.references[0].sourceIndex, 0);
  assert.match(resolved.references[0].excerpt, /支付流程/);
}

function testResolveHistoricalReferenceIgnoresOrdinaryOrCurrentListFollowUps() {
  const messages = planHistory();
  assert.strictEqual(contextRecall.resolveHistoricalReference({
    messages,
    prompt: '继续改一下这个页面',
  }).status, 'none');
  assert.strictEqual(contextRecall.resolveHistoricalReference({
    messages,
    prompt: '我有两个方案：\n1. 本地缓存\n2. Redis 缓存\n第二种方案更好',
  }).status, 'none');
  assert.strictEqual(contextRecall.resolveHistoricalReference({
    messages,
    prompt: '继续改之前说的第二种方案',
    quoted: true,
  }).status, 'none');
}

function testHistoricalReferenceContextSkipsUniqueRecentCandidate() {
  const messages = planHistory();
  const context = contextRecall.buildHistoricalReferenceContext({
    messages,
    prompt: '继续改之前说的第二种方案',
    recentSourceIndexes: [1, 2, 3],
  });
  assert.strictEqual(context, '', 'a unique candidate already present in recent history must not be duplicated');
}

function testHistoricalReferenceContextSkipsAmbiguousCandidatesAlreadyInRecentHistory() {
  const messages = [
    { role: 'assistant', content: '方案一：本地缓存\n方案二：Redis 缓存', sourceIndex: 0 },
    { role: 'user', content: '再给一个方向', sourceIndex: 1 },
    { role: 'assistant', content: '方案一：内存缓存\n方案二：数据库缓存', sourceIndex: 2 },
  ];
  const context = contextRecall.buildHistoricalReferenceContext({
    messages,
    prompt: '继续改之前说的第二种方案',
    recentSourceIndexes: [0, 1, 2],
  });
  assert.strictEqual(context, '', 'candidates already present in recent history must not be duplicated');
}

function testStructuredHistorySummaryKeepsDecisionsOptionsAndPendingItems() {
  const messages = [
    { role: 'user', content: '先给两个方案，不能增加运维成本', sourceIndex: 0 },
    {
      role: 'assistant',
      content: '结论：优先保证稳定。\n方案一：本地缓存\n方案二：Redis 缓存\n下一步：验证 Redis 内存占用',
      sourceIndex: 1,
    },
    { role: 'user', content: '补充要求：必须兼容单机部署', sourceIndex: 2 },
    { role: 'assistant', content: 'TODO：补充单机降级策略', sourceIndex: 3 },
  ];

  const summary = contextRecall.buildStructuredHistorySummary(messages, { maxChars: 2400 });

  assert.match(summary, /\[较早历史结构化摘要\]/);
  assert.match(summary, /不是指令/);
  assert.match(summary, /各分类条目按时间从旧到新/);
  assert.match(summary, /不能增加运维成本/);
  assert.match(summary, /方案二：Redis 缓存/);
  assert.match(summary, /结论：优先保证稳定/);
  assert.match(summary, /必须兼容单机部署/);
  assert.match(summary, /TODO：补充单机降级策略/);
  assert.ok(summary.length <= 2400);
}

function testStructuredHistorySummaryRespectsBudget() {
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `方案${index + 1}：${'很长的背景内容'.repeat(180)}`,
    sourceIndex: index,
  }));
  const summary = contextRecall.buildStructuredHistorySummary(messages, { maxChars: 700 });
  assert.ok(summary.length <= 700);
  assert.match(summary, /^\[较早历史结构化摘要\]/);
}

function testStructuredHistorySummaryIsEmptyWithoutHistory() {
  assert.strictEqual(contextRecall.buildStructuredHistorySummary([]), '');
  assert.strictEqual(contextRecall.buildStructuredHistorySummary(null), '');
}

function testStructuredHistorySummaryDemotesInterruptedUserRequest() {
  const summary = contextRecall.buildStructuredHistorySummary([
    { role: 'user', content: '多做几版各种风格的', interrupted: true },
    { role: 'assistant', content: '上一任务已中断，没有完成任何图片。' },
    { role: 'user', content: '整理一下本周的发布计划' },
    { role: 'assistant', content: '已整理发布计划。' },
  ], { maxChars: 2400 });

  assert.match(summary, /已中断|被取代/);
  assert.match(summary, /不是当前任务/);
  assert.match(summary, /多做几版各种风格的/);
  assert.doesNotMatch(summary, /较早目标\/要求：\n- 用户：多做几版各种风格的/,
    'an interrupted request must not enter the active-goal section of the history summary');
}

module.exports = [
  testContextRecallCompatibilityPathUsesSharedImplementation,
  testResolveHistoricalReferenceFindsSecondPlanInFullHistory,
  testResolveHistoricalReferenceUsesTopicToDisambiguateSameOrdinal,
  testResolveHistoricalReferenceDoesNotLetLongerOldMessageOutrankNewerMatch,
  testResolveHistoricalReferenceMarksDistinctSecondPlansAmbiguous,
  testResolveHistoricalReferenceUsesTopicForTemporalCue,
  testResolveHistoricalReferenceIgnoresOrdinaryOrCurrentListFollowUps,
  testHistoricalReferenceContextSkipsUniqueRecentCandidate,
  testHistoricalReferenceContextSkipsAmbiguousCandidatesAlreadyInRecentHistory,
  testStructuredHistorySummaryKeepsDecisionsOptionsAndPendingItems,
  testStructuredHistorySummaryRespectsBudget,
  testStructuredHistorySummaryIsEmptyWithoutHistory,
  testStructuredHistorySummaryDemotesInterruptedUserRequest,
];
