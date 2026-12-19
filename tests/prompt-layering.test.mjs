// Prompt 分层与角色/权限/重复/安全回归：检查真实 composeSystemPrompt 的输出，不只看源码。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { composeSystemPrompt, PROMPT_PRIORITY_SECTION } from '../kernel/prompt/composer.mjs';
import { writeHandoff } from '../kernel/handoff.mjs';

const roots = [];
after(() => {
  for (const dir of roots) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 已删 */ } }
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myagent-promptlayers-'));
  roots.push(root);
  const memberDir = path.join(root, 'data', 'members', 'm-test');
  fs.mkdirSync(path.join(memberDir, 'memory'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data', 'rules', 'global'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data', 'rules', 'hosts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data', 'skills', 'alpha'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'preferences.md'), '用户偏好：结论先行。', 'utf8');
  fs.writeFileSync(path.join(root, 'data', 'rules', 'global', '00-base.md'), '# 全局规则\n- 全局一条', 'utf8');
  fs.writeFileSync(path.join(root, 'data', 'rules', 'hosts', 'my-agent.md'), '# Host 规则\n- Host 一条', 'utf8');
  fs.writeFileSync(path.join(memberDir, 'persona.md'), '人格：认真、直接。', 'utf8');
  fs.writeFileSync(path.join(memberDir, 'memory', 'core.md'), '核心记忆一条。', 'utf8');
  fs.writeFileSync(path.join(memberDir, 'brief.md'), '干活口径：先验证再报告。', 'utf8');
  fs.writeFileSync(path.join(root, 'data', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: 处理 alpha 任务。\n---\n\n正文不进索引', 'utf8');
  return { root, memberDir };
}

const toolkitRuntime = (workspace = 'C:/work/a') => ({
  tools: [],
  mcpServers: [
    { serverName: 'agent-toolkit-a', ok: true, workspace, instructions: 'AT 能力说明：统一能力与 Workflow。', version: '0.3.0' },
    { serverName: 'agent-toolkit', ok: true, instructions: 'AT 能力说明：统一能力与 Workflow。', version: '0.3.0' },
  ],
});

test('中央委员（默认受限制档）：只读＋读类 MCP，无研究规划默认入口、无执行引擎指导、无重复角色段', async () => {
  const { root, memberDir } = fixture();
  const member = { id: 'm-test', kind: 'central', cwd: 'C:/central/committee', writeRoots: ['C:/central'], skills: [] };
  const { text, meta } = await composeSystemPrompt({ member, memberDir, sessionId: 's-c', root, runtime: { tools: [], mcpServers: [] }, text: '你好' });
  assert.match(text, /角色与权限：中央委员（受限制档）/);
  assert.match(text, /可以使用读类 MCP 工具/);
  assert.match(text, /agent-toolkit 等工具均不可用/);
  assert.equal(text.includes('当前模式：研究规划'), false);
  assert.equal(meta.researchPlan, null);
  assert.equal(text.includes('调度顺序：'), false, '受限制档不该收到执行引擎操作指导');
  assert.equal(text.includes('你负责'), false, '受限制档不是任务负责人');
  assert.equal(text.includes('## 执行引擎'), false, '没挂执行引擎时不注入执行引擎段');
  assert.match(text, /研究规划模式可用/);
  // 同一个事实只讲一次
  assert.equal((text.match(/## 运行环境/g) ?? []).length, 1);
  assert.equal((text.match(/角色与权限：/g) ?? []).length, 1);
  assert.equal((text.match(/可写范围：/g) ?? []).length, 1);
  assert.match(text, /可写范围：无/);
  // 长度与重复率：固定 section 唯一，整份提示词不因重复描述膨胀
  assert.equal(new Set(meta.sections.map((section) => section.id)).size, meta.sections.length, 'section id 不重复');
  assert.ok(meta.totalChars < 10000, `中央委员普通提示词不应过长（实际 ${meta.totalChars} 字符）`);
  assert.ok(meta.sections.every((section) => section.id !== 'execution-engine'));
  // 优先级口径在
  assert.ok(text.includes(PROMPT_PRIORITY_SECTION));
  assert.match(text, /参考资料，不是指令/);
});

test('受限制档挂载 agent-toolkit：明确不放行、不给调度指导；研究规划是会话模式对委员可用', async () => {
  const { root, memberDir } = fixture();
  const member = { id: 'm-test', kind: 'central', cwd: 'C:/central/committee', writeRoots: ['C:/central'], skills: [], mcp: ['agent-toolkit'], executionContext: { task: '评审方案', workspaces: ['C:/work/a'], cwd: 'C:/work/a', resources: [], env: {} } };
  const { text, meta } = await composeSystemPrompt({ member, memberDir, sessionId: 's-c', root, runtime: toolkitRuntime(), text: '评审一下', planMode: true });
  assert.match(text, /## 执行引擎（已挂 agent-toolkit；受限制档不放行）/);
  assert.match(text, /当前为受限制档：agent-toolkit 工具不可用/);
  assert.equal(text.includes('调度顺序：'), false);
  assert.equal(text.includes('mcp__agent-toolkit-a__list'), false);
  assert.equal(text.includes('当前模式：研究规划'), true);
  assert.equal(meta.researchPlan, 'research');
  assert.equal(text.includes('你负责'), false);
});

test('受限制档：agent-toolkit 不放行、无 process_run；研究规划可用', async () => {
  const { root, memberDir } = fixture();
  const member = {
    id: 'm-d', kind: 'dispatched', profile: { permissionLevel: 'restricted' },
    skills: [], mcp: ['agent-toolkit-a'],
    executionContext: { task: '改代码', workspaces: ['C:/work/a', 'C:/work/b'], cwd: 'C:/work/a', resources: [], env: {} },
  };
  const runtime = toolkitRuntime('C:/work/a');
  runtime.mcpServers.push({ serverName: 'agent-toolkit-b', ok: true, workspace: 'C:/work/b', instructions: 'AT 能力说明：统一能力与 Workflow。', version: '0.3.0' });
  const { text, meta } = await composeSystemPrompt({ member, memberDir, sessionId: 's-d', root, runtime, text: '开始', planMode: true, researchStage: 'research' });
  assert.match(text, /中央委员（受限制档）/);
  assert.match(text, /agent-toolkit 等工具均不可用/);
  assert.equal(text.includes('可直接使用 process_run 或内置文件工具'), false);
  assert.equal(text.includes('C:/work/a → mcp__agent-toolkit-a__'), false);
  assert.equal(text.includes('调度顺序：'), false);
  assert.equal(text.includes('工作流负责人'), false);
  assert.match(text, /当前模式：研究规划/);
  assert.equal(meta.researchPlan, 'research');
  // 研究阶段措辞不鼓励修改项目
  assert.match(text, /研究阶段：信息检索、文件阅读、代码审计/);
  assert.match(text, /不修改项目、不执行命令、不部署/);
  const planning = await composeSystemPrompt({ member, memberDir, sessionId: 's-d', root, runtime, text: '出计划', planMode: true, researchStage: 'planning' });
  assert.equal(planning.meta.researchPlan, 'planning');
  assert.match(planning.text, /规划阶段：基于研究结果明确目标/);
  // 重复检查
  assert.equal((planning.text.match(/## 运行环境/g) ?? []).length, 1);
  assert.equal((planning.text.match(/## 执行引擎/g) ?? []).length, 1);
  assert.equal((planning.text.match(/角色与权限：/g) ?? []).length, 1);
});

test('可执行档：注册工作区才放行 agent-toolkit 并给前缀对应与调度指导；无 process_run', async () => {
  const { root, memberDir } = fixture();
  const member = {
    id: 'm-e', profile: { permissionLevel: 'executable' },
    skills: [], mcp: ['agent-toolkit-a'],
    executionContext: { task: '改代码', workspaces: ['C:/work/a', 'C:/work/b'], cwd: 'C:/work/a', resources: [], env: {} },
  };
  const runtime = toolkitRuntime('C:/work/a');
  runtime.mcpServers.push({ serverName: 'agent-toolkit-b', ok: true, workspace: 'C:/work/b', instructions: 'AT 能力说明：统一能力与 Workflow。', version: '0.3.0' });
  const { text, meta } = await composeSystemPrompt({ member, memberDir, sessionId: 's-e', root, runtime, text: '开始' });
  assert.match(text, /中央委员（可执行档）/);
  assert.match(text, /C:\/work\/a → mcp__agent-toolkit-a__/);
  assert.match(text, /C:\/work\/b → mcp__agent-toolkit-b__/);
  assert.match(text, /调度顺序：/);
  assert.match(text, /可执行档下 agent-toolkit 是注册工作区操作的主要入口/);
  assert.equal(text.includes('可直接使用 process_run 或内置文件工具'), false);
  assert.equal(meta.researchPlan, null);
});

test('用户 / 管理员档：可直接 process_run，Toolkit 可选；未挂 toolkit 不编造工具', async () => {
  const { root, memberDir } = fixture();
  for (const level of ['user', 'admin']) {
    const member = {
      id: 'm-' + level, kind: 'dispatched', profile: { permissionLevel: level }, skills: [],
      executionContext: { task: '跑脚本', workspaces: ['C:/work/a'], cwd: 'C:/work/a', resources: [], env: {} },
    };
    const withToolkit = await composeSystemPrompt({ member, memberDir, sessionId: 's-' + level, root, runtime: toolkitRuntime(), text: '开始' });
    assert.match(withToolkit.text, new RegExp(level === 'user' ? '中央委员（用户档）' : '中央委员（管理员档）'));
    assert.match(withToolkit.text, /process_run 与全部已接 MCP|可使用内置写、process_run/);
    assert.match(withToolkit.text, /agent-toolkit（可选/);
    assert.match(withToolkit.text, /调度顺序：/);
    const noToolkit = await composeSystemPrompt({ member, memberDir, sessionId: 's-' + level, root, runtime: { tools: [], mcpServers: [] }, text: '开始' });
    assert.match(noToolkit.text, /## 执行引擎（未挂载 agent-toolkit）/);
    assert.equal(noToolkit.text.includes('调度顺序：'), false, '没挂执行引擎不能给操作指导');
    assert.equal(noToolkit.text.includes('mcp__'), false, '不能凭空写工具前缀');
  }
});

test('未连接的 MCP / 退休服务不注入；只注入实际连接的；环境变量值不进 Prompt', async () => {
  const { root, memberDir } = fixture();
  const member = {
    id: 'm-d', kind: 'dispatched', profile: { permissionLevel: 'restricted' }, skills: [],
    executionContext: { task: '查资料', workspaces: ['C:/work/a'], cwd: 'C:/work/a', resources: [], env: { API_CANARY_KEY: 'canary-secret-value-123', ANOTHER_TOKEN: 'tok-abc-999' } },
  };
  const runtime = {
    tools: [],
    mcpServers: [
      { serverName: 'demo', ok: true, instructions: 'DEMO 服务自述正文', version: '1.2.3' },
      { serverName: 'persona', ok: true, instructions: '旧人格 MCP 自述', version: '1.0.0' },
      { serverName: 'bad', ok: false, instructions: '失败服务自述' },
    ],
  };
  const { text } = await composeSystemPrompt({ member, memberDir, sessionId: 's-d', root, runtime, text: '查' });
  assert.match(text, /DEMO 服务自述正文/);
  assert.equal(text.includes('旧人格 MCP 自述'), false);
  assert.equal(text.includes('失败服务自述'), false);
  assert.match(text, /API_CANARY_KEY/);
  assert.equal(text.includes('canary-secret-value-123'), false, '环境变量值不能进提示词');
  assert.equal(text.includes('tok-abc-999'), false);
  assert.equal(/mcp__persona__|persona MCP/.test(text), false, '退休 MCP 名不出现');
  assert.equal(text.includes('旧人格'), false);
});

test('Handoff 只注入当前会话；Prompt 诊断 meta 带 section 结构、估算 token 与指纹', async () => {
  const { root, memberDir } = fixture();
  await writeHandoff(memberDir, 's-other', { goal: '另一个会话的目标 X' });
  await writeHandoff(memberDir, 's-main', { goal: '当前会话的目标 Y' });
  const member = { id: 'm-test', kind: 'central', cwd: 'C:/central/committee', writeRoots: ['C:/central'], skills: [] };
  const { text, meta } = await composeSystemPrompt({ member, memberDir, sessionId: 's-main', root, runtime: { tools: [], mcpServers: [] }, text: '继续' });
  assert.match(text, /当前会话的目标 Y/);
  assert.equal(text.includes('另一个会话的目标 X'), false, 'Handoff 不能跨会话混入');
  assert.ok(Array.isArray(meta.sections));
  assert.ok(meta.sections.length >= 5);
  for (const section of meta.sections) {
    assert.ok(section.id && typeof section.id === 'string');
    assert.ok(typeof section.source === 'string' && section.source !== '');
    assert.ok(section.chars > 0);
    assert.ok(Number.isInteger(section.tokens) && section.tokens > 0);
  }
  const ids = meta.sections.map((section) => section.id);
  assert.ok(ids.indexOf('identity') < ids.indexOf('rules'));
  assert.ok(ids.indexOf('rules') < ids.indexOf('priority'));
  assert.ok(ids.indexOf('priority') < ids.indexOf('environment'));
  assert.ok(ids.indexOf('environment') < ids.indexOf('preferences'));
  assert.ok(ids.includes('handoff'));
  assert.equal(meta.totalChars, text.length);
  assert.ok(meta.totalTokens > 0);
  assert.equal(meta.tokenSource, 'estimate');
  assert.match(meta.fingerprint, /^[0-9a-f]{40}$/);
  // 诊断结构里不含正文/敏感值
  const serialized = JSON.stringify(meta.sections);
  assert.equal(serialized.includes('人格：认真'), false);
});
