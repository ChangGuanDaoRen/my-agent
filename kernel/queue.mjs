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
export async function appendQueue(file, item, options = {}) {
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
export async function appendQueueMany(file, items) {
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
export async function takeQueue(file, kind) {
  const list = await readQueue(file);
  const taken = list.filter((entry) => entry.kind === kind);
  if (taken.length === 0) return [];
  await writeQueue(file, list.filter((entry) => entry.kind !== kind));
  return taken;
}

export async function removeQueueItem(file, id) {
  const list = await readQueue(file);
  const next = list.filter((entry) => entry.id !== id);
  if (next.length === list.length) return { removed: false, items: list };
  await writeQueue(file, next);
  return { removed: true, items: next };
}
