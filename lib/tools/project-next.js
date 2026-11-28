import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd } from '../core/context.js';
import { completeProjectAction, selectProjectAction, syncProject } from '../core/project-engine.js';
import { validateProjectNextInput } from '../core/input-validation.js';
import { assertToolArgs } from './validation.js';
import { formatProjectError, renderActionCards } from './project-common.js';

export function createProjectNextTool() {
  return defineTool({
    name: 'research_project_next',
    description: '列出、选择或完成项目下一步行动。list 同步真实 vault，仅返回 pending/selected 行动卡；执行前需用户确认。',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'select', 'complete'], description: '操作类型。' },
      actionId: { type: 'string', description: 'select/complete 必填的行动卡 ID。' },
    },
    output: OUTPUT,
    async execute(args, exec) {
      assertToolArgs(() => validateProjectNextInput(args));
      try {
        const cwd = currentCwd(exec);
        if (args.action === 'list') {
          const result = syncProject(cwd);
          if (!result.project) return { content: '当前目录未关联科研项目，暂无行动。' };
          return { content: renderActionCards(result.actions.filter((action) => ['pending', 'selected'].includes(action.status))) };
        }
        let project;
        if (args.action === 'select') {
          project = selectProjectAction(cwd, args.actionId);
          return { content: `已选择行动。请先向用户展示行动卡并获得确认，再执行。\n\n${renderActionCards(project.nextActions.filter((action) => action.status === 'selected'))}` };
        }
        project = completeProjectAction(cwd, args.actionId);
        return { content: `已完成行动。\n\n${renderActionCards(project.nextActions.filter((action) => action.id === args.actionId))}` };
      } catch (error) {
        return { content: formatProjectError(error) };
      }
    },
  });
}
