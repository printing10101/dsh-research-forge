import fs from 'node:fs';
import path from 'node:path';

import { normalizePath } from './context.js';
import {
  StorageError,
  makeId,
  readJsonSafe,
  resolveGlobalDataDir,
  resolveVaultDir,
  resolveVaultFilePath,
  withFileLock,
  writeJsonAtomic,
  writeTextAtomic,
} from './storage.js';
import {
  RECORD_ID_PATTERN,
  ValidationError,
  assertEnum,
  assertRecordId,
  assertText,
  assertTextArray,
} from './validation.js';

const PROJECT_STATUSES = Object.freeze(['active', 'paused', 'completed', 'archived']);
const MILESTONE_STATUSES = Object.freeze(['pending', 'active', 'done', 'blocked']);
const NEXT_ACTION_STATUSES = Object.freeze(['pending', 'selected', 'done', 'dismissed']);
const REGISTRY_SCHEMA_VERSION = 1;
const PROJECT_SCHEMA_VERSION = 1;
const RECENT_TIMELINE_LIMIT = 20;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasParentTraversal(value) {
  return value.split(/[\\/]+/).includes('..');
}

function resolveAbsoluteVaultDir(value, filePath) {
  if (typeof value !== 'string'
    || value.includes('\0')
    || !path.isAbsolute(value)
    || hasParentTraversal(value)) {
    throw new StorageError('INVALID_PROJECT', 'project.vaultDir 必须是绝对路径且不能包含 .. 穿越', filePath ?? value);
  }
  return path.resolve(value);
}

function emptyRegistry() {
  return { schemaVersion: REGISTRY_SCHEMA_VERSION, projects: [] };
}

function assertWorkspaceDirectory(cwd) {
  const clean = normalizePath(cwd);
  if (!clean) throw new ValidationError('cwd', 'must be a non-empty directory path');
  let stat;
  try {
    stat = fs.statSync(clean);
  } catch (error) {
    if (error.code === 'ENOENT') throw new ValidationError('cwd', 'directory does not exist');
    throw new StorageError('STORAGE_READ_FAILED', '无法检查项目工作目录', clean, error);
  }
  if (!stat.isDirectory()) throw new ValidationError('cwd', 'path must be a directory');
  return clean;
}

function assertTimestamp(value, field) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new ValidationError(field, 'must be a valid timestamp string');
  }
  return value;
}

function optionalRecordId(value, field) {
  if (value === undefined || value === null || value === '') return undefined;
  return assertRecordId(value, field);
}

function optionalText(value, field, max) {
  if (value === undefined || value === null) return '';
  return assertText(value, field, { min: 0, max });
}

function assertUniqueIds(items, field) {
  const seen = new Set();
  items.forEach((item, index) => {
    if (seen.has(item.id)) {
      throw new ValidationError(`${field}[${index}].id`, 'must be unique');
    }
    seen.add(item.id);
  });
}

function normalizeMilestone(item, index) {
  const field = `milestones[${index}]`;
  if (!isPlainObject(item)) throw new ValidationError(field, 'must be an object');
  const milestone = {
    id: assertRecordId(item.id, `${field}.id`),
    title: assertText(item.title, `${field}.title`, { max: 500 }),
    status: assertEnum(item.status, `${field}.status`, MILESTONE_STATUSES),
  };
  const goalId = optionalRecordId(item.goalId, `${field}.goalId`);
  if (goalId) milestone.goalId = goalId;
  return milestone;
}

