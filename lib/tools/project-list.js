import path from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { listProjects } from '../core/project-store.js';
import { validateProjectListInput } from '../core/input-validation.js';
import { assertToolArgs } from './validation.js';
import { formatProjectError } from './project-common.js';

export function createProjectListTool() {
  return defineTool({
    name: 'research_project_list',
    description: '列出全局科研项目，返回标题、ID、vault 路径 basename 与最近打开时间。',
    parameters: { limit: { type: 'integer', description: '返回数量，默认 100，范围 1-100。' } },
    output: OUTPUT,
    async execute(args) {
      assertToolArgs(() => validateProjectListInput(args));
      try {
        const projects = listProjects({ includeOpenedAt: true }).slice(0, args.limit ?? 100);
        if (!projects.length) return { content: '全局暂无科研项目。可用 research_project_init 创建。' };
        return {
          content: [
            `共 ${projects.length} 个全局项目：`,
            ...projects.map((project) => [
              `- **${project.title}**`,
              `  - ID：\`${project.id}\``,
              `  - 路径：\`${path.basename(project.vaultDir)}\``,
              `  - 最近打开：${project.lastOpenedAt}`,
            ].join('\n')),
          ].join('\n'),
        };
      } catch (error) {
        return { content: formatProjectError(error) };
      }
    },
  });
}
