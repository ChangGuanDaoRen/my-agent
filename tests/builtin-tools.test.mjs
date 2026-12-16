// Host 内置工具：文件工具、会话检索、remember、handoff、write_plan、skill_load/reference 不依赖 MCP。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHostTools } from '../kernel/tools/index.mjs';
import { createRuntime } from '../kernel/mcp/manager.mjs';
import { appendHistory } from '../kernel/session.mjs';
import { readHandoff } from '../kernel/handoff.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-tools-'));
  dirs.push(root);
  const writable = path.join(root, 'writable');
  const memberDir = path.join(root, 'member');
  const skillsRoot = path.join(root, 'skills');
  await fs.mkdir(writable, { recursive: true });
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  await fs.mkdir(path.join(skillsRoot, 'demo', 'references'), { recursive: true });
  await fs.writeFile(path.join(skillsRoot, 'demo', 'SKILL.md'), '---\nname: demo\ndescription: 演示技能\n---\n\n技能正文', 'utf8');
  await fs.writeFile(path.join(skillsRoot, 'demo', 'references', 'note.md'), '参考资料', 'utf8');
  const tools = createHostTools({ memberDir, root, skillsRoot, writeRoots: [writable] });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return { root, writable, memberDir, skillsRoot, tools, byName };
}

test('内置工具清单齐全，不包含任何退休 MCP 前缀工具', async () => {
  const { tools } = await fixture();
  const names = tools.map((tool) => tool.name).sort();
  for (const expected of ['read', 'write', 'edit', 'ls', 'grep', 'glob', 'find', 'search_sessions', 'remember', 'handoff_update', 'handoff_read', 'write_plan', 'skill_load', 'skill_read_reference']) {
    assert.ok(names.includes(expected), '缺少内置工具：' + expected);
  }
  assert.equal(names.some((name) => name.startsWith('mcp__')), false);
});

test('createRuntime：没有 MCP 也能提供内置工具，不启动任何子进程', async () => {
  const { root, memberDir, writable } = await fixture();
  const runtime = await createRuntime({ member: { id: 'm', mcpServers: [], writeRoots: [writable] }, memberDir, root, getSessionId: () => 's-1' });
  try {
    const names = runtime.tools.map((tool) => tool.name);
    assert.ok(names.includes('read') && names.includes('write') && names.includes('remember'));
    assert.equal(names.some((name) => name.startsWith('mcp__')), false);
    assert.deepEqual(runtime.mcpServers, []);
    assert.deepEqual(runtime.stats.servers, []);
  } finally {
    runtime.close();
  }
});

test('文件工具：read/write/edit/ls/grep/glob/find 正常，写边界按真实路径拒绝外部路径', async () => {
  const { writable, byName, root } = await fixture();
  const file = path.join(writable, 'note.md');
  const created = await byName.get('write').execute({ file_path: file, content: '第一行\n第二行\n' });
  assert.match(created, /已新建/);
  const read = await byName.get('read').execute({ file_path: file });
  assert.match(read, /1: 第一行/);
  const edited = await byName.get('edit').execute({ file_path: file, oldText: '第二行', newText: '改后' });
  assert.match(edited, /已替换 1 处/);
  assert.match(await byName.get('ls').execute({ dir_path: writable }), /note\.md/);
  assert.match(await byName.get('grep').execute({ pattern: '改后', path: writable }), /note\.md:2/);
  assert.match(await byName.get('glob').execute({ pattern: '**/*.md', path: writable }), /note\.md/);
  assert.match(await byName.get('find').execute({ pattern: '**/*.md', path: writable }), /note\.md/);

  const outside = path.join(root, 'outside.md');
  await assert.rejects(() => byName.get('write').execute({ file_path: outside, content: 'x' }), /WRITE_OUTSIDE/);
  await assert.rejects(() => byName.get('edit').execute({ file_path: outside, oldText: 'a', newText: 'b' }), /EDIT_OUTSIDE/);
  assert.equal(await fs.stat(outside).then(() => true).catch(() => false), false);
});

