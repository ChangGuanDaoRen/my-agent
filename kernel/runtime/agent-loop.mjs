// Agent Loop：一次模型生成（Model Generation Step）的决策层。
// 只发起一次模型请求、消费流式响应并形成结构化 Action Requests / 最终消息。
// 不执行工具、不写 Tool Journal、不做权限授权、不创建下一步 / 不推进 Run 生命周期。
import { DomainError } from '../domain/errors.mjs';
import { isDomainId, assertDomainId } from '../domain/ids.mjs';
import { streamChat } from '../llm.mjs';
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
  const eventBase = {
    turnId,
    runId,
    stepId,
    ...(stepNumber !== null ? { step: stepNumber } : {}),
  };

  for await (const chunk of streamChat({
    baseUrl: llm.baseUrl,
    apiKey: llm.apiKey,
    provider: llm.gatewayProvider,
    model: llm.model,
    messages: messagesForWire(messages, llm),
    tools,
    temperature: llm.temperature ?? 0,
    maxTokens: llm.maxTokens,
    reasoningEffort: llm.reasoningEffort,
    thinkingType: llm.thinkingType,
    thinking: llm.thinking,
    timeoutMs: llm.timeoutMs,
    signal,
  })) {
    if (chunk.type === 'thinking' || chunk.type === 'text') {
      if (!firstTokenAt) {
        firstTokenAt = Date.now();
        send({ type: 'status', phase: 'first_token', ms: firstTokenAt - startedAt, ...eventBase });
      }
    }
    if (chunk.type === 'thinking') {
      reasoning += chunk.text;
      send({ type: 'thinking', text: chunk.text, ...eventBase });
      continue;
    }
    if (chunk.type === 'thinking_summary') {
      reasoningSummary += chunk.text;
      send({ type: 'thinking_summary', text: chunk.text, ...eventBase });
      continue;
    }
    if (chunk.type === 'usage') {
      lastUsage = chunk.usage;
      continue;
    }
    if (chunk.type === 'text') {
      text += chunk.text;
      send({ type: 'text', text, ...eventBase });
      continue;
    }
    if (chunk.type === 'tool_call') {
      const key = chunk.index ?? 0;
      const current = calls.get(key) ?? { id: '', name: '', args: '', announcedId: '' };
      if (chunk.id) current.id = chunk.id;
      if (chunk.name) current.name = chunk.name;
      current.args += chunk.args ?? '';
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
    }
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
  };
}

// 可读别名：Agent Loop 单次生成入口。
export const runAgentLoop = runModelGeneration;
