import { createHash } from 'node:crypto';

import { checkGoalBudget, checkGoalCompletion, getGoalBudgetRemaining } from './goal-engine.js';
import {
  loadProject,
  resolveProjectContext,
  updateProject,
} from './project-store.js';
import { listRecords } from './storage.js';
import { redactPath, ValidationError } from './validation.js';

const RECENT_RECORD_LIMIT = 5;
export const MAX_TERMINAL_ACTIONS = 20;
const TERMINAL_OR_SELECTED_STATUSES = new Set(['selected', 'done', 'dismissed']);
const ACTION_PRIORITY = Object.freeze({
  'fix-review': 10,
  're-review': 20,
  'complete-checklist': 30,
  'resolve-blocker': 40,
  'analyze-negative': 50,
  'run-baseline': 60,
  'review-budget': 70,
  'create-goal': 80,
  'advance-milestone': 90,
});

function recordTimestamp(record) {
  return String(record?.updatedAt ?? record?.createdAt ?? '');
}

function sortRecent(records) {
  return [...records].sort((left, right) => (
    recordTimestamp(right).localeCompare(recordTimestamp(left))
    || String(left.id).localeCompare(String(right.id))
  ));
}

function pendingChecklist(goal) {
  return (goal?.checklist ?? [])
    .filter((item) => item && !item.done)
    .map((item) => String(item.item ?? '').trim())
    .filter(Boolean);
}

/** 读取项目 vault 中的真实科研记录；任何损坏或读取失败都直接暴露。 */
export function collectProjectSnapshot(cwd, project) {
  const context = resolveProjectContext(cwd);
  if (!context) return null;
  const effectiveProject = project ?? context.project;
  const vaultDir = context.vaultDir;
  const goals = listRecords(vaultDir, 'goals');
  const experiments = listRecords(vaultDir, 'experiments');
  const audits = listRecords(vaultDir, 'audits');
  const hypotheses = listRecords(vaultDir, 'hypotheses');
  const analogies = listRecords(vaultDir, 'analogies');
  const activeGoals = goals.filter((goal) => goal.status === 'active');
  const activeGoal = activeGoals.find((goal) => goal.id === effectiveProject.activeGoalId)
    ?? activeGoals[0]
    ?? null;
  const reviews = Array.isArray(activeGoal?.reviews) ? activeGoal.reviews : [];

  return {
    project: effectiveProject,
    vaultDir,
    goals,
    experiments,
    audits,
    hypotheses,
    analogies,
    activeGoal,
    latestReview: reviews.at(-1) ?? null,
    recentExperiments: sortRecent(experiments).slice(0, RECENT_RECORD_LIMIT),
    recentAudits: sortRecent(audits).slice(0, RECENT_RECORD_LIMIT),
    counts: {
      goals: goals.length,
      experiments: experiments.length,
      audits: audits.length,
      hypotheses: hypotheses.length,
      analogies: analogies.length,
    },
  };
}

function summarizeBudget(goal) {
  if (!goal) return null;
  const normalized = structuredClone(goal);
  const budget = checkGoalBudget(normalized);
  const remaining = getGoalBudgetRemaining(normalized);
  return {
    maxTokens: normalized.maxTokens,
    tokensUsed: normalized.tokensUsed,
    tokensRemaining: remaining.tokensRemaining,
    maxDurationMs: normalized.maxDurationMs,
    durationRemainingMs: remaining.durationRemainingMs,
    maxCost: normalized.maxCost,
    costUsed: normalized.costUsed,
    costRemaining: remaining.costRemaining,
    iterationsRemaining: remaining.iterationsRemaining,
    exhausted: !budget.ok,
    code: budget.code,
    type: budget.type,
    reason: budget.reason,
  };
}

/** 只推导可核验计数与预算，不生成虚假的完成百分比。 */
export function deriveProjectProgress(snapshot) {
  if (!snapshot?.project) throw new ValidationError('snapshot', 'must contain a project');
  const goals = Array.isArray(snapshot.goals) ? snapshot.goals : [];
  const experiments = Array.isArray(snapshot.experiments) ? snapshot.experiments : [];
  const audits = Array.isArray(snapshot.audits) ? snapshot.audits : [];
  return {
    totalGoals: goals.length,
    completedGoals: goals.filter((goal) => goal.status === 'completed').length,
    activeGoals: goals.filter((goal) => goal.status === 'active').length,
    totalExperiments: experiments.length,
    negativeExperiments: experiments.filter((experiment) => experiment.outcome === 'negative').length,
    totalAudits: audits.length,
    openBlockers: (snapshot.project.blockers ?? []).length,
    pendingChecklistItems: goals.reduce((total, goal) => total + pendingChecklist(goal).length, 0),
    latestReview: snapshot.latestReview ?? null,
    budgetSummary: summarizeBudget(snapshot.activeGoal ?? null),
  };
}

