import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

import * as storage from '../lib/core/storage.js';
import { GLOBAL_DATA_DIR } from '../lib/core/storage.js';
import { createLabQueryTool } from '../lib/tools/lab-query.js';

const STORAGE_MODULE_URL = new URL('../lib/core/storage.js', import.meta.url).href;
const LEGACY_DATA_DIR = path.win32.join('E:\\dsh-research-forge', 'data');
let tempRoot;
let previousDataDir;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rf-hardening-'));
  previousDataDir = process.env.DSH_RESEARCH_FORGE_DATA;
  process.env.DSH_RESEARCH_FORGE_DATA = path.join(tempRoot, 'global-data');
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.DSH_RESEARCH_FORGE_DATA;
  else process.env.DSH_RESEARCH_FORGE_DATA = previousDataDir;
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function makeWorkspace() {
  const cwd = path.join(tempRoot, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  return cwd;
}

function createLink(t, target, linkPath, type) {
  try {
    fs.symlinkSync(target, linkPath, type);
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) {
      t.skip(`当前平台不允许创建 ${type} 链接：${error.code}`);
      return false;
    }
    throw error;
  }
  return true;
}

function writeLockOwner(lockPath, metadata) {
  fs.mkdirSync(lockPath, { recursive: true });
  fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify(metadata), 'utf8');
}

function assertStorageError(fn, code, fileName) {
  assert.throws(fn, (error) => {
    assert.equal(error.name, 'StorageError');
    assert.equal(error.code, code);
    assert.equal(typeof error.message, 'string');
    assert.ok(error.message.length > 0);
    assert.equal(typeof error.path, 'string');
    if (fileName) assert.ok(error.path.includes(fileName), error.path);
    return true;
  });
}

test('saveRecord 和 loadRecord 拒绝非法 ID，且不写出 collection', () => {
  const vaultDir = path.join(tempRoot, 'vault');
  const invalidIds = [
    '', '.', '..', '../escape', '..\\escape', '/absolute', 'C:\\absolute',
    'a/b', 'a\\b', 'a.b', 'a b', 'x'.repeat(129), null, 42,
  ];

  for (const id of invalidIds) {
    assertStorageError(
      () => storage.saveRecord(vaultDir, 'experiments', { id, title: 'unsafe' }),
      'INVALID_RECORD_ID',
    );
    assertStorageError(
      () => storage.loadRecord(vaultDir, 'experiments', id),
      'INVALID_RECORD_ID',
    );
  }

  assert.equal(fs.existsSync(path.join(tempRoot, 'escape.json')), false);
  assert.equal(fs.existsSync(path.join(vaultDir, 'experiments')), false);
});

test('无建链接权限时仍验证 lstat 报告的目标文件 reparse point', (t) => {
  const vaultDir = path.join(tempRoot, 'vault');
  const collectionDir = path.join(vaultDir, 'experiments');
  const targetPath = path.join(collectionDir, 'escape.json');
  fs.mkdirSync(collectionDir, { recursive: true });
  fs.writeFileSync(targetPath, '{"id":"escape"}', 'utf8');
  const originalLstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (candidate, ...args) => {
    const stat = originalLstat(candidate, ...args);
    if (path.resolve(String(candidate)) === targetPath) stat.isSymbolicLink = () => true;
    return stat;
  });

  assertStorageError(() => storage.loadRecord(vaultDir, 'experiments', 'escape'), 'PATH_OUTSIDE_VAULT');
  assertStorageError(() => storage.saveRecord(vaultDir, 'experiments', { id: 'escape' }), 'PATH_OUTSIDE_VAULT');
  assert.equal(fs.readFileSync(targetPath, 'utf8'), '{"id":"escape"}');
});

test('saveRecord 接受 ID 边界并将 JSON/Markdown 限制在 collection 内', () => {
  const vaultDir = path.join(tempRoot, 'vault');
  for (const id of ['A_1-x', 'a'.repeat(128)]) {
    const jsonPath = storage.saveRecord(vaultDir, 'experiments', { id }, '# summary');
    assert.equal(path.dirname(jsonPath), path.join(vaultDir, 'experiments'));
    assert.equal(storage.loadRecord(vaultDir, 'experiments', id).id, id);
    assert.equal(
      fs.readFileSync(path.join(vaultDir, 'experiments', `${id}.md`), 'utf8'),
      '# summary',
    );
  }
});

