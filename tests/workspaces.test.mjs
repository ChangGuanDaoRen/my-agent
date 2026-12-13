// 特派委员的新口径（2026-12-13）：
//   1. 写根固定 C:/agent——派到工作区不等于能写工作区；
//   2. 工作区可以多个，每个工作区一份 my-workshop 工具（名字要能对上目录）。
// 这几条一旦被改回去，委员就会绕过 my-workshop 直接往别人项目里写文件，所以单独测。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeMember, dispatchMember, revertMember, WRITE_ROOT } from '../server/store.mjs';
import { workshopServers, workshopTargets, slugForServer } from '../kernel/workshops.mjs';
import { buildMcpServers } from '../kernel/mcp-servers.mjs';
import { createFileTools } from '../kernel/tools.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function workspace(name) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `myagent-ws-${name}-`));
  dirs.push(root);
  return root;
}

test('normalizeMember：老的特派记录（写根=工作区）读进来就收回 C:/agent', () => {
  const member = normalizeMember({
    id: 'm-test', kind: 'dispatched', workshop: 'C:/work/alpha', workspace: 'C:/work/alpha',
    writeRoot: 'C:/work/alpha', writeRoots: ['C:/work/alpha'], mcp: [],
  });
  assert.deepEqual(member.writeRoots, [WRITE_ROOT]);
  assert.equal(member.writeRoot, WRITE_ROOT);
  assert.deepEqual(member.workspaces, ['C:/work/alpha']);
  assert.equal(member.workshop, 'C:/work/alpha');
});

test('dispatchMember：两个工作区都记下，写根仍是 C:/agent', async () => {
  const alpha = await workspace('alpha');
  const beta = await workspace('beta');
  const member = normalizeMember({ id: 'm-test', kind: 'central', mcp: [] });
  dispatchMember(member, [alpha, beta]);
  assert.equal(member.kind, 'dispatched');
  assert.deepEqual(member.workspaces, [alpha, beta]);
  assert.equal(member.workshop, alpha);
  assert.deepEqual(member.writeRoots, [WRITE_ROOT]);
  assert.equal(member.cwd, 'C:/agent/workspace');
});

test('dispatchMember：目录不存在直接拒绝，不动原对象', async () => {
  const member = normalizeMember({ id: 'm-test', kind: 'central', mcp: [] });
  const before = JSON.stringify(member);
  assert.throws(() => dispatchMember(member, ['C:/definitely/not/here-20261213']), /工作区不存在/);
  assert.equal(JSON.stringify(member), before);
});

test('revertMember：收回工作区，写根不变', async () => {
  const alpha = await workspace('alpha');
  const member = normalizeMember({ id: 'm-test', kind: 'central', mcp: [] });
  dispatchMember(member, [alpha]);
  revertMember(member);
  assert.equal(member.kind, 'central');
  assert.deepEqual(member.workspaces, []);
  assert.equal(member.workshop, WRITE_ROOT);
  assert.deepEqual(member.writeRoots, [WRITE_ROOT]);
});

test('workshopTargets：优先 workspaces，老记录退回单个 workshop', () => {
  assert.deepEqual(workshopTargets({ workspaces: ['C:/a', 'C:/b'], workshop: 'C:/a' }), ['C:/a', 'C:/b']);
  assert.deepEqual(workshopTargets({ workshop: 'C:/old' }), ['C:/old']);
  assert.deepEqual(workshopTargets({}), []);
  assert.deepEqual(workshopTargets({ workspaces: ['C:/a', 'C:/a'] }), ['C:/a']);
});

test('workshopServers：第一个用原名，其余按目录名，撞名加序号', () => {
  const list = workshopServers('my-workshop', ['C:/work/alpha', 'C:/work/beta', 'C:/work/beta'], ['my-workshop', 'memory']);
  assert.deepEqual(list, [
    { serverName: 'my-workshop', workspace: 'C:/work/alpha' },
    { serverName: 'my-workshop-beta', workspace: 'C:/work/beta' },
  ]);
  const collided = workshopServers('my-workshop', ['C:/a/x', 'C:/b/x'], ['my-workshop', 'my-workshop-x']);
  assert.deepEqual(collided.map((item) => item.serverName), ['my-workshop', 'my-workshop-x-2']);
  assert.equal(slugForServer('C:/工作区/甲'), 'ws');
});

