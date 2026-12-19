// 普通 Agent 轮次的 Turn Journal（每轮独立文件，不覆盖历史中断证据）。
// 区分缺失、JSON 损坏、结构非法与读取错误；写入使用 tmp + fsync + 原子 rename，失败不覆盖原文件。
import fs from 'node:fs';
import path from 'node:path';
import { TURN_STATUSES } from '../kernel/domain/states.mjs';

// Turn Journal 状态沿用领域合同中的 Turn 状态（不是 Run 状态机）。
export const JOURNAL_STATUSES = TURN_STATUSES;

function safeId(value, label) {
  const text = String(value ?? '');
  if (!/^[A-Za-z0-9._-]{1,160}$/.test(text)) throw new Error(`JOURNAL_BAD_${label}:${text}`);
  return text;
}

function journalDir(memberDirPath, sessionId) {
  return path.join(memberDirPath, 'turns', safeId(sessionId, 'SESSION_ID'));
}

function journalFile(memberDirPath, sessionId, turnId) {
  return path.join(journalDir(memberDirPath, sessionId), `${safeId(turnId, 'TURN_ID')}.json`);
}

function atomicWriteJournal(file, journal) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, JSON.stringify(journal, null, 2), 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (error) {
    try { if (fd !== null) fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(tmp); } catch { /* 临时文件可能没建出来 */ }
    throw new Error(`JOURNAL_WRITE_FAILED:${error?.message ?? error}`);
  }
}

function validJournal(data) {
  return Boolean(data && typeof data === 'object' && !Array.isArray(data)
    && typeof data.turnId === 'string' && typeof data.status === 'string'
    && Array.isArray(data.pendingCalls) && Array.isArray(data.completedCalls));
}

/** 读取指定轮次（或最新一轮）日志；区分 missing / corrupt / invalid / read_error。 */
export function readJournalReport(memberDirPath, sessionId, turnId = null) {
  const dir = journalDir(memberDirPath, sessionId);
  if (turnId !== null && turnId !== undefined) {
    const file = journalFile(memberDirPath, sessionId, turnId);
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
      if (error?.code === 'ENOENT') return { ok: false, exists: false, code: 'MISSING', file };
      return { ok: false, exists: true, code: 'READ_ERROR', error: String(error?.message ?? error), file };
    }
    let data;
    try { data = JSON.parse(text); } catch (error) {
      return { ok: false, exists: true, code: 'CORRUPT', error: String(error?.message ?? error), file };
    }
    if (!validJournal(data)) return { ok: false, exists: true, code: 'INVALID', file, data };
    return { ok: true, exists: true, file, data };
  }
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, exists: false, code: 'MISSING', file: path.join(dir, '') };
    return { ok: false, exists: true, code: 'READ_ERROR', error: String(error?.message ?? error), file: dir };
  }
  if (names.length === 0) return { ok: false, exists: false, code: 'MISSING', file: dir };
  const reports = names.map((name) => {
    const id = name.replace(/\.json$/, '');
    const report = readJournalReport(memberDirPath, sessionId, id);
    let mtime = 0;
    try { mtime = fs.statSync(path.join(dir, name)).mtimeMs; } catch { /* ignore */ }
    return { ...report, turnId: id, mtime };
  });
  reports.sort((a, b) => String(a.data?.startedAt ?? '').localeCompare(String(b.data?.startedAt ?? '')) || a.mtime - b.mtime || a.turnId.localeCompare(b.turnId));
  const latest = reports[reports.length - 1];
  return { ...latest, turnId: latest.data?.turnId ?? latest.turnId };
}

export function readJournal(memberDirPath, sessionId, turnId = null) {
  const report = readJournalReport(memberDirPath, sessionId, turnId);
  return report.ok ? report.data : null;
}

/** 列出所有轮次日志报告（用于恢复检查/诊断，不静默把损坏日志当不存在）。 */
export function listJournals(memberDirPath, sessionId) {
  const dir = journalDir(memberDirPath, sessionId);
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch { return []; }
  return names.map((name) => readJournalReport(memberDirPath, sessionId, name.replace(/\.json$/, '')))
    .sort((a, b) => String(a.data?.startedAt ?? '').localeCompare(String(b.data?.startedAt ?? '')));
}

/** 节流判定（可单测）：force 时必写；否则距离上次写入不足 intervalMs 就跳过。 */
export function shouldPersist(now, lastWrite, { force = false, intervalMs = 150 } = {}) {
  return force || lastWrite === 0 || now - lastWrite >= intervalMs;
}

function blankUsage() {
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cached_tokens: 0, reasoning_tokens: 0, steps: 0 };
}

function addUsage(total, usage) {
  if (!usage || typeof usage !== 'object') return;
  const n = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  total.prompt_tokens += n(usage.prompt_tokens);
  total.completion_tokens += n(usage.completion_tokens);
  total.total_tokens += n(usage.total_tokens);
  total.cached_tokens += n(usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens);
  total.reasoning_tokens += n(usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens);
  total.steps += 1;
}