test('非法 collection 不能成为路径段', () => {
  const vaultDir = path.join(tempRoot, 'vault');
  assertStorageError(
    () => storage.saveRecord(vaultDir, '../outside', { id: 'safe' }),
    'INVALID_COLLECTION',
  );
  assertStorageError(
    () => storage.loadRecord(vaultDir, '../outside', 'safe'),
    'INVALID_COLLECTION',
  );
});

for (const kind of process.platform === 'win32' ? ['junction'] : ['dir', 'file']) {
  test(`saveRecord/loadRecord 拒绝 collection ${kind} 链接越出 vault`, (t) => {
    const vaultDir = path.join(tempRoot, 'vault');
    const outside = path.join(tempRoot, 'outside');
    fs.mkdirSync(path.join(vaultDir, 'experiments'), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'escape.json'), '{"id":"escape"}', 'utf8');
    fs.rmdirSync(path.join(vaultDir, 'experiments'));
    if (!createLink(t, outside, path.join(vaultDir, 'experiments'), kind === 'junction' ? 'junction' : 'dir')) return;

    assertStorageError(() => storage.saveRecord(vaultDir, 'experiments', { id: 'escape' }), 'PATH_OUTSIDE_VAULT');
    assertStorageError(() => storage.loadRecord(vaultDir, 'experiments', 'escape'), 'PATH_OUTSIDE_VAULT');
    assert.deepEqual(fs.readdirSync(outside), ['escape.json']);
  });
}

for (const extension of ['json', 'md']) {
  test(`saveRecord 拒绝目标 .${extension} 文件链接并不修改链接目标`, (t) => {
    const vaultDir = path.join(tempRoot, 'vault');
    const collectionDir = path.join(vaultDir, 'experiments');
    const outside = path.join(tempRoot, `outside.${extension}`);
    fs.mkdirSync(collectionDir, { recursive: true });
    fs.writeFileSync(outside, 'original', 'utf8');
    const targetPath = path.join(collectionDir, `escape.${extension}`);
    if (!createLink(t, outside, targetPath, 'file')) return;

    assertStorageError(
      () => storage.saveRecord(vaultDir, 'experiments', { id: 'escape' }, 'new markdown'),
      'PATH_OUTSIDE_VAULT',
    );
    assert.equal(fs.readFileSync(outside, 'utf8'), 'original');
  });
}

test('loadRecord 拒绝目标 JSON 文件链接', (t) => {
  const vaultDir = path.join(tempRoot, 'vault');
  const collectionDir = path.join(vaultDir, 'experiments');
  const outside = path.join(tempRoot, 'outside.json');
  fs.mkdirSync(collectionDir, { recursive: true });
  fs.writeFileSync(outside, '{"id":"escape"}', 'utf8');
  if (!createLink(t, outside, path.join(collectionDir, 'escape.json'), 'file')) return;

  assertStorageError(() => storage.loadRecord(vaultDir, 'experiments', 'escape'), 'PATH_OUTSIDE_VAULT');
});

test('saveRecord 预检 Markdown 链接，避免 JSON 已写入后才发现越界', (t) => {
  const vaultDir = path.join(tempRoot, 'vault');
  const collectionDir = path.join(vaultDir, 'experiments');
  const outside = path.join(tempRoot, 'outside.md');
  fs.mkdirSync(collectionDir, { recursive: true });
  fs.writeFileSync(outside, 'original', 'utf8');
  if (!createLink(t, outside, path.join(collectionDir, 'escape.md'), 'file')) return;

  assertStorageError(
    () => storage.saveRecord(vaultDir, 'experiments', { id: 'escape' }, 'summary'),
    'PATH_OUTSIDE_VAULT',
  );
  assert.equal(fs.existsSync(path.join(collectionDir, 'escape.json')), false);
});

