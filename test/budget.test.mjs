import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply } from '../lib/index.js';
import * as goalEngine from '../lib/core/goal-engine.js';
import {
  buildContinuationSteerPrompt,
  checkGoalBudget,
  createPersistentGoal,
  findActiveGoal,
  findActiveGoalForSession,
  transitionGoalState,
} from '../lib/core/goal-engine.js';
import {
  clearActiveGoalIndex,
  listRecords,
  loadRecord,
  resolveVaultDir,
  saveRecord,
} from '../lib/core/storage.js';
import { createGoalStartTool } from '../lib/tools/goal-start.js';
import { createGoalUsageTool } from '../lib/tools/goal-usage.js';

const DAY_MS = 24 * 60 * 60 * 1000;
let tempRoot;
let previousDataDir;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rf-budget-'));
  previousDataDir = process.env.DSH_RESEARCH_FORGE_DATA;
  process.env.DSH_RESEARCH_FORGE_DATA = path.join(tempRoot, 'global-data');
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.DSH_RESEARCH_FORGE_DATA;
  else process.env.DSH_RESEARCH_FORGE_DATA = previousDataDir;
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function makeWorkspace() {
  const cwd = path.join(tempRoot, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  return cwd;
}

function makeExec(cwd, sessionId) {
  return { agent: { session: { header: { cwd, id: sessionId } } } };
}

function createGoal(cwd, sessionId, overrides = {}) {
  return createPersistentGoal({
    cwd,
    sessionId,
    title: '预算守卫测试',
    objective: '在预算内持续推进',
    ...overrides,
  });
}

function installTurnStopping(cwd, sessionId, agentOverrides = {}) {
  let turnStopping;
  const warnings = [];
  const messages = [];
  const ctx = {
    tools: { register() {} },
    systemPrompt: { section() {}, context() {} },
    on(event, handler) {
      if (event === 'agent/turn-stopping') turnStopping = handler;
    },
    logger: { warn(message) { warnings.push(message); } },
  };
  const agent = {
    session: { header: { cwd, id: sessionId } },
    steer(message) { messages.push(message); },
    ...agentOverrides,
  };
  apply(ctx);
  return { ctx, agent, warnings, messages, run: () => turnStopping({ agent, signal: { aborted: false } }) };
}

test('持久化目标写入预算默认值、累计值与自定义上限', () => {
  const cwd = makeWorkspace();
  const sessionId = 'budget-defaults';
  try {
    const goal = createGoal(cwd, sessionId);
    assert.equal(goal.maxTokens, 200000);
    assert.equal(goal.maxDurationMs, DAY_MS);
    assert.equal(goal.maxCost, 0);
    assert.equal(goal.maxSteerFailures, 3);
    assert.equal(goal.tokensUsed, 0);
    assert.equal(goal.costUsed, 0);
    assert.ok(Number.isFinite(Date.parse(goal.startedAt)));
    assert.equal(goal.lastSteerAt, null);
    assert.equal(goal.consecutiveSteerFailures, 0);
    assert.equal(goal.pauseReason, null);

    const custom = createGoal(cwd, 'budget-custom', {
      maxTokens: 1234,
      maxDurationMs: 5678,
      maxCost: 9.5,
      maxSteerFailures: 5,
    });
    const stored = loadRecord(custom.vaultDir, 'goals', custom.id);
    assert.equal(stored.maxTokens, 1234);
    assert.equal(stored.maxDurationMs, 5678);
    assert.equal(stored.maxCost, 9.5);
    assert.equal(stored.maxSteerFailures, 5);
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
  }
});

test('normalizeGoalBudget 为旧结构回填预算默认值且不产生 NaN', () => {
  const createdAt = '2026-11-27T12:00:00.000Z';
  const now = Date.parse(createdAt);
  const legacy = {
    id: 'legacy-goal-shape',
    title: '旧结构目标',
    objective: '兼容历史数据',
    status: 'active',
    maxIterations: 5,
    steerCount: 0,
    createdAt,
  };

  const normalized = goalEngine.normalizeGoalBudget(legacy);

  assert.equal(normalized, legacy);
  assert.equal(normalized.maxTokens, 200000);
  assert.equal(normalized.maxDurationMs, DAY_MS);
  assert.equal(normalized.maxCost, 0);
  assert.equal(normalized.maxSteerFailures, 3);
  assert.equal(normalized.tokensUsed, 0);
  assert.equal(normalized.costUsed, 0);
  assert.ok(Number.isFinite(Date.parse(normalized.startedAt)));
  assert.equal(normalized.lastSteerAt, null);
  assert.equal(normalized.consecutiveSteerFailures, 0);
  assert.equal(normalized.pauseReason, null);

  const remaining = goalEngine.getGoalBudgetRemaining(normalized, now);
  for (const value of Object.values(remaining)) {
    if (value !== null) assert.ok(Number.isFinite(value));
  }
  assert.equal(goalEngine.checkGoalBudget(normalized, now).ok, true);

  normalized.tokensUsed = 200000;
  assert.equal(goalEngine.checkGoalBudget(normalized, now).type, 'tokens');
});

test('旧结构活跃目标读取仅内存归一化不写盘，后续锁内操作再持久化', async () => {
  const cwd = makeWorkspace();
  const sessionId = 'legacy-active-goal';
  try {
    const goal = createGoal(cwd, sessionId);
    for (const field of [
      'maxTokens',
      'maxDurationMs',
      'maxCost',
      'maxSteerFailures',
      'tokensUsed',
      'costUsed',
      'startedAt',
      'lastSteerAt',
      'consecutiveSteerFailures',
      'pauseReason',
    ]) {
      delete goal[field];
    }
    saveRecord(goal.vaultDir, 'goals', goal);
    const jsonPath = path.join(goal.vaultDir, 'goals', `${goal.id}.json`);
    const markdownPath = path.join(goal.vaultDir, 'goals', `${goal.id}.md`);
    const rawBefore = fs.readFileSync(jsonPath, 'utf8');
    const markdownBefore = fs.readFileSync(markdownPath, 'utf8');
    const mtimeBefore = fs.statSync(jsonPath).mtimeMs;

    const loaded = findActiveGoalForSession(sessionId);
    assert.equal(loaded.maxTokens, 200000);
    assert.equal(loaded.maxDurationMs, DAY_MS);
    assert.equal(loaded.maxCost, 0);
    assert.equal(loaded.maxSteerFailures, 3);
    assert.equal(loaded.tokensUsed, 0);
    assert.equal(loaded.costUsed, 0);
    assert.ok(Number.isFinite(Date.parse(loaded.startedAt)));
    assert.equal(loaded.lastSteerAt, null);
    assert.equal(loaded.consecutiveSteerFailures, 0);
    assert.equal(loaded.pauseReason, null);

    const byCwd = findActiveGoal({ cwd });
    assert.equal(byCwd.id, goal.id);
    assert.equal(byCwd.maxTokens, 200000);
    assert.equal(fs.readFileSync(jsonPath, 'utf8'), rawBefore);
    assert.equal(fs.readFileSync(markdownPath, 'utf8'), markdownBefore);
    assert.equal(fs.statSync(jsonPath).mtimeMs, mtimeBefore);

    loaded.tokensUsed = 200000;
    assert.equal(checkGoalBudget(loaded).type, 'tokens');

    const guard = installTurnStopping(cwd, sessionId, {
      async steer() { throw new Error('legacy steer failure'); },
    });
    await guard.run();
    await guard.run();
    await guard.run();

    const paused = loadRecord(goal.vaultDir, 'goals', goal.id);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.pauseReason, 'steer_failures');
    assert.equal(paused.consecutiveSteerFailures, 3);
    assert.equal(paused.steerCount, 0);
    assert.equal(paused.maxTokens, 200000);
    assert.equal(paused.maxDurationMs, DAY_MS);
    assert.equal(paused.maxCost, 0);
    assert.equal(paused.maxSteerFailures, 3);
    assert.equal(paused.tokensUsed, 0);
    assert.equal(paused.costUsed, 0);
    assert.ok(Number.isFinite(Date.parse(paused.startedAt)));
    assert.equal(paused.lastSteerAt, null);
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
  }
});

