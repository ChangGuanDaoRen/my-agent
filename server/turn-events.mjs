// 版本化事件信封与按会话的 seq / 回放存储（P1-3）。
// 信封字段：v、eventId、seq、memberId、sessionId、turnId、runId、callId、stepId、timestamp、type、status、usage。
// 原有事件字段原样保留在信封上（旧前端仍按 event.type / phase / text 读），旧会话的数据形状不变。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const EVENT_ENVELOPE_VERSION = 1;
const MAX_MEMORY_EVENTS = 4000;
const MAX_REPLAY = 3000;

const sessions = new Map(); // key → { seq, turnId, active, events }

function keyOf(memberId, sessionId) {
  return `${memberId}/${sessionId}`;
}

function eventsFile(dir, sessionId) {
  return path.join(dir, 'events', `${sessionId}.jsonl`);
}

function lastSeqOnDisk(dir, sessionId) {
  try {
    const lines = fs.readFileSync(eventsFile(dir, sessionId), 'utf8').split('\n');
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (!lines[index].trim()) continue;
      try {
        const event = JSON.parse(lines[index]);
        if (Number.isInteger(event.seq)) return event.seq;
      } catch { /* 跳过坏行 */ }
    }
  } catch { /* 还没有持久化记录 */ }
  return 0;
}

function stateOf(memberId, dir, sessionId) {
  const key = keyOf(memberId, sessionId);
  let entry = sessions.get(key);
  if (!entry) {
    entry = { seq: lastSeqOnDisk(dir, sessionId), turnId: '', active: false, events: [] };
    sessions.set(key, entry);
  }
  return entry;
}

/** 新一轮开始：分配 turnId、清空当前轮的内存缓冲（上一轮已落盘），seq 接着往后排。 */
export function startTurnEvents({ memberId, memberDir: dir, sessionId, turnId = '' }) {
  const entry = stateOf(memberId, dir, sessionId);
  entry.turnId = turnId || `turn-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  entry.active = true;
  entry.events = [];
  return entry.turnId;
}

/** 给一条内核/runner 事件套上版本化信封并分配本会话递增的 seq。 */
export function envelopeFor({ memberId, memberDir: dir, sessionId, event = {} }) {
  const entry = stateOf(memberId, dir, sessionId);
  if (!entry.turnId) entry.turnId = `turn-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  entry.seq += 1;
  const status = typeof event.status === 'string' && event.status !== ''
    ? event.status
    : (event.type === 'status' && event.phase ? String(event.phase) : null);
  const envelope = {
    ...event,
    v: EVENT_ENVELOPE_VERSION,
    eventId: `evt-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
    seq: entry.seq,
    memberId,
    sessionId,
    turnId: typeof event.turnId === 'string' && event.turnId ? event.turnId : entry.turnId,
    runId: event.runId ?? null,
    callId: event.callId ?? null,
    stepId: event.stepId ?? (Number.isInteger(event.step) ? `step-${event.step}` : null),
    timestamp: event.timestamp ?? new Date().toISOString(),
    type: event.type ?? 'event',
    status,
    usage: event.usage ?? null,
  };
  if (entry.active) {
    entry.events.push(envelope);
    if (entry.events.length > MAX_MEMORY_EVENTS) entry.events.splice(0, entry.events.length - MAX_MEMORY_EVENTS);
  }
  if (envelope.type === 'done' || envelope.type === 'final') entry.active = false;
  return envelope;
}

/**
 * 一轮结束：把这一轮的完整事件追加进持久化记录。
 * 文本增量数量大且每条都是累计全文，落盘只保留该轮最后一条 text（即最终正文）。
 */
export function persistTurnEvents({ memberId, memberDir: dir, sessionId }) {
  const entry = sessions.get(keyOf(memberId, sessionId));
  if (!entry || entry.events.length === 0) return 0;
  let lastText = -1;
  entry.events.forEach((event, index) => { if (event.type === 'text') lastText = index; });
  const rows = entry.events.filter((event, index) => event.type !== 'text' || index === lastText);
  try {
    const file = eventsFile(dir, sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  } catch { /* 落盘失败不影响主流程 */ }
  return rows.length;
}

/** 按 seq 取回事件：先读持久化记录，再叠加内存里当前轮的缓冲，按 seq 去重排序。 */
export function replayTurnEvents({ memberId, memberDir: dir, sessionId, afterSeq = 0, limit = MAX_REPLAY }) {
  const bySeq = new Map();
  try {
    const lines = fs.readFileSync(eventsFile(dir, sessionId), 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (Number.isInteger(event.seq) && event.seq > afterSeq) bySeq.set(event.seq, event);
      } catch { /* 跳过坏行 */ }
    }
  } catch { /* 没有持久化记录 */ }
  const entry = sessions.get(keyOf(memberId, sessionId));
  if (entry) {
    for (const event of entry.events) {
      if (event.seq > afterSeq) bySeq.set(event.seq, event);
    }
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-limit);
}

/** 当前还在跑的那一轮事件（进程内内存）：用于刷新后不传 afterSeq 也能接上实时过程。 */
export function replayActiveTurn({ memberId, sessionId }) {
  const entry = sessions.get(keyOf(memberId, sessionId));
  if (!entry || entry.active !== true) return [];
  return entry.events.slice();
}

export function _resetTurnEventsForTest() {
  sessions.clear();
}
