// Token 计量：本地估算，不是 tokenizer 的真实计数。
// 真实读数只来自模型返回的 usage（prompt_tokens / completion_tokens 等）。
// 估算规则沿用旧实现：JSON 序列化后的字符数除以 2.5（中文约 2 字/token、英文约 4 字符/token 的折中）。
// 所有对外结构都带 source 字段，明确区分 'usage'（模型真实返回）与 'estimate'（本地估算）。
export const TOKEN_SOURCE_USAGE = 'usage';
export const TOKEN_SOURCE_ESTIMATE = 'estimate';

/** 估算一段文本的 token 数（本地估算）。 */
export function estimateTextTokens(text) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  if (value === '') return 0;
  return Math.ceil(value.length / 2.5);
}

/** 估算一组消息（OpenAI 形状）的 token 数（本地估算）。 */
export function estimateMessagesTokens(messages) {
  try {
    const list = Array.isArray(messages) ? messages : [messages];
    return Math.ceil(JSON.stringify(list).length / 2.5);
  } catch {
    return 0;
  }
}

/** 按字符数估算 token 数（本地估算，不构造字符串）。 */
export function estimateCharsTokens(chars) {
  const n = Number(chars);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.ceil(n / 2.5);
}

/** 估算工具 Schema 定义（发给上游的 tools 数组）的 token 数（本地估算）。 */
export function estimateToolsTokens(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  try {
    return Math.ceil(JSON.stringify(tools).length / 2.5);
  } catch {
    return 0;
  }
}

export function tokenCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
