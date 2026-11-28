import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';

import { apply } from '../lib/index.js';
import { loadProject } from '../lib/core/project-store.js';
import { hashFileSha256, listRecords, resolveVaultDir } from '../lib/core/storage.js';

let root;
let previousDataDir;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-project-e2e-'));
  previousDataDir = process.env.DSH_RESEARCH_FORGE_DATA;
  process.env.DSH_RESEARCH_FORGE_DATA = path.join(root, 'global-data');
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

function createHost() {
  const contexts = [];
  const sections = [];
  const handlers = new Map();
  const tools = new Map();
  const warnings = [];
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool); } },
    systemPrompt: {
      section(section) { sections.push(section); },
      context(context) { contexts.push(context); },
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    logger: { warn(message) { warnings.push(message); } },
  };
  apply(ctx);
  return { contexts, sections, handlers, tools, warnings };
}

function execFor(cwd, sessionId = 'session-main') {
  return { agent: { session: { header: { cwd, id: sessionId } } } };
}

function agentFor(cwd, sessionId = 'session-main') {
  return { session: { header: { cwd, id: sessionId } } };
}

function matchId(content, pattern) {
  const match = content.match(pattern);
  assert.ok(match, `missing id in output: ${content}`);
  return match[1];
}

test('持久化项目端到端：宿主生命周期、目标、盲评、实验与行动卡闭环', async () => {
  const cwd = workspace();
  const host = createHost();

  assert.equal(host.tools.size, 15);
  assert.ok(host.contexts.some((entry) => entry.name === 'research-forge:project'));
  assert.ok(host.handlers.get('agent/created')?.length);
  assert.ok(host.handlers.get('agent/pre-step')?.length);

  const initialized = await host.tools.get('research_project_init').execute({
    title: '跨工况颤振预警',
    objective: '建立可复现的颤振特征与预警流程',
    tags: ['vibration', 'baseline'],
    milestones: [{ title: '固定数据版本', status: 'active' }],
  }, execFor(cwd));
  assert.match(initialized.content, /项目总览：跨工况颤振预警/);

  const project = loadProject(cwd);
  assert.ok(project);
  assert.equal(project.title, '跨工况颤振预警');
  assert.equal(project.milestones[0].title, '固定数据版本');
  assert.ok(fs.existsSync(path.join(project.vaultDir, 'project.json')));
  assert.ok(fs.existsSync(path.join(project.vaultDir, 'PROJECT.md')));

  const context = host.contexts.find((entry) => entry.name === 'research-forge:project');
  const contextText = context.text({ agent: agentFor(cwd) });
  assert.match(contextText, /项目：跨工况颤振预警/);
  assert.match(contextText, /目标：建立可复现的颤振特征与预警流程/);
  assert.match(contextText, /下一步/);

  const injected = [];
  const resumedAgent = {
    ...agentFor(cwd),
    inject(message) { injected.push(message); },
  };
  const created = host.handlers.get('agent/created')[0];
  await created({ agent: resumedAgent, source: 'resume' });
  await created({ agent: resumedAgent, source: 'resume' });
  assert.equal(injected.length, 1);
  assert.match(injected[0].content[0].text, /项目：跨工况颤振预警/);
  assert.match(injected[0].content[0].text, /已恢复科研项目/);

  const continueMessage = createUserMessage({
    content: [{ type: 'text', text: '继续' }],
    source: { kind: 'user' },
  });
  const decision = { kind: 'enter', messages: [continueMessage], startsRequestSeries: false };
  const preStep = host.handlers.get('agent/pre-step')[0];
  const entered = await preStep(
    { agent: agentFor(cwd), messages: [continueMessage] },
    async () => decision,
  );
  assert.equal(entered.messages.length, 2);
  assert.match(entered.messages[1].content[0].text, /检测到继续项目意图/);
  assert.match(entered.messages[1].content[0].text, /行动卡/);
  assert.match(entered.messages[1].content[0].text, /等待用户明确确认/);

  const deliverablePath = path.join(cwd, 'deliverable.md');
  fs.writeFileSync(deliverablePath, '# 颤振预警基线报告\n\n已验证跨工况特征。\n', 'utf8');
  const started = await host.tools.get('research_goal_start').execute({
    title: '验证临界慢化特征',
    objective: '在独立工况数据上验证预警有效性',
    deliverablePath,
    checklist: ['固定数据版本'],
  }, execFor(cwd));
  const goalId = matchId(started.content, /ID: `([^`]+)`/);
  let updatedProject = loadProject(cwd);
  assert.equal(updatedProject.activeGoalId, goalId);
  assert.ok(updatedProject.timeline.some((entry) => entry.type === 'goal' && entry.refId === goalId));
  assert.ok(listRecords(project.vaultDir, 'goals').some((goal) => goal.id === goalId));

  const reviewed = await host.tools.get('research_goal_review').execute({
    goalId,
    deliverableVersion: 'v1',
    noveltyAndFraming: 22,
    methodologyRigor: 22,
    experimentAndLeakage: 22,
    writingAndFigures: 13,
    reproducibility: 9,
    criticalFlaws: [],
    requiredFixes: [],
    strengths: ['基线可复现'],
    summary: '证据完整，达到当前验收门槛',
  }, execFor(cwd));
  assert.match(reviewed.content, /最终盲评分/);
  assert.match(reviewed.content, /SHA256/);
  const reviewedGoal = listRecords(project.vaultDir, 'goals').find((goal) => goal.id === goalId);
  assert.equal(reviewedGoal.reviews.at(-1).finalScore, 88);
  assert.equal(reviewedGoal.reviews.at(-1).deliverableSha256, hashFileSha256(deliverablePath));
  assert.equal(reviewedGoal.reviews.at(-1).deliverableVerification, 'verified');
  updatedProject = loadProject(cwd);
  assert.ok(updatedProject.timeline.some((entry) => entry.type === 'review' && entry.refId === goalId));

  const artifactPath = path.join(cwd, 'baseline-result.json');
  fs.writeFileSync(artifactPath, JSON.stringify({ f1: 0.91, seed: 42 }), 'utf8');
  const logged = await host.tools.get('research_lab_log').execute({
    title: '跨工况基线实验',
    outcome: 'success',
    conditions: '12kHz, SNR=10dB, seed=42',
    metrics: 'F1=0.91',
    artifactPaths: ['baseline-result.json'],
    lessonLearned: '跨工况特征稳定，仍需独立设备复验',
  }, execFor(cwd));
  assert.match(logged.content, /SHA256/);
  const experimentId = matchId(logged.content, /实验记录 `([^`]+)`/);
  const experiment = listRecords(project.vaultDir, 'experiments').find((entry) => entry.id === experimentId);
  assert.equal(experiment.artifacts.length, 1);
  assert.equal(experiment.artifacts[0].sha256, hashFileSha256(artifactPath));
  assert.equal(experiment.artifacts[0].relativePath, 'baseline-result.json');
  updatedProject = loadProject(cwd);
  assert.ok(updatedProject.timeline.some((entry) => entry.type === 'experiment' && entry.refId === experimentId));

  const overview = await host.tools.get('research_project_status').execute({}, execFor(cwd));
  assert.match(overview.content, /项目总览：跨工况颤振预警/);
  assert.match(overview.content, /真实进度/);
  assert.match(overview.content, /目标：已完成 0\/1；活跃 1/);
  assert.match(overview.content, /实验：1 个/);
  assert.match(overview.content, /验证临界慢化特征/);
  assert.match(overview.content, /88 分/);
  assert.match(overview.content, /下一步行动/);

  const briefing = await host.tools.get('research_project_status').execute({ view: 'briefing' }, execFor(cwd));
  assert.match(briefing.content, /项目：跨工况颤振预警/);
  assert.match(briefing.content, /最新盲评：第 1 轮，88 分，通过/);
  assert.match(briefing.content, /下一步/);

  const nextList = await host.tools.get('research_project_next').execute({ action: 'list' }, execFor(cwd));
  const actionId = matchId(nextList.content, /行动卡 ID：`([^`]+)`/);
  const selected = await host.tools.get('research_project_next').execute({ action: 'select', actionId }, execFor(cwd));
  assert.match(selected.content, /已选择行动/);
  assert.equal(loadProject(cwd).nextActions.find((action) => action.id === actionId).status, 'selected');
  const completed = await host.tools.get('research_project_next').execute({ action: 'complete', actionId }, execFor(cwd));
  assert.match(completed.content, /已完成行动/);
  assert.equal(loadProject(cwd).nextActions.find((action) => action.id === actionId).status, 'done');
});

test('无项目目录仍可使用原有 goal 工具且不会创建项目', async () => {
  const cwd = workspace('legacy');
  const host = createHost();
  const context = host.contexts.find((entry) => entry.name === 'research-forge:project');
  assert.equal(context.text({ agent: agentFor(cwd, 'session-legacy') }), '');

  const started = await host.tools.get('research_goal_start').execute({
    title: '无项目兼容目标',
    objective: '确认旧工具继续使用工作目录 vault',
  }, execFor(cwd, 'session-legacy'));
  const goalId = matchId(started.content, /ID: `([^`]+)`/);

  assert.equal(loadProject(cwd), null);
  assert.equal(fs.existsSync(path.join(cwd, '.research-forge', 'project.json')), false);
  assert.equal(fs.existsSync(path.join(cwd, '.research-forge', 'PROJECT.md')), false);
  assert.ok(listRecords(resolveVaultDir(cwd), 'goals').some((goal) => goal.id === goalId));
});
