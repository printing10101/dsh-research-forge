import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const roots = ['lib', 'scripts', 'test'];
const sourceExtensions = new Set(['.js', '.mjs']);

function collectSourceFiles(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(entryPath));
    } else if (entry.isFile() && sourceExtensions.has(path.extname(entry.name))) {
      files.push(entryPath);
    }
  }
  return files;
}

const files = roots
  .map((root) => path.join(packageRoot, root))
  .flatMap((root) => fs.existsSync(root) ? collectSourceFiles(root) : [])
  .sort();

let failures = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], {
    encoding: 'utf8',
  });
  if (result.error || result.status !== 0) {
    failures += 1;
    process.stderr.write(`Syntax check failed: ${path.relative(packageRoot, file)}\n`);
    if (result.error) process.stderr.write(`${result.error.message}\n`);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.stdout) process.stdout.write(result.stdout);
  }
}

if (failures > 0) {
  process.stderr.write(`\n${failures} file(s) failed syntax checks.\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`Syntax checks passed for ${files.length} file(s).\n`);
}
