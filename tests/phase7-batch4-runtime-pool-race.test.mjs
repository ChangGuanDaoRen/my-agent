// Batch 4：Runtime Pool Lease 竞争 —— 并发 acquire 共享同一创建 Promise、引用计数、dispose 延迟关闭。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntimePool } from '../kernel/runtime/runtime-pool.mjs';
import { createInvocationContext, runWithInvocationContext } from '../kernel/runtime/run-context.mjs';

async function tempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-b4-pool-'));
  const memberDir = path.join(dir, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  return { dir, memberDir };
}

const member = { id: 'm-pool-race', name: 'pool', profile: { permissionLevel: 'user' }, mcpServers: [] };

test('Runtime Pool：同 key 并发 acquire 只创建一次 Runtime（共享创建 Promise）', async () => {
  const { dir, memberDir } = await tempDir();
  let created = 0;
  const createdList = [];
  const pool = createRuntimePool({
    createRuntimeImpl: async () => {
      created += 1;
      await new Promise((r) => setTimeout(r, 15)); // 模拟慢启动
      const rt = { closed: false, tools: [], close() { this.closed = true; } };
      createdList.push(rt);
      return rt;
    },
  });
  const invA = createInvocationContext({ memberId: member.id, sessionId: 's-A', requestId: 'rA', emit: () => {} });
  const invB = createInvocationContext({ memberId: member.id, sessionId: 's-B', requestId: 'rB', emit: () => {} });
  const invC = createInvocationContext({ memberId: member.id, sessionId: 's-C', requestId: 'rC', emit: () => {} });
  const [leaseA, leaseB, leaseC] = await Promise.all([
    runWithInvocationContext(invA, () => pool.acquire({ member, memberDir, root: dir })),
    runWithInvocationContext(invB, () => pool.acquire({ member, memberDir, root: dir })),
    runWithInvocationContext(invC, () => pool.acquire({ member, memberDir, root: dir })),
  ]);
  assert.equal(created, 1, '并发 acquire 只创建一个 Runtime');
  assert.equal(leaseA.runtime, leaseB.runtime);
  assert.equal(leaseB.runtime, leaseC.runtime);
  assert.equal(pool.stats().entries[0].refs, 3, '三个 lease 引用计数正确');
  // 释放一个不影响其余
  assert.equal(leaseA.release(), true);
  assert.equal(pool.stats().entries[0].refs, 2);
  assert.equal(createdList[0].closed, false);
  leaseB.release();
  leaseC.release();
  assert.equal(pool.stats().entries[0].refs, 0);
  // 引用归零后再次 acquire 复用同一 Runtime 实例（连接复用）
  const leaseD = await runWithInvocationContext(invA, () => pool.acquire({ member, memberDir, root: dir }));
  assert.equal(leaseD.runtime, createdList[0], '连接复用，不重建');
  assert.equal(created, 1);
  leaseD.release();
});

test('Runtime Pool：dispose 时不打断活跃 lease，release 归零后才关闭 Runtime', async () => {
  const { dir, memberDir } = await tempDir();
  const createdList = [];
  const pool = createRuntimePool({
    createRuntimeImpl: async () => {
      const rt = { closed: false, tools: [], close() { this.closed = true; } };
      createdList.push(rt);
      return rt;
    },
  });
  const inv = createInvocationContext({ memberId: member.id, sessionId: 's-d', requestId: 'r', emit: () => {} });
  const lease = await runWithInvocationContext(inv, () => pool.acquire({ member, memberDir, root: dir }));
  pool.dispose();
  assert.equal(createdList[0].closed, false, '活跃 lease 期间 dispose 不关闭 Runtime');
  assert.equal(pool.stats().entries[0].retired, true);
  lease.release();
  assert.equal(createdList[0].closed, true, 'lease 释放归零后关闭');
  // dispose 后不能新 acquire
  await assert.rejects(() => pool.acquire({ member, memberDir, root: dir }), (e) => e.code === 'RUNTIME_POOL_CLOSED' || /RUNTIME_POOL_CLOSED/.test(e.message));
});
