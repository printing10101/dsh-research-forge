import { execFileSync } from 'node:child_process';

/**
 * 安全采集目标目录的 Git 状态快照（非 Git 仓库或无 git 命令时静默返回 null）。
 * @param {string} cwd
 * @returns {{ commit: string, branch: string, dirty: boolean, diffStat: string } | null}
 */
export function captureGitSnapshot(cwd) {
  if (!cwd) return null;
  const run = (args) => {
    try {
      return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      return null;
    }
  };

  const commit = run(['rev-parse', '--short', 'HEAD']);
  if (!commit) return null;
  const branch = run(['rev-parse', '--abbrev-ref', 'HEAD']) ?? 'detached';
  const status = run(['status', '--porcelain']) ?? '';
  const diffStat = run(['diff', '--stat']) ?? '';

  return {
    commit,
    branch,
    dirty: status.length > 0,
    diffStat: diffStat.slice(0, 1200),
  };
}
