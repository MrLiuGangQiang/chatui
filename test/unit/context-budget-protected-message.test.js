'use strict';

const assert = require('assert');
const contextBudget = require('../../shared/config/context-budget');
const chatWorkflow = require('../../client/app/chat-workflow');

function testContextBudgetPreservesSelectedRouteMessage() {
  const selected = { role: 'assistant', content: 'SELECTED_ROUTE_MESSAGE ' + 'x'.repeat(600) };
  const current = { role: 'user', content: 'Current question' };
  const result = contextBudget.applyContextBudget([
    { role: 'system', content: 'system' },
    { role: 'user', content: 'old unrelated turn ' + 'a'.repeat(2200) },
    { role: 'assistant', content: 'old unrelated answer ' + 'b'.repeat(2200) },
    selected,
    current,
  ], { inputBudgetTokens: 400, protectedMessageIndexes: [3] });

  assert.ok(result.messages.some(message => message.content === selected.content), 'the selected route message must remain complete instead of being summarized or truncated');
  assert.ok(result.messages.some(message => message.content === current.content), 'the current user request must remain complete');
  assert.strictEqual(result.requiredOverflow, false);
}

function testContextBudgetKeepsProtectedHistoryInChronologicalOrder() {
  const result = contextBudget.applyContextBudget([
    { role: 'system', content: 'system' },
    { role: 'assistant', content: 'SELECTED_CONTEXT' },
    { role: 'user', content: 'old unrelated turn ' + 'a'.repeat(1800) },
    { role: 'assistant', content: 'old unrelated answer ' + 'b'.repeat(1800) },
    { role: 'user', content: 'RECENT_USER' },
    { role: 'assistant', content: 'RECENT_ASSISTANT' },
    { role: 'user', content: 'CURRENT_REQUEST' },
  ], { inputBudgetTokens: 300, protectedMessageIndexes: [1] });

  const contents = result.messages.map(message => String(message.content || ''));
  assert.ok(!contents.some(content => content.startsWith('old unrelated turn')), 'ordinary old history should be removed first instead of being retained verbatim');
  assert.ok(contents.indexOf('SELECTED_CONTEXT') < contents.indexOf('RECENT_USER'), 'a protected message must keep its original chronological position');
  assert.ok(contents.indexOf('RECENT_USER') < contents.indexOf('CURRENT_REQUEST'));
}

function testContextBudgetNeverBackfillsOlderHistoryAfterNewerOverflow() {
  const system = { role: 'system', content: 'system' };
  const older = [
    { role: 'user', content: 'OLDER_SMALL_USER' },
    { role: 'assistant', content: 'OLDER_SMALL_ASSISTANT' },
  ];
  const newer = [
    { role: 'user', content: 'NEWER_LARGE_USER ' + 'n'.repeat(600) },
    { role: 'assistant', content: 'NEWER_LARGE_ASSISTANT ' + 'a'.repeat(600) },
  ];
  const current = { role: 'user', content: 'CURRENT_REQUEST' };
  const budget = contextBudget.estimateMessagesTokens([system, current])
    + contextBudget.estimateMessagesTokens(older)
    + 8;

  const result = contextBudget.applyContextBudget(
    [system, ...older, ...newer, current],
    { inputBudgetTokens: budget, summarizeOmitted: false },
  );
  const serialized = JSON.stringify(result.messages);

  assert.ok(serialized.includes('CURRENT_REQUEST'));
  assert.ok(!serialized.includes('NEWER_LARGE_USER'), 'the newer turn must be omitted when it exceeds the remaining budget');
  assert.ok(!serialized.includes('OLDER_SMALL_USER'), 'older history must not jump ahead of a newer turn that was omitted');
  assert.ok(!serialized.includes('OLDER_SMALL_ASSISTANT'), 'older history must not be backfilled after a newer turn is omitted');
  assert.strictEqual(result.omittedCount, 4, 'the omitted newer turn and all older turns must stay omitted');
}
function testRequiredContextOverflowFailsWithoutSemanticTruncation() {
  const currentContent = `ORIGINAL_REQUIREMENT_KEEP_THIS_PREFIX\n\n[附件]\n${'z'.repeat(5000)}`;
  const messages = [
    { role: 'system', content: 'system' },
    { role: 'user', content: currentContent },
  ];
  const result = contextBudget.applyContextBudget(messages, { inputBudgetTokens: 200 });

  assert.strictEqual(result.requiredOverflow, true);
  assert.strictEqual(result.truncatedCurrentUser, false);
  assert.strictEqual(result.messages.at(-1).content, currentContent, 'the current request must never be silently tail-truncated');
  assert.throws(
    () => contextBudget.applyContextBudgetToChatPayload({ messages }, { inputBudgetTokens: 200 }),
    error => error?.code === 'CONTEXT_REQUIRED_CONTENT_TOO_LARGE' && error?.statusCode === 400,
  );
}

