// Agent Loop：一次模型生成（Model Generation Step）的决策层。
// 只发起一次模型请求、消费流式响应并形成结构化 Action Requests / 最终消息。
// 不执行工具、不写 Tool Journal、不做权限授权、不创建下一步 / 不推进 Run 生命周期。
import { DomainError } from '../domain/errors.mjs';
import { isDomainId, assertDomainId } from '../domain/ids.mjs';
import { createModelClient } from '../model-client/index.mjs';
import { messagesForWire, parseArgs, persistedToolCalls, withReasoning } from './message-utils.mjs';

function fail(code, message, details) { throw new DomainError(code, message, details); }

function assertId(value, type, field) {
  if (!isDomainId(type, value)) fail('DOMAIN_INVALID_ID', `AgentLoop.${field} 不是合法 ${type} ID：${String(value)}`, { field });
  return value;
}

/**
 * 执行一次模型生成。
 * 输入显式提供：run、model_generation Step、messages、tools、llm(Model)、signal、emit。
 * 输出：{ assistantMessage, text, reasoning, reasoningSummary, actionRequests, usage, finishReason, firstTokenAt }
 */
export async function runModelGeneration({
  run,
  step,
  messages,
  tools = [],
  llm,
  signal,
  emit,
  turnId = null,
  stepNumber = null,
  startedAt = Date.now(),
} = {}) {
  const runId = assertId(run?.runId, 'run', 'runId');
  const stepId = assertDomainId('step', step?.stepId);
  if (step?.kind !== 'model_generation') {
    fail('DOMAIN_FIELD_VALUE', `AgentLoop 只接受 model_generation Step：${String(step?.kind)}`, { field: 'step.kind' });
  }
  if (step?.runId !== runId) fail('DOMAIN_FIELD_VALUE', 'AgentLoop.step.runId 必须等于 run.runId', { field: 'step.runId' });
  if (!Array.isArray(messages)) fail('DOMAIN_FIELD_TYPE', 'AgentLoop.messages 必须是数组', { field: 'messages' });
  if (!Array.isArray(tools)) fail('DOMAIN_FIELD_TYPE', 'AgentLoop.tools 必须是数组', { field: 'tools' });
  if (!llm || typeof llm !== 'object') fail('DOMAIN_REQUIRED_FIELD', 'AgentLoop.llm 必填', { field: 'llm' });
  const send = typeof emit === 'function' ? emit : () => {};

  const calls = new Map();
  let text = '';
  let reasoning = '';
  let reasoningSummary = '';
  let lastUsage = null;
  let firstTokenAt = null;
  let modelRequestId = null;
  let terminalEvent = null;
  const eventBase = {
    turnId,
    runId,
    stepId,
    ...(stepNumber !== null ? { step: stepNumber } : {}),
  };

  // Model Client 是统一模型入口；底层仍走 llm.mjs Adapter（streamChat 兼容入口）。
  // messagesForWire 作为 transformMessages 注入，兼容处理旧 assistant 历史，不被 Model Client 绕过。
  const client = createModelClient({
    config: llm,
    transformMessages: (wire, model) => messagesForWire(wire, model),
  });

  for await (const event of client.stream({
    messages,
    tools,
    temperature: llm.temperature ?? 0,
    maxTokens: llm.maxTokens,
    reasoningEffort: llm.reasoningEffort,
    thinkingType: llm.thinkingType,
    thinking: llm.thinking,
    timeoutMs: llm.timeoutMs,
    signal,
  })) {
    if (event.type === 'response.started') { modelRequestId = event.requestId ?? null; continue; }
    if (event.type === 'response.failed' || event.type === 'response.cancelled') { terminalEvent = event; continue; }
    if (event.type === 'response.completed') continue;
    if (event.type === 'usage.updated') { lastUsage = event.usage; continue; }
    if (event.type === 'reasoning.delta' || event.type === 'text.delta') {
      if (!firstTokenAt) {
        firstTokenAt = Date.now();
        send({ type: 'status', phase: 'first_token', ms: firstTokenAt - startedAt, ...eventBase });
      }
    }
    if (event.type === 'reasoning.delta') {
      reasoning += event.text;
      send({ type: 'thinking', text: event.text, ...eventBase });
      continue;
    }
    if (event.type === 'reasoning_summary.delta') {
      reasoningSummary += event.text;
      send({ type: 'thinking_summary', text: event.text, ...eventBase });
      continue;
    }
    if (event.type === 'text.delta') {
      text += event.text;
      send({ type: 'text', text, ...eventBase });
      continue;
    }
    if (event.type === 'tool_call.started' || event.type === 'tool_call.delta') {
      const key = event.index ?? 0;
      const current = calls.get(key) ?? { id: '', name: '', args: '', announcedId: '' };
      if (event.id) current.id = event.id;
      if (event.name) current.name = event.name;
      current.args += event.argsDelta ?? '';
      // 模型还在吐参数阶段就先告诉旧面板「准备参数」，真实工具执行仍必须等 Agent Loop 返回 Action Request。
      if (!current.announcedId && (current.id || current.name)) {
        current.announcedId = current.id || `call_${stepNumber ?? 0}_${key}`;
        send({
          type: 'tool_pending',
          providerCallId: current.announcedId,
          tool: current.name || '',
          step: stepNumber,
          at: Date.now(),
          ...eventBase,
        });
      }
      calls.set(key, current);
      continue;
    }
    if (event.type === 'tool_call.completed') {
      const key = event.index ?? 0;
      const current = calls.get(key) ?? { id: '', name: '', args: '', announcedId: '' };
      if (event.id) current.id = event.id;
      if (event.name) current.name = event.name;
      // completed 携带累积后的完整参数，以它为准（started/delta 的拼接作兜底）。
      if (typeof event.args === 'string') current.args = event.args;
      calls.set(key, current);
    }
  }

  // 终止事件必须转成 Coordinator 可识别的失败/取消，不能当成正常空回答。
  if (terminalEvent) {
    if (terminalEvent.type === 'response.cancelled') {
      throw Object.assign(new Error('ABORTED'), { name: 'AbortError' });
    }
    const err = terminalEvent.error ?? {};
    const message = String(err.message ?? '模型生成失败');
    const failure = new Error(message);
    failure.kind = err.kind ?? 'unknown';
    failure.modelRequestId = modelRequestId;
    throw failure;
  }

  const assistantCalls = [];
  for (const [index, call] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
    assistantCalls.push({
      id: call.announcedId || call.id || `call_${stepNumber ?? 0}_${index}`,
      type: 'function',
      function: { name: call.name, arguments: call.args || '{}' },
    });
  }

  const actionRequests = assistantCalls.map((call) => {
    const parsed = parseArgs(call.function.arguments);
    return {
      providerCallId: call.id,
      tool: call.function.name,
      argumentsText: call.function.arguments,
      args: parsed.ok ? parsed.value : undefined,
      argsError: parsed.ok ? null : parsed.error,
    };
  });

  const assistantMessage = actionRequests.length > 0
    ? withReasoning({
      role: 'assistant',
      content: text === '' ? null : text,
      tool_calls: persistedToolCalls(assistantCalls),
    }, reasoning, llm)
    : withReasoning({ role: 'assistant', content: text }, reasoning, llm);

  return {
    assistantMessage,
    text,
    reasoning,
    reasoningSummary,
    actionRequests,
    usage: lastUsage,
    finishReason: actionRequests.length > 0 ? 'tool_calls' : 'stop',
    firstTokenAt,
    modelRequestId,
  };
}

// 可读别名：Agent Loop 单次生成入口。
export const runAgentLoop = runModelGeneration;