export function createTurnJournal({ memberDir: dir, memberId, sessionId, turnId, submissionState = 'accepted' }) {
  const id = turnId || `turn-${Date.now().toString(36)}`;
  const file = journalFile(dir, sessionId, id);
  const state = {
    turnId: id,
    memberId,
    sessionId,
    submissionState,
    phase: 'starting',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: 'running',
    tools: [],
    completedCalls: [],
    pendingCalls: [],
    usage: blankUsage(),
    finalStatus: null,
  };
  let lastWrite = 0;
  let finished = false;
  const persist = (force = true) => {
    const now = Date.now();
    if (!shouldPersist(now, lastWrite, { force })) return;
    lastWrite = now;
    atomicWriteJournal(file, state);
  };
  function observe(event) {
    if (!event || typeof event !== 'object' || finished) return;
    let dirty = false;
    let force = false;
    if (event.type === 'status' && event.phase) {
      state.phase = String(event.phase);
      if (event.runId) state.runId = event.runId;
      if (event.stepId) state.stepId = event.stepId;
      if (event.phase === 'step_end' && event.usage) addUsage(state.usage, event.usage);
      dirty = true;
    } else if (event.type === 'tool_call' && event.callId) {
      state.phase = 'tool';
      if (event.runId) state.runId = event.runId;
      if (event.stepId) state.stepId = event.stepId;
      if (!state.tools.some((item) => item.callId === event.callId)) {
        const entry = {
          callId: event.callId, tool: event.tool ?? '', startedAt: event.at ?? Date.now(),
          state: 'dispatched', ...(event.runId ? { runId: event.runId } : {}), ...(event.stepId ? { stepId: event.stepId } : {}),
        };
        state.tools.push(entry);
        state.pendingCalls.push({ ...entry });
      }
      dirty = true;
      force = true;
    } else if (event.type === 'tool_result' && event.callId) {
      const pending = state.pendingCalls.find((item) => item.callId === event.callId);
      state.pendingCalls = state.pendingCalls.filter((item) => item.callId !== event.callId);
      const resultEntry = {
        callId: event.callId,
        tool: pending?.tool ?? '',
        status: event.status ?? 'completed',
        ms: Number.isFinite(event.ms) ? event.ms : null,
        bytes: Number.isFinite(event.bytes) ? event.bytes : null,
        state: event.outcome === 'unknown' ? 'outcome_unknown' : (event.skipped ? 'not_dispatched' : 'result_persisted'),
      };
      state.completedCalls.push(resultEntry);
      const tool = state.tools.find((item) => item.callId === event.callId);
      if (tool) { tool.status = event.status ?? 'completed'; tool.state = resultEntry.state; tool.finishedAt = Date.now(); }
      dirty = true;
      force = true;
    } else if (event.type === 'text') {
      state.phase = 'replying';
      dirty = true;
    } else if (event.type === 'thinking') {
      if (state.phase === 'starting' || state.phase === 'step_start') state.phase = 'thinking';
    }
    if (dirty) persist(force);
  }
  function finish({ status, usage = null, error = '' } = {}) {
    if (finished) return state;
    finished = true;
    if (status && JOURNAL_STATUSES.includes(status)) state.status = status;
    else state.status = error ? 'failed' : 'completed';
    state.finalStatus = state.status;
    state.phase = 'done';
    state.finishedAt = new Date().toISOString();
    if (usage && typeof usage === 'object') {
      state.usage = {
        prompt_tokens: Number(usage.prompt_tokens) || 0,
        completion_tokens: Number(usage.completion_tokens) || 0,
        total_tokens: Number(usage.total_tokens) || 0,
        cached_tokens: Number(usage.cached_tokens) || 0,
        reasoning_tokens: Number(usage.reasoning_tokens) || 0,
        steps: Number(usage.steps) || state.usage.steps,
      };
    }
    persist(true);
    return state;
  }
  persist(true);
  return { state, observe, finish, file };
}

/** 会话加载时校正日志：保留历史轮次，只把指定/最新 running 且无进程在跑的轮次改判 interrupted。 */
export function reconcileJournal({ memberDir: dir, sessionId, running = false, turnId = null }) {
  const report = readJournalReport(dir, sessionId, turnId);
  if (!report.ok) return null;
  const journal = report.data;
  if (journal.status !== 'running' || running === true) return journal;
  journal.status = 'interrupted';
  journal.finalStatus = 'interrupted';
  journal.phase = 'interrupted';
  journal.finishedAt = journal.finishedAt ?? new Date().toISOString();
  for (const call of journal.pendingCalls ?? []) call.state = 'outcome_unknown';
  journal.interruptedCalls = (journal.pendingCalls ?? []).map((call) => ({ ...call, state: 'outcome_unknown' }));
  journal.note = '未完成的工具调用结果未知：不要自动重试，先核对结果再决定是否继续。';
  atomicWriteJournal(report.file, journal);
  return journal;
}
