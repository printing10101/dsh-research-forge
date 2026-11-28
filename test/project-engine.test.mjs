import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  collectProjectSnapshot,
  completeProjectAction,
  deriveProjectProgress,
  generateNextActions,
  renderProjectBriefing,
  renderProjectOverview,
  selectProjectAction,
  syncProject,
} from '../lib/core/project-engine.js';
import { initProject, loadProject, renderProjectMarkdown, saveProject, updateProject } from '../lib/core/project-store.js';
import { findActiveGoalForProject } from '../lib/core/goal-engine.js';
import { hashFileSha256, mutateActiveGoalIndex, saveRecord } from '../lib/core/storage.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const projectEngineUrl = pathToFileURL(path.join(packageRoot, 'lib', 'core', 'project-engine.js')).href;
let tempRoot;
let previousDataDir;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rf-project-engine-'));
  previousDataDir = process.env.DSH_RESEARCH_FORGE_DATA;
  process.env.DSH_RESEARCH_FORGE_DATA = path.join(tempRoot, 'global-data');
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.DSH_RESEARCH_FORGE_DATA;
  else process.env.DSH_RESEARCH_FORGE_DATA = previousDataDir;
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function makeWorkspace(name = 'workspace') {
  const cwd = path.join(tempRoot, name);
  fs.mkdirSync(cwd, { recursive: true });
  return cwd;
}

function makeProject(cwd, overrides = {}) {
  const project = initProject(cwd, {
    title: '机械颤振早期预警',
    objective: '建立可复现的颤振特征与预警流程',
    milestones: [{ id: 'milestone-baseline', title: '完成数据基线', status: 'active' }],
    ...overrides,
  });
  return project;
}

function makeGoal(project, overrides = {}) {
  const now = '2026-11-28T00:00:00.000Z';
  const goal = {
    id: 'goal-main',
    title: '验证临界慢化特征',
    objective: '在独立工况数据上验证预警有效性',
    status: 'active',
    deliverablePath: '',
    minReviewScore: 80,
    checklist: [],
    reviews: [],
    maxIterations: 30,
    steerCount: 0,
    maxTokens: 10000,
    tokensUsed: 0,
    maxDurationMs: 0,
    costUsed: 0,
    maxCost: 0,
    maxSteerFailures: 3,
    consecutiveSteerFailures: 0,
    startedAt: now,
    createdAt: now,
    updatedAt: now,
    vaultDir: project.vaultDir,
    ...overrides,
  };
  saveRecord(project.vaultDir, 'goals', goal);
  return goal;
}

function makeReview(goal, overrides = {}) {
  return {
    round: 1,
    timestamp: '2026-11-28T01:00:00.000Z',
    deliverableVersion: 'v1',
    deliverableSha256: null,
    deliverableVerification: 'unverified',
    finalScore: 60,
    passed: false,
    criticalFlaws: [],
    requiredFixes: ['补充独立工况验证'],
    summary: '证据不足',
    ...overrides,
  };
}

function makeExperiment(project, overrides = {}) {
  const record = {
    id: 'exp-main',
    title: '基线特征实验',
    outcome: 'success',
    lessonLearned: '记录可复现实验条件',
    createdAt: '2026-11-28T02:00:00.000Z',
    updatedAt: '2026-11-28T02:00:00.000Z',
    ...overrides,
  };
  saveRecord(project.vaultDir, 'experiments', record);
  return record;
}

function makeVerifiedGoal(project, overrides = {}) {
  const deliverablePath = path.join(project.vaultDir, 'deliverable.md');
  fs.writeFileSync(deliverablePath, '# 已验证交付物\n', 'utf8');
  const deliverableSha256 = hashFileSha256(deliverablePath);
  const review = makeReview(project, {
    passed: true,
    finalScore: 88,
    requiredFixes: [],
    deliverableSha256,
    deliverableVerification: 'verified',
  });
  const { reviews, ...goalOverrides } = overrides;
  return makeGoal(project, {
    deliverablePath,
    ...goalOverrides,
    reviews: reviews ?? [review],
  });
}

