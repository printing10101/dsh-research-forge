import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { normalizePath } from './context.js';
import { GoalError, GOAL_ERROR_CODES } from './goal-errors.js';
import { RECORD_ID_PATTERN, redactPath } from './validation.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 插件根目录 */
export const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');

const COLLECTIONS = new Set(['goals', 'audits', 'leakage_scans', 'experiments', 'hypotheses', 'analogies']);
const LEGACY_DATA_DIR = path.win32.join('E:\\dsh-research-forge', 'data');

/** 存储层可预期错误，code 可供调用方稳定识别。 */
export class StorageError extends Error {
  constructor(code, message, filePath, cause) {
    super(redactPath(message), cause === undefined ? undefined : { cause });
    this.name = 'StorageError';
    this.code = code;
    this.path = redactPath(filePath);
  }
}

/**
 * 解析全局数据目录。每次调用重新读取环境变量，避免测试或会话切换后仍写旧位置。
 * 仅为兼容旧数据：默认目录不存在且旧 E: 目录存在时回退。
 */
export function resolveGlobalDataDir({
  env = process.env,
  homeDir = os.homedir(),
  statSync = fs.statSync,
  platform = process.platform,
} = {}) {
  const configured = typeof env.DSH_RESEARCH_FORGE_DATA === 'string'
    ? env.DSH_RESEARCH_FORGE_DATA.trim()
    : '';
  if (configured) {
    GLOBAL_DATA_DIR = path.resolve(configured);
    return GLOBAL_DATA_DIR;
  }

  const defaultDir = path.join(homeDir, '.dsh-research-forge', 'data');
  if (platform === 'win32'
    && !isDirectory(defaultDir, statSync)
    && isDirectory(LEGACY_DATA_DIR, statSync)) {
    GLOBAL_DATA_DIR = LEGACY_DATA_DIR;
    return GLOBAL_DATA_DIR;
  }
  GLOBAL_DATA_DIR = defaultDir;
  return GLOBAL_DATA_DIR;
}

function isDirectory(candidate, statSync = fs.statSync) {
  try {
    return statSync(candidate).isDirectory();
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw new StorageError(
      'STORAGE_READ_FAILED',
      `无法检查数据目录：${redactPath(candidate)}（${redactPath(error.message)}）`,
      candidate,
      error,
    );
  }
}

/**
 * @deprecated 仅为兼容旧 import 保留；需要跟随环境变量变化请调用 resolveGlobalDataDir()。
 * 使用 live binding，调用解析函数后会同步更新；ESM 命名导出本身不能定义为 getter。
 */
export let GLOBAL_DATA_DIR;
GLOBAL_DATA_DIR = resolveGlobalDataDir();

function findGitDirectory(startDir) {
  let current = path.resolve(startDir);
  while (true) {
    const dotGit = path.join(current, '.git');
    let stat;
    try {
      stat = fs.statSync(dotGit);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new StorageError('STORAGE_READ_FAILED', `无法检查 Git 目录：${redactPath(dotGit)}`, dotGit, error);
      }
    }

    if (stat?.isDirectory()) return dotGit;
    if (stat?.isFile()) {
      let gitDir;
      try {
        const match = fs.readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/im);
        if (match) gitDir = path.resolve(path.dirname(dotGit), match[1]);
      } catch (error) {
        throw new StorageError('STORAGE_READ_FAILED', `无法读取 Git 目录文件：${redactPath(dotGit)}`, dotGit, error);
      }
      return gitDir;
    }

    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** 在 Git 项目中维护本地排除规则，绝不修改用户 .gitignore。 */
function ensureProjectExclude(cwd) {
  let gitDir = findGitDirectory(cwd);
  if (!gitDir) return;

  // worktree 的 info/exclude 位于 common git directory。
  const commonDirFile = path.join(gitDir, 'commondir');
  if (fs.existsSync(commonDirFile)) {
    try {
      gitDir = path.resolve(gitDir, fs.readFileSync(commonDirFile, 'utf8').trim());
    } catch (error) {
      throw new StorageError('STORAGE_READ_FAILED', `无法读取 Git common 目录：${redactPath(commonDirFile)}`, commonDirFile, error);
    }
  }

  const excludePath = path.join(gitDir, 'info', 'exclude');
  let content = '';
  try {
    content = fs.readFileSync(excludePath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new StorageError('STORAGE_READ_FAILED', `无法读取 Git 排除文件：${redactPath(excludePath)}`, excludePath, error);
    }
  }

  if (content.split(/\r?\n/).includes('.research-forge/')) return;
  try {
    ensureDir(path.dirname(excludePath));
    const separator = content && !content.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(excludePath, `${separator}.research-forge/\n`, 'utf8');
  } catch (error) {
    throw new StorageError('STORAGE_WRITE_FAILED', `无法更新 Git 排除文件：${redactPath(excludePath)}`, excludePath, error);
  }
}

