import {
  clearActiveGoalIndex,
  hashFileSha256,
  listRecords,
  loadRecord,
  makeId,
  mutateActiveGoalIndex,
  readActiveGoalIndex,
  saveRecord,
  withFileLock,
} from './storage.js';
import path from 'node:path';
import { normalizePath } from './context.js';
import { resolveProjectVaultDir } from './project-store.js';
import { GoalError, GoalStateError, GOAL_ERROR_CODES } from './goal-errors.js';
import {
  validateGoalReviewInput,
  validateGoalStartInput,
  validateGoalUsageInput,
} from './input-validation.js';

const GOAL_TRANSITIONS = Object.freeze({
  active: new Set(['paused', 'completed', 'cancelled', 'max_iterations_reached']),
  paused: new Set(['active', 'cancelled']),
  completed: new Set(),
  cancelled: new Set(),
  max_iterations_reached: new Set(),
});

/** 默认盲评五大维度满分权重（总分 100） */
export const DEFAULT_RUBRIC = {
  noveltyAndFraming: { label: '创新性与问题定义', max: 25 },
  methodologyRigor: { label: '方法论与物理/数学严谨性', max: 25 },
  experimentAndLeakage: { label: '实验设计与防数据泄露核查', max: 25 },
  writingAndFigures: { label: '写作逻辑与图表规范', max: 15 },
  reproducibility: { label: '复现性与消融完整性', max: 10 },
};

/** 默认自动续跑预算：0 表示对应维度不限。 */
export const DEFAULT_GOAL_BUDGET = Object.freeze({
  maxTokens: 200000,
  maxDurationMs: 24 * 60 * 60 * 1000,
  maxCost: 0,
  maxSteerFailures: 3,
});

/**
 * 兼容旧版持久化目标：缺失的预算、用量与熔断字段回填安全默认值。
 * 读取存储记录时可传 persist=true，将归一化结果写回原记录。
 */
export function normalizeGoalBudget(goal, { persist = false } = {}) {
  if (!goal || typeof goal !== 'object' || Array.isArray(goal)) return goal;

  const defaults = {
    maxTokens: DEFAULT_GOAL_BUDGET.maxTokens,
    maxDurationMs: DEFAULT_GOAL_BUDGET.maxDurationMs,
    maxCost: DEFAULT_GOAL_BUDGET.maxCost,
    maxSteerFailures: DEFAULT_GOAL_BUDGET.maxSteerFailures,
    tokensUsed: 0,
    costUsed: 0,
    startedAt: goal.createdAt || new Date().toISOString(),
    lastSteerAt: null,
    consecutiveSteerFailures: 0,
    pauseReason: null,
    maxIterations: 30,
    steerCount: 0,
  };

  let changed = false;
  for (const [field, fallback] of Object.entries(defaults)) {
    if (goal[field] === undefined || (goal[field] === null && fallback !== null)) {
      goal[field] = fallback;
      changed = true;
    }
  }

  const numericRules = {
    maxTokens: 'nonnegative', maxDurationMs: 'nonnegative', maxCost: 'nonnegative',
    tokensUsed: 'nonnegative', costUsed: 'nonnegative', maxSteerFailures: 'steerFailures',
    maxIterations: 'iterations', steerCount: 'nonnegativeInteger', consecutiveSteerFailures: 'nonnegativeInteger',
  };
  for (const [field, rule] of Object.entries(numericRules)) {
    const value = goal[field];
    let valid = typeof value === 'number' && Number.isFinite(value) && value >= 0;
    if (rule === 'nonnegativeInteger') valid = valid && Number.isInteger(value);
    if (rule === 'steerFailures') valid = valid && Number.isInteger(value) && value >= 1 && value <= 20;
    if (rule === 'iterations') valid = valid && Number.isInteger(value) && value >= 1 && value <= 200;
    if (!valid) {
      throw new GoalError(GOAL_ERROR_CODES.INVALID_GOAL_BUDGET,
        `目标字段 \`${field}\` 值非法（${String(value)}）。`, { field, value });
    }
  }
  for (const field of ['createdAt', 'updatedAt', 'startedAt', 'lastSteerAt']) {
    const value = goal[field];
    if (value === null && field === 'lastSteerAt') continue;
    if (value !== undefined && (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))) {
      throw new GoalError(GOAL_ERROR_CODES.INVALID_GOAL_BUDGET,
        `目标时间字段 \`${field}\` 值非法（${String(value)}）。`, { field, value });
    }
  }
  if (changed && persist && goal.vaultDir && goal.id) {
    saveRecord(goal.vaultDir, 'goals', goal, renderGoalMarkdown(goal));
  }
  return goal;
}