function testInputFileDataCountsTowardContextBudget() {
  const fileData = 'data:application/pdf;base64,' + 'A'.repeat(8000);
  const result = contextBudget.applyContextBudget([
    { role: 'user', content: [{ type: 'input_file', filename: 'report.pdf', file_data: fileData }] },
  ], { inputBudgetTokens: 200 });
  assert.strictEqual(result.requiredOverflow, true, 'native file payloads must not bypass the context budget');
}

function testExplicitQuoteIsProtectedAndOverflowFailsClosed() {
  const workflow = chatWorkflow.createChatWorkflow({ state: {}, applyContextBudget: contextBudget.applyContextBudget });
  assert.strictEqual(workflow.protectedContextMessageCount({ quotedMessage: { role: 'assistant' } }), 1, 'an explicit quote is required execution context');
  assert.deepStrictEqual(workflow.protectedHistoryIndexes([
    { role: 'user', content: 'quoted body' },
    { role: 'user', content: 'current question' },
  ], 1), [0]);

  assert.throws(
    () => workflow.applyOutboundContextBudget([
      { role: 'user', content: `QUOTED_REQUIRED ${'q'.repeat(5000)}` },
      { role: 'user', content: 'CURRENT_REQUIRED' },
    ], { context: { windowTokens: 250 } }, { quotedMessage: { role: 'assistant' } }),
    error => error?.code === 'CONTEXT_REQUIRED_CONTENT_TOO_LARGE',
  );
}

function testContextBudgetDropsOldestToolPairsWithoutOrphaningCalls() {
  const system = { role: 'system', content: 'system' };
  const current = { role: 'user', content: 'CURRENT_REQUEST' };
  const oldCall = { type: 'function_call', call_id: 'old_call', name: 'lookup', arguments: '{}' };
  const oldOutput = { type: 'function_call_output', call_id: 'old_call', output: 'OLD_RESULT ' + 'o'.repeat(800) };
  const newCall = { type: 'function_call', call_id: 'new_call', name: 'lookup', arguments: '{}' };
  const newOutput = { type: 'function_call_output', call_id: 'new_call', output: 'NEW_RESULT' };
  const budget = contextBudget.estimateMessagesTokens([system, current, newCall, newOutput]) + 8;
  const result = contextBudget.applyContextBudget(
    [system, current, oldCall, oldOutput, newCall, newOutput],
    { inputBudgetTokens: budget, summarizeOmitted: false },
  );
  const callIds = result.messages.map(item => item.call_id).filter(Boolean);

  assert.strictEqual(result.requiredOverflow, false);
  assert.ok(!callIds.includes('old_call'), 'an old tool call and its output must be dropped together');
  assert.strictEqual(callIds.filter(id => id === 'new_call').length, 2, 'the newest complete tool pair must remain');
  assert.ok(result.finalEstimatedTokens <= budget);
}

function testContextBudgetTrimsNewestToolOutputToFit() {
  const system = { role: 'system', content: 'system' };
  const current = { role: 'user', content: 'CURRENT_REQUEST' };
  const call = { type: 'function_call', call_id: 'latest_call', name: 'lookup', arguments: '{}' };
  const output = { type: 'function_call_output', call_id: 'latest_call', output: 'x'.repeat(5000) };
  const budget = contextBudget.estimateMessagesTokens([system, current, call]) + 120;
  const result = contextBudget.applyContextBudget(
    [system, current, call, output],
    { inputBudgetTokens: budget, summarizeOmitted: false },
  );
  const keptOutput = result.messages.find(item => item.type === 'function_call_output');
  const keptCall = result.messages.find(item => item.type === 'function_call');

  assert.strictEqual(result.requiredOverflow, false);
  assert.ok(keptCall && keptCall.call_id === 'latest_call');
  assert.ok(keptOutput && keptOutput.call_id === 'latest_call');
  assert.ok(keptOutput.output.includes('工具结果超出上下文预算'));
  assert.ok(result.finalEstimatedTokens <= budget);
}