test('checkGoalBudget 按迭代、时长、token、cost 顺序检查并支持 0 不限', () => {
  const now = Date.parse('2026-11-27T12:00:00.000Z');
  const base = {
    maxIterations: 3,
    steerCount: 3,
    maxDurationMs: DAY_MS,
    startedAt: new Date(now - DAY_MS).toISOString(),
    maxTokens: 100,
    tokensUsed: 100,
    maxCost: 10,
    costUsed: 10,
  };

  assert.deepEqual(checkGoalBudget(base, now), {
    ok: false,
    code: 'MAX_ITERATIONS',
    type: 'iterations',
    reason: '已达到最大自动续跑轮次上限（3）。',
  });
  assert.equal(checkGoalBudget({ ...base, steerCount: 2 }, now).type, 'duration');
  assert.equal(checkGoalBudget({ ...base, steerCount: 2, maxDurationMs: 0 }, now).type, 'tokens');
  assert.equal(
    checkGoalBudget({ ...base, steerCount: 2, maxDurationMs: 0, maxTokens: 0 }, now).type,
    'cost',
  );
  assert.deepEqual(
    checkGoalBudget({
      maxIterations: 1,
      steerCount: 0,
      maxDurationMs: 0,
      maxTokens: 0,
      maxCost: 0,
    }, now),
    { ok: true, code: null, type: null, reason: '' },
  );
});

