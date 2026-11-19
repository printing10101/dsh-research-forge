// dsh-research-forge — 面向机械震颤、无损检测 AI、数字生命与持久化科研闭环的 DSH 原生插件。
// 注册 8 个科研工具 + 系统提示词规范 + agent/turn-stopping 持久化目标自动续跑守卫。

import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { currentCwd, currentSessionId } from './core/context.js';
import {
  buildContinuationSteerPrompt,
  checkGoalCompletion,
  findActiveGoalForSession,
  renderGoalMarkdown,
} from './core/goal-engine.js';
import { clearActiveGoalIndex, saveRecord } from './core/storage.js';

import { createGoalStartTool } from './tools/goal-start.js';
import { createGoalReviewTool } from './tools/goal-review.js';
import { createGoalStatusTool } from './tools/goal-status.js';
import { createAuditPaperTool } from './tools/audit-paper.js';
import { createCrossAnalogyTool } from './tools/cross-analogy.js';
import { createLabLogTool } from './tools/lab-log.js';
import { createLabQueryTool } from './tools/lab-query.js';
import { createHypothesisUpsertTool } from './tools/hypothesis-upsert.js';

export const name = 'research-forge';

/** 依赖宿主工具注册表与系统提示词服务。 */
export const inject = ['tools', 'systemPrompt'];

const SYSTEM_PROMPT_GUIDANCE = [
  '## Research Forge（工科跨学科科研锻造台 & 持久化自治闭环）',
  '',
  '你已加载 `dsh-research-forge` 科研插件，核心服务于机械震颤、无损检测 AI、数字生命及跨学科研究：',
  '1. **持久化自治目标（Autonomous Persistent Goal）**：',
  '   - 当用户提出“持续完成直到达标（如论文初稿内部盲评 >= 80 分，不要中途停下问我意见）”类任务时，必须第一时间调用 `research_goal_start` 立项激活持久化守卫。',
  '   - 在目标未达标并调用 `research_goal_status(action="complete")` 前，**严禁停下来向用户提问或征求意见**；每次实质性迭代后必须调用 `research_goal_review` 以苛刻审稿人视角客观盲评（存在数据泄露/公式脱节/无基线等硬伤必须如实写入 `criticalFlaws`，禁止虚高打分）。',
  '2. **工科论文防灌水审计**：阅读机械振动/无损检测/AI 论文时，主动调用 `research_audit_paper` 核查物理工况、滑窗数据泄露、跨工况泛化与代码一致性。',
  '3. **跨学科结构类比**：遇到技术瓶颈时，可调用 `research_cross_analogy` 在非线性动力学、逆问题弱信号与复杂系统涌现之间做数学骨架迁移。',
  '4. **活体实验与阴性结果记忆**：实验前先 `research_lab_query` 查历史踩坑；实验后用 `research_lab_log` 沉淀成功/阴性结果，并用 `research_hypothesis_upsert` 更新假设演化树。',
].join('\n');

/**
 * 安装 DSH 插件：注册全部工具、系统提示词以及持久化目标 turn-stopping 守卫。
 * @param {object} ctx DSH Cordis 宿主上下文。
 */
export function apply(ctx) {
  // 1. 注册 8 个科研工具
  ctx.tools.register(createGoalStartTool());
  ctx.tools.register(createGoalReviewTool());
  ctx.tools.register(createGoalStatusTool());
  ctx.tools.register(createAuditPaperTool());
  ctx.tools.register(createCrossAnalogyTool());
  ctx.tools.register(createLabLogTool());
  ctx.tools.register(createLabQueryTool());
  ctx.tools.register(createHypothesisUpsertTool());

  // 2. 注入系统提示词规范（使用 interpolate: false 防止花括号被模板插值误解析）
  ctx.systemPrompt.section({
    name: 'plugin:research-forge',
    order: 520,
    interpolate: false,
    text: SYSTEM_PROMPT_GUIDANCE,
  });

  // 3. 注册 agent/turn-stopping 持久化目标守卫
  // - 严格按 sessionId 隔离（兼容 ds-bot 多 Bot 共享目录 / 群聊 / 子代理，绝不跨会话误触发）
  // - 使用 createUserMessage 生成标准 DSH 消息（带唯一 MessageId），source.kind 非 'user'，不会误触发 ds-bot 的 steer-cut
  // - 全程 try/catch 保护，避免任何异常影响宿主或 ds-bot 正常回合
  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    try {
      if (!agent || signal?.aborted) return;

      const sessionId = currentSessionId(agent);
      if (!sessionId) return;
      const cwd = currentCwd(agent);
      const goal = findActiveGoalForSession(sessionId);
      if (!goal || goal.status !== 'active') return;

      const completion = checkGoalCompletion(goal);
      if (completion.ok) {
        return;
      }

      if (goal.steerCount >= goal.maxIterations) {
        goal.status = 'max_iterations_reached';
        goal.updatedAt = new Date().toISOString();
        saveRecord(goal.vaultDir, 'goals', goal, renderGoalMarkdown(goal));
        clearActiveGoalIndex({ sessionId, cwd, goalId: goal.id });
        ctx.logger?.warn?.(
          `[research-forge] 目标 ${goal.id} 已达到最大自动续跑上限 (${goal.maxIterations})，停止续跑。`,
        );
        return;
      }

      goal.steerCount += 1;
      goal.updatedAt = new Date().toISOString();
      saveRecord(goal.vaultDir, 'goals', goal, renderGoalMarkdown(goal));

      const steerText = buildContinuationSteerPrompt(goal);
      agent.steer(
        createUserMessage({
          content: [{ type: 'text', text: steerText }],
          source: { kind: 'dsh-research-forge' },
        }),
      );
    } catch (err) {
      ctx.logger?.warn?.(`[research-forge] turn-stopping 守卫异常（已安全降级跳过）: ${String(err)}`);
    }
  });
}