test('全局目录默认位于用户目录，环境变量优先且旧目录仅条件回退', () => {
  const homeDir = path.join(tempRoot, 'home');
  const defaultDir = path.join(homeDir, '.dsh-research-forge', 'data');
  const stat = (candidate) => {
    if (candidate === LEGACY_DATA_DIR) return { isDirectory: () => true };
    if (candidate === defaultDir) return { isDirectory: () => true };
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };

  assert.equal(
    storage.resolveGlobalDataDir({ env: {}, homeDir, statSync: stat, platform: 'win32' }),
    defaultDir,
  );
  assert.equal(
    storage.resolveGlobalDataDir({
      env: {}, homeDir, statSync: (candidate) => candidate === LEGACY_DATA_DIR ? { isDirectory: () => true } : missingStat(), platform: 'win32',
    }),
    LEGACY_DATA_DIR,
  );
  assert.equal(
    storage.resolveGlobalDataDir({ env: {}, homeDir, statSync: missingStat, platform: 'win32' }),
    defaultDir,
  );
  assert.equal(
    storage.resolveGlobalDataDir({
      env: { DSH_RESEARCH_FORGE_DATA: path.join(tempRoot, 'custom') }, homeDir, statSync: () => assert.fail('显式目录不应探测旧路径'),
    }),
    path.join(tempRoot, 'custom'),
  );
});

function missingStat() {
  throw Object.assign(new Error('missing'), { code: 'ENOENT' });
}

test('resolveGlobalDataDir 的 statSync 仅对 ENOENT 回退，权限错误必须暴露', () => {
  const homeDir = path.join(tempRoot, 'home');
  const denied = () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); };
  assertStorageError(
    () => storage.resolveGlobalDataDir({ env: {}, homeDir, statSync: denied, platform: 'win32' }),
    'STORAGE_READ_FAILED',
    '.dsh-research-forge',
  );
});

test('resolveGlobalDataDir 不把默认路径或旧路径的文件当作数据目录', () => {
  const homeDir = path.join(tempRoot, 'home');
  const defaultDir = path.join(homeDir, '.dsh-research-forge', 'data');
  const fileStat = () => ({ isDirectory: () => false });
  assert.equal(
    storage.resolveGlobalDataDir({ env: {}, homeDir, statSync: fileStat, platform: 'win32' }),
    defaultDir,
  );
  assert.equal(
    storage.resolveGlobalDataDir({ env: {}, homeDir, statSync: (candidate) => candidate === defaultDir ? missingStat() : fileStat(), platform: 'win32' }),
    defaultDir,
  );
});

test('resolveVaultFilePath 容忍目标在 lstat 与 realpath 之间消失', (t) => {
  const vaultDir = path.join(tempRoot, 'vault');
  const targetPath = path.join(vaultDir, 'transient.lock');
  fs.mkdirSync(targetPath, { recursive: true });
  const originalRealpath = fs.realpathSync;
  t.mock.method(fs, 'realpathSync', (candidate, ...args) => {
    if (path.resolve(String(candidate)) === targetPath) {
      throw Object.assign(new Error('target disappeared'), { code: 'ENOENT' });
    }
    return originalRealpath(candidate, ...args);
  });

  assert.equal(storage.resolveVaultFilePath(vaultDir, 'transient.lock'), targetPath);
});

test('resolveVaultDir 确认 cwd 是目录，权限错误不静默回退', (t) => {
  const cwd = path.join(tempRoot, 'cwd-file');
  fs.writeFileSync(cwd, 'not a directory', 'utf8');
  assert.equal(storage.resolveVaultDir(cwd), storage.resolveGlobalDataDir());

  const denied = () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); };
  t.mock.method(fs, 'statSync', denied);
  assertStorageError(() => storage.resolveVaultDir(cwd), 'STORAGE_READ_FAILED', 'cwd-file');
});

test('GLOBAL_DATA_DIR 保留旧命名导入，并在重新解析后同步 live binding', () => {
  const firstDir = path.join(tempRoot, 'compat-first');
  const secondDir = path.join(tempRoot, 'compat-second');
  process.env.DSH_RESEARCH_FORGE_DATA = firstDir;
  assert.equal(storage.resolveGlobalDataDir(), firstDir);
  assert.equal(GLOBAL_DATA_DIR, firstDir);
  assert.equal(storage.GLOBAL_DATA_DIR, firstDir);
  process.env.DSH_RESEARCH_FORGE_DATA = secondDir;
  assert.equal(storage.resolveGlobalDataDir(), secondDir);
  assert.equal(GLOBAL_DATA_DIR, secondDir);
  delete process.env.DSH_RESEARCH_FORGE_DATA;
  const defaultDir = path.join(os.homedir(), '.dsh-research-forge', 'data');
  const expectedDefault = process.platform === 'win32'
    && !fs.existsSync(defaultDir)
    && fs.existsSync(LEGACY_DATA_DIR)
    && fs.statSync(LEGACY_DATA_DIR).isDirectory()
    ? LEGACY_DATA_DIR
    : defaultDir;
  assert.equal(storage.resolveGlobalDataDir(), expectedDefault);
  assert.equal(GLOBAL_DATA_DIR, expectedDefault);
});

