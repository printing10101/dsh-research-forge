import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzePythonFiles, renderScanMarkdown } from '../lib/core/leakage-rules.js';
import {
  resolvePython,
  runLeakageScan,
  validateScanOptions,
  validateScanTargets,
} from '../lib/core/leakage-scan.js';
import { ValidationError } from '../lib/core/validation.js';
import { listRecords, resolveVaultDir } from '../lib/core/storage.js';
import { createLeakageScanTool } from '../lib/tools/leakage-scan.js';

const fixturesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'leakage');
const FIXTURES = ['leaky_bearing.py', 'clean_group_pipeline.py', 'resplit_test.py', 'fit_on_test.py'];

let hasPython = true;
try {
  resolvePython();
} catch {
  hasPython = false;
}
const maybe = hasPython ? test : test.skip;

function makeTempWorkspace() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rf-leak-'));
  fs.mkdirSync(path.join(cwd, 'code'));
  for (const name of FIXTURES) fs.copyFileSync(path.join(fixturesDir, name), path.join(cwd, 'code', name));
  return cwd;
}

function makeExec(cwd) {
  return { agent: { session: { header: { cwd, id: 'sess-leakage' } } } };
}

let cwd;
before(() => { cwd = makeTempWorkspace(); });
after(() => { if (cwd) fs.rmSync(cwd, { recursive: true, force: true }); });

test('validateScanTargets 只接受工作目录内存在的 .py 文件或目录', () => {
  const ok = validateScanTargets(cwd, ['code', 'code/leaky_bearing.py']);
  assert.equal(ok.length, 2);
  assert.deepEqual(ok.map((t) => t.kind), ['directory', 'file']);
  assert.throws(() => validateScanTargets(cwd, []), ValidationError);
  assert.throws(() => validateScanTargets(cwd, ['..']), /工作目录内/);
  assert.throws(() => validateScanTargets(cwd, [path.parse(cwd).root]), /工作目录内/);
  assert.throws(() => validateScanTargets(cwd, ['nope.py']), /不存在/);
  fs.writeFileSync(path.join(cwd, 'notes.txt'), 'x');
  assert.throws(() => validateScanTargets(cwd, ['notes.txt']), /只接受/);
});

test('validateScanOptions 限制 maxFiles 范围', () => {
  assert.deepEqual(validateScanOptions({}), { maxFiles: 300 });
  assert.throws(() => validateScanOptions({ maxFiles: 0 }), ValidationError);
  assert.throws(() => validateScanOptions({ maxFiles: 2.5 }), ValidationError);
  assert.throws(() => validateScanOptions({ maxFiles: 5000 }), ValidationError);
});

test('resolvePython 在无解释器时给出可操作的 ValidationError', () => {
  const spawnFailing = () => ({ error: new Error('ENOENT'), status: null, stdout: '' });
  assert.throws(
    () => resolvePython({ env: {}, platform: 'linux', spawnSyncImpl: spawnFailing, refresh: true }),
    (error) => error instanceof ValidationError && /RESEARCH_FORGE_PYTHON/.test(error.message),
  );
  resolvePython({ refresh: true });
});

maybe('runLeakageScan 抓出泄露样本里的全部致命模式', async () => {
  const { record, markdown } = await runLeakageScan({ cwd, targets: ['code/leaky_bearing.py'] });
  const codes = record.findings.map((f) => f.code);
  for (const expected of [
    'WINDOW_SPLIT_WITHOUT_GROUPS',
    'OVERLAPPING_WINDOWS_RANDOM_SPLIT',
    'PREPROCESS_FIT_BEFORE_SPLIT',
    'GROUP_KEY_PRESENT_BUT_UNGROUPED_SPLIT',
    'TUNING_ON_TEST',
    'TEST_SET_RESPLIT_OR_ALIAS',
    'NO_RANDOM_STATE',
  ]) assert.ok(codes.includes(expected), `missing ${expected}: ${codes.join(',')}`);
  assert.equal(record.risk, 'critical');
  const overlap = record.findings.find((f) => f.code === 'OVERLAPPING_WINDOWS_RANDOM_SPLIT');
  assert.match(overlap.detail, /window=1024, stride=512.*50%/);
  const preprocess = record.findings.find((f) => f.code === 'PREPROCESS_FIT_BEFORE_SPLIT');
  assert.match(preprocess.snippet, /fit_transform/);
  assert.ok(record.findings.every((f) => f.detector === 'ast-python' && f.file === 'code/leaky_bearing.py'));
  assert.equal(record.stats.files, 1);
  assert.match(markdown, /🔴 存在致命泄露风险/);
  assert.match(markdown, /`code\/leaky_bearing\.py:\d+`/);
});

