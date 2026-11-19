import { makeId, resolveVaultDir, saveRecord } from './storage.js';

/**
 * 工科 AI（机械震颤 / 无损检测 / 数字生命）防灌水与数据泄露自动风险评估器。
 * @param {object} input
 */
export function buildAuditCard(cwd, input) {
  const vaultDir = resolveVaultDir(cwd);
  const now = new Date().toISOString();
  const id = makeId('audit');

  const redFlags = [];
  const warnings = [];
  let credibilityScore = 100;

  const splitStrategy = String(input.splitStrategy || 'unknown').toLowerCase();
  const domain = String(input.domain || 'engineering-ai');

  // 1. 数据泄露高危检测（机械振动与无损检测重灾区）
  const hasRandomSplit = splitStrategy.includes('random') || splitStrategy.includes('随机');
  const hasWindowOrSlice =
    splitStrategy.includes('window') ||
    splitStrategy.includes('slice') ||
    splitStrategy.includes('overlap') ||
    splitStrategy.includes('滑窗') ||
    splitStrategy.includes('切片') ||
    splitStrategy.includes('重叠');
  if (hasRandomSplit && hasWindowOrSlice) {
    redFlags.push('【致命数据泄露风险】疑似对连续信号/同试件样本先滑窗或切片后再随机划分训练/测试集，测试准确率可能严重虚高。');
    credibilityScore -= 35;
  } else if (splitStrategy === 'unknown' || splitStrategy.includes('未说明') || splitStrategy.includes('unclear')) {
    warnings.push('【数据划分不透明】论文未明确说明按试件/设备/时间段独立划分，存在隐性数据泄露风险。');
    credibilityScore -= 15;
  }

  // 2. 跨工况 / 泛化验证检测
  if (input.crossConditionTested === false) {
    redFlags.push('【跨工况泛化缺失】仅在单一工况/单一转速/单一材料或单一设备下验证，工程落地价值存疑。');
    credibilityScore -= 20;
  }

  // 3. 物理参数与实验条件完整性检测
  const physics = String(input.physicalConditions || '').trim();
  if (!physics || physics.length < 8) {
    warnings.push('【物理工况黑盒】缺少关键物理参数（如采样频率、转速/载荷、传感器型号、材料厚度、信噪比 SNR、仿真步长/边界条件）。');
    credibilityScore -= 12;
  }

  // 4. 统计显著性与多次重复实验检测
  if (input.statisticalTestPresent === false) {
    warnings.push('【缺少统计检验】未报告多次随机种子均值±方差或统计显著性检验（如 Wilcoxon/t-test），无法排除偶然波动。');
    credibilityScore -= 10;
  }

  // 5. 开源代码与正文一致性检测
  const codeStatus = String(input.codeAvailability || 'none').toLowerCase();
  if (codeStatus === 'none' || codeStatus === 'closed') {
    warnings.push('【不可复现风险】未提供开源代码或复现脚本。');
    credibilityScore -= 8;
  } else if (codeStatus === 'mismatch') {
    redFlags.push('【代码与正文不一致】开源实现与论文公式、超参或数据预处理流程存在实质性偏差。');
    credibilityScore -= 25;
  }

  // 6. 合并调用方自定义发现的硬伤
  if (Array.isArray(input.customRedFlags)) {
    for (const flag of input.customRedFlags) {
      const text = String(flag).trim();
      if (text) {
        redFlags.push(text);
        credibilityScore -= 12;
      }
    }
  }

  credibilityScore = Math.max(0, Math.min(100, credibilityScore));
  const verdict =
    credibilityScore >= 80 && redFlags.length === 0
      ? '可信度高（值得精读与复现）'
      : credibilityScore >= 60
        ? '中等可信（需谨慎核验实验细节与泛化性）'
        : '高风险/疑似灌水（存在严重泄露或不可复现隐患）';

  const record = {
    id,
    title: String(input.title || '未命名论文').trim(),
    authorsOrVenue: String(input.authorsOrVenue || '').trim(),
    domain,
    datasetInfo: String(input.datasetInfo || '').trim(),
    physicalConditions: physics,
    splitStrategy: String(input.splitStrategy || 'unknown').trim(),
    crossConditionTested: input.crossConditionTested ?? null,
    statisticalTestPresent: input.statisticalTestPresent ?? null,
    codeAvailability: codeStatus,
    physicsPriorUsage: String(input.physicsPriorUsage || '').trim(),
    claimedMetrics: String(input.claimedMetrics || '').trim(),
    redFlags,
    warnings,
    credibilityScore,
    verdict,
    notes: String(input.notes || '').trim(),
    hypothesisId: String(input.hypothesisId || '').trim(),
    createdAt: now,
    updatedAt: now,
  };

  saveRecord(vaultDir, 'audits', record, renderAuditMarkdown(record));
  return record;
}

export function renderAuditMarkdown(rec) {
  const lines = [
    `# 论文防灌水与数据泄露审计卡片：${rec.title}`,
    '',
    `- **ID**: \`${rec.id}\``,
    `- **出处/作者**: ${rec.authorsOrVenue || '未填'}`,
    `- **领域**: \`${rec.domain}\``,
    `- **可信度评分**: **${rec.credibilityScore} / 100** — ${rec.verdict}`,
    `- **关联假设**: ${rec.hypothesisId || '无'}`,
    '',
    '## 实验与物理条件核查表',
    `- **数据集**: ${rec.datasetInfo || '未填'}`,
    `- **物理工况参数**: ${rec.physicalConditions || '缺失'}`,
    `- **数据划分策略**: ${rec.splitStrategy}`,
    `- **跨工况/跨域验证**: ${rec.crossConditionTested === null ? '未知' : rec.crossConditionTested ? '是' : '否'}`,
    `- **统计显著性检验**: ${rec.statisticalTestPresent === null ? '未知' : rec.statisticalTestPresent ? '是' : '否'}`,
    `- **代码与正文一致性**: ${rec.codeAvailability}`,
    `- **物理先验融合方式**: ${rec.physicsPriorUsage || '未说明'}`,
    `- **宣称指标**: ${rec.claimedMetrics || '未填'}`,
    '',
  ];

  if (rec.redFlags.length) {
    lines.push('## 高危红旗（Red Flags）');
    for (const f of rec.redFlags) lines.push(`- 🚩 ${f}`);
    lines.push('');
  }
  if (rec.warnings.length) {
    lines.push('## 风险预警（Warnings）');
    for (const w of rec.warnings) lines.push(`- ⚠️ ${w}`);
    lines.push('');
  }
  if (rec.notes) {
    lines.push('## 审稿人深度批注', rec.notes, '');
  }
  return lines.join('\n');
}