test('存储路径在调用时解析，模块加载后修改环境变量仍生效', () => {
  const firstDir = path.join(tempRoot, 'first');
  const secondDir = path.join(tempRoot, 'second');
  process.env.DSH_RESEARCH_FORGE_DATA = firstDir;
  assert.equal(storage.resolveVaultDir(), firstDir);
  storage.setActiveGoalIndex({ sessionId: 'first', goalId: 'goal-1', vaultDir: firstDir });
  assert.equal(fs.existsSync(path.join(firstDir, 'active-goals.json')), true);

  process.env.DSH_RESEARCH_FORGE_DATA = secondDir;
  assert.equal(storage.resolveVaultDir(), secondDir);
  storage.setActiveGoalIndex({ sessionId: 'second', goalId: 'goal-2', vaultDir: secondDir });
  assert.deepEqual(storage.readActiveGoalIndex().bySession.second.goalId, 'goal-2');
  assert.equal(storage.readActiveGoalIndex().bySession.first, undefined);
  assert.equal(fs.existsSync(path.join(secondDir, 'active-goals.json')), true);
});

test('readJsonSafe 仅对 ENOENT 返回 fallback，并暴露解析与读取错误', () => {
  const missing = path.join(tempRoot, 'missing.json');
  const fallback = { missing: true };
  assert.equal(storage.readJsonSafe(missing, fallback), fallback);

  const malformed = path.join(tempRoot, 'malformed.json');
  fs.writeFileSync(malformed, '{not json', 'utf8');
  assertStorageError(() => storage.readJsonSafe(malformed, fallback), 'INVALID_JSON', 'malformed.json');

  const unreadable = path.join(tempRoot, 'directory.json');
  fs.mkdirSync(unreadable);
  assertStorageError(() => storage.readJsonSafe(unreadable, fallback), 'STORAGE_READ_FAILED', 'directory.json');
});

test('listRecords 遇到单条损坏记录抛出含文件名的错误', () => {
  const vaultDir = path.join(tempRoot, 'vault');
  storage.saveRecord(vaultDir, 'experiments', { id: 'good', title: 'valid' });
  fs.writeFileSync(path.join(vaultDir, 'experiments', 'broken.json'), '{', 'utf8');

  assertStorageError(
    () => storage.listRecords(vaultDir, 'experiments'),
    'INVALID_JSON',
    'broken.json',
  );
});

test('listRecords 不静默丢弃合法 JSON 但非记录的内容', () => {
  const vaultDir = path.join(tempRoot, 'vault');
  storage.saveRecord(vaultDir, 'experiments', { id: 'good', title: 'valid' });
  const nullRecordPath = path.join(vaultDir, 'experiments', 'null-record.json');
  fs.writeFileSync(nullRecordPath, 'null', 'utf8');

  assertStorageError(
    () => storage.listRecords(vaultDir, 'experiments'),
    'INVALID_RECORD',
    'null-record.json',
  );

  fs.writeFileSync(nullRecordPath, '{}', 'utf8');
  assertStorageError(
    () => storage.listRecords(vaultDir, 'experiments'),
    'INVALID_RECORD',
    'null-record.json',
  );
});

test('JSON 原子写失败时保留原文件并清理临时文件', (t) => {
  const filePath = path.join(tempRoot, 'record.json');
  fs.writeFileSync(filePath, '{"version":1}', 'utf8');
  t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('simulated rename failure'), { code: 'EIO' });
  });

  assertStorageError(() => storage.writeJsonAtomic(filePath, { version: 2 }), 'STORAGE_WRITE_FAILED', 'record.json');
  assert.equal(fs.readFileSync(filePath, 'utf8'), '{"version":1}');
  assert.deepEqual(fs.readdirSync(tempRoot), ['record.json']);
});