function stableActionId(code, refId) {
  const full = `${code}-${refId}`;
  if (full.length <= 128) return full;
  const digest = createHash('sha256').update(full).digest('hex').slice(0, 16);
  return `${code}-${digest}`;
}

function makeAction({ code, refId, idRef, title, reason, firstStep, expectedOutput, risk, estimatedTokens }) {
  return {
    id: stableActionId(code, idRef ?? refId),
    title,
    reason,
    firstStep,
    expectedOutput,
    risk,
    estimatedTokens,
    status: 'pending',
    priority: ACTION_PRIORITY[code],
    source: 'rule',
    code,
    ...(refId ? { refId } : {}),
  };
}

function normalizeLimit(limit) {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new ValidationError('limit', 'must be a non-negative integer');
  }
  return limit;
}

function completionReasons(goal) {
  try {
    return checkGoalCompletion(structuredClone(goal)).reasons;
  } catch (error) {
    return [`无法核验目标完成条件：${error.message}`];
  }
}

/** 根据确定性证据规则生成下一步行动；较小 priority 优先。 */
export function generateNextActions(snapshot, { limit = 5 } = {}) {
  const maxActions = normalizeLimit(limit);
  if (!snapshot?.project || maxActions === 0) return [];
  const { project, activeGoal, latestReview } = snapshot;
  if (['completed', 'archived'].includes(project.status)) return [];
  if (!activeGoal) {
    return [makeAction({
      code: 'create-goal',
      refId: project.id,
      title: '创建并激活一个科研目标',
      reason: '项目尚未关联 activeGoal，无法形成可执行的科研闭环。',
      firstStep: '用 research_goal_start 创建目标，并把返回的 goalId 设为项目活跃目标。',
      expectedOutput: '具有明确交付物、检查清单与预算上限的活跃目标。',
      risk: '目标范围过大或交付物不可核验。',
      estimatedTokens: 800,
    })].slice(0, maxActions);
  }

  const actions = [];
  const reviewCycleRef = latestReview
    ? `${activeGoal.id}-${latestReview.round ?? 0}-${latestReview.deliverableSha256 || 'unverified'}`
    : `${activeGoal.id}-0-unverified`;
  if (latestReview && !latestReview.passed) {
    const fixes = Array.isArray(latestReview.requiredFixes) ? latestReview.requiredFixes.filter(Boolean) : [];
    actions.push(makeAction({
      code: 'fix-review',
      refId: activeGoal.id,
      idRef: reviewCycleRef,
      title: '落实最新盲评的未通过项',
      reason: `最新盲评未通过（${latestReview.finalScore ?? '未知'} 分）${fixes.length ? `：${fixes.join('；')}` : '。'}`,
      firstStep: fixes.length
        ? `逐项处理 requiredFixes：${fixes.join('；')}。`
        : '读取最新盲评 summary 与 criticalFlaws，先修复可核验的硬伤。',
      expectedOutput: '更新后的交付物，以及覆盖每条 requiredFixes 的修改说明。',
      risk: '未验证修改有效性，或只改表述未补证据。',
      estimatedTokens: 2500,
    }));
  }

  const deliveryReasons = completionReasons(activeGoal)
    .filter((reason) => /STALE|未验证|unverified/i.test(reason));
  if ((latestReview && !latestReview.passed) || deliveryReasons.length > 0) {
    actions.push(makeAction({
      code: 're-review',
      refId: activeGoal.id,
      idRef: reviewCycleRef,
      title: '重新核验交付物并执行盲评',
      reason: latestReview && !latestReview.passed
        ? '最新盲评未通过；完成修复后必须重新盲评，不能沿用旧评审结论。'
        : deliveryReasons.join('；'),
      firstStep: '确认 deliverablePath 可读且内容已更新，然后调用 research_goal_review 绑定当前版本。',
      expectedOutput: '绑定当前交付物 SHA256 的最新盲评记录。',
      risk: '旧版本评审被误用于新交付物。',
      estimatedTokens: 1800,
    }));
  }

  const checklistItems = pendingChecklist(activeGoal);
  if (checklistItems.length > 0) {
    actions.push(makeAction({
      code: 'complete-checklist',
      refId: activeGoal.id,
      title: '完成活跃目标的必达检查项',
      reason: `仍有 ${checklistItems.length} 项检查项未完成：${checklistItems.join('；')}。`,
      firstStep: `从「${checklistItems[0]}」开始，保存可核验证据后再标记完成。`,
      expectedOutput: '检查项状态更新及对应证据路径或实验记录。',
      risk: '仅勾选状态但没有留下证据。',
      estimatedTokens: 1200,
    }));
  }

  const blockers = project.blockers ?? [];
  if (blockers.length > 0) {
    actions.push(makeAction({
      code: 'resolve-blocker',
      refId: activeGoal.id,
      title: '解除项目阻塞',
      reason: `当前有 ${blockers.length} 项阻塞：${blockers.join('；')}。`,
      firstStep: `先处理阻塞「${blockers[0]}」，记录负责人、依赖与解除条件。`,
      expectedOutput: '阻塞被解除，或形成带下一步条件的明确记录。',
      risk: '在依赖未解除时继续消耗研究预算。',
      estimatedTokens: 600,
    }));
  }

  const latestExperiment = sortRecent(snapshot.experiments ?? [])[0];
  if (latestExperiment && ['negative', 'inconclusive'].includes(latestExperiment.outcome)) {
    actions.push(makeAction({
      code: 'analyze-negative',
      refId: latestExperiment.id,
      title: '复盘最近的非阳性实验',
      reason: `最近实验「${latestExperiment.title || latestExperiment.id}」的结果为 ${latestExperiment.outcome}。`,
      firstStep: '对照原假设检查工况、指标与产物，区分证据不足、实现问题和假设被证伪。',
      expectedOutput: '可追溯的复盘结论，以及下一步可证伪的验证动作。',
      risk: '把单次阴性结果直接当作科学结论。',
      estimatedTokens: 1000,
    }));
  }

  if ((snapshot.experiments ?? []).length === 0) {
    actions.push(makeAction({
      code: 'run-baseline',
      refId: activeGoal.id,
      title: '运行并归档基线实验',
      reason: '项目尚无实验记录，当前没有可比较的实证基线。',
      firstStep: '按活跃目标固定数据版本、评价指标与随机种子，运行最小基线并写入 research_lab_log。',
      expectedOutput: '包含条件、指标、产物与复盘结论的基线实验记录。',
      risk: '基线设置与目标问题不一致，导致后续比较失真。',
      estimatedTokens: 1500,
    }));
  }

  const budget = summarizeBudget(activeGoal);
  if (budget?.exhausted) {
    actions.push(makeAction({
      code: 'review-budget',
      refId: activeGoal.id,
      title: '复核并调整研究预算',
      reason: `预算检查：${budget.reason || '活跃目标预算已耗尽。'}`,
      firstStep: '核对已用预算与剩余工作，决定暂停、缩减范围或明确提高上限。',
      expectedOutput: '新的预算决策及对应的目标范围调整。',
      risk: '未经复核直接扩大预算，或无限续跑。',
      estimatedTokens: 400,
    }));
  }

  if (actions.length === 0) {
    const milestones = project.milestones ?? [];
    const milestone = milestones.find((item) => item.status === 'active')
      ?? milestones.find((item) => item.status === 'pending')
      ?? milestones.find((item) => item.status === 'blocked');
    actions.push(makeAction({
      code: 'advance-milestone',
      refId: milestone?.id ?? activeGoal.id,
      title: milestone ? `推进里程碑：${milestone.title}` : `推进活跃目标：${activeGoal.title || activeGoal.id}`,
      reason: milestone
        ? `里程碑「${milestone.title}」当前状态为 ${milestone.status}。`
        : '活跃目标尚未完成，且当前没有更具体的未通过项或阻塞。',
      firstStep: milestone
        ? '把里程碑拆成一个可验证的最小产出，并在本轮完成后更新状态。'
        : '围绕活跃目标确定下一个可证伪的最小验证步骤。',
      expectedOutput: '可核验的阶段性产出及更新后的里程碑或目标记录。',
      risk: '阶段产出与最终交付物之间缺少验证关系。',
      estimatedTokens: 1200,
    }));
  }

  return actions
    .sort((left, right) => left.priority - right.priority || left.id.localeCompare(right.id))
    .slice(0, maxActions);
}

