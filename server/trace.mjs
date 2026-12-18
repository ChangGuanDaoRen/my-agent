// Trace 摘要：把一轮的版本化事件 + Turn Journal 合成 span 与性能摘要（只读；不含密钥/正文）。
// span 类型：turn / model（每步模型请求）/ tool（按 callId 配对）/ compact（压缩）。
import fs from 'node:fs';
import path from 'node:path';

function tsOf(event) {
  const value = event?.timestamp ?? event?.at ?? null;
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

/** 从事件流构建 trace：只取最后一轮（按 turnId 分组后的最后一个）。 */
export function buildTrace({ events = [], journal = null } = {}) {
  const list = Array.isArray(events) ? events.filter((event) => event && typeof event === 'object') : [];
  const turnId = journal?.turnId ?? [...list].reverse().find((event) => event.turnId)?.turnId ?? null;
  const turnEvents = turnId ? list.filter((event) => !event.turnId || event.turnId === turnId) : list;
  const spans = [];
  const summary = {
    modelRequests: 0,
    toolCalls: 0,
    toolFailures: 0,
    compacted: false,
    firstTokenMs: journal?.firstTokenMs ?? null,
    durationMs: null,
    tokens: journal?.usage ?? null,
    error: null,
    status: journal?.status ?? null,
  };
  const first = turnEvents.find((event) => tsOf(event) !== null);
  const last = [...turnEvents].reverse().find((event) => tsOf(event) !== null);
  const turnStart = journal?.startedAt ? Date.parse(journal.startedAt) : (first ? tsOf(first) : null);
  const turnEnd = journal?.finishedAt ? Date.parse(journal.finishedAt) : (last ? tsOf(last) : null);
  if (Number.isFinite(turnStart)) {
    spans.push({ kind: 'turn', name: 'turn', start: turnStart, end: Number.isFinite(turnEnd) ? turnEnd : null, ms: Number.isFinite(turnEnd) ? Math.max(0, turnEnd - turnStart) : null });
    if (Number.isFinite(turnEnd)) summary.durationMs = Math.max(0, turnEnd - turnStart);
  }
  // 模型请求：status step_start → status step_end
  const stepStarts = new Map();
  for (const event of turnEvents) {
    if (event.type === 'status' && event.phase === 'step_start') {
      const step = Number.isInteger(event.step) ? event.step : (stepStarts.size + 1);
      stepStarts.set(step, { event, at: tsOf(event) });
    } else if (event.type === 'status' && event.phase === 'step_end') {
      const step = Number.isInteger(event.step) ? event.step : null;
      const startInfo = stepStarts.get(step) ?? [...stepStarts.values()].pop();
      const start = startInfo?.at ?? null;
      const end = tsOf(event) ?? null;
      summary.modelRequests += 1;
      spans.push({ kind: 'model', name: `model step ${step ?? summary.modelRequests}`, step, start, end, ms: start !== null && end !== null ? Math.max(0, end - start) : null, usage: event.usage ?? null });
    }
  }
  // 工具：tool_call / tool_pending → tool_result（按 callId）
  const pending = new Map();
  for (const event of turnEvents) {
    const callId = event.callId ?? null;
    if (!callId) continue;
    if (event.type === 'tool_pending' || event.type === 'tool_call') {
      if (!pending.has(callId)) pending.set(callId, { at: tsOf(event), tool: event.tool ?? '' });
    } else if (event.type === 'tool_result') {
      const started = pending.get(callId) ?? { at: null, tool: '' };
      pending.delete(callId);
      const end = tsOf(event) ?? null;
      summary.toolCalls += 1;
      if (event.status && event.status !== 'completed') summary.toolFailures += 1;
      spans.push({
        kind: 'tool', name: started.tool || event.tool || 'tool', callId,
        start: started.at ?? null, end,
        ms: Number.isFinite(event.ms) ? event.ms : (started.at !== null && end !== null ? Math.max(0, end - started.at) : null),
        status: event.status ?? null,
        bytes: Number.isFinite(event.bytes) ? event.bytes : null,
      });
    }
  }
  // 压缩：status compacting → status compacted（或 compact_failed）
  const compactStart = turnEvents.find((event) => event.type === 'status' && event.phase === 'compacting');
  if (compactStart) {
    const compactEnd = [...turnEvents].reverse().find((event) => event.type === 'status' && (event.phase === 'compacted' || event.phase === 'compact_failed'));
    summary.compacted = Boolean(compactEnd && compactEnd.phase === 'compacted');
    const start = tsOf(compactStart);
    const end = compactEnd ? tsOf(compactEnd) : null;
    spans.push({
      kind: 'compact', name: 'context compact', start, end,
      ms: start !== null && end !== null ? Math.max(0, end - start) : null,
      tokensBefore: compactEnd?.tokensBefore ?? null, tokensAfter: compactEnd?.tokensAfter ?? null,
      ok: summary.compacted,
    });
  }
  const finalEvent = [...turnEvents].reverse().find((event) => event.type === 'final');
  if (finalEvent) {
    if (Number.isFinite(finalEvent.firstTokenMs)) summary.firstTokenMs = finalEvent.firstTokenMs;
    if (Number.isFinite(finalEvent.durationMs)) summary.durationMs = finalEvent.durationMs;
    if (finalEvent.reason?.kind === 'error') summary.error = finalEvent.error ?? 'error';
  }
  if (journal?.status === 'failed' || journal?.status === 'cancelled' || journal?.status === 'interrupted') summary.error = summary.error ?? journal.note ?? journal.status;
  return { turnId, spans, summary };
}

/** 读某会话已持久化的轮次事件（<memberDir>/events/<sid>.jsonl）。 */
export function readPersistedTurnEvents(memberDir, sessionId, limit = 2000) {
  const file = path.join(memberDir, 'events', `${sessionId}.jsonl`);
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-limit);
    const out = [];
    for (const line of lines) {
      try { out.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
    }
    return out;
  } catch {
    return [];
  }
}

/** 取最后一次 turnId 的事件集合（没有 turnId 时取全部）。 */
export function lastTurnEvents(events = []) {
  const list = Array.isArray(events) ? events : [];
  let turnId = null;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index]?.turnId) { turnId = list[index].turnId; break; }
  }
  if (!turnId) return list;
  return list.filter((event) => event.turnId === turnId);
}
