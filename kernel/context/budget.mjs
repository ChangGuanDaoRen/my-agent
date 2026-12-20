// 上下文预算：按模型声明的 contextWindow / maxTokens 计算可用窗口、触发阈值与保留量。
// 不能只看历史消息字符数：预算要覆盖 System Prompt、Rules/Persona/Skills、MCP 工具 Schema、
// 历史消息、当前输入与输出预留。这里只做纯计算，I/O 在 store 与 manager 里。
import { estimateCharsTokens, estimateMessagesTokens, estimateToolsTokens, TOKEN_SOURCE_ESTIMATE } from './tokens.mjs';

export const COMPACT_FALLBACK_TRIGGER_TOKENS = 12000;
export const COMPACT_FALLBACK_TRIGGER_BYTES = 80 * 1024;
export const COMPACT_FALLBACK_KEEP_BYTES = 24 * 1024;
// 小上下文模型（手机上的 8K/16K 级服务）压不了：压缩请求本身就会超过 ctx，白跑一轮。
export const SMALL_CONTEXT_SKIP_WINDOW = 16384;

function clampRatio(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0 || num >= 1) return fallback;
  return num;
}

/**
 * 压缩预算：触发阈值、保留量都从模型声明来。
 *   contextWindow  模型声明的上下文（tokens）
 *   maxTokens      输出预留（tokens）
 *   compactAtTokens 绝对阈值（可选，按模型或 provider 配）
 *   compactRatio   触发比例（默认 0.75，直接作用在 contextWindow 上：到 75% 就压）
 *   keepRecentRatio 保留最近一段的比例（默认 0.15）
 * 没有 contextWindow 时退回字节、token 阈值（未声明的自定义端点）。
 */
export function compactBudget(llm = {}) {
  const context = Number(llm.contextWindow);
  const maxOut = Number(llm.maxTokens);
  const reserve = Number.isFinite(maxOut) && maxOut > 0 ? maxOut : 0;
  const usable = Number.isFinite(context) && context > 0 ? Math.max(0, Math.floor(context - reserve)) : 0;
  // 到上下文 75% 再压；输出预留仍然守，所以取「75% 上下文」与「窗口减输出预留」里更小的那个。
  const ratio = clampRatio(llm.compactRatio, 0.75);
  const keepRatio = clampRatio(llm.keepRecentRatio, 0.15);
  const absolute = Number(llm.compactAtTokens);
  const byRatio = context > 0 ? Math.floor(context * ratio) : 0;
  const triggerTokens = Number.isFinite(absolute) && absolute > 0
    ? Math.floor(absolute)
    : (context > 0 ? Math.max(1, Math.min(byRatio, usable > 0 ? usable : byRatio)) : COMPACT_FALLBACK_TRIGGER_TOKENS);
  const keepTokens = Math.max(6000, Math.floor(triggerTokens * keepRatio));
  const window = Number.isFinite(context) && context > 0 ? context : null;
  return {
    contextWindow: window,
    usable,
    outputReserve: reserve,
    triggerTokens,
    keepTokens,
    compactRatio: ratio,
    keepRecentRatio: keepRatio,
    // 没有 contextWindow 的模型仍用字节兜底：字节比 token 估得准一点
    triggerBytes: usable > 0 ? null : COMPACT_FALLBACK_TRIGGER_BYTES,
    keepBytes: usable > 0 ? null : COMPACT_FALLBACK_KEEP_BYTES,
    smallModelSkip: window !== null && window <= SMALL_CONTEXT_SKIP_WINDOW,
  };
}

/**
 * 把「发给模型的输入规模」拆成各组成部分（都为本地估算：
 * source='estimate'）。真实占用率必须用模型返回的 usage.prompt_tokens 去算，
 * 不把估算值冒充真实计数。
 */
export function buildContextBreakdown({
  llm = {},
  systemChars = 0,
  historyTokens = 0,
  inputChars = 0,
  tools = [],
  attachmentChars = 0,
} = {}) {
  const budget = compactBudget(llm);
  const sections = {
    system: { tokens: estimateCharsTokens(systemChars), source: TOKEN_SOURCE_ESTIMATE },
    history: { tokens: Math.max(0, Number(historyTokens) || 0), source: TOKEN_SOURCE_ESTIMATE },
    input: { tokens: estimateCharsTokens(inputChars), source: TOKEN_SOURCE_ESTIMATE },
    attachments: { tokens: estimateCharsTokens(attachmentChars), source: TOKEN_SOURCE_ESTIMATE },
    tools: { tokens: estimateToolsTokens(tools), source: TOKEN_SOURCE_ESTIMATE },
    outputReserve: { tokens: Number(llm.maxTokens) > 0 ? Math.floor(Number(llm.maxTokens)) : 0, source: TOKEN_SOURCE_ESTIMATE },
  };
  const estimatedInput = sections.system.tokens + sections.history.tokens + sections.input.tokens
    + sections.attachments.tokens + sections.tools.tokens;
  return {
    budget,
    sections,
    estimatedInput,
    estimatedWindowRatio: budget.contextWindow ? estimatedInput / budget.contextWindow : null,
    source: TOKEN_SOURCE_ESTIMATE,
  };
}


/** 真实请求预算（估算）：每次模型调用前对实际 messages（含附件/图片）、工具 Schema、输出预留与安全余量统一计算。 */
export function evaluateRequestBudget({ llm = {}, messages = [], tools = [], safetyRatio = 0.02 } = {}) {
  const budget = compactBudget(llm);
  const messageTokens = estimateMessagesTokens(messages);
  const toolTokens = estimateToolsTokens(tools);
  const outputReserve = Number.isFinite(Number(llm.maxTokens)) && Number(llm.maxTokens) > 0 ? Math.floor(Number(llm.maxTokens)) : 0;
  const window = budget.contextWindow;
  const safetyMargin = window ? Math.ceil(window * Math.max(0, Math.min(0.1, Number(safetyRatio) || 0))) : 0;
  const total = messageTokens + toolTokens + outputReserve + safetyMargin;
  const over = window ? total > window : false;
  return {
    ok: !over,
    window,
    messageTokens,
    toolTokens,
    outputReserve,
    safetyMargin,
    total,
    overBy: over ? total - window : 0,
    source: TOKEN_SOURCE_ESTIMATE,
    note: '本地估算（非提供方真实 token 计数）；超过窗口时必须在请求前压缩或阻止请求，不能静默发送。',
  };
}

/**
 * Context Engine 选择层预算（ADR-032/D1）：与最终门禁 evaluateRequestBudget 口径统一。
 * 上限 = min(窗口 * ratio, 最终门禁估算的剩余额度)，用同一把尺（均 TOKEN_SOURCE_ESTIMATE），
 * 选择层不得把请求推向超限；最终仍由 evaluateRequestBudget 阻断/压缩。
 */
export function selectionBudgetFor({ llm = {}, messages = [], tools = [], ratio = 0.25, fallbackTokens = 2000 } = {}) {
  const budget = compactBudget(llm);
  const window = Number(budget.contextWindow) > 0 ? Number(budget.contextWindow) : 0;
  const byRatio = window > 0 ? Math.floor(window * ratio) : fallbackTokens;
  if (!window) return { maxTokens: byRatio, basis: 'no_window_fallback', window: null, remaining: null, finalGate: null };
  const finalGate = evaluateRequestBudget({ llm, messages, tools });
  const remaining = Math.max(0, window - Number(finalGate.total ?? 0));
  return {
    maxTokens: Math.min(byRatio, remaining),
    basis: remaining < byRatio ? 'remaining' : 'window_ratio',
    window, remaining, finalGate,
  };
}
