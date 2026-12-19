// 我们自己的消息记录：一轮一轮追加成 JSONL，重开时按原顺序读回来。
// 只存模型真正需要看到的东西（role / content / 工具调用），不存界面渲染用的元数据。
import fs from 'node:fs';
import path from 'node:path';
import { withFileLock } from './lockfile.mjs';

export function sessionFile(memberDir, sessionId) {
  const safeId = String(sessionId ?? '');
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(safeId)) throw new Error(`BAD_SESSION_ID:${safeId}`);
  return path.join(memberDir, 'kernel', `${safeId}.jsonl`);
}

/**
 * 带诊断地读历史：除了消息，还报告坏行数、末尾是否是未写完的半行、读取错误。
 * 损坏的 JSONL 不能静默当空历史：调用方拿到 badLines > 0 或 readError 时要能提示用户。
 */
export function loadHistoryReport(memberDir, sessionId) {
  const file = sessionFile(memberDir, sessionId);
  let text = '';
  let readError = null;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { messages: [], badLines: 0, partialTail: false, readError: null, exists: false };
    readError = { code: error?.code ?? 'READ_ERROR', message: String(error?.message ?? error).slice(0, 200) };
    return { messages: [], badLines: 0, partialTail: false, readError, exists: true };
  }
  const messages = [];
  const badLines = [];
  const lines = text.split(String.fromCharCode(10));
  const partialTail = text.length > 0 && !text.endsWith(String.fromCharCode(10));
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      if (item && typeof item.role === 'string') messages.push(item);
    } catch {
      // 末尾那一行很可能只是进程被杀时写了一半；仍然记进 badLines 让上层知道。
      badLines.push({ line: index + 1, partial: partialTail && index === lines.length - 1 });
    }
  }
  return { messages, badLines: badLines.length, badLineNumbers: badLines.map((item) => item.line), partialTail, readError, exists: true };
}

export function loadHistory(memberDir, sessionId) {
  return loadHistoryReport(memberDir, sessionId).messages;
}

function statSafe(file) {
  try { return fs.statSync(file); } catch { return null; }
}

function scanRoleCount(text) {
  let count = 0;
  for (const line of text.split(String.fromCharCode(10))) {
    if (!line.trim()) continue;
    try { const item = JSON.parse(line); if (item && typeof item.role === 'string') count += 1; } catch { /* 坏行不计入序号，读取时会报告 */ }
  }
  return count;
}

// 序号 checkpoint（进程内）：按「文件路径 → { size, mtimeMs, count }」记住已有多少条有 role 的消息，
// 文件大小/修改时间变了就重新扫 JSONL 重建。不落盘、不会损坏；进程重启后第一次读会重建一次。
const ROLE_COUNT_CACHE = new Map();

export function countRoleMessages(file) {
  const stat = statSafe(file);
  if (!stat) { ROLE_COUNT_CACHE.delete(file); return 0; }
  const cached = ROLE_COUNT_CACHE.get(file);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.count;
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return 0; }
  const count = scanRoleCount(text);
  ROLE_COUNT_CACHE.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, count });
  return count;
}

function endsWithNewline(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (size === 0) return true;
    const buf = Buffer.alloc(1);
    fs.readSync(fd, buf, 0, 1, size - 1);
    return buf[0] === 10;
  } catch {
    return true; // 文件不存在或读不了：按不需要补换行处理
  } finally {
    try { if (fd !== null) fs.closeSync(fd); } catch { /* ignore */ }
  }
}

export function appendHistory(memberDir, sessionId, items, options = {}) {
  const file = sessionFile(memberDir, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const list = Array.isArray(items) ? items : [items];
  if (list.length === 0) return;
  // 追加时给每条消息一个稳定 id（m-<序号>，按文件里有 role 的消息从 1 开始）与所属会话行（_line）。
  // 这两个字段是 Host 内部字段：发给模型前由 messagesForWire 摘掉；旧消息没有它们时按位置/ main 兼容。
  let count = countRoleMessages(file);
  const lineId = typeof options.lineId === 'string' && options.lineId !== '' ? options.lineId : '';
  const rows = list.map((item) => {
    const next = { ...item };
    if (!next._mid) { count += 1; next._mid = `m-${count}`; }
    if (!next._line && lineId) next._line = lineId;
    return next;
  });
  const lines = rows.map((item) => JSON.stringify(item)).join(String.fromCharCode(10));
  // 上一次进程被杀时末尾可能留了没写完的半行：先补一个换行，新行从干净的一行开始。
  const lead = endsWithNewline(file) ? '' : String.fromCharCode(10);
  fs.appendFileSync(file, `${lead}${lines}${String.fromCharCode(10)}`, 'utf8');
  const stat = statSafe(file);
  if (stat) ROLE_COUNT_CACHE.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, count: count });
}

/** 跨进程安全追加（文件锁内做「读序号 → 追加」）：内核进程与面板/其它进程并发时不重号。 */
export async function appendHistoryLocked(memberDir, sessionId, items, options = {}) {
  const file = sessionFile(memberDir, sessionId);
  const lockFile = `${file}.lock`;
  return withFileLock(lockFile, () => { appendHistory(memberDir, sessionId, items, options); }, {
    timeoutMs: Number(options.lockTimeoutMs) > 0 ? Number(options.lockTimeoutMs) : 5000,
    staleMs: 20000,
    onLocked: () => Object.assign(new Error(`HISTORY_LOCKED:${sessionId}`), { code: 'HISTORY_LOCKED' }),
  });
}


