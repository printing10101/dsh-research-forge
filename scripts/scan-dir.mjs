// 开发/演示工具：不经过 DSH，直接扫描任意目录并打印 Markdown 报告。
// 用法：node scripts/scan-dir.mjs <root> <path...> [--max-files N] [--no-passed]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { analyzePythonFiles, buildScanRecord, renderScanMarkdown } from '../lib/core/leakage-rules.js';
import { resolvePython } from '../lib/core/leakage-scan.js';

const args = process.argv.slice(2);
// --from-json <file>：{"root": "...", "paths": [...]}，避免 Windows 控制台对非 ASCII 参数的编码破坏。
const fromJson = args.indexOf('--from-json');
if (fromJson >= 0) {
  const spec = JSON.parse(fs.readFileSync(args[fromJson + 1], 'utf8'));
  args.splice(fromJson, 2, path.resolve(spec.root), ...spec.paths);
}
const maxFilesArg = args.indexOf('--max-files');
const noPassed = args.includes('--no-passed');
const maxFiles = maxFilesArg >= 0 ? Number(args[maxFilesArg + 1]) : 300;
const skip = new Set(maxFilesArg >= 0 ? [maxFilesArg, maxFilesArg + 1] : []);
const positional = args.filter((a, i) => !a.startsWith('--') && !skip.has(i));
const [root, ...paths] = positional;
if (!root || paths.length === 0) {
  process.stderr.write('usage: node scripts/scan-dir.mjs <root> <path...> [--max-files N] [--no-passed]\n');
  process.exit(2);
}

const python = resolvePython();
const started = Date.now();
const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'python', 'ast_dump.py');
const out = spawnSync(python.command, [...python.prefix, script], {
  input: JSON.stringify({ root: path.resolve(root), paths: paths.map((p) => path.resolve(root, p)), maxFiles, maxBytes: 1_048_576 }),
  encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
});
if (out.status !== 0) {
  process.stderr.write(`${out.stderr}\n`);
  process.exit(1);
}
const response = JSON.parse(out.stdout);
const analysis = analyzePythonFiles(response);
const record = buildScanRecord({ root, targets: paths, response, analysis, durationMs: Date.now() - started });
if (noPassed) record.passed = [];
process.stdout.write(`${renderScanMarkdown(record)}\n`);
if (response.errors.length) process.stderr.write(`errors: ${JSON.stringify(response.errors)}\n`);
