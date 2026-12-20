// 归一化模型事件合同（ADR-027）。
// 把底层协议事件（kernel/llm.mjs 的 chunk，或 OpenAI 兼容 raw chunk）转换为稳定事件。
// 所有事件都带 requestId/provider/model/at 关联字段；敏感数据不得进入事件。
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

function safeMeta(ctx = {}) {
  const out = {};
  if (ctx.requestId) out.requestId = String(ctx.requestId);
  if (ctx.provider) out.provider = String(ctx.provider);
  if (ctx.model) out.model = String(ctx.model);
  return out;
}

function decorate(event, ctx) {
  return { ...safeMeta(ctx), at: event.at ?? new Date().toISOString(), ...event };
}

/**
 * 把一个原始事件归一化为 0..N 个统一事件。
 * ctx: { requestId, provider, model, toolStates:Map<index,{id,name,args}>, at }
 * 已归一化的事件补关联字段后原样返回（幂等，不重复转换）。
 */
export function normalizeModelEvent(raw, ctx = {}) {
  if (!raw || typeof raw !== 'object') return [];
  const when = ctx.at ?? new Date().toISOString();
  if (typeof raw.type === 'string' && NORMALIZED.has(raw.type)) return [decorate({ ...raw, at: raw.at ?? when }, ctx)];

  // kernel/llm.mjs 的 chunk 形状
  if (raw.type === 'thinking') return [decorate({ type: 'reasoning.delta', text: raw.text ?? '', at: when }, ctx)];
  if (raw.type === 'thinking_summary') return [decorate({ type: 'reasoning_summary.delta', text: raw.text ?? '', at: when }, ctx)];
  if (raw.type === 'text') return [decorate({ type: 'text.delta', text: raw.text ?? '', at: when }, ctx)];
  if (raw.type === 'usage') return [decorate({ type: 'usage.updated', usage: raw.usage ?? null, at: when }, ctx)];
  if (raw.type === 'tool_call') {
    const index = Number.isInteger(raw.index) ? raw.index : 0;
    const states = ctx.toolStates;
    if (states) {
      const cur = states.get(index) ?? { id: '', name: '', args: '' };
      if (raw.id) cur.id = raw.id;
      if (raw.name) cur.name = raw.name;
      cur.args += raw.args ?? '';
      states.set(index, cur);
    }
    const seen = states ? (states.get(index)?.seen === true) : false;
    if (states) states.get(index).seen = true;
    return [decorate({ type: seen ? 'tool_call.delta' : 'tool_call.started', index, id: raw.id ?? null, name: raw.name ?? null, argsDelta: raw.args ?? '', at: when }, ctx)];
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
        const states = ctx.toolStates;
        if (states) {
          const cur = states.get(index) ?? { id: '', name: '', args: '' };
          if (call?.id) cur.id = call.id;
          if (call?.function?.name) cur.name = call.function.name;
          cur.args += typeof call?.function?.arguments === 'string' ? call.function.arguments : '';
          states.set(index, cur);
        }
        const seen = states ? (states.get(index)?.seen === true) : false;
        if (states) states.get(index).seen = true;
        events.push({
          type: seen ? 'tool_call.delta' : 'tool_call.started',
          index,
          id: call?.id ?? null,
          name: call?.function?.name ?? null,
          argsDelta: typeof call?.function?.arguments === 'string' ? call.function.arguments : '',
          at: when,
        });
      }
    }
    return events.map((e) => decorate(e, ctx));
  }
  return [];
}

/**
 * 流结束时，按累积状态发出 tool_call.completed。
 * 只在底层流正常结束后由 client.stream 调用；非法 JSON 也发 completed（保留原始字符串，交上层解析）。
 */
export function finalizeToolCalls(toolStates, ctx = {}) {
  if (!(toolStates instanceof Map)) return [];
  const at = ctx.at ?? new Date().toISOString();
  return [...toolStates.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, cur]) => decorate({
      type: 'tool_call.completed', index,
      id: cur.id ?? null, name: cur.name ?? null,
      args: cur.args ?? '', at,
    }, ctx));
}

/** 建一个空的聚合累加器。 */
export function createAggregator() {
  return { text: '', reasoning: '', reasoningSummary: '', usage: null, firstTokenAt: null, calls: new Map(), error: null, completed: false };
}

/** 把单帧事件累加进聚合器（就地修改）。generate() 用它做流式聚合，不缓存全量事件。 */
export function accumulateEvent(agg, event) {
  if (event.type === 'reasoning.delta') agg.reasoning += event.text ?? '';
  else if (event.type === 'reasoning_summary.delta') agg.reasoningSummary += event.text ?? '';
  else if (event.type === 'text.delta') {
    agg.text += event.text ?? '';
    if (agg.firstTokenAt === null) agg.firstTokenAt = event.at ?? null;
  } else if (event.type === 'usage.updated') agg.usage = event.usage ?? agg.usage;
  else if (event.type === 'tool_call.started' || event.type === 'tool_call.delta') {
    const index = event.index ?? 0;
    const cur = agg.calls.get(index) ?? { index, id: '', name: '', arguments: '' };
    if (event.id) cur.id = event.id;
    if (event.name) cur.name = event.name;
    cur.arguments += event.argsDelta ?? '';
    agg.calls.set(index, cur);
    if (agg.firstTokenAt === null) agg.firstTokenAt = event.at ?? null;
  } else if (event.type === 'tool_call.completed') {
    const index = event.index ?? 0;
    const cur = agg.calls.get(index) ?? { index, id: '', name: '', arguments: '' };
    if (event.id) cur.id = event.id;
    if (event.name) cur.name = event.name;
    if (typeof event.args === 'string') cur.arguments = event.args;
    cur.completed = true;
    agg.calls.set(index, cur);
  } else if (event.type === 'response.failed' || event.type === 'response.cancelled') {
    agg.error = event.error ?? { kind: event.type === 'response.cancelled' ? 'cancelled' : 'unknown', message: event.message ?? '' };
  } else if (event.type === 'response.completed') {
    agg.completed = true;
  }
  return agg;
}

/** 把归一化事件流聚合为标准结果（一次性）。tool_call.completed 优先，started/delta 兜底。 */
export function aggregateModelEvents(events = []) {
  const agg = createAggregator();
  for (const event of events) accumulateEvent(agg, event);
  const toolCalls = [...agg.calls.entries()].sort((a, b) => a[0] - b[0]).map(([, cur]) => ({
    index: cur.index,
    id: cur.id,
    name: cur.name,
    arguments: cur.arguments || '{}',
    complete: cur.completed === true,
  }));
  return { text: agg.text, reasoning: agg.reasoning, reasoningSummary: agg.reasoningSummary, usage: agg.usage, firstTokenAt: agg.firstTokenAt, toolCalls, error: agg.error, completed: agg.completed };
}