/**
 * 解析存储根目录：优先使用当前会话工作目录下的 `.research-forge`，
 * 若无有效工作目录则回退到插件全局数据目录。
 * @param {string} cwd
 * @returns {string}
 */
export function resolveVaultDir(cwd, { statSync = fs.statSync } = {}) {
  const clean = normalizePath(cwd);
  if (clean && isDirectory(clean, statSync)) {
    return path.join(clean, '.research-forge');
  }
  return resolveGlobalDataDir({ statSync });
}

/** 确保目录存在。 */
export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function storageWriteError(filePath, error) {
  return new StorageError(
    'STORAGE_WRITE_FAILED',
    `无法原子写入文件：${redactPath(filePath)}（${redactPath(error.message)}）`,
    filePath,
    error,
  );
}

function pathIdentity(stat) {
  if (!stat) return null;
  return `${stat.dev}:${stat.ino}`;
}

function assertPathUnchanged(filePath, before) {
  const parentPath = path.dirname(filePath);
  let parentStat;
  let targetStat;
  let parentRealPath;
  try {
    parentStat = fs.lstatSync(parentPath);
    targetStat = fs.lstatSync(filePath);
    parentRealPath = fs.realpathSync(parentPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (error.code === 'ENOENT' && path.resolve(String(error.path || '')) === path.resolve(filePath)) {
      targetStat = null;
      parentStat = fs.lstatSync(parentPath);
      parentRealPath = fs.realpathSync(parentPath);
    } else {
      throw error;
    }
  }
  if (pathIdentity(parentStat) !== pathIdentity(before.parentStat)
    || parentRealPath !== before.parentRealPath
    || pathIdentity(targetStat) !== pathIdentity(before.targetStat)) {
    throw new Error('存储父目录或目标在写入前被替换');
  }
}

function renameWithRetry(source, destination) {
  const deadline = Date.now() + 1000;
  while (true) {
    try { return fs.renameSync(source, destination); }
    catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || Date.now() >= deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

function prepareAtomicTarget(filePath) {
  ensureDir(path.dirname(filePath));
  let targetStat = null;
  try { targetStat = fs.lstatSync(filePath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { parentStat: fs.lstatSync(path.dirname(filePath)), parentRealPath: fs.realpathSync(path.dirname(filePath)), targetStat };
}

/** 使用同目录临时文件加 rename 原子写入文本。 */
export function writeTextAtomic(filePath, content) {
  let tmpPath;
  let before;
  try {
    before = prepareAtomicTarget(filePath);
    assertPathUnchanged(filePath, before);
    tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
    assertPathUnchanged(filePath, before);
    renameWithRetry(tmpPath, filePath);
  } catch (error) {
    throw storageWriteError(filePath, error);
  } finally {
    if (tmpPath) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // 保留原始写错误；临时文件清理失败不掩盖根因。
      }
    }
  }
}

/** 原子写入 JSON 文件。 */
export function writeJsonAtomic(filePath, data) {
  let tmpPath;
  let before;
  try {
    const serialized = JSON.stringify(data, null, 2);
    before = prepareAtomicTarget(filePath);
    assertPathUnchanged(filePath, before);
    tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', flag: 'wx' });
    assertPathUnchanged(filePath, before);
    renameWithRetry(tmpPath, filePath);
  } catch (error) {
    throw storageWriteError(filePath, error);
  } finally {
    if (tmpPath) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // 保留原始写错误；临时文件清理失败不掩盖根因。
      }
    }
  }
}

/** 读取 JSON；只有 ENOENT 返回 fallback，其余错误必须可见。 */
export function readJsonSafe(filePath, fallback) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new StorageError(
      'STORAGE_READ_FAILED',
      `无法读取 JSON 文件：${redactPath(filePath)}（${redactPath(error.message)}）`,
      filePath,
      error,
    );
  }

  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new StorageError(
      'INVALID_JSON',
      `JSON 解析失败：${redactPath(filePath)}（${redactPath(error.message)}）`,
      filePath,
      error,
    );
  }
}