function requireProject(cwd) {
  const project = loadProject(cwd);
  if (!project) throw new ValidationError('cwd', 'no project is associated with this directory');
  return project;
}

function mergeActions(existingActions, generatedActions) {
  const existingById = new Map(existingActions.map((action) => [action.id, action]));
  const generatedById = new Map(generatedActions.map((action) => [action.id, action]));
  const merged = generatedActions
    .filter((action) => !existingById.has(action.id))
    .map((action) => ({ ...action }));
  for (const action of existingActions) {
    const generated = generatedById.get(action.id);
    if (generated) {
      merged.push({ ...generated, status: action.status });
    } else if (TERMINAL_OR_SELECTED_STATUSES.has(action.status)) {
      merged.push({ ...action });
    }
  }

  // 最终不变量：pending 全部保留；terminal 按数组顺序仅保留最近 20 张，规则重新生成也不例外。
  const pending = merged.filter((action) => action.status === 'pending');
  const terminal = merged
    .filter((action) => TERMINAL_OR_SELECTED_STATUSES.has(action.status))
    .slice(-MAX_TERMINAL_ACTIONS);
  return [...pending, ...terminal];
}

/** 同步规则行动与项目状态；所有读改写都在 updateProject 的项目锁内完成。 */
export function syncProject(cwd, { event, limit = 5 } = {}) {
  if (!loadProject(cwd)) return { project: null, snapshot: null, actions: [] };
  let snapshot;
  const saved = updateProject(cwd, (current) => {
    snapshot = collectProjectSnapshot(cwd, current);
    const generatedActions = generateNextActions(snapshot, { limit });
    current.nextActions = mergeActions(current.nextActions ?? [], generatedActions);
    current.activeGoalId = snapshot.activeGoal?.id ?? null;
    if (!current.currentFocus?.trim() && current.nextActions[0]) {
      current.currentFocus = current.nextActions[0].title;
    }
    if (Array.isArray(event?.blockers)) current.blockers = event.blockers;
    return current;
  }, { event });
  snapshot.project = saved;
  return { project: saved, snapshot, actions: saved.nextActions };
}