function assertNonNegativeFinite(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new GoalError(
      GOAL_ERROR_CODES.INVALID_GOAL_BUDGET,
      `预算参数 \`${field}\` 必须是 0 或正有限数（当前值：${String(value)}）。`,
      { field, value },
    );
  }
}

function validateGoalBudget({ maxTokens, maxDurationMs, maxCost, maxSteerFailures }) {
  for (const [field, value] of Object.entries({ maxTokens, maxDurationMs, maxCost })) {
    assertNonNegativeFinite(value, field);
  }
  if (!Number.isInteger(maxSteerFailures) || maxSteerFailures < 1 || maxSteerFailures > 20) {
    throw new GoalError(
      GOAL_ERROR_CODES.INVALID_GOAL_BUDGET,
      `预算参数 \`maxSteerFailures\` 必须是 1-20 的整数（当前值：${String(maxSteerFailures)}）。`,
      { field: 'maxSteerFailures', value: maxSteerFailures },
    );
  }
}

function timestampMs(value, fallback = Date.now()) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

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
  maxTokens = DEFAULT_GOAL_BUDGET.maxTokens,
  maxDurationMs = DEFAULT_GOAL_BUDGET.maxDurationMs,
  maxCost = DEFAULT_GOAL_BUDGET.maxCost,
  maxSteerFailures = DEFAULT_GOAL_BUDGET.maxSteerFailures,
  checklist = [],
}) {
  validateGoalStartInput({ title, objective, deliverablePath, domain, checklist });
  validateGoalBudget({ maxTokens, maxDurationMs, maxCost, maxSteerFailures });
  if (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 200) {
    throw new GoalError(GOAL_ERROR_CODES.INVALID_GOAL_BUDGET,
      `预算参数 \`maxIterations\` 必须是 1-200 的整数（当前值：${String(maxIterations)}）。`,
      { field: 'maxIterations', value: maxIterations });
  }
  if (typeof minReviewScore !== 'number' || !Number.isFinite(minReviewScore)) {
    throw new GoalError(GOAL_ERROR_CODES.INVALID_GOAL_BUDGET,
      `参数 \`minReviewScore\` 必须是有限数（当前值：${String(minReviewScore)}）。`,
      { field: 'minReviewScore', value: minReviewScore });
  }
  const vaultDir = resolveProjectVaultDir(cwd);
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
    deliverablePath: deliverablePath
      ? path.resolve(normalizePath(cwd) || process.cwd(), String(deliverablePath).trim())
      : '',
    domain,
    status: 'active', // active | paused | completed | cancelled | max_iterations_reached
    minReviewScore: Math.max(0, Math.min(100, minReviewScore)),
    maxIterations,
    maxTokens,
    maxDurationMs,
    maxCost,
    maxSteerFailures,
    tokensUsed: 0,
    costUsed: 0,
    startedAt: now,
    lastSteerAt: null,
    consecutiveSteerFailures: 0,
    pauseReason: null,
    usageNotes: [],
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

  normalizeGoalBudget(goal);
  mutateActiveGoalIndex((index) => {
    assertNoActiveGoalForSession({ sessionId, vaultDir });
    saveRecord(vaultDir, 'goals', goal, renderGoalMarkdown(goal));
    const entry = { goalId: id, vaultDir, updatedAt: now };
    if (sessionId) index.bySession[sessionId] = entry;
    if (cwd) index.byCwd[normalizePath(cwd)] = entry;
  });
  return goal;
}

/**
 * 把 DSH 原生目标（create_goal）镜像为持久化科研目标，让盲评门禁、预算熔断与项目时间线同样生效。
 * 幂等：同一原生目标已镜像且仍 active 时直接返回；原生目标非 active 时不创建。
 */
