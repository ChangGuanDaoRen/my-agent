// Model Client（ADR-026/027/028）：统一模型请求、能力、事件、结果与错误。
// 底层协议仍由 kernel/llm.mjs 的 streamChat 承担（Adapter），本层负责归一化与关联。
// 职责边界：不执行工具、不做权限/Approval、不碰 Run 状态/Step/Context 选择。
import crypto from 'node:crypto';
import { streamChat, toWireTools } from '../llm.mjs';
import { normalizeModelEvent, aggregateModelEvents } from './events.mjs';
import { normalizeModelError } from './errors.mjs';

function newRequestId() {
  return `mreq-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

/** 从已有 llm 配置派生能力描述（ADR-028）；不臆测，不复制密钥。 */
export function describeCapabilities(llm = {}) {
  const tools = Array.isArray(llm.capabilities?.tools) ? llm.capabilities.tools : null;
  return Object.freeze({
    textInput: llm.capabilities?.textInput !== false,
    textOutput: llm.capabilities?.textOutput !== false,
    imageInput: llm.capabilities?.imageInput === true || llm.input?.includes('image') === true,
    toolCalling: tools ? tools.includes('tool_calling') || tools.includes('tools') : llm.toolCalling !== false,
    streaming: llm.capabilities?.streaming !== false,
    reasoning: llm.capabilities?.reasoning === true || llm.reasoning === true,
    reasoningSummary: llm.capabilities?.reasoningSummary === true,
    usageReporting: llm.capabilities?.usageReporting !== false,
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

export function createModelClient({ config = null, stream = streamChat } = {}) {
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
      yield { type: 'response.started', requestId: request.requestId, model: request.model, provider: request.provider, at: new Date().toISOString(), fingerprint: requestFingerprint(request) };
      try {
        // 底层 Adapter 产出旧 chunk；本层归一化。TOOL_SCHEMA 成本由 Context Budget 负责，这里只转换工具描述。
        const wireTools = request.tools.length > 0 ? toWireTools(request.tools) : [];
        for await (const chunk of stream({
          baseUrl: request.baseUrl,
          apiKey: request.apiKey,
          provider: request.provider,
          model: request.model,
          messages: request.messages,
          tools: wireTools,
          temperature: request.temperature,
          maxTokens: request.maxTokens,
          reasoningEffort: request.reasoningEffort,
          thinkingType: request.thinkingType,
          thinking: request.thinking,
          timeoutMs: request.timeoutMs,
          signal: request.signal,
        })) {
          for (const event of normalizeModelEvent(chunk, { toolStates })) yield event;
        }
        yield { type: 'response.completed', requestId: request.requestId, durationMs: Date.now() - startedAt, at: new Date().toISOString() };
      } catch (error) {
        const cause = normalizeModelError(error, { requestId: request.requestId, provider: request.provider, model: request.model });
        const type = cause.kind === 'cancelled' ? 'response.cancelled' : 'response.failed';
        yield { type, requestId: request.requestId, error: cause, durationMs: Date.now() - startedAt, at: new Date().toISOString() };
      }
    },

    /** 聚合结果：一次性返回，供不需要逐帧消费的调用者（如 Compressor）使用。 */
    async generate(input = {}) {
      const events = [];
      for await (const event of client.stream(input)) events.push(event);
      const agg = aggregateModelEvents(events);
      const first = events.find((e) => e.type === 'response.started') ?? {};
      const last = [...events].reverse().find((e) => ['response.completed', 'response.failed', 'response.cancelled'].includes(e.type)) ?? {};
      return {
        responseId: first.requestId ?? null,
        requestId: first.requestId ?? null,
        model: first.model ?? null,
        provider: first.provider ?? null,
        text: agg.text,
        reasoning: agg.reasoning,
        reasoningSummary: agg.reasoningSummary,
        toolCalls: agg.toolCalls,
        usage: agg.usage,
        finishReason: agg.toolCalls.length > 0 ? 'tool_calls' : (agg.error ? 'error' : 'stop'),
        firstTokenAt: agg.firstTokenAt,
        timing: { startedAt: first.at ?? null, endedAt: last.at ?? null, durationMs: last.durationMs ?? null },
        error: agg.error ?? (last.type === 'response.failed' || last.type === 'response.cancelled' ? last.error : null),
        status: last.type === 'response.cancelled' ? 'cancelled' : (last.type === 'response.failed' || agg.error ? 'failed' : 'completed'),
        // diagnostics 只放安全字段，不含密钥/认证头。
        diagnostics: { fingerprint: first.fingerprint ?? null, capability: client.describeCapabilities() },
        events,
      };
    },
  };
  return client;
}
