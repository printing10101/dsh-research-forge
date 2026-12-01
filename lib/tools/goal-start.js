import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd, currentSessionId } from '../core/context.js';
import { createPersistentGoal, renderGoalMarkdown } from '../core/goal-engine.js';
import { formatGoalError, GoalError } from '../core/goal-errors.js';
import { validateGoalStartInput } from '../core/input-validation.js';
import { loadProject, updateProject } from '../core/project-store.js';
import { syncProjectAfterWrite } from '../core/project-engine.js';
import { assertToolArgs } from './validation.js';

export function createGoalStartTool() {
  return defineTool({
    name: 'research_goal_start',
    description: [
      '启动一个【持久化科研自治目标】（例如：写出一份论文初稿且内部盲评 >= 80 分）。',
      '适用于科研、论文、实验、代码复现等“持续推进直到达标”的任务；这类任务请优先用本工具而不是内置 create_goal（本工具额外提供审稿人盲评门禁、token/cost/时长预算熔断与项目时间线）。',
      '一旦启动，DSH 的 turn-stopping 守卫将被激活：在目标盲评达标并正式调用 research_goal_status(action="complete") 之前，',
      '系统会自动阻止对话提前结束并强制续跑下一轮迭代，绝不中途停下询问用户意见。',
    ].join(''),
    parameters: {
      title: {
        type: 'string',
        required: true,
        description: '目标简短标题，例如「射线焊缝缺陷检测论文初稿（盲评>=80）」。',
      },
      objective: {
        type: 'string',
        required: true,
        description: '详细目标与验收标准描述。',
      },
      deliverablePath: {
        type: 'string',
        description: '最终交付物的本地文件路径（如论文初稿 Markdown/LaTeX 路径）。',
      },
      domain: {
        type: 'string',
        description: '所属学科方向：mechanical-vibration | ndt-ai | digital-life | interdisciplinary。',
      },
      minReviewScore: {
        type: 'number',
        description: '内部盲评最低达标分数（0-100），默认 80。即使设为 0，仍需最新盲评通过且交付物 SHA256 验证一致才能结项。',
      },
      maxIterations: {
        type: 'integer',
        description: '防失控最大自动续跑轮次，默认 30，范围 1-200，不允许 0。',
      },
      maxTokens: {
        type: 'number',
        description: '累计 token 上限，默认 200000；0 表示不限。',
      },
      maxDurationMs: {
        type: 'number',
        description: '自动续跑最长时长（毫秒），默认 86400000（24 小时）；0 表示不限。',
      },
      maxCost: {
        type: 'number',
        description: '累计 cost 上限，默认 0（不限）；大于 0 时生效。',
      },
      maxSteerFailures: {
        type: 'integer',
        description: '连续 steer 失败熔断阈值，默认 3，范围 1-20，不允许 0。',
      },
      checklist: {
        type: 'array',
        items: { type: 'string' },
        description: '必达检查项列表（如 ["完成引言与相关工作", "完成防数据泄露实验核查", "补齐消融实验表格"]）。',
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      assertToolArgs(() => validateGoalStartInput(args));
      const cwd = currentCwd(exec);
      const sessionId = currentSessionId(exec);
      try {
        const goal = createPersistentGoal({
          cwd,
          sessionId,
          title: args.title,
          objective: args.objective,
          deliverablePath: args.deliverablePath,
          domain: args.domain || 'interdisciplinary',
          minReviewScore: args.minReviewScore ?? 80,
          maxIterations: args.maxIterations ?? 30,
          maxTokens: args.maxTokens,
          maxDurationMs: args.maxDurationMs,
          maxCost: args.maxCost,
          maxSteerFailures: args.maxSteerFailures,
          checklist: args.checklist || [],
        });

        let projectWarning = '';
        if (loadProject(cwd)) {
          try {
            updateProject(cwd, (project) => {
              project.activeGoalId = goal.id;
              return project;
            });
          } catch (error) {
            projectWarning = `项目同步警告：${String(error?.message || error)}（科研目标已保存）`;
          }
        }
        const sync = syncProjectAfterWrite(cwd, {
          event: { type: 'goal', title: '创建科研目标', summary: goal.title, refId: goal.id },
        });
        const content = [
          `✅ 已启动持久化科研目标「${goal.title}」（ID: \`${goal.id}\`），自治守卫已激活！`,
          `- 达标门槛：最新盲评 >= ${goal.minReviewScore} 分、0 硬伤且交付物 SHA256 已验证`,
          `- 最大自治续跑轮次：${goal.maxIterations}`,
          `- token 预算：${goal.maxTokens === 0 ? '不限' : goal.maxTokens}；时长预算：${goal.maxDurationMs === 0 ? '不限' : `${goal.maxDurationMs}ms`}；cost 预算：${goal.maxCost === 0 ? '不限' : goal.maxCost}`,
          `- steer 连续失败熔断阈值：${goal.maxSteerFailures} 次`,
          `- 持久化目录：\`${goal.vaultDir}/goals/${goal.id}.json\``,
          '',
          '【执行纪律】在达到目标并调用 research_goal_status(action="complete") 前，请持续推进、迭代、盲评与修改，严禁中途停下询问用户意见。',
          '',
          renderGoalMarkdown(goal),
        ].join('\n');

        return { content: [content, projectWarning, sync.warning].filter(Boolean).join('\n\n') };
      } catch (error) {
        if (error instanceof GoalError) return { content: formatGoalError(error) };
        throw error;
      }
    },
  });
}