export function mirrorNativeGoal({ cwd, sessionId, nativeGoal }) {
  if (!nativeGoal || nativeGoal.phase !== 'active') return null;
  const objective = String(nativeGoal.objective ?? '').trim();
  if (!objective) return null;
  const vaultDir = resolveProjectVaultDir(cwd);
  const nativeId = String(nativeGoal.id ?? '');
  const existing = listRecords(vaultDir, 'goals').find((goal) => (
    goal.status === 'active' && nativeId && goal.nativeGoal?.id === nativeId
  ));
  if (existing) return loadRecord(vaultDir, 'goals', existing.id) ?? existing;
  let goal;
  try {
    goal = createPersistentGoal({
      cwd, sessionId,
      title: `镜像原生目标：${objective.slice(0, 48)}${objective.length > 48 ? '…' : ''}`,
      objective,
      domain: 'interdisciplinary',
    });
  } catch (error) {
    if (error?.code === GOAL_ERROR_CODES.GOAL_ALREADY_ACTIVE) return findActiveGoalForProject({ sessionId, cwd });
    throw error;
  }
  goal.source = 'dsh-native-goal';
  goal.nativeGoal = {
    id: nativeId,
    revision: nativeGoal.revision ?? null,
    maxGoalRounds: nativeGoal.maxGoalRounds ?? null,
    roundsStartedAtMirror: nativeGoal.roundsStarted ?? null,
  };
  goal.updatedAt = new Date().toISOString();
  saveRecord(vaultDir, 'goals', goal, renderGoalMarkdown(goal));
  return goal;
}

function assertNoActiveGoalForSession({ sessionId, vaultDir, excludeGoalId }) {
  if (!sessionId) return;
  // 活跃目标唯一性仅在当前项目 vault 内约束；其他项目的 session 索引不能阻塞本项目。
  const storedGoal = listRecords(vaultDir, 'goals').find((candidate) => (
    candidate.sessionId === sessionId && candidate.status === 'active' && candidate.id !== excludeGoalId
  ));
  if (storedGoal) {
    throw new GoalError(
      GOAL_ERROR_CODES.GOAL_ALREADY_ACTIVE,
      `当前 session 已有活跃目标「${storedGoal.title || storedGoal.id}」，不能同时激活第二个目标。`,
      { activeGoalId: storedGoal.id, sessionId },
    );
  }
}

function invalidTransition(goal, toStatus, operation = '状态迁移') {
  return new GoalStateError(
    `目标「${goal.title || goal.id}」当前状态为 \`${goal.status}\`，不允许执行${operation}到 \`${toStatus}\`。`,
    { goalId: goal.id, fromStatus: goal.status, toStatus },
  );
}

export function assertGoalActive(goal, operation = '操作') {
  normalizeGoalBudget(goal);
  if (goal.status !== 'active') throw invalidTransition(goal, 'active', operation);
}

/**
 * 按迭代、时长、token、cost 的固定顺序检查自动续跑预算。
 * 任一维度达到上限即停止；0 表示该维度不限。
 */
export function checkGoalBudget(goal, now = Date.now()) {
  normalizeGoalBudget(goal);
  const currentTime = timestampMs(now);
  const steerCount = Number(goal.steerCount) || 0;
  if (steerCount >= goal.maxIterations) {
    return {
      ok: false,
      code: 'MAX_ITERATIONS',
      type: 'iterations',
      reason: `已达到最大自动续跑轮次上限（${goal.maxIterations}）。`,
    };
  }

  const startedAt = goal.startedAt || goal.createdAt;
  if (goal.maxDurationMs > 0 && startedAt) {
    const elapsedMs = Math.max(0, currentTime - timestampMs(startedAt, currentTime));
    if (elapsedMs >= goal.maxDurationMs) {
      return {
        ok: false,
        code: 'BUDGET_EXHAUSTED',
        type: 'duration',
        reason: `已运行时长为 ${elapsedMs}ms，达到 maxDurationMs 上限（${goal.maxDurationMs}ms）。`,
      };
    }
  }

  const tokensUsed = Number(goal.tokensUsed) || 0;
  if (goal.maxTokens > 0 && tokensUsed >= goal.maxTokens) {
    return {
      ok: false,
      code: 'BUDGET_EXHAUSTED',
      type: 'tokens',
      reason: `已使用 token 数为 ${tokensUsed}，达到 maxTokens 上限（${goal.maxTokens}）。`,
    };
  }

  const costUsed = Number(goal.costUsed) || 0;
  if (goal.maxCost > 0 && costUsed >= goal.maxCost) {
    return {
      ok: false,
      code: 'BUDGET_EXHAUSTED',
      type: 'cost',
      reason: `累计 cost 为 ${costUsed}，达到 maxCost 上限（${goal.maxCost}）。`,
    };
  }

  return { ok: true, code: null, type: null, reason: '' };
}