function actionCard(id, status = 'pending') {
  return {
    id,
    title: `行动-${id}`,
    reason: '测试原因',
    firstStep: '执行第一步',
    expectedOutput: '可核验产出',
    risk: '需人工复核',
    estimatedTokens: 100,
    status,
  };
}

test('无项目时 snapshot 返回 null', () => {
  const cwd = makeWorkspace();
  assert.equal(collectProjectSnapshot(cwd), null);
});

test('snapshot 汇总真实记录、活跃目标和最新评审', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  const activeGoal = makeGoal(project, {
    reviews: [makeReview(project, { finalScore: 55 }), makeReview(project, {
      round: 2,
      timestamp: '2026-11-28T03:00:00.000Z',
      finalScore: 91,
      passed: true,
      requiredFixes: [],
    })],
  });
  makeGoal(project, { id: 'goal-done', title: '已完成目标', status: 'completed' });
  makeExperiment(project);
  makeExperiment(project, { id: 'exp-negative', outcome: 'negative', updatedAt: '2026-11-28T04:00:00.000Z' });
  saveRecord(project.vaultDir, 'audits', { id: 'audit-main', title: '审计记录', credibilityScore: 72 });
  saveRecord(project.vaultDir, 'hypotheses', { id: 'hyp-main', title: '假设记录', status: 'testing' });
  saveRecord(project.vaultDir, 'analogies', { id: 'analogy-main', status: 'matched' });
  const saved = loadProject(cwd);
  saved.activeGoalId = activeGoal.id;
  saveProject(saved);

  const snapshot = collectProjectSnapshot(cwd);

  assert.equal(snapshot.project.id, project.id);
  assert.equal(snapshot.vaultDir, project.vaultDir);
  assert.equal(snapshot.goals.length, 2);
  assert.equal(snapshot.experiments.length, 2);
  assert.equal(snapshot.audits.length, 1);
  assert.equal(snapshot.hypotheses.length, 1);
  assert.equal(snapshot.analogies.length, 1);
  assert.equal(snapshot.activeGoal.id, activeGoal.id);
  assert.equal(snapshot.latestReview.round, 2);
  assert.equal(snapshot.latestReview.finalScore, 91);
  assert.equal(snapshot.recentExperiments[0].id, 'exp-negative');
  assert.deepEqual(snapshot.counts, {
    goals: 2,
    experiments: 2,
    audits: 1,
    hypotheses: 1,
    analogies: 1,
  });

  const progress = deriveProjectProgress(snapshot);
  assert.equal(progress.totalGoals, 2);
  assert.equal(progress.completedGoals, 1);
  assert.equal(progress.activeGoals, 1);
  assert.equal(progress.totalExperiments, 2);
  assert.equal(progress.negativeExperiments, 1);
  assert.equal(progress.totalAudits, 1);
  assert.equal(progress.openBlockers, 0);
  assert.equal(progress.pendingChecklistItems, 0);
  assert.equal(progress.latestReview.finalScore, 91);
  assert.equal(progress.budgetSummary.tokensUsed, 0);
  assert.equal(progress.budgetSummary.tokensRemaining, 10000);
  assert.equal(progress.budgetSummary.exhausted, false);
});

test('损坏的记录显式抛出读取错误', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  fs.mkdirSync(path.join(project.vaultDir, 'goals'), { recursive: true });
  fs.writeFileSync(path.join(project.vaultDir, 'goals', 'broken.json'), '{broken', 'utf8');

  assert.throws(() => collectProjectSnapshot(cwd), { code: 'INVALID_JSON' });
});

test('最新评审未通过时 fix-review 优先级最高并引用 requiredFixes', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  const goal = makeGoal(project, {
    reviews: [makeReview(project, { requiredFixes: ['补充消融实验', '修正数据划分说明'] })],
  });
  const saved = loadProject(cwd);
  saved.activeGoalId = goal.id;
  saveProject(saved);

  const actions = generateNextActions(collectProjectSnapshot(cwd));

  assert.equal(actions[0].code, 'fix-review');
  assert.equal(actions[0].priority, Math.min(...actions.map((action) => action.priority)));
  assert.equal(actions[0].refId, goal.id);
  assert.match(actions[0].reason, /补充消融实验/);
  assert.match(actions[0].reason, /修正数据划分说明/);
  assert.equal(actions[0].status, 'pending');
  assert.equal(actions[0].source, 'rule');
});

