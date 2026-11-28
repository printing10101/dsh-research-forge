import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd } from '../core/context.js';
import { openProject } from '../core/project-store.js';
import { collectProjectSnapshot, renderProjectOverview } from '../core/project-engine.js';
import { validateProjectOpenInput } from '../core/input-validation.js';
import { assertToolArgs } from './validation.js';
import { formatProjectError } from './project-common.js';

export function createProjectOpenTool() {
  return defineTool({
    name: 'research_project_open',
    description: '打开全局科研项目，在当前目录写入项目引用，并返回项目总览。',
    parameters: { projectId: { type: 'string', required: true, description: '全局项目 ID。' } },
    output: OUTPUT,
    async execute(args, exec) {
      assertToolArgs(() => validateProjectOpenInput(args));
      try {
        const cwd = currentCwd(exec);
        openProject(cwd, args.projectId);
        return { content: renderProjectOverview(collectProjectSnapshot(cwd)) };
      } catch (error) {
        return { content: formatProjectError(error) };
      }
    },
  });
}
