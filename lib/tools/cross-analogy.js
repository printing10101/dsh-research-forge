import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd } from '../core/context.js';
import { renderAnalogyMarkdown, runStructuralAnalogy } from '../core/analogy-engine.js';
import { validateCrossAnalogyInput } from '../core/input-validation.js';
import { syncProjectAfterWrite } from '../core/project-engine.js';
import { assertToolArgs } from './validation.js';

export function createCrossAnalogyTool() {
  return defineTool({
    name: 'research_cross_analogy',
    description: [
      '【跨学科结构类比与方法迁移工具】剥离行业黑话，在机械震颤（非线性动力学/时频信号）、无损检测 AI（逆问题/弱信号/缺陷成像）与数字生命（复杂系统/自组织/演化）之间做底层数学骨架映射，',
      '生成跨领域迁移假设与精准检索词，并归档到本地类比库。',
    ].join(''),
    parameters: {
      sourceDomain: {
        type: 'string',
        required: true,
        description: '当前遇到瓶颈的源领域：mechanical-vibration | ndt-ai | digital-life | other。',
      },
      targetDomain: {
        type: 'string',
        description: '希望借力的目标领域，默认 cross-domain（自动三领域互映）。',
      },
      problemStatement: {
        type: 'string',
        required: true,
        description: '当前具体的科研瓶颈或现象描述（如「低信噪比射线焊缝微小裂纹漏检严重」或「切削颤振早期失稳前兆难以提前识别」）。',
      },
      mathAbstraction: {
        type: 'string',
        description: '可选：你提炼的底层数学/信息论抽象表达。',
      },
      customHypothesis: {
        type: 'string',
        description: '可选：基于类比衍生的具体迁移研究假设。',
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      assertToolArgs(() => validateCrossAnalogyInput(args));
      const cwd = currentCwd(exec);
      const record = runStructuralAnalogy(cwd, args);
      const sync = syncProjectAfterWrite(cwd, {
        event: {
          type: 'analogy', title: record.problemStatement || '跨学科结构类比',
          summary: `${record.status}/${(record.matchedBridges ?? []).length}`, refId: record.id,
        },
      });
      return { content: [renderAnalogyMarkdown(record), sync.warning].filter(Boolean).join('\n\n') };
    },
  });
}