test('checklist pending 生成 complete-checklist', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  const goal = makeVerifiedGoal(project, {
    checklist: [{ item: '固定随机种子', done: false }, { item: '记录数据版本', done: true }],
  });
  const saved = loadProject(cwd);
  saved.activeGoalId = goal.id;
  saveProject(saved);

  const snapshot = collectProjectSnapshot(cwd);
  const action = generateNextActions(snapshot).find((candidate) => candidate.code === 'complete-checklist');

  assert.ok(action);
  assert.equal(action.refId, goal.id);
  assert.match(action.reason, /固定随机种子/);
  assert.equal(deriveProjectProgress(snapshot).pendingChecklistItems, 1);
});

test('最近实验为 negative 时生成 analyze-negative', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  const goal = makeVerifiedGoal(project);
  makeExperiment(project, { id: 'exp-latest', outcome: 'negative', updatedAt: '2026-11-28T05:00:00.000Z' });
  const saved = loadProject(cwd);
  saved.activeGoalId = goal.id;
  saveProject(saved);

  const action = generateNextActions(collectProjectSnapshot(cwd))
    .find((candidate) => candidate.code === 'analyze-negative');

  assert.ok(action);
  assert.equal(action.refId, 'exp-latest');
  assert.match(action.reason, /negative/);
});

test('blockers 非空时生成 resolve-blocker', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  const goal = makeVerifiedGoal(project);
  const saved = loadProject(cwd);
  saved.activeGoalId = goal.id;
  saved.blockers = ['缺少独立工况数据', '等待实验环境权限'];
  saveProject(saved);

  const action = generateNextActions(collectProjectSnapshot(cwd))
    .find((candidate) => candidate.code === 'resolve-blocker');

  assert.ok(action);
  assert.equal(action.refId, goal.id);
  assert.match(action.reason, /缺少独立工况数据/);
  assert.match(action.reason, /等待实验环境权限/);
});

test('交付物在评审后变化时生成 re-review', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  const goal = makeVerifiedGoal(project);
  fs.writeFileSync(goal.deliverablePath, '# 已修改但尚未复审\n', 'utf8');
  const saved = loadProject(cwd);
  saved.activeGoalId = goal.id;
  saveProject(saved);

  const action = generateNextActions(collectProjectSnapshot(cwd))
    .find((candidate) => candidate.code === 're-review');

  assert.ok(action);
  assert.equal(action.refId, goal.id);
  assert.match(action.reason, /STALE/);
});

test('预算耗尽时生成 review-budget', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  const goal = makeVerifiedGoal(project, { maxTokens: 100, tokensUsed: 100 });
  const saved = loadProject(cwd);
  saved.activeGoalId = goal.id;
  saveProject(saved);

  const snapshot = collectProjectSnapshot(cwd);
  const action = generateNextActions(snapshot).find((candidate) => candidate.code === 'review-budget');

  assert.ok(action);
  assert.equal(deriveProjectProgress(snapshot).budgetSummary.exhausted, true);
  assert.match(action.reason, /预算/);
});

test('completed 或 archived 项目不生成行动', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  for (const status of ['completed', 'archived']) {
    const saved = loadProject(cwd);
    saved.status = status;
    saveProject(saved);
    assert.deepEqual(generateNextActions(collectProjectSnapshot(cwd)), []);
  }
  assert.equal(project.status, 'active');
});

