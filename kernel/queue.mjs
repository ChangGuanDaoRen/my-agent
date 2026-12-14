// 运行中追加指令（steer）与后续任务（followup）的队列：一份 JSON 数组，按会话一个文件。
// 谁写：服务器（人还没等到这一轮结束就发了消息）；谁读：内核在回合边界取走。
// 队列不参与模型历史，取走即删——写进历史的只有注入后的那条 user 消息。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const QUEUE_KINDS = new Set(['steer', 'followup']);

export function isSessionId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(value);
}

export function queueFileOf(memberDir, sessionId) {
  if (!isSessionId(sessionId)) throw new Error(`BAD_SESSION_ID:${sessionId}`);
  return path.join(String(memberDir), 'sessions', `${sessionId}.queue.json`);
}

function normalize(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((item) => item && QUEUE_KINDS.has(item.kind) && typeof item.text === 'string' && item.text.trim() !== '');
}

export function readQueueSync(file) {
  try {
    return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return [];
  }
}

export async function readQueue(file) {
  try {
    return normalize(JSON.parse(await fsp.readFile(file, 'utf8')));
  } catch {
    return [];
  }
}

export async function writeQueue(file, list) {
  const items = normalize(list);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  if (items.length === 0) {
    await fsp.rm(file, { force: true });
    return [];
  }
  // 原子写：读到半截 JSON 的队列会被当成空队列，消息就丢了
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(temp, JSON.stringify(items, null, 2), 'utf8');
  await fsp.rename(temp, file);
  return items;
}

/** 入队；同 kind + 同文本在 windowMs 内重复提交只算一次（连点两次不会排两条）。 */
async function appendQueueUnlocked(file, item, options = {}) {
  if (!item || !QUEUE_KINDS.has(item.kind) || typeof item.text !== 'string' || item.text.trim() === '') {
    throw new Error('BAD_QUEUE_ITEM');
  }
  const windowMs = Number.isFinite(options.windowMs) ? options.windowMs : 5000;
  const list = await readQueue(file);
  const nowMs = Date.now();
  const text = item.text.trim();
  const duplicate = [...list].reverse().find((entry) => entry.kind === item.kind && entry.text === text
    && nowMs - (Date.parse(entry.at ?? '') || 0) < windowMs);
  if (duplicate) return { added: false, item: duplicate };
  const entry = {
    id: `q-${nowMs.toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
    kind: item.kind,
    text,
    at: new Date(nowMs).toISOString(),
    ...(Array.isArray(item.attachments) && item.attachments.length > 0 ? { attachments: item.attachments } : {}),
  };
  list.push(entry);
  await writeQueue(file, list);
  return { added: true, item: entry };
}

/** 批量入队（不做去重）：内核把没消费完的 follow-up 写回时用。 */
async function appendQueueManyUnlocked(file, items) {
  const list = await readQueue(file);
  const nowMs = Date.now();
  const added = [];
  for (const item of items) {
    if (!item || !QUEUE_KINDS.has(item.kind) || typeof item.text !== 'string' || item.text.trim() === '') continue;
    added.push({
      id: item.id ?? `q-${nowMs.toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      kind: item.kind,
      text: item.text.trim(),
      at: item.at ?? new Date(nowMs).toISOString(),
      ...(Array.isArray(item.attachments) && item.attachments.length > 0 ? { attachments: item.attachments } : {}),
    });
  }
  if (added.length > 0) await writeQueue(file, [...list, ...added]);
  return added;
}

/** 取走某一类的全部条目（内核在回合边界调用），剩下的写回。 */
async function takeQueueUnlocked(file, kind) {
  const list = await readQueue(file);
  const taken = list.filter((entry) => entry.kind === kind);
  if (taken.length === 0) return [];
  await writeQueue(file, list.filter((entry) => entry.kind !== kind));
  return taken;
}

async function removeQueueItemUnlocked(file, id) {
  const list = await readQueue(file);
  const next = list.filter((entry) => entry.id !== id);
  if (next.length === list.length) return { removed: false, items: list };
  await writeQueue(file, next);
  return { removed: true, items: next };
}

/* ---------------- 跨进程互斥 ---------------- */

// 为什么要有它：server 进程与 kernel 进程会同时读写同一个队列文件，
// 而入队/消费/删除都是「读 JSON → 改 → 写回」。临时文件 + rename 只保证单次写是原子的，
// 保证不了整个读-改-写窗口，两个进程交错就会互相覆盖、把消息丢掉。
const LOCK_STALE_MS = 15_000;
const LOCK_TIMEOUT_MS = 10_000;

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAlivePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * 文件级互斥：open(lock, 'wx') 原子抢锁，锁里写持有者 pid 与时间；
 * 抢不到就看是不是陈旧锁（持有者死了 / 超过 15 秒没更新 / 是本进程泄漏的旧锁），收拾掉再抢。
 */
async function withFileLock(file, fn) {
  const lock = `${file}.lock`;
  const startedMs = Date.now();
  await fsp.mkdir(path.dirname(lock), { recursive: true });
  for (;;) {
    let handle = null;
    try {
      handle = await fsp.open(lock, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (handle) {
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }));
        return await fn();
      } finally {
        await handle.close().catch(() => {});
        await fsp.rm(lock, { force: true }).catch(() => {});
      }
    }

    const info = await fsp
      .readFile(lock, 'utf8')
      .then((text) => {
        try {
          return JSON.parse(text);
        } catch {
          return null;
        }
      })
      .catch(() => null);
    const heldMs = info && Number.isFinite(info.at) ? Date.now() - info.at : LOCK_STALE_MS + 1;
    // 本进程的锁：说明是上一次操作异常退出留下的，直接收拾
    const own = info?.pid === process.pid;
    const holderGone = Number.isInteger(info?.pid) && info.pid > 0 && !isAlivePid(info.pid);
    if (!info || own || holderGone || heldMs > LOCK_STALE_MS) {
      await fsp.rm(lock, { force: true }).catch(() => {});
      continue;
    }
    if (Date.now() - startedMs > LOCK_TIMEOUT_MS) {
      throw new Error(`QUEUE_LOCK_TIMEOUT:${path.basename(file)}（另一个进程持锁超过 ${LOCK_TIMEOUT_MS}ms）`);
    }
    await sleepMs(15);
  }
}

// 对外仍用原来四个名字：读写窗口全部进锁，调用方不用改
export async function appendQueue(file, item, options = {}) {
  return withFileLock(file, () => appendQueueUnlocked(file, item, options));
}

export async function appendQueueMany(file, items) {
  return withFileLock(file, () => appendQueueManyUnlocked(file, items));
}

export async function takeQueue(file, kind) {
  return withFileLock(file, () => takeQueueUnlocked(file, kind));
}

export async function removeQueueItem(file, id) {
  return withFileLock(file, () => removeQueueItemUnlocked(file, id));
}
