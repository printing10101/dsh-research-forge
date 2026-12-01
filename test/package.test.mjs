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
      "const core = await import('dsh-research-forge/core'); console.log(JSON.stringify({ keys: Object.keys(core).sort(), projectEngine: typeof core['project-engine']?.collectProjectSnapshot }));",
    ], {
      cwd: packageRoot,
      encoding: 'utf8',
      env: process.env,
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    const imported = JSON.parse(result.stdout.trim());
    assert.deepEqual(imported.keys, [
      'analogy-engine',
      'audit-engine',
      'errors',
      'git-probe',
      'goal-engine',
      'goal-errors',
      'input-validation',
      'project-engine',
      'project-store',
      'provenance',
      'storage',
      'validation',
    ]);
    assert.equal(imported.projectEngine, 'function');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('root entry keeps the DSH plugin contract', () => {
  assert.equal(plugin.name, 'research-forge');
  assert.deepEqual(plugin.inject, ['tools', 'systemPrompt']);
  assert.equal(typeof plugin.apply, 'function');
});

test('plugin registers all 16 tools and project workflow guidance', () => {
  const tools = [];
  let section;
  plugin.apply({
    tools: { register: (tool) => tools.push(tool) },
    systemPrompt: { section: (value) => { section = value; }, context() {} },
    on: () => {},
  });
  assert.equal(tools.length, 16);
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'research_audit_paper', 'research_cross_analogy', 'research_goal_review',
    'research_goal_start', 'research_goal_status', 'research_goal_usage',
    'research_hypothesis_upsert', 'research_lab_log', 'research_lab_query', 'research_leakage_scan',
    'research_project_init', 'research_project_list', 'research_project_next',
    'research_project_open', 'research_project_resume', 'research_project_status',
  ].sort());
  assert.equal(new Set(tools.map((tool) => tool.name)).size, 16);
  assert.match(section.text, /research_project_resume/);
  assert.match(section.text, /research_leakage_scan/);
  assert.match(section.text, /继续|接着做/);
  assert.match(section.text, /行动卡/);
  assert.match(section.text, /自动同步/);
});

test('every package export points to an existing file', () => {
  assert.deepEqual(Object.keys(packageJson.exports).sort(), ['.', './core', './package.json']);
  for (const [subpath, target] of Object.entries(packageJson.exports)) {
    assert.equal(typeof target, 'string', `${subpath} export must be a string`);
    assert.ok(fs.existsSync(path.resolve(packageRoot, target)), `${subpath} target does not exist: ${target}`);
  }
});
