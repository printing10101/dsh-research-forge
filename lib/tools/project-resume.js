import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd } from '../core/context.js';
import { renderProjectBriefing, syncProject } from '../core/project-engine.js';
import { validateProjectResumeInput } from '../core/input-validation.js';
import { assertToolArgs } from './validation.js';
import { formatProjectError, renderActionCards } from './project-common.js';

export function createProjectResumeTool() {
  return defineTool({
    name: 'research_project_resume',
    description: '用于“继续项目/接着做”：同步真实 vault，返回精简 briefing 与 top 3 行动卡，不自动执行。',
    parameters: {},
    output: OUTPUT,
    async execute(args, exec) {
      assertToolArgs(() => validateProjectResumeInput(args));
      try {
        const cwd = currentCwd(exec);
        const result = syncProject(cwd);
        if (!result.project) return { content: '当前目录未关联科研项目。请先创建或打开项目。' };
        return {
          content: [
            renderProjectBriefing(result.snapshot),
            '',
            '## Top 3 行动卡',
            '',
            renderActionCards(result.actions.filter((action) => ['pending', 'selected'].includes(action.status)).slice(0, 3)),
          ].join('\n'),
        };
      } catch (error) {
        return { content: formatProjectError(error) };
      }
    },
  });
}
