import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply } from '../lib/index.js';
import {
  ValidationError,
  assertEnum,
  assertRecordId,
  assertText,
  assertTextArray,
  redactPath,
} from '../lib/core/validation.js';
import { ArtifactError } from '../lib/core/errors.js';
import { GoalError } from '../lib/core/goal-errors.js';
import { StorageError } from '../lib/core/storage.js';
import { createPersistentGoal } from '../lib/core/goal-engine.js';
import { buildAuditCard } from '../lib/core/audit-engine.js';
import { runStructuralAnalogy } from '../lib/core/analogy-engine.js';
import { createGoalStartTool } from '../lib/tools/goal-start.js';
import { createGoalReviewTool } from '../lib/tools/goal-review.js';
import { createGoalStatusTool } from '../lib/tools/goal-status.js';
import { createGoalUsageTool } from '../lib/tools/goal-usage.js';
import { createAuditPaperTool } from '../lib/tools/audit-paper.js';
import { createCrossAnalogyTool } from '../lib/tools/cross-analogy.js';
import { createLabLogTool } from '../lib/tools/lab-log.js';
import { createLabQueryTool } from '../lib/tools/lab-query.js';
import { createHypothesisUpsertTool } from '../lib/tools/hypothesis-upsert.js';

let tempRoot;
let previousDataDir;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rf-validation-'));
  previousDataDir = process.env.DSH_RESEARCH_FORGE_DATA;
  process.env.DSH_RESEARCH_FORGE_DATA = path.join(tempRoot, 'global-data');
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.DSH_RESEARCH_FORGE_DATA;
  else process.env.DSH_RESEARCH_FORGE_DATA = previousDataDir;
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function makeWorkspace() {
  const cwd = path.join(tempRoot, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  return cwd;
}

function makeExec(cwd, sessionId = 'validation-session') {
  return { agent: { session: { header: { cwd, id: sessionId } } } };
}

async function assertToolArgsError(promise, field) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.name, 'ToolArgsError');
    assert.equal(error.code, 'INVALID_ARGS');
    assert.ok(
      error.violations.some((violation) => violation.includes(field)),
      `expected violation for ${field}, got: ${error.violations.join('; ')}`,
    );
    return true;
  });
}

function validReview(overrides = {}) {
  return {
    noveltyAndFraming: 20,
    methodologyRigor: 20,
    experimentAndLeakage: 20,
    writingAndFigures: 12,
    reproducibility: 8,
    criticalFlaws: [],
    requiredFixes: [],
    strengths: [],
    summary: '合法盲评摘要。',
    ...overrides,
  };
}

function validEvidence(overrides = {}) {
  return {
    claim: 'DATA_LEAKAGE_WINDOW_RANDOM',
    source: 'Methods',
    locator: 'Page 5',
    quote: 'random window split',
    confidence: 'high',
    ...overrides,
  };
}

test('ValidationError 暴露稳定 code、field 与 reason', () => {
  const error = new ValidationError('title', 'must be at most 200 characters');
  assert.equal(error.name, 'ValidationError');
  assert.equal(error.code, 'INVALID_INPUT');
  assert.equal(error.field, 'title');
  assert.equal(error.reason, 'must be at most 200 characters');
  assert.match(error.message, /title/);
  assert.match(error.message, /must be at most 200 characters/);
});

test('assertText 校验类型、去空白、最小与最大长度并返回规范化值', () => {
  assert.equal(assertText('  title  ', 'title', { max: 10 }), 'title');
  assert.equal(assertText('  title  ', 'title', { max: 10, trim: false }), '  title  ');
  assert.equal(assertText('', 'title', { max: 10, min: 0 }), '');

  assert.throws(
    () => assertText('   ', 'title', { max: 10 }),
    (error) => error instanceof ValidationError && error.field === 'title' && /at least 1/.test(error.reason),
  );
  assert.throws(
    () => assertText('x'.repeat(11), 'title', { max: 10 }),
    (error) => error instanceof ValidationError && error.field === 'title' && /at most 10/.test(error.reason),
  );
  assert.throws(
    () => assertText(42, 'title', { max: 10 }),
    (error) => error instanceof ValidationError && error.field === 'title' && /string/.test(error.reason),
  );
});

