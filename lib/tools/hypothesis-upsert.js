import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd } from '../core/context.js';
import { loadRecord, makeId, saveRecord } from '../core/storage.js';
import { resolveProjectVaultDir } from '../core/project-store.js';
import { syncProjectAfterWrite } from '../core/project-engine.js';
import { validateHypothesisUpsertInput } from '../core/input-validation.js';
import { assertToolArgs } from './validation.js';

export function createHypothesisUpsertTool() {
  return defineTool({
    name: 'research_hypothesis_upsert',
    description: [
      '创建或更新【研究假设演化节点】，追踪一个科研假设从提出(proposed) → 验证中(testing) → 证实(supported) / 证伪(refuted) / 转向(pivoted) 的完整演化历史，',
      '并绑定支撑/反驳它的论文审计 ID 与本地实验 ID。',
    ].join(''),
    parameters: {
      hypothesisId: {
        type: 'string',
        description: '已有假设 ID（传入则追加演化记录并更新状态；留空则新建假设节点）。',
      },
      title: {
        type: 'string',
        required: true,
        description: '假设核心陈述。',
      },
      domain: {
        type: 'string',
        description: '领域：mechanical-vibration | ndt-ai | digital-life | interdisciplinary。',
      },
      status: {
        type: 'string',
        description: '状态：proposed | testing | supported | refuted | pivoted，默认 proposed。',
      },
      evidenceNote: {
        type: 'string',
        description: '本次新增的支撑/反驳证据或假设修正说明。',
      },
      linkedAuditIds: {
        type: 'array',
        items: { type: 'string' },
        description: '关联的论文审计 ID 列表。',
      },
      linkedExperimentIds: {
        type: 'array',
        items: { type: 'string' },
        description: '关联的本地实验/阴性结果 ID 列表。',
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      assertToolArgs(() => validateHypothesisUpsertInput(args));
      const cwd = currentCwd(exec);
      const vaultDir = resolveProjectVaultDir(cwd);
      const now = new Date().toISOString();

      let rec = args.hypothesisId ? loadRecord(vaultDir, 'hypotheses', args.hypothesisId) : null;
      if (!rec) {
        rec = {
          id: args.hypothesisId || makeId('hyp'),
          title: String(args.title || '').trim(),
          domain: String(args.domain || 'interdisciplinary').trim(),
          status: String(args.status || 'proposed').trim(),
          linkedAuditIds: [],
          linkedExperimentIds: [],
          history: [],
          createdAt: now,
          updatedAt: now,
        };
      } else {
        if (args.title) rec.title = String(args.title).trim();
        if (args.domain) rec.domain = String(args.domain).trim();
        if (args.status) rec.status = String(args.status).trim();
        rec.updatedAt = now;
      }

      const mergeUnique = (arr, extra) => Array.from(new Set([...(arr || []), ...(Array.isArray(extra) ? extra.map(String) : [])]));
      rec.linkedAuditIds = mergeUnique(rec.linkedAuditIds, args.linkedAuditIds);
      rec.linkedExperimentIds = mergeUnique(rec.linkedExperimentIds, args.linkedExperimentIds);

      if (args.evidenceNote) {
        rec.history.push({
          timestamp: now,
          status: rec.status,
          note: String(args.evidenceNote).trim(),
        });
      }

      const md = [
        `# 研究假设演化档案：${rec.title}`,
        '',
        `- **ID**: \`${rec.id}\``,
        `- **当前状态**: \`${rec.status}\``,
        `- **领域**: \`${rec.domain}\``,
        `- **关联论文审计**: ${rec.linkedAuditIds.join(', ') || '无'}`,
        `- **关联实验记录**: ${rec.linkedExperimentIds.join(', ') || '无'}`,
        '',
        '## 演化轨迹',
        ...(rec.history.length
          ? rec.history.map((h) => `- [${h.timestamp}] (\`${h.status}\`) ${h.note}`)
          : ['- 初始提出，待实验与文献验证。']),
      ].join('\n');

      saveRecord(vaultDir, 'hypotheses', rec, md);
      const sync = syncProjectAfterWrite(cwd, {
        event: {
          type: 'hypothesis', title: rec.title,
          summary: `${rec.status}/${rec.title}`, refId: rec.id,
        },
      });
      return { content: [`✅ 已保存研究假设节点 \`${rec.id}\`。\n\n${md}`, sync.warning].filter(Boolean).join('\n\n') };
    },
  });
}