/** 读取真实文件字节并计算 SHA256；缺失、目录或不可读均暴露稳定错误。 */
export function hashFileSha256(filePath) {
  const resolvedPath = path.resolve(String(filePath || ''));
  const changedError = (cause) => new GoalError(
    GOAL_ERROR_CODES.DELIVERABLE_CHANGED_DURING_READ,
    `交付物在读取过程中被替换或发生变化：${redactPath(resolvedPath)}（${redactPath(cause?.message || String(cause))}）`,
    { deliverablePath: resolvedPath },
    cause,
  );
  let fd;
  try {
    const before = fs.lstatSync(resolvedPath);
    if (!before.isFile()) throw new Error('交付物路径不是普通文件');
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(resolvedPath, flags);
    const openedStat = fs.fstatSync(fd);
    if (!openedStat.isFile()) throw new Error('交付物路径不是普通文件');

    let afterOpenStat;
    try {
      afterOpenStat = fs.lstatSync(resolvedPath);
    } catch (error) {
      throw changedError(error);
    }
    if (!afterOpenStat.isFile()
      || pathIdentity(before) !== pathIdentity(openedStat)
      || pathIdentity(afterOpenStat) !== pathIdentity(openedStat)) {
      throw changedError(new Error('交付物在打开时被替换'));
    }

    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead;
    let totalBytes = 0;
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      totalBytes += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
    }

    // size 与 hash 都来自同一个已打开 fd；读取期间被截断或追加时拒绝结果。
    const completedStat = fs.fstatSync(fd);
    if (pathIdentity(openedStat) !== pathIdentity(completedStat)
      || completedStat.size !== totalBytes) {
      throw changedError(new Error('交付物大小在读取过程中发生变化'));
    }

    let afterReadStat;
    try {
      afterReadStat = fs.lstatSync(resolvedPath);
    } catch (error) {
      throw changedError(error);
    }
    if (!afterReadStat.isFile() || pathIdentity(openedStat) !== pathIdentity(afterReadStat)) {
      throw changedError(new Error('交付物在哈希完成后被替换'));
    }
    return hash.digest('hex');
  } catch (error) {
    if (error instanceof GoalError) throw error;
    throw new GoalError(
      GOAL_ERROR_CODES.DELIVERABLE_UNREADABLE,
      `无法读取交付物文件：${redactPath(resolvedPath)}（${redactPath(error.message)}）`,
      { deliverablePath: resolvedPath },
      error,
    );
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* 保留原始哈希结果或错误。 */ }
    }
  }
}
export function makeId(prefix) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
  const rand = Math.random().toString(36).slice(2, 6);
  return `${prefix}-${stamp}-${rand}`;
}

function lstatIfExists(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new StorageError(
      'STORAGE_READ_FAILED',
      `无法检查存储路径：${redactPath(filePath)}（${redactPath(error.message)}）`,
      filePath,
      error,
    );
  }
}

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function rejectLink(filePath, stat) {
  // lstat 在 Windows 会把 symlink/junction 报告为符号链接。
  if (stat?.isSymbolicLink()) {
    throw new StorageError(
      'PATH_OUTSIDE_VAULT',
      `存储路径不能是符号链接或 junction：${redactPath(filePath)}`,
      filePath,
    );
  }
}

