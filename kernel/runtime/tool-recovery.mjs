// 恢复屏障：在新轮模型调用前检查以前轮次未解决的工具调用。
// result_received/not_dispatched/failed_confirmed 可幂等补写历史；outcome_unknown 等未确认副作用阻断自动继续。
import { loadHistory, appendHistoryLocked } from '../session.mjs';
import { listToolJournals, writeToolJournalData, UNSAFE_RECOVERY_STATES } from '../tool-journal.mjs';
import { noteToolMessage } from './tool-result.mjs';

export async function recoverToolJournals({ memberDir, sessionId, lineId = 'main', excludeTurnId = '' } = {}) {
  const messages = loadHistory(memberDir, sessionId);
  const have = new Set(messages.filter((m) => m?.role === 'tool' && m.tool_call_id).map((m) => String(m.tool_call_id)));
  const recovered = [];
  const blocked = [];
  const journals = listToolJournals(memberDir, sessionId);
  for (const item of journals) {
    if (excludeTurnId && item.turnId === excludeTurnId) continue;
    if (!item.ok) {
      if (item.code === 'MISSING') continue;
      throw Object.assign(new Error(`TOOL_JOURNAL_CORRUPT:${item.turnId}:${item.code}`), { code: 'TOOL_JOURNAL_CORRUPT', turnId: item.turnId, detail: item.error ?? '' });
    }
    const data = item.data;
    let changed = false;
    for (const [callId, entry] of Object.entries(data.calls ?? {})) {
      const state = entry.state;
      const stored = entry.resultMessage && typeof entry.resultMessage.content !== 'undefined'
        ? { role: 'tool', tool_call_id: callId, content: entry.resultMessage.content }
        : null;
      if (state === 'result_received' || state === 'not_dispatched' || state === 'failed_confirmed') {
        if (!have.has(callId)) {
          const fallback = state === 'not_dispatched'
            ? '本轮中止：工具没有派发（未执行，无副作用）'
            : (state === 'failed_confirmed' ? '工具执行失败（已确认未产生未决副作用）' : '工具结果已收到，正在从持久日志恢复历史');
          const msg = stored ?? noteToolMessage(callId, fallback);
          await appendHistoryLocked(memberDir, sessionId, [msg], { lineId });
          have.add(callId);
          recovered.push({ turnId: item.turnId, callId, state });
        }
        entry.historyPersisted = true;
        if (state === 'result_received') entry.state = 'result_persisted';
        changed = true;
        continue;
      }
      if (state === 'result_persisted') {
        if (!have.has(callId) && stored) {
          await appendHistoryLocked(memberDir, sessionId, [stored], { lineId });
          have.add(callId);
        }
        continue;
      }
      if (UNSAFE_RECOVERY_STATES.has(state)) {
        if (!entry.acknowledged) {
          blocked.push({ turnId: item.turnId, callId, tool: entry.tool ?? '', state });
          continue;
        }
        if (!have.has(callId)) {
          const msg = stored ?? noteToolMessage(callId, '工具执行结果未知（已由用户核实后继续；不要自动重试原操作）');
          await appendHistoryLocked(memberDir, sessionId, [msg], { lineId });
          have.add(callId);
          recovered.push({ turnId: item.turnId, callId, state: 'outcome_unknown_acknowledged' });
          changed = true;
        }
      }
    }
    if (changed) writeToolJournalData(memberDir, sessionId, item.turnId, data);
  }
  if (blocked.length > 0) {
    const ids = blocked.map((b) => `${b.callId}(${b.state})`).join(',');
    throw Object.assign(new Error(`TOOL_OUTCOME_UNKNOWN:以下工具已派发但结果未确认，禁止自动重试/继续：${ids}`), {
      code: 'TOOL_OUTCOME_UNKNOWN', blocked,
    });
  }
  return { recovered, blocked };
}