test('research_goal_start 校验预算范围并持久化合法配置', async () => {
  const cwd = makeWorkspace();
  const sessionId = 'start-budget-validation';
  try {
    const invalidCases = [
      { maxTokens: -1 },
      { maxDurationMs: -1 },
      { maxCost: -0.01 },
      { maxSteerFailures: 0 },
      { maxSteerFailures: 21 },
    ];
    for (const overrides of invalidCases) {
      const result = await createGoalStartTool().execute({
        title: '非法预算',
        objective: '不应创建',
        ...overrides,
      }, makeExec(cwd, sessionId));
      assert.match(result.content, /INVALID_GOAL_BUDGET/, JSON.stringify(overrides));
    }
    const hostInvalidCases = [
      { maxTokens: Number.POSITIVE_INFINITY },
      { maxTokens: Number.NaN },
      { maxTokens: '100' },
      { maxDurationMs: Number.NaN },
      { maxCost: Number.POSITIVE_INFINITY },
      { maxSteerFailures: 1.5 },
    ];
    for (const overrides of hostInvalidCases) {
      await assert.rejects(
        createGoalStartTool().execute({
          title: '非法预算',
          objective: '不应创建',
          ...overrides,
        }, makeExec(cwd, sessionId)),
        { code: 'INVALID_ARGS' },
      );
    }
    assert.equal(listRecords(resolveVaultDir(cwd), 'goals').length, 0);

    const result = await createGoalStartTool().execute({
      title: '合法预算',
      objective: '创建并保存',
      maxTokens: 0,
      maxDurationMs: 1000,
      maxCost: 2.5,
      maxSteerFailures: 20,
    }, makeExec(cwd, sessionId));
    assert.doesNotMatch(result.content, /INVALID_GOAL_BUDGET/);
    const goal = findActiveGoal({ sessionId, cwd });
    assert.equal(goal.maxTokens, 0);
    assert.equal(goal.maxDurationMs, 1000);
    assert.equal(goal.maxCost, 2.5);
    assert.equal(goal.maxSteerFailures, 20);
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
  }
});

test('turn-stopping 在迭代上限进入 max_iterations_reached 且不 steer', async () => {
  const cwd = makeWorkspace();
  const sessionId = 'iteration-limit';
  try {
    const goal = createGoal(cwd, sessionId, { maxIterations: 1 });
    const guard = installTurnStopping(cwd, sessionId);
    await guard.run();
    await guard.run();

    assert.equal(guard.messages.length, 1);
    const stored = loadRecord(goal.vaultDir, 'goals', goal.id);
    assert.equal(stored.status, 'max_iterations_reached');
    assert.equal(stored.pauseReason, 'maxIterations');
    assert.equal(stored.steerCount, 1);
    assert.ok(guard.warnings.some((message) => message.includes('最大自动续跑上限')));
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
  }
});

