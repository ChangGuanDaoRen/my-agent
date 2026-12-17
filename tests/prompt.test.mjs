// Prompt Composer：Host 自己组装人格、Rules、Skills、环境/偏好、MCP 服务自述、记忆、交接与规划提示。
// 不依赖 persona / agent-base MCP；规则每轮现读，修改下一轮生效。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { composeSystemPrompt, renderMcpInstructions, collectProjectRules } from '../kernel/prompt/composer.mjs';
import { buildSystemPrompt } from '../kernel/prompt.mjs';
import { loadRules, renderRules } from '../kernel/prompt/rules.mjs';
import { writeHandoff } from '../kernel/handoff.mjs';

const roots = [];
after(() => {
  for (const dir of roots) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 已删 */ } }
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myagent-prompt-'));
  roots.push(root);
  const memberDir = path.join(root, 'data', 'members', 'm-test');
  fs.mkdirSync(path.join(memberDir, 'memory'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data', 'rules', 'global'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data', 'rules', 'hosts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data', 'skills', 'alpha', 'references'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'preferences.md'), '用户偏好正文：结论先行。', 'utf8');
  fs.writeFileSync(path.join(root, 'data', 'rules', 'global', '00-priority.md'), '# 全局规则\n- 全局第一条', 'utf8');
  fs.writeFileSync(path.join(root, 'data', 'rules', 'hosts', 'my-agent.md'), '# Host 规则\n- Host 第一条', 'utf8');
  fs.writeFileSync(path.join(memberDir, 'persona.md'), '人格正文。', 'utf8');
  fs.writeFileSync(path.join(memberDir, 'memory', 'core.md'), '核心记忆正文。', 'utf8');
  fs.writeFileSync(path.join(memberDir, 'brief.md'), '委员干活口径正文。', 'utf8');
  fs.writeFileSync(path.join(root, 'data', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: 处理 alpha 任务。\n---\n\nALPHA BODY 不应进索引', 'utf8');
  fs.writeFileSync(path.join(root, 'data', 'skills', 'alpha', 'references', 'guide.md'), '参考内容正文', 'utf8');
  return { root, memberDir };
}

test('composeSystemPrompt：本地产出人格、Rules、上下文、技能索引、偏好与 MCP 服务自述（不依赖外部 MCP）', async () => {
  const { root, memberDir } = fixture();
  // 项目规则文件
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const projectFile = path.join(workspace, 'AGENTS.md');
  fs.writeFileSync(projectFile, '# 项目规则\n- 项目第一条', 'utf8');
  await writeHandoff(memberDir, 's-1', { goal: '把报告写完', acceptance: ['不超过 800 字'] });
  const events = [];
  const runtime = {
    tools: [],
    mcpServers: [
      { serverName: 'demo', ok: true, instructions: 'DEMO 服务自述正文', version: '1.2.3' },
      { serverName: 'persona', ok: true, instructions: '旧人格 MCP 自述', version: '1.0.0' },
      { serverName: 'bad', ok: false, instructions: '失败服务自述' },
    ],
    close() {},
  };
  const member = {
    id: 'm-test', kind: 'central', cwd: workspace, workspaces: [workspace],
    writeRoots: [path.join(root, 'writable')], projectRules: [projectFile], skills: [],
  };
  const { text, meta } = await composeSystemPrompt({ member, memberDir, sessionId: 's-1', root, runtime, text: '你好', emit: (event) => events.push(event) });

  const expectOrder = ['人格正文。', '长期记忆（核心）', '核心记忆正文。', '全局第一条', 'Host 第一条', '项目第一条', 'alpha：处理 alpha 任务。', '用户偏好正文', 'DEMO 服务自述正文', '目标：把报告写完'];
  let last = -1;
  for (const token of expectOrder) {
    const at = text.indexOf(token);
    assert.ok(at >= 0, '缺少提示词片段：' + token);
    assert.ok(at > last, '提示词顺序不对：' + token);
    last = at;
  }
  assert.match(text, /## 全局规则/);
  assert.match(text, /## Host 适配规则/);
  assert.match(text, /## 项目规则/);
  assert.match(text, /## 可用技能索引/);
  assert.match(text, /## 可用 MCP 服务自述/);
  assert.match(text, /### demo（v1\.2\.3）/);
  assert.equal(text.includes('ALPHA BODY'), false, '完整 SKILL.md 不应默认进入提示词');
  assert.equal(text.includes('旧人格 MCP 自述'), false, '退休 persona MCP 不再消费');
  assert.equal(text.includes('失败服务自述'), false);
  assert.equal(text.includes('全局规则（demo'), false, 'MCP 自述不能写成全局规则');
  assert.equal(meta.rulesErrors.some((item) => item.scope === 'host' || item.code === 'ENOENT'), false);
  assert.ok(meta.rulesFiles.includes('global/00-priority.md'));
  assert.ok(meta.rulesFiles.includes('host/my-agent.md'));
  assert.deepEqual(meta.skills, ['alpha']);
  assert.equal(meta.mcpServices.includes('demo'), true);
  assert.equal(meta.mcpServices.includes('persona'), false);
  assert.ok(events.some((event) => event.phase === 'rules_loaded'));
  assert.ok(events.some((event) => event.phase === 'mcp_instructions'));
  // 兼容入口仍保留
  assert.equal(buildSystemPrompt(), '');
});

test('Rules 每轮现读不缓存：修改 global 规则后下一次 compose 立即生效', async () => {
  const { root, memberDir } = fixture();
  const first = await composeSystemPrompt({ member: { id: 'm', skills: [] }, memberDir, sessionId: 's-r', root, runtime: { tools: [] } });
  assert.match(first.text, /全局第一条/);
  assert.equal(first.text.includes('全局第二条'), false);

  fs.writeFileSync(path.join(root, 'data', 'rules', 'global', '00-priority.md'), '# 全局规则\n- 全局第二条', 'utf8');
  const second = await composeSystemPrompt({ member: { id: 'm', skills: [] }, memberDir, sessionId: 's-r', root, runtime: { tools: [] } });
  assert.match(second.text, /全局第二条/);
  assert.equal(second.text.includes('全局第一条'), false);

  const loaded = loadRules({ root });
  assert.ok(loaded.files.some((file) => file.text.includes('全局第二条')));
  assert.match(renderRules(loaded), /全局第二条/);
});

test('项目规则边界：collectProjectRules 收集 cwd/工作区/显式规则，去重且忽略不存在文件', () => {
  const { root } = fixture();
  const ws = path.join(root, 'workspace2');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# 项目', 'utf8');
  const explicit = path.join(root, 'extra-rules.md');
  fs.writeFileSync(explicit, '# 额外', 'utf8');
  const member = { cwd: ws, workspaces: [ws], workshop: ws, projectRules: [explicit, explicit, path.join(root, 'missing.md')] };
  const list = collectProjectRules({ member, root });
  assert.equal(list.length, 2);
  assert.ok(list.includes(path.resolve(explicit)));
  assert.ok(list.includes(path.join(ws, 'AGENTS.md')));
});

test('规划模式与记忆背景进提示词；MCP 相同自述去重', async () => {
  const { root, memberDir } = fixture();
  const runtime = {
    tools: [
      { name: 'mcp__memory__memory_context', execute: async () => JSON.stringify({ context_summary: '记忆摘要', memories: [{ id: '1', title: '记忆标题', body: '正文' }] }) },
    ],
    mcpServers: [
      { serverName: 'a', ok: true, instructions: '同样说明' },
      { serverName: 'b', ok: true, instructions: '同样说明' },
    ],
  };
  const { text, meta } = await composeSystemPrompt({ member: { id: 'm', kind: 'dispatched', profile: { permissionLevel: 'restricted' } }, memberDir, sessionId: 's-m', root, runtime, text: '问题', planMode: true });
  assert.match(text, /当前模式：研究规划/);
  assert.match(text, /研究阶段/);
  assert.match(text, /规划阶段/);
  assert.equal(meta.researchPlan, 'research');
  const central = await composeSystemPrompt({ member: { id: 'c', kind: 'central' }, memberDir, sessionId: 's-c', root, runtime, text: '问题', planMode: true });
  assert.equal(central.text.includes('当前模式：研究规划'), false, '中央委员没有研究规划模式');
  assert.equal(central.meta.researchPlan, null);
  assert.match(text, /## 记忆背景/);
  assert.match(text, /记忆摘要/);
  assert.match(text, /### a、b/);
  assert.equal(meta.memoryPrefetched, true);
  assert.match(renderMcpInstructions([{ serverName: 'a', instructions: 'X' }, { serverName: 'b', instructions: 'X' }]), /### a、b/);
});
