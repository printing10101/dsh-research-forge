import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ToolArgsError } from '@deepseek-ai/dsh-tools';

import { createProjectInitTool } from '../lib/tools/project-init.js';
import { createProjectListTool } from '../lib/tools/project-list.js';
import { createProjectOpenTool } from '../lib/tools/project-open.js';
import { createProjectStatusTool } from '../lib/tools/project-status.js';
import { createProjectNextTool } from '../lib/tools/project-next.js';
import { createProjectResumeTool } from '../lib/tools/project-resume.js';
import { createGoalStartTool } from '../lib/tools/goal-start.js';
import { createGoalReviewTool } from '../lib/tools/goal-review.js';
import { createGoalStatusTool } from '../lib/tools/goal-status.js';
import { createGoalUsageTool } from '../lib/tools/goal-usage.js';
import { createLabLogTool } from '../lib/tools/lab-log.js';
import { createLabQueryTool } from '../lib/tools/lab-query.js';
import { createAuditPaperTool } from '../lib/tools/audit-paper.js';
import { loadProject, updateProject } from '../lib/core/project-store.js';
import { listRecords, resolveVaultDir } from '../lib/core/storage.js';
import {
  validateProjectInitInput,
  validateProjectListInput,
  validateProjectOpenInput,
  validateProjectStatusInput,
  validateProjectNextInput,
  validateProjectResumeInput,
} from '../lib/core/input-validation.js';

let root;
let previousDataDir;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-project-tools-'));
  previousDataDir = process.env.DSH_RESEARCH_FORGE_DATA;
  process.env.DSH_RESEARCH_FORGE_DATA = path.join(root, 'global');
});
afterEach(() => {
  if (previousDataDir === undefined) delete process.env.DSH_RESEARCH_FORGE_DATA;
  else process.env.DSH_RESEARCH_FORGE_DATA = previousDataDir;
  fs.rmSync(root, { recursive: true, force: true });
});
function workspace(name = 'workspace') {
  const cwd = path.join(root, name);
  fs.mkdirSync(cwd, { recursive: true });
  return cwd;
}
function exec(cwd, id = 'session-main') { return { agent: { session: { header: { cwd, id } } } }; }
function review(extra = {}) {
  return { noveltyAndFraming: 22, methodologyRigor: 22, experimentAndLeakage: 21,
    writingAndFigures: 13, reproducibility: 9, summary: '证据完整', ...extra };
}
async function startGoal(cwd, extra = {}) {
  const result = await createGoalStartTool().execute({ title: '验证预警方法', objective: '形成可复现基线', ...extra }, exec(cwd));
  const id = result.content.match(/ID: `([^`]+)`/)?.[1];
  assert.ok(id, result.content);
  return id;
}

test('项目工具 init/open/list/status/resume 形成可恢复工作流', async () => {
  const cwd = workspace();
  const initialized = await createProjectInitTool().execute({
    title: '颤振预警项目', objective: '验证跨工况泛化', tags: ['振动', 'baseline'],
    milestones: [{ id: 'milestone-data', title: '固定数据版本', status: 'active' }],
  }, exec(cwd));
  assert.match(initialized.content, /项目总览：颤振预警项目/);
  const project = loadProject(cwd);
  assert.deepEqual(project.tags, ['振动', 'baseline']);
  assert.equal(project.milestones[0].id, 'milestone-data');

  const other = workspace('other');
  assert.match((await createProjectOpenTool().execute({ projectId: project.id }, exec(other))).content, /项目总览/);
  assert.equal(loadProject(other).id, project.id);
  assert.ok(fs.existsSync(path.join(other, '.research-forge', 'project-ref.json')));
  assert.equal(resolveVaultDir(other), path.join(other, '.research-forge'));

  const listed = await createProjectListTool().execute({}, exec(cwd));
  assert.match(listed.content, /颤振预警项目/);
  assert.match(listed.content, new RegExp(project.id));
  assert.match(listed.content, /research-forge/);

  const briefing = await createProjectStatusTool().execute({ view: 'briefing' }, exec(other));
  assert.match(briefing.content, /项目：颤振预警项目/);
  assert.match(briefing.content, /下一步/);
  const overview = await createProjectStatusTool().execute({}, exec(other));
  assert.match(overview.content, /真实进度/);

  const resumed = await createProjectResumeTool().execute({}, exec(other));
  assert.match(resumed.content, /项目：颤振预警项目/);
  assert.match(resumed.content, /行动卡/);
  assert.equal(loadProject(other).nextActions.length, 1);
});

test('项目 next list/select/complete 持久化行动状态', async () => {
  const cwd = workspace();
  await createProjectInitTool().execute({ title: '行动项目', objective: '完成基线' }, exec(cwd));
  const listed = await createProjectNextTool().execute({ action: 'list' }, exec(cwd));
  const actionId = listed.content.match(/行动卡 ID：`([^`]+)`/)?.[1];
  assert.ok(actionId, listed.content);
  assert.match(listed.content, /创建并激活一个科研目标/);

  const selected = await createProjectNextTool().execute({ action: 'select', actionId }, exec(cwd));
  assert.match(selected.content, /已选择行动/);
  assert.equal(loadProject(cwd).nextActions[0].status, 'selected');
  updateProject(cwd, (current) => {
    current.nextActions.push({
      id: 'action-old-done', title: '更早的已完成行动', reason: '', firstStep: '',
      expectedOutput: '', risk: '', estimatedTokens: 1, status: 'done',
    });
  });
  const listedAfterDone = await createProjectNextTool().execute({ action: 'list' }, exec(cwd));
  assert.doesNotMatch(listedAfterDone.content, /更早的已完成行动/);
  const completed = await createProjectNextTool().execute({ action: 'complete', actionId }, exec(cwd));
  assert.match(completed.content, /已完成行动/);
  assert.match(completed.content, /创建并激活一个科研目标/);
  assert.doesNotMatch(completed.content, /更早的已完成行动/);
  assert.equal(loadProject(cwd).nextActions.find((action) => action.id === actionId).status, 'done');
  const finalList = await createProjectNextTool().execute({ action: 'list' }, exec(cwd));
  assert.doesNotMatch(finalList.content, /创建并激活一个科研目标/);
  assert.doesNotMatch(finalList.content, /更早的已完成行动/);
});