for (const scenario of [
  { type: 'duration', pauseReason: 'maxDurationMs', overrides: { maxDurationMs: 1000 }, mutate: (goal) => { goal.startedAt = new Date(Date.now() - 2000).toISOString(); } },
  { type: 'tokens', pauseReason: 'maxTokens', overrides: { maxTokens: 100 }, mutate: (goal) => { goal.tokensUsed = 100; } },
  { type: 'cost', pauseReason: 'maxCost', overrides: { maxCost: 1 }, mutate: (goal) => { goal.costUsed = 1; } },
]) {
  test(`turn-stopping 在 ${scenario.type} 预算耗尽时暂停并记录原因`, async () => {
    const cwd = makeWorkspace();
    const sessionId = `budget-stop-${scenario.type}`;
    try {
      const goal = createGoal(cwd, sessionId, scenario.overrides);
      scenario.mutate(goal);
      saveRecord(goal.vaultDir, 'goals', goal);

      const guard = installTurnStopping(cwd, sessionId);
      await guard.run();

      const stored = loadRecord(goal.vaultDir, 'goals', goal.id);
      assert.equal(stored.status, 'paused');
      assert.equal(stored.pauseReason, scenario.pauseReason);
      assert.equal(stored.steerCount, 0);
      assert.equal(guard.messages.length, 0);
      assert.ok(guard.warnings.some((message) => message.includes(scenario.type)));
    } finally {
      clearActiveGoalIndex({ sessionId, cwd });
    }
  });
}

test('steer 成功后才 await 完成并计数、重置失败次数', async () => {
  const cwd = makeWorkspace();
  const sessionId = 'steer-success';
  try {
    const goal = createGoal(cwd, sessionId);
    goal.consecutiveSteerFailures = 2;
    saveRecord(goal.vaultDir, 'goals', goal);

    let resolveSteer;
    let calls = 0;
    const guard = installTurnStopping(cwd, sessionId, {
      steer() {
        calls += 1;
        return new Promise((resolve) => { resolveSteer = resolve; });
      },
    });
    let settled = false;
    const running = guard.run().then(() => { settled = true; });
    await Promise.resolve();
    assert.equal(calls, 1);
    assert.equal(settled, false);
    assert.equal(loadRecord(goal.vaultDir, 'goals', goal.id).steerCount, 0);

    await new Promise((resolve) => setTimeout(resolve, 25));
    const resolvedAt = Date.now();
    resolveSteer();
    await running;
    const stored = loadRecord(goal.vaultDir, 'goals', goal.id);
    assert.equal(stored.steerCount, 1);
    assert.equal(stored.consecutiveSteerFailures, 0);
    assert.ok(Number.isFinite(Date.parse(stored.lastSteerAt)));
    assert.ok(Date.parse(stored.lastSteerAt) >= resolvedAt);
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
  }
});

test('steer 成功时拒绝旧字符串计数并保持记录不变', async () => {
  const cwd = makeWorkspace();
  const sessionId = 'steer-count-coercion';
  try {
    const goal = createGoal(cwd, sessionId);
    goal.steerCount = '1';
    saveRecord(goal.vaultDir, 'goals', goal);

    const guard = installTurnStopping(cwd, sessionId);
    await guard.run();

    const stored = loadRecord(goal.vaultDir, 'goals', goal.id);
    assert.equal(stored.steerCount, '1');
    assert.ok(guard.warnings.some((message) => message.includes('INVALID_GOAL_BUDGET')));
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
  }
});

test('steer 连续失败默认 3 次熔断暂停且不消耗 steerCount', async () => {
  const cwd = makeWorkspace();
  const sessionId = 'steer-circuit-breaker';
  try {
    const goal = createGoal(cwd, sessionId);
    let calls = 0;
    const guard = installTurnStopping(cwd, sessionId, {
      async steer() {
        calls += 1;
        throw new Error(`steer failed ${calls}`);
      },
    });

    await guard.run();
    let stored = loadRecord(goal.vaultDir, 'goals', goal.id);
    assert.equal(stored.status, 'active');
    assert.equal(stored.consecutiveSteerFailures, 1);
    assert.equal(stored.steerCount, 0);

    await guard.run();
    stored = loadRecord(goal.vaultDir, 'goals', goal.id);
    assert.equal(stored.status, 'active');
    assert.equal(stored.consecutiveSteerFailures, 2);
    assert.equal(stored.steerCount, 0);

    await guard.run();
    stored = loadRecord(goal.vaultDir, 'goals', goal.id);
    assert.equal(stored.status, 'paused');
    assert.equal(stored.pauseReason, 'steer_failures');
    assert.equal(stored.consecutiveSteerFailures, 3);
    assert.equal(stored.steerCount, 0);
    assert.equal(calls, 3);
    assert.ok(guard.warnings.some((message) => message.includes('steer_failures')));
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
  }
});

