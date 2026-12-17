// 特派委员写权口径（2026-12-16 用户令，取消写权限制）：
//   · 特派委员：无写根限制（writeRoots 为空），内置 write/edit 可写任意路径；
//   · 中央委员：写根仍固定 WRITE_ROOT（C:/central）；
//   · 工作区可以多个，每个工作区一份 agent-toolkit（旧称 my-workshop）工具。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeMember, dispatchMember, revertMember, WRITE_ROOT } from '../server/store.mjs';
import { workshopServers, workshopTargets, slugForServer } from '../kernel/workshops.mjs';
import { buildMcpServers } from '../kernel/mcp-servers.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function workspace(name) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `myagent-ws-${name}-`));
  dirs.push(root);
  return root;
}

test('normalizeMember：特派委员默认受限档位，只直接写中央区域（工作区走 Toolkit）', () => {
  const member = normalizeMember({
    id: 'm-test', kind: 'dispatched', workshop: 'C:/work/alpha', workspace: 'C:/work/alpha',
    writeRoot: 'C:/work/alpha', writeRoots: ['C:/work/alpha'], mcp: [],
  });
  assert.deepEqual(member.writeRoots, ['C:/central']);
  assert.equal(member.writeRoot, 'C:/central');
  assert.equal(member.profile.permissionLevel, 'restricted');
  assert.deepEqual(member.workspaces, ['C:/work/alpha']);
  assert.equal(member.workshop, 'C:/work/alpha');
});

test('dispatchMember：两个工作区都记下，默认受限档位只写中央区域', async () => {
  const alpha = await workspace('alpha');
  const beta = await workspace('beta');
  const member = normalizeMember({ id: 'm-test', kind: 'central', mcp: [] });
  dispatchMember(member, [alpha, beta]);
  assert.equal(member.kind, 'dispatched');
  assert.deepEqual(member.workspaces, [alpha, beta]);
  assert.equal(member.workshop, alpha);
  assert.deepEqual(member.writeRoots, ['C:/central']);
  assert.equal(member.writeRoot, 'C:/central');
  assert.equal(member.profile.permissionLevel, 'restricted');
  // 派工只换工作区，不改 cwd：和普通中央委员的默认 cwd 一致
  assert.equal(member.cwd, normalizeMember({ id: 'm-central-ref', kind: 'central' }).cwd);
});

test('dispatchMember：目录不存在直接拒绝，不动原对象', async () => {
  const member = normalizeMember({ id: 'm-test', kind: 'central', mcp: [] });
  const before = JSON.stringify(member);
  assert.throws(() => dispatchMember(member, ['C:/definitely/not/here-20261213']), /工作区不存在/);
  assert.equal(JSON.stringify(member), before);
});

test('revertMember：收回工作区，写根恢复为中央委员的 WRITE_ROOT', async () => {
  const alpha = await workspace('alpha');
  const member = normalizeMember({ id: 'm-test', kind: 'central', mcp: [] });
  dispatchMember(member, [alpha]);
  revertMember(member);
  assert.equal(member.kind, 'central');
  assert.deepEqual(member.workspaces, []);
  assert.equal(member.workshop, WRITE_ROOT);
  assert.equal(member.writeRoot, WRITE_ROOT);
  assert.deepEqual(member.writeRoots, [WRITE_ROOT]);
});

test('workshopTargets：优先 workspaces，老记录退回单个 workshop', () => {
  assert.deepEqual(workshopTargets({ workspaces: ['C:/a', 'C:/b'], workshop: 'C:/a' }), ['C:/a', 'C:/b']);
  assert.deepEqual(workshopTargets({ workshop: 'C:/old' }), ['C:/old']);
  assert.deepEqual(workshopTargets({}), []);
  assert.deepEqual(workshopTargets({ workspaces: ['C:/a', 'C:/a'] }), ['C:/a']);
});

test('workshopServers：单工作区用原名；多工作区按目录名，撞名加序号', () => {
  assert.deepEqual(workshopServers('my-workshop', ['C:/work/alpha'], []), [
    { serverName: 'my-workshop', workspace: 'C:/work/alpha' },
  ]);
  // 多工作区：名字只由目录决定，与传参顺序无关
  const list = workshopServers('my-workshop', ['C:/work/alpha', 'C:/work/beta', 'C:/work/beta'], ['memory']);
  assert.deepEqual(list, [
    { serverName: 'my-workshop-alpha', workspace: 'C:/work/alpha' },
    { serverName: 'my-workshop-beta', workspace: 'C:/work/beta' },
  ]);
  // 不同根下的同名目录：按路径排序加序号，且名字跟着目录走
  const collided = workshopServers('my-workshop', ['C:/a/x', 'C:/b/x'], []);
  assert.deepEqual(collided, [
    { serverName: 'my-workshop-x', workspace: 'C:/a/x' },
    { serverName: 'my-workshop-x-2', workspace: 'C:/b/x' },
  ]);
  assert.equal(slugForServer('C:/工作区/甲'), 'ws');
});

