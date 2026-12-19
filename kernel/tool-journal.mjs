// 工具执行持久日志（内核侧）：每个 turn 独立文件，不覆盖历史中断证据。
// 状态机：prepared → dispatching → dispatched → result_received → result_persisted；
// 未派发为 not_dispatched / failed_confirmed；取消但未确认结果为 cancel_requested / outcome_unknown。
// 写入使用 tmp + fsync + rename；rename 失败不退回直接覆盖原文件。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const TOOL_STATES = Object.freeze([
  'prepared', 'dispatching', 'dispatched', 'result_received', 'result_persisted',
  'not_dispatched', 'failed_confirmed', 'cancel_requested', 'outcome_unknown',
]);
export const UNSAFE_RECOVERY_STATES = new Set(['dispatching', 'dispatched', 'cancel_requested', 'outcome_unknown']);

const SAFE_ID = /^[A-Za-z0-9._-]{1,160}$/;

function assertSafe(value, label) {
  const text = String(value ?? '');
  if (!SAFE_ID.test(text)) throw new Error(`TOOL_JOURNAL_BAD_${label}:${text}`);
  return text;
}

export function toolJournalDir(memberDir, sessionId) {
  // 与 server/turn-journal 的展示日志分目录，避免两套不同结构互相判损坏。
  return path.join(memberDir, 'turns', assertSafe(sessionId, 'SESSION_ID'), 'tools');
}

export function toolJournalFile(memberDir, sessionId, turnId) {
  return path.join(toolJournalDir(memberDir, sessionId), `${assertSafe(turnId, 'TURN_ID')}.json`);
}

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (error) {
    try { if (fd !== null) fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw new Error(`TOOL_JOURNAL_WRITE_FAILED:${error?.message ?? error}`);
  }
}

export function createToolJournal({ memberDir, memberId = '', sessionId, turnId }) {
  const file = toolJournalFile(memberDir, sessionId, turnId);
  const data = {
    v: 1,
    turnId,
    memberId,
    sessionId,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'running',
    calls: {},
  };
  atomicWriteJson(file, data);
  const save = () => {
    data.updatedAt = new Date().toISOString();
    atomicWriteJson(file, data);
  };
  return {
    file,
    data,
    getCall(callId) { return data.calls[String(callId)] ?? null; },
    setCall(callId, patch = {}) {
      const id = String(callId);
      const prev = data.calls[id] ?? { callId: id };
      if (patch.state !== undefined && !TOOL_STATES.includes(patch.state)) {
        throw new Error(`TOOL_JOURNAL_BAD_STATE:${patch.state}`);
      }
      data.calls[id] = { ...prev, ...patch, callId: id, updatedAt: new Date().toISOString() };
      save();
      return data.calls[id];
    },
    finish(status = 'completed') {
      data.status = status;
      data.finishedAt = new Date().toISOString();
      save();
    },
  };
}

/** 区分缺失、JSON 损坏、结构非法与读取错误。 */
export function readToolJournalReport(memberDir, sessionId, turnId) {
  const file = toolJournalFile(memberDir, sessionId, turnId);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, exists: false, code: 'MISSING', file };
    return { ok: false, exists: true, code: 'READ_ERROR', error: String(error?.message ?? error), file };
  }
  let data;
  try { data = JSON.parse(text); } catch (error) {
    return { ok: false, exists: true, code: 'PARSE_ERROR', error: String(error?.message ?? error), file, rawLength: text.length };
  }
  if (!data || typeof data !== 'object' || data.v !== 1 || typeof data.turnId !== 'string'
    || !data.calls || typeof data.calls !== 'object' || Array.isArray(data.calls)) {
    return { ok: false, exists: true, code: 'INVALID_STRUCTURE', file };
  }
  return { ok: true, exists: true, data, file };
}

export function listToolJournals(memberDir, sessionId) {
  const dir = toolJournalDir(memberDir, sessionId);
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch { return []; }
  const rows = [];
  for (const name of names) {
    const turnId = name.replace(/\.json$/, '');
    const report = readToolJournalReport(memberDir, sessionId, turnId);
    rows.push({ turnId, ...report });
  }
  rows.sort((a, b) => String(a.data?.startedAt ?? '').localeCompare(String(b.data?.startedAt ?? '')) || a.turnId.localeCompare(b.turnId));
  return rows;
}

/** 标记一个结果未知调用已由用户/外部核实（仍保留原状态记录，但允许恢复屏障继续）。 */
export function acknowledgeUnknownCall({ memberDir, sessionId, turnId, callId, note = '' }) {
  const report = readToolJournalReport(memberDir, sessionId, turnId);
  if (!report.ok) throw new Error(`TOOL_JOURNAL_UNAVAILABLE:${report.code}`);
  const entry = report.data.calls[String(callId)];
  if (!entry) throw new Error(`TOOL_JOURNAL_CALL_NOT_FOUND:${callId}`);
  entry.acknowledged = true;
  entry.acknowledgedAt = new Date().toISOString();
  entry.acknowledgedNote = String(note ?? '').slice(0, 500);
  report.data.updatedAt = new Date().toISOString();
  atomicWriteJson(report.file, report.data);
  return entry;
}

/** 写回已读取的日志数据（仅内部恢复流程用；仍走 tmp+fsync+rename 原子路径）。 */
export function writeToolJournalData(memberDir, sessionId, turnId, data) {
  const file = toolJournalFile(memberDir, sessionId, turnId);
  atomicWriteJson(file, { ...data, updatedAt: new Date().toISOString() });
  return file;
}

export function resultDigest(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);
}