test('Markdown 原子写失败时保留原文件并清理临时文件', (t) => {
  const vaultDir = path.join(tempRoot, 'vault');
  const jsonPath = storage.saveRecord(vaultDir, 'experiments', { id: 'record' }, 'old markdown');
  const markdownPath = path.join(path.dirname(jsonPath), 'record.md');
  const originalRename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (String(destination).endsWith('.md')) {
      throw Object.assign(new Error('simulated markdown rename failure'), { code: 'EIO' });
    }
    return originalRename(source, destination);
  });

  assertStorageError(
    () => storage.saveRecord(vaultDir, 'experiments', { id: 'record', title: 'new' }, 'new markdown'),
    'STORAGE_WRITE_FAILED',
    'record.md',
  );
  assert.equal(fs.readFileSync(markdownPath, 'utf8'), 'old markdown');
  assert.equal(fs.readdirSync(path.dirname(jsonPath)).some((name) => name.endsWith('.tmp')), false);
});

test('Git 项目自动维护 .git/info/exclude，且不修改 .gitignore', () => {
  const cwd = makeWorkspace();
  execFileSync('git', ['init', '--quiet'], { cwd });
  const gitignore = path.join(cwd, '.gitignore');
  fs.writeFileSync(gitignore, 'user-pattern\n', 'utf8');
  const vaultDir = storage.resolveVaultDir(cwd);
  assert.doesNotMatch(
    fs.readFileSync(path.join(cwd, '.git', 'info', 'exclude'), 'utf8'),
    /^\.research-forge\/$/m,
  );

  storage.saveRecord(vaultDir, 'experiments', { id: 'record' });
  storage.saveRecord(vaultDir, 'experiments', { id: 'record-2' });

  const exclude = fs.readFileSync(path.join(cwd, '.git', 'info', 'exclude'), 'utf8');
  assert.equal(exclude.split(/\r?\n/).filter((line) => line === '.research-forge/').length, 1);
  assert.equal(fs.readFileSync(gitignore, 'utf8'), 'user-pattern\n');
});

test('非 Git 目录不创建 Git 排除文件', () => {
  const cwd = makeWorkspace();
  const vaultDir = storage.resolveVaultDir(cwd);
  assert.doesNotThrow(() => storage.saveRecord(vaultDir, 'experiments', { id: 'record' }));
  assert.equal(fs.existsSync(path.join(cwd, '.git')), false);
});

test('research_lab_query 默认仅查项目库，显式 includeGlobal 才查全局库', async () => {
  const cwd = makeWorkspace();
  const projectVault = storage.resolveVaultDir(cwd);
  const globalVault = storage.resolveGlobalDataDir();
  storage.saveRecord(projectVault, 'experiments', { id: 'project-only', title: '项目秘密' });
  storage.saveRecord(globalVault, 'experiments', { id: 'global-only', title: '全局秘密' });
  const tool = createLabQueryTool();
  const exec = { agent: { session: { header: { cwd } } } };

  const defaultResult = await tool.execute({}, exec);
  assert.match(defaultResult.content, /项目秘密/);
  assert.doesNotMatch(defaultResult.content, /全局秘密/);

  const globalResult = await tool.execute({ includeGlobal: true }, exec);
  assert.match(globalResult.content, /项目秘密/);
  assert.match(globalResult.content, /全局秘密/);
});

test('文件锁有限重试、超时报错并在结束后释放', () => {
  const lockPath = path.join(tempRoot, 'active-goals.json.lock');
  fs.mkdirSync(lockPath);
  assertStorageError(
    () => storage.withFileLock(lockPath, () => assert.fail('locked callback must not run'), { timeoutMs: 30, retryMs: 5 }),
    'LOCK_TIMEOUT',
    'active-goals.json.lock',
  );
  fs.rmdirSync(lockPath);

  let ran = false;
  storage.withFileLock(lockPath, () => { ran = true; }, { timeoutMs: 30, retryMs: 5 });
  assert.equal(ran, true);
  assert.equal(fs.existsSync(lockPath), false);
});

test('Windows 已存在锁返回 EPERM 时按锁竞争处理', (t) => {
  const lockPath = path.join(tempRoot, 'active-goals.json.lock');
  fs.mkdirSync(lockPath);
  const originalMkdirSync = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (candidate, ...args) => {
    if (candidate === lockPath) {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    }
    return originalMkdirSync(candidate, ...args);
  });

  assertStorageError(
    () => storage.withFileLock(lockPath, () => assert.fail('locked callback must not run'), { timeoutMs: 20, retryMs: 5 }),
    'LOCK_TIMEOUT',
    'active-goals.json.lock',
  );
  assert.equal(fs.existsSync(lockPath), true);
});

