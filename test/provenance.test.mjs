import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as gitProbe from '../lib/core/git-probe.js';
import { createLabLogTool } from '../lib/tools/lab-log.js';
import { listRecords, resolveVaultDir } from '../lib/core/storage.js';

const { captureGitSnapshot } = gitProbe;

let tempRoot;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rf-provenance-'));
});

afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initRepository(cwd) {
  fs.mkdirSync(cwd, { recursive: true });
  git(cwd, 'init', '--quiet');
  git(cwd, 'config', 'user.email', 'provenance@example.invalid');
  git(cwd, 'config', 'user.name', 'Provenance Test');
  git(cwd, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'base\n', 'utf8');
  git(cwd, 'add', 'tracked.txt');
  git(cwd, 'commit', '--quiet', '-m', 'base');
}

test('captureGitSnapshot 返回完整与短 HEAD SHA，并区分 staged、unstaged、untracked', () => {
  const cwd = path.join(tempRoot, 'repo');
  initRepository(cwd);
  const headSha = git(cwd, 'rev-parse', 'HEAD');
  const shortSha = git(cwd, 'rev-parse', '--short', 'HEAD');
  const branch = git(cwd, 'branch', '--show-current');

  fs.writeFileSync(path.join(cwd, 'staged.txt'), 'staged\n', 'utf8');
  git(cwd, 'add', 'staged.txt');
  fs.appendFileSync(path.join(cwd, 'tracked.txt'), 'unstaged\n', 'utf8');
  fs.writeFileSync(path.join(cwd, 'untracked.txt'), 'untracked\n', 'utf8');

  const snapshot = captureGitSnapshot(cwd);

  assert.equal(snapshot.headSha, headSha);
  assert.match(snapshot.headSha, /^[0-9a-f]{40}$/);
  assert.equal(snapshot.shortSha, shortSha);
  assert.equal(snapshot.commit, headSha);
  assert.equal(snapshot.branch, branch);
  assert.equal(snapshot.dirty, true);
  assert.match(snapshot.stagedDiffStat, /staged\.txt/);
  assert.match(snapshot.unstagedDiffStat, /tracked\.txt/);
  assert.deepEqual(snapshot.untrackedFiles, ['untracked.txt']);
  assert.equal(snapshot.stagedFileCount, 1);
  assert.equal(snapshot.unstagedFileCount, 1);
  assert.equal(snapshot.untrackedFileCount, 1);
});

