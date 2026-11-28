import { makeId, saveRecord } from './storage.js';
import { validateAuditPaperInput } from './input-validation.js';
import { resolveProjectVaultDir } from './project-store.js';

const DOMAINS = new Set([
  'mechanical-vibration',
  'ndt-ai',
  'digital-life',
  'engineering-ai',
  'interdisciplinary',
  'other',
]);
const SPLIT_STRATEGIES = new Set([
  'group-by-subject',
  'group-by-device',
  'time-based',
  'random-window',
  'random-iid',
  'unknown',
]);
const CODE_AVAILABILITY = new Set(['verified', 'available', 'mismatch', 'none', 'unknown']);
const CONFIDENCE_LEVELS = new Set(['low', 'medium', 'high']);
const SEVERITY_WEIGHTS = { critical: 40, high: 20, medium: 10, low: 3, info: 0 };

export const SCORE_DISCLAIMER =
  '启发式评分仅用于论文初筛与风险排序，不构成同行评审结论；请结合 findings 中的结构化证据与原始材料复核。';

const EVIDENCE_CLAIM_ALIASES = {
  DATA_LEAKAGE_WINDOW_RANDOM: [
    'data_leakage_window_random',
    'data leakage',
    'window random',
    'random window',
    '数据泄露',
    '滑窗',
    '随机划分',
  ],
  SPLIT_UNKNOWN: ['split_unknown', 'split unknown', '数据划分不透明', '划分未说明', '未说明划分'],
  CROSS_CONDITION_MISSING: ['cross_condition_missing', 'cross condition', '跨工况', '泛化缺失'],
  PHYSICAL_CONDITIONS_MISSING: ['physical_conditions_missing', 'physical conditions', '物理工况', '工况缺失'],
  STATISTICAL_TEST_MISSING: ['statistical_test_missing', 'statistical test', '统计检验', '显著性缺失'],
  CODE_PAPER_MISMATCH: ['code_paper_mismatch', 'code mismatch', '代码与正文不一致', '代码不一致', '复现不一致'],
  CODE_UNAVAILABLE: ['code_unavailable', 'code unavailable', '代码未开源', '未提供代码', '不可复现'],
  CODE_STATUS_UNKNOWN: ['code_status_unknown', 'code status unknown', '代码状态未知', '代码可用性未知'],
  CUSTOM_RED_FLAG: ['custom_red_flag', 'custom red flag', '自定义红旗'],
};

function normalizeEnum(value, allowed, fallback) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return allowed.has(normalized) ? normalized : fallback;
}

function normalizeNullableBoolean(value) {
  return value === true || value === false ? value : null;
}

function normalizeEvidence(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
    .map((item) => ({
      claim: String(item.claim ?? '').trim(),
      source: String(item.source ?? '').trim(),
      locator: String(item.locator ?? '').trim(),
      quote: String(item.quote ?? '').trim(),
      confidence: CONFIDENCE_LEVELS.has(String(item.confidence ?? '').trim().toLowerCase())
        ? String(item.confidence).trim().toLowerCase()
        : 'low',
    }))
    .filter((item) => item.claim && item.source && item.locator && item.quote);
}

function evidenceIndexesFor(code, evidence) {
  const aliases = EVIDENCE_CLAIM_ALIASES[code] || [code];
  return evidence.flatMap((item, index) => {
    const normalizedClaim = item.claim.trim().toLowerCase().replace(/\s+/g, ' ');
    const matched = aliases.some((alias) => normalizedClaim === alias.trim().toLowerCase().replace(/\s+/g, ' '));
    return matched ? [index] : [];
  });
}

function makeFinding({ code, severity, message, evidence, confidence = 'high', rule = 'deterministic' }) {
  const evidenceIndexes = evidenceIndexesFor(code, evidence);
  const needsEvidence = severity === 'critical' && evidenceIndexes.length === 0;
  return {
    code,
    severity: needsEvidence ? 'high' : severity,
    message: needsEvidence ? `${message}（待证据确认）` : message,
    evidence: evidenceIndexes,
    confidence,
    rule,
  };
}