test('无项目时只读工具返回可读提示，变更工具仍使用旧 vault', async () => {
  const cwd = workspace();
  for (const [tool, args] of [
    [createProjectStatusTool(), {}], [createProjectNextTool(), { action: 'list' }],
    [createProjectResumeTool(), {}], [createProjectNextTool(), { action: 'select', actionId: 'action-missing' }],
    [createProjectNextTool(), { action: 'complete', actionId: 'action-missing' }],
  ]) {
    const result = await tool.execute(args, exec(cwd));
    assert.match(result.content, /未关联|未找到|暂无/);
  }
  const goalId = await startGoal(cwd);
  assert.equal(listRecords(resolveVaultDir(cwd), 'goals').length, 1);
  assert.ok(goalId);
});

test('项目输入校验拒绝非法字段、边界与枚举', async () => {
  const invalid = [
    [validateProjectInitInput, {}],
    [validateProjectInitInput, { title: 'x'.repeat(201), objective: 'x' }],
    [validateProjectInitInput, { title: 'x', objective: 'x'.repeat(5001) }],
    [validateProjectInitInput, { title: 'x', objective: 'x', tags: Array.from({ length: 51 }, () => 'tag') }],
    [validateProjectInitInput, { title: 'x', objective: 'x', milestones: Array.from({ length: 101 }, (_, i) => `m${i}`) }],
    [validateProjectOpenInput, { projectId: '../bad' }],
    [validateProjectStatusInput, { view: 'other' }],
    [validateProjectNextInput, {}],
    [validateProjectNextInput, { action: 'list', actionId: 'x' }],
    [validateProjectNextInput, { action: 'select' }],
    [validateProjectNextInput, { action: 'complete', actionId: '../bad' }],
    [validateProjectListInput, { limit: 0 }],
  ];
  for (const [validate, input] of invalid) {
    assert.throws(() => validate(input), { code: 'INVALID_INPUT' });
  }
  validateProjectListInput({});
  validateProjectResumeInput({});
  validateProjectInitInput({ title: 'x', objective: 'x', tags: [], milestones: [] });
  const cwd = workspace();
  await assert.rejects(createProjectOpenTool().execute({ projectId: '../bad' }, exec(cwd)), ToolArgsError);
  await assert.rejects(createProjectNextTool().execute({ action: 'select' }, exec(cwd)), ToolArgsError);
});

