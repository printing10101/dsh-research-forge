import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, default as childProcess } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { apply } from '../lib/index.js';

import * as storage from '../lib/core/storage.js';
import * as goalEngine from '../lib/core/goal-engine.js';
import { buildAuditCard } from '../lib/core/audit-engine.js';
import { validateAuditPaperInput, validateGoalStatusInput } from '../lib/core/input-validation.js';
import { captureGitSnapshot } from '../lib/core/git-probe.js';
import { createGoalReviewTool } from '../lib/tools/goal-review.js';
import { createGoalStatusTool } from '../lib/tools/goal-status.js';
import { createGoalUsageTool } from '../lib/tools/goal-usage.js';
import { createPersistentGoal } from '../lib/core/goal-engine.js';

let root;
let previousDataDir;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-final-'));
  previousDataDir = process.env.DSH_RESEARCH_FORGE_DATA;
  process.env.DSH_RESEARCH_FORGE_DATA = path.join(root, 'global');
});
afterEach(() => {
  if (previousDataDir === undefined) delete process.env.DSH_RESEARCH_FORGE_DATA;
  else process.env.DSH_RESEARCH_FORGE_DATA = previousDataDir;
  fs.rmSync(root, { recursive: true, force: true });
});
function workspace() { const cwd = path.join(root, 'workspace'); fs.mkdirSync(cwd); return cwd; }
function exec(cwd, id) { return { agent: { session: { header: { cwd, id } } } }; }
function goal(cwd, id, extra = {}) {
  return createPersistentGoal({ cwd, sessionId: id, title: '目标', objective: '推进', ...extra });
}
function review(extra = {}) {
  return { noveltyAndFraming: 20, methodologyRigor: 20, experimentAndLeakage: 20,
    writingAndFigures: 12, reproducibility: 8, criticalFlaws: [], summary: '通过', ...extra };
}
function link(t, target, linkPath, type) {
  try { fs.symlinkSync(target, linkPath, type); }
  catch (e) { if (['EPERM', 'EACCES', 'ENOSYS'].includes(e.code)) { t.skip(`链接不可用: ${e.code}`); return false; } throw e; }
  return true;
}
async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath)) {
    if (Date.now() >= deadline) throw new Error(`等待文件超时：${filePath}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('vault 根链接在 listRecords 与读取时被拒绝', (t) => {
  const outside = path.join(root, 'outside'); fs.mkdirSync(path.join(outside, 'goals'), { recursive: true });
  const cwd = workspace(); const vault = path.join(cwd, '.research-forge');
  if (!link(t, outside, vault, process.platform === 'win32' ? 'junction' : 'dir')) return;
  assert.throws(() => storage.listRecords(vault, 'goals'), { code: 'PATH_OUTSIDE_VAULT' });
  assert.throws(() => storage.loadRecord(vault, 'goals', 'x'), { code: 'PATH_OUTSIDE_VAULT' });
});
test('listRecords 拒绝 collection 链接', (t) => {
  const vault = path.join(root, 'vault'); fs.mkdirSync(vault);
  const outside = path.join(root, 'outside'); fs.mkdirSync(outside);
  if (!link(t, outside, path.join(vault, 'goals'), process.platform === 'win32' ? 'junction' : 'dir')) return;
  assert.throws(() => storage.listRecords(vault, 'goals'), { code: 'PATH_OUTSIDE_VAULT' });
});
test('listRecords 拒绝 collection 与单文件链接', (t) => {
  const vault = path.join(root, 'vault'); fs.mkdirSync(path.join(vault, 'goals'), { recursive: true });
  const outside = path.join(root, 'record.json'); fs.writeFileSync(outside, '{"id":"x"}');
  if (!link(t, outside, path.join(vault, 'goals', 'x.json'), 'file')) return;
  assert.throws(() => storage.listRecords(vault, 'goals'), { code: 'PATH_OUTSIDE_VAULT' });
});
test('listRecords 通过 lstat 拒绝单文件 reparse point', (t) => {
  const vault = path.join(root, 'vault'); fs.mkdirSync(path.join(vault, 'goals'), { recursive: true });
  const filePath = path.join(vault, 'goals', 'x.json'); fs.writeFileSync(filePath, '{"id":"x"}');
  const original = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (candidate, ...args) => {
    const stat = original(candidate, ...args);
    if (path.resolve(String(candidate)) === filePath) stat.isSymbolicLink = () => true;
    return stat;
  });
  assert.throws(() => storage.listRecords(vault, 'goals'), { code: 'PATH_OUTSIDE_VAULT' });
});
test('saveRecord JSON 写失败恢复新写入的旧 Markdown', (t) => {
  const vault = path.join(root, 'vault');
  storage.saveRecord(vault, 'goals', { id: 'x' }, 'old-md');
  const original = fs.renameSync; const order = [];
  t.mock.method(fs, 'renameSync', (src, dst) => {
    order.push(path.extname(String(dst)));
    if (String(dst).endsWith('.json')) throw Object.assign(new Error('fail'), { code: 'EIO' });
    return original(src, dst);
  });
  assert.throws(() => storage.saveRecord(vault, 'goals', { id: 'x' }, 'new-md'), { code: 'STORAGE_WRITE_FAILED' });
  assert.deepEqual(order, ['.md', '.json', '.md']);
  assert.equal(fs.readFileSync(path.join(vault, 'goals', 'x.md'), 'utf8'), 'old-md');
  assert.equal(storage.loadRecord(vault, 'goals', 'x').id, 'x');
});
test('原子写检测父目录替换并失败', (t) => {
  const dir = path.join(root, 'parent'); fs.mkdirSync(dir);
  const target = path.join(dir, 'x.json'); fs.writeFileSync(target, 'old');
  const original = fs.renameSync; let replaced = false;
  t.mock.method(fs, 'renameSync', (src, dst) => {
    if (!replaced) { replaced = true; fs.renameSync(dir, `${dir}-old`); fs.mkdirSync(dir); }
    return original(src, dst);
  });
  assert.throws(() => storage.writeJsonAtomic(target, { x: 1 }), { code: 'STORAGE_WRITE_FAILED' });
  assert.equal(fs.readFileSync(path.join(`${dir}-old`, 'x.json'), 'utf8'), 'old');
});
test('normalizeGoalBudget 拒绝所有非法已有预算计数与时间字段', () => {
  const invalid = { maxTokens: -1, maxDurationMs: Infinity, maxCost: NaN, maxSteerFailures: 0,
    maxIterations: 201, tokensUsed: -1, costUsed: Infinity, steerCount: '1',
    consecutiveSteerFailures: 1.5, startedAt: 'bad', lastSteerAt: 'bad' };
  for (const [field, value] of Object.entries(invalid)) {
    assert.throws(() => goalEngine.normalizeGoalBudget({ id: 'x', createdAt: '2026-01-01T00:00:00Z', [field]: value }),
      { code: 'INVALID_GOAL_BUDGET' }, field);
  }
});
test('minReviewScore=0 保留且 maxIterations 必须 1-200 整数', () => {
  const cwd = workspace();
  assert.equal(goal(cwd, 'zero', { minReviewScore: 0 }).minReviewScore, 0);
  assert.equal(goal(cwd, 'one', { maxIterations: 1 }).maxIterations, 1);
  for (const maxIterations of [0, 201, 1.5, NaN]) {
    assert.throws(() => goal(cwd, `bad-${maxIterations}`, { maxIterations }), { code: 'INVALID_GOAL_BUDGET' });
  }
});
test('deliverablePath 相对 goal.cwd 解析为绝对规范化路径', () => {
  const cwd = workspace();
  const g = goal(cwd, 'relative', { deliverablePath: './out/../draft.md' });
  assert.equal(g.deliverablePath, path.join(cwd, 'draft.md'));
  assert.ok(path.isAbsolute(g.deliverablePath));
});
test('core 校验审计枚举、可空布尔与 goal action', () => {
  for (const input of [{ splitStrategy: 'bad' }, { codeAvailability: 'bad' },
    { crossConditionTested: 'false' }, { statisticalTestPresent: 0 }]) {
    assert.throws(() => validateAuditPaperInput({ title: 'x', ...input }), { code: 'INVALID_INPUT' });
  }
  assert.throws(() => validateGoalStatusInput({ action: 'destroy' }), { code: 'INVALID_INPUT' });
});
test('非法 goal action 走 ToolArgsError', async () => {
  await assert.rejects(createGoalStatusTool().execute({ action: 'destroy' }, exec(workspace(), 's')),
    (e) => e.name === 'ToolArgsError' && e.violations.some((v) => v.includes('action')));
});
test('审计自由文本仅规范化精确匹配，不关联反向证据', () => {
  const cwd = workspace();
  const input = { title: 'x', physicalConditions: 'x', splitStrategy: 'random-window',
    evidence: [{ claim: '  No Data Leakage  ', source: 's', locator: 'l', quote: 'none', confidence: 'high' }] };
  const card = buildAuditCard(cwd, input);
  assert.deepEqual(card.findings[0].evidence, []);
  input.evidence[0].claim = ' DATA_LEAKAGE_WINDOW_RANDOM ';
  assert.deepEqual(buildAuditCard(cwd, input).findings[0].evidence, [0]);
});
for (const action of ['checkpoint', 'pause', 'resume', 'cancel']) {
  test(`跨会话显式 goalId 的 ${action} 被拒绝`, async () => {
    const cwd = workspace(); const g = goal(cwd, 'owner');
    if (action === 'resume') goalEngine.transitionGoalState(g, 'paused', { sessionId: 'owner', cwd });
    const before = storage.loadRecord(g.vaultDir, 'goals', g.id);
    const result = await createGoalStatusTool().execute({ action, goalId: g.id, checkpointNote: 'x' }, exec(cwd, 'intruder'));
    assert.match(result.content, /SESSION_MISMATCH/);
    assert.deepEqual(storage.loadRecord(g.vaultDir, 'goals', g.id), before);
  });
}
test('跨会话显式 goalId 的 complete 被拒绝', async () => {
  const cwd = workspace(); const g = goal(cwd, 'owner');
  const before = storage.loadRecord(g.vaultDir, 'goals', g.id);
  const result = await createGoalStatusTool().execute({ action: 'complete', goalId: g.id }, exec(cwd, 'intruder'));
  assert.match(result.content, /SESSION_MISMATCH/);
  assert.deepEqual(storage.loadRecord(g.vaultDir, 'goals', g.id), before);
});
test('跨会话显式 goalId 的 review 与 usage 被拒绝', async () => {
  const cwd = workspace(); const g = goal(cwd, 'owner');
  for (const [tool, args] of [[createGoalReviewTool(), review()], [createGoalUsageTool(), { tokens: 1 }]]) {
    const result = await tool.execute({ ...args, goalId: g.id }, exec(cwd, 'intruder'));
    assert.match(result.content, /SESSION_MISMATCH/);
  }
  const stored = storage.loadRecord(g.vaultDir, 'goals', g.id);
  assert.equal(stored.reviews.length, 0);
  assert.equal(stored.tokensUsed, 0);
});
for (const [name, tool, args] of [
  ['review', createGoalReviewTool(), review()],
  ['usage', createGoalUsageTool(), { tokens: 1 }],
  ['status', createGoalStatusTool(), { action: 'resume' }],
]) {
  test(`跨会话自动查找 ${name} 不回退 cwd`, async () => {
    const cwd = workspace(); const g = goal(cwd, 'owner');
    if (name === 'status') goalEngine.transitionGoalState(g, 'paused', { sessionId: 'owner', cwd });
    const result = await tool.execute(args, exec(cwd, 'intruder'));
    assert.doesNotMatch(result.content, /已记录|盲评第|已恢复/);
  });
}
test('旧目标空 sessionId 允许首次绑定', async () => {
  const cwd = workspace(); const g = goal(cwd, '');
  const result = await createGoalUsageTool().execute({ goalId: g.id, tokens: 2 }, exec(cwd, 'new-owner'));
  assert.match(result.content, /tokensUsed=2/);
  assert.equal(storage.loadRecord(g.vaultDir, 'goals', g.id).sessionId, 'new-owner');
});
for (const scenario of [
  {
    name: 'review',
    invoke: (g) => goalEngine.evaluateBlindReview(g, review(), { sessionId: 'intruder' }),
  },
  {
    name: 'usage',
    invoke: (g) => goalEngine.recordGoalUsage(g, { sessionId: 'intruder', tokens: 1 }),
  },
  {
    name: 'checkpoint',
    invoke: (g) => goalEngine.checkpointGoal(g, { sessionId: 'intruder', checkpointNote: '越权' }),
  },
  {
    name: 'transition',
    invoke: (g, cwd) => goalEngine.transitionGoalState(g, 'paused', { sessionId: 'intruder', cwd }),
  },
  {
    name: 'complete',
    prepare: (g) => {
      fs.writeFileSync(g.deliverablePath, 'complete bytes', 'utf8');
      goalEngine.evaluateBlindReview(g, review());
    },
    invoke: (g, cwd) => goalEngine.completeGoal(g, { sessionId: 'intruder', cwd }),
  },
]) {
  test(`core ${scenario.name} 在 per-goal 锁内复验并拒绝跨会话`, () => {
    const cwd = workspace();
    const g = goal(cwd, 'owner', scenario.name === 'complete'
      ? { deliverablePath: path.join(cwd, 'draft.md') }
      : {});
    scenario.prepare?.(g, cwd);
    const stale = storage.loadRecord(g.vaultDir, 'goals', g.id);
    stale.sessionId = '';
    const before = storage.loadRecord(g.vaultDir, 'goals', g.id);

    assert.throws(() => scenario.invoke(stale, cwd), { code: 'SESSION_MISMATCH' });
    assert.deepEqual(storage.loadRecord(g.vaultDir, 'goals', g.id), before);
  });
}
test('两个并发会话绑定旧目标时只有一个成功', { timeout: 15000 }, async () => {
  const cwd = workspace();
  const g = goal(cwd, '');
  const gatePath = path.join(root, 'session-bind-gate');
  const moduleUrl = new URL('../lib/core/goal-engine.js', import.meta.url).href;
  const storageUrl = new URL('../lib/core/storage.js', import.meta.url).href;
  const source = `
    import fs from 'node:fs';
    import { loadRecord } from ${JSON.stringify(storageUrl)};
    import { recordGoalUsage } from ${JSON.stringify(moduleUrl)};
    const [vault, id, sessionId, readyPath, gatePath, resultPath] = process.argv.slice(1);
    fs.writeFileSync(readyPath, 'ready');
    while (!fs.existsSync(gatePath)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    const goal = loadRecord(vault, 'goals', id);
    goal.sessionId = '';
    try {
      recordGoalUsage(goal, { sessionId, tokens: 1 });
      fs.writeFileSync(resultPath, JSON.stringify({ sessionId, ok: true }));
    } catch (error) {
      fs.writeFileSync(resultPath, JSON.stringify({ sessionId, ok: false, code: error.code }));
    }
  `;
  const workers = ['session-a', 'session-b'].map((sessionId) => {
    const readyPath = path.join(root, `${sessionId}.ready`);
    const resultPath = path.join(root, `${sessionId}.result`);
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, g.vaultDir, g.id, sessionId, readyPath, gatePath, resultPath], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const done = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(stderr)));
    });
    return { sessionId, readyPath, resultPath, done };
  });

  await Promise.all(workers.map((worker) => waitForFile(worker.readyPath)));
  fs.writeFileSync(gatePath, 'go');
  await Promise.all(workers.map((worker) => worker.done));
  const results = workers.map((worker) => JSON.parse(fs.readFileSync(worker.resultPath, 'utf8')));
  assert.equal(results.filter((result) => result.ok).length, 1);
  const rejected = results.find((result) => !result.ok);
  assert.equal(rejected.code, 'SESSION_MISMATCH');
  const stored = storage.loadRecord(g.vaultDir, 'goals', g.id);
  assert.equal(stored.sessionId, results.find((result) => result.ok).sessionId);
  assert.equal(stored.tokensUsed, 1);
});
test('Git 快照禁用 fsmonitor 与 untracked cache 并禁止可选锁', (t) => {
  const calls = [];
  const original = childProcess.execFileSync;
  t.mock.method(childProcess, 'execFileSync', (file, args, options) => {
    calls.push({ args, options });
    return args[0] === 'rev-parse' ? 'a'.repeat(40) : '';
  });
  syncBuiltinESMExports();
  t.after(() => { childProcess.execFileSync = original; syncBuiltinESMExports(); });
  captureGitSnapshot(workspace());
  assert.ok(calls.length > 0);
  for (const { args, options } of calls) {
    assert.deepEqual(args.slice(0, 4), ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false']);
    assert.equal(options.env.GIT_OPTIONAL_LOCKS, '0');
  }
});
test('stale lock 原子 quarantine 回收且不删除新锁', (t) => {
  const lockPath = path.join(root, 'goal.lock');
  fs.mkdirSync(lockPath);
  fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({ pid: 999999, hostname: os.hostname(), token: 'dead' }));
  const original = fs.renameSync; let injected = false; const seen = [];
  t.mock.method(fs, 'renameSync', (src, dst) => {
    if (!injected && String(src) === lockPath) {
      injected = true;
      original(src, dst);
      fs.mkdirSync(src);
      fs.writeFileSync(path.join(src, 'owner.json'), JSON.stringify({ pid: process.pid, hostname: os.hostname(), token: 'new' }));
      return;
    }
    if (String(src) === lockPath) seen.push(String(dst));
    return original(src, dst);
  });
  let ran = false;
  assert.throws(() => storage.withFileLock(lockPath, () => { ran = true; }, { timeoutMs: 20, retryMs: 2 }), { code: 'LOCK_TIMEOUT' });
  assert.equal(injected, true);
  assert.equal(ran, false);
  assert.ok(seen.every((dst) => dst !== lockPath && dst.includes('quarantine')));
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(fs.readdirSync(root).some((name) => name.includes('quarantine')), false);
});
test('stale lock rename 后 token 不一致且原位为空时恢复新锁', (t) => {
  const lockPath = path.join(root, 'restore-goal.lock');
  fs.mkdirSync(lockPath);
  fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({
    pid: 999999,
    hostname: os.hostname(),
    token: 'dead-owner',
  }));
  const originalRename = fs.renameSync;
  let injected = false;
  t.mock.method(fs, 'renameSync', (src, dst, ...args) => {
    if (!injected && String(src) === lockPath && String(dst).includes('.quarantine-')) {
      injected = true;
      fs.rmSync(lockPath, { recursive: true, force: true });
      fs.mkdirSync(lockPath);
      fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({
        pid: process.pid,
        hostname: os.hostname(),
        token: 'new-owner',
      }));
    }
    return originalRename(src, dst, ...args);
  });

  assert.throws(
    () => storage.withFileLock(lockPath, () => assert.fail('新锁不应被回收'), { timeoutMs: 30, retryMs: 2 }),
    { code: 'LOCK_TIMEOUT' },
  );
  assert.equal(injected, true);
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8')).token, 'new-owner');
  assert.equal(fs.readdirSync(root).some((name) => name.includes('quarantine')), false);
});
test('两个 stale-lock reclaimer 交错时不会隔离新锁', { timeout: 15000 }, async () => {
  const lockPath = path.join(root, 'contended-goal.lock');
  const coordDir = path.join(root, 'reaper-coordination');
  fs.mkdirSync(coordDir);
  fs.mkdirSync(lockPath);
  fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({
    pid: 999999,
    hostname: os.hostname(),
    token: 'dead-owner',
  }));
  const storageUrl = new URL('../lib/core/storage.js', import.meta.url).href;
  const source = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { withFileLock } from ${JSON.stringify(storageUrl)};
    const [lockPath, worker, coordDir] = process.argv.slice(1);
    const marker = (name) => path.join(coordDir, worker + '-' + name);
    const waitFor = (filePath) => {
      while (!fs.existsSync(filePath)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    };
    const originalReadFileSync = fs.readFileSync;
    fs.readFileSync = function (candidate, ...args) {
      const result = originalReadFileSync.call(this, candidate, ...args);
      if (String(candidate) === path.join(lockPath, 'owner.json') && String(result).includes('dead-owner')) {
        fs.writeFileSync(marker('read'), 'ready');
        waitFor(path.join(coordDir, worker + '-read-go'));
      }
      return result;
    };
    const originalRenameSync = fs.renameSync;
    fs.renameSync = function (src, dst, ...args) {
      if (String(src) === lockPath && String(dst).includes('.quarantine-')) {
        if (worker === 'a') {
          const result = originalRenameSync.call(this, src, dst, ...args);
          fs.writeFileSync(marker('renamed'), 'ready');
          waitFor(path.join(coordDir, 'a-cleanup-go'));
          return result;
        }
        fs.writeFileSync(marker('before-rename'), 'ready');
        waitFor(path.join(coordDir, 'b-rename-go'));
      }
      return originalRenameSync.call(this, src, dst, ...args);
    };
    try {
      withFileLock(lockPath, () => fs.writeFileSync(marker('operation'), 'ran'), { timeoutMs: 500, retryMs: 5 });
      fs.writeFileSync(marker('result'), JSON.stringify({ ok: true }));
    } catch (error) {
      fs.writeFileSync(marker('result'), JSON.stringify({ ok: false, code: error.code }));
    }
  `;
  const workers = ['a', 'b'].map((worker) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, lockPath, worker, coordDir], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const done = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(stderr)));
    });
    return { worker, done };
  });

  await Promise.all([
    waitForFile(path.join(coordDir, 'a-read')),
    waitForFile(path.join(coordDir, 'b-read')),
  ]);
  fs.writeFileSync(path.join(coordDir, 'a-read-go'), 'go');
  await waitForFile(path.join(coordDir, 'a-renamed'));
  fs.rmSync(lockPath, { recursive: true, force: true });
  fs.mkdirSync(lockPath);
  fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({
    pid: process.pid,
    hostname: os.hostname(),
    token: 'new-owner',
  }));
  fs.writeFileSync(path.join(coordDir, 'b-read-go'), 'go');
  fs.writeFileSync(path.join(coordDir, 'b-rename-go'), 'go');
  fs.writeFileSync(path.join(coordDir, 'a-cleanup-go'), 'go');
  await Promise.all(workers.map((worker) => worker.done));

  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8')).token, 'new-owner');
  assert.equal(fs.readdirSync(root).some((name) => name.includes('quarantine')), false);
});
test('单 goal 并发盲评与用量不丢更新', { timeout: 30000 }, async () => {
  const cwd = workspace(); const g = goal(cwd, 'owner');
  const moduleUrl = new URL('../lib/core/goal-engine.js', import.meta.url).href;
  const source = `
    import { loadRecord } from ${JSON.stringify(new URL('../lib/core/storage.js', import.meta.url).href)};
    import { evaluateBlindReview, recordGoalUsage } from ${JSON.stringify(moduleUrl)};
    const [vault, id, kind, worker] = process.argv.slice(1);
    for (let i = 0; i < 5; i++) {
      const goal = loadRecord(vault, 'goals', id);
      if (kind === 'review') evaluateBlindReview(goal, { noveltyAndFraming:20, methodologyRigor:20, experimentAndLeakage:20, writingAndFigures:12, reproducibility:8, criticalFlaws:[], summary:'ok' });
      else recordGoalUsage(goal, { tokens: 1, cost: 1, note: worker + '-' + i });
    }
  `;
  await Promise.all(['review', 'usage', 'usage'].map((kind, worker) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, g.vaultDir, g.id, kind, String(worker)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = ''; child.stderr.on('data', (c) => { stderr += c; });
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(stderr)));
  })));
  const stored = storage.loadRecord(g.vaultDir, 'goals', g.id);
  assert.equal(stored.reviews.length, 5);
  assert.equal(stored.tokensUsed, 10);
  assert.equal(stored.costUsed, 10);
  assert.equal(stored.usageNotes.length, 10);
});
test('hashFileSha256 打开后复核 fstat 且从同一 fd 读取', (t) => {
  const filePath = path.join(root, 'draft.md'); fs.writeFileSync(filePath, 'abc');
  const originalOpen = fs.openSync; const originalRead = fs.readSync; const fds = [];
  t.mock.method(fs, 'openSync', (...args) => { const fd = originalOpen(...args); fds.push(fd); return fd; });
  t.mock.method(fs, 'readSync', (fd, ...args) => { assert.ok(fds.includes(fd)); return originalRead(fd, ...args); });
  assert.equal(storage.hashFileSha256(filePath), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
test('hashFileSha256 打开后 lstat 与 fstat 身份不一致时拒绝（所有平台）', (t) => {
  const filePath = path.join(root, 'draft.md'); fs.writeFileSync(filePath, 'abc');
  const originalLstat = fs.lstatSync;
  let lstatCalls = 0;
  t.mock.method(fs, 'lstatSync', (candidate, ...args) => {
    const stat = originalLstat(candidate, ...args);
    if (path.resolve(String(candidate)) === filePath && ++lstatCalls === 2) {
      stat.dev = Number(stat.dev) + 1;
      stat.ino = Number(stat.ino) + 1;
    }
    return stat;
  });

  assert.throws(() => storage.hashFileSha256(filePath), { code: 'DELIVERABLE_CHANGED_DURING_READ' });
  assert.equal(lstatCalls, 2);
});
test('hashFileSha256 哈希完成后再次 lstat 并拒绝身份变化', (t) => {
  const filePath = path.join(root, 'draft.md'); fs.writeFileSync(filePath, 'abc');
  const originalLstat = fs.lstatSync;
  let lstatCalls = 0;
  t.mock.method(fs, 'lstatSync', (candidate, ...args) => {
    const stat = originalLstat(candidate, ...args);
    if (path.resolve(String(candidate)) === filePath && ++lstatCalls === 3) {
      stat.dev = Number(stat.dev) + 1;
      stat.ino = Number(stat.ino) + 1;
    }
    return stat;
  });

  assert.throws(() => storage.hashFileSha256(filePath), { code: 'DELIVERABLE_CHANGED_DURING_READ' });
  assert.equal(lstatCalls, 3);
});
test('hashFileSha256 哈希完成后路径不再是普通文件时拒绝', (t) => {
  const filePath = path.join(root, 'draft.md'); fs.writeFileSync(filePath, 'abc');
  const originalLstat = fs.lstatSync;
  let lstatCalls = 0;
  t.mock.method(fs, 'lstatSync', (candidate, ...args) => {
    const stat = originalLstat(candidate, ...args);
    if (path.resolve(String(candidate)) === filePath && ++lstatCalls === 3) stat.isFile = () => false;
    return stat;
  });

  assert.throws(() => storage.hashFileSha256(filePath), { code: 'DELIVERABLE_CHANGED_DURING_READ' });
  assert.equal(lstatCalls, 3);
});
test('单 goal 并发 checkpoint 不丢里程碑', { timeout: 30000 }, async () => {
  const cwd = workspace(); const g = goal(cwd, 'owner');
  const source = `
    import { loadRecord } from ${JSON.stringify(new URL('../lib/core/storage.js', import.meta.url).href)};
    import { checkpointGoal } from ${JSON.stringify(new URL('../lib/core/goal-engine.js', import.meta.url).href)};
    const [vault, id, worker] = process.argv.slice(1);
    for (let i = 0; i < 4; i++) checkpointGoal(loadRecord(vault, 'goals', id), { checkpointNote: worker + '-' + i });
  `;
  await Promise.all(Array.from({ length: 3 }, (_, worker) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, g.vaultDir, g.id, String(worker)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = ''; child.stderr.on('data', (c) => { stderr += c; });
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(stderr)));
  })));
  assert.equal(storage.loadRecord(g.vaultDir, 'goals', g.id).checkpoints.length, 12);
});
test('旧目标并发 review 后默认字段与全部评审都在', { timeout: 30000 }, async () => {
  const cwd = workspace(); const g = goal(cwd, 'owner');
  for (const field of [
    'maxTokens', 'maxDurationMs', 'maxCost', 'maxSteerFailures', 'tokensUsed', 'costUsed',
    'startedAt', 'lastSteerAt', 'consecutiveSteerFailures', 'pauseReason',
  ]) delete g[field];
  storage.saveRecord(g.vaultDir, 'goals', g);
  const source = `
    import { loadRecord } from ${JSON.stringify(new URL('../lib/core/storage.js', import.meta.url).href)};
    import { evaluateBlindReview } from ${JSON.stringify(new URL('../lib/core/goal-engine.js', import.meta.url).href)};
    const [vault, id] = process.argv.slice(1);
    evaluateBlindReview(loadRecord(vault, 'goals', id), { noveltyAndFraming:20, methodologyRigor:20, experimentAndLeakage:20, writingAndFigures:12, reproducibility:8, criticalFlaws:[], summary:'ok' });
  `;
  await Promise.all(Array.from({ length: 2 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, g.vaultDir, g.id], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = ''; child.stderr.on('data', (c) => { stderr += c; });
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(stderr)));
  })));
  const stored = storage.loadRecord(g.vaultDir, 'goals', g.id);
  assert.equal(stored.maxTokens, 200000);
  assert.equal(stored.maxDurationMs, 24 * 60 * 60 * 1000);
  assert.equal(stored.maxCost, 0);
  assert.equal(stored.maxSteerFailures, 3);
  assert.equal(stored.tokensUsed, 0);
  assert.equal(stored.costUsed, 0);
  assert.ok(Number.isFinite(Date.parse(stored.startedAt)));
  assert.equal(stored.lastSteerAt, null);
  assert.equal(stored.consecutiveSteerFailures, 0);
  assert.equal(stored.pauseReason, null);
  assert.equal(stored.reviews.length, 2);
});
test('turn-stopping 完成条件先于预算检查', async () => {
  const cwd = workspace(); const g = goal(cwd, 'owner', { deliverablePath: path.join(cwd, 'draft.md'), maxIterations: 1 });
  fs.writeFileSync(g.deliverablePath, 'done');
  goalEngine.evaluateBlindReview(g, review());
  g.steerCount = 1;
  storage.saveRecord(g.vaultDir, 'goals', g);
  let stop; const warnings = [];
  apply({ tools: { register() {} }, systemPrompt: { section() {}, context() {} },
    on(event, handler) { if (event === 'agent/turn-stopping') stop = handler; }, logger: { warn(message) { warnings.push(message); } } });
  await stop({ agent: { session: { header: { cwd, id: 'owner' } } }, signal: {} });
  assert.equal(storage.loadRecord(g.vaultDir, 'goals', g.id).status, 'active');
  assert.deepEqual(warnings, []);
});