test('captureGitSnapshot 不执行 core.fsmonitor hook', () => {
  const cwd = path.join(tempRoot, 'repo');
  initRepository(cwd);
  const marker = path.join(tempRoot, 'fsmonitor-ran');
  const hook = path.join(cwd, 'fsmonitor-hook.cjs');
  fs.writeFileSync(hook, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
  git(cwd, 'config', 'core.fsmonitor', process.execPath.replaceAll('\\', '/') + ' ' + hook.replaceAll('\\', '/'));

  const snapshot = captureGitSnapshot(cwd);

  assert.ok(snapshot);
  assert.equal(fs.existsSync(marker), false);
});

test('captureEnvironmentSnapshot 仅记录运行时环境且不泄露用户名或绝对路径', () => {
  assert.equal(typeof gitProbe.captureEnvironmentSnapshot, 'function');
  const snapshot = gitProbe.captureEnvironmentSnapshot({
    env: { CI: 'true' },
    nodeVersion: 'v24.22.1',
    platform: 'win32',
    arch: 'x64',
    now: () => new Date('2026-11-27T12:00:00.000Z'),
  });

  assert.deepEqual(snapshot, {
    nodeVersion: 'v24.22.1',
    platform: 'win32',
    arch: 'x64',
    ci: true,
    recordedAt: '2026-11-27T12:00:00.000Z',
  });
  assert.doesNotMatch(JSON.stringify(snapshot), /[A-Za-z]:\\|\\Users\\|username|homedir/i);
});

test('snapshotArtifacts 接受相对与项目内绝对路径并返回流式 SHA256', async () => {
  assert.equal(typeof gitProbe.snapshotArtifacts, 'function');
  const cwd = path.join(tempRoot, 'project');
  const artifactDir = path.join(cwd, 'artifacts');
  fs.mkdirSync(artifactDir, { recursive: true });
  const bytes = Buffer.from([0, 1, 2, 3, 255, 10, 13]);
  fs.writeFileSync(path.join(artifactDir, 'result.bin'), bytes);
  const absolutePath = path.join(artifactDir, 'result.bin');

  const snapshots = await gitProbe.snapshotArtifacts(cwd, ['artifacts/result.bin', absolutePath]);

  assert.deepEqual(snapshots, [
    {
      relativePath: 'artifacts/result.bin',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      sizeBytes: bytes.length,
    },
    {
      relativePath: 'artifacts/result.bin',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      sizeBytes: bytes.length,
    },
  ]);
});

test('snapshotArtifacts 对缺失产物抛出 ARTIFACT_NOT_FOUND', async () => {
  assert.equal(typeof gitProbe.snapshotArtifacts, 'function');
  const cwd = path.join(tempRoot, 'project');
  fs.mkdirSync(cwd, { recursive: true });

  await assert.rejects(
    gitProbe.snapshotArtifacts(cwd, ['artifacts/missing.bin']),
    (error) => error.name === 'ArtifactError' && error.code === 'ARTIFACT_NOT_FOUND',
  );
});

test('snapshotArtifacts 对目录抛出 ARTIFACT_NOT_FILE', async () => {
  assert.equal(typeof gitProbe.snapshotArtifacts, 'function');
  const cwd = path.join(tempRoot, 'project');
  fs.mkdirSync(path.join(cwd, 'artifacts'), { recursive: true });

  await assert.rejects(
    gitProbe.snapshotArtifacts(cwd, ['artifacts']),
    (error) => error.name === 'ArtifactError' && error.code === 'ARTIFACT_NOT_FILE',
  );
});

test('snapshotArtifacts 拒绝项目外绝对路径', async () => {
  assert.equal(typeof gitProbe.snapshotArtifacts, 'function');
  const cwd = path.join(tempRoot, 'project');
  const outside = path.join(tempRoot, 'outside.bin');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(outside, 'outside', 'utf8');

  await assert.rejects(
    gitProbe.snapshotArtifacts(cwd, [outside]),
    (error) => error.name === 'ArtifactError' && error.code === 'ARTIFACT_OUTSIDE_PROJECT',
  );
});

for (const linkKind of process.platform === 'win32' ? ['file', 'junction'] : ['file', 'dir']) {
  test(`snapshotArtifacts 拒绝越界 ${linkKind} 链接`, async (t) => {
    assert.equal(typeof gitProbe.snapshotArtifacts, 'function');
    const cwd = path.join(tempRoot, 'project');
    const outsideDir = path.join(tempRoot, 'outside');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.bin'), 'outside', 'utf8');

    const linkPath = path.join(cwd, 'linked-artifact');
    try {
      fs.symlinkSync(
        linkKind === 'file' ? path.join(outsideDir, 'secret.bin') : outsideDir,
        linkPath,
        linkKind,
      );
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) {
        t.skip(`当前平台不允许创建 ${linkKind} 链接：${error.code}`);
        return;
      }
      throw error;
    }

    const inputPath = linkKind === 'file' ? 'linked-artifact' : 'linked-artifact/secret.bin';
    await assert.rejects(
      gitProbe.snapshotArtifacts(cwd, [inputPath]),
      (error) => error.name === 'ArtifactError' && error.code === 'ARTIFACT_OUTSIDE_PROJECT',
    );
  });
}