function normalizeNextAction(item, index) {
  const field = `nextActions[${index}]`;
  if (!isPlainObject(item)) throw new ValidationError(field, 'must be an object');
  if (typeof item.estimatedTokens !== 'number'
    || !Number.isFinite(item.estimatedTokens)
    || item.estimatedTokens < 0) {
    throw new ValidationError(`${field}.estimatedTokens`, 'must be a non-negative finite number');
  }
  const action = {
    id: assertRecordId(item.id, `${field}.id`),
    title: assertText(item.title, `${field}.title`, { max: 500 }),
    reason: assertText(item.reason, `${field}.reason`, { min: 0, max: 2000 }),
    firstStep: assertText(item.firstStep, `${field}.firstStep`, { min: 0, max: 2000 }),
    expectedOutput: assertText(item.expectedOutput, `${field}.expectedOutput`, { min: 0, max: 2000 }),
    risk: assertText(item.risk, `${field}.risk`, { min: 0, max: 2000 }),
    estimatedTokens: item.estimatedTokens,
    status: assertEnum(item.status, `${field}.status`, NEXT_ACTION_STATUSES),
  };
  if (item.priority !== undefined) {
    if (typeof item.priority !== 'number' || !Number.isFinite(item.priority)) {
      throw new ValidationError(`${field}.priority`, 'must be a finite number');
    }
    action.priority = item.priority;
  }
  if (item.source !== undefined) action.source = assertText(item.source, `${field}.source`, { max: 100 });
  if (item.code !== undefined) action.code = assertText(item.code, `${field}.code`, { max: 100 });
  const refId = optionalRecordId(item.refId, `${field}.refId`);
  if (refId) action.refId = refId;
  return action;
}

function normalizeTimelineEntry(item, index, { generateId = false } = {}) {
  const field = `timeline[${index}]`;
  if (!isPlainObject(item)) throw new ValidationError(field, 'must be an object');
  const entry = {
    id: generateId && item.id === undefined
      ? makeId('timeline')
      : assertRecordId(item.id, `${field}.id`),
    type: assertText(item.type, `${field}.type`, { max: 100 }),
    title: assertText(item.title, `${field}.title`, { max: 500 }),
    summary: assertText(item.summary, `${field}.summary`, { min: 0, max: 5000 }),
    createdAt: assertTimestamp(
      item.createdAt ?? (generateId ? new Date().toISOString() : undefined),
      `${field}.createdAt`,
    ),
  };
  const refId = optionalRecordId(item.refId, `${field}.refId`);
  if (refId) entry.refId = refId;
  return entry;
}

function validateProject(project, { requireVaultDir = true, vaultDirFallback, filePath } = {}) {
  if (!isPlainObject(project)) {
    throw new StorageError('INVALID_PROJECT', '项目数据必须是 JSON 对象', filePath);
  }

  const id = assertRecordId(project.id, 'id');
  const title = assertText(project.title, 'title', { max: 200 });
  const objective = assertText(project.objective, 'objective', { max: 5000 });
  const status = assertEnum(project.status, 'status', PROJECT_STATUSES);
  const currentFocus = optionalText(project.currentFocus, 'currentFocus', 2000);
  const activeGoalId = optionalRecordId(project.activeGoalId, 'activeGoalId') ?? null;
  const tags = assertTextArray(project.tags ?? [], 'tags', { maxItems: 50, maxItemLength: 100 });
  const blockers = assertTextArray(project.blockers ?? [], 'blockers', { maxItems: 200, maxItemLength: 1000 });

  if (project.milestones !== undefined && !Array.isArray(project.milestones)) {
    throw new ValidationError('milestones', 'must be an array');
  }
  const milestones = (project.milestones ?? []).map(normalizeMilestone);
  assertUniqueIds(milestones, 'milestones');

  if (project.nextActions !== undefined && !Array.isArray(project.nextActions)) {
    throw new ValidationError('nextActions', 'must be an array');
  }
  const nextActions = (project.nextActions ?? []).map(normalizeNextAction);
  assertUniqueIds(nextActions, 'nextActions');

  if (project.timeline !== undefined && !Array.isArray(project.timeline)) {
    throw new ValidationError('timeline', 'must be an array');
  }
  const timeline = (project.timeline ?? []).map((item, index) => normalizeTimelineEntry(item, index));
  assertUniqueIds(timeline, 'timeline');

  const createdAt = assertTimestamp(project.createdAt, 'createdAt');
  const updatedAt = assertTimestamp(project.updatedAt, 'updatedAt');
  if (project.schemaVersion !== PROJECT_SCHEMA_VERSION) {
    throw new ValidationError('schemaVersion', `must be ${PROJECT_SCHEMA_VERSION}`);
  }

  let vaultDir = '';
  const rawVaultDir = project.vaultDir ?? vaultDirFallback;
  if (rawVaultDir !== undefined && rawVaultDir !== null && rawVaultDir !== '') {
    vaultDir = resolveAbsoluteVaultDir(rawVaultDir, filePath);
  } else if (requireVaultDir) {
    throw new StorageError('INVALID_PROJECT', 'project.vaultDir 必须是绝对路径', filePath);
  }

  return {
    id,
    title,
    objective,
    status,
    currentFocus,
    activeGoalId,
    tags,
    milestones,
    blockers,
    nextActions,
    timeline,
    createdAt,
    updatedAt,
    schemaVersion: PROJECT_SCHEMA_VERSION,
    vaultDir,
  };
}

