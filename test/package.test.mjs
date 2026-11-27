import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as plugin from '../lib/index.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const packageJson = JSON.parse(
  fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'),
);

test('core subpath imports without loading any DSH package', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rf-package-'));
  const loaderPath = path.join(tempDir, 'reject-dsh-loader.mjs');
  fs.writeFileSync(loaderPath, [
    "export async function resolve(specifier, context, nextResolve) {",
    "  if (specifier.startsWith('@deepseek-ai/dsh-')) {",
    "    throw new Error(`DSH package must not be loaded by core: ${specifier}`);",
    "  }",
    "  return nextResolve(specifier, context);",
    "}",
  ].join('\n'));

  try {
    const result = spawnSync(process.execPath, [
      '--no-warnings',
      '--loader',
      pathToFileURL(loaderPath).href,
      '--input-type=module',
      '--eval',
      "const core = await import('dsh-research-forge/core'); console.log(JSON.stringify(Object.keys(core).sort()));",
    ], {
      cwd: packageRoot,
      encoding: 'utf8',
      env: process.env,
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.deepEqual(JSON.parse(result.stdout.trim()), [
      'analogy-engine',
      'audit-engine',
      'errors',
      'git-probe',
      'goal-engine',
      'goal-errors',
      'input-validation',
      'provenance',
      'storage',
      'validation',
    ]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('root entry keeps the DSH plugin contract', () => {
  assert.equal(plugin.name, 'research-forge');
  assert.deepEqual(plugin.inject, ['tools', 'systemPrompt']);
  assert.equal(typeof plugin.apply, 'function');
});

test('every package export points to an existing file', () => {
  assert.deepEqual(Object.keys(packageJson.exports).sort(), ['.', './core', './package.json']);
  for (const [subpath, target] of Object.entries(packageJson.exports)) {
    assert.equal(typeof target, 'string', `${subpath} export must be a string`);
    assert.ok(fs.existsSync(path.resolve(packageRoot, target)), `${subpath} target does not exist: ${target}`);
  }
});