test('syncProject 去重行动、保留 selected/done、清理失效 pending 并追加时间线', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  project.nextActions = [actionCard('stale-pending')];
  saveProject(project);

  const first = syncProject(cwd, {
    event: { type: 'test', title: '第一次同步', summary: '生成初始行动', refId: 'ref-test' },
  });
  assert.equal(first.actions.length, 1);
  assert.equal(first.actions[0].code, 'create-goal');
  assert.equal(first.project.currentFocus, first.actions[0].title);
  assert.equal(first.project.timeline.length, 1);
  assert.equal(first.snapshot.project.timeline.length, 1);
  assert.equal(first.project.timeline[0].refId, 'ref-test');
  assert.equal(first.project.nextActions.some((action) => action.id === 'stale-pending'), false);
  assert.equal(loadProject(cwd).nextActions[0].code, 'create-goal');
  assert.equal(loadProject(cwd).nextActions[0].priority, 80);
  assert.equal(loadProject(cwd).nextActions[0].source, 'rule');

  const actionId = first.actions[0].id;
  const selected = selectProjectAction(cwd, actionId);
  assert.equal(selected.nextActions[0].status, 'selected');
  assert.equal(selected.currentFocus, selected.nextActions[0].title);
  assert.equal(selected.timeline.at(-1).type, 'decision');

  const second = syncProject(cwd);
  assert.equal(second.actions.length, 1);
  assert.equal(second.actions[0].id, actionId);
  assert.equal(second.actions[0].status, 'selected');

  const completed = completeProjectAction(cwd, actionId);
  assert.equal(completed.nextActions[0].status, 'done');
  assert.equal(completed.timeline.at(-1).type, 'milestone');

  const third = syncProject(cwd);
  assert.equal(third.actions.length, 1);
  assert.equal(third.actions[0].id, actionId);
  assert.equal(third.actions[0].status, 'done');
  assert.equal(loadProject(cwd).timeline.length, 3);
});

test('select/complete 行动遵守状态约束', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  project.nextActions = [actionCard('action-pending'), actionCard('action-done', 'done')];
  saveProject(project);

  assert.throws(() => completeProjectAction(cwd, 'action-pending'), /pending|selected/);
  assert.throws(() => selectProjectAction(cwd, 'action-done'), /pending/);
  assert.throws(() => selectProjectAction(cwd, 'missing-action'), /不存在/);

  const selected = selectProjectAction(cwd, 'action-pending');
  assert.equal(selected.nextActions.find((action) => action.id === 'action-pending').status, 'selected');
  assert.equal(selected.nextActions.find((action) => action.id === 'action-done').status, 'done');
});

test('行动 ID 稳定且 limit 生效', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  const goal = makeGoal(project, {
    checklist: [{ item: '待办一', done: false }],
    reviews: [makeReview(project)],
  });
  const saved = loadProject(cwd);
  saved.activeGoalId = goal.id;
  saved.blockers = ['阻塞'];
  saveProject(saved);
  const snapshot = collectProjectSnapshot(cwd);

  const first = generateNextActions(snapshot, { limit: 2 });
  const second = generateNextActions(snapshot, { limit: 2 });

  assert.equal(first.length, 2);
  assert.deepEqual(first.map((action) => action.id), second.map((action) => action.id));
  assert.equal(new Set(first.map((action) => action.id)).size, first.length);
  assert.deepEqual(generateNextActions(snapshot, { limit: 0 }), []);
});

test('findActiveGoalForProject 忽略指向其他 vault 的 session 索引', () => {
  const cwdA = makeWorkspace('A');
  const cwdB = makeWorkspace('B');
  const projectA = makeProject(cwdA);
  const projectB = makeProject(cwdB);
  const goalA = makeGoal(projectA, { id: 'goal-A', sessionId: 'shared-session' });
  const goalB = makeGoal(projectB, { id: 'goal-B', sessionId: 'shared-session' });
  mutateActiveGoalIndex((index) => {
    index.bySession['shared-session'] = { goalId: goalA.id, vaultDir: projectA.vaultDir, updatedAt: goalA.updatedAt };
  });

  assert.equal(findActiveGoalForProject({ sessionId: 'shared-session', cwd: cwdA })?.id, goalA.id);
  assert.equal(findActiveGoalForProject({ sessionId: 'shared-session', cwd: cwdB })?.id, goalB.id);
  assert.equal(findActiveGoalForProject({ sessionId: 'other-session', cwd: cwdA }), null);
});

