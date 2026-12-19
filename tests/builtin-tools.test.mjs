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
  // 夹具用用户档（可写全盘，秘密目录除外）来测 read/write/edit 等基础能力；受限/可执行档的边界在下面单独测。
  const tools = createHostTools({ member: { id: 'm-fixture', profile: { permissionLevel: 'user' } }, memberDir, root, skillsRoot });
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

test('文件工具：read/write/edit/ls/grep/glob/find 正常（用户档可写全盘，秘密目录除外）', async () => {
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

  const secretDir = path.join(root, 'secret-area');
  await fs.mkdir(secretDir, { recursive: true });
  const prevSecret = process.env.MY_AGENT_SECRET_DIRS;
  process.env.MY_AGENT_SECRET_DIRS = secretDir;
  try {
    await assert.rejects(() => byName.get('write').execute({ file_path: path.join(secretDir, 'x.md'), content: 'x' }), /SECRET_PATH_DENIED/);
    await assert.rejects(() => byName.get('read').execute({ file_path: path.join(secretDir, 'x.md') }), /SECRET_PATH_DENIED/);
  } finally {
    if (prevSecret === undefined) delete process.env.MY_AGENT_SECRET_DIRS;
    else process.env.MY_AGENT_SECRET_DIRS = prevSecret;
  }
});

test('文件工具：受限/用户/管理员档位写边界不同；读取全盘但秘密目录入口拒绝', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-dispatch-write-'));
  dirs.push(root);
  const writable = path.join(root, 'central-sim');
  const memberDir = path.join(root, 'member');
  const skillsRoot = path.join(root, 'skills');
  const secretDir = path.join(root, 'secret-area');
  await fs.mkdir(writable, { recursive: true });
  await fs.mkdir(secretDir, { recursive: true });
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  await fs.mkdir(skillsRoot, { recursive: true });
  await fs.writeFile(path.join(secretDir, 'vault.json'), '{"token":"never-read"}');
  const prevSecret = process.env.MY_AGENT_SECRET_DIRS;
  process.env.MY_AGENT_SECRET_DIRS = secretDir;
  try {
    // 受限制档（默认）：只读全盘＋读类 MCP；不能写（连旧 C:/central 写根也不行），没有 process_run
    const restrictedTools = createHostTools({ member: { profile: { permissionLevel: 'restricted' } }, memberDir, root, skillsRoot });
    const restricted = new Map(restrictedTools.map((tool) => [tool.name, tool]));
    assert.equal(restricted.has('process_run'), false);
    const outside = path.join(root, 'outside.md');
    await assert.rejects(() => restricted.get('write').execute({ file_path: path.join(writable, 'central.md'), content: '中央资料' }), /WRITE_OUTSIDE/);
    await assert.rejects(() => restricted.get('write').execute({ file_path: outside, content: 'x' }), /WRITE_OUTSIDE/);
    assert.equal(await fs.stat(outside).then(() => true).catch(() => false), false);
    // 全盘读取（工作区外可读），但秘密目录入口拒绝
    const publicFile = path.join(root, 'public.txt');
    await fs.writeFile(publicFile, '公开资料');
    const read = await restricted.get('read').execute({ file_path: publicFile });
    assert.match(read, /公开资料/);
    await assert.rejects(() => restricted.get('read').execute({ file_path: path.join(secretDir, 'vault.json') }), /SECRET_PATH_DENIED/);
    await assert.rejects(() => restricted.get('write').execute({ file_path: path.join(secretDir, 'x.md'), content: 'x' }), /SECRET_PATH_DENIED/);
    await assert.rejects(() => restricted.get('grep').execute({ pattern: 'token', path: secretDir }), /SECRET_PATH_DENIED/);
    const grep = await restricted.get('grep').execute({ pattern: 'never-read', path: root });
    assert.equal(/never-read/.test(grep), false, '秘密目录内容不能出现在 grep 结果');
    const ctx = JSON.parse(await restricted.get('execution_context_read').execute({}));
    assert.equal(ctx.permissionLevel, 'restricted');
    assert.equal(ctx.writeUnrestricted, false);
    assert.equal(ctx.toolkit, false);
    assert.equal(ctx.toolkitRequiredForWorkspace, false);
    assert.equal(ctx.directExec, false);

    // 可执行档：在受限制基础上放行 agent-toolkit，但内置写仍无、无 process_run
    const executableTools = createHostTools({ member: { profile: { permissionLevel: 'executable' } }, memberDir, root, skillsRoot });
    const executable = new Map(executableTools.map((tool) => [tool.name, tool]));
    assert.equal(executable.has('process_run'), false);
    await assert.rejects(() => executable.get('write').execute({ file_path: outside, content: 'x' }), /WRITE_OUTSIDE/);
    const ectx = JSON.parse(await executable.get('execution_context_read').execute({}));
    assert.equal(ectx.permissionLevel, 'executable');
    assert.equal(ectx.toolkit, true);
    assert.equal(ectx.toolkitRequiredForWorkspace, true);
    assert.equal(ectx.directExec, false);

    // 用户权限：可写全盘除秘密目录，并有 process_run
    const userTools = createHostTools({ member: { kind: 'dispatched', profile: { permissionLevel: 'user' } }, memberDir, root, skillsRoot });
    const user = new Map(userTools.map((tool) => [tool.name, tool]));
    assert.equal(user.has('process_run'), true);
    await user.get('write').execute({ file_path: outside, content: '用户档位可写' });
    assert.equal(await fs.readFile(outside, 'utf8'), '用户档位可写');
    await assert.rejects(() => user.get('write').execute({ file_path: path.join(secretDir, 'y.md'), content: 'x' }), /SECRET_PATH_DENIED/);
    const ran = JSON.parse(await user.get('process_run').execute({ command: process.execPath, args: ['-e', 'console.log("ok-process")'] }));
    assert.equal(ran.ok, true);
    assert.match(ran.stdout, /ok-process/);

    // 用户档同用户（这里测管理员档）：有管理员档也是可写全盘＋process_run
    const adminTools = createHostTools({ member: { profile: { permissionLevel: 'admin' } }, memberDir, root, skillsRoot });
    const admin = new Map(adminTools.map((tool) => [tool.name, tool]));
    assert.equal(admin.has('process_run'), true);
    await admin.get('write').execute({ file_path: path.join(writable, 'admin.md'), content: '管理员档可写' });

    // 旧 kind='central' 不再特殊：默认受限制档（只读，无 process_run，不能写）
    const centralTools = createHostTools({ member: { kind: 'central' }, memberDir, root, skillsRoot });
    const central = new Map(centralTools.map((tool) => [tool.name, tool]));
    assert.equal(central.has('process_run'), false);
    await assert.rejects(() => central.get('write').execute({ file_path: path.join(root, 'blocked.md'), content: 'x' }), /WRITE_OUTSIDE/);
  } finally {
    if (prevSecret === undefined) delete process.env.MY_AGENT_SECRET_DIRS;
    else process.env.MY_AGENT_SECRET_DIRS = prevSecret;
  }
});

