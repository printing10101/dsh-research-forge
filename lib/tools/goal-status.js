import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd, currentSessionId } from '../core/context.js';
import { checkGoalCompletion, findActiveGoal, renderGoalMarkdown } from '../core/goal-engine.js';
import {
  clearActiveGoalIndex,
  listRecords,
  loadRecord,
  resolveVaultDir,
  saveRecord,
  setActiveGoalIndex,
} from '../core/storage.js';

export function createGoalStatusTool() {
  return defineTool({
    name: 'research_goal_status',
    description: [
      '查询、更新进度里程碑、勾选检查项、暂停、恢复、取消或正式完成持久化科研目标。',
      '注意：当 action="complete" 时会执行严格达标校验（盲评分 >= 门槛、0 硬伤、全部 checklist 完成），不达标将被拒绝结项。',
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
        description: '将匹配名称的检查项标记为已完成。',
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      const cwd = currentCwd(exec);
      const sessionId = currentSessionId(exec);
      const vaultDir = resolveVaultDir(cwd);
      const action = String(args.action || 'get').trim().toLowerCase();

      if (action === 'list') {
        const goals = listRecords(vaultDir, 'goals');
        if (!goals.length) return { content: `当前存储库（\`${vaultDir}\`）下暂无持久化科研目标。` };
        const lines = [`当前共 ${goals.length} 个持久化科研目标：`];
        for (const g of goals.slice(0, 20)) {
          lines.push(`- \`${g.id}\` [${g.status}] **${g.title}** | 最新盲评: ${g.latestScore ?? '无'} / 门槛 ${g.minReviewScore} | 续跑 ${g.steerCount}/${g.maxIterations}`);
        }
        return { content: lines.join('\n') };
      }

      let goal = args.goalId ? loadRecord(vaultDir, 'goals', args.goalId) : findActiveGoal({ sessionId, cwd });
      if (!goal) {
        return { content: '当前没有活跃的持久化科研目标。可用 `action: "list"` 查看历史目标，或调用 `research_goal_start` 新建目标。' };
      }

      if (Array.isArray(args.completedChecklistItems) && args.completedChecklistItems.length) {
        const targets = new Set(args.completedChecklistItems.map((s) => String(s).trim()));
        for (const item of goal.checklist || []) {
          if (targets.has(item.item)) item.done = true;
        }
      }

      if (action === 'get') {
        return { content: renderGoalMarkdown(goal) };
      }

      if (action === 'checkpoint') {
        const note = String(args.checkpointNote || '').trim();
        if (note) {
          goal.checkpoints.push({ timestamp: new Date().toISOString(), note });
        }
        goal.updatedAt = new Date().toISOString();
        saveRecord(goal.vaultDir, 'goals', goal, renderGoalMarkdown(goal));
        return { content: `✅ 已更新目标「${goal.title}」进度。\n\n${renderGoalMarkdown(goal)}` };
      }

      if (action === 'complete') {
        const check = checkGoalCompletion(goal);
        if (!check.ok) {
          return {
            content: [
              `⛔ 拒绝结项！持久化目标「${goal.title}」尚未满足全部验收条件：`,
              ...check.reasons.map((r, i) => `${i + 1}. ${r}`),
              '',
              '请继续自主完善并通过 `research_goal_review` 验证达标后再尝试结项。',
            ].join('\n'),
          };
        }
        goal.status = 'completed';
        goal.updatedAt = new Date().toISOString();
        saveRecord(goal.vaultDir, 'goals', goal, renderGoalMarkdown(goal));
        clearActiveGoalIndex({ sessionId, cwd, goalId: goal.id });
        return {
          content: `🎉 持久化科研目标「${goal.title}」已通过全部盲评与验收门槛（最终盲评：${goal.latestScore} 分），正式结项并解除自动续跑守卫！\n\n${renderGoalMarkdown(goal)}`,
        };
      }

      if (action === 'pause' || action === 'cancel') {
        goal.status = action === 'pause' ? 'paused' : 'cancelled';
        goal.updatedAt = new Date().toISOString();
        saveRecord(goal.vaultDir, 'goals', goal, renderGoalMarkdown(goal));
        clearActiveGoalIndex({ sessionId, cwd, goalId: goal.id });
        return { content: `已将目标「${goal.title}」（\`${goal.id}\`）标记为 \`${goal.status}\`，并解除自动续跑守卫。` };
      }

      if (action === 'resume') {
        goal.status = 'active';
        goal.sessionId = sessionId || goal.sessionId;
        goal.updatedAt = new Date().toISOString();
        saveRecord(goal.vaultDir, 'goals', goal, renderGoalMarkdown(goal));
        setActiveGoalIndex({ sessionId, cwd, goalId: goal.id, vaultDir: goal.vaultDir });
        return { content: `▶️ 已恢复持久化目标「${goal.title}」（\`${goal.id}\`），自动续跑守卫重新激活！` };
      }

      return { content: `未知 action: "${action}"。支持：get | list | checkpoint | complete | pause | resume | cancel。` };
    },
  });
}
