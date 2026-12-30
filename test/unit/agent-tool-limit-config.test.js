'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const contract = require('../../shared/agent-contract');

const ROOT = path.resolve(__dirname, '../..');
const CONFIG_PATH = path.join(ROOT, 'server', 'config');

function readConfiguredLimits(overrides = {}) {
  const env = { ...process.env };
  for (const key of [
    'CHATUI_AGENT_MAX_TOOL_CALLS',
    'CHATUI_AGENT_MAX_TOOL_ACTIONS',
    'AGENT_MAX_TOOL_CALLS',
    'AGENT_MAX_TOOL_ACTIONS',
  ]) delete env[key];
  Object.assign(env, overrides);
  const script = `const config = require(${JSON.stringify(CONFIG_PATH)}); process.stdout.write(JSON.stringify({ calls: config.AGENT_MAX_TOOL_CALLS, actions: config.AGENT_MAX_TOOL_ACTIONS }));`;
  const result = spawnSync(process.execPath, ['-e', script], { cwd: ROOT, env, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr || result.stdout || 'config process failed');
  return JSON.parse(result.stdout);
}

async function testAgentToolLimitsReadFromEnvironment() {
  assert.deepStrictEqual(readConfiguredLimits(), { calls: 64, actions: 64 });
  assert.deepStrictEqual(
    readConfiguredLimits({ CHATUI_AGENT_MAX_TOOL_CALLS: '96' }),
    { calls: 96, actions: 96 },
    'one configured tool limit must also cover the companion budget',
  );
  assert.deepStrictEqual(
    readConfiguredLimits({ CHATUI_AGENT_MAX_TOOL_ACTIONS: '128' }),
    { calls: 128, actions: 128 },
    'the per-task tool limit must be configurable from Docker environment variables',
  );
  assert.deepStrictEqual(
    readConfiguredLimits({ CHATUI_AGENT_MAX_TOOL_CALLS: '40', CHATUI_AGENT_MAX_TOOL_ACTIONS: '96' }),
    { calls: 40, actions: 96 },
    'separate per-response and per-task limits must be honored together',
  );
  assert.deepStrictEqual(
    readConfiguredLimits({ CHATUI_AGENT_MAX_TOOL_CALLS: '9999' }),
    { calls: contract.AGENT_TOOL_LIMIT_MAX, actions: contract.AGENT_TOOL_LIMIT_MAX },
    'configured limits must stay within the contract ceiling',
  );
  assert.deepStrictEqual(
    readConfiguredLimits({ CHATUI_AGENT_MAX_TOOL_ACTIONS: 'not-a-number' }),
    { calls: 64, actions: 64 },
    'invalid environment values must fall back to defaults',
  );
  assert.deepStrictEqual(
    readConfiguredLimits({ AGENT_MAX_TOOL_ACTIONS: '128' }),
    { calls: 128, actions: 128 },
    'the legacy unprefixed per-task variable must be honored',
  );
  assert.deepStrictEqual(
    readConfiguredLimits({ AGENT_MAX_TOOL_CALLS: '80' }),
    { calls: 80, actions: 80 },
    'the legacy unprefixed environment alias must remain supported',
  );
}

module.exports = [testAgentToolLimitsReadFromEnvironment];
