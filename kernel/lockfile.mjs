// 跨进程文件锁（Context State、Conversation State 共用）。
//
// 设计（2026-12-18 加固，替换原来「比 mtime 就 rm」的写法）：
//   · 锁文件用 O_EXCL（wx）创建；内容是 JSON { token, pid, at }，token 是本次持有的唯一标识。
//   · 持有期间按心跳刷新 mtime（默认 staleMs 的三分之一），长操作（例如等模型摘要）不会被当成过期锁。
//   · 过期判定 = mtime 比 staleMs 老，或持有进程已不在（process.kill(pid, 0) 失败）且已过 1s 宽限。
//   · 回收走原子 rename：只有一个进程能把锁文件改名成功；改名后核对 token 仍是刚才判定过期的那把才删，
//     不对就尽量放回去。这样两个进程同时回收不会把新锁删掉。
//   · 释放前核对 token：只删自己的锁（锁被回收过之后，原持有者不会误删新持有者的锁）。
//   · 等待用 setTimeout，不阻塞事件循环。
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const sleep = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

function parseLockText(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
}

async function readLock(lockFile) {
  try {
    const text = await fs.readFile(lockFile, 'utf8');
    return { text, info: parseLockText(text) };
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    return { text: '', info: null, error };
  }
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

/** 判断一份锁是否过期：mtime 超过 staleMs，或持有进程已死（留 1s 宽限，避免刚建好还没写内容就被回收）。 */
export function isStaleLock({ mtimeMs, info, now = Date.now(), staleMs = 20000, graceMs = 1000 } = {}) {
  const age = now - Number(mtimeMs ?? 0);
  if (age > staleMs) return true;
  if (info && Number.isInteger(info.pid) && info.pid !== process.pid && age > graceMs && !pidAlive(info.pid)) return true;
  return false;
}

/**
 * 回收过期锁：原子 rename → 核对 token → 删除（或放回）。
 * 返回 true 表示这次确实把锁清掉了（调用方可以立刻重试获取）。
 */
async function reclaimStaleLock(lockFile, expectedToken, ourToken) {
  const reclaimPath = `${lockFile}.reclaim-${ourToken}`;
  try {
    await fs.rename(lockFile, reclaimPath);
  } catch {
    return false; // ENOENT 等：别人已经回收或释放了
  }
  let token = null;
  try { token = parseLockText(await fs.readFile(reclaimPath, 'utf8'))?.token ?? null; } catch { /* 读不到就按无 token 处理 */ }
  const sameLock = expectedToken === null || token === null || token === expectedToken;
  if (sameLock) {
    try { await fs.rm(reclaimPath, { force: true }); } catch { /* ignore */ }
    return true;
  }
  // 改名拿到的是别人刚建的新锁：尽量放回去，让当前持有者继续用。
  try { await fs.rename(reclaimPath, lockFile); } catch { /* 放不回去也只能让持有者超时重试 */ }
  return false;
}

/**
 * 以文件锁串行执行 fn。
 * options: { timeoutMs = 3000, staleMs = 20000, heartbeatMs, onLocked }
 * onLocked 在等锁超时时调用，返回要抛出的 Error（各调用方用各自的错误类型）。
 */
export async function withFileLock(lockFile, fn, { timeoutMs = 3000, staleMs = 20000, heartbeatMs = null, onLocked = null } = {}) {
  await fs.mkdir(path.dirname(lockFile), { recursive: true });
  const token = crypto.randomUUID();
  const started = Date.now();
  for (;;) {
    let handle = null;
    try {
      handle = await fs.open(lockFile, 'wx');
      await handle.writeFile(JSON.stringify({ token, pid: process.pid, at: Date.now() }));
      await handle.close();
      handle = null;
      break;
    } catch (error) {
      try { await handle?.close(); } catch { /* ignore */ }
      if (error?.code !== 'EEXIST') throw error;
      let stat = null;
      try { stat = await fs.stat(lockFile); } catch { continue; } // 锁刚好被释放，重试
      const current = await readLock(lockFile);
      if (isStaleLock({ mtimeMs: stat.mtimeMs, info: current?.info ?? null, staleMs })) {
        await reclaimStaleLock(lockFile, current?.info?.token ?? null, token);
        continue;
      }
      if (Date.now() - started > timeoutMs) {
        if (typeof onLocked === 'function') throw onLocked();
        throw Object.assign(new Error(`LOCKED:${lockFile}`), { code: 'LOCKED' });
      }
      await sleep(25);
    }
  }

  const beatEvery = Math.max(25, Math.floor(Number(heartbeatMs) > 0 ? Number(heartbeatMs) : staleMs / 3));
  const beat = async () => {
    try {
      const current = await readLock(lockFile);
      if (current?.info?.token !== token) return; // 锁已经不是我们的了，不再续命
      const now = new Date();
      await fs.utimes(lockFile, now, now);
    } catch { /* 心跳失败不影响持有 */ }
  };
  const timer = setInterval(() => { beat(); }, beatEvery);
  timer.unref?.();

  try {
    return await fn();
  } finally {
    clearInterval(timer);
    try {
      const current = await readLock(lockFile);
      if (current?.info?.token === token) await fs.rm(lockFile, { force: true });
    } catch { /* 释放失败只能留到过期回收 */ }
  }
}
