import {
  clearActiveGoalIndex,
  loadRecord,
  makeId,
  readActiveGoalIndex,
  resolveVaultDir,
  saveRecord,
  setActiveGoalIndex,
} from './storage.js';
import { normalizePath } from './context.js';

/** 默认盲评五大维度满分权重（总分 100） */
export const DEFAULT_RUBRIC = {
  noveltyAndFraming: { label: '创新性与问题定义', max: 25 },
  methodologyRigor: { label: '方法论与物理/数学严谨性', max: 25 },
  experimentAndLeakage: { label: '实验设计与防数据泄露核查', max: 25 },
  writingAndFigures: { label: '写作逻辑与图表规范', max: 15 },
  reproducibility: { label: '复现性与消融完整性', max: 10 },
};

/**
 * 创建新的持久化目标并激活自动续跑索引。
 */
export function createPersistentGoal({
  cwd,
  sessionId,
  title,
  objective,
  deliverablePath = '',
  domain = 'interdisciplinary',
  minReviewScore = 80,
  maxIterations = 30,
  checklist = [],
}) {
  const vaultDir = resolveVaultDir(cwd);
  const now = new Date().toISOString();
  const id = makeId('goal');

  const normalizedChecklist = Array.isArray(checklist)
    ? checklist
        .map((item) => (typeof item === 'string' ? { item: item.trim(), done: false } : item))
        .filter((x) => x && x.item)
    : [];

  const goal = {
    id,
    title: String(title || '未命名持久化科研目标').trim(),
    objective: String(objective || '').trim(),
    deliverablePath: String(deliverablePath || '').trim(),
    domain,
    status: 'active', // active | paused | completed | cancelled | max_iterations_reached
    minReviewScore: Math.max(0, Math.min(100, Number(minReviewScore) || 80)),
    maxIterations: Math.max(1, Math.min(200, Number(maxIterations) || 30)),
    steerCount: 0,
    sessionId: sessionId || '',
    cwd: normalizePath(cwd),
    vaultDir,
    checklist: normalizedChecklist,
    checkpoints: [],
    reviews: [],
    latestScore: null,
    latestCriticalFlaws: [],
    createdAt: now,
    updatedAt: now,
  };

  saveRecord(vaultDir, 'goals', goal, renderGoalMarkdown(goal));
  setActiveGoalIndex({ sessionId, cwd, goalId: id, vaultDir });
  return goal;
}

/**
 * 严格按 sessionId 查找当前会话自己的活跃持久化目标。
 * 专门用于 agent/turn-stopping 守卫，确保在 ds-bot 多 Bot 共享同一工作目录或群聊场景下，
 * Bot A 的持久化目标绝不会误劫持 Bot B 或子代理的回合。
 */
export function findActiveGoalForSession(sessionId) {
  if (!sessionId) return null;
  const index = readActiveGoalIndex();
  const ref = index.bySession[sessionId];
  if (!ref) return null;

  const goal = loadRecord(ref.vaultDir, 'goals', ref.goalId);
  if (!goal || goal.status !== 'active') {
    clearActiveGoalIndex({ sessionId, goalId: ref.goalId });
    return null;
  }
  return goal;
}

/**
 * 按 sessionId 优先、cwd 次之查找当前活跃目标（用于工具查询/恢复）。
 */
export function findActiveGoal({ sessionId, cwd }) {
  const index = readActiveGoalIndex();
  const cleanCwd = normalizePath(cwd);
  const ref = (sessionId && index.bySession[sessionId]) || (cleanCwd && index.byCwd[cleanCwd]);
  if (!ref) return null;

  const goal = loadRecord(ref.vaultDir, 'goals', ref.goalId);
  if (!goal || goal.status !== 'active') {
    clearActiveGoalIndex({ sessionId, cwd: cleanCwd, goalId: ref.goalId });
    return null;
  }
  return goal;
}

/**
 * 计算一次内部盲评的加权总分与硬伤封顶规则。
 * 若存在严重硬伤（criticalFlaws 非空），总分将被硬性封顶在 72 分以下，防止“带病过关”。
 */