function resolveRecordPath(vaultDir, collection, id, extension) {
  if (!COLLECTIONS.has(collection)) {
    throw new StorageError('INVALID_COLLECTION', `非法记录集合：${String(collection)}`, collection);
  }
  if (typeof id !== 'string' || !RECORD_ID_PATTERN.test(id)) {
    throw new StorageError(
      'INVALID_RECORD_ID',
      '非法记录 ID：仅允许 1-128 个字母、数字、下划线或连字符',
      id,
    );
  }

  const resolvedVaultDir = path.resolve(vaultDir);
  rejectLink(resolvedVaultDir, lstatIfExists(resolvedVaultDir));
  const collectionDir = path.resolve(resolvedVaultDir, collection);
  const targetPath = path.resolve(collectionDir, `${id}${extension}`);
  if (!isWithin(collectionDir, targetPath)) {
    throw new StorageError('PATH_OUTSIDE_COLLECTION', '记录路径越出 collection 目录', targetPath);
  }

  const collectionStat = lstatIfExists(collectionDir);
  rejectLink(collectionDir, collectionStat);
  if (collectionStat && !collectionStat.isDirectory()) {
    throw new StorageError('INVALID_COLLECTION_DIR', `collection 路径不是目录：${redactPath(collectionDir)}`, collectionDir);
  }

  const targetStat = lstatIfExists(targetPath);
  rejectLink(targetPath, targetStat);

  if (collectionStat) {
    let realVaultDir;
    let realCollectionDir;
    try {
      realVaultDir = fs.realpathSync(resolvedVaultDir);
      realCollectionDir = fs.realpathSync(collectionDir);
    } catch (error) {
      throw new StorageError('STORAGE_READ_FAILED', `无法解析存储真实路径：${redactPath(collectionDir)}`, collectionDir, error);
    }
    if (!isWithin(realVaultDir, realCollectionDir)) {
      throw new StorageError('PATH_OUTSIDE_VAULT', 'collection 真实路径越出 vault', collectionDir);
    }
    if (targetStat) {
      let realTargetPath;
      try {
        realTargetPath = fs.realpathSync(targetPath);
      } catch (error) {
        throw new StorageError('STORAGE_READ_FAILED', `无法解析记录真实路径：${redactPath(targetPath)}`, targetPath, error);
      }
      if (!isWithin(realCollectionDir, realTargetPath)) {
        throw new StorageError('PATH_OUTSIDE_VAULT', '记录真实路径越出 collection 目录', targetPath);
      }
    }
  }
  return targetPath;
}

/**
 * 解析 vault 根目录下的固定文件名，并复用记录存储的链接/真实路径防护。
 * 项目文件、全局注册表与 project-ref 都通过该入口访问，避免各自实现路径安全。
 */
export function resolveVaultFilePath(vaultDir, fileName) {
  if (typeof vaultDir !== 'string' || !vaultDir.trim()) {
    throw new StorageError('INVALID_VAULT_DIR', 'vault 目录必须是非空路径', vaultDir);
  }
  if (typeof fileName !== 'string'
    || !fileName
    || fileName === '.'
    || fileName === '..'
    || fileName.includes('\0')
    || /[\\/:]/.test(fileName)
    || path.basename(fileName) !== fileName) {
    throw new StorageError('INVALID_FILE_NAME', '存储文件名只能是单个合法文件名', fileName);
  }

  const resolvedVaultDir = path.resolve(vaultDir);
  const vaultStat = lstatIfExists(resolvedVaultDir);
  rejectLink(resolvedVaultDir, vaultStat);
  if (vaultStat && !vaultStat.isDirectory()) {
    throw new StorageError('INVALID_VAULT_DIR', `vault 路径不是目录：${redactPath(resolvedVaultDir)}`, resolvedVaultDir);
  }

  const targetPath = path.resolve(resolvedVaultDir, fileName);
  if (!isWithin(resolvedVaultDir, targetPath)) {
    throw new StorageError('PATH_OUTSIDE_VAULT', '存储文件路径越出 vault', targetPath);
  }
  const targetStat = lstatIfExists(targetPath);
  rejectLink(targetPath, targetStat);

  if (vaultStat) {
    let realVaultDir;
    try {
      realVaultDir = fs.realpathSync(resolvedVaultDir);
    } catch (error) {
      throw new StorageError('STORAGE_READ_FAILED', `无法解析存储真实路径：${redactPath(resolvedVaultDir)}`, resolvedVaultDir, error);
    }
    let realTargetPath;
    if (targetStat) {
      try {
        realTargetPath = fs.realpathSync(targetPath);
      } catch (error) {
        // 锁目录等短暂目标可能在 lstat 与 realpath 之间被其他进程释放；
        // 目标已消失时由后续实际操作报告 ENOENT，这里只保留父目录真实路径校验。
        if (error.code !== 'ENOENT') {
          throw new StorageError('STORAGE_READ_FAILED', `无法解析存储真实路径：${redactPath(targetPath)}`, targetPath, error);
        }
      }
    }
    if (realTargetPath && !isWithin(realVaultDir, realTargetPath)) {
      throw new StorageError('PATH_OUTSIDE_VAULT', '存储文件真实路径越出 vault', targetPath);
    }
  }
  return targetPath;
}

