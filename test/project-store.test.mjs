import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  appendProjectTimeline,
  initProject,
  listProjects,
  loadProject,
  openProject,
  registerProject,
  renderProjectMarkdown,
  resolveProjectContext,
  resolveProjectVaultDir,
  saveProject,
  updateProject,
} from '../lib/core/project-store.js';
import { resolveVaultDir } from '../lib/core/storage.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const projectStoreUrl = pathToFileURL(path.join(packageRoot, 'lib', 'core', 'project-store.js')).href;
let tempRoot;
let previousDataDir;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rf-project-'));
  previousDataDir = process.env.DSH_RESEARCH_FORGE_DATA;
  process.env.DSH_RESEARCH_FORGE_DATA = path.join(tempRoot, 'global-data');
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.DSH_RESEARCH_FORGE_DATA;
  else process.env.DSH_RESEARCH_FORGE_DATA = previousDataDir;
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function makeWorkspace(name = 'workspace') {
  const cwd = path.join(tempRoot, name);
  fs.mkdirSync(cwd, { recursive: true });
  return cwd;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

function registryPath() {
  return path.join(process.env.DSH_RESEARCH_FORGE_DATA, 'projects.json');
}

test('initProject 创建 project.json/PROJECT.md 并登记全局', () => {
  const cwd = makeWorkspace();
  const project = initProject(cwd, {
    title: '机械颤振早期预警',
    objective: '建立可复现的颤振特征与预警流程',
    tags: ['vibration', 'baseline'],
    milestones: [{ title: '完成数据基线', status: 'active' }],
  });

  assert.match(project.id, /^proj-[A-Za-z0-9_-]+$/);
  assert.equal(project.title, '机械颤振早期预警');
  assert.equal(project.objective, '建立可复现的颤振特征与预警流程');
  assert.equal(project.status, 'active');
  assert.deepEqual(project.tags, ['vibration', 'baseline']);
  assert.equal(project.milestones.length, 1);
  assert.equal(project.milestones[0].title, '完成数据基线');
  assert.match(project.milestones[0].id, /^[A-Za-z0-9_-]+$/);
  assert.equal(project.schemaVersion, 1);
  assert.equal(project.vaultDir, path.join(cwd, '.research-forge'));

  const jsonPath = path.join(project.vaultDir, 'project.json');
  const markdownPath = path.join(project.vaultDir, 'PROJECT.md');
  assert.equal(fs.existsSync(jsonPath), true);
  assert.equal(fs.existsSync(markdownPath), true);
  assert.deepEqual(readJson(jsonPath), project);
  assert.match(fs.readFileSync(markdownPath, 'utf8'), /机械颤振早期预警/);
  assert.match(fs.readFileSync(markdownPath, 'utf8'), /建立可复现的颤振特征与预警流程/);

  const registry = readJson(registryPath());
  assert.equal(registry.schemaVersion, 1);
  assert.equal(registry.projects.length, 1);
  assert.equal(registry.projects[0].id, project.id);
  assert.equal(registry.projects[0].vaultDir, project.vaultDir);
  assert.equal(registry.projects[0].title, project.title);
  assert.equal(typeof registry.projects[0].lastOpenedAt, 'string');
  assert.deepEqual(listProjects(), [project]);
});

test('loadProject 从本地恢复；新目录通过 openProject 后从 project-ref 恢复', () => {
  const sourceCwd = makeWorkspace('source');
  const project = initProject(sourceCwd, {
    title: '跨目录项目',
    objective: '验证项目引用与全局注册表',
  });

  assert.deepEqual(loadProject(sourceCwd), project);

  const otherCwd = makeWorkspace('other');
  assert.equal(loadProject(otherCwd), null);
  const opened = openProject(otherCwd, project.id);
  assert.deepEqual(opened, project);

  const refPath = path.join(otherCwd, '.research-forge', 'project-ref.json');
  assert.deepEqual(readJson(refPath), { projectId: project.id });
  assert.deepEqual(loadProject(otherCwd), project);
  assert.deepEqual(resolveProjectContext(otherCwd), {
    project,
    vaultDir: project.vaultDir,
  });
});

test('resolveProjectVaultDir 指向项目真实 vault，无项目时回退原 vault', () => {
  const cwd = makeWorkspace();
  assert.equal(resolveProjectVaultDir(cwd), resolveVaultDir(cwd));
  assert.equal(resolveProjectContext(cwd), null);

  const fileCwd = path.join(tempRoot, 'not-a-directory');
  fs.writeFileSync(fileCwd, 'not a directory', 'utf8');
  assert.equal(resolveProjectVaultDir(fileCwd), resolveVaultDir(fileCwd));

  const project = initProject(cwd, {
    title: 'Vault 定向',
    objective: '确保现有工具可逐步接入项目库',
  });
  assert.equal(resolveProjectVaultDir(cwd), project.vaultDir);

  const otherCwd = makeWorkspace('other');
  openProject(otherCwd, project.id);
  assert.equal(resolveProjectVaultDir(otherCwd), project.vaultDir);
});

test('saveProject 原子更新 JSON/Markdown，损坏文件报错', () => {
  const cwd = makeWorkspace();
  const project = initProject(cwd, {
    title: '原子更新',
    objective: '验证 JSON 与 Markdown 同步更新',
  });
  const jsonPath = path.join(project.vaultDir, 'project.json');
  const markdownPath = path.join(project.vaultDir, 'PROJECT.md');

  project.title = '原子更新（已完成）';
  project.currentFocus = '检查双文件一致性';
  assert.equal(saveProject(project), jsonPath);
  assert.equal(readJson(jsonPath).title, '原子更新（已完成）');
  assert.match(fs.readFileSync(markdownPath, 'utf8'), /原子更新（已完成）/);
  assert.match(fs.readFileSync(markdownPath, 'utf8'), /检查双文件一致性/);
  assert.deepEqual(
    fs.readdirSync(project.vaultDir).filter((name) => name.endsWith('.tmp')),
    [],
  );

  fs.writeFileSync(jsonPath, '{broken json', 'utf8');
  assert.throws(() => loadProject(cwd), { code: 'INVALID_JSON' });
  assert.throws(() => saveProject(project), { code: 'INVALID_JSON' });
  assert.equal(fs.readFileSync(jsonPath, 'utf8'), '{broken json');
});

test('非法 project-ref（未注册 projectId/任意 vaultDir）被拒绝', () => {
  const sourceCwd = makeWorkspace('source');
  const project = initProject(sourceCwd, {
    title: '引用安全',
    objective: '拒绝未注册项目与任意路径引用',
  });
  const otherCwd = makeWorkspace('other');
  const refPath = path.join(otherCwd, '.research-forge', 'project-ref.json');

  writeJson(refPath, { projectId: 'proj-not-registered' });
  assert.throws(() => loadProject(otherCwd), { code: 'PROJECT_NOT_REGISTERED' });

  writeJson(refPath, { projectId: project.id, vaultDir: path.join(tempRoot, 'arbitrary') });
  assert.throws(() => loadProject(otherCwd), { code: 'INVALID_PROJECT_REF' });

  writeJson(refPath, { projectId: '../escape' });
  assert.throws(() => loadProject(otherCwd));
});

test('appendProjectTimeline 持久化并按时间渲染', () => {
  const cwd = makeWorkspace();
  const project = initProject(cwd, {
    title: '时间线项目',
    objective: '验证事件追加与最近时间线渲染',
  });
  project.currentFocus = '保留调用方焦点';

  const withOlder = appendProjectTimeline(project, {
    type: 'milestone',
    title: '较早里程碑',
    summary: '先完成数据检查',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(withOlder.timeline.length, 1);
  assert.equal(withOlder.currentFocus, '保留调用方焦点');
  assert.match(withOlder.timeline[0].id, /^[A-Za-z0-9_-]+$/);
  assert.equal(withOlder.timeline[0].createdAt, '2026-01-01T00:00:00.000Z');

  const withNewer = appendProjectTimeline(withOlder, {
    type: 'decision',
    title: '较新决策',
    summary: '随后确定基线方案',
    createdAt: '2026-01-03T00:00:00.000Z',
  });
  assert.equal(withNewer.timeline.length, 2);
  assert.deepEqual(loadProject(cwd), withNewer);

  const markdown = renderProjectMarkdown(withNewer);
  assert.match(markdown, /较新决策/);
  assert.match(markdown, /较早里程碑/);
  assert.ok(markdown.indexOf('较新决策') < markdown.indexOf('较早里程碑'));
});

test('并发 saveProject 不丢 timeline', async () => {
  const cwd = makeWorkspace();
  initProject(cwd, {
    title: '并发时间线',
    objective: '验证跨进程锁与时间线合并',
  });
  const titles = Array.from({ length: 8 }, (_, index) => `并发事件-${index + 1}`);

  await Promise.all(titles.map((title) => new Promise((resolve, reject) => {
    const payload = JSON.stringify({ moduleUrl: projectStoreUrl, cwd, title });
    const script = [
      `const payload = ${payload};`,
      'const { randomUUID } = await import("node:crypto");',
      'const { loadProject, saveProject } = await import(payload.moduleUrl);',
      'const project = loadProject(payload.cwd);',
      'project.timeline.push({ id: `timeline-${randomUUID()}`, type: "test", title: payload.title, summary: "并发写入", createdAt: new Date().toISOString() });',
      'saveProject(project);',
    ].join('\n');
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: packageRoot,
      env: process.env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`child exited ${code}: ${stderr}`));
    });
  })));

  const reloaded = loadProject(cwd);
  assert.equal(reloaded.timeline.length, titles.length);
  assert.deepEqual(
    reloaded.timeline.map((entry) => entry.title).sort(),
    [...titles].sort(),
  );
});