export function evaluateBlindReview(goal, reviewInput) {
  const clamp = (val, max) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(max, n));
  };

  const scores = {
    noveltyAndFraming: clamp(reviewInput.noveltyAndFraming, DEFAULT_RUBRIC.noveltyAndFraming.max),
    methodologyRigor: clamp(reviewInput.methodologyRigor, DEFAULT_RUBRIC.methodologyRigor.max),
    experimentAndLeakage: clamp(reviewInput.experimentAndLeakage, DEFAULT_RUBRIC.experimentAndLeakage.max),
    writingAndFigures: clamp(reviewInput.writingAndFigures, DEFAULT_RUBRIC.writingAndFigures.max),
    reproducibility: clamp(reviewInput.reproducibility, DEFAULT_RUBRIC.reproducibility.max),
  };

  const rawTotal =
    scores.noveltyAndFraming +
    scores.methodologyRigor +
    scores.experimentAndLeakage +
    scores.writingAndFigures +
    scores.reproducibility;

  const criticalFlaws = Array.isArray(reviewInput.criticalFlaws)
    ? reviewInput.criticalFlaws.map((s) => String(s).trim()).filter(Boolean)
    : [];

  const requiredFixes = Array.isArray(reviewInput.requiredFixes)
    ? reviewInput.requiredFixes.map((s) => String(s).trim()).filter(Boolean)
    : [];

  // 硬伤封顶机制：存在数据泄露、虚假数据、公式与实现严重不符等硬伤时，最高不超过 72 分
  const capped = criticalFlaws.length > 0 && rawTotal > 72;
  const finalScore = capped ? 72 : Math.round(rawTotal * 10) / 10;
  const passed = finalScore >= goal.minReviewScore && criticalFlaws.length === 0;

  const reviewEntry = {
    round: goal.reviews.length + 1,
    timestamp: new Date().toISOString(),
    deliverableVersion: String(reviewInput.deliverableVersion || `v${goal.reviews.length + 1}`),
    scores,
    rawTotal: Math.round(rawTotal * 10) / 10,
    finalScore,
    cappedByCriticalFlaws: capped,
    criticalFlaws,
    strengths: Array.isArray(reviewInput.strengths) ? reviewInput.strengths.map(String) : [],
    requiredFixes,
    summary: String(reviewInput.summary || '').trim(),
    passed,
  };

  goal.reviews.push(reviewEntry);
  goal.latestScore = finalScore;
  goal.latestCriticalFlaws = criticalFlaws;
  goal.updatedAt = reviewEntry.timestamp;
  saveRecord(goal.vaultDir, 'goals', goal, renderGoalMarkdown(goal));

  return reviewEntry;
}

/**
 * 校验目标是否真正满足完成条件。
 * @returns {{ ok: boolean, reasons: string[] }}
 */
export function checkGoalCompletion(goal) {
  const reasons = [];

  if (goal.minReviewScore > 0) {
    if (goal.reviews.length === 0 || goal.latestScore === null) {
      reasons.push(`尚未执行内部盲评（要求盲评分数 >= ${goal.minReviewScore} 分）。请先调用 research_goal_review 完成严格盲评。`);
    } else if (goal.latestScore < goal.minReviewScore) {
      reasons.push(`当前最新盲评分数为 ${goal.latestScore} 分，低于目标阈值 ${goal.minReviewScore} 分，必须继续修改完善并重新盲评。`);
    }
    if (goal.latestCriticalFlaws && goal.latestCriticalFlaws.length > 0) {
      reasons.push(`存在 ${goal.latestCriticalFlaws.length} 项未修复的盲评硬伤：${goal.latestCriticalFlaws.join('；')}。`);
    }
  }

  const pendingItems = (goal.checklist || []).filter((c) => !c.done).map((c) => c.item);
  if (pendingItems.length > 0) {
    reasons.push(`仍有 ${pendingItems.length} 项必达检查项未完成：${pendingItems.join('；')}。`);
  }

  return { ok: reasons.length === 0, reasons };
}

/**
 * 构造在 agent/turn-stopping 阶段注入的强制续跑指令（steer prompt）。
 */