test('research_goal_usage 累加 token/cost、记录 note 并返回剩余预算', async () => {
  const cwd = makeWorkspace();
  const sessionId = 'usage-accumulation';
  try {
    const goal = createGoal(cwd, sessionId, { maxTokens: 1000, maxCost: 10 });
    const tool = createGoalUsageTool();
    const exec = makeExec(cwd, sessionId);

    const first = await tool.execute({ goalId: goal.id, tokens: 200, cost: 1.25, note: '第一轮' }, exec);
    assert.match(first.content, /tokensUsed=200/);
    assert.match(first.content, /tokensRemaining=800/);
    assert.match(first.content, /costRemaining=8\.75/);

    const second = await tool.execute({ goalId: goal.id, tokens: 50, cost: 0.5, note: '第二轮' }, exec);
    assert.match(second.content, /tokensUsed=250/);
    assert.match(second.content, /costUsed=1\.75/);

    const defaults = await tool.execute({ goalId: goal.id }, exec);
    assert.match(defaults.content, /tokensUsed=250/);
    assert.match(defaults.content, /costUsed=1\.75/);

    const stored = loadRecord(goal.vaultDir, 'goals', goal.id);
    assert.equal(stored.tokensUsed, 250);
    assert.equal(stored.costUsed, 1.75);
    assert.deepEqual(stored.usageNotes.map((entry) => entry.note), ['第一轮', '第二轮']);
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
  }
});

test('research_goal_usage 拒绝非法 token/cost 且不修改累计值', async () => {
  const cwd = makeWorkspace();
  const sessionId = 'usage-invalid';
  try {
    const goal = createGoal(cwd, sessionId);
    const tool = createGoalUsageTool();
    const exec = makeExec(cwd, sessionId);
    await tool.execute({ goalId: goal.id, tokens: 10, cost: 1 }, exec);

    for (const overrides of [
      { tokens: -1 },
      { cost: -1 },
    ]) {
      const result = await tool.execute({ goalId: goal.id, ...overrides }, exec);
      assert.match(result.content, /INVALID_GOAL_USAGE/, JSON.stringify(overrides));
      const stored = loadRecord(goal.vaultDir, 'goals', goal.id);
      assert.equal(stored.tokensUsed, 10);
      assert.equal(stored.costUsed, 1);
    }
    for (const overrides of [
      { tokens: Number.NaN },
      { tokens: Number.POSITIVE_INFINITY },
      { tokens: '10' },
      { tokens: null },
      { cost: Number.NaN },
      { cost: Number.POSITIVE_INFINITY },
      { cost: '1' },
      { cost: null },
    ]) {
      await assert.rejects(
        tool.execute({ goalId: goal.id, ...overrides }, exec),
        { code: 'INVALID_ARGS' },
      );
      const stored = loadRecord(goal.vaultDir, 'goals', goal.id);
      assert.equal(stored.tokensUsed, 10);
      assert.equal(stored.costUsed, 1);
    }
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
  }
});

test('research_goal_usage 未传 goalId 且存在 sessionId 时不回退共享 cwd', async () => {
  const cwd = makeWorkspace();
  const ownerSessionId = 'usage-owner-session';
  const otherSessionId = 'usage-other-session';
  try {
    const goal = createGoal(cwd, ownerSessionId, { maxTokens: 100, maxCost: 10 });
    const result = await createGoalUsageTool().execute(
      { tokens: 25, cost: 2 },
      makeExec(cwd, otherSessionId),
    );

    assert.match(result.content, /没有活跃/);
    const stored = loadRecord(goal.vaultDir, 'goals', goal.id);
    assert.equal(stored.tokensUsed, 0);
    assert.equal(stored.costUsed, 0);
    assert.equal(stored.usageNotes.length, 0);
  } finally {
    clearActiveGoalIndex({ sessionId: ownerSessionId, cwd });
  }
});

