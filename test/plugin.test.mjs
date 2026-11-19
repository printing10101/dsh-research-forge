import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildContinuationSteerPrompt,
  checkGoalCompletion,
  createPersistentGoal,
  evaluateBlindReview,
  findActiveGoal,
} from '../lib/core/goal-engine.js';
import { buildAuditCard } from '../lib/core/audit-engine.js';
import { runStructuralAnalogy } from '../lib/core/analogy-engine.js';
import { clearActiveGoalIndex, listRecords, resolveVaultDir } from '../lib/core/storage.js';

function makeTempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rf-test-'));
}

test('持久化目标：盲评硬伤封顶、未达标拒结项、达标后放行', () => {
  const cwd = makeTempWorkspace();
  const sessionId = `test-sess-${Date.now()}`;

  try {
    const goal = createPersistentGoal({
      cwd,
      sessionId,
      title: '射线焊缝缺陷检测论文初稿',
      objective: '写出完整初稿且内部盲评 >= 80 分',
      deliverablePath: path.join(cwd, 'draft.md'),
      domain: 'ndt-ai',
      minReviewScore: 80,
      maxIterations: 10,
      checklist: ['完成方法章节', '完成防数据泄露核查'],
    });

    assert.equal(goal.status, 'active');
    assert.ok(findActiveGoal({ sessionId, cwd }));

    // 1. 尚未盲评 -> 不允许完成
    let check = checkGoalCompletion(goal);
    assert.equal(check.ok, false);
    assert.ok(check.reasons[0].includes('尚未执行内部盲评'));

    // 2. 第一轮盲评：原始合分 86，但存在 1 个硬伤 -> 应被封顶在 72 分
    const r1 = evaluateBlindReview(goal, {
      deliverableVersion: 'v1',
      noveltyAndFraming: 22,
      methodologyRigor: 22,
      experimentAndLeakage: 20,
      writingAndFigures: 13,
      reproducibility: 9,
      criticalFlaws: ['同一焊缝试件切片后随机划分训练/测试集，存在数据泄露'],
      requiredFixes: ['改为按独立焊缝试件分组划分并重跑基线'],
      summary: '存在严重数据泄露硬伤，必须整改。',
    });
    assert.equal(r1.rawTotal, 86);
    assert.equal(r1.finalScore, 72);
    assert.equal(r1.cappedByCriticalFlaws, true);
    assert.equal(r1.passed, false);

    // 构造自动续跑提示，应包含修改清单和禁止询问用户指令
    goal.steerCount = 1;
    const steer = buildContinuationSteerPrompt(goal);
    assert.ok(steer.includes('禁止停止'));
    assert.ok(steer.includes('按独立焊缝试件分组划分'));

    // 3. 第二轮盲评：消除硬伤且得分 85，并勾选 checklist -> 允许完成
    const r2 = evaluateBlindReview(goal, {
      deliverableVersion: 'v2',
      noveltyAndFraming: 21,
      methodologyRigor: 22,
      experimentAndLeakage: 22,
      writingAndFigures: 12,
      reproducibility: 8,
      criticalFlaws: [],
      requiredFixes: [],
      summary: '已消除数据泄露并补齐跨材料验证，达到发表初稿水准。',
    });
    assert.equal(r2.finalScore, 85);
    assert.equal(r2.passed, true);

    for (const c of goal.checklist) c.done = true;
    check = checkGoalCompletion(goal);
    assert.equal(check.ok, true);
  } finally {
    clearActiveGoalIndex({ sessionId, cwd });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('工科 AI 论文防灌水审计：应识别滑窗随机划分数据泄露与单一工况', () => {
  const cwd = makeTempWorkspace();
  try {
    const card = buildAuditCard(cwd, {
      title: '基于改进Transformer的轴承99.9%准确率故障诊断',
      domain: 'mechanical-vibration',
      physicalConditions: 'CWRU 12kHz',
      splitStrategy: '连续振动信号50%重叠滑窗切片后随机划分8:2',
      crossConditionTested: false,
      statisticalTestPresent: false,
      codeAvailability: 'none',
    });
    assert.ok(card.credibilityScore < 50, `预期低可信分，实际 ${card.credibilityScore}`);
    assert.ok(card.redFlags.some((f) => f.includes('数据泄露')));
    assert.ok(card.redFlags.some((f) => f.includes('跨工况')));

    const saved = listRecords(resolveVaultDir(cwd), 'audits');
    assert.equal(saved.length, 1);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('跨学科结构类比引擎：应将机械颤振早期预警映射到临界慢化骨架', () => {
  const cwd = makeTempWorkspace();
  try {
    const rec = runStructuralAnalogy(cwd, {
      sourceDomain: 'mechanical-vibration',
      targetDomain: 'digital-life',
      problemStatement: '高速铣削切削颤振早期失稳前兆难以在强噪声下提前捕捉',
    });
    assert.equal(rec.matchedBridges[0].key, 'early-warning-phase-transition');
    assert.ok(rec.matchedBridges[0].transferIdeas.length >= 1);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