test('路径穿越与非法 ID 被拒绝', () => {
  const cwd = makeWorkspace();
  const project = initProject(cwd, {
    title: '路径安全',
    objective: '拒绝非法项目 ID 与相对 vault 路径',
  });
  const otherCwd = makeWorkspace('other');

  assert.throws(() => saveProject({ ...project, id: '../escape' }), { code: 'INVALID_INPUT' });
  assert.throws(() => registerProject({ ...project, id: 'bad/id' }), { code: 'INVALID_INPUT' });
  assert.throws(() => openProject(otherCwd, '../escape'), { code: 'INVALID_INPUT' });
  assert.throws(
    () => saveProject({ ...project, vaultDir: '../outside' }),
    { code: 'INVALID_PROJECT' },
  );
  const traversingVault = `${tempRoot}${path.sep}nested${path.sep}..${path.sep}outside`;
  assert.throws(
    () => saveProject({ ...project, vaultDir: traversingVault }),
    { code: 'INVALID_PROJECT' },
  );
  assert.equal(fs.existsSync(path.join(tempRoot, 'escape.json')), false);
  assert.equal(fs.existsSync(path.join(tempRoot, 'outside')), false);
});

test('listProjects 按 lastOpenedAt 倒序返回完整项目', () => {
  const firstCwd = makeWorkspace('first');
  const secondCwd = makeWorkspace('second');
  const first = initProject(firstCwd, { title: '第一个项目', objective: '排序验证一' });
  const second = initProject(secondCwd, { title: '第二个项目', objective: '排序验证二' });
  const registry = readJson(registryPath());
  registry.projects.find((entry) => entry.id === first.id).lastOpenedAt = '2026-01-01T00:00:00.000Z';
  registry.projects.find((entry) => entry.id === second.id).lastOpenedAt = '2026-01-02T00:00:00.000Z';
  writeJson(registryPath(), registry);

  assert.deepEqual(listProjects().map((project) => project.id), [second.id, first.id]);
});

