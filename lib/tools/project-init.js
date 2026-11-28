import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd } from '../core/context.js';
import { initProject } from '../core/project-store.js';
import { collectProjectSnapshot, renderProjectOverview, syncProject } from '../core/project-engine.js';
import { validateProjectInitInput } from '../core/input-validation.js';
import { assertToolArgs } from './validation.js';
import { formatProjectError } from './project-common.js';

export function createProjectInitTool() {
  return defineTool({
    name: 'research_project_init',
    description: '在当前目录初始化持久化科研项目，登记全局项目索引，并返回项目总览与首批行动卡。',
    parameters: {
      title: { type: 'string', required: true, description: '项目标题（1-200 字符）。' },
      objective: { type: 'string', required: true, description: '项目目标（1-5000 字符）。' },
      tags: { type: 'array', items: { type: 'string' }, description: '最多 50 个标签。' },
      milestones: {
        type: 'array',
        items: {
          oneOf: [
            { type: 'string' },
            {
              type: 'object', additionalProperties: false,
              properties: {
                id: { type: 'string' }, title: { type: 'string', required: true },
                status: { type: 'string', enum: ['pending', 'active', 'done', 'blocked'] },
                goalId: { type: 'string' },
              },
            },
          ],
        },
        description: '最多 100 个里程碑，可使用标题字符串或包含 id/title/status/goalId 的对象。',
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      assertToolArgs(() => validateProjectInitInput(args));
      try {
        const cwd = currentCwd(exec);
        initProject(cwd, args);
        syncProject(cwd);
        return { content: renderProjectOverview(collectProjectSnapshot(cwd)) };
      } catch (error) {
        return { content: formatProjectError(error) };
      }
    },
  });
}