test('assertTextArray 校验数组、项数与每项长度且不静默丢弃', () => {
  assert.deepEqual(assertTextArray([' a ', 'b'], 'items', { maxItems: 2, maxItemLength: 5 }), ['a', 'b']);
  assert.deepEqual(assertTextArray([], 'items', { maxItems: 2, maxItemLength: 5 }), []);

  assert.throws(
    () => assertTextArray(['a', 'b', 'c'], 'items', { maxItems: 2, maxItemLength: 5 }),
    (error) => error instanceof ValidationError && error.field === 'items' && /at most 2 items/.test(error.reason),
  );
  assert.throws(
    () => assertTextArray(['a', 'x'.repeat(6)], 'items', { maxItems: 2, maxItemLength: 5 }),
    (error) => error instanceof ValidationError && error.field === 'items[1]' && /at most 5/.test(error.reason),
  );
  assert.throws(
    () => assertTextArray(['a', '   '], 'items', { maxItems: 2, maxItemLength: 5 }),
    (error) => error instanceof ValidationError && error.field === 'items[1]' && /at least 1/.test(error.reason),
  );
});

test('assertEnum 与 assertRecordId 拒绝非法值并接受边界', () => {
  assert.equal(assertEnum('success', 'outcome', ['success', 'negative']), 'success');
  assert.throws(
    () => assertEnum('maybe', 'outcome', ['success', 'negative']),
    (error) => error instanceof ValidationError && error.field === 'outcome' && /one of/.test(error.reason),
  );

  for (const id of ['A_1-x', 'a'.repeat(128)]) {
    assert.equal(assertRecordId(id, 'goalId'), id);
  }
  for (const id of ['', '..', '../escape', 'a/b', 'a b', 'x'.repeat(129), 42]) {
    assert.throws(
      () => assertRecordId(id, 'goalId'),
      (error) => error instanceof ValidationError && error.field === 'goalId',
    );
  }
});

test('redactPath 脱敏直接路径与嵌入错误消息中的用户目录', () => {
  const homeDir = os.homedir();
  const suffix = path.join('private', 'record.json');
  const fullPath = path.join(homeDir, suffix);
  const expected = `~${path.sep}${suffix}`;

  assert.equal(redactPath(fullPath), expected);
  assert.equal(redactPath(`failed to read ${fullPath}`), `failed to read ${expected}`);
  assert.equal(redactPath('relative/path.json'), 'relative/path.json');
});

test('StorageError、ArtifactError、GoalError 的消息与路径字段统一脱敏', () => {
  const fullPath = path.join(os.homedir(), 'private', 'record.json');
  const errors = [
    new StorageError('STORAGE_READ_FAILED', `failed to read ${fullPath}`, fullPath),
    new ArtifactError('ARTIFACT_READ_FAILED', `failed to read ${fullPath}`, { inputPath: fullPath }),
    new GoalError('DELIVERABLE_UNREADABLE', `failed to read ${fullPath}`, { deliverablePath: fullPath }),
  ];

  for (const error of errors) {
    assert.ok(!error.message.includes(os.homedir()), error.message);
    assert.match(error.message, /~/);
  }
  assert.ok(!errors[0].path.includes(os.homedir()));
  assert.ok(!errors[1].inputPath.includes(os.homedir()));
  assert.ok(!errors[2].deliverablePath.includes(os.homedir()));
});

test('core 直接调用超长标题时抛 ValidationError', () => {
  const cwd = makeWorkspace();
  assert.throws(
    () => createPersistentGoal({ cwd, title: 'x'.repeat(201), objective: '合法目标' }),
    (error) => error instanceof ValidationError && error.field === 'title',
  );
});

test('core 直接调用证据过多时抛 ValidationError 且不写审计记录', () => {
  const cwd = makeWorkspace();
  assert.throws(
    () => buildAuditCard(cwd, {
      title: '合法标题',
      physicalConditions: '合法工况',
      splitStrategy: 'random-iid',
      evidence: Array.from({ length: 51 }, () => validEvidence()),
    }),
    (error) => error instanceof ValidationError && error.field === 'evidence',
  );
});

test('core 直接调用超长 problemStatement 时抛 ValidationError', () => {
  const cwd = makeWorkspace();
  assert.throws(
    () => runStructuralAnalogy(cwd, {
      sourceDomain: 'other',
      targetDomain: 'other',
      problemStatement: 'x'.repeat(5001),
    }),
    (error) => error instanceof ValidationError && error.field === 'problemStatement',
  );
});

test('research_goal_start 拒绝超长 title', async () => {
  const cwd = makeWorkspace();
  await assertToolArgsError(
    createGoalStartTool().execute({ title: 'x'.repeat(201), objective: '合法目标' }, makeExec(cwd)),
    'title',
  );
});

