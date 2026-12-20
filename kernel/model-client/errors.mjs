// 统一模型错误分类（ADR-026/027）。保留 cause 与诊断，不暴露密钥。
export const MODEL_ERROR_KINDS = Object.freeze([
  'network', 'http', 'auth', 'protocol', 'malformed', 'timeout', 'cancelled', 'provider', 'unknown',
]);

export function normalizeModelError(error, meta = {}) {
  if (error && typeof error === 'object' && MODEL_ERROR_KINDS.includes(error.kind)) return error;
  const name = String(error?.name ?? '');
  const message = String(error?.message ?? error ?? '');
  let kind = 'unknown';
  if (name === 'AbortError') kind = 'cancelled';
  else if (message.startsWith('LLM_TIMEOUT:')) kind = 'timeout';
  else if (message.startsWith('LLM_NETWORK:')) kind = 'network';
  else if (message.startsWith('LLM_UNAUTHORIZED:')) kind = 'auth';
  else if (/^LLM_HTTP_401\b/.test(message)) kind = 'auth';
  else if (/^LLM_HTTP_5\d\d\b/.test(message)) kind = 'http';
  else if (/^LLM_HTTP_\d{3}\b/.test(message)) kind = 'http';
  else if (message.startsWith('LLM_ERROR:')) kind = 'provider';
  else if (message.startsWith('LLM_NO_BASE_URL') || message.startsWith('LLM_HTTP_')) kind = 'protocol';
  else if (/json|parse|unexpected token/i.test(message)) kind = 'malformed';
  const result = {
    kind,
    message,
    ...(meta.requestId ? { requestId: meta.requestId } : {}),
    ...(meta.provider ? { provider: meta.provider } : {}),
    ...(meta.model ? { model: meta.model } : {}),
  };
  // cause 只保留可诊断字符串，不持有可能带 authorization 头的 Response 对象。
  if (error && error !== result && message) result.cause = message;
  return result;
}
