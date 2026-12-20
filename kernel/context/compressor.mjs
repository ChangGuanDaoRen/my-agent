// Compression Engine：把一段原始消息压成摘要（调用当前模型，temperature=0）。
// 摘要失败（非取消）时返回空摘要并报告原因，由调用方保持原始上下文不变。
import { createModelClient } from '../model-client/index.mjs';
import { governToolOutput } from './tool-output.mjs';

const SUMMARY_SYSTEM_PROMPT = [
  '你在压缩一段正在进行的对话。只输出摘要，不要客套。',
  '必须保留：用户明确的要求与决定、已确认的事实（路径、读数、结论）、未完成的事、失败的原因。',
  '可以删掉：寒暄、重复、工具输出的细节、已经作废的方案。',
  '用中文，尽量短，不超过 1500 字。',
].join(String.fromCharCode(10));

/**
 * 把消息拍平成给摘要模型的文本。
 * 工具输出按 Tool Output Governance 分类裁剪（代码/表格/错误日志不随机截断，关键路径/ID 始终保留）。
 */
export function flattenForSummary(messages) {
  const parts = [];
  for (const item of messages) {
    if (!item || typeof item !== 'object') continue;
    if (item.role === 'tool') {
      const raw = String(item.content ?? '');
      const governed = governToolOutput({ text: raw, maxChars: 300 });
      parts.push(`工具结果（${governed.category}）：${governed.excerpt}`);
      continue;
    }
    const content = typeof item.content === 'string' ? item.content : '';
    const calls = Array.isArray(item.tool_calls) ? item.tool_calls.map((c) => c.function?.name).filter(Boolean) : [];
    parts.push(`${item.role}: ${content.slice(0, 1200)}${calls.length ? ` [调用 ${calls.join('、')}]` : ''}`);
  }
  return parts.join(String.fromCharCode(10));
}

/**
 * 调模型生成摘要。
 * 返回 { summary, usage }：
 *   - 成功：summary 非空，usage 是摘要请求自己的真实用量（计入本轮花费）
 *   - 失败：summary 为空串，已经通过 emit 报告 compact_error
 *   - 被取消（AbortError）：原样抛出，调用方不要当成「总结失败」继续
 */
export async function summarizeMessages(messages, llm, { signal, emit, onUsage } = {}) {
  let out = '';
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cached_tokens: 0, reasoning_tokens: 0, steps: 0, known: { cached: false, reasoning: false } };
  const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  const client = createModelClient({ config: llm });
  try {
    // 摘要模型（固定 hy4flash-free，思考档位 high）的 provider 与档位由 config 原样带入，不改变路由策略。
    // keepEvents:false —— 摘要不需要缓存全量帧；onEvent 只对 usage 帧记账。
    const result = await client.generate({
      messages: [
        { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
        { role: 'user', content: flattenForSummary(messages) },
      ],
      temperature: 0,
      maxTokens: 2000,
      reasoningEffort: llm.reasoningEffort,
      thinkingType: llm.thinkingType,
      thinking: llm.thinking,
      signal,
      keepEvents: false,
      onEvent: (event) => {
        if (event.type !== 'usage.updated' || !event.usage) return;
        const u = event.usage;
        usage.prompt_tokens += num(u.prompt_tokens);
        usage.completion_tokens += num(u.completion_tokens);
        usage.total_tokens += num(u.total_tokens);
        if (u.prompt_tokens_details?.cached_tokens !== undefined || u.cached_tokens !== undefined) {
          usage.cached_tokens += num(u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens);
          usage.known.cached = true;
        }
        if (u.completion_tokens_details?.reasoning_tokens !== undefined || u.reasoning_tokens !== undefined) {
          usage.reasoning_tokens += num(u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens);
          usage.known.reasoning = true;
        }
        usage.steps += 1;
        onUsage?.(u);
      },
    });
    if (result.status === 'cancelled') throw Object.assign(new Error('ABORTED'), { name: 'AbortError' });
    if (result.status === 'failed') {
      emit?.({ type: 'status', phase: 'compact_error', error: String(result.error?.message ?? '模型生成失败') });
      return { summary: '', usage };
    }
    out = result.text ?? '';
  } catch (error) {
    if (error?.name === 'AbortError') throw error; // 停止时不要再往下走「总结失败、保持原样」
    emit?.({ type: 'status', phase: 'compact_error', error: String(error?.message ?? error) });
    return { summary: '', usage };
  }
  return { summary: out.trim(), usage };
}