test('文件工具：特派委员无写根限制，可写 writeRoots 之外的路径；中央委员仍按写根限制', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-dispatch-write-'));
  dirs.push(root);
  const writable = path.join(root, 'writable');
  const memberDir = path.join(root, 'member');
  const skillsRoot = path.join(root, 'skills');
  await fs.mkdir(writable, { recursive: true });
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  await fs.mkdir(skillsRoot, { recursive: true });
  const dispatchedTools = createHostTools({ member: { kind: 'dispatched' }, memberDir, root, skillsRoot, writeRoots: [writable] });
  const dispatchedByName = new Map(dispatchedTools.map((tool) => [tool.name, tool]));
  const outside = path.join(root, 'outside.md');
  await dispatchedByName.get('write').execute({ file_path: outside, content: '特派委员可写任意路径' });
  assert.equal(await fs.readFile(outside, 'utf8'), '特派委员可写任意路径');
  await dispatchedByName.get('edit').execute({ file_path: outside, oldText: '任意路径', newText: '完全不受限' });
  assert.equal(await fs.readFile(outside, 'utf8'), '特派委员可写完全不受限');
  const ctx = JSON.parse(await dispatchedByName.get('execution_context_read').execute({}));
  assert.equal(ctx.writeUnrestricted, true);
  assert.deepEqual(ctx.writableRoots, []);

  const centralTools = createHostTools({ member: { kind: 'central' }, memberDir, root, skillsRoot, writeRoots: [writable] });
  const centralByName = new Map(centralTools.map((tool) => [tool.name, tool]));
  const blocked = path.join(root, 'blocked.md');
  await assert.rejects(() => centralByName.get('write').execute({ file_path: blocked, content: 'x' }), /WRITE_OUTSIDE/);
});

test('文件工具：junction/符号链接越界仍拒绝', async (t) => {
  const { writable, byName, root } = await fixture();
  const outsideDir = path.join(root, 'outside-dir');
  await fs.mkdir(outsideDir, { recursive: true });
  const link = path.join(writable, 'link-out');
  try {
    if (process.platform === 'win32') {
      execFileSync('cmd', ['/c', 'mklink', '/J', link, outsideDir], { stdio: 'pipe' });
    } else {
      await fs.symlink(outsideDir, link, 'dir');
    }
  } catch {
    t.skip('当前账户无法创建 junction/符号链接，越界写入未实测');
    return;
  }
  await assert.rejects(() => byName.get('write').execute({ file_path: path.join(link, 'evil.md'), content: 'x' }), /WRITE_OUTSIDE/);
});

test('remember 写待确认记忆箱并带 sessionId；search_sessions 可检索历史；handoff 与 write_plan 正常', async () => {
  const { memberDir, byName } = await fixture();
  const results = [];
  results.push(await byName.get('remember').execute({ text: '记住一条口径', type: '决策' }, { sessionId: 's-tools' }));
  results.push(await byName.get('remember').execute({ text: '记住一条口径', type: '决策' }, { sessionId: 's-tools' }));
  assert.match(results[0], /已记入待确认/);
  assert.match(results[1], /已经在待确认/);
  const inbox = (await fs.readFile(path.join(memberDir, 'memory', 'inbox.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(inbox.length, 1);
  const entry = JSON.parse(inbox[0]);
  assert.equal(entry.text, '记住一条口径');
  assert.equal(entry.sessionId, 's-tools');

  appendHistory(memberDir, 's-history', [{ role: 'user', content: '上周讨论过唯一检索口径' }, { role: 'assistant', content: '对' }]);
  const found = await byName.get('search_sessions').execute({ query: '检索口径' });
  assert.match(found, /命中 1 条/);
  assert.match(found, /s-history/);

  const updated = await byName.get('handoff_update').execute({ goal: '完成交接', facts: [{ text: '已核实', verified: true }] }, { sessionId: 's-tools' });
  assert.match(updated, /已记下交接/);
  const saved = await readHandoff(memberDir, 's-tools');
  assert.equal(saved.goal, '完成交接');
  assert.equal(saved.facts[0].verified, true);
  const read = JSON.parse(await byName.get('handoff_read').execute({}, { sessionId: 's-tools' }));
  assert.equal(read.goal, '完成交接');

  const plan = await byName.get('write_plan').execute({ title: '测试 规划', content: '# 目标\n- 步骤' });
  assert.match(plan, /plans/);
  const file = plan.split('\n')[0];
  assert.equal(await fs.readFile(file, 'utf8'), '# 目标\n- 步骤');
});

test('skill_load / skill_read_reference：按需读技能正文与 references，越界路径拒绝', async () => {
  const { byName } = await fixture();
  const body = await byName.get('skill_load').execute({ name: 'demo' });
  assert.match(body, /技能正文/);
  assert.equal(await byName.get('skill_read_reference').execute({ name: 'demo', path: 'references/note.md' }), '参考资料');
  await assert.rejects(() => byName.get('skill_read_reference').execute({ name: 'demo', path: '../x.md' }), /SKILL_BAD_REFERENCE_PATH/);
  await assert.rejects(() => byName.get('skill_load').execute({ name: 'nope' }), /SKILL_NOT_FOUND/);
});