/** 列出指定集合目录中的所有 JSON 记录（按更新时间倒序）。 */
export function listRecords(vaultDir, collection) {
  if (!COLLECTIONS.has(collection)) {
    throw new StorageError('INVALID_COLLECTION', `非法记录集合：${String(collection)}`, collection);
  }
  const dir = path.resolve(vaultDir, collection);
  resolveRecordPath(vaultDir, collection, 'validation-probe', '.json');
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new StorageError('STORAGE_READ_FAILED', `无法列出记录目录：${redactPath(dir)}`, dir, error);
  }

  const records = [];
  for (const file of entries.filter((entry) => entry.endsWith('.json'))) {
    const filePath = path.join(dir, file);
    resolveRecordPath(vaultDir, collection, path.basename(file, '.json'), '.json');
    const rec = readJsonSafe(filePath, null);
    if (!rec || typeof rec !== 'object' || Array.isArray(rec) || typeof rec.id !== 'string' || !RECORD_ID_PATTERN.test(rec.id)) {
      throw new StorageError('INVALID_RECORD', `记录文件内容无效：${redactPath(filePath)}`, filePath);
    }
    records.push(rec);
  }
  records.sort((a, b) => String(b.updatedAt ?? b.createdAt ?? '').localeCompare(String(a.updatedAt ?? a.createdAt ?? '')));
  return records;
}

/** 保存记录及可选 Markdown 摘要，两种文件均原子写入。 */
export function saveRecord(vaultDir, collection, record, markdownSummary) {
  const jsonPath = resolveRecordPath(vaultDir, collection, record?.id, '.json');
  const hasMarkdown = typeof markdownSummary === 'string' && markdownSummary.trim().length > 0;
  // 两个目标都先校验，避免 Markdown 链接导致 JSON 已写入的partial write。
  const markdownPath = hasMarkdown
    ? resolveRecordPath(vaultDir, collection, record.id, '.md')
    : null;
  const resolvedVaultDir = path.resolve(vaultDir);
  if (path.basename(resolvedVaultDir) === '.research-forge') {
    ensureProjectExclude(path.dirname(resolvedVaultDir));
  }
  let oldMarkdown = null;
  if (markdownPath) {
    try { oldMarkdown = fs.readFileSync(markdownPath); } catch (error) { if (error.code !== 'ENOENT') throw storageWriteError(markdownPath, error); }
  }
  try {
    // Markdown 先写；JSON 失败时恢复旧 Markdown（若原先不存在则移除），避免两格式不一致。
    if (markdownPath) writeTextAtomic(markdownPath, markdownSummary);
    writeJsonAtomic(jsonPath, record);
  } catch (error) {
    if (markdownPath) {
      try {
        if (oldMarkdown === null) fs.rmSync(markdownPath, { force: true });
        else writeTextAtomic(markdownPath, oldMarkdown);
      } catch (rollbackError) {
        // 保留原始写错误码；回滚异常作为 cause 附带，便于诊断。
        error.cause = rollbackError;
      }
    }
    throw error;
  }
  return jsonPath;
}

/** 读取指定集合中的单条记录。 */
export function loadRecord(vaultDir, collection, id) {
  return readJsonSafe(resolveRecordPath(vaultDir, collection, id, '.json'), null);
}

/** 同步睡眠，用于持锁竞争时的有限重试。 */
function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function processIsAlive(pid, hostname) {
  if (!Number.isInteger(pid) || pid <= 0 || hostname !== os.hostname()) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 表示进程存在但无权发信号；只有 ESRCH 才能确认死亡。
    return error.code === 'ESRCH' ? false : true;
  }
}

function lockOwner(lockPath, safe = false) {
  const ownerPath = path.join(lockPath, 'owner.json');
  try {
    return JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || safe) return null;
    throw new StorageError('STORAGE_LOCK_FAILED', `无法读取锁所有者：${redactPath(ownerPath)}`, ownerPath, error);
  }
}

