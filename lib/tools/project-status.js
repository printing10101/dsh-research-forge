import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd } from '../core/context.js';
import { collectProjectSnapshot, renderProjectBriefing, renderProjectOverview } from '../core/project-engine.js';
import { validateProjectStatusInput } from '../core/input-validation.js';
import { assertToolArgs } from './validation.js';
import { formatProjectError } from './project-common.js';

export function createProjectStatusTool() {
  return defineTool({
    name: 'research_project_status',
    description: '读取当前目录关联项目的总览（overview）或精简恢复简报（briefing）。',
    parameters: { view: { type: 'string', enum: ['overview', 'briefing'], description: '默认 overview。' } },
    output: OUTPUT,
    async execute(args, exec) {
      assertToolArgs(() => validateProjectStatusInput(args));
      try {
        const snapshot = collectProjectSnapshot(currentCwd(exec));
        if (!snapshot) return { content: '当前目录未关联科研项目。' };
        return { content: (args.view ?? 'overview') === 'briefing'
          ? renderProjectBriefing(snapshot)
          : renderProjectOverview(snapshot) };
      } catch (error) {
        return { content: formatProjectError(error) };
      }
    },
  });
}
