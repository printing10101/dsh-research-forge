import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd, currentSessionId } from '../core/context.js';
import {
  assertGoalSession,
  completeGoal,
  checkpointGoal,
  findActiveGoal,
  renderGoalMarkdown,
  transitionGoalState,
} from '../core/goal-engine.js';
import { formatGoalError, GoalError } from '../core/goal-errors.js';
import { listRecords, loadRecord, resolveVaultDir } from '../core/storage.js';
import { validateGoalStatusInput } from '../core/input-validation.js';
import { assertToolArgs } from './validation.js';

const ACTIONS = new Set(['get', 'list', 'checkpoint', 'complete', 'pause', 'resume', 'cancel']);

export function createGoalStatusTool() {
  return defineTool({
    name: 'research_goal_status',
    description: [
      '查询、更新进度里程碑、勾选检查项、暂停、恢复、取消或正式完成持久化科研目标。',
      'checkpoint/pause/complete 仅 active；resume 仅 paused；cancel 仅 active/paused；get/list 只读。',
      'complete 校验最新盲评通过、0 硬伤、全部 checklist 完成，且交付物 SHA256 与最新通过评审一致。',
    ].join(''),
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: '操作类型：get | list | checkpoint | complete | pause | resume | cancel。',
      },
      goalId: {
        type: 'string',
        description: '目标 ID；省略时自动操作当前活跃目标。',
      },
      checkpointNote: {
        type: 'string',
        description: 'action="checkpoint" 时记录的阶段性进展说明。',
      },
      completedChecklistItems: {
        type: 'array',
        items: { type: 'string' },
        description: 'action="checkpoint" 或 "complete" 时将匹配名称的检查项标记为已完成；get/list 不会修改。',
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      assertToolArgs(() => validateGoalStatusInput(args));
      try {
        const cwd = currentCwd(exec);
        const sessionId = currentSessionId(exec);
        const vaultDir = resolveVaultDir(cwd);
        const action = String(args.action || 'get').trim().toLowerCase();

        if (!ACTIONS.has(action)) {
          return { content: `未知 action: "${action}"。支持：get | list | checkpoint | complete | pause | resume | cancel。` };
        }

        if (action === 'list') {
          const goals = listRecords(vaultDir, 'goals');
          if (!goals.length) return { content: `当前存储库（\`${vaultDir}\`）下暂无持久化科研目标。` };
          const lines = [`当前共 ${goals.length} 个持久化科研目标：`];
          for (const g of goals.slice(0, 20)) {
            lines.push(`- \`${g.id}\` [${g.status}] **${g.title}** | 最新盲评: ${g.latestScore ?? '无'} / 门槛 ${g.minReviewScore} | 续跑 ${g.steerCount}/${g.maxIterations}`);
          }
          return { content: lines.join('\n') };
        }

        const goal = args.goalId ? loadRecord(vaultDir, 'goals', args.goalId) : findActiveGoal({ sessionId, cwd });
        if (!goal) {
          return { content: '当前没有活跃的持久化科研目标。可用 `action: "list"` 查看历史目标，或调用 `research_goal_start` 新建目标。' };
        }

        if (action === 'get') return { content: renderGoalMarkdown(goal) };

        assertGoalSession(goal, sessionId);
        if (action === 'checkpoint') {
          checkpointGoal(goal, { sessionId, completedChecklistItems: args.completedChecklistItems, checkpointNote: args.checkpointNote });
          return { content: `已更新目标「${goal.title}」进度。\n\n${renderGoalMarkdown(goal)}` };
        }

        if (action === 'complete') {
          const completion = completeGoal(goal, { sessionId, cwd, completedChecklistItems: args.completedChecklistItems });
          if (completion.rejected) {
            return { content: [
              `⛔ 拒绝结项！持久化目标「${goal.title}」尚未满足全部验收条件：`,
              ...completion.content.map((r, i) => `${i + 1}. ${r}`),
              '', '请继续自主完善并通过 `research_goal_review` 验证达标后再尝试结项。',
            ].join('\n') };
          }
          return {
            content: `持久化科研目标「${goal.title}」已通过全部盲评与验收门槛（最终盲评：${goal.latestScore} 分），正式结项并解除自动续跑守卫！\n\n${renderGoalMarkdown(goal)}`,
          };
        }

        const targetStatus = { pause: 'paused', resume: 'active', cancel: 'cancelled' }[action];
        transitionGoalState(goal, targetStatus, { sessionId, cwd });
        if (action === 'resume') {
          return { content: `已恢复持久化目标「${goal.title}」（\`${goal.id}\`），自动续跑守卫重新激活！` };
        }
        return { content: `已将目标「${goal.title}」（\`${goal.id}\`）标记为 \`${goal.status}\`，并解除自动续跑守卫。` };
      } catch (error) {
        if (error instanceof GoalError) return { content: formatGoalError(error) };
        throw error;
      }
    },
  });
}