/** 计算各预算维度的剩余量；null 表示不限。 */
export function getGoalBudgetRemaining(goal, now = Date.now()) {
  normalizeGoalBudget(goal);
  const currentTime = timestampMs(now);
  const startedAt = goal.startedAt || goal.createdAt;
  const elapsedMs = startedAt ? Math.max(0, currentTime - timestampMs(startedAt, currentTime)) : 0;
  return {
    iterationsRemaining: Math.max(0, goal.maxIterations - (Number(goal.steerCount) || 0)),
    durationRemainingMs: goal.maxDurationMs > 0 ? Math.max(0, goal.maxDurationMs - elapsedMs) : null,
    tokensRemaining: goal.maxTokens > 0 ? Math.max(0, goal.maxTokens - (Number(goal.tokensUsed) || 0)) : null,
    costRemaining: goal.maxCost > 0 ? Math.max(0, goal.maxCost - (Number(goal.costUsed) || 0)) : null,
    steerFailuresRemaining: Math.max(0, goal.maxSteerFailures - (Number(goal.consecutiveSteerFailures) || 0)),
  };
}

export function assertGoalSession(goal, sessionId = '') {
  if (goal.sessionId && goal.sessionId !== sessionId) {
    throw new GoalError(GOAL_ERROR_CODES.SESSION_MISMATCH,
      `目标属于另一个会话，拒绝跨会话操作（目标 ID：${goal.id}）。`, { goalId: goal.id });
  }
  return goal;
}

export function withGoalLock(goal, operation, { sessionId = '' } = {}) {
  return withFileLock(path.join(goal.vaultDir, 'goals', `${goal.id}.lock`), () => {
    const latest = loadRecord(goal.vaultDir, 'goals', goal.id);
    if (!latest) throw new GoalError(GOAL_ERROR_CODES.INVALID_GOAL_TRANSITION, '目标记录不存在。', { goalId: goal.id });
    if (sessionId) {
      assertGoalSession(latest, sessionId);
      if (!latest.sessionId) latest.sessionId = sessionId;
    }
    const result = operation(latest);
    Object.assign(goal, latest);
    return result;
  });
}

export function completeGoal(goal, { sessionId = '', cwd = '', completedChecklistItems = [] } = {}) {
  return withGoalLock(goal, (latest) => {
    assertGoalActive(latest, 'complete');
    const targets = new Set(completedChecklistItems.map((item) => String(item).trim()));
    for (const item of latest.checklist || []) if (targets.has(item.item)) item.done = true;
    const check = checkGoalCompletion(latest);
    if (!check.ok) return { rejected: true, content: check.reasons };
    transitionGoalStateLocked(latest, 'completed', { sessionId, cwd });
    return { rejected: false };
  }, { sessionId });
}

export function checkpointGoal(goal, { sessionId = '', completedChecklistItems = [], checkpointNote = '' } = {}) {
  return withGoalLock(goal, (latest) => {
    assertGoalActive(latest, 'checkpoint');
    const targets = new Set(completedChecklistItems.map((item) => String(item).trim()));
    for (const item of latest.checklist || []) if (targets.has(item.item)) item.done = true;
    const note = String(checkpointNote || '').trim();
    if (note) latest.checkpoints.push({ timestamp: new Date().toISOString(), note });
    latest.updatedAt = new Date().toISOString();
    saveRecord(latest.vaultDir, 'goals', latest, renderGoalMarkdown(latest));
    return latest;
  }, { sessionId });
}

