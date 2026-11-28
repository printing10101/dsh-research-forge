import { createUserMessage } from '@deepseek-ai/dsh-llm';

import { currentCwd } from './core/context.js';
import { collectProjectSnapshot, renderProjectBriefing, syncProject } from './core/project-engine.js';
import { redactPath } from './core/validation.js';

const CONTINUE_INTENT = /^\s*(?:继续|继续项目|接着做|接着项目|恢复项目|resume|continue)\s*[\p{P}\p{S}]*\s*$/iu;
const CONTINUE_INSTRUCTION = '[Research Forge] 检测到继续项目意图。请先调用 research_project_resume 或 research_project_next(action=\'list\')，向用户展示项目当前状态和下一步行动卡；说明第一步、预期产出、风险，等待用户明确确认后再执行。不要直接改文件或启动长任务。';

export function extractMessageText(message) {
  if (!Array.isArray(message?.content)) return '';
  return message.content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

export function installProjectLifecycle(ctx) {
  ctx.systemPrompt.context({
    name: 'research-forge:project',
    order: 130,
    text: (assembleCtx) => {
      try {
        const cwd = currentCwd(assembleCtx.agent);
        const snapshot = collectProjectSnapshot(cwd);
        return snapshot ? renderProjectBriefing(snapshot, { maxChars: 1800 }) : '';
      } catch {
        return '';
      }
    },
  });

  const injectedAgents = new WeakSet();
  ctx.on('agent/created', async ({ agent, source }) => {
    try {
      if (source !== 'resume' || !agent || injectedAgents.has(agent)) return;
      const cwd = currentCwd(agent);
      const snapshot = collectProjectSnapshot(cwd);
      if (!snapshot) return;
      injectedAgents.add(agent);

      let refreshed = snapshot;
      try {
        refreshed = syncProject(cwd).snapshot ?? snapshot;
      } catch (error) {
        ctx.logger?.warn?.(`[research-forge] 恢复项目同步失败（继续注入简报）: ${redactPath(String(error))}`);
      }
      const briefing = renderProjectBriefing(refreshed, { maxChars: 1800 });
      await agent.inject(createUserMessage({
        content: [{
          type: 'text',
          text: `${briefing}\n[Research Forge] 已恢复科研项目。若用户要求继续，请展示下一步行动卡并等待确认。`,
        }],
        source: { kind: 'dsh-research-forge' },
      }));
    } catch (error) {
      ctx.logger?.warn?.(`[research-forge] 恢复项目注入失败（已安全降级跳过）: ${redactPath(String(error))}`);
    }
  });

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (decision?.kind !== 'enter') return decision;

    try {
      const latestUserMessage = (Array.isArray(payload?.messages) ? payload.messages : [])
        .filter((message) => message?.role === 'user')
        .at(-1);
      const userText = extractMessageText(latestUserMessage);
      if (!CONTINUE_INTENT.test(userText)) return decision;

      const cwd = currentCwd(payload.agent);
      const snapshot = collectProjectSnapshot(cwd);
      if (!snapshot) return decision;

      try {
        syncProject(cwd);
      } catch (error) {
        ctx.logger?.warn?.(`[research-forge] 继续项目同步失败（仍追加行动卡指令）: ${redactPath(String(error))}`);
      }

      const instruction = createUserMessage({
        content: [{ type: 'text', text: CONTINUE_INSTRUCTION }],
        source: { kind: 'dsh-research-forge' },
      });
      return {
        ...decision,
        messages: [...decision.messages, instruction],
        startsRequestSeries: true,
      };
    } catch {
      return decision;
    }
  });
}