/** 仅在超时后回收能确认持有者已死亡的锁；元数据缺失时宁可失败也不破坏互斥。 */
function reclaimDeadLock(lockPath) {
  const owner = lockOwner(lockPath, true);
  if (!owner || processIsAlive(owner.pid, owner.hostname) !== false) return false;
  const expectedToken = owner.token;

  try {
    // 所有 reclaimer 先竞争独立锁，避免两个回收者交错 rename 同名路径。
    return withFileLock(`${lockPath}.reap`, () => {
      const currentOwner = lockOwner(lockPath, true);
      if (!currentOwner
        || currentOwner.token !== expectedToken
        || processIsAlive(currentOwner.pid, currentOwner.hostname) !== false) {
        return false;
      }

      const quarantine = `${lockPath}.quarantine-${process.pid}-${randomUUID()}`;
      try {
        // 先原子移走旧锁，任何后续清理只针对 quarantine，绝不会删除同名新锁。
        fs.renameSync(lockPath, quarantine);
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw new StorageError('STORAGE_LOCK_FAILED', `无法隔离遗留锁：${redactPath(lockPath)}`, lockPath, error);
      }

      const movedOwner = lockOwner(quarantine, true);
      if (movedOwner?.token !== expectedToken) {
        // 防御非协作进程在复核与 rename 之间换锁：若原位为空，把被误移的新锁还原。
        let lockPathExists = true;
        try {
          fs.lstatSync(lockPath);
        } catch (error) {
          if (error.code !== 'ENOENT') {
            throw new StorageError('STORAGE_LOCK_FAILED', `无法确认文件锁状态：${redactPath(lockPath)}`, lockPath, error);
          }
          lockPathExists = false;
        }
        if (!lockPathExists) {
          try {
            fs.renameSync(quarantine, lockPath);
          } catch (error) {
            if (error.code !== 'ENOENT') {
              throw new StorageError('STORAGE_LOCK_FAILED', `无法恢复被误隔离的锁：${redactPath(lockPath)}`, lockPath, error);
            }
          }
        }
        return false;
      }

      try {
        fs.rmSync(quarantine, { recursive: true, force: true });
        return true;
      } catch (error) {
        throw new StorageError('STORAGE_LOCK_FAILED', `无法清理隔离锁：${redactPath(quarantine)}`, quarantine, error);
      }
    }, { timeoutMs: 1000, retryMs: 5 });
  } catch (error) {
    // 另一个 reclaimer 正在处理或锁已恢复；让外层按原锁状态决定是否超时。
    if (error.code === 'LOCK_TIMEOUT') return false;
    throw error;
  }
}

function lockTimeoutError(lockPath, cause) {
  const owner = lockOwner(lockPath, true);
  const ownerHint = owner
    ? `持有者 PID=${String(owner.pid)}，host=${String(owner.hostname ?? 'unknown')}`
    : '锁内缺少有效的 owner.json，无法确认持有者状态';
  return new StorageError(
    'LOCK_TIMEOUT',
    `获取文件锁超时：${redactPath(lockPath)}；${ownerHint}。请等待持有进程结束；若确认已崩溃，检查 ${redactPath(path.join(lockPath, 'owner.json'))} 中的进程标识后手动清理锁目录。`,
    lockPath,
    cause,
  );
}