function normalizeInitMilestones(milestones) {
  if (milestones === undefined || milestones === null) return [];
  if (!Array.isArray(milestones)) throw new ValidationError('milestones', 'must be an array');
  return milestones.map((item, index) => {
    const source = typeof item === 'string' ? { title: item } : item;
    if (!isPlainObject(source)) {
      throw new ValidationError(`milestones[${index}]`, 'must be an object or string');
    }
    return {
      id: source.id ?? makeId('milestone'),
      title: source.title,
      status: source.status ?? 'pending',
      ...(source.goalId ? { goalId: source.goalId } : {}),
    };
  });
}

function samePath(left, right) {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  return process.platform === 'win32'
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

function projectJsonPath(vaultDir) {
  return resolveVaultFilePath(vaultDir, 'project.json');
}

function projectMarkdownPath(vaultDir) {
  return resolveVaultFilePath(vaultDir, 'PROJECT.md');
}

function projectLockPath(vaultDir) {
  return resolveVaultFilePath(vaultDir, '.project.lock');
}

function readProjectFile(vaultDir, expectedId) {
  const jsonPath = projectJsonPath(vaultDir);
  const raw = readJsonSafe(jsonPath, null);
  if (raw === null) {
    throw new StorageError('PROJECT_FILE_NOT_FOUND', '注册项目对应的 project.json 不存在', jsonPath);
  }
  let project;
  try {
    project = validateProject(raw, { vaultDirFallback: vaultDir, filePath: jsonPath });
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new StorageError('INVALID_PROJECT', `项目文件内容无效（${error.message}）`, jsonPath, error);
    }
    throw error;
  }
  if (expectedId && project.id !== expectedId) {
    throw new StorageError('PROJECT_ID_MISMATCH', '项目文件 ID 与注册表或引用不一致', jsonPath);
  }
  if (!samePath(project.vaultDir, vaultDir)) {
    throw new StorageError('PROJECT_VAULT_MISMATCH', '项目文件 vaultDir 与实际项目库目录不一致', jsonPath);
  }
  return project;
}

