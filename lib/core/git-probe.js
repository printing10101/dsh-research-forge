import { execFileSync } from 'node:child_process';

export { captureEnvironmentSnapshot, snapshotArtifacts } from './provenance.js';

/**
 * 安全采集目标目录的 Git 状态快照（非 Git 仓库或无 git 命令时静默返回 null）。
 * 所有 Git 调用禁用外部 diff 与 textconv，避免执行仓库配置中的任意命令。
 * @param {string} cwd
 * @returns {{
 *   headSha: string,
 *   shortSha: string,
 *   commit: string,
 *   branch: string,
 *   dirty: boolean,
 *   stagedDiffStat: string,
 *   unstagedDiffStat: string,
 *   untrackedFiles: string[],
 *   stagedFileCount: number,
 *   unstagedFileCount: number,
 *   untrackedFileCount: number,
 *   diffStat: string
 * } | null}
 */
export function captureGitSnapshot(cwd) {
  if (!cwd) return null;
  const run = (args) => {
    try {
      return execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      });
    } catch {
      return null;
    }
  };
  const runText = (args) => run(args)?.trim() ?? null;
  const runLines = (args) => {
    const output = run(args);
    return output === null ? null : output.split('\0').filter(Boolean);
  };

  const headSha = runText(['rev-parse', '--verify', 'HEAD']);
  if (!headSha) return null;
  const shortSha = runText(['rev-parse', '--short', 'HEAD']) ?? headSha.slice(0, 7);
  const branch = runText(['rev-parse', '--abbrev-ref', 'HEAD']) ?? 'detached';
  const status = runText(['status', '--porcelain']) ?? '';
  const stagedDiffStat = runText(['diff', '--no-ext-diff', '--no-textconv', '--cached', '--stat']) ?? '';
  const unstagedDiffStat = runText(['diff', '--no-ext-diff', '--no-textconv', '--stat']) ?? '';
  const stagedFiles = runLines(['diff', '--no-ext-diff', '--no-textconv', '--cached', '--name-only', '-z']) ?? [];
  const unstagedFiles = runLines(['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z']) ?? [];
  const untrackedFiles = runLines(['ls-files', '--others', '--exclude-standard', '-z']) ?? [];

  return {
    headSha,
    shortSha,
    commit: headSha,
    branch,
    dirty: status.length > 0,
    stagedDiffStat: stagedDiffStat.slice(0, 1200),
    unstagedDiffStat: unstagedDiffStat.slice(0, 1200),
    untrackedFiles,
    stagedFileCount: stagedFiles.length,
    unstagedFileCount: unstagedFiles.length,
    untrackedFileCount: untrackedFiles.length,
    diffStat: unstagedDiffStat.slice(0, 1200),
  };
}
