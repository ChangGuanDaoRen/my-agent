// 会话行（Conversation Line）：在只追加的 kernel/<sid>.jsonl 之上维护「当前活动历史」的投影。
//
// 模型：
//   原始历史 kernel/<sid>.jsonl 只追加，不因编辑/删除/分支改写；每条消息带稳定 id（_mid = m-<序号>）与所属行（_line）。
//   Conversation State  <memberDir>/sessions/<sid>.conversation.json：
//     lines: { <lineId>: { id, parentLineId, forkMessageId, forkIndex, title, createdAt, status, baseRefs: number[], startIndex } }
//     活动消息 = baseRefs 指向的固定前缀（按序）+ 序号 >= startIndex 且 _line === lineId 的追加消息。
//   控制日志 <memberDir>/sessions/<sid>.controls.jsonl 只追加，记录 truncate/branch/switch/delete 事件，便于审计与恢复。
//
// 语义：
//   - 编辑/截断/删除最近一轮 = 把当前行在目标消息处截断：baseRefs 变成目标之前的活动消息，startIndex 变成当前原文长度；
//     之后新追加的消息（_line=当前行）自然进入活动历史；被截掉的旧消息仍留在原文里可审计、可恢复（切回旧行/重建行）。
//   - 分支 = 新行继承父行在 fork 点的活动前缀（baseRefs 复制一份索引数组，不复制消息内容），之后两行各自追加互不影响。
//   - Context State 的 branchId 与 lineId 对齐（main 与各分支同名），压缩块按分支隔离。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadHistory, sessionFile } from './session.mjs';

const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const LINE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export class ConversationError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

function assertSessionId(sessionId) {
  const value = String(sessionId ?? '');
  if (!SESSION_ID_RE.test(value)) throw new ConversationError('BAD_SESSION_ID', `会话 id 不合法：${value}`);
  return value;
}

export function conversationFile(memberDir, sessionId) {
  return path.join(memberDir, 'sessions', `${assertSessionId(sessionId)}.conversation.json`);
}

export function controlsFile(memberDir, sessionId) {
  return path.join(memberDir, 'sessions', `${assertSessionId(sessionId)}.controls.jsonl`);
}

export function blankConversation(sessionId) {
  return {
    v: 1,
    sessionId: assertSessionId(sessionId),
    activeLineId: 'main',
    lines: {
      main: { id: 'main', parentLineId: null, forkMessageId: null, forkIndex: null, title: '', createdAt: null, status: 'active', baseRefs: [], startIndex: 0 },
    },
  };
}

function normalizeConversation(raw, sessionId) {
  const base = blankConversation(sessionId);
  if (!raw || typeof raw !== 'object') return base;
  const lines = raw.lines && typeof raw.lines === 'object' ? { ...raw.lines } : {};
  if (!lines.main) lines.main = { ...base.lines.main };
  for (const [id, line] of Object.entries(lines)) {
    if (!line || typeof line !== 'object') { delete lines[id]; continue; }
    lines[id] = {
      id,
      parentLineId: line.parentLineId ?? null,
      forkMessageId: line.forkMessageId ?? null,
      forkIndex: Number.isInteger(line.forkIndex) ? line.forkIndex : null,
      title: typeof line.title === 'string' ? line.title : '',
      createdAt: line.createdAt ?? null,
      status: line.status === 'deleted' ? 'deleted' : 'active',
      baseRefs: Array.isArray(line.baseRefs) ? line.baseRefs.filter((n) => Number.isInteger(n) && n >= 0) : [],
      startIndex: Number.isInteger(line.startIndex) && line.startIndex >= 0 ? line.startIndex : 0,
    };
  }
  const activeLineId = typeof raw.activeLineId === 'string' && lines[raw.activeLineId] && lines[raw.activeLineId].status !== 'deleted'
    ? raw.activeLineId
    : 'main';
  return { v: 1, sessionId: base.sessionId, activeLineId, lines };
}

export function loadConversation(memberDir, sessionId) {
  try {
    return normalizeConversation(JSON.parse(fs.readFileSync(conversationFile(memberDir, sessionId), 'utf8')), sessionId);
  } catch {
    return blankConversation(sessionId);
  }
}

export function saveConversation(memberDir, sessionId, state) {
  const file = conversationFile(memberDir, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = normalizeConversation({ ...state, sessionId }, sessionId);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  const body = `${JSON.stringify(next, null, 2)}\n`;
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    fs.writeFileSync(file, body, 'utf8');
  }
  return next;
}

export function appendControl(memberDir, sessionId, event) {
  try {
    const file = controlsFile(memberDir, sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, 'utf8');
  } catch { /* 控制日志写失败不影响主流程 */ }
}

export function readControls(memberDir, sessionId, limit = 200) {
  try {
    const text = fs.readFileSync(controlsFile(memberDir, sessionId), 'utf8');
    const rows = text.split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    return rows.slice(-limit);
  } catch {
    return [];
  }
}

