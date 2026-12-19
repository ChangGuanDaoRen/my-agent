// 跨进程文件锁（Context State、Conversation State、History 共用）——本地文件锁，不是分布式锁。
//
// 安全原则：
//   · 只有能确认 owner 已退出（PID 不可活）才回收过期锁；owner PID 存活时，mtime 老/心跳延迟都不能抢锁。
//   · PID 缺失、锁内容损坏、token 缺失：保守等待/超时 LOCKED，不默认删除。
//   · 回收与释放都用「原子 rename 到唯一路径 → 核对 token → 决定删除/放回」，避免误删别人的新锁。
//   · 提供 fence.assertOwner()/assertLockOwner() 给重要写操作在提交前自查所有权。
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const sleep = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

function parseLockText(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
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

/**
 * 判断锁是否可安全回收：必须确认持有进程已不在（过了宽限期）。
 * 只有 mtime 老但 PID 仍存活、PID 缺失/非法、锁内容损坏都返回 false（不抢锁）。
 */
export function isStaleLock({ mtimeMs, info, now = Date.now(), staleMs = 20000, graceMs = 1000 } = {}) {
  const age = now - Number(mtimeMs ?? 0);
  if (!info || !Number.isInteger(info.pid) || info.pid <= 0) return false;
  if (age <= graceMs) return false;
  if (info.pid === process.pid) return false;
  return !pidAlive(info.pid);
}

/** 把误 rename 的锁放回原位（不覆盖已有新锁）。 */
async function restoreLock(from, lockFile) {
  try {
    await fs.copyFile(from, lockFile, fs.constants.COPYFILE_EXCL);
    await fs.rm(from, { force: true });
  } catch { /* 已有新锁：保留 from 文件证据，不删除、不覆盖 */ }
}

/**
 * 回收过期锁：原子 rename → 严格核对 expectedToken → 删除；token 缺失/不匹配都不删除。
 */
async function reclaimStaleLock(lockFile, expectedToken, ourToken) {
  if (typeof expectedToken !== 'string' || expectedToken === '') return false;
  const reclaimPath = `${lockFile}.reclaim-${ourToken}-${crypto.randomBytes(2).toString('hex')}`;
  try {
    await fs.rename(lockFile, reclaimPath);
  } catch {
    return false; // 别人已经释放/回收
  }
  const info = await readLock(reclaimPath);
  const token = info?.info?.token;
  if (token === expectedToken) {
    try { await fs.rm(reclaimPath, { force: true }); } catch { /* ignore */ }
    return true;
  }
  // 改名拿到的是别人刚建的新锁：尽量放回去，绝不把新 owner 的锁删掉。
  await restoreLock(reclaimPath, lockFile);
  return false;
}

/** 校验指定文件当前是否仍是我们的 token。 */
export async function assertLockOwner(lockFile, token) {
  const current = await readLock(lockFile);
  if (!current?.info || current.info.token !== token) {
    throw Object.assign(new Error(`LOCK_OWNERSHIP_LOST:${lockFile}`), { code: 'LOCK_OWNERSHIP_LOST' });
  }
  return true;
}

/** 仅当锁文件 token 仍属于我们时才删除：先 rename 到唯一路径再复核，避免删到新锁。 */
async function releaseOwnedLock(lockFile, token) {
  const current = await readLock(lockFile);
  if (!current?.info || current.info.token !== token) return false;
  const releasePath = `${lockFile}.release-${token}-${crypto.randomBytes(2).toString('hex')}`;
  try {
    await fs.rename(lockFile, releasePath);
  } catch { return false; }
  const moved = await readLock(releasePath);
  if (moved?.info?.token === token) {
    try { await fs.rm(releasePath, { force: true }); } catch { /* ignore */ }
    return true;
  }
  await restoreLock(releasePath, lockFile);
  return false;
}

/**
 * 以文件锁串行执行 fn。fn 可选接收 fence { token, lockFile, assertOwner() }。
 * options: { timeoutMs = 3000, staleMs = 20000, heartbeatMs, onLocked }
 */
export async function withFileLock(lockFile, fn, { timeoutMs = 3000, staleMs = 20000, heartbeatMs = null, onLocked = null } = {}) {
  await fs.mkdir(path.dirname(lockFile), { recursive: true });
  const token = crypto.randomUUID();
  const started = Date.now();
  for (;;) {
    let handle = null;
    try {
      handle = await fs.open(lockFile, 'wx');
      await handle.writeFile(JSON.stringify({ token, pid: process.pid, at: Date.now() }), 'utf8');
      await handle.sync?.();
      await handle.close();
      handle = null;
      // 拿到后核对确实是我们的 token（防止极端竞态下文件被替换）。
      await assertLockOwner(lockFile, token);
      break;
    } catch (error) {
      try { await handle?.close(); } catch { /* ignore */ }
      if (error?.code === 'LOCK_OWNERSHIP_LOST') {
        await releaseOwnedLock(lockFile, token);
      } else if (error?.code !== 'EEXIST') {
        throw error;
      }
      let stat = null;
      try { stat = await fs.stat(lockFile); } catch { continue; }
      const current = await readLock(lockFile);
      if (typeof current?.info?.token === 'string' && current.info.token !== ''
          && isStaleLock({ mtimeMs: stat.mtimeMs, info: current.info, staleMs })) {
        const reclaimed = await reclaimStaleLock(lockFile, current.info.token, token);
        if (reclaimed) continue;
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
      if (current?.info?.token !== token) return;
      const now = new Date();
      await fs.utimes(lockFile, now, now);
    } catch { /* 心跳失败不影响持有 */ }
  };
  const timer = setInterval(() => { beat(); }, beatEvery);
  timer.unref?.();
  const fence = {
    token,
    lockFile,
    assertOwner: () => assertLockOwner(lockFile, token),
  };
  try {
    return await fn(fence);
  } finally {
    clearInterval(timer);
    await releaseOwnedLock(lockFile, token).catch(() => false);
  }
}
