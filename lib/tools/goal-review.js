import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd, currentSessionId } from '../core/context.js';
import { assertGoalSession, evaluateBlindReview, findActiveGoalForProject } from '../core/goal-engine.js';
import { formatGoalError, GoalError } from '../core/goal-errors.js';
import { loadRecord } from '../core/storage.js';
import { resolveProjectVaultDir } from '../core/project-store.js';
import { syncProjectAfterWrite } from '../core/project-engine.js';
import { validateGoalReviewInput } from '../core/input-validation.js';
import { assertToolArgs } from './validation.js';

export function createGoalReviewTool() {
  return defineTool({
    name: 'research_goal_review',
    description: [
      '对当前持久化科研目标的交付物执行【苛刻审稿人级内部盲评打分】。',
      '五大维度满分 100：创新性与问题定义(25)、方法论与物理/数学严谨性(25)、实验设计与防数据泄露核查(25)、写作逻辑与图表规范(15)、复现性与消融完整性(10)。',
      '仅可评审 active 目标；指定交付物路径时必须读取真实文件并绑定 SHA256，paused/终态一律拒绝。',
      '若存在任何硬伤（criticalFlaws），总分将被硬性封顶在 72 分，强制继续修改直至消除硬伤且达标。',
    ].join(''),
    parameters: {
      goalId: {
        type: 'string',
        description: '目标 ID；省略时自动匹配当前会话或工作目录的活跃持久化目标。',
      },
      deliverableVersion: {
        type: 'string',
        description: '当前受评交付物版本号，如 v1 / draft-2。',
      },
      noveltyAndFraming: {
        type: 'number',
        required: true,
        description: '创新性与问题定义得分（0-25）。',
      },
      methodologyRigor: {
        type: 'number',
        required: true,
        description: '方法论与物理/数学严谨性得分（0-25）。',
      },
      experimentAndLeakage: {
        type: 'number',
        required: true,
        description: '实验设计与防数据泄露核查得分（0-25）。',
      },
      writingAndFigures: {
        type: 'number',
        required: true,
        description: '写作逻辑与图表规范得分（0-15）。',
      },
      reproducibility: {
        type: 'number',
        required: true,
        description: '复现性与消融完整性得分（0-10）。',
      },
      criticalFlaws: {
        type: 'array',
        items: { type: 'string' },
        description: '致命硬伤列表（如数据泄露、编造指标、公式与代码不符、缺少关键基线）；非空时总分硬性封顶 72 分。',
      },
      strengths: {
        type: 'array',
        items: { type: 'string' },
        description: '当前版本亮点列表。',
      },
      requiredFixes: {
        type: 'array',
        items: { type: 'string' },
        description: '下一轮必须逐条修复的具体意见清单。',
      },
      summary: {
        type: 'string',
        required: true,
        description: '盲评总评与修改方向总结。',
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      assertToolArgs(() => validateGoalReviewInput(args));
      const cwd = currentCwd(exec);
      const sessionId = currentSessionId(exec);

      const goal = args.goalId
        ? loadRecord(resolveProjectVaultDir(cwd), 'goals', args.goalId)
        : findActiveGoalForProject({ sessionId, cwd });
      if (!goal) {
        return { content: '未找到活跃的持久化科研目标。请先调用 `research_goal_start` 创建目标，或传入正确的 `goalId`。' };
      }
      let entry;
      try {
        assertGoalSession(goal, sessionId);
        entry = evaluateBlindReview(goal, args, { sessionId });
      } catch (error) {
        if (error instanceof GoalError) return { content: formatGoalError(error) };
        throw error;
      }
      const sync = syncProjectAfterWrite(cwd, {
        event: {
          type: 'review', title: `科研目标盲评第 ${entry.round} 轮`,
          summary: `${entry.finalScore} 分，${entry.passed ? '通过' : '未通过'}`, refId: goal.id,
        },
      });
      const lines = [
        `📋 内部盲评第 ${entry.round} 轮完成（目标：「${goal.title}」 | 版本：${entry.deliverableVersion}）`,
        `- **最终盲评分**：**${entry.finalScore} / 100**（原始合分：${entry.rawTotal}；达标门槛：>= ${goal.minReviewScore}）`,
        `- **交付物校验**：${entry.deliverableVerification}${entry.deliverableSha256 ? ` | SHA256 \`${entry.deliverableSha256}\`` : ''}`,
        `- **结论**：${entry.passed ? '✅ 已达到盲评门槛！若检查项也全部完成，可调用 research_goal_status(action="complete") 结项。' : '❌ 未达标，禁止停止，请按修改清单立即进入下一轮修订！'}`,
        `- 分项明细：创新性 ${entry.scores.noveltyAndFraming}/25 | 方法严谨性 ${entry.scores.methodologyRigor}/25 | 实验与防泄露 ${entry.scores.experimentAndLeakage}/25 | 写作与图表 ${entry.scores.writingAndFigures}/15 | 复现性 ${entry.scores.reproducibility}/10`,
      ];

      if (entry.cappedByCriticalFlaws) {
        lines.push(`- 🚩 **触发硬伤封顶规则**：因存在 ${entry.criticalFlaws.length} 项硬伤，总分已由 ${entry.rawTotal} 硬性压至 72 分。`);
      }
      if (entry.criticalFlaws.length) {
        lines.push(`- **硬伤清单**：${entry.criticalFlaws.join('；')}`);
      }
      if (entry.requiredFixes.length) {
        lines.push('', '本轮强制修改清单：', ...entry.requiredFixes.map((f, i) => `${i + 1}. ${f}`));
      }
      lines.push('', `总评：${entry.summary}`);

      return { content: [lines.join('\n'), sync.warning].filter(Boolean).join('\n\n') };
    },
  });
}