test('buildMcpServers：一个工作区一份 my-workshop，基础包的上下文带上映射', async () => {
  const alpha = await workspace('alpha');
  const beta = await workspace('beta');
  const catalog = {
    'my-workshop': { transport: 'stdio', command: 'node', args: ['mcp.mjs'], workshopArg: true },
    'my-agent-base': { transport: 'stdio', command: 'node', args: ['base.mjs'], contextArg: true },
    memory: { transport: 'stdio', command: 'node', args: ['memory.mjs'] },
  };
  const member = normalizeMember({ id: 'm-test', kind: 'dispatched', mcp: ['my-agent-base', 'my-workshop', 'memory'] });
  dispatchMember(member, [alpha, beta]);
  const servers = buildMcpServers({ member, memberDir: 'C:/tmp/member', catalog, root: 'C:/agent' });

  const shops = servers.filter((server) => server.serverName.startsWith('my-workshop'));
  assert.equal(shops.length, 2);
  assert.deepEqual(shops.map((server) => server.args.slice(-2)), [['--workshop', alpha], ['--workshop', beta]]);
  assert.equal(shops[0].serverName, 'my-workshop');
  assert.match(shops[1].serverName, /^my-workshop-/);

  const base = servers.find((server) => server.serverName === 'my-agent-base');
  const context = JSON.parse(Buffer.from(base.args[base.args.indexOf('--context') + 1], 'base64').toString('utf8'));
  assert.deepEqual(context.workspaces, [alpha, beta]);
  assert.deepEqual(context.writeRoots, [WRITE_ROOT]);
  assert.deepEqual(context.workshopServers.map((item) => item.workspace), [alpha, beta]);
  assert.equal(context.workshopServers[0].serverName, shops[0].serverName);
});

test('buildMcpServers：没挂 my-workshop 时不起车间进程，上下文也没有映射', async () => {
  const alpha = await workspace('alpha');
  const catalog = {
    'my-agent-base': { transport: 'stdio', command: 'node', args: ['base.mjs'], contextArg: true },
  };
  const member = normalizeMember({ id: 'm-test', kind: 'dispatched', mcp: ['my-agent-base'] });
  dispatchMember(member, [alpha]);
  // 派遣会自动挂上 my-workshop（管工作区要用它）；这里模拟用户又把它取消勾选
  member.mcp = member.mcp.filter((name) => name !== 'my-workshop');
  const servers = buildMcpServers({ member, memberDir: 'C:/tmp/member', catalog, root: 'C:/agent' });
  assert.equal(servers.length, 1);
  const base = servers[0];
  const context = JSON.parse(Buffer.from(base.args[base.args.indexOf('--context') + 1], 'base64').toString('utf8'));
  assert.deepEqual(context.workshopServers, []);
  assert.deepEqual(context.workspaces, [alpha]);
});

test('文件工具：特派委员也写不进工作区，只能写 C:/agent', async () => {
  const alpha = await workspace('alpha');
  const member = normalizeMember({ id: 'm-test', kind: 'central', mcp: [] });
  dispatchMember(member, [alpha]);
  const tools = createFileTools({
    writeRoot: member.writeRoot, writeRoots: member.writeRoots, memberDir: 'C:/tmp/member', getSessionId: () => '',
  });
  const write = tools.find((tool) => tool.name === 'write');
  const edit = tools.find((tool) => tool.name === 'edit');
  await assert.rejects(() => write.execute({ file_path: path.join(alpha, 'x.txt'), content: 'x' }), /WRITE_OUTSIDE/);
  await assert.rejects(() => edit.execute({ file_path: path.join(alpha, 'x.txt'), oldText: 'a', newText: 'b' }), /EDIT_OUTSIDE/);
});

test('dispatchMember：派出去时自动挂上 my-workshop（目录里有这个服务才挂）', async () => {
  const alpha = await workspace('alpha');
  const catalog = { 'my-workshop': { transport: 'stdio' } };
  const member = normalizeMember({ id: 'm-test', kind: 'central', mcp: ['persona', 'my-agent-base'] });
  dispatchMember(member, [alpha], catalog);
  assert.ok(member.mcp.includes('my-workshop'));
  const again = normalizeMember({ id: 'm-test2', kind: 'central', mcp: ['persona'] });
  dispatchMember(again, [alpha], catalog);
  assert.equal(again.mcp.filter((name) => name === 'my-workshop').length, 1);

  // 目录里没有 my-workshop（例如刚克隆、data/mcp.json 还没建）就不硬塞
  const bare = normalizeMember({ id: 'm-test3', kind: 'central', mcp: ['persona'] });
  dispatchMember(bare, [alpha], {});
  assert.equal(bare.mcp.includes('my-workshop'), false);
});
