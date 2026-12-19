// P1-4：活进程但心跳延迟不可抢锁、回收竞态/损坏/所有权 fencing。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withFileLock, isStaleLock, assertLockOwner } from '../kernel/lockfile.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });
async function tempDir() { const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-fence-')); dirs.push(dir); return dir; }

test('owner PID 存活、mtime 很老：另一个请求等锁超时 LOCKED，不删除旧锁', async () => {
  const dir = await tempDir();
  const lock = path.join(dir, 'live.lock');
  const body = JSON.stringify({ token: 'live-owner', pid: process.pid, at: 0 });
  await fs.writeFile(lock, body, 'utf8');
  const old = new Date(Date.now() - 120_000);
  await fs.utimes(lock, old, old);
  await assert.rejects(
    () => withFileLock(lock, () => 'should-not-run', { timeoutMs: 120, staleMs: 1000 }),
    /LOCKED/,
  );
  assert.equal(await fs.readFile(lock, 'utf8'), body, '不能抢走活 owner 的锁');
  await fs.rm(lock, { force: true });
});

test('锁文件损坏/缺 token：保守不回收，超时 LOCKED', async () => {
  const dir = await tempDir();
  for (const [name, content] of [['corrupt.lock', '{bad json'], ['notoken.lock', JSON.stringify({ pid: 2_000_000_001 })]]) {
    const lock = path.join(dir, name);
    await fs.writeFile(lock, content, 'utf8');
    const old = new Date(Date.now() - 120_000);
    await fs.utimes(lock, old, old);
    await assert.rejects(() => withFileLock(lock, () => 'x', { timeoutMs: 80, staleMs: 1000 }), /LOCKED/);
    assert.equal(await fs.readFile(lock, 'utf8'), content);
    await fs.rm(lock, { force: true });
  }
});

test('fencing：owner 失去锁后被替换，assertOwner 抛出 LOCK_OWNERSHIP_LOST，且释放不删新锁', async () => {
  const dir = await tempDir();
  const lock = path.join(dir, 'fence.lock');
  let fence = null;
  await withFileLock(lock, async (guard) => {
    fence = guard;
    await guard.assertOwner();
    const current = JSON.parse(await fs.readFile(lock, 'utf8'));
    assert.equal(current.token, guard.token);
    // 模拟锁被回收后新 owner 接管
    await fs.writeFile(lock, JSON.stringify({ token: 'new-owner', pid: process.pid, at: Date.now() }), 'utf8');
    await assert.rejects(() => assertLockOwner(lock, guard.token), /LOCK_OWNERSHIP_LOST/);
  });
  const left = JSON.parse(await fs.readFile(lock, 'utf8'));
  assert.equal(left.token, 'new-owner', '原 owner 不能删除新 owner 的锁');
  await fs.rm(lock, { force: true });
});

test('并发获取严格串行且完成后不残留锁', async () => {
  const dir = await tempDir();
  const lock = path.join(dir, 'many.lock');
  let active = 0; let max = 0;
  await Promise.all(Array.from({ length: 8 }, () => withFileLock(lock, async (guard) => {
    await guard.assertOwner();
    active += 1; max = Math.max(max, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
  }, { timeoutMs: 2000 })));
  assert.equal(max, 1);
  await assert.rejects(() => fs.stat(lock), /ENOENT/);
});
