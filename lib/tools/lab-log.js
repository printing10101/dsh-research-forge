import { defineTool } from '@deepseek-ai/dsh-tools';
import path from 'node:path';
import { OUTPUT } from '../core/output.js';
import { currentCwd } from '../core/context.js';
import { captureGitSnapshot } from '../core/git-probe.js';
import { captureEnvironmentSnapshot, snapshotArtifacts } from '../core/provenance.js';
import { formatArtifactError } from '../core/errors.js';
import { makeId, saveRecord } from '../core/storage.js';
import { resolveProjectVaultDir } from '../core/project-store.js';
import { syncProjectAfterWrite } from '../core/project-engine.js';
import { validateLabLogInput } from '../core/input-validation.js';
import { assertToolArgs } from './validation.js';

export function createLabLogTool() {
  return defineTool({
    name: 'research_lab_log',
    description: [
      '【本地实验追踪与私有阴性结果（Negative Results）沉淀工具】自动抓取当前工作区 Git commit/diff 快照、运行时环境与产物 SHA256，',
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
      assertToolArgs(() => validateLabLogInput(args));
      const cwd = currentCwd(exec);
      const vaultDir = resolveProjectVaultDir(cwd);
      const now = new Date().toISOString();
      const id = makeId('exp');
      const git = captureGitSnapshot(cwd);
      const environment = captureEnvironmentSnapshot();
      const artifactPaths = Array.isArray(args.artifactPaths) ? args.artifactPaths.map(String) : [];
      const displayArtifactPaths = [...artifactPaths];
      let artifacts = [];
      if (artifactPaths.length > 0) {
        try {
          artifacts = await snapshotArtifacts(cwd, artifactPaths);
          for (let i = 0; i < artifacts.length; i++) displayArtifactPaths[i] = artifacts[i].relativePath;
        } catch (error) {
          return { content: formatArtifactError(error) };
        }
      }

      const record = {
        id,
        title: String(args.title || '未命名实验').trim(),
        domain: String(args.domain || 'interdisciplinary').trim(),
        outcome: String(args.outcome || 'inconclusive').trim(),
        hypothesisId: String(args.hypothesisId || '').trim(),
        conditions: String(args.conditions || '').trim(),
        hyperparameters: String(args.hyperparameters || '').trim(),
        metrics: String(args.metrics || '').trim(),
        artifactPaths: displayArtifactPaths,
        artifacts,
        lessonLearned: String(args.lessonLearned || '').trim(),
        git,
        environment,
        projectRoot: cwd ? path.basename(cwd) : '',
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
        `- **项目根目录名**: ${record.projectRoot || '未知'}`,
        git
          ? `- **Git 快照**: \`${git.branch}@${git.shortSha}\`（HEAD \`${git.headSha}\`）${git.dirty ? '（工作区有未提交改动）' : ''}；staged=${git.stagedFileCount}, unstaged=${git.unstagedFileCount}, untracked=${git.untrackedFileCount}`
          : '- **Git 快照**: 非 Git 仓库',
        `- **运行环境**: ${environment.nodeVersion} / ${environment.platform}-${environment.arch} / CI=${environment.ci}`,
        '',
        '## 工况与参数',
        `- **物理/仿真条件**: ${record.conditions || '未填'}`,
        `- **超参/规则配置**: ${record.hyperparameters || '未填'}`,
        `- **量化指标**: ${record.metrics || '未填'}`,
        record.artifactPaths.length ? `- **产物文件**: ${record.artifactPaths.join(', ')}` : '',
        record.artifacts.length
          ? [
            '',
            '## 产物溯源',
            ...record.artifacts.map((artifact) => (
              `- \`${artifact.relativePath}\` | ${artifact.sizeBytes} bytes | SHA256 \`${artifact.sha256}\``
            )),
          ].join('\n')
          : '',
        '',
        '## 复盘结论 / 阴性结果教训',
        record.lessonLearned,
        git?.stagedDiffStat || git?.unstagedDiffStat
          ? `\n## Git Diff 摘要\n\n### Staged\n\`\`\`\n${git.stagedDiffStat || '（无）'}\n\`\`\`\n\n### Unstaged\n\`\`\`\n${git.unstagedDiffStat || '（无）'}\n\`\`\``
          : '',
      ]
        .filter(Boolean)
        .join('\n');

      saveRecord(vaultDir, 'experiments', record, md);
      const sync = syncProjectAfterWrite(cwd, {
        event: {
          type: 'experiment', title: record.title,
          summary: `${record.outcome}/${record.title}`, refId: record.id,
        },
      });
      return { content: [`✅ 已归档实验记录 \`${record.id}\`（类型：${record.outcome}）。\n\n${md}`, sync.warning].filter(Boolean).join('\n\n') };
    },
  });
}
