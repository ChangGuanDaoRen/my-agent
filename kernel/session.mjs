// 我们自己的消息记录：一轮一轮追加成 JSONL，重开时按原顺序读回来。
// 只存模型真正需要看到的东西（role / content / 工具调用），不存界面渲染用的元数据。
import fs from 'node:fs';
import path from 'node:path';

export function sessionFile(memberDir, sessionId) {
  const safeId = String(sessionId ?? '');
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(safeId)) throw new Error(`BAD_SESSION_ID:${safeId}`);
  return path.join(memberDir, 'kernel', `${safeId}.jsonl`);
}

export function loadHistory(memberDir, sessionId) {
  const file = sessionFile(memberDir, sessionId);
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const messages = [];
  for (const line of text.split(String.fromCharCode(10))) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      if (item && typeof item.role === 'string') messages.push(item);
    } catch {}
  }
  return messages;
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
  fs.appendFileSync(file, `${lines}${String.fromCharCode(10)}`, 'utf8');
}

function countRoleMessages(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return 0; }
  let count = 0;
  for (const line of text.split(String.fromCharCode(10))) {
    if (!line.trim()) continue;
    try { const item = JSON.parse(line); if (item && typeof item.role === 'string') count += 1; } catch { /* 跳过坏行 */ }
  }
  return count;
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