maybe('runLeakageScan 对按组划分 + Pipeline 的干净代码不误报', async () => {
  const { record } = await runLeakageScan({ cwd, targets: ['code/clean_group_pipeline.py'] });
  const severe = record.findings.filter((f) => f.severity === 'critical' || f.severity === 'high');
  assert.deepEqual(severe.map((f) => f.code), []);
  assert.equal(record.risk, 'none');
  const passed = record.passed.map((p) => p.code);
  for (const expected of ['GROUP_SPLIT_USED', 'PIPELINE_USED', 'NON_OVERLAPPING_WINDOWS']) {
    assert.ok(passed.includes(expected), `missing passed ${expected}: ${passed.join(',')}`);
  }
});

maybe('runLeakageScan 识别测试集二次切分与测试集参与训练', async () => {
  const resplit = await runLeakageScan({ cwd, targets: ['code/resplit_test.py'] });
  assert.deepEqual(resplit.record.findings.map((f) => f.code), ['TEST_SET_RESPLIT_OR_ALIAS', 'OPAQUE_DATA_RANDOM_SPLIT']);
  assert.equal(resplit.record.risk, 'high');
  const fit = await runLeakageScan({ cwd, targets: ['code/fit_on_test.py'] });
  assert.deepEqual(fit.record.findings.map((f) => f.code), ['TEST_SET_USED_IN_TRAINING', 'OPAQUE_DATA_RANDOM_SPLIT']);
  assert.equal(fit.record.risk, 'critical');
});

maybe('research_leakage_scan 工具：扫描目录、落盘 leakage_scans、可隐藏通过项、拒绝越界路径', async () => {
  const tool = createLeakageScanTool();
  assert.equal(tool.name, 'research_leakage_scan');
  const exec = makeExec(cwd);
  const before = listRecords(resolveVaultDir(cwd), 'leakage_scans').length;
  const result = await tool.execute({ targets: ['code'] }, exec);
  assert.match(result.content, /## 🔬 数据泄露扫描 · 4 个文件/);
  assert.match(result.content, /`code\/leaky_bearing\.py:\d+`/);
  const saved = listRecords(resolveVaultDir(cwd), 'leakage_scans');
  assert.equal(saved.length, before + 1);
  const latest = saved.find((r) => r.stats.files === 4);
  assert.equal(latest.risk, 'critical');
  assert.ok(fs.existsSync(path.join(resolveVaultDir(cwd), 'leakage_scans', `${latest.id}.md`)));

  const hidden = await tool.execute({ targets: ['code'], includePassed: false }, exec);
  assert.doesNotMatch(hidden.content, /### ✅ 已通过的检查/);
  assert.match(hidden.content, /> 规则覆盖/);

  await assert.rejects(() => tool.execute({ targets: ['../'] }, exec), /工作目录内/);
  await assert.rejects(() => tool.execute({ targets: [] }, exec), /non-empty array/);
  await assert.rejects(() => tool.execute({ targets: ['code'], maxFiles: 0 }, exec), /maxFiles/);
});

test('analyzePythonFiles 与 renderScanMarkdown 对空响应保持稳定', () => {
  const empty = analyzePythonFiles({ files: [], errors: [] });
  assert.equal(empty.risk, 'none');
  const record = { ...empty, stats: { files: 0, errors: 0, skipped: 0, findings: 0, passed: 0, durationMs: 12 }, targets: ['nothing'] };
  const markdown = renderScanMarkdown(record);
  assert.match(markdown, /🟢 未发现已知泄露模式/);
  assert.match(markdown, /扫描耗时 0\.0s/);
});
