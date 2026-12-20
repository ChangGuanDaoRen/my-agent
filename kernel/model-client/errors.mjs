// 统一模型错误分类（ADR-026/027）。保留安全诊断信息，不暴露密钥/凭据。
export const MODEL_ERROR_KINDS = Object.freeze([
  'network', 'http', 'auth', 'protocol', 'malformed', 'timeout', 'cancelled', 'provider', 'unknown',
]);

// 允许出现在错误对象里的字段白名单；其它字段（含上游 Response/headers/任意对象）一律丢弃。
const SAFE_FIELDS = ['kind', 'message', 'requestId', 'provider', 'model', 'cause', 'status'];

function safeString(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/** 按白名单重建错误对象；不信任上游任意对象，不透传 headers/credentials。 */
export function sanitizeModelError(error = {}) {
  const out = {};
  if (MODEL_ERROR_KINDS.includes(error?.kind)) out.kind = error.kind;
  else out.kind = 'unknown';
  out.message = safeString(error?.message);
  for (const key of ['requestId', 'provider', 'model', 'cause']) {
    const value = safeString(error?.[key]);
    if (value) out[key] = value;
  }
  if (Number.isInteger(error?.status)) out.status = error.status;
  return out;
}

export function normalizeModelError(error, meta = {}) {
  // 已分类错误也要过白名单，不能无条件原样返回（防止夹带 secret/headers）。
  if (error && typeof error === 'object' && MODEL_ERROR_KINDS.includes(error.kind)) {
    return sanitizeModelError({ ...error, ...(meta.requestId && !error.requestId ? { requestId: meta.requestId } : {}) });
  }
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
  return sanitizeModelError({
    kind,
    message,
    requestId: meta.requestId,
    provider: meta.provider,
    model: meta.model,
    cause: message ? message : undefined,
  });
}