function readProjectIfExists(vaultDir) {
  const jsonPath = projectJsonPath(vaultDir);
  try {
    fs.lstatSync(jsonPath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new StorageError(
      'STORAGE_READ_FAILED',
      `无法检查项目文件：${jsonPath}（${error.message}）`,
      jsonPath,
      error,
    );
  }
  return readProjectFile(vaultDir);
}

function registryPath() {
  return resolveVaultFilePath(resolveGlobalDataDir(), 'projects.json');
}

function registryLockPath() {
  return resolveVaultFilePath(resolveGlobalDataDir(), 'projects.json.lock');
}

function validateRegistry(raw, filePath) {
  if (!isPlainObject(raw)
    || raw.schemaVersion !== REGISTRY_SCHEMA_VERSION
    || !Array.isArray(raw.projects)) {
    throw new StorageError('INVALID_PROJECT_REGISTRY', '全局项目注册表格式无效', filePath);
  }
  const seen = new Set();
  const projects = raw.projects.map((entry, index) => {
    if (!isPlainObject(entry)
      || typeof entry.id !== 'string'
      || !RECORD_ID_PATTERN.test(entry.id)
      || typeof entry.vaultDir !== 'string'
      || entry.vaultDir.includes('\0')
      || !path.isAbsolute(entry.vaultDir)
      || hasParentTraversal(entry.vaultDir)
      || typeof entry.title !== 'string'
      || !entry.title.trim()
      || typeof entry.lastOpenedAt !== 'string'
      || !Number.isFinite(Date.parse(entry.lastOpenedAt))) {
      throw new StorageError('INVALID_PROJECT_REGISTRY', `全局项目注册表第 ${index + 1} 项无效`, filePath);
    }
    if (seen.has(entry.id)) {
      throw new StorageError('INVALID_PROJECT_REGISTRY', '全局项目注册表包含重复项目 ID', filePath);
    }
    seen.add(entry.id);
    return {
      id: entry.id,
      vaultDir: path.resolve(entry.vaultDir),
      title: entry.title.trim(),
      lastOpenedAt: entry.lastOpenedAt,
    };
  });
  return { schemaVersion: REGISTRY_SCHEMA_VERSION, projects };
}

function readRegistryUnlocked() {
  const filePath = registryPath();
  const raw = readJsonSafe(filePath, undefined);
  return raw === undefined ? emptyRegistry() : validateRegistry(raw, filePath);
}

function readRegistry() {
  return withFileLock(registryLockPath(), readRegistryUnlocked);
}

function mutateRegistry(operation) {
  return withFileLock(registryLockPath(), () => {
    const registry = readRegistryUnlocked();
    const result = operation(registry);
    writeJsonAtomic(registryPath(), registry);
    return result;
  });
}

function projectRefPath(cwd) {
  return resolveVaultFilePath(path.join(cwd, '.research-forge'), 'project-ref.json');
}

function projectRefLockPath(cwd) {
  return resolveVaultFilePath(path.join(cwd, '.research-forge'), 'project-ref.json.lock');
}

function readProjectRef(cwd) {
  const refPath = projectRefPath(cwd);
  try {
    fs.lstatSync(refPath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new StorageError(
      'STORAGE_READ_FAILED',
      `无法检查项目引用文件：${refPath}（${error.message}）`,
      refPath,
      error,
    );
  }
  return withFileLock(projectRefLockPath(cwd), () => {
    const ref = readJsonSafe(refPath, null);
    if (!isPlainObject(ref)
      || Object.keys(ref).length !== 1
      || !Object.prototype.hasOwnProperty.call(ref, 'projectId')
      || typeof ref.projectId !== 'string'
      || !RECORD_ID_PATTERN.test(ref.projectId)) {
      throw new StorageError('INVALID_PROJECT_REF', 'project-ref.json 格式无效', refPath);
    }
    return { projectId: ref.projectId };
  });
}

function writeProjectRef(cwd, projectId) {
  const refPath = projectRefPath(cwd);
  withFileLock(projectRefLockPath(cwd), () => {
    writeJsonAtomic(refPath, { projectId });
  });
}

function mergeTimelines(currentTimeline, incomingTimeline) {
  const merged = currentTimeline.map((entry) => ({ ...entry }));
  const indexById = new Map(merged.map((entry, index) => [entry.id, index]));
  for (const entry of incomingTimeline) {
    const existingIndex = indexById.get(entry.id);
    if (existingIndex === undefined) {
      indexById.set(entry.id, merged.length);
      merged.push({ ...entry });
    } else {
      merged[existingIndex] = { ...entry };
    }
  }
  return merged;
}

function saveProjectUnlocked(project, jsonPath, markdownPath) {
  const existing = readProjectIfExists(project.vaultDir);
  if (existing && existing.id !== project.id) {
    throw new StorageError('PROJECT_ID_MISMATCH', '不能覆盖不同 ID 的项目文件', jsonPath);
  }
  const merged = existing
    ? { ...project, timeline: mergeTimelines(existing.timeline, project.timeline) }
    : { ...project };
  const toSave = validateProject({ ...merged, updatedAt: new Date().toISOString() });

  let oldMarkdown = null;
  try {
    oldMarkdown = fs.readFileSync(markdownPath);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new StorageError('STORAGE_READ_FAILED', '无法读取旧 PROJECT.md', markdownPath, error);
    }
  }

  try {
    writeTextAtomic(markdownPath, renderProjectMarkdown(toSave));
    writeJsonAtomic(jsonPath, toSave);
  } catch (error) {
    if (oldMarkdown === null) {
      try { fs.rmSync(markdownPath, { force: true }); } catch { /* 保留原始写错误。 */ }
    } else {
      try { writeTextAtomic(markdownPath, oldMarkdown); } catch { /* 保留原始写错误。 */ }
    }
    throw error;
  }
  return { jsonPath, project: toSave };
}

function persistProject(project) {
  const jsonPath = projectJsonPath(project.vaultDir);
  const markdownPath = projectMarkdownPath(project.vaultDir);
  return withFileLock(projectLockPath(project.vaultDir), () => (
    saveProjectUnlocked(project, jsonPath, markdownPath)
  ));
}

/** 创建本地项目、写入双文件并登记全局注册表。 */
export function initProject(cwd, { title, objective, tags = [], milestones = [] } = {}) {
  const cleanCwd = assertWorkspaceDirectory(cwd);
  const vaultDir = resolveVaultDir(cleanCwd);
  if (readProjectIfExists(vaultDir)) {
    throw new StorageError('PROJECT_ALREADY_EXISTS', '当前目录已存在项目', projectJsonPath(vaultDir));
  }
  // 先验证注册表，避免注册表损坏时仍留下半初始化项目。
  readRegistry();

  const now = new Date().toISOString();
  const project = validateProject({
    id: makeId('proj'),
    title,
    objective,
    status: 'active',
    currentFocus: '',
    activeGoalId: null,
    tags,
    milestones: normalizeInitMilestones(milestones),
    blockers: [],
    nextActions: [],
    timeline: [],
    createdAt: now,
    updatedAt: now,
    schemaVersion: PROJECT_SCHEMA_VERSION,
    vaultDir,
  });
  const saved = persistProject(project).project;
  registerProject(saved);
  return saved;
}

/** 优先读取本地 project.json，其次解析全局注册的 project-ref。 */
export function loadProject(cwd) {
  const cleanCwd = normalizePath(cwd);
  if (!cleanCwd) return null;
  let cwdStat;
  try {
    cwdStat = fs.statSync(cleanCwd);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new StorageError('STORAGE_READ_FAILED', '无法检查项目工作目录', cleanCwd, error);
  }
  if (!cwdStat.isDirectory()) return null;
  const localVaultDir = path.join(cleanCwd, '.research-forge');
  const localProject = readProjectIfExists(localVaultDir);
  if (localProject) return localProject;

  const ref = readProjectRef(cleanCwd);
  if (!ref) return null;
  const registry = readRegistry();
  const entry = registry.projects.find((candidate) => candidate.id === ref.projectId);
  if (!entry) {
    throw new StorageError('PROJECT_NOT_REGISTERED', 'project-ref 指向的项目未在全局注册表登记', projectRefPath(cleanCwd));
  }
  return readProjectFile(entry.vaultDir, ref.projectId);
}

/** 原子更新 project.json 与 PROJECT.md；时间线在锁内合并，避免并发覆盖。 */
export function saveProject(project) {
  const normalized = validateProject(project);
  return persistProject(normalized).jsonPath;
}

/**
 * 在项目锁内重新读取最新项目，应用 mutator 后只保存一次。
 * mutator 可直接修改 current，也可返回替代项目对象。
 */
export function updateProject(cwdOrProject, mutator, { event } = {}) {
  if (typeof mutator !== 'function') throw new ValidationError('mutator', 'must be a function');
  const base = typeof cwdOrProject === 'string' ? loadProject(cwdOrProject) : validateProject(cwdOrProject);
  if (!base) throw new StorageError('PROJECT_FILE_NOT_FOUND', '当前目录未关联项目', cwdOrProject);
  const normalizedEntry = event === undefined
    ? null
    : normalizeTimelineEntry(event, 0, { generateId: true });
  const jsonPath = projectJsonPath(base.vaultDir);
  const markdownPath = projectMarkdownPath(base.vaultDir);
  return withFileLock(projectLockPath(base.vaultDir), () => {
    const current = readProjectIfExists(base.vaultDir);
    if (!current) throw new StorageError('PROJECT_FILE_NOT_FOUND', '项目文件不存在', jsonPath);
    if (current.id !== base.id) {
      throw new StorageError('PROJECT_ID_MISMATCH', '不能更新不同 ID 的项目', jsonPath);
    }
    const mutated = mutator(current);
    const next = validateProject(mutated === undefined ? current : mutated);
    if (next.id !== current.id || !samePath(next.vaultDir, current.vaultDir)) {
      throw new StorageError('PROJECT_ID_MISMATCH', '更新不能改变项目 ID 或 vaultDir', jsonPath);
    }
    if (normalizedEntry) {
      if (next.timeline.some((item) => item.id === normalizedEntry.id)) {
        throw new ValidationError('timeline.id', 'must be unique');
      }
      next.timeline.push(normalizedEntry);
    }
    return saveProjectUnlocked(next, jsonPath, markdownPath).project;
  });
}

/** 读取全局注册表，并按 lastOpenedAt 倒序返回完整项目。 */
export function listProjects({ includeOpenedAt = false } = {}) {
  const registry = readRegistry();
  return [...registry.projects]
    .sort((left, right) => Date.parse(right.lastOpenedAt) - Date.parse(left.lastOpenedAt))
    .map((entry) => {
      const project = readProjectFile(entry.vaultDir, entry.id);
      return includeOpenedAt ? { ...project, lastOpenedAt: entry.lastOpenedAt } : project;
    });
}

/** 登记或更新全局项目索引。 */
export function registerProject(project) {
  const normalized = validateProject(project);
  const now = new Date().toISOString();
  return mutateRegistry((registry) => {
    const existing = registry.projects.find((entry) => entry.id === normalized.id);
    const entry = {
      id: normalized.id,
      vaultDir: normalized.vaultDir,
      title: normalized.title,
      lastOpenedAt: now,
    };
    if (existing) Object.assign(existing, entry);
    else registry.projects.push(entry);
    return registry;
  });
}

/** 从全局注册表打开项目，并写入仅含 projectId 的本地引用。 */
export function openProject(cwd, projectId) {
  const cleanCwd = assertWorkspaceDirectory(cwd);
  const id = assertRecordId(projectId, 'projectId');
  const localProject = readProjectIfExists(path.join(cleanCwd, '.research-forge'));
  if (localProject && localProject.id !== id) {
    throw new StorageError(
      'PROJECT_ALREADY_EXISTS',
      '当前目录已存在不同 ID 的本地项目，拒绝覆盖 project-ref',
      projectJsonPath(localProject.vaultDir),
    );
  }
  const registry = readRegistry();
  const entry = registry.projects.find((candidate) => candidate.id === id);
  if (!entry) {
    throw new StorageError('PROJECT_NOT_REGISTERED', '项目未在全局注册表登记', registryPath());
  }
  const project = localProject ?? readProjectFile(entry.vaultDir, id);
  if (!localProject) writeProjectRef(cleanCwd, id);
  mutateRegistry((currentRegistry) => {
    const current = currentRegistry.projects.find((candidate) => candidate.id === id);
    if (!current) {
      throw new StorageError('PROJECT_NOT_REGISTERED', '项目未在全局注册表登记', registryPath());
    }
    current.lastOpenedAt = new Date().toISOString();
    current.title = project.title;
    current.vaultDir = project.vaultDir;
    return currentRegistry;
  });
  return project;
}

/** 解析当前目录绑定的项目上下文。 */
export function resolveProjectContext(cwd) {
  const project = loadProject(cwd);
  if (!project) return null;
  const cleanCwd = normalizePath(cwd);
  return {
    project,
    vaultDir: project.vaultDir || path.join(cleanCwd, '.research-forge'),
  };
}

/** 有项目时返回真实项目库，否则保持原有 resolveVaultDir 回退行为。 */
export function resolveProjectVaultDir(cwd) {
  return resolveProjectContext(cwd)?.vaultDir || resolveVaultDir(cwd);
}

/** 在项目锁内重新读取最新状态，追加时间线并持久化。 */
export function appendProjectTimeline(project, entry) {
  const base = validateProject(project);
  return updateProject(base, (current) => ({
    ...current,
    ...base,
    timeline: mergeTimelines(current.timeline, base.timeline),
  }), { event: entry });
}

/** 渲染项目总览 Markdown，最近时间线按时间倒序展示。 */
export function renderProjectMarkdown(project) {
  const normalized = validateProject(project, { requireVaultDir: false });
  const lines = [
    `# ${normalized.title}`,
    '',
    `- **项目 ID**：\`${normalized.id}\``,
    `- **状态**：\`${normalized.status}\``,
    `- **创建时间**：${normalized.createdAt}`,
    `- **更新时间**：${normalized.updatedAt}`,
    '',
    '## 目标',
    '',
    normalized.objective,
    '',
    '## 当前焦点',
    '',
    normalized.currentFocus || '未设置',
    '',
    '## 活跃目标',
    '',
    normalized.activeGoalId ? `\`${normalized.activeGoalId}\`` : '未设置',
    '',
    '## 标签',
    '',
    normalized.tags.length ? normalized.tags.map((tag) => `\`${tag}\``).join(' ') : '无',
    '',
    '## 里程碑',
    '',
  ];

  if (normalized.milestones.length === 0) lines.push('暂无里程碑');
  for (const milestone of normalized.milestones) {
    const marker = milestone.status === 'done' ? 'x' : ' ';
    const goal = milestone.goalId ? `；关联目标：\`${milestone.goalId}\`` : '';
    lines.push(`- [${marker}] **${milestone.title}** — 状态：\`${milestone.status}\`${goal}`);
  }

  lines.push('', '## 阻塞', '');
  if (normalized.blockers.length === 0) lines.push('无阻塞');
  else lines.push(...normalized.blockers.map((blocker) => `- ${blocker}`));

  lines.push('', '## 下一步行动', '');
  if (normalized.nextActions.length === 0) lines.push('暂无下一步行动');
  normalized.nextActions.forEach((action, index) => {
    lines.push(
      `### ${index + 1}. ${action.title}`,
      '',
      `- **状态**：\`${action.status}\``,
      `- **原因**：${action.reason || '未填写'}`,
      `- **第一步**：${action.firstStep || '未填写'}`,
      `- **预期产出**：${action.expectedOutput || '未填写'}`,
      `- **风险**：${action.risk || '未填写'}`,
      `- **预计 tokens**：${action.estimatedTokens}`,
      '',
    );
  });

  const recentTimeline = [...normalized.timeline]
    .sort((left, right) => (
      Date.parse(right.createdAt) - Date.parse(left.createdAt)
      || right.id.localeCompare(left.id)
    ))
    .slice(0, RECENT_TIMELINE_LIMIT);
  lines.push('## 最近时间线', '');
  if (recentTimeline.length === 0) lines.push('暂无时间线事件');
  for (const entry of recentTimeline) {
    const ref = entry.refId ? `；引用：\`${entry.refId}\`` : '';
    lines.push(`- \`${entry.createdAt}\` **${entry.type} · ${entry.title}** — ${entry.summary}${ref}`);
  }
  lines.push('');
  return lines.join('\n');
}
