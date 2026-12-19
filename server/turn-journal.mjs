// 普通 Agent 轮次的轻量 Turn Journal（P1-2）。
// Toolkit 的 Workflow 有自己的 Run 日志；这一层只补普通轮次的中断可识别性：
//   · turnId / memberId / sessionId / 提交状态 / 当前阶段 / 开始与结束时间
//   · 已完成的工具调用、未完成的工具调用（含参数摘要）、Token 用量、最终状态
//   · completed / failed / cancelled / interrupted 四态明确区分
// 进程被强杀会留下 status=running 的日志；下次加载会话时（对应会话没有进程在跑）标记为 interrupted，
// 并把还没回结果的调用标成「结果未知，不要自动重试，先核对」。
import fs from 'node:fs';
import path from 'node:path';

export const JOURNAL_STATUSES = ['running', 'completed', 'failed', 'cancelled', 'interrupted'];

function journalFile(memberDirPath, sessionId) {
  return path.join(memberDirPath, 'turns', `${sessionId}.journal.json`);
}

function writeJournal(memberDirPath, sessionId, journal) {
  const file = journalFile(memberDirPath, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(journal, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* 临时文件可能没建出来 */ }
    try { fs.writeFileSync(file, JSON.stringify(journal, null, 2), 'utf8'); } catch { /* 不让日志拖垮主流程 */ }
  }
}

export function readJournal(memberDirPath, sessionId) {
  try {
    const data = JSON.parse(fs.readFileSync(journalFile(memberDirPath, sessionId), 'utf8'));
    return data && typeof data === 'object' && typeof data.status === 'string' ? data : null;
  } catch {
    return null;
  }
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
  const state = {
    turnId,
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
  const persist = (force = true) => {
    const now = Date.now();
    if (!shouldPersist(now, lastWrite, { force })) return;
    lastWrite = now;
    writeJournal(dir, sessionId, state);
  };
  let finished = false;

  function observe(event) {
    if (!event || typeof event !== 'object' || finished) return;
    let dirty = false;
    // 工具调用/结果是中断识别的关键状态，必须即时落盘；高频的 status/text 走节流。
    let force = false;
    if (event.type === 'status' && event.phase) {
      state.phase = String(event.phase);
      if (event.phase === 'step_end' && event.usage) addUsage(state.usage, event.usage);
      dirty = true;
    } else if (event.type === 'tool_call' && event.callId) {
      state.phase = 'tool';
      if (!state.tools.some((item) => item.callId === event.callId)) {
        const entry = { callId: event.callId, tool: event.tool ?? '', startedAt: event.at ?? Date.now() };
        state.tools.push(entry);
        state.pendingCalls.push({ ...entry });
      }
      dirty = true;
      force = true;
    } else if (event.type === 'tool_result' && event.callId) {
      const pending = state.pendingCalls.find((item) => item.callId === event.callId);
      state.pendingCalls = state.pendingCalls.filter((item) => item.callId !== event.callId);
      state.completedCalls.push({
        callId: event.callId,
        tool: pending?.tool ?? '',
        status: event.status ?? 'completed',
        ms: Number.isFinite(event.ms) ? event.ms : null,
        bytes: Number.isFinite(event.bytes) ? event.bytes : null,
      });
      const tool = state.tools.find((item) => item.callId === event.callId);
      if (tool) { tool.status = event.status ?? 'completed'; tool.finishedAt = Date.now(); }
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
  return { state, observe, finish };
}

/**
 * 会话加载时校正日志：日志写着 running，但对应会话已经没有进程在跑（Host 被重启/强杀），
 * 就改判 interrupted，并把未完成调用保留为「结果未知」。
 */
export function reconcileJournal({ memberDir: dir, sessionId, running = false }) {
  const journal = readJournal(dir, sessionId);
  if (!journal) return null;
  if (journal.status !== 'running' || running === true) return journal;
  journal.status = 'interrupted';
  journal.finalStatus = 'interrupted';
  journal.phase = 'interrupted';
  journal.finishedAt = journal.finishedAt ?? new Date().toISOString();
  journal.interruptedCalls = journal.pendingCalls ?? [];
  journal.note = '未完成的工具调用结果未知：不要自动重试，先核对结果再决定是否继续。';
  writeJournal(dir, sessionId, journal);
  return journal;
}