test('captureGitSnapshot 在非 Git 目录返回 null', () => {
  const cwd = path.join(tempRoot, 'not-a-repo');
  fs.mkdirSync(cwd, { recursive: true });
  assert.equal(captureGitSnapshot(cwd), null);
});

test('captureGitSnapshot 在找不到 git 命令时返回 null', () => {
  const cwd = path.join(tempRoot, 'not-a-repo');
  fs.mkdirSync(cwd, { recursive: true });
  const previousPath = process.env.PATH;
  process.env.PATH = path.join(tempRoot, 'empty-bin');
  try {
    assert.equal(captureGitSnapshot(cwd), null);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});

test('research_lab_log 持久化 Git、环境与产物哈希且不再记录绝对 cwd', async () => {
  const cwd = path.join(tempRoot, 'repo');
  initRepository(cwd);
  const headSha = git(cwd, 'rev-parse', 'HEAD');
  const artifactPath = './artifacts/result.bin';
  fs.mkdirSync(path.join(cwd, 'artifacts'), { recursive: true });
  const bytes = Buffer.from('experiment artifact');
  fs.writeFileSync(path.join(cwd, 'artifacts', 'result.bin'), bytes);

  const result = await createLabLogTool().execute({
    title: '溯源集成测试',
    outcome: 'success',
    artifactPaths: [artifactPath],
    lessonLearned: '验证结构化溯源字段。',
  }, { agent: { session: { header: { cwd } } } });

  const records = listRecords(resolveVaultDir(cwd), 'experiments');
  assert.equal(records.length, 1);
  const record = records[0];
  assert.equal(record.git.headSha, headSha);
  assert.equal(record.git.shortSha, git(cwd, 'rev-parse', '--short', 'HEAD'));
  assert.equal(record.environment.nodeVersion, process.version);
  assert.equal(record.environment.platform, process.platform);
  assert.equal(record.environment.arch, process.arch);
  assert.equal(typeof record.environment.ci, 'boolean');
  assert.ok(Number.isFinite(Date.parse(record.environment.recordedAt)));
  assert.deepEqual(record.artifactPaths, ['artifacts/result.bin']);
  assert.deepEqual(record.artifacts, [{
    relativePath: 'artifacts/result.bin',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    sizeBytes: bytes.length,
  }]);
  assert.equal(Object.hasOwn(record, 'cwd'), false);
  assert.equal(record.projectRoot, path.basename(cwd));
  assert.equal(result.content.includes(cwd), false);
  assert.match(result.content, /SHA256/);
  assert.match(result.content, new RegExp(record.artifacts[0].sha256));
});

test('research_lab_log 将缺失产物错误转为可读 content 且不写入记录', async () => {
  const cwd = path.join(tempRoot, 'project');
  fs.mkdirSync(cwd, { recursive: true });

  const result = await createLabLogTool().execute({
    title: '缺失产物',
    outcome: 'negative',
    artifactPaths: ['artifacts/missing.bin'],
    lessonLearned: '不应写入。',
  }, { agent: { session: { header: { cwd } } } });

  assert.match(result.content, /ARTIFACT_NOT_FOUND/);
  assert.match(result.content, /产物不存在/);
  assert.deepEqual(listRecords(resolveVaultDir(cwd), 'experiments'), []);
});

test('research_lab_log 将越界产物错误转为可读 content 且不写入记录', async () => {
  const cwd = path.join(tempRoot, 'project');
  const outside = path.join(tempRoot, 'outside.bin');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(outside, 'outside', 'utf8');

  const result = await createLabLogTool().execute({
    title: '越界产物',
    outcome: 'negative',
    artifactPaths: [outside],
    lessonLearned: '不应写入。',
  }, { agent: { session: { header: { cwd } } } });

  assert.match(result.content, /ARTIFACT_OUTSIDE_PROJECT/);
  assert.match(result.content, /越出项目根目录/);
  assert.deepEqual(listRecords(resolveVaultDir(cwd), 'experiments'), []);
});