test('research_goal_usage 仅允许 active 目标', async () => {
  const cwd = makeWorkspace();
  const sessionId = 'usage-active-only';
  try {
    const goal = createGoal(cwd, sessionId);
    transitionGoalState(goal, 'paused', { sessionId, cwd });
    const result = await createGoalUsageTool().execute({ goalId: goal.id, tokens: 1 }, makeExec(cwd, sessionId));
    assert.match(result.content, /INVALID_GOAL_TRANSITION/);
    assert.equal(loadRecord(goal.vaultDir, 'goals', goal.id).tokensUsed, 0);
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
  }
});

test('recordGoalUsage 累加溢出时抛 INVALID_GOAL_BUDGET 且不写入', () => {
  const cwd = makeWorkspace();
  const sessionId = 'usage-overflow';
  try {
    for (const field of ['tokens', 'cost']) {
      const goal = createGoal(cwd, `${sessionId}-${field}`);
      goal[field === 'tokens' ? 'tokensUsed' : 'costUsed'] = Number.MAX_VALUE;
      const updatedAtBefore = goal.updatedAt;
      saveRecord(goal.vaultDir, 'goals', goal);

      assert.throws(
        () => goalEngine.recordGoalUsage(goal, { [field]: Number.MAX_VALUE }),
        { code: 'INVALID_GOAL_BUDGET' },
      );

      const stored = loadRecord(goal.vaultDir, 'goals', goal.id);
      assert.equal(stored[field === 'tokens' ? 'tokensUsed' : 'costUsed'], Number.MAX_VALUE);
      assert.equal(stored[field === 'tokens' ? 'costUsed' : 'tokensUsed'], 0);
      assert.equal(stored.usageNotes.length, 0);
      assert.equal(stored.updatedAt, updatedAtBefore);
    }
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
  }
});

test('恢复 active 时清除 pauseReason 并持久化', () => {
  const cwd = makeWorkspace();
  const sessionId = 'resume-clears-pause-reason';
  try {
    const goal = createGoal(cwd, sessionId);
    goal.pauseReason = 'maxTokens';
    transitionGoalState(goal, 'paused', { sessionId, cwd });
    assert.equal(loadRecord(goal.vaultDir, 'goals', goal.id).pauseReason, 'maxTokens');

    transitionGoalState(goal, 'active', { sessionId, cwd });

    assert.equal(goal.pauseReason, null);
    assert.equal(loadRecord(goal.vaultDir, 'goals', goal.id).pauseReason, null);
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
  }
});

test('注册第 16 个工具，系统提示词与续跑提示说明预算剩余和失败熔断', async () => {
  const cwd = makeWorkspace();
  const sessionId = 'registration-and-prompts';
  try {
    const goal = createGoal(cwd, sessionId, { maxTokens: 1000, maxCost: 5 });
    goal.tokensUsed = 250;
    goal.costUsed = 1;
    const prompt = buildContinuationSteerPrompt(goal);
    assert.match(prompt, /剩余预算/);
    assert.match(prompt, /token 750 \| cost 4 \|/);

    const tools = [];
    let guidance = '';
    apply({
      tools: { register(tool) { tools.push(tool); } },
      systemPrompt: { section(section) { guidance = section.text; }, context() {} },
      on() {},
    });
    assert.equal(tools.length, 16);
    assert.equal(tools.filter((tool) => tool.name === 'research_goal_usage').length, 1);
    assert.match(guidance, /预算/);
    assert.match(guidance, /熔断/);
    assert.match(guidance, /不是无限续跑|并非无限续跑/);
    assert.match(guidance, /maxTokens[^\n]*0[^\n]*不限/);
    assert.match(guidance, /maxDurationMs[^\n]*0[^\n]*不限/);
    assert.match(guidance, /maxCost[^\n]*0[^\n]*不限/);
    assert.match(guidance, /maxIterations[^\n]*不允许[^\n]*0/);
    assert.match(guidance, /maxSteerFailures[^\n]*不允许[^\n]*0/);
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
  }
});
