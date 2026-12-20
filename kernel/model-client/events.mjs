// 归一化模型事件合同（ADR-027）。
// 把底层协议事件（kernel/llm.mjs 的 chunk，或 OpenAI 兼容 raw chunk）转换为稳定事件。
// 这里只做纯转换，不发请求、不执行工具、不碰 Run 状态。
export const MODEL_EVENT_TYPES = Object.freeze([
  'response.started',
  'reasoning.delta',
  'reasoning_summary.delta',
  'text.delta',
  'tool_call.started',
  'tool_call.delta',
  'tool_call.completed',
  'usage.updated',
  'response.completed',
  'response.failed',
  'response.cancelled',
]);

const NORMALIZED = new Set(MODEL_EVENT_TYPES);

function at(raw) {
  return raw && typeof raw.at === 'string' ? raw.at : new Date().toISOString();
}

/**
 * 把一个原始事件归一化为 0..N 个统一事件。
 * ctx.toolStates（Map）用于区分 tool_call.started 与 tool_call.delta。
 * 已归一化的事件原样返回（幂等）。
 */
export function normalizeModelEvent(raw, ctx = {}) {
  if (!raw || typeof raw !== 'object') return [];
  const when = at(raw);
  if (typeof raw.type === 'string' && NORMALIZED.has(raw.type)) return [{ ...raw, at: when }];

  // kernel/llm.mjs 的 chunk 形状
  if (raw.type === 'thinking') return [{ type: 'reasoning.delta', text: raw.text ?? '', at: when }];
  if (raw.type === 'thinking_summary') return [{ type: 'reasoning_summary.delta', text: raw.text ?? '', at: when }];
  if (raw.type === 'text') return [{ type: 'text.delta', text: raw.text ?? '', at: when }];
  if (raw.type === 'usage') return [{ type: 'usage.updated', usage: raw.usage ?? null, at: when }];
  if (raw.type === 'tool_call') {
    const index = Number.isInteger(raw.index) ? raw.index : 0;
    const seen = ctx.toolStates?.has(index) === true;
    ctx.toolStates?.set(index, true);
    return [{ type: seen ? 'tool_call.delta' : 'tool_call.started', index, id: raw.id ?? null, name: raw.name ?? null, argsDelta: raw.args ?? '', at: when }];
  }

  // OpenAI 兼容 raw chunk：{ choices: [{ delta | message }], usage }
  const choice = Array.isArray(raw.choices) ? raw.choices[0] : null;
  if (choice) {
    const delta = choice.delta ?? choice.message ?? {};
    const events = [];
    if (raw.usage) events.push({ type: 'usage.updated', usage: raw.usage, at: when });
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === 'string' && reasoning !== '') events.push({ type: 'reasoning.delta', text: reasoning, at: when });
    if (typeof delta.reasoning_summary === 'string' && delta.reasoning_summary !== '') events.push({ type: 'reasoning_summary.delta', text: delta.reasoning_summary, at: when });
    if (typeof delta.content === 'string' && delta.content !== '') events.push({ type: 'text.delta', text: delta.content, at: when });
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const index = Number.isInteger(call?.index) ? call.index : 0;
        const seen = ctx.toolStates?.has(index) === true;
        ctx.toolStates?.set(index, true);
        events.push({
          type: seen ? 'tool_call.delta' : 'tool_call.started',
          index,
          id: call.id ?? null,
          name: call.function?.name ?? null,
          argsDelta: typeof call.function?.arguments === 'string' ? call.function.arguments : '',
          at: when,
        });
      }
    }
    return events;
  }
  return [];
}

/** 把归一化事件流聚合为标准结果（generate() 使用）。 */
export function aggregateModelEvents(events = []) {
  let text = '';
  let reasoning = '';
  let reasoningSummary = '';
  let usage = null;
  let firstTokenAt = null;
  const calls = new Map();
  let error = null;
  let completed = false;
  for (const event of events) {
    if (event.type === 'reasoning.delta') reasoning += event.text ?? '';
    else if (event.type === 'reasoning_summary.delta') reasoningSummary += event.text ?? '';
    else if (event.type === 'text.delta') {
      text += event.text ?? '';
      if (firstTokenAt === null) firstTokenAt = event.at ?? null;
    } else if (event.type === 'usage.updated') usage = event.usage ?? usage;
    else if (event.type === 'tool_call.started' || event.type === 'tool_call.delta') {
      const index = event.index ?? 0;
      const cur = calls.get(index) ?? { index, id: '', name: '', arguments: '' };
      if (event.id) cur.id = event.id;
      if (event.name) cur.name = event.name;
      cur.arguments += event.argsDelta ?? '';
      calls.set(index, cur);
      if (firstTokenAt === null) firstTokenAt = event.at ?? null;
    } else if (event.type === 'response.failed' || event.type === 'response.cancelled') {
      error = event.error ?? { kind: event.type === 'response.cancelled' ? 'cancelled' : 'unknown', message: event.message ?? '' };
    } else if (event.type === 'response.completed') {
      completed = true;
    }
  }
  const toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, cur]) => ({
    index: cur.index,
    id: cur.id,
    name: cur.name,
    arguments: cur.arguments || '{}',
  }));
  return { text, reasoning, reasoningSummary, usage, firstTokenAt, toolCalls, error, completed };
}