export function recordSteerOutcome(goal, { succeeded, sessionId = '', cwd = '' } = {}) {
  return withGoalLock(goal, (latest) => {
    assertGoalActive(latest, 'steer 计数');
    if (succeeded) {
      latest.steerCount += 1;
      latest.lastSteerAt = new Date().toISOString();
      latest.consecutiveSteerFailures = 0;
      latest.updatedAt = latest.lastSteerAt;
      saveRecord(latest.vaultDir, 'goals', latest, renderGoalMarkdown(latest));
      return latest;
    }
    latest.consecutiveSteerFailures += 1;
    latest.updatedAt = new Date().toISOString();
    if (latest.consecutiveSteerFailures >= latest.maxSteerFailures) {
      latest.pauseReason = 'steer_failures';
      return transitionGoalStateLocked(latest, 'paused', { sessionId, cwd });
    }
    saveRecord(latest.vaultDir, 'goals', latest, renderGoalMarkdown(latest));
    return latest;
  }, { sessionId });
}

/** 累加一次模型调用的 token/cost 用量；仅 active 目标可写入。 */
export function recordGoalUsage(goal, options = {}) {
  return withGoalLock(goal, (latest) => recordGoalUsageLocked(latest, options), {
    sessionId: options.sessionId,
  });
}
function recordGoalUsageLocked(goal, { tokens = 0, cost = 0, note = '' } = {}) {
  validateGoalUsageInput({ note });
  normalizeGoalBudget(goal);
  assertGoalActive(goal, '用量记录');
  for (const [field, value] of Object.entries({ tokens, cost })) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new GoalError(
        GOAL_ERROR_CODES.INVALID_GOAL_USAGE,
        `用量参数 \`${field}\` 必须是非负有限数（当前值：${String(value)}）。`,
        { field, value },
      );
    }
  }

  const nextTokensUsed = (Number(goal.tokensUsed) || 0) + tokens;
  const nextCostUsed = (Number(goal.costUsed) || 0) + cost;
  if (!Number.isFinite(nextTokensUsed) || !Number.isFinite(nextCostUsed)) {
    const field = !Number.isFinite(nextTokensUsed) ? 'tokensUsed' : 'costUsed';
    throw new GoalError(
      GOAL_ERROR_CODES.INVALID_GOAL_BUDGET,
      `累计用量 \`${field}\` 溢出为非有限数，已拒绝写入。`,
      { field, tokensUsed: nextTokensUsed, costUsed: nextCostUsed },
    );
  }

  goal.tokensUsed = nextTokensUsed;
  goal.costUsed = nextCostUsed;
  const cleanNote = String(note || '').trim();
  if (cleanNote) {
    goal.usageNotes ??= [];
    goal.usageNotes.push({
      timestamp: new Date().toISOString(),
      tokens,
      cost,
      note: cleanNote,
    });
  }
  goal.updatedAt = new Date().toISOString();
  saveRecord(goal.vaultDir, 'goals', goal, renderGoalMarkdown(goal));
  return getGoalBudgetRemaining(goal);
}

/** 执行合法状态迁移；active 唯一性检查与索引更新在同一文件锁内完成。 */
export function transitionGoalState(goal, toStatus, options = {}) {
  return withGoalLock(goal, (latest) => transitionGoalStateLocked(latest, toStatus, {
    ...options,
    pauseReason: options.pauseReason ?? goal.pauseReason,
  }), { sessionId: options.sessionId });
}
function transitionGoalStateLocked(goal, toStatus, { sessionId = '', cwd = '', pauseReason = goal.pauseReason } = {}) {
  normalizeGoalBudget(goal);
  if (!GOAL_TRANSITIONS[goal.status]?.has(toStatus)) {
    throw invalidTransition(goal, toStatus);
  }

  const cleanCwd = normalizePath(cwd || goal.cwd);
  const cleanSessionId = sessionId || goal.sessionId || '';
  if (toStatus === 'active') {
    mutateActiveGoalIndex((index) => {
      assertNoActiveGoalForSession({
        sessionId: cleanSessionId,
        vaultDir: goal.vaultDir,
        excludeGoalId: goal.id,
      });
      goal.status = 'active';
      goal.pauseReason = null;
      goal.sessionId = cleanSessionId || goal.sessionId;
      goal.updatedAt = new Date().toISOString();
      saveRecord(goal.vaultDir, 'goals', goal, renderGoalMarkdown(goal));
      const entry = { goalId: goal.id, vaultDir: goal.vaultDir, updatedAt: goal.updatedAt };
      if (cleanSessionId) index.bySession[cleanSessionId] = entry;
      if (cleanCwd) index.byCwd[cleanCwd] = entry;
    });
    return goal;
  }

  if (pauseReason !== undefined) goal.pauseReason = pauseReason;
  goal.status = toStatus;
  goal.updatedAt = new Date().toISOString();
  saveRecord(goal.vaultDir, 'goals', goal, renderGoalMarkdown(goal));
  clearActiveGoalIndex({ sessionId: cleanSessionId, cwd: cleanCwd, goalId: goal.id });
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
  return normalizeGoalBudget(goal);
}

