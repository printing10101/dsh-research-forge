// dsh-research-forge — 面向机械震颤、无损检测 AI、数字生命与持久化科研闭环的 DSH 原生插件。
// 注册 16 个科研工具 + 系统提示词规范 + agent/turn-stopping 持久化目标自动续跑守卫。

import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { currentCwd, currentSessionId } from './core/context.js';
import {
  buildContinuationSteerPrompt,
  checkGoalBudget,
  checkGoalCompletion,
  findActiveGoalForProject,
  mirrorNativeGoal,
  recordSteerOutcome,
  transitionGoalState,
} from './core/goal-engine.js';
import { redactPath } from './core/validation.js';
import { installProjectLifecycle } from './project-lifecycle.js';

import { createGoalStartTool } from './tools/goal-start.js';
import { createGoalReviewTool } from './tools/goal-review.js';
import { createGoalStatusTool } from './tools/goal-status.js';
import { createGoalUsageTool } from './tools/goal-usage.js';
import { createAuditPaperTool } from './tools/audit-paper.js';
import { createLeakageScanTool } from './tools/leakage-scan.js';
import { createCrossAnalogyTool } from './tools/cross-analogy.js';
import { createLabLogTool } from './tools/lab-log.js';
import { createLabQueryTool } from './tools/lab-query.js';
import { createHypothesisUpsertTool } from './tools/hypothesis-upsert.js';
import { createProjectInitTool } from './tools/project-init.js';
import { createProjectListTool } from './tools/project-list.js';
import { createProjectOpenTool } from './tools/project-open.js';
import { createProjectStatusTool } from './tools/project-status.js';
import { createProjectNextTool } from './tools/project-next.js';
import { createProjectResumeTool } from './tools/project-resume.js';

export const name = 'research-forge';

/** 依赖宿主工具注册表与系统提示词服务；原生目标服务 `goals` 为可选依赖，缺失时桥接自动跳过。 */
export const inject = ['tools', 'systemPrompt'];

/** 由 ctx.inject(['goals']) 在服务可用时注入；测试或旧版宿主没有 dsh-goal 时保持 null。 */
let nativeGoalsService = null;

/** 设置/读取原生目标服务（导出仅供测试）。 */
export function setNativeGoalsService(service) {
  nativeGoalsService = service ?? null;
}
export function getNativeGoalsService() {
  return nativeGoalsService;
}

/** 若宿主存在 active 的原生目标，则镜像为持久化科研目标；任何异常都安全降级为 null。 */
export function mirrorNativeGoalForAgent({ agent, sessionId, cwd, logger } = {}) {
  try {
    if (!nativeGoalsService || typeof nativeGoalsService.get !== 'function' || !agent) return null;
    const native = nativeGoalsService.get(agent);
    if (!native || native.phase !== 'active') return null;
    return mirrorNativeGoal({ cwd, sessionId, nativeGoal: native });
  } catch (err) {
    logger?.warn?.(`[research-forge] 原生目标镜像失败（已跳过）: ${redactPath(String(err))}`);
    return null;
  }
}

const SYSTEM_PROMPT_GUIDANCE = [
  '## Research Forge（工科跨学科科研锻造台 & 持久化自治闭环）',
  '',
  '你已加载 `dsh-research-forge` 科研插件，核心服务于机械震颤、无损检测 AI、数字生命及跨学科研究：',
  '0. **项目级持久化工作流**：',
  '   - 进入目录后自动识别本地或全局打开的科研项目；没有项目时沿用工作目录 vault，不阻断原有工具。',
  '   - 项目简报由宿主在每次模型请求自动注入；不要重复粘贴 `PROJECT.md`，也不要将项目快照冒充为实时文件内容。',
  '   - 用户说“继续项目”“接着做”或跨会话恢复时，优先调用 `research_project_resume`，需要更多细节再用 `research_project_status` / `research_project_next`。',
  '   - 继续项目必须走行动卡确认：展示项目当前状态、第一步、预期产出与风险，等待用户明确确认后才执行；选择行动用 `research_project_next(action="select")`，完成后用 `action="complete"`，确认前不要直接改文件或启动长任务。',
  '   - 目标、盲评、实验、审计、类比与假设发生成功变更后自动同步项目时间线与 nextActions；用量查询只刷新行动，不制造时间线噪声。',
  '1. **持久化自治目标（Autonomous Persistent Goal）**：',
  '   - 当用户提出“持续完成直到达标（如论文初稿内部盲评 >= 80 分，不要中途停下问我意见）”类任务时，必须第一时间调用 `research_goal_start` 立项激活持久化守卫。',
  '   - 与内置 `create_goal` 的分工：科研、论文、实验、代码复现类长期目标一律用 `research_goal_start`（多出盲评门禁、预算熔断、项目时间线与自动续跑）；只有非科研类通用任务才用内置 `create_goal`。即使模型误用了内置目标，插件也会在回合结束时把它镜像为科研目标并接管续跑与盲评。',
  '   - 在目标未达标并调用 `research_goal_status(action="complete")` 前，**严禁停下来向用户提问或征求意见**；每次实质性迭代后必须调用 `research_goal_review` 以苛刻审稿人视角客观盲评（存在数据泄露/公式脱节/无基线等硬伤必须如实写入 `criticalFlaws`，禁止虚高打分）。',
  '   - 自治不是无限续跑：目标受 maxIterations（默认 30，不允许 0）、maxDurationMs（默认 24 小时，0=不限）、maxTokens（默认 200000，0=不限）与 maxCost（默认 0=不限）预算约束；预算耗尽会自动暂停或进入 max_iterations_reached。',
  '   - 每次模型调用后使用 `research_goal_usage` 如实累加 tokens/cost；连续 steer 失败达到 maxSteerFailures（默认 3，不允许 0）会触发失败熔断并暂停目标。',
  '2. **工科论文防灌水审计**：阅读机械振动/无损检测/AI 论文时，主动调用 `research_audit_paper` 核查物理工况、滑窗数据泄露、跨工况泛化与代码一致性。',
  '   - 只要工作目录里有论文配套代码或实验脚本，先用 `research_leakage_scan` 做 AST 级确定性泄露扫描（滑窗随机划分、预处理器先于划分、测试集参与训练等），再把 file:line 级结果作为 `research_audit_paper` 的 evidence；不要只凭模型自述判断"有没有泄露"。',
  '   - 用户让你复现他人工作、或自查自己的实验脚本是否"指标虚高"时，同样先扫描再下结论。',
  '3. **跨学科结构类比**：遇到技术瓶颈时，可调用 `research_cross_analogy` 在非线性动力学、逆问题弱信号与复杂系统涌现之间做数学骨架迁移。',
  '4. **活体实验与阴性结果记忆**：实验前先 `research_lab_query` 查历史踩坑；实验后用 `research_lab_log` 沉淀成功/阴性结果，并用 `research_hypothesis_upsert` 更新假设演化树。',
].join('\n');