function testContextBudgetKeepsOptionalSummaryOutOfRecentTurns() {
  const block = '<history_summary>\n' + '旧背景'.repeat(400) + '\n</history_summary>';
  const system = { role: 'system', content: 'CORE_RULES\n\n' + block };
  const recent = [
    { role: 'user', content: 'recent question' },
    { role: 'assistant', content: 'recent answer' },
    { role: 'user', content: 'current question' },
  ];
  const baseCost = contextBudget.estimateMessagesTokens([{ role: 'system', content: 'CORE_RULES' }, ...recent]);
  const tight = contextBudget.applyContextBudget([system, ...recent], {
    inputBudgetTokens: baseCost + 8,
    optionalSystemBlocks: [block],
    summarizeOmitted: false,
  });
  const tightJson = JSON.stringify(tight.messages);
  assert.ok(tightJson.includes('CORE_RULES'));
  assert.ok(!tightJson.includes('旧背景旧背景'), 'an optional summary must not displace recent complete turns');
  assert.deepStrictEqual(tight.messages.slice(-3), recent);

  const roomy = contextBudget.applyContextBudget([system, ...recent], {
    inputBudgetTokens: contextBudget.estimateMessagesTokens([system, ...recent]) + 8,
    optionalSystemBlocks: [block],
    summarizeOmitted: false,
  });
  assert.ok(JSON.stringify(roomy.messages).includes('旧背景旧背景'), 'a summary that fits must be restored');
}

function testContextBudgetHonorsMessageLimitWithoutBackfillingOlderTurns() {
  const messages = [
    { role: 'system', content: 'system' },
    { role: 'user', content: 'old question' },
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: 'recent question' },
    { role: 'assistant', content: 'recent answer' },
    { role: 'user', content: 'current question' },
  ];
  const result = contextBudget.applyContextBudget(messages, { inputBudgetTokens: 10000, maxMessages: 4 });
  const contents = result.messages.map(message => message.content);
  assert.deepStrictEqual(contents, ['system', 'recent question', 'recent answer', 'current question']);
  assert.strictEqual(result.requiredOverflow, false);
}

function testContextBudgetSharesRequiredParallelToolOutputBudget() {
  const system = { role: 'system', content: 'system' };
  const current = { role: 'user', content: 'CURRENT_REQUEST' };
  const callA = { type: 'function_call', call_id: 'a', name: 'read', arguments: '{}' };
  const callB = { type: 'function_call', call_id: 'b', name: 'read', arguments: '{}' };
  const outputA = { type: 'function_call_output', call_id: 'a', output: 'A_RESULT ' + 'x'.repeat(20000) };
  const outputB = { type: 'function_call_output', call_id: 'b', output: 'B_RESULT' };
  const fixed = contextBudget.estimateMessagesTokens([system, current, callA, callB]);
  const budget = fixed + 320;
  const result = contextBudget.applyContextBudget(
    [system, current, callA, callB, outputA, outputB],
    { inputBudgetTokens: budget, requiredToolGroups: [[2, 3, 4, 5]], summarizeOmitted: false },
  );
  assert.strictEqual(result.requiredOverflow, false);
  assert.deepStrictEqual(result.messages.filter(item => item.call_id).map(item => item.call_id), ['a', 'b', 'a', 'b']);
  const keptA = result.messages.find(item => item.type === 'function_call_output' && item.call_id === 'a');
  const keptB = result.messages.find(item => item.type === 'function_call_output' && item.call_id === 'b');
  assert.match(keptA.output, /^A_RESULT .*已截断/s);
  assert.strictEqual(keptB.output, 'B_RESULT');
  assert.ok(result.finalEstimatedTokens <= budget);
}
module.exports = [
  testContextBudgetKeepsOptionalSummaryOutOfRecentTurns,
  testContextBudgetHonorsMessageLimitWithoutBackfillingOlderTurns,
  testContextBudgetSharesRequiredParallelToolOutputBudget,
  testContextBudgetPreservesSelectedRouteMessage,
  testContextBudgetKeepsProtectedHistoryInChronologicalOrder,
  testContextBudgetNeverBackfillsOlderHistoryAfterNewerOverflow,
  testRequiredContextOverflowFailsWithoutSemanticTruncation,
  testInputFileDataCountsTowardContextBudget,
  testExplicitQuoteIsProtectedAndOverflowFailsClosed,
  testContextBudgetDropsOldestToolPairsWithoutOrphaningCalls,
  testContextBudgetTrimsNewestToolOutputToFit,
];