function buildFindings(input, evidence, physicalConditions) {
  const findings = [];

  if (input.splitStrategy === 'random-window') {
    findings.push(makeFinding({
      code: 'DATA_LEAKAGE_WINDOW_RANDOM',
      severity: 'critical',
      message: '【致命数据泄露风险】采用 random-window 划分，连续信号滑窗/切片后进入不同数据集，测试结果可能严重虚高。',
      evidence,
    }));
  } else if (input.splitStrategy === 'unknown') {
    findings.push(makeFinding({
      code: 'SPLIT_UNKNOWN',
      severity: 'medium',
      message: '【数据划分不透明】splitStrategy=unknown，无法确认训练/测试是否按独立试件、设备或时间隔离。',
      evidence,
    }));
  }

  if (input.crossConditionTested === false) {
    findings.push(makeFinding({
      code: 'CROSS_CONDITION_MISSING',
      severity: 'high',
      message: '【跨工况泛化缺失】未进行跨转速/跨载荷/跨材料/跨设备验证，工程落地价值存疑。',
      evidence,
    }));
  }

  if (!physicalConditions) {
    findings.push(makeFinding({
      code: 'PHYSICAL_CONDITIONS_MISSING',
      severity: 'medium',
      message: '【物理工况黑盒】physicalConditions 为空，缺少可复核的采样、载荷、传感器或边界条件。',
      evidence,
    }));
  }

  if (input.statisticalTestPresent === false) {
    findings.push(makeFinding({
      code: 'STATISTICAL_TEST_MISSING',
      severity: 'medium',
      message: '【缺少统计检验】未报告多次独立实验均值±方差或统计显著性检验，无法排除偶然波动。',
      evidence,
    }));
  }

  if (input.codeAvailability === 'mismatch') {
    findings.push(makeFinding({
      code: 'CODE_PAPER_MISMATCH',
      severity: 'critical',
      message: '【代码与正文不一致】已核对代码与论文公式、超参或数据预处理存在实质性偏差。',
      evidence,
    }));
  } else if (input.codeAvailability === 'none') {
    findings.push(makeFinding({
      code: 'CODE_UNAVAILABLE',
      severity: 'medium',
      message: '【不可复现风险】未提供开源代码或复现脚本。',
      evidence,
    }));
  } else if (input.codeAvailability === 'unknown') {
    findings.push(makeFinding({
      code: 'CODE_STATUS_UNKNOWN',
      severity: 'low',
      message: '【代码状态未知】尚未确认代码是否开源以及是否与正文一致。',
      evidence,
    }));
  }

  for (const flag of input.customRedFlags) {
    findings.push({
      code: 'CUSTOM_RED_FLAG',
      severity: 'high',
      message: `【自定义红旗】${flag}`,
      evidence: evidenceIndexesFor('CUSTOM_RED_FLAG', evidence).filter((index) => {
        const claim = evidence[index].claim.trim().toLowerCase().replace(/\s+/g, ' ');
        const normalizedFlag = flag.trim().toLowerCase().replace(/\s+/g, ' ');
        return claim === normalizedFlag;
      }),
      confidence: 'medium',
      rule: 'model',
    });
  }

  return findings;
}

/**
 * 工科 AI（机械震颤 / 无损检测 / 数字生命）防灌水与数据泄露自动风险评估器。
 * @param {object} input
 */
