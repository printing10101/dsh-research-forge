import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply } from '../lib/index.js';
import * as goalEngine from '../lib/core/goal-engine.js';
import {
  buildContinuationSteerPrompt,
  checkGoalCompletion,
  createPersistentGoal,
  evaluateBlindReview,
  findActiveGoal,
} from '../lib/core/goal-engine.js';
import { buildAuditCard, renderAuditMarkdown } from '../lib/core/audit-engine.js';
import { runStructuralAnalogy } from '../lib/core/analogy-engine.js';
import * as storage from '../lib/core/storage.js';
import { clearActiveGoalIndex, listRecords, loadRecord, resolveVaultDir } from '../lib/core/storage.js';
import { initProject } from '../lib/core/project-store.js';
import { createAuditPaperTool } from '../lib/tools/audit-paper.js';
import { createGoalStartTool } from '../lib/tools/goal-start.js';
import { createGoalReviewTool } from '../lib/tools/goal-review.js';
import { createGoalStatusTool } from '../lib/tools/goal-status.js';

function makeTempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rf-test-'));
}

function makeExec(cwd, sessionId) {
  return { agent: { session: { header: { cwd, id: sessionId } } } };
}

function perfectReview(overrides = {}) {
  return {
    noveltyAndFraming: 23,
    methodologyRigor: 23,
    experimentAndLeakage: 23,
    writingAndFigures: 14,
    reproducibility: 10,
    criticalFlaws: [],
    requiredFixes: [],
    summary: '交付物完整且可复现。',
    ...overrides,
  };
}

function assertGoalError(fn, code, extra = () => {}, name = 'GoalStateError') {
  assert.throws(fn, (error) => {
    assert.equal(error.name, name);
    assert.equal(error.code, code);
    extra(error);
    return true;
  });
}

let dataRoot;
let previousDataDir;