/** Windows 在锁目录已存在时可能返回 EPERM；仅在能确认路径存在时按竞争处理。 */
function lockExistsAfterEperm(lockPath) {
  try {
    fs.lstatSync(lockPath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw new StorageError('STORAGE_LOCK_FAILED', `无法确认文件锁状态：${redactPath(lockPath)}`, lockPath, error);
  }
}

/** 通过锁目录串行化跨进程 read-modify-write。 */
export function withFileLock(lockPath, operation, { timeoutMs = 5000, retryMs = 10 } = {}) {
  try {
    ensureDir(path.dirname(lockPath));
  } catch (error) {
    throw new StorageError('STORAGE_LOCK_FAILED', `无法创建锁目录：${redactPath(lockPath)}`, lockPath, error);
  }

  const startedAt = Date.now();
  let owner;
  let retriedMissingLock = false;
  while (true) {
    let createdLock = false;
    try {
      fs.mkdirSync(lockPath);
      createdLock = true;
      owner = {
        pid: process.pid,
        hostname: os.hostname(),
        owner: os.userInfo().username,
        createdAt: new Date().toISOString(),
        token: randomUUID(),
        processStartedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      };
      fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify(owner), { encoding: 'utf8', flag: 'wx' });
      break;
    } catch (error) {
      const isContention = !createdLock && (
        error.code === 'EEXIST'
        || (error.code === 'EPERM' && lockExistsAfterEperm(lockPath))
      );
      // 锁可能在 mkdir 报错与 lstat 之间被持有者释放；仅额外确认一次，避免丢弃真实的 EPERM。
      if (!createdLock && error.code === 'EPERM' && !isContention && !retriedMissingLock) {
        retriedMissingLock = true;
        continue;
      }
      if (!isContention) {
        // EPERM 可能来自其他进程持有的锁；无法确认所有权时不得删除。
        if (createdLock || error.code !== 'EPERM') {
          try { fs.rmdirSync(lockPath); } catch { /* 仅清理本次刚创建且未写入元数据的锁。 */ }
        }
        throw new StorageError('STORAGE_LOCK_FAILED', `无法获取文件锁：${redactPath(lockPath)}`, lockPath, error);
      }
      if (Date.now() - startedAt >= timeoutMs) {
        if (reclaimDeadLock(lockPath)) continue;
        throw lockTimeoutError(lockPath, error);
      }
      sleepSync(retryMs);
    }
  }

  let result;
  let operationFailed = false;
  let operationError;
  try {
    result = operation();
  } catch (error) {
    operationFailed = true;
    operationError = error;
  }

  let cleanupError;
  try {
    const currentOwner = lockOwner(lockPath);
    // 不删除已被其他进程接手的锁。
    if (currentOwner?.token === owner.token) {
      fs.unlinkSync(path.join(lockPath, 'owner.json'));
      fs.rmdirSync(lockPath);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      cleanupError = new StorageError('STORAGE_LOCK_FAILED', `无法释放文件锁：${redactPath(lockPath)}`, lockPath, error);
    }
  }

  if (cleanupError) throw cleanupError;
  if (operationFailed) throw operationError;
  return result;
}

// 全局索引会被多个 agent 进程高频 read-modify-write；与普通短临界区分开预算锁等待时间。
const ACTIVE_GOAL_INDEX_LOCK_TIMEOUT_MS = 30_000;

function activeGoalIndexPath() {
  return path.join(resolveGlobalDataDir(), 'active-goals.json');
}

/** 维护全局活跃目标索引，供 agent/turn-stopping 钩子快速按 sessionId 或 cwd 查表。 */
export function readActiveGoalIndex() {
  return readJsonSafe(activeGoalIndexPath(), { bySession: {}, byCwd: {} });
}

/** 在全局索引文件锁内执行 read-modify-write，供目标创建/恢复保证唯一性。 */
export function mutateActiveGoalIndex(operation) {
  const indexPath = activeGoalIndexPath();
  return withFileLock(`${indexPath}.lock`, () => {
    const index = readActiveGoalIndex();
    const result = operation(index);
    writeJsonAtomic(indexPath, index);
    return result;
  }, { timeoutMs: ACTIVE_GOAL_INDEX_LOCK_TIMEOUT_MS });
}

export function setActiveGoalIndex({ sessionId, cwd, goalId, vaultDir }) {
  mutateActiveGoalIndex((index) => {
    const entry = { goalId, vaultDir, updatedAt: new Date().toISOString() };
    if (sessionId) index.bySession[sessionId] = entry;
    if (cwd) index.byCwd[normalizePath(cwd)] = entry;
  });
}

export function clearActiveGoalIndex({ sessionId, cwd, goalId }) {
  const indexPath = activeGoalIndexPath();
  withFileLock(`${indexPath}.lock`, () => {
    const index = readActiveGoalIndex();
    if (sessionId && (!goalId || index.bySession[sessionId]?.goalId === goalId)) {
      delete index.bySession[sessionId];
    }
    const cleanCwd = normalizePath(cwd);
    if (cleanCwd && (!goalId || index.byCwd[cleanCwd]?.goalId === goalId)) {
      delete index.byCwd[cleanCwd];
    }
    if (goalId) {
      for (const [key, value] of Object.entries(index.bySession)) {
        if (value?.goalId === goalId) delete index.bySession[key];
      }
      for (const [key, value] of Object.entries(index.byCwd)) {
        if (value?.goalId === goalId) delete index.byCwd[key];
      }
    }
    writeJsonAtomic(indexPath, index);
  }, { timeoutMs: ACTIVE_GOAL_INDEX_LOCK_TIMEOUT_MS });
}