/**
 * 只在当前项目 vault 内查找 active 目标；忽略指向其他 vault 的 session 索引。
 */
export function findActiveGoalForProject({ sessionId, cwd } = {}) {
  const vaultDir = resolveProjectVaultDir(cwd);
  const index = readActiveGoalIndex();
  const ref = sessionId ? index.bySession[sessionId] : null;
  const sameVault = ref && (process.platform === 'win32'
    ? path.resolve(ref.vaultDir).toLowerCase() === path.resolve(vaultDir).toLowerCase()
    : path.resolve(ref.vaultDir) === path.resolve(vaultDir));
  if (sameVault) {
    const goal = loadRecord(vaultDir, 'goals', ref.goalId);
    if (goal?.status === 'active') return normalizeGoalBudget(goal);
    if (goal) clearActiveGoalIndex({ sessionId, cwd, goalId: ref.goalId });
  }
  const goals = listRecords(vaultDir, 'goals');
  const goal = goals.find((candidate) => (
    candidate.status === 'active' && (!sessionId || candidate.sessionId === sessionId)
  ));
  return goal ? normalizeGoalBudget(goal) : null;
}

/**
 * 按 sessionId 优先、cwd 次之查找当前活跃目标（用于工具查询/恢复）。
 */
export function findActiveGoal({ sessionId, cwd }) {
  const index = readActiveGoalIndex();
  const cleanCwd = normalizePath(cwd);
  const ref = (sessionId && index.bySession[sessionId]) || (!sessionId && cleanCwd && index.byCwd[cleanCwd]);
  if (!ref) return null;

  const goal = loadRecord(ref.vaultDir, 'goals', ref.goalId);
  if (!goal || goal.status !== 'active') {
    clearActiveGoalIndex({ sessionId, cwd: cleanCwd, goalId: ref.goalId });
    return null;
  }
  return normalizeGoalBudget(goal);
}

/**
 * 计算一次内部盲评的加权总分与硬伤封顶规则。
 * 若存在严重硬伤（criticalFlaws 非空），总分将被硬性封顶在 72 分以下，防止“带病过关”。
 */