test('completed/paused 目标不作为活跃目标并回退到当前 vault 的其他 active goal', () => {
  for (const status of ['completed', 'paused']) {
    const cwd = makeWorkspace(status);
    const project = makeProject(cwd);
    const inactive = makeGoal(project, { id: `goal-${status}`, status });
    const fallback = makeGoal(project, { id: `goal-active-${status}` });
    const saved = loadProject(cwd);
    saved.activeGoalId = inactive.id;
    saveProject(saved);

    const snapshot = collectProjectSnapshot(cwd);
    assert.equal(snapshot.activeGoal.id, fallback.id);
    assert.equal(snapshot.latestReview, null);
    assert.equal(generateNextActions(snapshot)[0].refId, fallback.id);
  }
});

test('syncProject 在没有 active goal 时清除 activeGoalId 并生成 create-goal', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  makeGoal(project, { id: 'goal-done', status: 'completed' });
  const saved = loadProject(cwd);
  saved.activeGoalId = 'goal-done';
  saveProject(saved);

  const result = syncProject(cwd);

  assert.equal(result.project.activeGoalId, null);
  assert.equal(result.snapshot.activeGoal, null);
  assert.equal(result.actions[0].code, 'create-goal');
});

test('失败盲评完成 fix-review 后同步仍保留 pending re-review，新轮次产生新行动 ID', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  const goal = makeGoal(project, { reviews: [makeReview(project, { round: 1 })] });
  const saved = loadProject(cwd);
  saved.activeGoalId = goal.id;
  saveProject(saved);
  const first = syncProject(cwd);
  const fix = first.actions.find((action) => action.code === 'fix-review');
  assert.ok(fix);
  selectProjectAction(cwd, fix.id);
  completeProjectAction(cwd, fix.id);

  const afterFix = syncProject(cwd);
  assert.equal(afterFix.actions.find((action) => action.id === fix.id)?.status, 'done');
  assert.equal(afterFix.actions.find((action) => action.code === 're-review')?.status, 'pending');

  const round2 = makeReview(project, { round: 2, deliverableSha256: 'a'.repeat(64), deliverableVerification: 'verified' });
  const latest = loadProject(cwd);
  const storedGoal = structuredClone(goal);
  storedGoal.reviews.push(round2);
  saveRecord(project.vaultDir, 'goals', storedGoal);
  const next = syncProject(cwd);
  assert.ok(next.actions.some((action) => action.code === 'fix-review' && action.id !== fix.id));
  assert.ok(next.actions.some((action) => action.code === 're-review' && action.id !== afterFix.actions.find((item) => item.code === 're-review').id));
  assert.ok(latest);
});

test('评审通过但交付物 STALE 或 unverified 时生成带版本标识的 re-review', () => {
  for (const verification of ['stale', 'unverified']) {
    const cwd = makeWorkspace(verification);
    const project = makeProject(cwd);
    const goal = makeGoal(project, {
      reviews: [makeReview(project, {
        passed: true,
        finalScore: 95,
        deliverableSha256: verification === 'stale' ? 'b'.repeat(64) : null,
        deliverableVerification: verification === 'unverified' ? 'unverified' : 'verified',
      })],
    });
    if (verification === 'stale') {
      goal.deliverablePath = path.join(project.vaultDir, 'deliverable.md');
      fs.writeFileSync(goal.deliverablePath, 'new content', 'utf8');
      saveRecord(project.vaultDir, 'goals', goal);
    }
    const saved = loadProject(cwd);
    saved.activeGoalId = goal.id;
    saveProject(saved);
    const action = generateNextActions(collectProjectSnapshot(cwd)).find((item) => item.code === 're-review');
    assert.ok(action, verification);
    assert.match(action.id, /2|unverified|re-review/);
  }
});