/** 科研记录已成功写入后的安全项目同步；同步失败不反转业务写入结果。 */
export function syncProjectAfterWrite(cwd, options = {}) {
  try {
    const result = syncProject(cwd, options);
    return { ...result, synced: true, warning: '' };
  } catch (error) {
    return {
      project: null,
      snapshot: null,
      actions: [],
      synced: false,
      warning: `项目同步警告：${redactPath(String(error?.message || error))}（科研记录已保存，项目同步可稍后重试）`,
    };
  }
}

/** 选择一条 pending 行动，并记录决策时间线。 */
export function selectProjectAction(cwd, actionId) {
  const project = requireProject(cwd);
  const action = project.nextActions.find((candidate) => candidate.id === actionId);
  if (!action) throw new ValidationError('actionId', '行动不存在');
  return updateProject(cwd, (current) => {
    const latestAction = current.nextActions.find((candidate) => candidate.id === actionId);
    if (!latestAction) throw new ValidationError('actionId', '行动不存在');
    if (latestAction.status !== 'pending') {
      throw new ValidationError('actionId', `action must be pending (current: ${latestAction.status})`);
    }
    for (const candidate of current.nextActions) {
      if (candidate.status === 'selected') candidate.status = 'pending';
    }
    latestAction.status = 'selected';
    current.nextActions.splice(current.nextActions.indexOf(latestAction), 1);
    current.nextActions.push(latestAction);
    current.currentFocus = latestAction.title;
    return current;
  }, {
    event: {
      type: 'decision', title: `选择行动：${action.title}`,
      summary: `第一步：${action.firstStep || '未填写'}`, refId: action.id,
    },
  });
}

