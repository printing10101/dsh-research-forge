import { redactPath } from './validation.js';

/** 持久化科研目标与评审完整性的稳定错误码。 */
export const GOAL_ERROR_CODES = Object.freeze({
  INVALID_GOAL_TRANSITION: 'INVALID_GOAL_TRANSITION',
  GOAL_ALREADY_ACTIVE: 'GOAL_ALREADY_ACTIVE',
  DELIVERABLE_UNREADABLE: 'DELIVERABLE_UNREADABLE',
  DELIVERABLE_CHANGED_DURING_READ: 'DELIVERABLE_CHANGED_DURING_READ',
  INVALID_GOAL_BUDGET: 'INVALID_GOAL_BUDGET',
  INVALID_GOAL_USAGE: 'INVALID_GOAL_USAGE',
  SESSION_MISMATCH: 'SESSION_MISMATCH',
});

/** 目标领域可预期错误，工具层将其转换为可读 content。 */
export class GoalError extends Error {
  constructor(code, message, details = {}, cause) {
    super(redactPath(message), cause === undefined ? undefined : { cause });
    this.name = 'GoalError';
    this.code = code;
    for (const [key, value] of Object.entries(details)) {
      this[key] = /path$/i.test(key) ? redactPath(value) : value;
    }
  }
}

/** 非法目标状态迁移。 */
export class GoalStateError extends GoalError {
  constructor(message, details = {}) {
    super(GOAL_ERROR_CODES.INVALID_GOAL_TRANSITION, message, details);
    this.name = 'GoalStateError';
  }
}

export function formatGoalError(error) {
  const code = error instanceof GoalError ? error.code : 'GOAL_OPERATION_FAILED';
  const activeHint = error?.activeGoalId ? ` 已有活跃目标 ID：\`${error.activeGoalId}\`。` : '';
  return `目标操作被拒绝 [${code}]：${redactPath(error?.message || String(error))}${activeHint}`;
}
