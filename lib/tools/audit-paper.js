import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd } from '../core/context.js';
import { buildAuditCard, renderAuditMarkdown } from '../core/audit-engine.js';
import { validateAuditPaperInput } from '../core/input-validation.js';
import { syncProjectAfterWrite } from '../core/project-engine.js';
import { assertToolArgs } from './validation.js';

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
        enum: ['mechanical-vibration', 'ndt-ai', 'digital-life', 'engineering-ai', 'interdisciplinary', 'other'],
        description: '研究领域枚举。',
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
        enum: ['group-by-subject', 'group-by-device', 'time-based', 'random-window', 'random-iid', 'unknown'],
        description: '数据划分方式枚举；random-window 表示先滑窗/切片再随机划分，存在数据泄露风险。',
      },
      crossConditionTested: {
        oneOf: [{ type: 'boolean' }, { type: 'null' }],
        description: '是否进行了跨转速/跨载荷/跨材料/跨设备等跨工况泛化测试；未知时传 null。',
      },
      statisticalTestPresent: {
        oneOf: [{ type: 'boolean' }, { type: 'null' }],
        description: '是否提供了多次独立实验均值±方差或显著性统计检验；未知时传 null。',
      },
      codeAvailability: {
        type: 'string',
        enum: ['verified', 'available', 'mismatch', 'none', 'unknown'],
        description: '代码复现性枚举：verified（已核对一致） | available（开源未核对） | mismatch（代码与正文公式/预处理不符） | none（未开源） | unknown（未知）。',
      },
      physicsPriorUsage: {
        type: 'string',
        description: '物理先验融合方式（如包络谱、小波变换、PINN 约束、纯黑盒端到端等）。',
      },
      claimedMetrics: {
        type: 'string',
        description: '论文宣称的核心指标（如 Accuracy / F1 / mAP / 提前预警时间）。',
      },
      evidence: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            claim: { type: 'string', description: '被证据支持的审计主张；确定性规则建议直接使用 finding code。' },
            source: { type: 'string', description: '证据来源，如论文章节、补充材料或代码仓库。' },
            locator: { type: 'string', description: '可复核定位，如页码、段落、表号或代码行。' },
            quote: { type: 'string', description: '原文摘录或代码片段。' },
            confidence: { type: 'string', enum: ['low', 'medium', 'high'], description: '证据置信度。' },
          },
        },
        description: '支持审计发现的证据列表；findings.evidence 将引用这里的索引。',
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
      const violations = [];
      const evidence = Array.isArray(args.evidence) ? args.evidence : [];
      const requiredEvidenceFields = ['claim', 'source', 'locator', 'quote', 'confidence'];
      evidence.forEach((item, index) => {
        for (const field of requiredEvidenceFields) {
          if (typeof item?.[field] !== 'string' || item[field].trim().length === 0) {
            violations.push(`evidence[${index}].${field} must be a non-empty string`);
          }
        }
      });
      if (violations.length > 0) throw new ToolArgsError(violations);
      assertToolArgs(() => validateAuditPaperInput(args));

      const cwd = currentCwd(exec);
      const card = buildAuditCard(cwd, args);
      const sync = syncProjectAfterWrite(cwd, {
        event: {
          type: 'audit', title: card.title,
          summary: `${card.findings.length} findings/${card.verdict}`, refId: card.id,
        },
      });
      return { content: [renderAuditMarkdown(card), sync.warning].filter(Boolean).join('\n\n') };
    },
  });
}