test('EPERM 后锁刚好释放时重新获取锁', (t) => {
  const lockPath = path.join(tempRoot, 'active-goals.json.lock');
  fs.mkdirSync(lockPath);
  const originalMkdirSync = fs.mkdirSync;
  let mkdirAttempts = 0;
  t.mock.method(fs, 'mkdirSync', (candidate, ...args) => {
    if (candidate === lockPath && ++mkdirAttempts === 1) {
      fs.rmdirSync(lockPath);
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    }
    return originalMkdirSync(candidate, ...args);
  });

  let ran = false;
  storage.withFileLock(lockPath, () => { ran = true; }, { timeoutMs: 20, retryMs: 5 });
  assert.equal(ran, true);
  assert.equal(mkdirAttempts, 2);
  assert.equal(fs.existsSync(lockPath), false);
});

test('EPERM 但锁路径不存在时仍报告存储失败', (t) => {
  const lockPath = path.join(tempRoot, 'active-goals.json.lock');
  const originalMkdirSync = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (candidate, ...args) => {
    if (candidate === lockPath) {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    }
    return originalMkdirSync(candidate, ...args);
  });

  assertStorageError(
    () => storage.withFileLock(lockPath, () => assert.fail('locked callback must not run'), { timeoutMs: 20, retryMs: 5 }),
    'STORAGE_LOCK_FAILED',
    'active-goals.json.lock',
  );
});

test('EPERM 后无法确认锁状态时报告存储失败且不删除锁', (t) => {
  const lockPath = path.join(tempRoot, 'active-goals.json.lock');
  fs.mkdirSync(lockPath);
  const originalMkdirSync = fs.mkdirSync;
  const originalLstatSync = fs.lstatSync;
  t.mock.method(fs, 'mkdirSync', (candidate, ...args) => {
    if (candidate === lockPath) {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    }
    return originalMkdirSync(candidate, ...args);
  });
  t.mock.method(fs, 'lstatSync', (candidate, ...args) => {
    if (candidate === lockPath) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return originalLstatSync(candidate, ...args);
  });

  assertStorageError(
    () => storage.withFileLock(lockPath, () => assert.fail('locked callback must not run'), { timeoutMs: 20, retryMs: 5 }),
    'STORAGE_LOCK_FAILED',
    'active-goals.json.lock',
  );
  assert.equal(fs.existsSync(lockPath), true);
});

test('文件锁记录可识别的所有者与进程标识', () => {
  const lockPath = path.join(tempRoot, 'active-goals.json.lock');
  storage.withFileLock(lockPath, () => {
    const owner = JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8'));
    assert.equal(owner.pid, process.pid);
    assert.equal(owner.hostname, os.hostname());
    assert.equal(typeof owner.owner, 'string');
    assert.ok(owner.owner.length > 0);
    assert.ok(Number.isFinite(Date.parse(owner.createdAt)));
    assert.equal(typeof owner.token, 'string');
    assert.ok(Number.isFinite(Date.parse(owner.processStartedAt)));
  });
});

test('无法在本机确认持有进程状态时不得回收锁', () => {
  const lockPath = path.join(tempRoot, 'active-goals.json.lock');
  writeLockOwner(lockPath, {
    pid: 999999,
    hostname: 'another-host',
    owner: 'remote',
    createdAt: new Date().toISOString(),
    token: 'remote-owner',
  });
  assertStorageError(
    () => storage.withFileLock(lockPath, () => assert.fail('locked callback must not run'), { timeoutMs: 20, retryMs: 5 }),
    'LOCK_TIMEOUT',
  );
  assert.equal(fs.existsSync(lockPath), true);
});

test('损坏的锁元数据无法确认持有者时超时且不回收', () => {
  const lockPath = path.join(tempRoot, 'active-goals.json.lock');
  fs.mkdirSync(lockPath);
  fs.writeFileSync(path.join(lockPath, 'owner.json'), '{broken', 'utf8');
  assertStorageError(
    () => storage.withFileLock(lockPath, () => assert.fail('locked callback must not run'), { timeoutMs: 20, retryMs: 5 }),
    'LOCK_TIMEOUT',
  );
  assert.equal(fs.existsSync(lockPath), true);
});