test('openProject 拒绝被不同 ID 的本地项目遮蔽且不改 project-ref', () => {
  const source = makeWorkspace('source');
  const remote = initProject(source, { title: '全局项目', objective: '跨目录打开' });
  const localCwd = makeWorkspace('local');
  const local = initProject(localCwd, { title: '本地项目', objective: '必须保留本地绑定' });
  const before = readJson(registryPath()).projects.find((entry) => entry.id === remote.id).lastOpenedAt;

  assert.throws(() => openProject(localCwd, remote.id), { code: 'PROJECT_ALREADY_EXISTS' });
  assert.deepEqual(loadProject(localCwd), local);
  assert.equal(fs.existsSync(path.join(localCwd, '.research-forge', 'project-ref.json')), false);
  assert.equal(readJson(registryPath()).projects.find((entry) => entry.id === remote.id).lastOpenedAt, before);
});

test('openProject 同 ID 本地项目更新 lastOpenedAt 并返回本地项目', () => {
  const cwd = makeWorkspace();
  const local = initProject(cwd, { title: '本地项目', objective: '重复打开' });
  const registry = readJson(registryPath());
  registry.projects[0].lastOpenedAt = '2026-01-01T00:00:00.000Z';
  writeJson(registryPath(), registry);

  const opened = openProject(cwd, local.id);

  assert.deepEqual(opened, local);
  assert.equal(fs.existsSync(path.join(cwd, '.research-forge', 'project-ref.json')), false);
  assert.ok(Date.parse(readJson(registryPath()).projects[0].lastOpenedAt) > Date.parse('2026-01-01T00:00:00.000Z'));
});

