import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizePath } from './context.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 插件根目录 */
export const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');

/** 全局默认数据目录（优先固定在 E:\dsh-research-forge\data，避免被复制到 node_modules 后分散） */
const PREFERRED_EXTERNAL_ROOT = 'E:\\dsh-research-forge';
export const GLOBAL_DATA_DIR =
  process.env.DSH_RESEARCH_FORGE_DATA ||
  (fs.existsSync(PREFERRED_EXTERNAL_ROOT)
    ? path.join(PREFERRED_EXTERNAL_ROOT, 'data')
    : path.join(PLUGIN_ROOT, 'data'));

/**
 * 解析存储根目录：优先使用当前会话工作目录下的 `.research-forge`，
 * 若无有效工作目录则回退到插件全局数据目录。
 * @param {string} cwd
 * @returns {string}
 */
export function resolveVaultDir(cwd) {
  const clean = normalizePath(cwd);
  if (clean && fs.existsSync(clean)) {
    return path.join(clean, '.research-forge');
  }
  return GLOBAL_DATA_DIR;
}

/**
 * 确保目录存在。
 * @param {string} dirPath
 */
export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

/**
 * 原子写入 JSON 文件（先写临时文件再重命名，避免中断导致损坏）。
 * @param {string} filePath
 * @param {unknown} data
 */
export function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * 读取 JSON 文件，不存在或解析失败时返回 fallback。
 * @template T
 * @param {string} filePath
 * @param {T} fallback
 * @returns {T}
 */
export function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * 生成短时间戳 ID。
 * @param {string} prefix
 * @returns {string}
 */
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

/**
 * 列出指定集合目录中的所有 JSON 记录（按更新时间倒序）。
 * @param {string} vaultDir
 * @param {'goals' | 'audits' | 'experiments' | 'hypotheses' | 'analogies'} collection
 * @returns {Array<Record<string, any>>}
 */
export function listRecords(vaultDir, collection) {
  const dir = path.join(vaultDir, collection);
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  const records = [];
  for (const file of entries) {
    const rec = readJsonSafe(path.join(dir, file), null);
    if (rec && typeof rec === 'object') records.push(rec);
  }
  records.sort((a, b) => String(b.updatedAt ?? b.createdAt ?? '').localeCompare(String(a.updatedAt ?? a.createdAt ?? '')));
  return records;
}

/**
 * 保存一条记录到指定集合目录，并同步写一份人类可读的 Markdown 摘要。
 * @param {string} vaultDir
 * @param {'goals' | 'audits' | 'experiments' | 'hypotheses' | 'analogies'} collection
 * @param {Record<string, any>} record
 * @param {string} [markdownSummary]
 * @returns {string} JSON 文件路径
 */
export function saveRecord(vaultDir, collection, record, markdownSummary) {
  const dir = path.join(vaultDir, collection);
  ensureDir(dir);
  const jsonPath = path.join(dir, `${record.id}.json`);
  writeJsonAtomic(jsonPath, record);
  if (typeof markdownSummary === 'string' && markdownSummary.trim()) {
    fs.writeFileSync(path.join(dir, `${record.id}.md`), markdownSummary, 'utf8');
  }
  return jsonPath;
}

/**
 * 读取指定集合中的单条记录。
 * @param {string} vaultDir
 * @param {'goals' | 'audits' | 'experiments' | 'hypotheses' | 'analogies'} collection
 * @param {string} id
 * @returns {Record<string, any> | null}
 */
export function loadRecord(vaultDir, collection, id) {
  if (!id) return null;
  const jsonPath = path.join(vaultDir, collection, `${id}.json`);
  return readJsonSafe(jsonPath, null);
}

/**
 * 维护全局活跃目标索引（位于 E:\dsh-research-forge\data\active-goals.json），
 * 方便 agent/turn-stopping 钩子按 sessionId 或 cwd 毫秒级查表，无需扫描磁盘。
 */
const ACTIVE_INDEX_PATH = path.join(GLOBAL_DATA_DIR, 'active-goals.json');

export function readActiveGoalIndex() {
  return readJsonSafe(ACTIVE_INDEX_PATH, { bySession: {}, byCwd: {} });
}

export function setActiveGoalIndex({ sessionId, cwd, goalId, vaultDir }) {
  const index = readActiveGoalIndex();
  const entry = { goalId, vaultDir, updatedAt: new Date().toISOString() };
  if (sessionId) index.bySession[sessionId] = entry;
  if (cwd) index.byCwd[normalizePath(cwd)] = entry;
  writeJsonAtomic(ACTIVE_INDEX_PATH, index);
}

export function clearActiveGoalIndex({ sessionId, cwd, goalId }) {
  const index = readActiveGoalIndex();
  if (sessionId && (!goalId || index.bySession[sessionId]?.goalId === goalId)) {
    delete index.bySession[sessionId];
  }
  const cleanCwd = normalizePath(cwd);
  if (cleanCwd && (!goalId || index.byCwd[cleanCwd]?.goalId === goalId)) {
    delete index.byCwd[cleanCwd];
  }
  if (goalId) {
    for (const [k, v] of Object.entries(index.bySession)) {
      if (v?.goalId === goalId) delete index.bySession[k];
    }
    for (const [k, v] of Object.entries(index.byCwd)) {
      if (v?.goalId === goalId) delete index.byCwd[k];
    }
  }
  writeJsonAtomic(ACTIVE_INDEX_PATH, index);
}