/** 完成一条 selected 或已 done 的行动，并记录里程碑时间线。 */
export function completeProjectAction(cwd, actionId) {
  const project = requireProject(cwd);
  const action = project.nextActions.find((candidate) => candidate.id === actionId);
  if (!action) throw new ValidationError('actionId', '行动不存在');
  return updateProject(cwd, (current) => {
    const latestAction = current.nextActions.find((candidate) => candidate.id === actionId);
    if (!latestAction) throw new ValidationError('actionId', '行动不存在');
    if (!['selected', 'done'].includes(latestAction.status)) {
      throw new ValidationError('actionId', `action must be selected or done (current: ${latestAction.status})`);
    }
    latestAction.status = 'done';
    current.nextActions.splice(current.nextActions.indexOf(latestAction), 1);
    current.nextActions.push(latestAction);
    return current;
  }, {
    event: {
      type: 'milestone', title: `完成行动：${action.title}`,
      summary: `预期产出：${action.expectedOutput || '未填写'}`, refId: action.id,
    },
  });
}

function asSnapshot(snapshotOrProject) {
  if (snapshotOrProject?.project && Array.isArray(snapshotOrProject.goals)) return snapshotOrProject;
  const project = snapshotOrProject;
  if (!project) throw new ValidationError('snapshotOrProject', 'must be a project or snapshot');
  return {
    project,
    goals: [],
    experiments: [],
    audits: [],
    activeGoal: null,
    latestReview: null,
    recentExperiments: [],
    recentAudits: [],
  };
}

function formatRemaining(value, unit = '') {
  return value === null || value === undefined ? '不限' : `${value}${unit}`;
}

function formatBudget(budget) {
  if (!budget) return '未设置活跃目标预算';
  return [
    `token ${budget.tokensUsed ?? 0}/${budget.maxTokens === 0 ? '不限' : budget.maxTokens}（剩余 ${formatRemaining(budget.tokensRemaining)}）`,
    `时长剩余 ${formatRemaining(budget.durationRemainingMs, 'ms')}`,
    `cost ${budget.costUsed ?? 0}/${budget.maxCost === 0 ? '不限' : budget.maxCost}（剩余 ${formatRemaining(budget.costRemaining)}）`,
    `迭代剩余 ${budget.iterationsRemaining}`,
    budget.exhausted ? `已耗尽：${budget.reason}` : '预算未耗尽',
  ].join('；');
}

function overviewActions(snapshot) {
  if (snapshot.project.nextActions?.length) return snapshot.project.nextActions;
  return generateNextActions(snapshot);
}