test('文件工具：junction/符号链接指向秘密目录仍拒绝', async (t) => {
  const { writable, byName, root } = await fixture();
  const secretDir = path.join(root, 'secret-dir');
  await fs.mkdir(secretDir, { recursive: true });
  const link = path.join(writable, 'link-out');
  try {
    if (process.platform === 'win32') {
      execFileSync('cmd', ['/c', 'mklink', '/J', link, secretDir], { stdio: 'pipe' });
    } else {
      await fs.symlink(secretDir, link, 'dir');
    }
  } catch {
    t.skip('当前账户无法创建 junction/符号链接，越界写入未实测');
    return;
  }
  const prevSecret = process.env.MY_AGENT_SECRET_DIRS;
  process.env.MY_AGENT_SECRET_DIRS = secretDir;
  try {
    await assert.rejects(() => byName.get('write').execute({ file_path: path.join(link, 'evil.md'), content: 'x' }), /SECRET_PATH_DENIED/);
  } finally {
    if (prevSecret === undefined) delete process.env.MY_AGENT_SECRET_DIRS;
    else process.env.MY_AGENT_SECRET_DIRS = prevSecret;
  }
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

test('process_run 超时：等进程树真的清理完再返回，子孙进程不残留', async () => {
  const { memberDir, root, skillsRoot } = await fixture();
  const userTools = createHostTools({ member: { kind: 'dispatched', profile: { permissionLevel: 'user' } }, memberDir, root, skillsRoot });
  const now = Date.now();
  const pidFile = path.join(root, `child-${now}.pid`);
  const code = [
    "const { spawn } = require('node:child_process');",
    "const fs = require('node:fs');",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    'setInterval(() => {}, 1000);',
  ].join(' ');
  const tool = userTools.find((item) => item.name === 'process_run');
  const out = JSON.parse(await tool.execute({ command: process.execPath, args: ['-e', code], timeoutMs: 1200 }));
  assert.equal(out.timedOut, true);
  assert.equal(out.status, 'timeout');
  assert.equal(out.ok, false);
  assert.equal(out.treeKilled, true, '返回前必须确认进程树已结束');
  const childPid = Number(await fs.readFile(pidFile, 'utf8'));
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  let alive = true;
  try { process.kill(childPid, 0); } catch { alive = false; }
  assert.equal(alive, false, '父进程超时被杀后，子进程不能还活着');
});

test('skill_load / skill_read_reference：按需读技能正文与 references，越界路径拒绝', async () => {
  const { byName } = await fixture();
  const body = await byName.get('skill_load').execute({ name: 'demo' });
  assert.match(body, /技能正文/);
  assert.equal(await byName.get('skill_read_reference').execute({ name: 'demo', path: 'references/note.md' }), '参考资料');
  await assert.rejects(() => byName.get('skill_read_reference').execute({ name: 'demo', path: '../x.md' }), /SKILL_BAD_REFERENCE_PATH/);
  await assert.rejects(() => byName.get('skill_load').execute({ name: 'nope' }), /SKILL_NOT_FOUND/);
});