test('syncProject 与 select/complete 交错不丢焦点、阻塞、行动与时间线', async () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  const goal = makeVerifiedGoal(project, { checklist: [{ item: '待办', done: false }] });
  updateProject(project, (current) => {
    current.activeGoalId = goal.id;
    current.blockers = ['初始阻塞'];
    current.currentFocus = '初始焦点';
  });
  const initial = syncProject(cwd, { event: { type: 'test', title: '初始事件', summary: '' } });
  const action = initial.actions.find((item) => item.code === 'complete-checklist');

  const script = [
    'const fs = await import("node:fs");',
    'const payload = ' + JSON.stringify({ moduleUrl: projectEngineUrl, cwd, jsonPath: path.join(project.vaultDir, 'project.json') }) + ';',
    'const original = fs.default.lstatSync; let reads = 0;',
    'fs.default.lstatSync = function(candidate, ...args) {',
    '  if (String(candidate) === payload.jsonPath && ++reads === 2) process.send?.("snapshot-ready");',
    '  return original.call(this, candidate, ...args);',
    '};',
    'const { syncProject } = await import(payload.moduleUrl);',
    'syncProject(payload.cwd, { event: { type: "test", title: "并发同步", summary: "" } });',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: packageRoot, env: process.env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const exited = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(stderr)));
  });
  await new Promise((resolve, reject) => {
    child.once('message', resolve);
    child.once('error', reject);
  });
  updateProject(project, (current) => {
    current.blockers = ['并发阻塞'];
    current.currentFocus = '并发焦点';
  }, { event: { type: 'test', title: '并发更新', summary: '' } });
  selectProjectAction(cwd, action.id);
  completeProjectAction(cwd, action.id);
  await exited;

  const reloaded = loadProject(cwd);
  assert.equal(reloaded.activeGoalId, goal.id);
  assert.equal(reloaded.currentFocus, action.title);
  assert.deepEqual(reloaded.blockers, ['并发阻塞']);
  assert.equal(reloaded.nextActions.find((item) => item.id === action.id)?.status, 'done');
  assert.deepEqual(new Set(reloaded.timeline.map((entry) => entry.title)),
    new Set(['初始事件', '并发更新', `选择行动：${action.title}`, `完成行动：${action.title}`, '并发同步']));
});

test('syncProject 在写锁前目标切换后基于最新 activeGoalId 生成行动且不回退并发状态', async () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  makeGoal(project, { id: 'goal-old', title: '旧目标' });
  const newGoal = makeGoal(project, { id: 'goal-new', title: '新目标' });
  updateProject(project, (current) => { current.activeGoalId = 'goal-old'; });
  const staleSnapshot = collectProjectSnapshot(cwd);
  const staleActions = generateNextActions(staleSnapshot);
  const oldBaselineId = staleActions.find((action) => action.code === 'run-baseline')?.id;
  assert.equal(oldBaselineId, 'run-baseline-goal-old');

  const jsonPath = path.join(project.vaultDir, 'project.json');
  const script = [
    'const fs = await import("node:fs");',
    'const payload = ' + JSON.stringify({ moduleUrl: projectEngineUrl, cwd, jsonPath }) + ';',
    'const original = fs.default.lstatSync; let reads = 0;',
    'fs.default.lstatSync = function(candidate, ...args) {',
    '  if (String(candidate) === payload.jsonPath && ++reads === 2) process.send?.("snapshot-ready");',
    '  return original.call(this, candidate, ...args);',
    '};',
    'const { syncProject } = await import(payload.moduleUrl);',
    'syncProject(payload.cwd, { event: { type: "test", title: "目标切换后的同步", summary: "" } });',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: packageRoot, env: process.env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const exited = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(stderr)));
  });
  await new Promise((resolve, reject) => {
    child.once('message', resolve);
    child.once('error', reject);
  });
  updateProject(project, (current) => {
    current.activeGoalId = newGoal.id;
    current.currentFocus = '并发写入的新焦点';
    current.blockers = ['并发写入的新阻塞'];
  }, { event: { type: 'test', title: '并发目标切换', summary: '' } });
  await exited;

  const reloaded = loadProject(cwd);
  assert.equal(reloaded.activeGoalId, newGoal.id);
  assert.equal(reloaded.currentFocus, '并发写入的新焦点');
  assert.deepEqual(reloaded.blockers, ['并发写入的新阻塞']);
  assert.ok(reloaded.nextActions.some((action) => action.id === 'run-baseline-goal-new'));
  assert.equal(reloaded.nextActions.some((action) => action.id === oldBaselineId), false);
  assert.deepEqual(new Set(reloaded.timeline.map((entry) => entry.title)),
    new Set(['并发目标切换', '目标切换后的同步']));
});