/** 渲染适合直接发送给用户的 Markdown 项目总览。 */
export function renderProjectOverview(snapshotOrProject) {
  const snapshot = asSnapshot(snapshotOrProject);
  const { project, activeGoal, latestReview } = snapshot;
  const progress = deriveProjectProgress(snapshot);
  const lines = [
    `# 项目总览：${project.title}`,
    '',
    `- **项目 ID**：\`${project.id}\``,
    `- **状态**：\`${project.status}\``,
    `- **当前焦点**：${project.currentFocus || '未设置'}`,
    '',
    '## 项目目标',
    '',
    project.objective,
    '',
    '## 真实进度',
    '',
    `- 目标：已完成 ${progress.completedGoals}/${progress.totalGoals}；活跃 ${progress.activeGoals}`,
    `- 实验：${progress.totalExperiments} 个，其中 negative ${progress.negativeExperiments} 个`,
    `- 审计：${progress.totalAudits} 个`,
    `- 未完成检查项：${progress.pendingChecklistItems} 项`,
    `- 未解除阻塞：${progress.openBlockers} 项`,
    '',
    '## 活跃目标与最新盲评',
    '',
  ];

  if (!activeGoal) lines.push('未设置活跃目标。');
  else {
    lines.push(`- **目标**：${activeGoal.title || activeGoal.id}（\`${activeGoal.id}\`）`);
    lines.push(`- **目标状态**：\`${activeGoal.status}\``);
    lines.push(`- **目标描述**：${activeGoal.objective || '未填写'}`);
    if (!latestReview) lines.push('- **最新盲评**：暂无');
    else {
      lines.push(`- **最新盲评**：第 ${latestReview.round ?? '未知'} 轮，${latestReview.finalScore ?? '未知'} 分，${latestReview.passed ? '通过' : '未通过'}`);
      lines.push(`- **评审摘要**：${latestReview.summary || '未填写'}`);
      if (latestReview.requiredFixes?.length) {
        lines.push(`- **待修项**：${latestReview.requiredFixes.join('；')}`);
      }
    }
  }

  lines.push('', '## 预算', '', formatBudget(progress.budgetSummary), '', '## 最近实验', '');
  if (snapshot.recentExperiments.length === 0) lines.push('暂无实验记录。');
  for (const experiment of snapshot.recentExperiments.slice(0, 3)) {
    lines.push(`- **${experiment.title || experiment.id}** — \`${experiment.outcome || 'unknown'}\`；${experiment.lessonLearned || '未填写复盘'}`);
  }

  lines.push('', '## 最近审计', '');
  if (snapshot.recentAudits.length === 0) lines.push('暂无审计记录。');
  for (const audit of snapshot.recentAudits.slice(0, 3)) {
    lines.push(`- **${audit.title || audit.id}** — 可信度 ${audit.credibilityScore ?? '未知'}；${audit.verdict || '未填写结论'}`);
  }

  lines.push('', '## 阻塞', '');
  if ((project.blockers ?? []).length === 0) lines.push('无阻塞。');
  else lines.push(...project.blockers.map((blocker) => `- ${blocker}`));

  const actions = overviewActions(snapshot);
  lines.push('', '## 下一步行动', '');
  if (actions.length === 0) lines.push('暂无下一步行动。');
  actions.forEach((action, index) => {
    lines.push(
      `### ${index + 1}. ${action.title}`,
      '',
      `- **状态**：\`${action.status}\``,
      `- **原因**：${action.reason || '未填写'}`,
      `- **第一步**：${action.firstStep || '未填写'}`,
      `- **预期产出**：${action.expectedOutput || '未填写'}`,
      `- **风险**：${action.risk || '未填写'}`,
      `- **预计 tokens**：${action.estimatedTokens}`,
      '',
    );
  });

  const timeline = [...(project.timeline ?? [])]
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) || right.id.localeCompare(left.id))
    .slice(0, 5);
  lines.push('## 最近时间线', '');
  if (timeline.length === 0) lines.push('暂无时间线事件。');
  for (const entry of timeline) {
    lines.push(`- \`${entry.createdAt}\` **${entry.type} · ${entry.title}** — ${entry.summary}`);
  }
  lines.push('');
  return lines.join('\n');
}

function truncateText(text, maxChars) {
  if (text.length <= maxChars) return text;
  const marker = '…[已截断]';
  if (maxChars <= marker.length) return marker.slice(0, maxChars);
  return `${text.slice(0, maxChars - marker.length)}${marker}`;
}

/** 生成有长度上限的纯文本简报，供 systemPrompt.context 注入。 */
export function renderProjectBriefing(snapshotOrProject, { maxChars = 1800 } = {}) {
  if (!Number.isInteger(maxChars) || maxChars < 0) {
    throw new ValidationError('maxChars', 'must be a non-negative integer');
  }
  const snapshot = asSnapshot(snapshotOrProject);
  const { project, activeGoal, latestReview } = snapshot;
  const progress = deriveProjectProgress(snapshot);
  const actions = overviewActions(snapshot)
    .filter((action) => ['pending', 'selected'].includes(action.status))
    .slice(0, 3);
  const lines = [
    `项目：${project.title}（${project.id}）`,
    `目标：${project.objective}`,
    `状态：${project.status}`,
    `当前焦点：${project.currentFocus || '未设置'}`,
    `活跃目标：${activeGoal ? `${activeGoal.title || activeGoal.id}（${activeGoal.id}）` : '未设置'}`,
    `最新盲评：${latestReview ? `第 ${latestReview.round ?? '未知'} 轮，${latestReview.finalScore ?? '未知'} 分，${latestReview.passed ? '通过' : '未通过'}` : '暂无'}`,
    `阻塞：${(project.blockers ?? []).join('；') || '无'}`,
    `预算：${formatBudget(progress.budgetSummary)}`,
    '下一步：',
  ];
  if (actions.length === 0) lines.push('- 暂无待执行行动');
  else actions.forEach((action, index) => lines.push(`${index + 1}. ${action.title} — ${action.firstStep || action.reason || '执行行动卡'}`));
  return truncateText(lines.join('\n'), maxChars);
}