export function buildContinuationSteerPrompt(goal) {
  const check = checkGoalCompletion(goal);
  const lastReview = goal.reviews[goal.reviews.length - 1];

  const lines = [
    `[DSH-RESEARCH-FORGE 持久化自治守卫 · 自动续跑第 ${goal.steerCount}/${goal.maxIterations} 轮]`,
    `当前存在未完成的持久化科研目标：「${goal.title}」（ID: ${goal.id}）。`,
    `用户明确要求：**任务完成前禁止停止，禁止中途向用户提问或征求意见**。`,
    '',
    `核心目标：${goal.objective}`,
    goal.deliverablePath ? `交付物路径：${goal.deliverablePath}` : '',
    `达标门槛：内部盲评 >= ${goal.minReviewScore} 分且无硬伤（当前最新分数：${goal.latestScore ?? '尚未盲评'}）。`,
    '',
    '当前未达标原因：',
    ...check.reasons.map((r, i) => `${i + 1}. ${r}`),
  ];

  if (lastReview && lastReview.requiredFixes.length > 0) {
    lines.push('', `上一轮盲评（第 ${lastReview.round} 轮，${lastReview.finalScore} 分）要求必须落实的修改清单：`);
    for (const fix of lastReview.requiredFixes) {
      lines.push(`- ${fix}`);
    }
  }

  lines.push(
    '',
    '下一步强制动作：',
    '1. 不要停下来询问用户意见，立即自主决策并继续修改/完善交付物、补齐实验/论证/公式/图表说明。',
    '2. 每完成一轮实质性改进后，先更新交付物文件，再调用 `research_goal_review` 以苛刻审稿人视角重新进行盲评打分（禁止虚高打分）。',
    '3. 只有当盲评分数达到门槛且全部检查项完成后，调用 `research_goal_status`（action: "complete"）正式结项并向用户交付最终成果。',
  );

  return lines.filter((line) => line !== undefined).join('\n');
}

/**
 * 将持久化目标渲染为人类可读的 Markdown 追踪档案。
 */
export function renderGoalMarkdown(goal) {
  const lines = [
    `# 持久化科研目标：${goal.title}`,
    '',
    `- **ID**: \`${goal.id}\``,
    `- **状态**: \`${goal.status}\``,
    `- **领域**: \`${goal.domain}\``,
    `- **目标盲评分**: >= ${goal.minReviewScore} / 100`,
    `- **最新盲评分**: ${goal.latestScore ?? '暂无'}`,
    `- **已自动续跑轮次**: ${goal.steerCount} / ${goal.maxIterations}`,
    `- **交付物路径**: ${goal.deliverablePath || '未指定'}`,
    `- **创建时间**: ${goal.createdAt}`,
    `- **更新时间**: ${goal.updatedAt}`,
    '',
    '## 目标描述',
    goal.objective,
    '',
  ];

  if (goal.checklist?.length) {
    lines.push('## 必达检查项');
    for (const c of goal.checklist) {
      lines.push(`- [${c.done ? 'x' : ' '}] ${c.item}`);
    }
    lines.push('');
  }

  if (goal.reviews?.length) {
    lines.push('## 内部盲评历史');
    for (const r of goal.reviews) {
      lines.push(`### 第 ${r.round} 轮（${r.deliverableVersion}）— 总分：${r.finalScore} ${r.passed ? '✅ 达标' : '❌ 未达标'}`);
      lines.push(
        `- 分项：创新性 ${r.scores.noveltyAndFraming}/25 | 方法严谨性 ${r.scores.methodologyRigor}/25 | 实验与防泄露 ${r.scores.experimentAndLeakage}/25 | 写作与图表 ${r.scores.writingAndFigures}/15 | 复现性 ${r.scores.reproducibility}/10`,
      );
      if (r.criticalFlaws.length) lines.push(`- **硬伤（触发72分封顶）**：${r.criticalFlaws.join('；')}`);
      if (r.requiredFixes.length) lines.push(`- **待修项**：${r.requiredFixes.join('；')}`);
      if (r.summary) lines.push(`- **总评**：${r.summary}`);
      lines.push('');
    }
  }

  if (goal.checkpoints?.length) {
    lines.push('## 进度里程碑');
    for (const cp of goal.checkpoints) {
      lines.push(`- [${cp.timestamp}] ${cp.note}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}
