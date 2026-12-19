// Agent Loop / Action Executor 共用的模型消息与参数工具。
// 只负责消息格式、参数解析、脱敏与指纹；不读写存储、不执行工具。
import crypto from 'node:crypto';
import { redactSensitiveText } from '../execution-context.mjs';

const VOLATILE_KEY = /^(time|timestamp|ts|date|datetime|now|at|updatedat|createdat|nonce|random|requestid|traceid|sessionid)$/i;
const ISO_TIME = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g;
export const SENSITIVE_ARG_KEY = /(?:password|passwd|pwd|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key|access[-_]?key)/i;

/** 参数归一化：去掉时间戳、随机数这类每轮都变的字段，避免重复检测被绕过。 */
export function normalizeArgs(value, depth = 0) {
  if (depth > 4) return '…';
  if (Array.isArray(value)) return value.map((item) => normalizeArgs(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = VOLATILE_KEY.test(key) ? '<var>' : normalizeArgs(value[key], depth + 1);
    }
    return out;
  }
  if (typeof value === 'string') return value.replace(ISO_TIME, '<time>');
  return value;
}

export function callFingerprint(name, rawArgs) {
  const parsed = parseArgs(rawArgs);
  const normalized = parsed.ok ? JSON.stringify(normalizeArgs(parsed.value)) : `INVALID:${String(rawArgs ?? '')}`;
  return `${name}::${crypto.createHash('sha1').update(normalized).digest('hex')}`;
}

/** 解析工具参数；非法 JSON/非对象返回 argsError，不静默变成空对象执行。 */
export function parseArgs(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: true, value: {} };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      error: `TOOL_ARGS_INVALID:参数不是合法 JSON（${String(error?.message ?? error)}）；按工具签名重新给出一个对象参数`,
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: `TOOL_ARGS_INVALID:参数必须是对象，收到的是 ${Array.isArray(parsed) ? 'array' : typeof parsed}`,
    };
  }
  return { ok: true, value: parsed };
}

/** 给 assistant 消息补 reasoning_content（只在 provider 需要时）。 */
export function withReasoning(message, reasoning, llm) {
  if (!llm?.reasoningContent) return message;
  if (!Array.isArray(message.tool_calls) && message.content === null) return message;
  return { ...message, reasoning_content: reasoning ?? '' };
}

export function messagesForWire(messages, llm) {
  return messages.map((message) => {
    if (!message || typeof message !== 'object') return message;
    const hasInternal = Object.keys(message).some((key) => key.startsWith('_'));
    const dropReasoning = !llm?.reasoningContent && 'reasoning_content' in message;
    if (!hasInternal && !dropReasoning) return message;
    const clean = {};
    for (const [key, value] of Object.entries(message)) {
      if (key.startsWith('_')) continue;
      if (key === 'reasoning_content' && dropReasoning) continue;
      clean[key] = value;
    }
    return clean;
  });
}

/** 工具调用日志/面板参数里的敏感字段名：只改事件/历史副本，不动真正传给工具的 args。 */
export function scrubToolInput(value, depth = 0) {
  if (depth > 6) return '…';
  if (Array.isArray(value)) return value.map((item) => scrubToolInput(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key] = SENSITIVE_ARG_KEY.test(key) ? '[redacted]' : scrubToolInput(inner, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string') return redactSensitiveText(value);
  return value;
}

/** 写入模型历史/日志前对 tool_calls 参数做敏感字段脱敏（真正执行仍用未脱敏 args）。 */
export function persistedToolCalls(calls = []) {
  return (Array.isArray(calls) ? calls : []).map((call) => {
    const raw = String(call?.function?.arguments ?? '');
    let safe = raw;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) safe = JSON.stringify(scrubToolInput(parsed));
      else safe = redactSensitiveText(raw);
    } catch { safe = redactSensitiveText(raw); }
    return { ...call, function: { ...call.function, arguments: safe } };
  });
}
