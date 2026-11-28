import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';

import { apply } from '../lib/index.js';
import { extractMessageText, installProjectLifecycle } from '../lib/project-lifecycle.js';
import { initProject, loadProject } from '../lib/core/project-store.js';

let root;
let previousDataDir;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-project-lifecycle-'));
  previousDataDir = process.env.DSH_RESEARCH_FORGE_DATA;
  process.env.DSH_RESEARCH_FORGE_DATA = path.join(root, 'global-data');
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.DSH_RESEARCH_FORGE_DATA;
  else process.env.DSH_RESEARCH_FORGE_DATA = previousDataDir;
  fs.rmSync(root, { recursive: true, force: true });
});

function workspace(name = 'workspace') {
  const cwd = path.join(root, name);
  fs.mkdirSync(cwd, { recursive: true });
  return cwd;
}

function createHost() {
  const contexts = [];
  const sections = [];
  const handlers = new Map();
  const tools = [];
  const warnings = [];
  const ctx = {
    tools: { register(tool) { tools.push(tool); } },
    systemPrompt: {
      section(section) { sections.push(section); },
      context(context) { contexts.push(context); },
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    logger: { warn(message) { warnings.push(message); } },
  };
  return { ctx, contexts, sections, handlers, tools, warnings };
}

function agentFor(cwd, id = 'session-main') {
  return { session: { header: { cwd, id } } };
}

test('apply 注册项目 context、agent/created 与 agent/pre-step hooks', () => {
  const host = createHost();
  apply(host.ctx);

  const context = host.contexts.find((entry) => entry.name === 'research-forge:project');
  assert.ok(context);
  assert.equal(context.order, 130);
  assert.equal(typeof context.text, 'function');
  assert.ok(host.handlers.get('agent/created')?.length);
  assert.ok(host.handlers.get('agent/pre-step')?.length);
  const guidance = host.sections.find((section) => section.name === 'plugin:research-forge')?.text ?? '';
  assert.match(guidance, /项目简报由宿主[^\n]*自动注入/);
  assert.match(guidance, /不要重复[^\n]*PROJECT\.md/);
  assert.match(guidance, /继续项目必须[^\n]*行动卡[^\n]*确认/);
});

test('项目 context 从真实项目数据生成限额 briefing', () => {
  const cwd = workspace();
  initProject(cwd, {
    title: '跨工况颤振预警',
    objective: `形成可复现基线。${'证据与实验条件。'.repeat(400)}`,
  });
  const host = createHost();
  installProjectLifecycle(host.ctx);
  const context = host.contexts.find((entry) => entry.name === 'research-forge:project');

  const text = context.text({ agent: agentFor(cwd) });

  assert.match(text, /项目：跨工况颤振预警/);
  assert.match(text, /目标：形成可复现基线/);
  assert.ok(text.length <= 1800, `briefing length ${text.length} exceeds 1800`);
});

test('无项目时 context 返回空字符串', () => {
  const host = createHost();
  installProjectLifecycle(host.ctx);
  const context = host.contexts.find((entry) => entry.name === 'research-forge:project');

  assert.equal(context.text({ agent: agentFor(workspace('empty')) }), '');
});

test('context 读取项目失败时安全返回空字符串', () => {
  const cwd = workspace();
  initProject(cwd, { title: '损坏项目', objective: '验证异常降级' });
  fs.writeFileSync(path.join(cwd, '.research-forge', 'project.json'), '{invalid json', 'utf8');
  const host = createHost();
  installProjectLifecycle(host.ctx);
  const context = host.contexts.find((entry) => entry.name === 'research-forge:project');

  assert.equal(context.text({ agent: agentFor(cwd) }), '');
});

test('agent/created 仅在 resume 时同步并注入一次恢复简报', async () => {
  const cwd = workspace();
  initProject(cwd, { title: '恢复项目', objective: '跨会话继续研究' });
  assert.deepEqual(loadProject(cwd).nextActions, []);
  const host = createHost();
  installProjectLifecycle(host.ctx);
  const created = host.handlers.get('agent/created')[0];
  const injected = [];
  const agent = {
    ...agentFor(cwd),
    inject(message) { injected.push(message); },
  };

  await created({ agent, source: 'resume' });
  await created({ agent, source: 'resume' });

  assert.equal(injected.length, 1);
  assert.equal(injected[0].role, 'user');
  assert.deepEqual(injected[0].source, { kind: 'dsh-research-forge' });
  assert.match(injected[0].content[0].text, /项目：恢复项目/);
  assert.match(injected[0].content[0].text, /已恢复科研项目/);
  assert.ok(loadProject(cwd).nextActions.length > 0);
});

test('agent/created 对 startup 与无项目 resume 不注入', async () => {
  const projectCwd = workspace('project');
  initProject(projectCwd, { title: '仅恢复项目', objective: '启动时不打扰' });
  const host = createHost();
  installProjectLifecycle(host.ctx);
  const created = host.handlers.get('agent/created')[0];
  const injected = [];
  const makeAgent = (cwd) => ({
    ...agentFor(cwd),
    inject(message) { injected.push(message); },
  });

  await created({ agent: makeAgent(projectCwd), source: 'startup' });
  await created({ agent: makeAgent(workspace('empty')), source: 'resume' });

  assert.equal(injected.length, 0);
  assert.deepEqual(loadProject(projectCwd).nextActions, []);
});

test('extractMessageText 只拼接 text 内容块并容忍异常结构', () => {
  assert.equal(extractMessageText({
    content: [
      { type: 'text', text: '继续项目' },
      { type: 'image', url: 'ignored' },
      { type: 'text', text: '先展示行动卡' },
    ],
  }), '继续项目\n先展示行动卡');
  assert.equal(extractMessageText({ content: [{ type: 'image' }] }), '');
  assert.equal(extractMessageText(null), '');
});

test('pre-step 检测继续、接着做与 resume 并追加行动卡确认指令', async () => {
  for (const phrase of ['继续', '接着做', 'resume']) {
    const cwd = workspace(`phrase-${phrase}`);
    initProject(cwd, { title: `项目-${phrase}`, objective: '验证继续意图' });
    const host = createHost();
    installProjectLifecycle(host.ctx);
    const preStep = host.handlers.get('agent/pre-step')[0];
    const original = createUserMessage({
      content: [{ type: 'text', text: phrase }],
      source: { kind: 'user' },
    });
    const decision = { kind: 'enter', messages: [original], startsRequestSeries: false };

    const result = await preStep(
      { agent: agentFor(cwd), messages: [original] },
      async () => decision,
    );

    assert.notStrictEqual(result, decision);
    assert.equal(result.kind, 'enter');
    assert.equal(result.startsRequestSeries, true);
    assert.strictEqual(result.messages[0], original);
    assert.equal(result.messages.length, 2);
    assert.equal(result.messages[1].role, 'user');
    assert.deepEqual(result.messages[1].source, { kind: 'dsh-research-forge' });
    assert.match(result.messages[1].content[0].text, /检测到继续项目意图/);
    assert.match(result.messages[1].content[0].text, /research_project_resume/);
    assert.match(result.messages[1].content[0].text, /等待用户明确确认/);
    assert.match(result.messages[1].content[0].text, /不要直接改文件或启动长任务/);
    assert.ok(loadProject(cwd).nextActions.length > 0);
  }
});

test('pre-step 只对明确短指令匹配继续意图并允许尾随标点空白', async () => {
  const triggers = ['继续', '继续项目', '接着做', '接着项目', '恢复项目', 'resume', 'continue', ' 继续。 ', 'RESUME!'];
  for (const [index, phrase] of triggers.entries()) {
    const cwd = workspace(`trigger-${index}`);
    initProject(cwd, { title: `项目-${index}`, objective: '验证明确继续指令' });
    const host = createHost();
    installProjectLifecycle(host.ctx);
    const preStep = host.handlers.get('agent/pre-step')[0];
    const message = createUserMessage({ content: [{ type: 'text', text: phrase }], source: { kind: 'user' } });
    const decision = { kind: 'enter', messages: [message] };

    const result = await preStep({ agent: agentFor(cwd), messages: [message] }, async () => decision);
    assert.equal(result.messages.length, 2, phrase);
  }
});

test('pre-step 不把继续解释公式或 continue reading 当作继续项目', async () => {
  for (const [index, phrase] of ['继续解释公式', '继续读代码', '接着解释这个定理', 'continue reading', 'resume now'].entries()) {
    const cwd = workspace(`non-trigger-${index}`);
    initProject(cwd, { title: `项目-${index}`, objective: '避免误触发' });
    const host = createHost();
    installProjectLifecycle(host.ctx);
    const preStep = host.handlers.get('agent/pre-step')[0];
    const message = createUserMessage({ content: [{ type: 'text', text: phrase }], source: { kind: 'user' } });
    const decision = { kind: 'enter', messages: [message] };

    const result = await preStep({ agent: agentFor(cwd), messages: [message] }, async () => decision);
    assert.strictEqual(result, decision, phrase);
    assert.deepEqual(loadProject(cwd).nextActions, [], phrase);
  }
});

test('pre-step 对普通消息原样返回且不刷新项目', async () => {
  const cwd = workspace();
  initProject(cwd, { title: '普通消息项目', objective: '不应刷新' });
  const host = createHost();
  installProjectLifecycle(host.ctx);
  const preStep = host.handlers.get('agent/pre-step')[0];
  const message = createUserMessage({
    content: [{ type: 'text', text: '解释一下这个目录' }],
    source: { kind: 'user' },
  });
  const decision = { kind: 'enter', messages: [message] };

  const result = await preStep({ agent: agentFor(cwd), messages: [message] }, async () => decision);

  assert.strictEqual(result, decision);
  assert.deepEqual(loadProject(cwd).nextActions, []);
});

test('pre-step 无项目时即使匹配继续意图也不追加指令', async () => {
  const host = createHost();
  installProjectLifecycle(host.ctx);
  const preStep = host.handlers.get('agent/pre-step')[0];
  const message = createUserMessage({
    content: [{ type: 'text', text: '继续' }],
    source: { kind: 'user' },
  });
  const decision = { kind: 'enter', messages: [message] };

  const result = await preStep(
    { agent: agentFor(workspace('empty')), messages: [message] },
    async () => decision,
  );

  assert.strictEqual(result, decision);
});

test('pre-step 只检查最新用户消息，历史继续意图不会重复触发', async () => {
  const cwd = workspace();
  initProject(cwd, { title: '历史消息项目', objective: '避免重复追加指令' });
  const host = createHost();
  installProjectLifecycle(host.ctx);
  const preStep = host.handlers.get('agent/pre-step')[0];
  const oldContinue = createUserMessage({
    content: [{ type: 'text', text: '继续' }],
    source: { kind: 'user' },
  });
  const latest = createUserMessage({
    content: [{ type: 'text', text: '解释一下当前项目状态' }],
    source: { kind: 'user' },
  });
  const decision = { kind: 'enter', messages: [oldContinue, latest] };

  const result = await preStep(
    { agent: agentFor(cwd), messages: [oldContinue, latest] },
    async () => decision,
  );

  assert.strictEqual(result, decision);
  assert.deepEqual(loadProject(cwd).nextActions, []);
});

test('pre-step 追加指令时保留宿主 decision 的其他字段', async () => {
  const cwd = workspace();
  initProject(cwd, { title: '宿主字段项目', objective: '保持决策兼容' });
  const host = createHost();
  installProjectLifecycle(host.ctx);
  const preStep = host.handlers.get('agent/pre-step')[0];
  const message = createUserMessage({
    content: [{ type: 'text', text: '继续' }],
    source: { kind: 'user' },
  });
  const metadata = { traceId: 'trace-1' };
  const decision = { kind: 'enter', messages: [message], startsRequestSeries: false, metadata };

  const result = await preStep(
    { agent: agentFor(cwd), messages: [message] },
    async () => decision,
  );

  assert.strictEqual(result.metadata, metadata);
});

test('pre-step 的 next reject 继续向宿主传播', async () => {
  const host = createHost();
  installProjectLifecycle(host.ctx);
  const preStep = host.handlers.get('agent/pre-step')[0];
  const failure = new Error('host rejected step');

  await assert.rejects(
    preStep({ agent: agentFor(workspace('empty')), messages: [] }, async () => { throw failure; }),
    failure,
  );
});

test('pre-step 在 syncProject 失败时仅告警并仍追加指令', async () => {
  const cwd = workspace();
  initProject(cwd, { title: '同步失败项目', objective: '验证降级' });
  const markdownPath = path.join(cwd, '.research-forge', 'PROJECT.md');
  fs.rmSync(markdownPath, { force: true });
  fs.mkdirSync(markdownPath);
  const host = createHost();
  installProjectLifecycle(host.ctx);
  const preStep = host.handlers.get('agent/pre-step')[0];
  const message = createUserMessage({
    content: [{ type: 'text', text: '接着做' }],
    source: { kind: 'user' },
  });
  const decision = { kind: 'enter', messages: [message] };

  const result = await preStep({ agent: agentFor(cwd), messages: [message] }, async () => decision);

  assert.equal(result.kind, 'enter');
  assert.equal(result.messages.length, 2);
  assert.match(result.messages[1].content[0].text, /检测到继续项目意图/);
  assert.ok(host.warnings.some((warning) => warning.includes('同步失败')));
});
