import { defineTool } from '@deepseek-ai/dsh-tools';
import { OUTPUT } from '../core/output.js';
import { currentCwd } from '../core/context.js';
import { listRecords, resolveGlobalDataDir } from '../core/storage.js';
import { resolveProjectVaultDir } from '../core/project-store.js';
import { validateLabQueryInput } from '../core/input-validation.js';
import { assertToolArgs } from './validation.js';

const COLLECTIONS = ['experiments', 'audits', 'hypotheses', 'analogies', 'goals'];

export function createLabQueryTool() {
  return defineTool({
    name: 'research_lab_query',
    description: [
      '检索本地科研活体记忆库（支持跨实验记录、私有失败/阴性结果库、论文防灌水审计卡片、假设演化树、跨学科类比与持久化目标）。',
      '在开始新实验、写论文或遇到反常结果时，优先调用本工具避免重复踩坑并关联历史发现。',
    ].join(''),
    parameters: {
      collection: {
        type: 'string',
        description: '检索范围：all | experiments | audits | hypotheses | analogies | goals，默认 all。',
      },
      query: {
        type: 'string',
        description: '关键词过滤（大小写不敏感，匹配标题、工况、参数、结论、硬伤等全部字段）。',
      },
      domain: {
        type: 'string',
        description: '按领域过滤：mechanical-vibration | ndt-ai | digital-life | interdisciplinary。',
      },
      outcome: {
        type: 'string',
        description: '仅针对 experiments 有效：success | negative | inconclusive | emergent（查失败库传 negative）。',
      },
      limit: {
        type: 'integer',
        description: '最多返回条数，默认 15，最大 50。',
      },
      includeGlobal: {
        type: 'boolean',
        description: '仅显式传 true 时额外扫描全局科研库；默认只查当前项目库。',
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      assertToolArgs(() => validateLabQueryInput(args));
      const cwd = currentCwd(exec);
      const vaultDir = resolveProjectVaultDir(cwd);
      const targetCollections =
        args.collection && args.collection !== 'all' && COLLECTIONS.includes(args.collection)
          ? [args.collection]
          : COLLECTIONS;

      const kw = String(args.query || '').trim().toLowerCase();
      const domainFilter = String(args.domain || '').trim().toLowerCase();
      const outcomeFilter = String(args.outcome || '').trim().toLowerCase();
      const limit = Math.max(1, Math.min(50, Number(args.limit) || 15));

      const seen = new Set();
      const hits = [];
      const globalDataDir = resolveGlobalDataDir();
      const dirsToScan = args.includeGlobal === true && vaultDir !== globalDataDir
        ? [vaultDir, globalDataDir]
        : [vaultDir];

      for (const dir of dirsToScan) {
        for (const col of targetCollections) {
          for (const rec of listRecords(dir, col)) {
            if (!rec?.id || seen.has(rec.id)) continue;
            if (domainFilter && String(rec.domain || '').toLowerCase() !== domainFilter) continue;
            if (outcomeFilter && col === 'experiments' && String(rec.outcome || '').toLowerCase() !== outcomeFilter) continue;
            if (kw && !JSON.stringify(rec).toLowerCase().includes(kw)) continue;
            seen.add(rec.id);
            hits.push({ col, rec });
          }
        }
      }

      if (!hits.length) {
        return { content: `在本地科研记忆库（\`${vaultDir}\`）中未找到匹配记录。` };
      }

      const lines = [`共命中 ${hits.length} 条科研记忆（展示前 ${Math.min(limit, hits.length)} 条）：`, ''];
      for (const { col, rec } of hits.slice(0, limit)) {
        const tag = `[${col}${rec.domain ? `/${rec.domain}` : ''}${rec.outcome ? `/${rec.outcome}` : ''}${rec.status ? `/${rec.status}` : ''}]`;
        const title = rec.title || rec.statement || rec.problemStatement || rec.id;
        const snippet =
          rec.lessonLearned ||
          rec.verdict ||
          rec.summary ||
          rec.mathAbstraction ||
          rec.objective ||
          '';
        lines.push(`- \`${rec.id}\` ${tag} **${title}**`);
        if (snippet) lines.push(`  摘要：${String(snippet).slice(0, 220)}`);
      }
      return { content: lines.join('\n') };
    },
  });
}
