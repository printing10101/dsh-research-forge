import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd } from '../core/context.js';
import { captureGitSnapshot } from '../core/git-probe.js';
import { makeId, resolveVaultDir, saveRecord } from '../core/storage.js';

export function createLabLogTool() {
  return defineTool({
    name: 'research_lab_log',
    description: [
      '【本地实验追踪与私有阴性结果（Negative Results）沉淀工具】自动抓取当前工作区 Git commit/diff 快照，',
      '结构化记录一次实验的超参、物理工况（转速/载荷/SNR/滤波参数/仿真规则）、量化指标、产物图表路径以及成败结论（支持专存失败踩坑记录），并绑定研究假设节点。',
    ].join(''),
    parameters: {
      title: {
        type: 'string',
        required: true,
        description: '本次实验简短标题。',
      },
      domain: {
        type: 'string',
        description: '领域：mechanical-vibration | ndt-ai | digital-life | interdisciplinary。',
      },
      outcome: {
        type: 'string',
        required: true,
        description: '实验结果分类：success（有效突破） | negative（阴性结果/失败踩坑） | inconclusive（待定） | emergent（意外涌现现象）。',
      },
      hypothesisId: {
        type: 'string',
        description: '关联的研究假设 ID（可选）。',
      },
      conditions: {
        type: 'string',
        description: '物理工况或仿真环境条件（采样率、SNR、材料、转速、种群规模、随机种子等）。',
      },
      hyperparameters: {
        type: 'string',
        description: '核心模型结构、滤波/小波参数或演化规则配置。',
      },
      metrics: {
        type: 'string',
        description: '量化指标结果（如 F1=0.912, 提前预警 1.4s, 误报率 2.1%）。',
      },
      artifactPaths: {
        type: 'array',
        items: { type: 'string' },
        description: '生成的频谱图、缺陷热力图、演化轨迹录像、权重或日志文件路径列表。',
      },
      lessonLearned: {
        type: 'string',
        required: true,
        description: '核心复盘结论或失败原因（阴性结果务必写清“为什么不行、什么条件下会崩”）。',
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      const cwd = currentCwd(exec);
      const vaultDir = resolveVaultDir(cwd);
      const now = new Date().toISOString();
      const id = makeId('exp');
      const git = captureGitSnapshot(cwd);

      const record = {
        id,
        title: String(args.title || '未命名实验').trim(),
        domain: String(args.domain || 'interdisciplinary').trim(),
        outcome: String(args.outcome || 'inconclusive').trim(),
        hypothesisId: String(args.hypothesisId || '').trim(),
        conditions: String(args.conditions || '').trim(),
        hyperparameters: String(args.hyperparameters || '').trim(),
        metrics: String(args.metrics || '').trim(),
        artifactPaths: Array.isArray(args.artifactPaths) ? args.artifactPaths.map(String) : [],
        lessonLearned: String(args.lessonLearned || '').trim(),
        git,
        cwd,
        createdAt: now,
        updatedAt: now,
      };

      const md = [
        `# 实验与踩坑档案：${record.title}`,
        '',
        `- **ID**: \`${record.id}\``,
        `- **结果类型**: \`${record.outcome}\``,
        `- **领域**: \`${record.domain}\``,
        `- **关联假设**: ${record.hypothesisId || '无'}`,
        `- **记录时间**: ${record.createdAt}`,
        git ? `- **Git 快照**: \`${git.branch}@${git.commit}\`${git.dirty ? '（工作区有未提交改动）' : ''}` : '- **Git 快照**: 非 Git 仓库',
        '',
        '## 工况与参数',
        `- **物理/仿真条件**: ${record.conditions || '未填'}`,
        `- **超参/规则配置**: ${record.hyperparameters || '未填'}`,
        `- **量化指标**: ${record.metrics || '未填'}`,
        record.artifactPaths.length ? `- **产物文件**: ${record.artifactPaths.join(', ')}` : '',
        '',
        '## 复盘结论 / 阴性结果教训',
        record.lessonLearned,
        git?.diffStat ? `\n## Git Diff 摘要\n\`\`\`\n${git.diffStat}\n\`\`\`` : '',
      ]
        .filter(Boolean)
        .join('\n');

      saveRecord(vaultDir, 'experiments', record, md);
      return { content: `✅ 已归档实验记录 \`${record.id}\`（类型：${record.outcome}）。\n\n${md}` };
    },
  });
}