test('打开全局项目后 goal/review/lab-log/audit 自动写项目 vault 与时间线', async () => {
  const source = workspace('source');
  await createProjectInitTool().execute({ title: '集成项目', objective: '闭环验证' }, exec(source));
  const project = loadProject(source);
  const cwd = workspace('opened');
  await createProjectOpenTool().execute({ projectId: project.id }, exec(cwd));
  const goalId = await startGoal(cwd);
  assert.equal(loadProject(cwd).activeGoalId, goalId);
  assert.ok(listRecords(project.vaultDir, 'goals').some((goal) => goal.id === goalId));
  assert.deepEqual(listRecords(resolveVaultDir(cwd), 'goals'), []);

  const reviewed = await createGoalReviewTool().execute({ goalId, ...review(), criticalFlaws: [], requiredFixes: ['补充消融'] }, exec(cwd));
  assert.match(reviewed.content, /最终盲评分/);
  const checkpointed = await createGoalStatusTool().execute({ action: 'checkpoint', goalId, checkpointNote: '固定数据版本' }, exec(cwd));
  assert.match(checkpointed.content, /固定数据版本/);
  const logged = await createLabLogTool().execute({ title: '基线实验', outcome: 'negative', lessonLearned: '跨工况失效' }, exec(cwd));
  assert.match(logged.content, /已归档实验记录/);
  const audited = await createAuditPaperTool().execute({
    title: '基线论文', physicalConditions: '12kHz', splitStrategy: 'group-by-subject',
    codeAvailability: 'verified', crossConditionTested: true, statisticalTestPresent: true,
  }, exec(cwd));
  assert.match(audited.content, /审计/);

  const queried = await createLabQueryTool().execute({ query: '基线' }, exec(cwd));
  assert.match(queried.content, /基线/);
  const updated = loadProject(cwd);
  assert.equal(updated.activeGoalId, goalId);
  assert.deepEqual(new Set(updated.timeline.map((entry) => entry.type)), new Set(['goal', 'review', 'experiment', 'audit']));
  assert.equal(updated.timeline.filter((entry) => entry.type === 'goal').length, 2);
  assert.ok(updated.nextActions.length >= 2);
  assert.ok(updated.nextActions.every((action) => action.status === 'pending'));
  const timeline = updated.timeline.map((entry) => `${entry.type}:${entry.refId ?? ''}`);
  assert.ok(timeline.includes(`review:${goalId}`));
  assert.ok(timeline.some((entry) => entry.startsWith('experiment:exp-')));
  assert.ok(timeline.some((entry) => entry.startsWith('audit:audit-')));
});

test('新目标激活时替换项目旧的 activeGoalId', async () => {
  const cwd = workspace();
  await createProjectInitTool().execute({ title: '目标切换', objective: '验证激活目标' }, exec(cwd));
  const firstId = await startGoal(cwd);
  await createGoalStatusTool().execute({ action: 'pause', goalId: firstId }, exec(cwd));
  const secondId = await startGoal(cwd, { title: '第二个目标' });
  assert.notEqual(secondId, firstId);
  assert.equal(loadProject(cwd).activeGoalId, secondId);
});

test('跨项目 A→B 的 review/status/usage 仅操作 B vault，显式 goalId 也不跨库', async () => {
  const cwdA = workspace('A');
  await createProjectInitTool().execute({ title: '项目 A', objective: '隔离目标' }, exec(cwdA));
  const goalA = await startGoal(cwdA, { title: '目标 A' });
  await createGoalReviewTool().execute({ ...review(), criticalFlaws: ['A 的硬伤'] }, exec(cwdA));

  const cwdB = workspace('B');
  await createProjectInitTool().execute({ title: '项目 B', objective: '独立推进' }, exec(cwdB));
  const goalB = await startGoal(cwdB, { title: '目标 B' });

  const reviewed = await createGoalReviewTool().execute({ ...review(), summary: 'B 的盲评' }, exec(cwdB));
  assert.match(reviewed.content, /目标 B/);
  const checkpointed = await createGoalStatusTool().execute({ action: 'checkpoint', checkpointNote: 'B 的检查点' }, exec(cwdB));
  assert.match(checkpointed.content, /B 的检查点/);
  const used = await createGoalUsageTool().execute({ tokens: 7 }, exec(cwdB));
  assert.match(used.content, /tokensUsed=7/);

  const goalsA = listRecords(loadProject(cwdA).vaultDir, 'goals');
  const goalsB = listRecords(loadProject(cwdB).vaultDir, 'goals');
  assert.equal(goalsA.find((goal) => goal.id === goalA).reviews.length, 1);
  assert.equal(goalsA.find((goal) => goal.id === goalA).tokensUsed, 0);
  assert.deepEqual(goalsA.find((goal) => goal.id === goalA).checkpoints, []);
  assert.equal(goalsB.find((goal) => goal.id === goalB).reviews.length, 1);
  assert.equal(goalsB.find((goal) => goal.id === goalB).tokensUsed, 7);
  assert.equal(goalsB.find((goal) => goal.id === goalB).checkpoints.length, 1);

  const crossReview = await createGoalReviewTool().execute({ goalId: goalA, ...review() }, exec(cwdB));
  assert.match(crossReview.content, /未找到活跃/);
  const crossStatus = await createGoalStatusTool().execute({ action: 'get', goalId: goalA }, exec(cwdB));
  assert.match(crossStatus.content, /没有活跃/);
  const crossUsage = await createGoalUsageTool().execute({ goalId: goalA, tokens: 1 }, exec(cwdB));
  assert.match(crossUsage.content, /没有活跃/);
});