test('workshopServers：顺序变化 / 增删工作区，任何目录的名字都不变', () => {
  const alpha = 'C:/work/alpha';
  const beta = 'C:/work/beta';
  const gamma = 'C:/work/gamma';
  const nameOf = (list, dir) => workshopServers('my-workshop', list).find((item) => item.workspace === dir).serverName;

  const forward = [alpha, beta, gamma];
  const backward = [gamma, beta, alpha];
  for (const dir of forward) {
    assert.equal(nameOf(forward, dir), nameOf(backward, dir), `${dir} 的名字不该随顺序变化`);
  }
  assert.equal(nameOf(forward, alpha), 'my-workshop-alpha');

  // 删掉 beta，alpha 与 gamma 的名字都不变
  const withoutBeta = [alpha, gamma];
  assert.equal(nameOf(withoutBeta, alpha), 'my-workshop-alpha');
  assert.equal(nameOf(withoutBeta, gamma), 'my-workshop-gamma');

  // 新加 delta 到最前面，老工作区名字都不变
  const withDelta = ['C:/work/delta', alpha, beta];
  assert.equal(nameOf(withDelta, alpha), 'my-workshop-alpha');
  assert.equal(nameOf(withDelta, beta), 'my-workshop-beta');

  // 同名目录分属不同根：顺序颠倒后，每个目录仍绑自己那个名字
  const same = workshopServers('my-workshop', ['C:/a/x', 'C:/b/x']);
  const sameReversed = workshopServers('my-workshop', ['C:/b/x', 'C:/a/x']);
  assert.equal(same.find((i) => i.workspace === 'C:/a/x').serverName, 'my-workshop-x');
  assert.equal(sameReversed.find((i) => i.workspace === 'C:/a/x').serverName, 'my-workshop-x');
  assert.equal(sameReversed.find((i) => i.workspace === 'C:/b/x').serverName, 'my-workshop-x-2');

  // 已占用的服务名一律避开
  const taken = ['my-workshop-alpha'];
  const avoided = workshopServers('my-workshop', [alpha, beta], taken);
  assert.ok(!taken.includes(avoided.find((i) => i.workspace === alpha).serverName));
});

test('buildMcpServers：一个工作区一份 agent-toolkit/legacy my-workshop，退休基础包不再启动', async () => {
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
  // 多工作区时名字只由目录决定（单工作区才用原名 my-workshop）
  assert.match(shops[0].serverName, /^my-workshop-/);
  assert.match(shops[1].serverName, /^my-workshop-/);
  assert.notEqual(shops[0].serverName, shops[1].serverName);

  assert.equal(servers.some((server) => server.serverName === 'my-agent-base'), false, '基础包 MCP 已退役，不再启动');
  assert.deepEqual(shops.map((server) => server.workspace), [alpha, beta], '工作区参数要带到 spec 里供 Host 生成提示词');
  // 服务名只由目录决定，和顺序无关
  assert.match(shops[0].serverName, /^my-workshop-/);
  assert.match(shops[1].serverName, /^my-workshop-/);
});

test('buildMcpServers：多工作区的名字稳定，workspace 字段与启动参数一一对应（agent-toolkit/workspaceArg）', async () => {
  const alpha = await workspace('alpha');
  const beta = await workspace('beta');
  const catalog = {
    'agent-toolkit': { transport: 'stdio', command: 'node', args: ['mcp.mjs'], workspaceArg: true },
  };
  const build = (list) => {
    const member = normalizeMember({ id: 'm-test', kind: 'dispatched', mcp: ['agent-toolkit'] });
    dispatchMember(member, list);
    return buildMcpServers({ member, memberDir: 'C:/tmp/member', catalog, root: 'C:/agent' });
  };

  const forward = build([alpha, beta]);
  const backward = build([beta, alpha]);
  const nameOf = (servers, dir) => {
    const shop = servers.find((server) => (server.args[server.args.indexOf('--workspace') + 1] || server.args[server.args.indexOf('--workshop') + 1]) === dir);
    return shop?.serverName;
  };
  assert.equal(nameOf(forward, alpha), nameOf(backward, alpha));
  assert.equal(nameOf(forward, beta), nameOf(backward, beta));
  assert.notEqual(nameOf(forward, alpha), nameOf(forward, beta));
  for (const servers of [forward, backward]) {
    assert.equal(servers.length, 2);
    assert.equal(servers.every((server) => server.args.includes('--workspace') && !server.args.includes('--workshop')), true, 'agent-toolkit 统一用 --workspace');
    for (const server of servers) {
      const dir = server.args[server.args.indexOf('--workspace') + 1] || server.args[server.args.indexOf('--workshop') + 1];
      assert.equal(server.workspace, dir, 'spec.workspace 必须与工作区参数一致');
      assert.equal(nameOf(servers, dir), server.serverName);
    }
  }
});

test('buildMcpServers：旧基础包/人格配置不再启动任何进程', async () => {
  const alpha = await workspace('alpha');
  const catalog = {
    'my-agent-base': { transport: 'stdio', command: 'node', args: ['base.mjs'], contextArg: true },
    persona: { transport: 'stdio', command: 'node', args: ['persona.mjs'], contextArg: true },
  };
  const member = normalizeMember({ id: 'm-test', kind: 'dispatched', mcp: ['my-agent-base', 'persona'] });
  dispatchMember(member, [alpha]);
  member.mcp = ['my-agent-base', 'persona'];
  const servers = buildMcpServers({ member, memberDir: 'C:/tmp/member', catalog, root: 'C:/agent' });
  assert.equal(servers.length, 0);
});