beforeEach(() => {
  dataRoot = makeTempWorkspace();
  previousDataDir = process.env.DSH_RESEARCH_FORGE_DATA;
  process.env.DSH_RESEARCH_FORGE_DATA = path.join(dataRoot, 'global-data');
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.DSH_RESEARCH_FORGE_DATA;
  else process.env.DSH_RESEARCH_FORGE_DATA = previousDataDir;
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

test('自动续跑守卫应保存续跑状态并 steer，不得因缺少渲染函数静默跳过', async () => {
  const cwd = makeTempWorkspace();
  const sessionId = 'turn-stopping-session';
  let turnStopping;
  const warnings = [];
  const steeredMessages = [];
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
    steer(message) { steeredMessages.push(message); },
  };

  try {
    const goal = createPersistentGoal({ cwd, sessionId, title: '续跑守卫回归', objective: '未达标时继续推进' });
    apply(ctx);
    await turnStopping({ agent, signal: { aborted: false } });

    assert.equal(steeredMessages.length, 1);
    assert.ok(!warnings.some((message) => message.includes('ReferenceError')));
    assert.equal(storage.loadRecord(goal.vaultDir, 'goals', goal.id).steerCount, 1);
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('turn-stopping 在项目 B 不续跑 session 索引指向的项目 A 目标', async () => {
  const cwdA = makeTempWorkspace();
  const cwdB = makeTempWorkspace();
  const sessionId = 'cross-project-turn-session';
  let turnStopping;
  const steered = [];
  const ctx = {
    tools: { register() {} },
    systemPrompt: { section() {}, context() {} },
    on(event, handler) { if (event === 'agent/turn-stopping') turnStopping = handler; },
    logger: { warn() {} },
  };
  try {
    initProject(cwdA, { title: '项目 A', objective: '目标属于 A' });
    const goalA = createPersistentGoal({ cwd: cwdA, sessionId, title: 'A 的未完成目标', objective: '不得跨项目续跑' });
    initProject(cwdB, { title: '项目 B', objective: '没有活跃目标' });
    apply(ctx);

    await turnStopping({ agent: {
      session: { header: { cwd: cwdB, id: sessionId } },
      steer(message) { steered.push(message); },
    }, signal: { aborted: false } });

    assert.equal(steered.length, 0);
    assert.equal(loadRecord(goalA.vaultDir, 'goals', goalA.id).steerCount, 0);
  } finally {
    clearActiveGoalIndex({ sessionId, cwd: cwdA });
    fs.rmSync(cwdA, { recursive: true, force: true });
    fs.rmSync(cwdB, { recursive: true, force: true });
  }
});

test('持久化目标：盲评硬伤封顶、未达标拒结项、达标后放行', () => {
  const cwd = makeTempWorkspace();
  const sessionId = `test-sess-${Date.now()}`;

  try {
    const goal = createPersistentGoal({
      cwd,
      sessionId,
      title: '射线焊缝缺陷检测论文初稿',
      objective: '写出完整初稿且内部盲评 >= 80 分',
      deliverablePath: path.join(cwd, 'draft.md'),
      domain: 'ndt-ai',
      minReviewScore: 80,
      maxIterations: 10,
      checklist: ['完成方法章节', '完成防数据泄露核查'],
    });

    assert.equal(goal.status, 'active');
    assert.ok(findActiveGoal({ sessionId, cwd }));
    fs.writeFileSync(goal.deliverablePath, '# 射线焊缝缺陷检测论文初稿\n', 'utf8');

    // 1. 尚未盲评 -> 不允许完成
    let check = checkGoalCompletion(goal);
    assert.equal(check.ok, false);
    assert.ok(check.reasons[0].includes('尚未执行内部盲评'));

    // 2. 第一轮盲评：原始合分 86，但存在 1 个硬伤 -> 应被封顶在 72 分
    const r1 = evaluateBlindReview(goal, {
      deliverableVersion: 'v1',
      noveltyAndFraming: 22,
      methodologyRigor: 22,
      experimentAndLeakage: 20,
      writingAndFigures: 13,
      reproducibility: 9,
      criticalFlaws: ['同一焊缝试件切片后随机划分训练/测试集，存在数据泄露'],
      requiredFixes: ['改为按独立焊缝试件分组划分并重跑基线'],
      summary: '存在严重数据泄露硬伤，必须整改。',
    });
    assert.equal(r1.rawTotal, 86);
    assert.equal(r1.finalScore, 72);
    assert.equal(r1.cappedByCriticalFlaws, true);
    assert.equal(r1.passed, false);

    // 构造自动续跑提示，应包含修改清单和禁止询问用户指令
    goal.steerCount = 1;
    const steer = buildContinuationSteerPrompt(goal);
    assert.ok(steer.includes('禁止停止'));
    assert.ok(steer.includes('按独立焊缝试件分组划分'));

    // 3. 第二轮盲评：消除硬伤且得分 85，并勾选 checklist -> 允许完成
    const r2 = evaluateBlindReview(goal, {
      deliverableVersion: 'v2',
      noveltyAndFraming: 21,
      methodologyRigor: 22,
      experimentAndLeakage: 22,
      writingAndFigures: 12,
      reproducibility: 8,
      criticalFlaws: [],
      requiredFixes: [],
      summary: '已消除数据泄露并补齐跨材料验证，达到发表初稿水准。',
    });
    assert.equal(r2.finalScore, 85);
    assert.equal(r2.passed, true);

    for (const c of goal.checklist) c.done = true;
    check = checkGoalCompletion(goal);
    assert.equal(check.ok, true);
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('hashFileSha256 对真实文件内容计算 SHA256', () => {
  const cwd = makeTempWorkspace();
  try {
    const draftPath = path.join(cwd, 'draft.md');
    fs.writeFileSync(draftPath, 'abc', 'utf8');
    assert.equal(
      storage.hashFileSha256(draftPath),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('目标状态机只允许合法迁移并拒绝终态再次改变', () => {
  const cwd = makeTempWorkspace();
  const sessionId = 'state-machine-session';
  try {
    const goal = createPersistentGoal({ cwd, sessionId, title: '状态机', objective: '验证迁移' });
    assertGoalError(
      () => goalEngine.transitionGoalState(goal, 'active', { sessionId, cwd }),
      'INVALID_GOAL_TRANSITION',
      (error) => {
        assert.equal(error.fromStatus, 'active');
        assert.equal(error.toStatus, 'active');
      },
    );

    goalEngine.transitionGoalState(goal, 'paused', { sessionId, cwd });
    assert.equal(goal.status, 'paused');
    assertGoalError(() => goalEngine.transitionGoalState(goal, 'paused', { sessionId, cwd }), 'INVALID_GOAL_TRANSITION');
    goalEngine.transitionGoalState(goal, 'active', { sessionId, cwd });
    assert.equal(goal.status, 'active');

    for (const terminal of ['completed', 'cancelled', 'max_iterations_reached']) {
      const terminalGoal = createPersistentGoal({ cwd, sessionId: `${sessionId}-${terminal}`, title: terminal, objective: '验证终态' });
      goalEngine.transitionGoalState(terminalGoal, terminal, { sessionId: `${sessionId}-${terminal}`, cwd });
      for (const target of ['active', 'paused', 'completed', 'cancelled', 'max_iterations_reached']) {
        assertGoalError(
          () => goalEngine.transitionGoalState(terminalGoal, target, { sessionId: `${sessionId}-${terminal}`, cwd }),
          'INVALID_GOAL_TRANSITION',
        );
      }
      assert.equal(storage.loadRecord(terminalGoal.vaultDir, 'goals', terminalGoal.id).status, terminal);
    }
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('同一 session 重复 start 返回已有目标 ID 且不创建第二个目标', async () => {
  const cwd = makeTempWorkspace();
  const sessionId = 'duplicate-session';
  try {
    const first = createPersistentGoal({ cwd, sessionId, title: '第一个', objective: '保持唯一活跃' });
    assertGoalError(
      () => createPersistentGoal({ cwd, sessionId, title: '第二个', objective: '不应成功' }),
      'GOAL_ALREADY_ACTIVE',
      (error) => assert.equal(error.activeGoalId, first.id),
      'GoalError',
    );
    assert.equal(listRecords(resolveVaultDir(cwd), 'goals').length, 1);

    const result = await createGoalStartTool().execute({ title: '第三个', objective: '工具层也应拒绝' }, makeExec(cwd, sessionId));
    assert.match(result.content, /GOAL_ALREADY_ACTIVE/);
    assert.ok(result.content.includes(first.id));
    assert.equal(listRecords(resolveVaultDir(cwd), 'goals').length, 1);
    assert.equal(findActiveGoal({ sessionId, cwd }).id, first.id);
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('恢复 paused 目标前也检查同 session 是否已有 active 目标', () => {
  const cwd = makeTempWorkspace();
  const sessionId = 'resume-duplicate-session';
  try {
    const paused = createPersistentGoal({ cwd, sessionId, title: '暂停目标', objective: '稍后恢复' });
    goalEngine.transitionGoalState(paused, 'paused', { sessionId, cwd });
    const active = createPersistentGoal({ cwd, sessionId, title: '活跃目标', objective: '阻止恢复' });
    assertGoalError(
      () => goalEngine.transitionGoalState(paused, 'active', { sessionId, cwd }),
      'GOAL_ALREADY_ACTIVE',
      (error) => assert.equal(error.activeGoalId, active.id),
      'GoalError',
    );
    assert.equal(storage.loadRecord(paused.vaultDir, 'goals', paused.id).status, 'paused');
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('盲评只接受 active 目标，paused 与终态均不新增评审', async () => {
  const cwd = makeTempWorkspace();
  const sessionId = 'review-state-session';
  try {
    const draftPath = path.join(cwd, 'draft.md');
    fs.writeFileSync(draftPath, 'draft', 'utf8');
    const goal = createPersistentGoal({ cwd, sessionId, title: '评审状态', objective: '验证评审约束', deliverablePath: draftPath });
    goalEngine.transitionGoalState(goal, 'paused', { sessionId, cwd });
    assertGoalError(() => evaluateBlindReview(goal, perfectReview()), 'INVALID_GOAL_TRANSITION');

    const tool = createGoalReviewTool();
    const pausedResult = await tool.execute(perfectReview({ goalId: goal.id }), makeExec(cwd, sessionId));
    assert.match(pausedResult.content, /INVALID_GOAL_TRANSITION/);
    assert.equal(storage.loadRecord(goal.vaultDir, 'goals', goal.id).reviews.length, 0);

    goalEngine.transitionGoalState(goal, 'cancelled', { sessionId, cwd });
    assertGoalError(() => evaluateBlindReview(goal, perfectReview()), 'INVALID_GOAL_TRANSITION');
    const terminalResult = await tool.execute(perfectReview({ goalId: goal.id }), makeExec(cwd, sessionId));
    assert.match(terminalResult.content, /INVALID_GOAL_TRANSITION/);
    assert.equal(storage.loadRecord(goal.vaultDir, 'goals', goal.id).reviews.length, 0);
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('盲评绑定真实交付物 SHA256，缺失或目录路径报 DELIVERABLE_UNREADABLE', async () => {
  const cwd = makeTempWorkspace();
  const sessionId = 'review-hash-session';
  try {
    const draftPath = path.join(cwd, 'draft.md');
    fs.writeFileSync(draftPath, 'reviewed bytes', 'utf8');
    const goal = createPersistentGoal({ cwd, sessionId, title: '哈希绑定', objective: '验证字节绑定', deliverablePath: draftPath });
    const review = evaluateBlindReview(goal, perfectReview());
    const expectedHash = createHash('sha256').update('reviewed bytes').digest('hex');
    assert.equal(review.deliverableSha256, expectedHash);
    assert.equal(review.deliverableVerification, 'verified');
    assert.equal(storage.loadRecord(goal.vaultDir, 'goals', goal.id).reviews[0].deliverableSha256, expectedHash);

    for (const unreadablePath of [path.join(cwd, 'missing.md'), cwd]) {
      const unreadableGoal = createPersistentGoal({
        cwd,
        sessionId: `${sessionId}-${unreadablePath === cwd ? 'directory' : 'missing'}`,
        title: '不可读交付物',
        objective: '必须拒绝',
        deliverablePath: unreadablePath,
      });
      assertGoalError(
        () => evaluateBlindReview(unreadableGoal, perfectReview()),
        'DELIVERABLE_UNREADABLE',
        () => {},
        'GoalError',
      );
      assert.equal(storage.loadRecord(unreadableGoal.vaultDir, 'goals', unreadableGoal.id).reviews.length, 0);
    }

    fs.rmSync(draftPath);
    const result = await createGoalReviewTool().execute(perfectReview({ goalId: goal.id }), makeExec(cwd, sessionId));
    assert.match(result.content, /DELIVERABLE_UNREADABLE/);
    assert.equal(storage.loadRecord(goal.vaultDir, 'goals', goal.id).reviews.length, 1);
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('无交付物路径允许未验证盲评但拒绝结项', async () => {
  const cwd = makeTempWorkspace();
  const sessionId = 'unverified-session';
  try {
    const goal = createPersistentGoal({ cwd, sessionId, title: '无路径', objective: '不得结项', minReviewScore: 0 });
    const review = evaluateBlindReview(goal, perfectReview());
    assert.equal(review.deliverableSha256, null);
    assert.equal(review.deliverableVerification, 'unverified');
    const check = checkGoalCompletion(goal);
    assert.equal(check.ok, false);
    assert.match(check.reasons.join('\n'), /unverified|未验证/);

    const result = await createGoalStatusTool().execute({ action: 'complete', goalId: goal.id }, makeExec(cwd, sessionId));
    assert.match(result.content, /unverified|未验证/);
    assert.equal(storage.loadRecord(goal.vaultDir, 'goals', goal.id).status, 'active');
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('通过盲评后交付物变化返回 STALE 并拒绝结项', async () => {
  const cwd = makeTempWorkspace();
  const sessionId = 'stale-session';
  try {
    const draftPath = path.join(cwd, 'draft.md');
    fs.writeFileSync(draftPath, 'version one', 'utf8');
    const goal = createPersistentGoal({ cwd, sessionId, title: '陈旧评审', objective: '修改后必须重评', deliverablePath: draftPath });
    evaluateBlindReview(goal, perfectReview());
    assert.equal(checkGoalCompletion(goal).ok, true);

    fs.writeFileSync(draftPath, 'version two', 'utf8');
    const check = checkGoalCompletion(goal);
    assert.equal(check.ok, false);
    assert.match(check.reasons.join('\n'), /STALE/);
    const result = await createGoalStatusTool().execute({ action: 'complete', goalId: goal.id }, makeExec(cwd, sessionId));
    assert.match(result.content, /STALE/);
    assert.equal(storage.loadRecord(goal.vaultDir, 'goals', goal.id).status, 'active');
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('最新评审未通过时即使历史曾通过也拒绝结项', () => {
  const cwd = makeTempWorkspace();
  const sessionId = 'latest-review-session';
  try {
    const draftPath = path.join(cwd, 'draft.md');
    fs.writeFileSync(draftPath, 'same bytes', 'utf8');
    const goal = createPersistentGoal({ cwd, sessionId, title: '最新评审', objective: '以最后一次为准', deliverablePath: draftPath, minReviewScore: 0 });
    evaluateBlindReview(goal, perfectReview());
    evaluateBlindReview(goal, perfectReview({ criticalFlaws: ['新发现硬伤'] }));
    const check = checkGoalCompletion(goal);
    assert.equal(check.ok, false);
    assert.match(check.reasons.join('\n'), /硬伤/);
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('goal-status 各动作遵守状态约束且 get/list 只读', async () => {
  const cwd = makeTempWorkspace();
  const sessionId = 'tool-state-session';
  try {
    const goal = createPersistentGoal({ cwd, sessionId, title: '工具状态', objective: '验证动作约束', checklist: ['完成实验'] });
    const tool = createGoalStatusTool();
    const exec = makeExec(cwd, sessionId);

    const getResult = await tool.execute({ action: 'get', goalId: goal.id, completedChecklistItems: ['完成实验'] }, exec);
    assert.match(getResult.content, /\[ \] 完成实验/);
    assert.equal(storage.loadRecord(goal.vaultDir, 'goals', goal.id).checklist[0].done, false);
    const listResult = await tool.execute({ action: 'list', completedChecklistItems: ['完成实验'] }, exec);
    assert.match(listResult.content, /工具状态/);
    assert.equal(storage.loadRecord(goal.vaultDir, 'goals', goal.id).checklist[0].done, false);

    const checkpoint = await tool.execute({ action: 'checkpoint', goalId: goal.id, checkpointNote: '第一阶段', completedChecklistItems: ['完成实验'] }, exec);
    assert.match(checkpoint.content, /第一阶段/);
    assert.equal(storage.loadRecord(goal.vaultDir, 'goals', goal.id).checklist[0].done, true);

    await tool.execute({ action: 'pause', goalId: goal.id }, exec);
    for (const action of ['checkpoint', 'pause', 'complete']) {
      const result = await tool.execute({ action, goalId: goal.id, checkpointNote: '非法操作', completedChecklistItems: ['完成实验'] }, exec);
      assert.match(result.content, /INVALID_GOAL_TRANSITION/);
      assert.equal(storage.loadRecord(goal.vaultDir, 'goals', goal.id).status, 'paused');
      assert.equal(storage.loadRecord(goal.vaultDir, 'goals', goal.id).checkpoints.length, 1);
    }

    await tool.execute({ action: 'resume', goalId: goal.id }, exec);
    const duplicateResume = await tool.execute({ action: 'resume', goalId: goal.id }, exec);
    assert.match(duplicateResume.content, /INVALID_GOAL_TRANSITION/);
    await tool.execute({ action: 'cancel', goalId: goal.id }, exec);
    for (const action of ['checkpoint', 'complete', 'pause', 'resume', 'cancel']) {
      const result = await tool.execute({ action, goalId: goal.id, checkpointNote: '终态操作' }, exec);
      assert.match(result.content, /INVALID_GOAL_TRANSITION/);
      assert.equal(storage.loadRecord(goal.vaultDir, 'goals', goal.id).status, 'cancelled');
    }
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

function auditInput(overrides = {}) {
  return {
    title: '基于改进Transformer的轴承99.9%准确率故障诊断',
    domain: 'mechanical-vibration',
    physicalConditions: 'CWRU 12kHz，转速 1797 rpm，载荷 0 HP',
    splitStrategy: 'group-by-subject',
    crossConditionTested: true,
    statisticalTestPresent: true,
    codeAvailability: 'verified',
    ...overrides,
  };
}

function auditEvidence(claim, overrides = {}) {
  return {
    claim,
    source: '论文第 3.2 节',
    locator: 'Table 2 / Page 5',
    quote: '训练集与测试集按滑窗随机划分。',
    confidence: 'high',
    ...overrides,
  };
}

test('research_audit_paper 使用 DSH schema DSL 暴露枚举、可空布尔与证据对象', () => {
  const tool = createAuditPaperTool();
  const properties = tool.parameters.properties;

  assert.deepEqual(properties.domain.enum, [
    'mechanical-vibration',
    'ndt-ai',
    'digital-life',
    'engineering-ai',
    'interdisciplinary',
    'other',
  ]);
  assert.deepEqual(properties.splitStrategy.enum, [
    'group-by-subject',
    'group-by-device',
    'time-based',
    'random-window',
    'random-iid',
    'unknown',
  ]);
  assert.deepEqual(properties.codeAvailability.enum, [
    'verified',
    'available',
    'mismatch',
    'none',
    'unknown',
  ]);
  assert.deepEqual(properties.crossConditionTested.oneOf, [{ type: 'boolean' }, { type: 'null' }]);
  assert.deepEqual(properties.statisticalTestPresent.oneOf, [{ type: 'boolean' }, { type: 'null' }]);
  assert.equal(properties.evidence.type, 'array');
  assert.equal(properties.evidence.items.type, 'object');
  assert.equal(properties.evidence.items.additionalProperties, false);
  assert.deepEqual(Object.keys(properties.evidence.items.properties), ['claim', 'source', 'locator', 'quote', 'confidence']);
  assert.deepEqual(properties.evidence.items.properties.confidence.enum, ['low', 'medium', 'high']);
  assert.equal(properties.physicalConditions.type, 'string');
  assert.equal(properties.claimedMetrics.type, 'string');
  assert.equal(properties.customRedFlags.type, 'array');
  assert.equal(properties.notes.type, 'string');
});

test('research_audit_paper 执行时强制 evidence item 的必填字段', async () => {
  const cwd = makeTempWorkspace();
  try {
    const tool = createAuditPaperTool();
    const invalidEvidence = [
      {
        claim: 'DATA_LEAKAGE_WINDOW_RANDOM',
        source: 'Methods',
        locator: 'Page 5',
        confidence: 'high',
      },
      {
        claim: 'CODE_PAPER_MISMATCH',
        source: 'Repository',
        locator: 'src/train.py:42',
        quote: 'preprocessing differs from the paper',
      },
    ];
    await assert.rejects(
      tool.execute(auditInput({ splitStrategy: 'random-window', evidence: invalidEvidence }), makeExec(cwd, 'audit-schema-session')),
      (error) => error.name === 'ToolArgsError'
        && error.violations.some((item) => item.includes('evidence[0].quote'))
        && error.violations.some((item) => item.includes('evidence[1].confidence')),
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('random-window 命中 critical 数据泄露规则并引用传入证据', () => {
  const cwd = makeTempWorkspace();
  try {
    const card = buildAuditCard(cwd, auditInput({
      splitStrategy: 'random-window',
      evidence: [auditEvidence('DATA_LEAKAGE_WINDOW_RANDOM')],
    }));
    const finding = card.findings.find((item) => item.code === 'DATA_LEAKAGE_WINDOW_RANDOM');
    assert.ok(finding);
    assert.equal(finding.severity, 'critical');
    assert.equal(finding.rule, 'deterministic');
    assert.equal(finding.confidence, 'high');
    assert.deepEqual(finding.evidence, [0]);
    assert.ok(card.redFlags.some((flag) => flag.includes('数据泄露')));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('random-iid 不因证据引文包含 window 误报数据泄露', () => {
  const cwd = makeTempWorkspace();
  try {
    const card = buildAuditCard(cwd, auditInput({
      splitStrategy: 'random-iid',
      evidence: [auditEvidence('RANDOM_IID_SPLIT', {
        quote: 'We use a sliding window for features, but split independent subjects randomly.',
      })],
    }));
    assert.equal(card.findings.some((item) => item.code === 'DATA_LEAKAGE_WINDOW_RANDOM'), false);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('unknown split 产生 medium SPLIT_UNKNOWN', () => {
  const cwd = makeTempWorkspace();
  try {
    const card = buildAuditCard(cwd, auditInput({ splitStrategy: 'unknown' }));
    const finding = card.findings.find((item) => item.code === 'SPLIT_UNKNOWN');
    assert.equal(finding.severity, 'medium');
    assert.equal(finding.rule, 'deterministic');
    assert.equal(finding.confidence, 'high');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('critical 发现没有对应证据时降级为 high 并标注待证据确认', () => {
  const cwd = makeTempWorkspace();
  try {
    const card = buildAuditCard(cwd, auditInput({ splitStrategy: 'random-window' }));
    const finding = card.findings.find((item) => item.code === 'DATA_LEAKAGE_WINDOW_RANDOM');
    assert.equal(finding.severity, 'high');
    assert.match(finding.message, /待证据确认/);
    assert.equal(finding.rule, 'deterministic');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('critical 发现有对应证据时保持 critical', () => {
  const cwd = makeTempWorkspace();
  try {
    const card = buildAuditCard(cwd, auditInput({
      codeAvailability: 'mismatch',
      evidence: [auditEvidence('CODE_PAPER_MISMATCH')],
    }));
    const finding = card.findings.find((item) => item.code === 'CODE_PAPER_MISMATCH');
    assert.equal(finding.severity, 'critical');
    assert.deepEqual(finding.evidence, [0]);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('customRedFlags 产生 high 模型规则发现，不伪装成确定性 critical', () => {
  const cwd = makeTempWorkspace();
  try {
    const card = buildAuditCard(cwd, auditInput({ customRedFlags: ['基线复现结果与正文差 8 个百分点'] }));
    const finding = card.findings.find((item) => item.code === 'CUSTOM_RED_FLAG');
    assert.equal(finding.severity, 'high');
    assert.equal(finding.rule, 'model');
    assert.match(finding.message, /基线复现结果/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('其余确定性规则只读取结构化枚举、布尔值与空文本', () => {
  const cwd = makeTempWorkspace();
  try {
    const card = buildAuditCard(cwd, auditInput({
      physicalConditions: '   ',
      crossConditionTested: false,
      statisticalTestPresent: false,
      codeAvailability: 'unknown',
    }));
    const byCode = new Map(card.findings.map((finding) => [finding.code, finding]));
    assert.equal(byCode.get('PHYSICAL_CONDITIONS_MISSING').severity, 'medium');
    assert.equal(byCode.get('CROSS_CONDITION_MISSING').severity, 'high');
    assert.equal(byCode.get('STATISTICAL_TEST_MISSING').severity, 'medium');
    assert.equal(byCode.get('CODE_STATUS_UNKNOWN').severity, 'low');

    const unavailable = buildAuditCard(cwd, auditInput({ codeAvailability: 'none' }));
    assert.equal(unavailable.findings.find((finding) => finding.code === 'CODE_UNAVAILABLE').severity, 'medium');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('审计证据、findings 与评分免责声明持久化，Markdown 展示来源与 locator', () => {
  const cwd = makeTempWorkspace();
  try {
    const evidence = [auditEvidence('DATA_LEAKAGE_WINDOW_RANDOM', {
      source: 'Methods §3.2',
      locator: 'Page 6, paragraph 2',
    })];
    const card = buildAuditCard(cwd, auditInput({ splitStrategy: 'random-window', evidence }));
    assert.match(card.scoreDisclaimer, /启发式/);
    assert.deepEqual(card.evidence, evidence);

    const saved = loadRecord(resolveVaultDir(cwd), 'audits', card.id);
    assert.deepEqual(saved.evidence, evidence);
    assert.deepEqual(saved.findings, card.findings);
    assert.equal(saved.scoreDisclaimer, card.scoreDisclaimer);

    const markdown = renderAuditMarkdown(saved);
    assert.match(markdown, /DATA_LEAKAGE_WINDOW_RANDOM/);
    assert.match(markdown, /critical/);
    assert.match(markdown, /high/);
    assert.match(markdown, /Methods §3\.2/);
    assert.match(markdown, /Page 6, paragraph 2/);
    assert.match(markdown, /启发式/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('跨学科结构类比无关键词命中时返回 no_match 与空骨架', () => {
  const cwd = makeTempWorkspace();
  try {
    const rec = runStructuralAnalogy(cwd, {
      sourceDomain: 'other',
      targetDomain: 'other',
      problemStatement: '量子引力与纯数学拓扑分类',
      mathAbstraction: 'category theory',
    });
    assert.equal(rec.status, 'no_match');
    assert.deepEqual(rec.matchedBridges, []);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('跨学科结构类比引擎：应将机械颤振早期预警映射到临界慢化骨架', () => {
  const cwd = makeTempWorkspace();
  try {
    const rec = runStructuralAnalogy(cwd, {
      sourceDomain: 'mechanical-vibration',
      targetDomain: 'digital-life',
      problemStatement: '高速铣削切削颤振早期失稳前兆难以在强噪声下提前捕捉',
    });
    assert.equal(rec.matchedBridges[0].key, 'early-warning-phase-transition');
    assert.ok(rec.matchedBridges[0].transferIdeas.length >= 1);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