/**
 * 幂等追加（Phase 3）：在文件锁内检查已有消息；工具结果按 tool_call_id
 * （即 providerCallId）去重，已被存储的相同结果不会再次追加。返回实际追加与跳过数量。
 */
export async function appendHistoryIdempotentLocked(memberDir, sessionId, items, options = {}) {
  const file = sessionFile(memberDir, sessionId);
  const lockFile = `${file}.lock`;
  const list = Array.isArray(items) ? items : [items];
  return withFileLock(lockFile, () => {
    const report = loadHistoryReport(memberDir, sessionId);
    if (report.readError) throw new Error(`HISTORY_READ_FAILED:${report.readError.code}:${report.readError.message}`);
    const existingToolIds = new Set(report.messages.filter((m) => m?.role === 'tool' && m.tool_call_id).map((m) => String(m.tool_call_id)));
    const pending = [];
    let skipped = 0;
    for (const item of list) {
      if (item?.role === 'tool' && item.tool_call_id) {
        const id = String(item.tool_call_id);
        if (existingToolIds.has(id)) { skipped += 1; continue; }
        existingToolIds.add(id);
      }
      pending.push(item);
    }
    if (pending.length > 0) appendHistory(memberDir, sessionId, pending, options);
    return { appended: pending.length, skipped, existingBefore: report.messages.length };
  }, {
    timeoutMs: Number(options.lockTimeoutMs) > 0 ? Number(options.lockTimeoutMs) : 5000,
    staleMs: 20000,
    onLocked: () => Object.assign(new Error(`HISTORY_LOCKED:${sessionId}`), { code: 'HISTORY_LOCKED' }),
  });
}

/** 当前历史中是否已有指定 providerCallId/tool_call_id 的工具结果消息。 */
export function hasToolResult(memberDir, sessionId, callId) {
  const id = String(callId ?? '');
  if (!id) return false;
  return loadHistory(memberDir, sessionId).some((m) => m?.role === 'tool' && String(m.tool_call_id ?? '') === id);
}

/** 读取原始历史里第 N 条（1 起）有 role 的消息的 id 与总数（给 runner 写 transcript 元数据用）。 */
export function historyCounts(memberDir, sessionId) {
  const file = sessionFile(memberDir, sessionId);
  return countRoleMessages(file);
}

/** 覆盖整份历史（压缩后用）。调用方负责先备份。 */
export function rewriteHistory(memberDir, sessionId, items) {
  const file = sessionFile(memberDir, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, items.map((item) => JSON.stringify(item)).join(String.fromCharCode(10)) + String.fromCharCode(10), 'utf8');
  ROLE_COUNT_CACHE.delete(file);
}

/**
 * 追加一条事件行（没有 role，不参与模型历史，LOAD 时会被跳过）。
 * 用来复盘「第几步、调了什么、花了多少」；写失败不能拖垮这一轮。
 */
export function appendEvent(memberDir, sessionId, event) {
  try {
    const file = sessionFile(memberDir, sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const row = { at: new Date().toISOString(), ...event };
    fs.appendFileSync(file, `${JSON.stringify(row)}${String.fromCharCode(10)}`, 'utf8');
  } catch { /* 事件只是旁路记录 */ }
}

/** 读回全部事件行（排除 role 消息），排障与用量统计用。 */
export function loadEvents(memberDir, sessionId) {
  const file = sessionFile(memberDir, sessionId);
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const events = [];
  for (const line of text.split(String.fromCharCode(10))) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      if (item && typeof item.type === 'string') events.push(item);
    } catch { /* 跳过坏行 */ }
  }
  return events;
}

/** 在当前委员的历史会话里按关键词搜消息（跨会话）。只读，不改文件。 */
export function searchSessions(memberDir, query, limit = 20) {
  const needle = String(query ?? '').trim().toLowerCase();
  if (needle === '') return [];
  let files = [];
  try {
    files = fs.readdirSync(path.join(memberDir, 'kernel')).filter((name) => name.endsWith('.jsonl'));
  } catch {
    return [];
  }
  const hits = [];
  for (const file of files) {
    const sessionId = file.replace(/\.jsonl$/, '');
    let text = '';
    try {
      text = fs.readFileSync(path.join(memberDir, 'kernel', file), 'utf8');
    } catch { continue; }
    for (const line of text.split(String.fromCharCode(10))) {
      if (!line.trim()) continue;
      if (!line.toLowerCase().includes(needle)) continue;
      let item;
      try { item = JSON.parse(line); } catch { continue; }
      const role = item.role;
      if (role !== 'user' && role !== 'assistant') continue;
      const content = String(item.content ?? '').replace(/\s+/g, ' ');
      const index = content.toLowerCase().indexOf(needle);
      if (index === -1) continue;
      hits.push({
        sessionId,
        role,
        at: item.at ?? null,
        snippet: content.slice(Math.max(0, index - 60), index + 140),
      });
      if (hits.length >= limit * 5) break;
    }
  }
  return hits.slice(0, limit);
}
