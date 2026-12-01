// 泄露扫描运行器：校验目标路径、定位 Python、调用 lib/python/ast_dump.py 取 AST、交给规则引擎。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { analyzePythonFiles, buildScanRecord, renderScanMarkdown } from './leakage-rules.js';
import { ValidationError } from './validation.js';
import { resolveProjectVaultDir } from './project-store.js';
import { makeId, saveRecord, PLUGIN_ROOT } from './storage.js';

export const AST_DUMP_SCRIPT = path.resolve(PLUGIN_ROOT, 'lib', 'python', 'ast_dump.py');
const SCAN_TIMEOUT_MS = 120_000;
const MAX_TARGETS = 20;
const MAX_FILES_LIMIT = 2000;

let cachedPython;

function looksLikePython3(output) {
  return String(output ?? '').trim() === '3';
}

/** 定位可用的 Python 3 解释器：优先 RESEARCH_FORGE_PYTHON，再按平台尝试常见命令。 */
export function resolvePython({ env = process.env, platform = process.platform, spawnSyncImpl = spawnSync, refresh = false } = {}) {
  if (cachedPython && !refresh) return cachedPython;
  const candidates = [];
  if (env.RESEARCH_FORGE_PYTHON && env.RESEARCH_FORGE_PYTHON.trim()) candidates.push([env.RESEARCH_FORGE_PYTHON.trim(), []]);
  if (platform === 'win32') {
    candidates.push(['python', []], ['py', ['-3']]);
  } else {
    candidates.push(['python3', []], ['python', []]);
  }
  for (const [command, prefix] of candidates) {
    try {
      const probe = spawnSyncImpl(command, [...prefix, '-c', 'import sys; print(sys.version_info[0])'], {
        encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (probe.error || probe.status !== 0 || !looksLikePython3(probe.stdout)) continue;
      cachedPython = { command, prefix };
      return cachedPython;
    } catch {
      // 尝试下一个候选
    }
  }
  throw new ValidationError('python', '未找到可用的 Python 3 解释器；请安装 Python 3.8+，或设置环境变量 RESEARCH_FORGE_PYTHON 指向解释器路径。');
}

/** 目标路径只允许落在当前工作目录内；返回绝对路径与展示用的相对路径。 */
export function validateScanTargets(cwd, targets, { realpathSync = fs.realpathSync, statSync = fs.statSync } = {}) {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new ValidationError('targets', '至少提供一个文件或目录');
  }
  if (targets.length > MAX_TARGETS) {
    throw new ValidationError('targets', `一次最多扫描 ${MAX_TARGETS} 个目标`);
  }
  const rootReal = realpathSync(path.resolve(cwd));
  const resolved = [];
  for (const raw of targets) {
    if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > 2048 || raw.includes('\0')) {
      throw new ValidationError('targets', '目标必须是非空字符串路径');
    }
    const abs = path.resolve(cwd, raw.trim());
    const relToRoot = path.relative(path.resolve(cwd), abs);
    if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
      throw new ValidationError('targets', `目标必须位于当前工作目录内：${path.basename(raw)}`);
    }
    let real;
    try {
      real = realpathSync(abs);
    } catch {
      throw new ValidationError('targets', `目标不存在：${raw}`);
    }
    const relReal = path.relative(rootReal, real);
    if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
      throw new ValidationError('targets', `目标经符号链接解析后逃出了工作目录：${path.basename(raw)}`);
    }
    let kind;
    try {
      kind = statSync(real).isDirectory() ? 'directory' : 'file';
    } catch {
      throw new ValidationError('targets', `目标不可读：${raw}`);
    }
    if (kind === 'file' && !/\.(py|pyw)$/i.test(real)) {
      throw new ValidationError('targets', `只接受 .py 文件或目录：${raw}`);
    }
    resolved.push({ abs: real, display: relToRoot.replace(/\\/g, '/') || '.', kind });
  }
  return resolved;
}

export function validateScanOptions(options = {}) {
  const maxFiles = options.maxFiles ?? 300;
  if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > MAX_FILES_LIMIT) {
    throw new ValidationError('maxFiles', `必须是 1–${MAX_FILES_LIMIT} 的整数`);
  }
  return { maxFiles };
}

function runAstDump(python, request) {
  return new Promise((resolve, reject) => {
    const child = spawn(python.command, [...python.prefix, AST_DUMP_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(reject, new ValidationError('python', `AST 解析超过 ${SCAN_TIMEOUT_MS / 1000}s，已中止；请缩小扫描范围或降低 maxFiles。`));
    }, SCAN_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish(reject, new ValidationError('python', `启动 Python 失败：${error.message}`)));
    child.on('close', (code) => {
      if (code !== 0) {
        finish(reject, new ValidationError('python', `AST 解析进程退出码 ${code}：${stderr.trim().split('\n').pop() || 'unknown error'}`));
        return;
      }
      try {
        finish(resolve, JSON.parse(stdout));
      } catch {
        finish(reject, new ValidationError('python', 'AST 解析输出不是合法 JSON'));
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

/** 执行一次扫描并落盘；返回记录与 Markdown。 */
export async function runLeakageScan({ cwd, targets, options = {}, env = process.env, platform = process.platform } = {}) {
  const started = Date.now();
  const validated = validateScanTargets(cwd, targets);
  const { maxFiles } = validateScanOptions(options);
  const python = resolvePython({ env, platform });
  const request = { root: path.resolve(cwd), paths: validated.map((t) => t.abs), maxFiles, maxBytes: 1_048_576 };
  const response = await runAstDump(python, request);
  if (!response || !Array.isArray(response.files)) {
    throw new ValidationError('python', response?.error ? `AST 解析失败：${response.error}` : 'AST 解析返回了空响应');
  }
  const analysis = analyzePythonFiles(response);
  const record = buildScanRecord({
    root: path.resolve(cwd),
    targets: validated.map((t) => t.display),
    response,
    analysis,
    durationMs: Date.now() - started,
  });
  record.id = makeId('lscan');
  const markdown = renderScanMarkdown(record);
  const vaultDir = resolveProjectVaultDir(cwd);
  saveRecord(vaultDir, 'leakage_scans', record, markdown);
  return { record, markdown };
}
