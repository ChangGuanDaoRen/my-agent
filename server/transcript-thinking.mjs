// 历史回放补思考（兼容旧会话）：旧版 runner.collectSteps 跳过 reasoning_content，transcript 里没有 thinking step；
// 但 events/<sid>.jsonl 已经记录了 type:'thinking' 事件。读取 transcript 时按轮次把思考补成一个只读的展示 step，
// 不改写 transcript 文件；解析结果按 events 文件的 size+mtime 缓存。
// 思考只用于界面展示，不参与任何模型请求/提示词组装。
import fs from 'node:fs';
import path from 'node:path';

const cache = new Map();
const CACHE_LIMIT = 64;
// finishTurn 里 appendTranscript 发生在 final/done 之后几十毫秒；留出钟差/调度余量，但不向前乱配。
const MATCH_EARLY_MS = 1000;
const MATCH_LATE_MS = 15000;

/** 把一轮的 thinking / thinking_summary 合成一个展示 step（都没有返回 null，不造空块）。 */
export function thinkingStepFromParts({ text = '', summary = '' } = {}) {
  const raw = String(text ?? '');
  const sum = String(summary ?? '');
  if (raw.trim() === '' && sum.trim() === '') return null;
  if (sum.trim() === '') return { kind: 'thinking', text: raw, source: 'reasoning' };
  return { kind: 'thinking', text: raw.trim() === '' ? sum : raw, summary: sum, source: 'summary' };
}

/** 把 events 日志按 turnId 聚合成轮次：取每轮结尾时间、思考原文、可读摘要与工具 callId。 */
export function parseThinkingTurns(eventsText = '') {
  const byTurn = new Map();
  for (const line of String(eventsText ?? '').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row !== 'object') continue;
    const key = typeof row.turnId === 'string' && row.turnId ? row.turnId : 'none';
    let turn = byTurn.get(key);
    if (!turn) { turn = { endMs: 0, text: '', summary: '', callIds: new Set() }; byTurn.set(key, turn); }
    const ts = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : (Number.isFinite(row.at) ? row.at : NaN);
    if (Number.isFinite(ts) && ts > turn.endMs) turn.endMs = ts;
    if (row.type === 'thinking' && typeof row.text === 'string') turn.text += row.text;
    else if (row.type === 'thinking_summary' && typeof row.text === 'string') turn.summary += row.text;
    else if (row.type === 'tool_call' && typeof row.callId === 'string' && row.callId) turn.callIds.add(row.callId);
  }
  return [...byTurn.values()];
}

/**
 * 给没有 thinking step 的 assistant 记录补一条（只读视图，不改原对象）：
 *   先按工具 callId 精确匹配轮次；没有 callId 再按时间就近匹配（appendTranscript.at ≈ 轮次结束时间）。
 * 已有 thinking step 的记录不动（旧版本自己存过思考的会话保持原样，不重复堆）。
 */
export function attachHistoricalThinking(entries, turns) {
  if (!Array.isArray(entries) || !Array.isArray(turns) || turns.length === 0) return entries;
  if (!entries.some((entry) => entry?.role === 'assistant')) return entries;
  const used = new Set();
  let changed = false;
  const out = entries.map((entry) => {
    if (!entry || entry.role !== 'assistant') return entry;
    const steps = Array.isArray(entry.steps) ? entry.steps : [];
    if (steps.some((step) => step && step.kind === 'thinking')) return entry;
    const callIds = steps
      .filter((step) => step && step.kind === 'call' && typeof step.callId === 'string' && step.callId)
      .map((step) => step.callId);
    let matched = -1;
    if (callIds.length > 0) {
      for (let i = 0; i < turns.length; i += 1) {
        if (used.has(i)) continue;
        if (callIds.some((id) => turns[i].callIds.has(id))) { matched = i; break; }
      }
    }
    if (matched < 0) {
      const at = Date.parse(entry.at ?? '');
      if (Number.isFinite(at)) {
        let best = Infinity;
        for (let i = 0; i < turns.length; i += 1) {
          if (used.has(i)) continue;
          const diff = at - turns[i].endMs;
          if (!(diff >= -MATCH_EARLY_MS && diff <= MATCH_LATE_MS)) continue;
          if (Math.abs(diff) < best) { best = Math.abs(diff); matched = i; }
        }
      }
    }
    if (matched < 0) return entry;
    used.add(matched);
    const step = thinkingStepFromParts(turns[matched]);
    if (!step) return entry;
    changed = true;
    return { ...entry, steps: [step, ...steps] };
  });
  return changed ? out : entries;
}

function statSig(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.size}:${Math.round(stat.mtimeMs)}`;
  } catch {
    return '';
  }
}

/** 读侧入口：给一份 transcript 补回旧会话的思考（events 日志没有或没有思考时原样返回）。 */
export function withHistoricalThinking({ memberDir: dir, sessionId, entries } = {}) {
  if (!dir || !sessionId || !Array.isArray(entries) || entries.length === 0) return entries;
  if (!entries.some((entry) => entry?.role === 'assistant')) return entries;
  const eventsFile = path.join(dir, 'events', `${sessionId}.jsonl`);
  const eventsSig = statSig(eventsFile);
  if (!eventsSig) return entries;
  const key = `${dir}|${sessionId}`;
  let cached = cache.get(key);
  if (!cached || cached.sig !== eventsSig) {
    let turns = [];
    try {
      const text = fs.readFileSync(eventsFile, 'utf8');
      if (text.includes('"type":"thinking"') || text.includes('"type":"thinking_summary"')) turns = parseThinkingTurns(text);
    } catch { turns = []; }
    cached = { sig: eventsSig, turns };
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
    cache.set(key, cached);
  }
  if (cached.turns.length === 0) return entries;
  return attachHistoricalThinking(entries, cached.turns);
}

export function _resetHistoricalThinkingCacheForTest() {
  cache.clear();
}
