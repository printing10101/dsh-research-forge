import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd, currentSessionId } from '../core/context.js';
import {
  assertGoalSession,
  findActiveGoalForProject,
  recordGoalUsage,
} from '../core/goal-engine.js';
import { formatGoalError, GoalError } from '../core/goal-errors.js';
import { loadRecord } from '../core/storage.js';
import { resolveProjectVaultDir } from '../core/project-store.js';
import { syncProjectAfterWrite } from '../core/project-engine.js';
import { validateGoalUsageInput } from '../core/input-validation.js';
import { assertToolArgs } from './validation.js';

const formatRemaining = (value, unit) => value === null ? '不限' : `${value}${unit}`;

export function createGoalUsageTool() {
  return defineTool({
    name: 'research_goal_usage',
    description: [
      '记录当前活跃持久化科研目标的一次模型 token/cost 用量。',
      '仅 active 目标可用；tokens/cost 必须是非负有限数，缺省为 0。',
      '保存累计用量并返回迭代、时长、token、cost 的预算剩余。',
    ].join(''),
    parameters: {
      goalId: {
        type: 'string',
        description: '目标 ID；省略时自动记录到当前活跃目标。',
      },
      tokens: {
        type: 'number',
        description: '本次消耗的 token 数，必须是非负有限数，缺省 0。',
      },
      cost: {
        type: 'number',
        description: '本次消耗的成本，必须是非负有限数，缺省 0。',
      },
      note: {
        type: 'string',
        description: '可选用量说明，例如模型调用轮次或实验阶段。',
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      assertToolArgs(() => validateGoalUsageInput(args));
      try {
        const cwd = currentCwd(exec);
        const sessionId = currentSessionId(exec);
        const goal = args.goalId
          ? loadRecord(resolveProjectVaultDir(cwd), 'goals', args.goalId)
          : findActiveGoalForProject({ sessionId, cwd });
        if (!goal) return { content: '当前没有活跃的持久化科研目标，无法记录用量。' };
        assertGoalSession(goal, sessionId);

        const remaining = recordGoalUsage(goal, {
          sessionId,
          tokens: args.tokens === undefined ? 0 : args.tokens,
          cost: args.cost === undefined ? 0 : args.cost,
          note: args.note,
        });
        const sync = syncProjectAfterWrite(cwd);
        const lines = [
          `已记录目标「${goal.title}」（ID: \`${goal.id}\`）用量。`,
          `- tokensUsed=${goal.tokensUsed}；tokensRemaining=${formatRemaining(remaining.tokensRemaining, '')}`,
          `- costUsed=${goal.costUsed}；costRemaining=${formatRemaining(remaining.costRemaining, '')}`,
          `- iterationsRemaining=${remaining.iterationsRemaining}`,
          `- durationRemainingMs=${formatRemaining(remaining.durationRemainingMs, '')}`,
          `- steerFailuresRemaining=${remaining.steerFailuresRemaining}`,
        ];
        if (String(args.note || '').trim()) lines.push(`- note=${String(args.note).trim()}`);
        return { content: [lines.join('\n'), sync.warning].filter(Boolean).join('\n\n') };
      } catch (error) {
        if (error instanceof GoalError) return { content: formatGoalError(error) };
        throw error;
      }
    },
  });
}