export function lineOf(state, lineId = null) {
  const id = lineId || state.activeLineId || 'main';
  const line = state.lines?.[id];
  if (!line) throw new ConversationError('LINE_NOT_FOUND', `会话行不存在：${id}`);
  return line;
}

/** 给没有 _mid 的旧消息在内存里补稳定 id（按原文位置 m-<序号>；不改盘上旧文件）。 */
export function withMessageIds(messages) {
  return (Array.isArray(messages) ? messages : []).map((message, index) => {
    if (message && typeof message === 'object' && typeof message._mid === 'string' && message._mid !== '') return message;
    return { ...message, _mid: `m-${index + 1}` };
  });
}

/** 某行的活动消息下标（canonical 下标，升序）：固定前缀 baseRefs + 该行在 startIndex 之后追加的消息。 */
export function activeIndexes(state, lineId, messages) {
  const line = lineOf(state, lineId);
  const total = Array.isArray(messages) ? messages.length : 0;
  const out = [];
  const seen = new Set();
  for (const index of line.baseRefs ?? []) {
    if (Number.isInteger(index) && index >= 0 && index < total && !seen.has(index)) { seen.add(index); out.push(index); }
  }
  for (let index = Math.max(0, line.startIndex ?? 0); index < total; index += 1) {
    const owner = messages[index]?._line ?? 'main';
    if (owner === line.id && !seen.has(index)) { seen.add(index); out.push(index); }
  }
  return out;
}

/** 读取会话当前活动行的消息（canonical 消息对象带 _mid；按活动顺序返回）。 */
export function loadActiveLine(memberDir, sessionId, { lineId = null } = {}) {
  const state = loadConversation(memberDir, sessionId);
  const effectiveLine = lineId || state.activeLineId || 'main';
  const canonical = withMessageIds(loadHistory(memberDir, sessionId));
  const indexes = activeIndexes(state, effectiveLine, canonical);
  const messages = indexes.map((index) => canonical[index]);
  return { state, lineId: effectiveLine, canonical, indexes, messages, ids: messages.map((message) => message._mid) };
}

/** 把当前行截断到 fromMessageId 之前（该消息及其后的活动消息不再进入活动历史；原文保留）。 */
export async function truncateLine({ memberDir, sessionId, fromMessageId, reason = 'truncate' }) {
  return withConversationLock(memberDir, sessionId, () => truncateLineUnlocked({ memberDir, sessionId, fromMessageId, reason }));
}

function truncateLineUnlocked({ memberDir, sessionId, fromMessageId, reason = 'truncate' }) {
  const loaded = loadActiveLine(memberDir, sessionId);
  const { state, lineId, canonical, indexes, messages } = loaded;
  const targetId = String(fromMessageId ?? '').trim();
  const position = messages.findIndex((message) => message._mid === targetId);
  if (position < 0) throw new ConversationError('MESSAGE_NOT_IN_ACTIVE_LINE', `当前活动历史里没有这条消息：${targetId}`);
  const line = lineOf(state, lineId);
  const nextBase = indexes.slice(0, position);
  line.baseRefs = nextBase;
  line.startIndex = canonical.length;
  const saved = saveConversation(memberDir, sessionId, state);
  appendControl(memberDir, sessionId, { type: 'truncate', lineId, fromMessageId: targetId, reason, baseRefCount: nextBase.length, startIndex: canonical.length, removedActive: indexes.length - position });
  return {
    ok: true,
    lineId,
    fromMessageId: targetId,
    removedActive: indexes.length - position,
    remainingActive: position,
    state: saved,
  };
}

/** 删除最近一轮：找到当前行最后一条用户消息并截断到它之前。 */
export async function deleteLastTurn({ memberDir, sessionId }) {
  return withConversationLock(memberDir, sessionId, () => {
    const loaded = loadActiveLine(memberDir, sessionId);
    const { messages } = loaded;
    let position = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]?.role === 'user') { position = index; break; }
    }
    if (position < 0) throw new ConversationError('NO_TURN_TO_DELETE', '当前会话没有可删除的一轮');
    const target = messages[position];
    const result = truncateLineUnlocked({ memberDir, sessionId, fromMessageId: target._mid, reason: 'delete_last_turn' });
    return { ...result, removedUserMessageId: target._mid, removedText: typeof target.content === 'string' ? target.content : '' };
  });
}