export function buildAuditCard(cwd, input) {
  validateAuditPaperInput(input);
  const vaultDir = resolveProjectVaultDir(cwd);
  const now = new Date().toISOString();
  const id = makeId('audit');

  const normalizedInput = {
    ...input,
    domain: normalizeEnum(input.domain, DOMAINS, 'other'),
    splitStrategy: normalizeEnum(input.splitStrategy, SPLIT_STRATEGIES, 'unknown'),
    codeAvailability: normalizeEnum(input.codeAvailability, CODE_AVAILABILITY, 'unknown'),
    crossConditionTested: normalizeNullableBoolean(input.crossConditionTested),
    statisticalTestPresent: normalizeNullableBoolean(input.statisticalTestPresent),
    customRedFlags: Array.isArray(input.customRedFlags)
      ? input.customRedFlags.map((flag) => String(flag).trim()).filter(Boolean)
      : [],
  };
  const physicalConditions = String(input.physicalConditions ?? '').trim();
  const evidence = normalizeEvidence(input.evidence);
  const findings = buildFindings(normalizedInput, evidence, physicalConditions);

  const redFlags = findings
    .filter((finding) => finding.severity === 'critical' || finding.severity === 'high')
    .map((finding) => finding.message);
  const warnings = findings
    .filter((finding) => !['critical', 'high'].includes(finding.severity))
    .map((finding) => finding.message);
  const credibilityScore = Math.max(0, Math.min(
    100,
    100 - findings.reduce((total, finding) => total + (SEVERITY_WEIGHTS[finding.severity] ?? 0), 0),
  ));
  const verdict =
    credibilityScore >= 80 && findings.length === 0
      ? '可信度高（值得精读与复现）'
      : credibilityScore >= 60
        ? '中等可信（需谨慎核验实验细节与泛化性）'
        : '高风险/疑似灌水（存在严重泄露或不可复现隐患）';

  const record = {
    id,
    title: String(input.title || '未命名论文').trim(),
    authorsOrVenue: String(input.authorsOrVenue || '').trim(),
    domain: normalizedInput.domain,
    datasetInfo: String(input.datasetInfo || '').trim(),
    physicalConditions,
    splitStrategy: normalizedInput.splitStrategy,
    crossConditionTested: normalizedInput.crossConditionTested,
    statisticalTestPresent: normalizedInput.statisticalTestPresent,
    codeAvailability: normalizedInput.codeAvailability,
    physicsPriorUsage: String(input.physicsPriorUsage || '').trim(),
    claimedMetrics: String(input.claimedMetrics || '').trim(),
    evidence,
    findings,
    customRedFlags: normalizedInput.customRedFlags,
    redFlags,
    warnings,
    credibilityScore,
    scoreDisclaimer: SCORE_DISCLAIMER,
    verdict,
    notes: String(input.notes || '').trim(),
    hypothesisId: String(input.hypothesisId || '').trim(),
    createdAt: now,
    updatedAt: now,
  };

  saveRecord(vaultDir, 'audits', record, renderAuditMarkdown(record));
  return record;
}

function markdownCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}

function formatEvidenceReference(rec, index) {
  const item = rec.evidence?.[index];
  if (!item) return `evidence[${index}]`;
  return `${item.source} @ ${item.locator}`;
}

export function renderAuditMarkdown(rec) {
  const findings = Array.isArray(rec.findings) ? rec.findings : [];
  const lines = [
    `# 论文防灌水与数据泄露审计卡片：${rec.title}`,
    '',
    `- **ID**: \`${rec.id}\``,
    `- **出处/作者**: ${rec.authorsOrVenue || '未填'}`,
    `- **领域**: \`${rec.domain}\``,
    `- **可信度评分**: **${rec.credibilityScore} / 100** — ${rec.verdict}`,
    `- **评分说明**: ${rec.scoreDisclaimer || SCORE_DISCLAIMER}`,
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
    '## 审计发现（Findings）',
  ];

  if (findings.length === 0) {
    lines.push('未触发审计规则。', '');
  } else {
    lines.push(
      '| code | severity | confidence | rule | message | evidence |',
      '| --- | --- | --- | --- | --- | --- |',
    );
    for (const finding of findings) {
      const evidence = Array.isArray(finding.evidence) && finding.evidence.length > 0
        ? finding.evidence.map((index) => formatEvidenceReference(rec, index)).join('；')
        : '无';
      lines.push(
        `| ${markdownCell(finding.code)} | ${markdownCell(finding.severity)} | ${markdownCell(finding.confidence)} | ${markdownCell(finding.rule)} | ${markdownCell(finding.message)} | ${markdownCell(evidence)} |`,
      );
    }
    lines.push('');
  }

  if (rec.notes) {
    lines.push('## 审稿人深度批注', rec.notes, '');
  }
  return lines.join('\n');
}