/**
 * 安装 DSH 插件：注册全部工具、系统提示词以及持久化目标 turn-stopping 守卫。
 * @param {object} ctx DSH Cordis 宿主上下文。
 */
export function apply(ctx) {
  installProjectLifecycle(ctx);

  // 0. 可选接入 DSH 原生目标服务（@deepseek-ai/dsh-goal）：没有该服务时桥接自动禁用，不影响其余功能。
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['goals'], (scoped) => {
        nativeGoalsService = scoped?.goals ?? null;
      });
    } catch (err) {
      ctx.logger?.warn?.(`[research-forge] 原生目标服务接入失败（桥接已禁用）: ${redactPath(String(err))}`);
    }
  }

  // 1. 注册 16 个科研工具
  ctx.tools.register(createGoalStartTool());
  ctx.tools.register(createGoalReviewTool());
  ctx.tools.register(createGoalStatusTool());
  ctx.tools.register(createGoalUsageTool());
  ctx.tools.register(createAuditPaperTool());
  ctx.tools.register(createLeakageScanTool());
  ctx.tools.register(createCrossAnalogyTool());
  ctx.tools.register(createLabLogTool());
  ctx.tools.register(createLabQueryTool());
  ctx.tools.register(createHypothesisUpsertTool());
  ctx.tools.register(createProjectInitTool());
  ctx.tools.register(createProjectListTool());
  ctx.tools.register(createProjectOpenTool());
  ctx.tools.register(createProjectStatusTool());
  ctx.tools.register(createProjectNextTool());
  ctx.tools.register(createProjectResumeTool());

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
      let goal = findActiveGoalForProject({ sessionId, cwd });
      if (!goal) {
        // 桥接 DSH 原生目标：模型调用了内置 create_goal 而不是 research_goal_start 时，
        // 把原生目标镜像为持久化科研目标，让盲评门禁、预算熔断与项目时间线同样生效。
        goal = mirrorNativeGoalForAgent({ agent, sessionId, cwd, logger: ctx.logger });
        if (!goal) return;
      }
      if (goal.status !== 'active') return;
      if (goal.source === 'dsh-native-goal') {
        ctx.logger?.info?.(`[research-forge] 已将 DSH 原生目标镜像为持久化科研目标 ${goal.id}（盲评门禁与预算熔断已生效）。`);
      }

      const completion = checkGoalCompletion(goal);
      if (completion.ok) return;

      const now = Date.now();
      const budget = checkGoalBudget(goal, now);
      if (!budget.ok) {
        if (budget.code === 'MAX_ITERATIONS') {
          transitionGoalState(goal, 'max_iterations_reached', { sessionId, cwd, pauseReason: 'maxIterations' });
          ctx.logger?.warn?.(
            `[research-forge] 目标 ${goal.id} 已达到最大自动续跑上限 (${goal.maxIterations})，停止续跑。`,
          );
        } else {
          transitionGoalState(goal, 'paused', {
            sessionId, cwd, pauseReason: {
              duration: 'maxDurationMs',
              tokens: 'maxTokens',
              cost: 'maxCost',
            }[budget.type] || budget.type,
          });
          ctx.logger?.warn?.(
            `[research-forge] 目标 ${goal.id} 预算耗尽（${budget.type}）：${budget.reason} 已暂停，停止续跑。`,
          );
        }
        return;
      }

      const steerText = buildContinuationSteerPrompt(goal);
      try {
        await agent.steer(
          createUserMessage({
            content: [{ type: 'text', text: steerText }],
            source: { kind: 'dsh-research-forge' },
          }),
        );
      } catch (error) {
        recordSteerOutcome(goal, { succeeded: false, sessionId, cwd });
        if (goal.consecutiveSteerFailures >= goal.maxSteerFailures) {
          ctx.logger?.warn?.(
            `[research-forge] 目标 ${goal.id} 连续 steer 失败 ${goal.consecutiveSteerFailures} 次，触发失败熔断（steer_failures），已暂停。`,
          );
        } else {
          ctx.logger?.warn?.(
            `[research-forge] 目标 ${goal.id} steer 失败（${goal.consecutiveSteerFailures}/${goal.maxSteerFailures}），本次不计数并安全退出：${redactPath(String(error))}`,
          );
        }
        return;
      }

      recordSteerOutcome(goal, { succeeded: true, sessionId, cwd });
    } catch (err) {
      ctx.logger?.warn?.(`[research-forge] turn-stopping 守卫异常（已安全降级跳过）: ${redactPath(String(err))}${err?.code ? ` [${err.code}]` : ''}`);
    }
  });
}