test('research_goal_start 拒绝过多 checklist', async () => {
  const cwd = makeWorkspace();
  await assertToolArgsError(
    createGoalStartTool().execute({
      title: '合法标题',
      objective: '合法目标',
      checklist: Array.from({ length: 101 }, (_, index) => `item-${index}`),
    }, makeExec(cwd)),
    'checklist',
  );
});

test('research_goal_review 拒绝超长 summary', async () => {
  const cwd = makeWorkspace();
  const goal = createPersistentGoal({ cwd, title: '合法目标', objective: '合法目标' });
  await assertToolArgsError(
    createGoalReviewTool().execute({ goalId: goal.id, ...validReview({ summary: 'x'.repeat(5001) }) }, makeExec(cwd)),
    'summary',
  );
});

test('research_goal_status 拒绝过多 completedChecklistItems', async () => {
  const cwd = makeWorkspace();
  const goal = createPersistentGoal({ cwd, title: '合法目标', objective: '合法目标' });
  await assertToolArgsError(
    createGoalStatusTool().execute({
      action: 'get',
      goalId: goal.id,
      completedChecklistItems: Array.from({ length: 101 }, (_, index) => `item-${index}`),
    }, makeExec(cwd)),
    'completedChecklistItems',
  );
});

test('research_audit_paper 拒绝过多 evidence', async () => {
  const cwd = makeWorkspace();
  await assertToolArgsError(
    createAuditPaperTool().execute({
      title: '合法标题',
      physicalConditions: '合法工况',
      splitStrategy: 'random-iid',
      evidence: Array.from({ length: 51 }, () => validEvidence()),
    }, makeExec(cwd)),
    'evidence',
  );
});

test('research_cross_analogy 拒绝超长 problemStatement', async () => {
  const cwd = makeWorkspace();
  await assertToolArgsError(
    createCrossAnalogyTool().execute({
      sourceDomain: 'other',
      targetDomain: 'other',
      problemStatement: 'x'.repeat(5001),
    }, makeExec(cwd)),
    'problemStatement',
  );
});

test('research_lab_log 拒绝非法 outcome', async () => {
  const cwd = makeWorkspace();
  await assertToolArgsError(
    createLabLogTool().execute({
      title: '合法实验',
      outcome: 'maybe',
      lessonLearned: '合法复盘',
    }, makeExec(cwd)),
    'outcome',
  );
});

test('research_lab_query 拒绝越界 limit', async () => {
  const cwd = makeWorkspace();
  await assertToolArgsError(createLabQueryTool().execute({ limit: 51 }, makeExec(cwd)), 'limit');
});

test('research_hypothesis_upsert 拒绝非法 linked ID', async () => {
  const cwd = makeWorkspace();
  await assertToolArgsError(
    createHypothesisUpsertTool().execute({
      title: '合法假设',
      linkedAuditIds: ['../escape'],
    }, makeExec(cwd)),
    'linkedAuditIds[0]',
  );
});

test('research_goal_usage 拒绝超长 note', async () => {
  const cwd = makeWorkspace();
  const goal = createPersistentGoal({ cwd, title: '合法目标', objective: '合法目标' });
  await assertToolArgsError(
    createGoalUsageTool().execute({ goalId: goal.id, note: 'x'.repeat(1001) }, makeExec(cwd)),
    'note',
  );
});

test('turn-stopping logger 不输出 steer 异常中的完整用户目录', async () => {
  const cwd = makeWorkspace();
  const sessionId = 'logger-redaction';
  const goal = createPersistentGoal({ cwd, sessionId, title: '合法目标', objective: '合法目标' });
  const warnings = [];
  let turnStopping;
  apply({
    tools: { register() {} },
    systemPrompt: { section() {}, context() {} },
    on(event, handler) {
      if (event === 'agent/turn-stopping') turnStopping = handler;
    },
    logger: { warn(message) { warnings.push(message); } },
  });
  const secretPath = path.join(os.homedir(), 'private', 'steer-secret.txt');
  const agent = {
    session: { header: { cwd, id: sessionId } },
    async steer() { throw new Error(`steer failed while reading ${secretPath}`); },
  };

  await turnStopping({ agent, signal: { aborted: false } });

  assert.ok(warnings.length > 0);
  assert.ok(warnings.every((message) => !message.includes(os.homedir())), warnings.join('\n'));
  assert.ok(warnings.some((message) => message.includes('~')));
  assert.equal(goal.status, 'active');
});
