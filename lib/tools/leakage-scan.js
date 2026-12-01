import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd } from '../core/context.js';
import { runLeakageScan, validateScanOptions, validateScanTargets } from '../core/leakage-scan.js';
import { syncProjectAfterWrite } from '../core/project-engine.js';
import { assertToolArgs } from './validation.js';

export const RISK_BADGE_TEXT = {
  critical: '存在致命泄露风险',
  high: '高风险',
  medium: '中等风险',
  low: '低风险',
  none: '未发现已知泄露模式',
};

export function createLeakageScanTool() {
  return defineTool({
    name: 'research_leakage_scan',
    description: [
      '【确定性数据泄露扫描】对当前工作目录下的 Python 机器学习代码做 AST 静态分析，',
      '抓出会让指标虚高的评估泄露：滑窗后随机划分、重叠窗口跨集、预处理器/特征选择在全量数据上 fit、测试集参与训练、',
      '试件/个体标识列未分组、时间序列被打乱、测试集二次切分、循环内用测试集调参、未固定 random_state。',
      '规则只看代码结构、不依赖模型判断，同一份代码结果永远一致；输出 file:line 定位、代码片段、原因与修复建议，并归档到本地 leakage_scans 库。',
      '适用：审计论文配套代码、自查实验脚本、复现他人工作前先扫一遍。需要本机有 Python 3.8+。',
    ].join(''),
    parameters: {
      targets: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: '要扫描的文件或目录（相对当前工作目录；必须在当前工作目录内）。例如 ["src", "train.py"]。',
      },
      maxFiles: {
        type: 'number',
        description: '最多扫描的 .py 文件数（1–2000，默认 300）。',
      },
      includePassed: {
        type: 'boolean',
        description: '是否在报告里列出已通过的防护检查（默认 true）。',
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      const violations = [];
      if (!Array.isArray(args.targets) || args.targets.length === 0) violations.push('targets must be a non-empty array of paths');
      if (args.includePassed !== undefined && typeof args.includePassed !== 'boolean') violations.push('includePassed must be a boolean');
      if (violations.length > 0) throw new ToolArgsError(violations);

      const cwd = currentCwd(exec);
      assertToolArgs(() => {
        validateScanTargets(cwd, args.targets);
        validateScanOptions({ maxFiles: args.maxFiles });
      });

      let result;
      try {
        result = await runLeakageScan({ cwd, targets: args.targets, options: { maxFiles: args.maxFiles } });
      } catch (error) {
        if (error?.name === 'ValidationError') throw new ToolArgsError([`${error.field}: ${error.message}`]);
        throw error;
      }

      const { record } = result;
      const sync = syncProjectAfterWrite(cwd, {
        event: {
          type: 'leakage-scan',
          title: `${record.targets.join('、')} 泄露扫描：${RISK_BADGE_TEXT[record.risk]}`,
          summary: `${record.stats.files} 个文件，${record.stats.findings} 处问题（critical ${record.severityCount.critical}），${record.stats.passed} 项防护到位`,
          refId: record.id,
        },
      });
      let content = result.markdown;
      if (args.includePassed === false) {
        content = content.replace(/### ✅ 已通过的检查[\s\S]*?(?=>\s规则覆盖)/, '').replace(/\n· \*\*防护到位 \d+ 项\*\*/, '');
      }
      return { content: [content, sync.warning].filter(Boolean).join('\n\n') };
    },
  });
}
