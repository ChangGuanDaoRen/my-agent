// Phase 4.1：Invocation-scoped Context 与 Runtime Pool / Lease 隔离、引用计数、动态事件路由与复用。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createInvocationContext, createRunContext, runWithInvocationContext,
  currentInvocationContext, currentInvocationSessionId,
} from '../kernel/runtime/run-context.mjs';
import { createRuntimePool, RuntimePool, runtimeConfigKey } from '../kernel/runtime/runtime-pool.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });
async function tempDir(prefix = 'myagent-p4-pool-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

test('Invocation Context：并发异步作用域互不串 Session/emitter，不依赖全局 current', async () => {
  assert.equal(currentInvocationContext(), null);
  assert.equal(currentInvocationSessionId(''), '');
  const eventsA = [];
  const eventsB = [];
  const invA = createInvocationContext({ memberId: 'm-1', sessionId: 's-A', requestId: 'rA', emit: (e) => eventsA.push(e) });
  const invB = createInvocationContext({ memberId: 'm-1', sessionId: 's-B', requestId: 'rB', emit: (e) => eventsB.push(e) });
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const taskA = runWithInvocationContext(invA, async () => {
    await delay(30);
    invA.emit && currentInvocationContext().emit({ type: 'from', who: 'A' });
    assert.equal(currentInvocationSessionId(), 's-A');
    return currentInvocationContext().sessionId;
  });
  const taskB = runWithInvocationContext(invB, async () => {
    await delay(5);
    currentInvocationContext().emit({ type: 'from', who: 'B' });
    assert.equal(currentInvocationSessionId(), 's-B');
    return currentInvocationContext().sessionId;
  });
  assert.deepEqual(await Promise.all([taskA, taskB]), ['s-A', 's-B']);
  assert.equal(currentInvocationContext(), null, '异步作用域退出后恢复上层（全局无残留 current）');
  assert.deepEqual(eventsA, [{ type: 'from', who: 'A' }]);
  assert.deepEqual(eventsB, [{ type: 'from', who: 'B' }]);
  // RunContext 仍捕获自己的 Session ID，并带 requestId 字段
  const rc = createRunContext({
    memberId: 'm-1', sessionId: 's-R', turnId: 'turn-1', runId: 'run-00000000-0000-4000-8000-000000000001',
    permissionLevel: 'user', sessionMode: 'normal', requestId: 'req-R',
    model: { model: 'm' }, emit: () => {}, runtime: null,
  });
  assert.equal(rc.requestId, 'req-R');
  assert.equal(rc.getSessionId(), 's-R');
});

test('RuntimePool：静态相同配置跨 Session 共享 Runtime，动态 getSessionId/emit 始终取当前 Invocation', async () => {
  const dir = await tempDir();
  const memberDir = path.join(dir, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const member = { id: 'm-pool', name: 'pool', profile: { permissionLevel: 'user' }, mcpServers: [] };
  const created = [];
  let closeCount = 0;
  const pool = createRuntimePool({
    createRuntimeImpl: async ({ emit, getSessionId }) => {
      const runtime = {
        closed: false,
        getSessionId,
        emit,
        emitStatus: (payload) => emit({ type: 'status', phase: 'mcp_ready', ...payload }),
        tools: [],
        close() { this.closed = true; closeCount += 1; },
      };
      runtime.emitStatus({ created: true });
      created.push(runtime);
      return runtime;
    },
  });
  const eventsA = [];
  const eventsB = [];
  const invA = createInvocationContext({ memberId: member.id, sessionId: 's-A', requestId: 'rA', emit: (e) => eventsA.push(e) });
  const invB = createInvocationContext({ memberId: member.id, sessionId: 's-B', requestId: 'rB', emit: (e) => eventsB.push(e) });
  const leaseA = await runWithInvocationContext(invA, () => pool.acquire({ member, memberDir, root: dir }));
  assert.deepEqual(eventsA, [{ type: 'status', phase: 'mcp_ready', created: true }], '创建时 MCP 状态发给触发创建的请求 A');
  assert.deepEqual(eventsB, []);
  const leaseB = await runWithInvocationContext(invB, () => pool.acquire({ member, memberDir, root: dir }));
  assert.equal(leaseB.runtime, leaseA.runtime, '相同静态配置共享同一个 Runtime 实例（不重复起 MCP）');
  assert.equal(created.length, 1);
  assert.equal(pool.stats().entries[0].refs, 2);
  const [sidA, sidB] = await Promise.all([
    runWithInvocationContext(invA, async () => { await Promise.resolve(); return leaseA.runtime.getSessionId(); }),
    runWithInvocationContext(invB, async () => { await Promise.resolve(); return leaseB.runtime.getSessionId(); }),
  ]);
  assert.equal(sidA, 's-A');
  assert.equal(sidB, 's-B', '共享 Runtime 的动态 getSessionId 不捕获创建时 Session');
  runWithInvocationContext(invA, () => leaseA.runtime.emitStatus({ tick: 'A' }));
  runWithInvocationContext(invB, () => leaseB.runtime.emitStatus({ tick: 'B' }));
  assert.deepEqual(eventsA.at(-1), { type: 'status', phase: 'mcp_ready', tick: 'A' });
  assert.deepEqual(eventsB.at(-1), { type: 'status', phase: 'mcp_ready', tick: 'B' });
  // A 释放不能关闭 B 仍在用的 Runtime
  assert.equal(leaseA.release(), true);
  assert.equal(leaseA.release(), false, '重复 release 幂等（不会二次减引用计数）');
  assert.equal(pool.stats().entries[0].refs, 1);
  assert.equal(created[0].closed, false);
  assert.equal(pool.stats().entries[0].refs, 1);
  // B 释放后仍保留连接供后续复用（不无条件每轮重启 MCP）
  leaseB.release();
  assert.equal(created[0].closed, false);
  const leaseC = await runWithInvocationContext(invB, () => pool.acquire({ member, memberDir, root: dir }));
  assert.equal(leaseC.runtime, created[0], '连接复用');
  assert.equal(created.length, 1);
  // 配置变化使旧条目退休：新 Session 拿新 Runtime，旧活跃 lease 释放后才关闭旧实例
  const memberNew = { ...member, executionContext: { task: 'new', workspaces: [dir], env: {} } };
  assert.notEqual(
    runtimeConfigKey({ member, memberDir, root: dir, codeFingerprint: 'same-code' }),
    runtimeConfigKey({ member: memberNew, memberDir, root: dir, codeFingerprint: 'same-code' }),
    'executionContext 不同必须产生不同静态 key，不可共享 Runtime',
  );
  const leaseD = await runWithInvocationContext(invA, () => pool.acquire({ member: memberNew, memberDir, root: dir }));
  assert.notEqual(leaseD.runtime, leaseC.runtime);
  assert.equal(pool.stats().entries.find((e) => e.key === leaseC.key).retired, true);
  assert.equal(created[0].closed, false, '旧条目被退休但 leaseC 仍活跃，不可关闭');
  leaseC.release();
  assert.equal(created[0].closed, true, '旧条目最后一个 lease 释放后关闭');
  assert.equal(created.find((r) => r === leaseD.runtime).closed, false, '活跃 lease 的 Runtime 在池关闭时也等引用归零再关');
  pool.dispose();
  assert.equal(created.find((r) => r === leaseD.runtime).closed, false);
  leaseD.release();
  assert.equal(created.find((r) => r === leaseD.runtime).closed, true, '池关闭后最后一个 lease 释放立即回收');
});

test('RuntimePool 真实 createRuntime：共享 Host Tools 的 remember/goal 按当前 Invocation Session 执行', async () => {
  const dir = await tempDir();
  const home = path.join(dir, 'home');
  const memberDir = path.join(home, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  process.env.MY_AGENT_HOME = home;
  const member = { id: 'm-realpool', name: '实池', profile: { permissionLevel: 'user' }, mcpServers: [] };
  const eventsA = [];
  const eventsB = [];
  const pool = new RuntimePool();
  const invA = createInvocationContext({ memberId: member.id, sessionId: 's-real-A', requestId: 'rA', emit: (e) => eventsA.push(e) });
  const invB = createInvocationContext({ memberId: member.id, sessionId: 's-real-B', requestId: 'rB', emit: (e) => eventsB.push(e) });
  const leaseA = await runWithInvocationContext(invA, () => pool.acquire({ member, memberDir, root: home }));
  const leaseB = await runWithInvocationContext(invB, () => pool.acquire({ member, memberDir, root: home }));
  try {
    assert.equal(leaseA.runtime, leaseB.runtime);
    const remember = leaseA.runtime.tools.find((tool) => tool.name === 'remember');
    const goalList = leaseA.runtime.tools.find((tool) => tool.name === 'goal_list');
    assert.ok(remember && goalList);
    await runWithInvocationContext(invA, () => remember.execute({ text: 'A 会话的记忆', type: '事实' }));
    await runWithInvocationContext(invB, () => remember.execute({ text: 'B 会话的记忆', type: '事实' }));
    await runWithInvocationContext(invA, () => remember.execute({ text: 'A 显式上下文', type: '事实' }, { sessionId: 's-real-A' }));
    const inbox = (await fs.readFile(path.join(memberDir, 'memory', 'inbox.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(inbox.find((item) => item.text === 'A 会话的记忆').sessionId, 's-real-A');
    assert.equal(inbox.find((item) => item.text === 'B 会话的记忆').sessionId, 's-real-B');
    const listA = JSON.parse(await runWithInvocationContext(invA, () => goalList.execute({})));
    const listB = JSON.parse(await runWithInvocationContext(invB, () => goalList.execute({})));
    assert.equal(listA.sessionId, 's-real-A');
    assert.equal(listB.sessionId, 's-real-B');
    assert.equal(currentInvocationContext(), null);
  } finally {
    leaseA.release();
    leaseB.release();
    pool.dispose();
  }
});