export function evaluateBlindReview(goal, reviewInput, { sessionId = '' } = {}) {
  return withGoalLock(goal, (latest) => evaluateBlindReviewLocked(latest, reviewInput), { sessionId });
}
function evaluateBlindReviewLocked(goal, reviewInput) {
  validateGoalReviewInput(reviewInput);
  normalizeGoalBudget(goal);
  assertGoalActive(goal, '盲评');
  const deliverableSha256 = goal.deliverablePath ? hashFileSha256(goal.deliverablePath) : null;
  const deliverableVerification = deliverableSha256 ? 'verified' : 'unverified';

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
    deliverableSha256,
    deliverableVerification,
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
  normalizeGoalBudget(goal);
  const reasons = [];
  const latestReview = goal.reviews?.[goal.reviews.length - 1];

  if (!latestReview) {
    reasons.push(`尚未执行内部盲评（要求盲评分数 >= ${goal.minReviewScore} 分）。请先调用 research_goal_review 完成严格盲评。`);
  } else {
    if (!latestReview.passed || latestReview.finalScore < goal.minReviewScore) {
      reasons.push(`当前最新盲评未通过（${latestReview.finalScore} 分，门槛 ${goal.minReviewScore} 分），必须继续修改完善并重新盲评。`);
    }
    if (latestReview.criticalFlaws?.length > 0) {
      reasons.push(`存在 ${latestReview.criticalFlaws.length} 项未修复的盲评硬伤：${latestReview.criticalFlaws.join('；')}。`);
    }
  }

  if (!goal.deliverablePath) {
    reasons.push('交付物未验证（unverified）：未指定 deliverablePath，无法绑定 SHA256，禁止结项。');
  } else if (!latestReview?.deliverableSha256 || latestReview.deliverableVerification !== 'verified') {
    reasons.push('交付物未验证（unverified）：最新通过评审未绑定 SHA256，请重新盲评。');
  } else {
    try {
      const currentSha256 = hashFileSha256(goal.deliverablePath);
      if (currentSha256 !== latestReview.deliverableSha256) {
        reasons.push('STALE：交付物内容已在最新评审后发生变化，必须重新盲评后才能结项。');
      }
    } catch (error) {
      reasons.push(`STALE：交付物当前不可读 [${error.code}]，必须恢复文件并重新盲评。`);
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
  normalizeGoalBudget(goal);
  const check = checkGoalCompletion(goal);
  const lastReview = goal.reviews[goal.reviews.length - 1];
  const remaining = getGoalBudgetRemaining(goal);
  const formatRemaining = (value, unit) => value === null ? '不限' : `${value}${unit}`;

  const lines = [
    `[DSH-RESEARCH-FORGE 持久化自治守卫 · 自动续跑第 ${goal.steerCount}/${goal.maxIterations} 轮]`,
    `当前存在未完成的持久化科研目标：「${goal.title}」（ID: ${goal.id}）。`,
    `用户明确要求：**任务完成前禁止停止，禁止中途向用户提问或征求意见**。`,
    '',
    `核心目标：${goal.objective}`,
    goal.deliverablePath ? `交付物路径：${goal.deliverablePath}` : '',
    `达标门槛：内部盲评 >= ${goal.minReviewScore} 分且无硬伤（当前最新分数：${goal.latestScore ?? '尚未盲评'}）。`,
    `剩余预算：自动续跑 ${remaining.iterationsRemaining} 轮 | 时长 ${formatRemaining(remaining.durationRemainingMs, 'ms')} | token ${formatRemaining(remaining.tokensRemaining, '')} | cost ${formatRemaining(remaining.costRemaining, '')} | steer 失败容忍剩余 ${remaining.steerFailuresRemaining} 次。`,
    '自治不是无限续跑：预算耗尽或连续 steer 失败达到阈值时，守卫会自动暂停并停止注入。',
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
    '2. 每完成一轮实质性改进后，先更新交付物文件，再调用 `research_goal_review` 以苛刻审稿人视角重新进行盲评打分（禁止虚高打分），并用 `research_goal_usage` 如实累加 token/cost 用量。',
    '3. 只有当盲评分数达到门槛且全部检查项完成后，调用 `research_goal_status`（action: "complete"）正式结项并向用户交付最终成果。',
  );

  return lines.filter((line) => line !== undefined).join('\n');
}

/**
 * 将持久化目标渲染为人类可读的 Markdown 追踪档案。
 */
export function renderGoalMarkdown(goal) {
  normalizeGoalBudget(goal);
  const lines = [
    `# 持久化科研目标：${goal.title}`,
    '',
    `- **ID**: \`${goal.id}\``,
    `- **状态**: \`${goal.status}\``,
    `- **领域**: \`${goal.domain}\``,
    `- **目标盲评分**: >= ${goal.minReviewScore} / 100`,
    `- **最新盲评分**: ${goal.latestScore ?? '暂无'}`,
    `- **已自动续跑轮次**: ${goal.steerCount} / ${goal.maxIterations}`,
    `- **预算上限**: token ${goal.maxTokens === 0 ? '不限' : goal.maxTokens} | 时长 ${goal.maxDurationMs === 0 ? '不限' : `${goal.maxDurationMs}ms`} | cost ${goal.maxCost === 0 ? '不限' : goal.maxCost}`,
    `- **累计用量**: token ${goal.tokensUsed ?? 0} | cost ${goal.costUsed ?? 0}`,
    `- **开始时间**: ${goal.startedAt ?? goal.createdAt}`,
    `- **最近 steer 时间**: ${goal.lastSteerAt ?? '无'}`,
    `- **连续 steer 失败**: ${goal.consecutiveSteerFailures ?? 0} / ${goal.maxSteerFailures ?? DEFAULT_GOAL_BUDGET.maxSteerFailures}`,
    `- **暂停原因**: ${goal.pauseReason ?? '无'}`,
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
