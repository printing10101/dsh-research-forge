import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd } from '../core/context.js';
import { buildAuditCard, renderAuditMarkdown } from '../core/audit-engine.js';

export function createAuditPaperTool() {
  return defineTool({
    name: 'research_audit_paper',
    description: [
      '【工科 AI 论文防灌水与数据泄露审计工具】针对机械震颤、无损检测 AI、数字生命等论文，',
      '强制提取物理工况参数、数据划分防泄露策略、跨工况泛化验证、统计显著性与代码一致性，自动给出可信度评分、高危红旗预警并归档到本地审计库。',
    ].join(''),
    parameters: {
      title: {
        type: 'string',
        required: true,
        description: '论文标题。',
      },
      authorsOrVenue: {
        type: 'string',
        description: '作者、年份与期刊/会议出处。',
      },
      domain: {
        type: 'string',
        description: '领域：mechanical-vibration | ndt-ai | digital-life | engineering-ai。',
      },
      datasetInfo: {
        type: 'string',
        description: '公开数据集名称（如 CWRU/IMS/GDXray）或自采数据集规模。',
      },
      physicalConditions: {
        type: 'string',
        required: true,
        description: '物理工况参数：采样率、转速/载荷、传感器型号、材料厚度、信噪比 SNR、仿真步长/边界条件等。',
      },
      splitStrategy: {
        type: 'string',
        required: true,
        description: '数据划分方式（例如「按不同轴承/试件物理隔离划分」或「连续信号重叠滑窗后随机划分」或「未说明」）。',
      },
      crossConditionTested: {
        type: 'boolean',
        description: '是否进行了跨转速/跨载荷/跨材料/跨设备等跨工况泛化测试。',
      },
      statisticalTestPresent: {
        type: 'boolean',
        description: '是否提供了多次独立实验均值±方差或显著性统计检验。',
      },
      codeAvailability: {
        type: 'string',
        description: '代码复现性：verified（已核对一致） | available（开源未核对） | mismatch（代码与正文公式/预处理不符） | none（未开源）。',
      },
      physicsPriorUsage: {
        type: 'string',
        description: '物理先验融合方式（如包络谱、小波变换、PINN 约束、纯黑盒端到端等）。',
      },
      claimedMetrics: {
        type: 'string',
        description: '论文宣称的核心指标（如 Accuracy / F1 / mAP / 提前预警时间）。',
      },
      customRedFlags: {
        type: 'array',
        items: { type: 'string' },
        description: '审稿过程中额外发现的硬伤或可疑之处。',
      },
      hypothesisId: {
        type: 'string',
        description: '关联的本地研究假设 ID（可选）。',
      },
      notes: {
        type: 'string',
        description: '补充批注与可借鉴/需规避点。',
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      const cwd = currentCwd(exec);
      const card = buildAuditCard(cwd, args);
      return { content: renderAuditMarkdown(card) };
    },
  });
}
