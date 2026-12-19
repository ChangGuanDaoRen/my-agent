// 跨进程文件锁加固：owner token、心跳、原子回收、所有权校验释放、不阻塞事件循环。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withFileLock, isStaleLock } from '../kernel/lockfile.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });

async function tempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-lock-'));
  dirs.push(dir);
  return dir;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('同一把锁的并发请求严格串行（maxActive === 1）', async () => {
  const dir = await tempDir();
  const lock = path.join(dir, 'a.lock');
  let active = 0;
  let maxActive = 0;
  const done = [];
  const run = (id) => withFileLock(lock, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await sleep(30);
    active -= 1;
    done.push(id);
  });
  await Promise.all([run(1), run(2), run(3)]);
  assert.equal(maxActive, 1);
  assert.equal(done.length, 3);
});

test('锁被活进程持有时：等锁超时按 onLocked 报错（不抢锁）', async () => {
  const dir = await tempDir();
  const lock = path.join(dir, 'b.lock');
  await fs.writeFile(lock, JSON.stringify({ token: 'other-owner', pid: process.pid, at: Date.now() }), 'utf8');
  let ran = false;
  let error = null;
  try {
    await withFileLock(lock, () => { ran = true; }, {
      timeoutMs: 80,
      onLocked: () => Object.assign(new Error('TEST_LOCKED'), { code: 'TEST_LOCKED' }),
    });
  } catch (caught) { error = caught; }
  assert.equal(ran, false);
  assert.equal(error?.code, 'TEST_LOCKED');
  assert.equal(JSON.parse(await fs.readFile(lock, 'utf8')).token, 'other-owner', '别人的锁不能被删');
  await fs.rm(lock, { force: true });
});

test('mtime 过期且持有进程已死的残留锁可被回收', async () => {
  const dir = await tempDir();
  const lock = path.join(dir, 'c.lock');
  await fs.writeFile(lock, JSON.stringify({ token: 'old', pid: 2_000_000_001, at: 0 }), 'utf8');
  const old = new Date(Date.now() - 60_000);
  await fs.utimes(lock, old, old);
  const value = await withFileLock(lock, () => 'got', { timeoutMs: 500, staleMs: 1000 });
  assert.equal(value, 'got');
});

test('持有进程已死的锁（过了 1s 宽限）可被回收', async () => {
  const dir = await tempDir();
  const lock = path.join(dir, 'd.lock');
  await fs.writeFile(lock, JSON.stringify({ token: 'dead', pid: 2_000_000_000, at: 0 }), 'utf8');
  const old = new Date(Date.now() - 2000);
  await fs.utimes(lock, old, old);
  const value = await withFileLock(lock, () => 'got', { timeoutMs: 500, staleMs: 60000 });
  assert.equal(value, 'got');
});

test('长操作靠心跳续命：持有超过 staleMs 也不会被抢锁', async () => {
  const dir = await tempDir();
  const lock = path.join(dir, 'e.lock');
  const events = [];
  const holder = withFileLock(lock, async () => {
    events.push('hold-start');
    await sleep(420);
    events.push('hold-end');
  }, { staleMs: 120, timeoutMs: 2000 });
  await sleep(30);
  const waiter = withFileLock(lock, () => { events.push('waiter-got'); return 'ok'; }, { staleMs: 120, timeoutMs: 2000 });
  const [first, second] = await Promise.all([holder, waiter]);
  assert.equal(second, 'ok');
  assert.equal(first, undefined);
  assert.deepEqual(events.slice(0, 3), ['hold-start', 'hold-end', 'waiter-got'], 'waiter 不能在 holder 结束时序之前拿到锁');
});

test('释放校验所有权：锁被换主之后，原持有者不会删掉新的锁', async () => {
  const dir = await tempDir();
  const lock = path.join(dir, 'f.lock');
  await withFileLock(lock, async () => {
    const raw = JSON.parse(await fs.readFile(lock, 'utf8'));
    assert.ok(raw.token && raw.pid === process.pid, '锁里要有 token 与 pid');
    await fs.writeFile(lock, JSON.stringify({ token: 'stolen', pid: process.pid, at: Date.now() }), 'utf8');
  });
  const left = JSON.parse(await fs.readFile(lock, 'utf8'));
  assert.equal(left.token, 'stolen', '原持有者不能删掉别人的锁');
  await fs.rm(lock, { force: true });
});

test('两个进程同时回收同一把过期锁：只有一个成功，两个请求都最终拿到锁且不重叠', async () => {
  const dir = await tempDir();
  const lock = path.join(dir, 'g.lock');
  await fs.writeFile(lock, JSON.stringify({ token: 'stale', pid: 2_000_000_002, at: 0 }), 'utf8');
  const old = new Date(Date.now() - 60_000);
  await fs.utimes(lock, old, old);
  let active = 0;
  let maxActive = 0;
  const run = () => withFileLock(lock, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await sleep(30);
    active -= 1;
  }, { timeoutMs: 1000, staleMs: 1000 });
  await Promise.all([run(), run()]);
  assert.equal(maxActive, 1);
});

test('isStaleLock：持有者存活时即使 mtime 老也不算过期；确认死亡才可回收', () => {
  assert.equal(isStaleLock({ mtimeMs: Date.now(), info: { pid: process.pid }, staleMs: 10000 }), false);
  assert.equal(isStaleLock({ mtimeMs: Date.now() - 20000, info: { pid: process.pid }, staleMs: 10000 }), false, '活着但心跳延迟不能抢锁');
  assert.equal(isStaleLock({ mtimeMs: Date.now() - 20000, info: { pid: 2_000_000_003 }, staleMs: 10000 }), true);
  assert.equal(isStaleLock({ mtimeMs: Date.now() - 20000, info: null, staleMs: 10000 }), false, '锁内容损坏/缺失不能默认回收');
});