test('syncProject 只保留最近 20 张 terminal 行动卡且保留当前 pending', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  const terminalStatuses = ['done', 'dismissed', 'selected'];
  project.nextActions = Array.from({ length: 25 }, (_, index) => (
    actionCard(`terminal-${index}`, terminalStatuses[index % terminalStatuses.length])
  ));
  project.nextActions.push(actionCard('stale-pending'), actionCard('keep-pending'));
  saveProject(project);

  const result = syncProject(cwd);
  const terminals = result.actions.filter((action) => terminalStatuses.includes(action.status));

  assert.equal(terminals.length, 20);
  assert.equal(terminals[0].id, 'terminal-5');
  assert.equal(terminals.at(-1).id, 'terminal-24');
  assert.deepEqual(terminals.map((action) => action.id),
    Array.from({ length: 20 }, (_, index) => `terminal-${index + 5}`));
  assert.equal(result.actions.some((action) => action.id === 'keep-pending'), false, '失效 pending 仍应清理');
  assert.ok(result.actions.some((action) => action.code === 'create-goal' && action.status === 'pending'));
});

test('规则重新生成的旧 complete-checklist terminal 不能绕过最近 20 张上限', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  const goal = makeVerifiedGoal(project, { checklist: [{ item: '补充独立工况证据', done: false }] });
  updateProject(project, (current) => { current.activeGoalId = goal.id; });
  const initial = syncProject(cwd);
  const completedChecklist = initial.actions.find((action) => action.code === 'complete-checklist');
  assert.ok(completedChecklist);
  selectProjectAction(cwd, completedChecklist.id);
  completeProjectAction(cwd, completedChecklist.id);

  const terminalStatuses = ['done', 'dismissed', 'selected'];
  const newerTerminals = Array.from({ length: 20 }, (_, index) => (
    actionCard(`newer-terminal-${index + 1}`, terminalStatuses[index % terminalStatuses.length])
  ));
  updateProject(project, (current) => {
    current.nextActions = [
      current.nextActions.find((action) => action.id === completedChecklist.id),
      ...newerTerminals,
    ];
  });

  const result = syncProject(cwd);
  const terminals = result.actions.filter((action) => terminalStatuses.includes(action.status));
  const pending = result.actions.filter((action) => action.status === 'pending');

  assert.equal(terminals.length, 20);
  assert.deepEqual(terminals.map((action) => action.id),
    newerTerminals.map((action) => action.id));
  assert.equal(terminals.some((action) => action.id === completedChecklist.id), false);
  assert.deepEqual(pending.map((action) => action.id), ['run-baseline-goal-main']);
  assert.equal(pending.some((action) => action.id === completedChecklist.id), false);
  assert.deepEqual(loadProject(cwd).nextActions, result.actions);
});

test('连续三轮失败修复复审后 terminal 不超过 20，pending re-review 始终保留', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  const goal = makeGoal(project);
  project.nextActions = Array.from({ length: 18 }, (_, index) => actionCard(`history-${index}`, 'done'));
  saveProject(project);
  updateProject(project, (current) => { current.activeGoalId = goal.id; });

  for (let round = 1; round <= 3; round += 1) {
    const storedGoal = structuredClone(goal);
    storedGoal.reviews.push(makeReview(project, {
      round,
      deliverableSha256: String(round).repeat(64),
      deliverableVerification: 'verified',
      requiredFixes: [`第 ${round} 轮修复项`],
    }));
    saveRecord(project.vaultDir, 'goals', storedGoal);
    const synced = syncProject(cwd);
    const fix = synced.actions.find((action) => action.code === 'fix-review' && action.id.includes(`-${round}-`));
    assert.ok(fix, `第 ${round} 轮应生成 fix-review`);
    assert.ok(synced.actions.some((action) => action.code === 're-review' && action.status === 'pending'));
    selectProjectAction(cwd, fix.id);
    completeProjectAction(cwd, fix.id);
    const afterFix = syncProject(cwd);
    assert.ok(afterFix.actions.some((action) => action.code === 're-review' && action.status === 'pending'));
    assert.ok(afterFix.actions.filter((action) => action.status === 'done').length <= 20);
  }

  const reloaded = loadProject(cwd);
  assert.equal(reloaded.nextActions.filter((action) => action.status === 'done').length, 20);
  assert.equal(reloaded.nextActions.some((action) => action.id === 'history-0'), false);
  assert.ok(reloaded.nextActions.some((action) => action.code === 're-review' && action.status === 'pending'));
  const markdown = renderProjectMarkdown(reloaded);
  assert.ok((markdown.match(/^- \*\*状态\*\*：`done`$/gm) ?? []).length <= 20);
});

