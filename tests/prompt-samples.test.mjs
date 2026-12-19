// Prompt Composer 样本测试：真实组装结果的 section 标准化元数据、优先级顺序与关键场景不变量。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { composeSystemPrompt, PROMPT_COMPOSER_VERSION } from '../kernel/prompt/composer.mjs';
import { writeHandoff } from '../kernel/handoff.mjs';
import { createGoal } from '../kernel/goals.mjs';

const roots = [];
after(() => { for (const dir of roots) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 已删 */ } } });

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myagent-prompt-samples-'));
  roots.push(root);
  const memberDir = path.join(root, 'data', 'members', 'm-test');
  fs.mkdirSync(path.join(memberDir, 'memory'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data', 'rules', 'global'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data', 'rules', 'hosts'), { recursive: true });
  for (const name of ['alpha', 'beta']) fs.mkdirSync(path.join(root, 'data', 'skills', name), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'preferences.md'), '用户偏好：结论先行。', 'utf8');
  fs.writeFileSync(path.join(root, 'data', 'rules', 'global', '00-base.md'), '# 全局规则\n- 全局一条', 'utf8');
  fs.writeFileSync(path.join(root, 'data', 'rules', 'hosts', 'my-agent.md'), '# Host 规则\n- Host 一条', 'utf8');
  fs.writeFileSync(path.join(memberDir, 'persona.md'), '人格：认真、直接。', 'utf8');
  fs.writeFileSync(path.join(memberDir, 'memory', 'core.md'), '核心记忆一条。', 'utf8');
  fs.writeFileSync(path.join(root, 'data', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: 处理 alpha 任务。\n---\n\nALPHA-BODY-不应进索引', 'utf8');
  fs.writeFileSync(path.join(root, 'data', 'skills', 'beta', 'SKILL.md'), '---\nname: beta\ndescription: 处理 beta 任务。\n---\n\nBETA-BODY', 'utf8');
  return { root, memberDir };
}

const runtime = (servers = []) => ({ tools: [], mcpServers: servers });
const toolkit = (workspace = 'C:/work/a') => runtime([
  { serverName: 'agent-toolkit-a', ok: true, workspace, instructions: 'AT 能力说明：统一能力与 Workflow。', version: '0.3.0' },
]);

function assertSectionStandard(meta) {
  assert.equal(meta.version, PROMPT_COMPOSER_VERSION);
  assert.equal(new Set(meta.sections.map((section) => section.id)).size, meta.sections.length, 'section id 不重复');
  for (const section of meta.sections) {
    for (const field of ['id', 'source', 'chars', 'tokens', 'priority', 'trustLevel', 'loadPolicy', 'scope', 'tokenBudget', 'version', 'hash']) {
      assert.ok(field in section, `section ${section.id} 缺字段 ${field}`);
    }
    assert.match(section.hash, /^[0-9a-f]{12}$/);
    assert.ok(['host', 'member', 'external'].includes(section.trustLevel), `未知 trustLevel ${section.trustLevel}`);
  }
  // 核心不可妥协段的优先级最高
  const byId = Object.fromEntries(meta.sections.map((section) => [section.id, section]));
  assert.ok(byId.identity?.priority >= 90, 'identity 优先级应 >= 90');
  assert.ok(byId.rules?.priority >= 90, 'rules 优先级应 >= 90');
  assert.ok(byId.priority?.priority >= 90, 'priority 口径优先级应 >= 90');
}

test('样本：中央委员普通对话 / 挂载 toolkit', async () => {
  const { root, memberDir } = fixture();
  const central = { id: 'm-test', kind: 'central', cwd: 'C:/central/committee', writeRoots: ['C:/central'], skills: [] };
  const plain = await composeSystemPrompt({ member: central, memberDir, sessionId: 's1', root, runtime: runtime(), text: '你好' });
  assertSectionStandard(plain.meta);
  assert.ok(plain.meta.sections.some((s) => s.id === 'identity' && s.trustLevel === 'member'));
  assert.ok(plain.meta.sections.some((s) => s.id === 'rules' && s.trustLevel === 'host'));
  assert.equal(plain.text.includes('当前模式：研究规划'), false);
  assert.ok(plain.text.includes('alpha：处理 alpha 任务。'));
  assert.equal(plain.text.includes('ALPHA-BODY'), false, 'Skill 索引只给描述，不注入全文');

  const withTk = await composeSystemPrompt({
    member: { ...central, mcp: ['agent-toolkit'], executionContext: { task: '评审', workspaces: ['C:/work/a'], cwd: 'C:/work/a', resources: [], env: {} } },
    memberDir, sessionId: 's2', root, runtime: toolkit(), text: '评审一下',
  });
  assertSectionStandard(withTk.meta);
  assert.ok(withTk.meta.sections.some((s) => s.id === 'mcp-instructions' && s.trustLevel === 'external'), 'MCP 自述按 external 参考资料标记');
  assert.equal(withTk.text.includes('调度顺序：'), false, '中央委员不给执行引擎调度指导');
});

test('样本：四档权限（受限制/可执行/用户/管理员）、研究阶段 / 规划阶段', async () => {
  const { root, memberDir } = fixture();
  const labels = { restricted: '中央委员（受限制档）', executable: '中央委员（可执行档）', user: '中央委员（用户档）', admin: '中央委员（管理员档）' };
  for (const level of ['restricted', 'executable', 'user', 'admin']) {
    const member = {
      id: 'm-d', profile: { permissionLevel: level }, skills: [], mcp: ['agent-toolkit-a'],
      executionContext: { task: '改代码', workspaces: ['C:/work/a'], cwd: 'C:/work/a', resources: [], env: {} },
    };
    const out = await composeSystemPrompt({ member, memberDir, sessionId: `s-${level}`, root, runtime: toolkit(), text: '开始', planMode: true, researchStage: 'research' });
    assertSectionStandard(out.meta);
    assert.ok(out.text.includes(labels[level]), `${level}: 提示词应写明档位`);
    assert.ok(out.meta.sections.some((s) => s.id === 'research-plan' && s.loadPolicy === 'task-match'));
    assert.equal(out.meta.researchPlan, 'research');
    assert.ok(out.meta.sections.some((s) => s.id === 'execution-engine'), `${level}: 挂了 toolkit 应有执行引擎段`);
  }
  const planning = await composeSystemPrompt({
    member: { id: 'm-d', kind: 'dispatched', profile: { permissionLevel: 'restricted' }, skills: [], mcp: ['agent-toolkit-a'], executionContext: { task: '规划', workspaces: ['C:/work/a'], cwd: 'C:/work/a', resources: [], env: {} } },
    memberDir, sessionId: 's-plan', root, runtime: toolkit(), text: '规划', planMode: true, researchStage: 'planning',
  });
  assert.equal(planning.meta.researchPlan, 'planning');
});

test('样本：多个 Skills、MCP 断开、Memory 注入、Handoff、Goal', async () => {
  const { root, memberDir } = fixture();
  const member = { id: 'm-test', kind: 'central', cwd: 'C:/central/committee', writeRoots: ['C:/central'], skills: [] };
  // MCP：一个连上、一个失败 → 只注入连上的
  const rt = runtime([
    { serverName: 'memory', ok: true, instructions: '记忆服务自述。', version: '0.2.0' },
    { serverName: 'broken', ok: false, instructions: '不该出现' },
  ]);
  const withMemory = await composeSystemPrompt({
    member, memberDir, sessionId: 's-mem', root, runtime: rt, text: '查一下',
    memory: '记忆背景：用户偏好结论先行（来源：memory）',
  });
  assertSectionStandard(withMemory.meta);
  assert.ok(withMemory.meta.sections.some((s) => s.id === 'memory-prefetch' && s.trustLevel === 'external'));
  assert.equal(withMemory.text.includes('不该出现'), false, '失败的 MCP 不注入自述');
  assert.equal(withMemory.meta.memoryPrefetched, true);

  await writeHandoff(memberDir, 's-hand', { goal: '完成迁移', next: ['跑测试'] });
  const goal = await createGoal({ memberDir, sessionId: 's-hand', input: { title: '样本目标', desiredOutcome: '可验收' } });
  const withHandoff = await composeSystemPrompt({
    member, memberDir, sessionId: 's-hand', root, runtime: runtime(), text: '继续',
    memory: null,
  });
  assertSectionStandard(withHandoff.meta);
  assert.ok(withHandoff.meta.sections.some((s) => s.id === 'handoff'));
  assert.ok(withHandoff.meta.sections.some((s) => s.id === 'goals'));
  assert.equal(withHandoff.meta.handoffLoaded, true);
  assert.ok(withHandoff.meta.goals.some((g) => g.id === goal.id));
  assert.equal(withHandoff.meta.memoryPrefetched, false);
});

test('样本：不同 Workspace 的执行上下文进提示词且不泄露环境变量值', async () => {
  const { root, memberDir } = fixture();
  const member = {
    id: 'm-d', kind: 'dispatched', profile: { permissionLevel: 'restricted' }, skills: [], mcp: [],
    executionContext: { task: '多工作区任务', workspaces: ['C:/work/a', 'C:/work/b'], cwd: 'C:/work/a', resources: ['C:/refs'], env: { SECRET_TOKEN: 'super-secret-value' } },
  };
  const out = await composeSystemPrompt({ member, memberDir, sessionId: 's-ws', root, runtime: runtime(), text: '继续' });
  assertSectionStandard(out.meta);
  assert.ok(out.text.includes('C:/work/a') && out.text.includes('C:/work/b'));
  assert.ok(out.text.includes('SECRET_TOKEN'), '只显示环境变量名');
  assert.equal(out.text.includes('super-secret-value'), false, '不泄露环境变量值');
});