test('goal-start 写入目标后项目同步失败仍成功并返回同步警告', async () => {
  const cwd = workspace();
  await createProjectInitTool().execute({ title: '目标同步降级', objective: '目标记录优先' }, exec(cwd));
  const project = loadProject(cwd);
  fs.rmSync(path.join(project.vaultDir, 'PROJECT.md'), { force: true });
  fs.mkdirSync(path.join(project.vaultDir, 'PROJECT.md'));

  const result = await createGoalStartTool().execute({ title: '已保存目标', objective: '不得因同步失败而失败' }, exec(cwd));

  assert.match(result.content, /已启动持久化科研目标/);
  assert.match(result.content, /项目同步警告：/);
  assert.equal(listRecords(project.vaultDir, 'goals').length, 1);
});

test('lab-log 写入成功后项目同步失败仍成功并返回同步警告', async () => {
  const cwd = workspace();
  await createProjectInitTool().execute({ title: '同步降级', objective: '实验记录优先' }, exec(cwd));
  const project = loadProject(cwd);
  fs.rmSync(path.join(project.vaultDir, 'PROJECT.md'), { force: true });
  fs.mkdirSync(path.join(project.vaultDir, 'PROJECT.md'));

  const result = await createLabLogTool().execute({
    title: '同步失败仍归档', outcome: 'negative', lessonLearned: '记录必须保留',
  }, exec(cwd));

  assert.match(result.content, /已归档实验记录/);
  assert.match(result.content, /项目同步警告：/);
  const experiments = listRecords(project.vaultDir, 'experiments');
  assert.equal(experiments.length, 1);
  assert.equal(experiments[0].title, '同步失败仍归档');
});

test('goal-usage 同步行动但不追加时间线', async () => {
  const cwd = workspace();
  await createProjectInitTool().execute({ title: '预算项目', objective: '记录用量' }, exec(cwd));
  const goalId = await startGoal(cwd);
  const before = loadProject(cwd).timeline.length;
  const result = await createGoalUsageTool().execute({ goalId, tokens: 10, cost: 0.01 }, exec(cwd));
  assert.match(result.content, /已记录目标/);
  assert.equal(loadProject(cwd).timeline.length, before);
});

test('StorageError 与 ValidationError 转为可读 content', async () => {
  const cwd = workspace();
  const initialized = await createProjectInitTool().execute({ title: '重复项目', objective: '测试' }, exec(cwd));
  assert.ok(initialized.content);
  const duplicate = await createProjectInitTool().execute({ title: '重复项目', objective: '测试' }, exec(cwd));
  assert.match(duplicate.content, /已存在项目/);
  const missing = await createProjectOpenTool().execute({ projectId: 'proj-missing' }, exec(workspace('missing')));
  assert.match(missing.content, /未.*登记/);
  const cwd2 = workspace('empty');
  await createProjectInitTool().execute({ title: '临时项目', objective: '测试' }, exec(cwd2));
  const opened = await createProjectOpenTool().execute({ projectId: loadProject(cwd).id }, exec(cwd2));
  assert.match(opened.content, /PROJECT_ALREADY_EXISTS/);
  const cwd3 = workspace('empty-3');
  const openedOther = await createProjectOpenTool().execute({ projectId: loadProject(cwd).id }, exec(cwd3));
  assert.match(openedOther.content, /项目总览/);
});
