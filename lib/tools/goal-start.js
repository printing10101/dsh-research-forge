import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd, currentSessionId } from '../core/context.js';
import { createPersistentGoal, renderGoalMarkdown } from '../core/goal-engine.js';

export function createGoalStartTool() {
  return defineTool({
    name: 'research_goal_start',
    description: [
      '启动一个【持久化科研自治目标】（例如：写出一份论文初稿且内部盲评 >= 80 分）。',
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
        description: '内部盲评最低达标分数（0-100），默认 80。设为 0 表示仅校验 checklist。',
      },
      maxIterations: {
        type: 'integer',
        description: '防失控最大自动续跑轮次，默认 30，最大 200。',
      },
      checklist: {
        type: 'array',
        items: { type: 'string' },
        description: '必达检查项列表（如 ["完成引言与相关工作", "完成防数据泄露实验核查", "补齐消融实验表格"]）。',
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      const cwd = currentCwd(exec);
      const sessionId = currentSessionId(exec);
      const goal = createPersistentGoal({
        cwd,
        sessionId,
        title: args.title,
        objective: args.objective,
        deliverablePath: args.deliverablePath,
        domain: args.domain || 'interdisciplinary',
        minReviewScore: args.minReviewScore ?? 80,
        maxIterations: args.maxIterations ?? 30,
        checklist: args.checklist || [],
      });

      const content = [
        `✅ 已启动持久化科研目标「${goal.title}」（ID: \`${goal.id}\`），自治守卫已激活！`,
        `- 达标门槛：内部盲评 >= ${goal.minReviewScore} 分且 0 硬伤`,
        `- 最大自治续跑轮次：${goal.maxIterations}`,
        `- 持久化目录：\`${goal.vaultDir}/goals/${goal.id}.json\``,
        '',
        '【执行纪律】在达到目标并调用 research_goal_status(action="complete") 前，请持续推进、迭代、盲评与修改，严禁中途停下询问用户意见。',
        '',
        renderGoalMarkdown(goal),
      ].join('\n');

      return { content };
    },
  });
}