test('活跃进程持有的锁超时后不得回收，并给出处理提示', () => {
  const lockPath = path.join(tempRoot, 'active-goals.json.lock');
  writeLockOwner(lockPath, {
    pid: process.pid,
    hostname: os.hostname(),
    owner: os.userInfo().username,
    createdAt: new Date().toISOString(),
    token: 'live-owner',
  });

  assert.throws(
    () => storage.withFileLock(lockPath, () => assert.fail('locked callback must not run'), { timeoutMs: 30, retryMs: 5 }),
    (error) => {
      assert.equal(error.code, 'LOCK_TIMEOUT');
      assert.match(error.message, new RegExp(String(process.pid)));
      assert.match(error.message, /(等待|确认|终止|owner\.json)/u);
      return true;
    },
  );
  assert.equal(fs.existsSync(lockPath), true);
});

test('模拟崩溃遗留的锁在超时后确认进程死亡并自动回收', () => {
  const lockPath = path.join(tempRoot, 'active-goals.json.lock');
  const childSource = `
    import { withFileLock } from ${JSON.stringify(STORAGE_MODULE_URL)};
    withFileLock(process.argv[1], () => process.exit(17));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', childSource, lockPath]);
  assert.equal(child.status, 17, child.stderr?.toString());
  assert.equal(fs.existsSync(lockPath), true);
  assert.throws(() => process.kill(child.pid, 0), (error) => error.code === 'ESRCH');

  let ran = false;
  storage.withFileLock(lockPath, () => { ran = true; }, { timeoutMs: 30, retryMs: 5 });
  assert.equal(ran, true);
  assert.equal(fs.existsSync(lockPath), false);
});

test('active-goals 索引等待锁 30 秒，短临界区仍等待 5 秒', (t) => {
  const activeLockPath = path.join(storage.resolveGlobalDataDir(), 'active-goals.json.lock');
  const shortLockPath = path.join(tempRoot, 'short.lock');
  const liveOwner = { pid: process.pid, hostname: os.hostname(), token: 'live-owner' };
  writeLockOwner(activeLockPath, liveOwner);
  writeLockOwner(shortLockPath, liveOwner);

  let virtualElapsedMs = 0;
  t.mock.method(Date, 'now', () => virtualElapsedMs);
  t.mock.method(Atomics, 'wait', (_array, _index, _value, timeoutMs) => {
    virtualElapsedMs += timeoutMs;
    return 'timed-out';
  });

  for (const operation of [
    () => storage.setActiveGoalIndex({ sessionId: 'session', goalId: 'goal' }),
    () => storage.clearActiveGoalIndex({ sessionId: 'session' }),
  ]) {
    virtualElapsedMs = 0;
    assertStorageError(operation, 'LOCK_TIMEOUT', 'active-goals.json.lock');
    assert.equal(virtualElapsedMs, 30000, 'active-goals RMW 应使用独立的 30 秒锁等待预算');
  }

  virtualElapsedMs = 0;
  assertStorageError(
    () => storage.withFileLock(shortLockPath, () => assert.fail('locked callback must not run')),
    'LOCK_TIMEOUT',
    'short.lock',
  );
  assert.equal(virtualElapsedMs, 5000, '普通短临界区必须保留 5 秒默认锁等待预算');
});

test('并发子进程更新 active-goals 不丢数据', { timeout: 20000 }, async () => {
  const workers = 8;
  const updatesPerWorker = 12;
  const childSource = `
    import { setActiveGoalIndex } from ${JSON.stringify(STORAGE_MODULE_URL)};
    const worker = process.argv[1];
    for (let i = 0; i < ${updatesPerWorker}; i++) {
      setActiveGoalIndex({ sessionId: worker + '-' + i, goalId: 'goal-' + worker + '-' + i, vaultDir: process.env.DSH_RESEARCH_FORGE_DATA });
    }
  `;
  await Promise.all(Array.from({ length: workers }, (_, worker) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childSource, String(worker)], {
      env: { ...process.env, DSH_RESEARCH_FORGE_DATA: storage.resolveGlobalDataDir() },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`child ${worker} exited ${code}: ${stderr}`)));
  })));

  const index = storage.readActiveGoalIndex();
  assert.equal(Object.keys(index.bySession).length, workers * updatesPerWorker);
  for (let worker = 0; worker < workers; worker++) {
    for (let i = 0; i < updatesPerWorker; i++) {
      assert.equal(index.bySession[`${worker}-${i}`].goalId, `goal-${worker}-${i}`);
    }
  }
});