test('updateProject 在锁内基于最新项目变更且只保存一次', (t) => {
  const cwd = makeWorkspace();
  const stale = initProject(cwd, { title: '原子更新', objective: '防止陈旧覆盖' });
  updateProject(stale, (current) => { current.currentFocus = '并发写入的焦点'; });
  let saves = 0;
  const originalWrite = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (filePath, ...args) => {
    if (String(filePath).startsWith(`${path.join(stale.vaultDir, 'project.json')}.`)) saves += 1;
    return originalWrite(filePath, ...args);
  });

  const updated = updateProject(stale, (current) => {
    current.blockers = ['最新阻塞'];
    current.nextActions = [{
      id: 'action-latest', title: '最新行动', reason: '', firstStep: '', expectedOutput: '',
      risk: '', estimatedTokens: 1, status: 'pending',
    }];
  }, { event: { type: 'test', title: '原子事件', summary: '与其他变更共存' } });

  assert.equal(saves, 1);
  assert.equal(updated.currentFocus, '并发写入的焦点');
  assert.deepEqual(updated.blockers, ['最新阻塞']);
  assert.equal(updated.nextActions[0].id, 'action-latest');
  assert.equal(updated.timeline.length, 1);
  assert.deepEqual(loadProject(cwd), updated);
});

test('readProjectIfExists 不使用 existsSync，权限错误抛 StorageError', (t) => {
  const cwd = makeWorkspace();
  const project = initProject(cwd, { title: '权限检查', objective: '验证读取错误不被吞掉' });
  const projectJsonPath = path.join(project.vaultDir, 'project.json');
  const originalLstat = fs.lstatSync;
  const originalExistsSync = fs.existsSync;
  let projectLstatCalls = 0;
  t.mock.method(fs, 'lstatSync', (candidate, ...args) => {
    if (path.resolve(String(candidate)) === projectJsonPath && ++projectLstatCalls >= 2) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return originalLstat(candidate, ...args);
  });
  t.mock.method(fs, 'existsSync', (candidate, ...args) => {
    if (path.resolve(String(candidate)) === projectJsonPath) return false;
    return originalExistsSync(candidate, ...args);
  });

  assert.throws(() => loadProject(cwd), {
    name: 'StorageError',
    code: 'STORAGE_READ_FAILED',
  });
});

test('readProjectRef 不使用 existsSync，权限错误抛 StorageError', (t) => {
  const cwd = makeWorkspace();
  const refPath = path.join(cwd, '.research-forge', 'project-ref.json');
  fs.mkdirSync(path.dirname(refPath), { recursive: true });
  const originalLstat = fs.lstatSync;
  const originalExistsSync = fs.existsSync;
  let refLstatCalls = 0;
  t.mock.method(fs, 'lstatSync', (candidate, ...args) => {
    if (path.resolve(String(candidate)) === refPath && ++refLstatCalls >= 2) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return originalLstat(candidate, ...args);
  });
  t.mock.method(fs, 'existsSync', (candidate, ...args) => {
    if (path.resolve(String(candidate)) === refPath) return false;
    return originalExistsSync(candidate, ...args);
  });

  assert.throws(() => loadProject(cwd), {
    name: 'StorageError',
    code: 'STORAGE_READ_FAILED',
  });
});

test('loadProject 在 cwd 不是目录时返回 null', (t) => {
  const cwd = makeWorkspace();
  const originalStat = fs.statSync;
  const originalLstat = fs.lstatSync;
  t.mock.method(fs, 'statSync', (candidate, ...args) => {
    if (path.resolve(String(candidate)) === cwd) return { isDirectory: () => false };
    return originalStat(candidate, ...args);
  });
  t.mock.method(fs, 'lstatSync', (candidate, ...args) => {
    if (path.resolve(String(candidate)) === path.join(cwd, '.research-forge')) {
      throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
    }
    return originalLstat(candidate, ...args);
  });

  assert.equal(loadProject(cwd), null);
});