test('overview 与 briefing 包含关键信息且 briefing 长度受限', () => {
  const cwd = makeWorkspace();
  const project = makeProject(cwd);
  const goal = makeGoal(project, {
    checklist: [{ item: '补充复现实验', done: false }],
    reviews: [makeReview(project)],
  });
  makeExperiment(project, { id: 'exp-negative', outcome: 'negative' });
  saveRecord(project.vaultDir, 'audits', { id: 'audit-main', title: '数据泄露审计', credibilityScore: 61 });
  let saved = loadProject(cwd);
  saved.activeGoalId = goal.id;
  saved.currentFocus = '完善独立工况验证';
  saved.blockers = ['缺少第二组传感器数据'];
  saveProject(saved);
  const snapshot = collectProjectSnapshot(cwd);
  const synced = syncProject(cwd, {
    event: { type: 'milestone', title: '完成基线', summary: '基线脚本已归档' },
  });
  const overview = renderProjectOverview({ ...snapshot, project: synced.project });

  assert.match(overview, /机械颤振早期预警/);
  assert.match(overview, /建立可复现的颤振特征与预警流程/);
  assert.match(overview, /真实进度/);
  assert.match(overview, /验证临界慢化特征/);
  assert.match(overview, /最新盲评/);
  assert.match(overview, /预算/);
  assert.match(overview, /最近实验/);
  assert.match(overview, /最近审计/);
  assert.match(overview, /缺少第二组传感器数据/);
  assert.match(overview, /下一步行动/);
  assert.match(overview, /完成基线/);

  const briefing = renderProjectBriefing(snapshot);
  assert.match(briefing, /机械颤振早期预警/);
  assert.match(briefing, /建立可复现的颤振特征与预警流程/);
  assert.match(briefing, /完善独立工况验证/);
  assert.match(briefing, /验证临界慢化特征/);
  assert.match(briefing, /最新盲评/);
  assert.match(briefing, /缺少第二组传感器数据/);
  assert.match(briefing, /预算/);
  assert.match(briefing, /下一步/);
  assert.ok(briefing.length <= 1800);

  const short = renderProjectBriefing(snapshot, { maxChars: 180 });
  assert.ok(short.length <= 180);
  assert.match(short, /已截断/);
});

test('并发 syncProject 不丢时间线', async () => {
  const cwd = makeWorkspace();
  makeProject(cwd);
  const titles = Array.from({ length: 4 }, (_, index) => `同步事件-${index + 1}`);

  await Promise.all(titles.map((title) => new Promise((resolve, reject) => {
    const payload = JSON.stringify({ moduleUrl: projectEngineUrl, cwd, title });
    const script = [
      `const payload = ${payload};`,
      'const { syncProject } = await import(payload.moduleUrl);',
      'syncProject(payload.cwd, { event: { type: "test", title: payload.title, summary: "并发同步" } });',
    ].join('\n');
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: packageRoot,
      env: process.env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`child exited ${code}: ${stderr}`));
    });
  })));

  const reloaded = loadProject(cwd);
  assert.equal(reloaded.timeline.length, titles.length);
  assert.deepEqual(
    reloaded.timeline.map((entry) => entry.title).sort(),
    [...titles].sort(),
  );
});
