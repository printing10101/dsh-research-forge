import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply, mirrorNativeGoalForAgent, setNativeGoalsService } from '../lib/index.js';
import { createPersistentGoal, mirrorNativeGoal } from '../lib/core/goal-engine.js';
import { clearActiveGoalIndex, listRecords, loadRecord } from '../lib/core/storage.js';

let dataRoot;
let previousDataDir;

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rf-bridge-'));
  previousDataDir = process.env.DSH_RESEARCH_FORGE_DATA;
  process.env.DSH_RESEARCH_FORGE_DATA = path.join(dataRoot, 'global-data');
  setNativeGoalsService(null);
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.DSH_RESEARCH_FORGE_DATA;
  else process.env.DSH_RESEARCH_FORGE_DATA = previousDataDir;
  setNativeGoalsService(null);
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

function workspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rf-bridge-ws-'));
}

function nativeView(overrides = {}) {
  return {
    id: 'goal_native_1', revision: 3, objective: '基于当前目录实验数据写出论文初稿并盲评达标',
    phase: 'active', roundsStarted: 2, maxGoalRounds: 256, activation: 'armed', ...overrides,
  };
}

test('mirrorNativeGoal：active 原生目标被镜像为科研目标，带来源与原生引用，且幂等', () => {
  const cwd = workspace();
  try {
    const goal = mirrorNativeGoal({ cwd, sessionId: 'sess-1', nativeGoal: nativeView() });
    assert.ok(goal, '应创建镜像目标');
    assert.equal(goal.status, 'active');
    assert.equal(goal.source, 'dsh-native-goal');
    assert.equal(goal.nativeGoal.id, 'goal_native_1');
    assert.equal(goal.nativeGoal.revision, 3);
    assert.equal(goal.sessionId, 'sess-1');
    assert.match(goal.title, /镜像原生目标/);
    const stored = loadRecord(goal.vaultDir, 'goals', goal.id);
    assert.equal(stored.source, 'dsh-native-goal');
    assert.ok(fs.existsSync(path.join(goal.vaultDir, 'goals', `${goal.id}.md`)));

    const again = mirrorNativeGoal({ cwd, sessionId: 'sess-1', nativeGoal: nativeView({ revision: 4 }) });
    assert.equal(again.id, goal.id, '同一原生目标不重复创建');
    assert.equal(listRecords(goal.vaultDir, 'goals').length, 1);
  } finally {
    clearActiveGoalIndex({ sessionId: 'sess-1', cwd });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('mirrorNativeGoal：非 active 或空目标返回 null；已有科研目标时返回该目标而不新建', () => {
  const cwd = workspace();
  try {
    assert.equal(mirrorNativeGoal({ cwd, sessionId: 's', nativeGoal: nativeView({ phase: 'paused' }) }), null);
    assert.equal(mirrorNativeGoal({ cwd, sessionId: 's', nativeGoal: nativeView({ objective: '  ' }) }), null);
    assert.equal(mirrorNativeGoal({ cwd, sessionId: 's', nativeGoal: null }), null);

    const existing = createPersistentGoal({ cwd, sessionId: 's', title: '已有目标', objective: 'x' });
    const mirrored = mirrorNativeGoal({ cwd, sessionId: 's', nativeGoal: nativeView() });
    assert.equal(mirrored.id, existing.id);
    assert.equal(listRecords(existing.vaultDir, 'goals').length, 1);
  } finally {
    clearActiveGoalIndex({ sessionId: 's', cwd });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('mirrorNativeGoalForAgent：没有原生目标服务或目标非 active 时安全返回 null', () => {
  const cwd = workspace();
  const agent = { session: { header: { cwd, id: 's' } } };
  setNativeGoalsService(null);
  assert.equal(mirrorNativeGoalForAgent({ agent, sessionId: 's', cwd }), null);
  setNativeGoalsService({ get: () => undefined });
  assert.equal(mirrorNativeGoalForAgent({ agent, sessionId: 's', cwd }), null);
  setNativeGoalsService({ get: () => nativeView({ phase: 'complete' }) });
  assert.equal(mirrorNativeGoalForAgent({ agent, sessionId: 's', cwd }), null);
  setNativeGoalsService({ get() { throw new Error('boom'); } });
  const warnings = [];
  assert.equal(mirrorNativeGoalForAgent({ agent, sessionId: 's', cwd, logger: { warn: (m) => warnings.push(m) } }), null);
  assert.match(warnings[0], /原生目标镜像失败/);
  assert.equal(listRecords(path.join(cwd, '.research-forge'), 'goals').length, 0);
  fs.rmSync(cwd, { recursive: true, force: true });
});

test('turn-stopping：模型只调了内置 create_goal 时，守卫自动镜像原生目标并接管续跑', async () => {
  const cwd = workspace();
  const sessionId = 'bridge-session';
  let turnStopping;
  const messages = [];
  const ctx = {
    tools: { register() {} },
    systemPrompt: { section() {}, context() {} },
    logger: { warn() {}, info() {} },
    inject(deps, callback) {
      if (Array.isArray(deps) && deps.includes('goals')) callback({ goals: { get: () => nativeView() } });
    },
    on(event, handler) {
      if (event === 'agent/turn-stopping') turnStopping = handler;
    },
  };
  const agent = {
    session: { header: { cwd, id: sessionId } },
    steer(message) { messages.push(message); },
  };
  try {
    apply(ctx);
    assert.equal(listRecords(path.join(cwd, '.research-forge'), 'goals').length, 0, '未触发前不创建目标');

    await turnStopping({ agent, signal: { aborted: false } });
    const goals = listRecords(path.join(cwd, '.research-forge'), 'goals');
    assert.equal(goals.length, 1, '回合结束时镜像出一个科研目标');
    assert.equal(goals[0].source, 'dsh-native-goal');
    assert.equal(goals[0].nativeGoal.id, 'goal_native_1');
    assert.equal(messages.length, 1, '接管后立即续跑一次');
    assert.ok(!messages[0].content[0].text.includes(undefined));

    await turnStopping({ agent, signal: { aborted: false } });
    assert.equal(listRecords(path.join(cwd, '.research-forge'), 'goals').length, 1, '再次触发不重复镜像');
    assert.equal(messages.length, 2);
    assert.equal(loadRecord(goals[0].vaultDir ?? path.join(cwd, '.research-forge'), 'goals', goals[0].id).steerCount, 2);
  } finally {
    setNativeGoalsService(null);
    clearActiveGoalIndex({ sessionId, cwd });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('turn-stopping：宿主没有 dsh-goal 服务时桥接静默禁用，不抛错', async () => {
  const cwd = workspace();
  const sessionId = 'no-goal-service';
  let turnStopping;
  const ctx = {
    tools: { register() {} },
    systemPrompt: { section() {}, context() {} },
    logger: { warn() {}, info() {} },
    on(event, handler) { if (event === 'agent/turn-stopping') turnStopping = handler; },
  };
  const agent = { session: { header: { cwd, id: sessionId } }, steer() { assert.fail('不应续跑'); } };
  try {
    apply(ctx);
    await turnStopping({ agent, signal: { aborted: false } });
    assert.equal(listRecords(path.join(cwd, '.research-forge'), 'goals').length, 0);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