/** 从某个历史位置创建分支：新行继承父行在 fork 点（含）之前的活动前缀，并切换为当前活动行。 */
export async function createBranch({ memberDir, sessionId, fromMessageId, title = '' }) {
  return withConversationLock(memberDir, sessionId, () => {
    const loaded = loadActiveLine(memberDir, sessionId);
    const { state, lineId: parentLineId, canonical, indexes, messages } = loaded;
    const targetId = String(fromMessageId ?? '').trim();
    const position = messages.findIndex((message) => message._mid === targetId);
    if (position < 0) throw new ConversationError('MESSAGE_NOT_IN_ACTIVE_LINE', `当前活动历史里没有这条消息：${targetId}`);
    const lineId = `b-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    if (!LINE_ID_RE.test(lineId)) throw new ConversationError('BAD_LINE_ID', lineId);
    const baseRefs = indexes.slice(0, position + 1);
    state.lines[lineId] = {
      id: lineId,
      parentLineId,
      forkMessageId: targetId,
      forkIndex: position + 1,
      title: String(title ?? '').slice(0, 80),
      createdAt: new Date().toISOString(),
      status: 'active',
      baseRefs,
      startIndex: canonical.length,
    };
    state.activeLineId = lineId;
    const saved = saveConversation(memberDir, sessionId, state);
    appendControl(memberDir, sessionId, { type: 'branch', lineId, parentLineId, fromMessageId: targetId, forkIndex: position + 1, baseRefCount: baseRefs.length });
    return { ok: true, lineId, parentLineId, forkMessageId: targetId, forkIndex: position + 1, baseRefCount: baseRefs.length, state: saved };
  });
}

export async function switchLine({ memberDir, sessionId, lineId }) {
  return withConversationLock(memberDir, sessionId, () => {
    const state = loadConversation(memberDir, sessionId);
    const target = state.lines[String(lineId ?? '')];
    if (!target || target.status === 'deleted') throw new ConversationError('LINE_NOT_FOUND', `会话行不存在：${lineId}`);
    state.activeLineId = target.id;
    const saved = saveConversation(memberDir, sessionId, state);
    appendControl(memberDir, sessionId, { type: 'switch', lineId: target.id });
    return { ok: true, lineId: target.id, state: saved };
  });
}

export async function deleteLine({ memberDir, sessionId, lineId }) {
  return withConversationLock(memberDir, sessionId, () => {
    const state = loadConversation(memberDir, sessionId);
    const id = String(lineId ?? '');
    if (id === 'main') throw new ConversationError('LINE_MAIN_PROTECTED', 'main 行不能删除');
    const target = state.lines[id];
    if (!target) throw new ConversationError('LINE_NOT_FOUND', `会话行不存在：${id}`);
    target.status = 'deleted';
    if (state.activeLineId === id) state.activeLineId = 'main';
    const saved = saveConversation(memberDir, sessionId, state);
    appendControl(memberDir, sessionId, { type: 'delete_line', lineId: id });
    return { ok: true, lineId: id, activeLineId: saved.activeLineId, state: saved };
  });
}

/**
 * 同一会话的 Conversation State 写入锁（跨进程：面板与内核进程可能同时改同一会话的行状态）。
 * 与 Context State 的锁分开（不同文件），等待用 setTimeout 不阻塞事件循环。
 */
export async function withConversationLock(memberDir, sessionId, fn, { timeoutMs = 3000, staleMs = 20000 } = {}) {
  const dir = path.join(memberDir, 'sessions');
  await fs.promises.mkdir(dir, { recursive: true });
  const lockFile = path.join(dir, `${assertSessionId(sessionId)}.conversation.lock`);
  const started = Date.now();
  let handle = null;
  for (;;) {
    try {
      handle = await fs.promises.open(lockFile, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }));
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const stat = await fs.promises.stat(lockFile);
        if (Date.now() - stat.mtimeMs > staleMs) {
          await fs.promises.rm(lockFile, { force: true });
          continue;
        }
      } catch { /* 锁刚好被释放 */ }
      if (Date.now() - started > timeoutMs) {
        throw new ConversationError('CONVERSATION_LOCKED', '同一会话的状态正在被另一个进程修改，稍后再试');
      }
      await new Promise((resolve) => { const timer = setTimeout(resolve, 25); timer.unref?.(); });
    }
  }
  try {
    return await fn();
  } finally {
    try { await handle?.close(); } catch { /* ignore */ }
    try { await fs.promises.rm(lockFile, { force: true }); } catch { /* ignore */ }
  }
}

/** 会话行摘要（给 API / UI 列表用）。 */
export function describeLines(state, canonical = null) {
  const messages = canonical ? withMessageIds(canonical) : null;
  return Object.values(state.lines ?? {}).map((line) => ({
    id: line.id,
    parentLineId: line.parentLineId ?? null,
    forkMessageId: line.forkMessageId ?? null,
    forkIndex: line.forkIndex ?? null,
    title: line.title ?? '',
    createdAt: line.createdAt ?? null,
    status: line.status ?? 'active',
    activeCount: messages ? activeIndexes(state, line.id, messages).length : null,
    active: line.id === state.activeLineId,
  }));
}

export { sessionFile };
