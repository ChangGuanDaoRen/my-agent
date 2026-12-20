// Model Client（ADR-026/027/028）：统一模型请求、能力、事件、结果与错误。
// 底层协议仍由 kernel/llm.mjs 的 streamChat 承担（Adapter），本层负责归一化与关联。
// 职责边界：不执行工具、不做权限/Approval、不碰 Run 状态/Step/Context 选择。
import crypto from 'node:crypto';
import { streamChat } from '../llm.mjs';
import { normalizeModelEvent, aggregateModelEvents, finalizeToolCalls, createAggregator, accumulateEvent } from './events.mjs';
import { normalizeModelError } from './errors.mjs';

function newRequestId() {
  return `mreq-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

/** 能力三态（ADR-028）：true=声明支持 / false=声明不支持 / 'unknown'=配置未声明，绝不臆测。 */
const YES = true; const NO = false; const UNKNOWN = 'unknown';
function tri(value, { explicit = false } = {}) {
  if (value === true) return YES;
  if (value === false) return NO;
  return explicit ? UNKNOWN : UNKNOWN;
}

/** 从已有 llm 配置派生能力描述；不根据模型名臆测，不复制密钥。 */
export function describeCapabilities(llm = {}) {
  const caps = llm.capabilities ?? {};
  const tools = Array.isArray(caps.tools) ? caps.tools : null;
  let toolCalling = UNKNOWN;
  if (tools) toolCalling = tools.includes('tool_calling') || tools.includes('tools') ? YES : NO;
  else if (typeof caps.toolCalling === 'boolean') toolCalling = caps.toolCalling;
  else if (typeof llm.toolCalling === 'boolean') toolCalling = llm.toolCalling;
  return Object.freeze({
    textInput: caps.textInput === undefined ? UNKNOWN : tri(caps.textInput),
    textOutput: caps.textOutput === undefined ? UNKNOWN : tri(caps.textOutput),
    imageInput: caps.imageInput === undefined
      ? (Array.isArray(llm.input) ? tri(llm.input.includes('image')) : UNKNOWN)
      : tri(caps.imageInput),
    toolCalling,
    streaming: caps.streaming === undefined ? UNKNOWN : tri(caps.streaming),
    reasoning: caps.reasoning === undefined ? (typeof llm.reasoning === 'boolean' ? llm.reasoning : UNKNOWN) : tri(caps.reasoning),
    reasoningSummary: caps.reasoningSummary === undefined ? UNKNOWN : tri(caps.reasoningSummary),
    usageReporting: caps.usageReporting === undefined ? UNKNOWN : tri(caps.usageReporting),
    contextWindow: Number.isFinite(Number(llm.contextWindow)) ? Number(llm.contextWindow) : null,
    maxOutputTokens: Number.isFinite(Number(llm.maxTokens)) ? Number(llm.maxTokens) : null,
  });
}

/**
 * 归一化请求：把 Model Configuration(llm) 与调用参数合并为 streamChat 兼容输入。
 * 不复制 apiKey 到事件/Trace；requestId 用于关联。
 */
export function normalizeRequest(llm = {}, input = {}) {
  if (!llm || typeof llm !== 'object' || !llm.baseUrl || !llm.model) {
    throw normalizeModelError(new Error('MODEL_CLIENT_NO_CONFIG'), { requestId: input.requestId });
  }
  const requestId = String(input.requestId ?? newRequestId());
  return {
    requestId,
    baseUrl: llm.baseUrl,
    apiKey: llm.apiKey, // 仅用于底层 fetch，不写入事件/结果
    provider: llm.gatewayProvider ?? llm.provider ?? null,
    model: llm.model,
    messages: Array.isArray(input.messages) ? input.messages : [],
    tools: Array.isArray(input.tools) ? input.tools : [],
    temperature: input.temperature ?? llm.temperature ?? 0,
    maxTokens: input.maxTokens ?? llm.maxTokens,
    reasoningEffort: input.reasoningEffort ?? llm.reasoningEffort,
    thinkingType: input.thinkingType ?? llm.thinkingType,
    thinking: input.thinking ?? llm.thinking,
    timeoutMs: input.timeoutMs ?? llm.timeoutMs,
    signal: input.signal ?? null,
    metadata: input.metadata && typeof input.metadata === 'object' ? input.metadata : {},
  };
}

/** 请求体实际形状（供 Trace 记录参数指纹，不含密钥/messages 正文）。 */
export function requestFingerprint(request) {
  const shape = {
    provider: request.provider ?? null,
    model: request.model,
    tools: (request.tools ?? []).map((t) => t?.name ?? String(t)).sort(),
    temperature: request.temperature,
    maxTokens: request.maxTokens,
    reasoningEffort: request.reasoningEffort ?? null,
    thinkingType: request.thinkingType ?? null,
    messageCount: (request.messages ?? []).length,
  };
  return crypto.createHash('sha256').update(JSON.stringify(shape)).digest('hex').slice(0, 24);
}

export function createModelClient({ config = null, stream = streamChat, transformMessages = null } = {}) {
  const client = {
    version: 1,
    describeCapabilities: () => describeCapabilities(config ?? {}),
    normalizeRequest: (input) => normalizeRequest(config ?? {}, input),
    normalizeModelEvent,
    normalizeModelError,

    /** 归一化事件流：response.started ... response.completed/failed/cancelled。 */
    async *stream(input = {}) {
      const request = normalizeRequest(config ?? {}, input);
      const toolStates = new Map();
      const startedAt = Date.now();
      const meta = { requestId: request.requestId, provider: request.provider, model: request.model };
      yield { ...meta, type: 'response.started', at: new Date().toISOString(), fingerprint: requestFingerprint(request) };
      try {
        // 底层 Adapter 产出旧 chunk；本层归一化。工具描述传领域形状，wire 转换由 llm.mjs Adapter 负责（避免双重转换）。
        for await (const chunk of stream({
          baseUrl: request.baseUrl,
          apiKey: request.apiKey,
          provider: request.provider,
          model: request.model,
          messages: typeof transformMessages === 'function' ? transformMessages(request.messages, config ?? {}) : request.messages,
          tools: request.tools,
          temperature: request.temperature,
          maxTokens: request.maxTokens,
          reasoningEffort: request.reasoningEffort,
          thinkingType: request.thinkingType,
          thinking: request.thinking,
          timeoutMs: request.timeoutMs,
          signal: request.signal,
        })) {
          for (const event of normalizeModelEvent(chunk, { ...meta, toolStates })) yield event;
        }
        // 流正常结束：按累积状态补发 tool_call.completed（非法 JSON 也发，交上层解析）。
        for (const event of finalizeToolCalls(toolStates, meta)) yield event;
        yield { ...meta, type: 'response.completed', durationMs: Date.now() - startedAt, at: new Date().toISOString() };
      } catch (error) {
        const cause = normalizeModelError(error, meta);
        const type = cause.kind === 'cancelled' ? 'response.cancelled' : 'response.failed';
        yield { ...meta, type, error: cause, durationMs: Date.now() - startedAt, at: new Date().toISOString() };
      }
    },

    /**
     * 聚合结果：一次性返回，供不需要逐帧消费的调用者（如 Compressor）使用。
     * 仅在需要诊断时缓存事件；caller 可用 onEvent 做流式回调（如 usage 记账），不必缓存全量正文。
     */
    async generate({ onEvent = null, keepEvents = true, ...input } = {}) {
      const events = keepEvents ? [] : null;
      let first = null;
      let last = null;
      // 用聚合器逐帧累计，避免为拿 usage/text 而缓存整段事件。
      const agg = createAggregator();
      for await (const event of client.stream(input)) {
        if (!first && event.type === 'response.started') first = event;
        if (['response.completed', 'response.failed', 'response.cancelled'].includes(event.type)) last = event;
        if (events) events.push(event);
        if (onEvent) {
          try { onEvent(event); } catch { /* 回调失败不影响模型结果 */ }
        }
        // 逐帧喂给聚合器：直接调用内部累计逻辑的等价实现。
        accumulateEvent(agg, event);
      }
      const toolCalls = [...agg.calls.entries()].sort((a, b) => a[0] - b[0]).map(([, cur]) => ({
        index: cur.index, id: cur.id, name: cur.name, arguments: cur.arguments || '{}', complete: cur.completed === true,
      }));
      const final = {
        responseId: first?.requestId ?? null,
        requestId: first?.requestId ?? null,
        model: first?.model ?? null,
        provider: first?.provider ?? null,
        text: agg.text,
        reasoning: agg.reasoning,
        reasoningSummary: agg.reasoningSummary,
        toolCalls,
        usage: agg.usage,
        finishReason: toolCalls.length > 0 ? 'tool_calls' : (agg.error ? 'error' : 'stop'),
        firstTokenAt: agg.firstTokenAt,
        timing: { startedAt: first?.at ?? null, endedAt: last?.at ?? null, durationMs: last?.durationMs ?? null },
        error: agg.error ?? (last?.type === 'response.failed' || last?.type === 'response.cancelled' ? last.error : null),
        status: last?.type === 'response.cancelled' ? 'cancelled' : (last?.type === 'response.failed' || agg.error ? 'failed' : 'completed'),
        // diagnostics 只放安全字段，不含密钥/认证头。
        diagnostics: { fingerprint: first?.fingerprint ?? null, capability: client.describeCapabilities() },
      };
      if (events) final.events = events;
      return final;
    },
  };
  return client;
}
