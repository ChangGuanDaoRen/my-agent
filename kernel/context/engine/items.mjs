// Typed Context Item 合同（ADR-029/030）。
// 每个进入模型选择的上下文片段都必须先归一化为带 kind/scope/trust/成本/策略的确定性对象。
// 不复制 Canonical History；Item 只是「候选上下文」的描述，原始内容留在既有存储或 contentRef。
import crypto from 'node:crypto';
import { estimateTextTokens } from '../tokens.mjs';

export const CONTEXT_ITEM_VERSION = 1;

export const ITEM_KINDS = Object.freeze(['identity', 'session', 'task', 'working', 'historical', 'retrieved', 'runtime']);
export const ITEM_SCOPES = Object.freeze(['agent', 'session', 'task', 'run', 'step']);
export const TRUST_LEVELS = Object.freeze(['trusted', 'verified', 'unverified', 'external']);
export const COMPRESSION_POLICIES = Object.freeze(['retain', 'summarizable', 'droppable']);
export const RETRIEVAL_POLICIES = Object.freeze(['always', 'on-demand', 'never']);

// 每个 scope 必须有可核实的身份绑定（fail-closed）。缺绑定 ≠ 全局可见。
export const SCOPE_IDENTITY_KEYS = Object.freeze({
  agent: ['agentId'],
  session: ['sessionId'],
  task: ['taskId'],
  run: ['runId'],
  step: ['runId', 'stepId'],
});

// 各 kind 的默认信任与生命周期（ADR-029）：默认信任保守，外部来源不会自动升级。
const KIND_DEFAULTS = Object.freeze({
  identity: { trustLevel: 'trusted', scope: 'agent', compressionPolicy: 'retain', retrievalPolicy: 'always' },
  session: { trustLevel: 'trusted', scope: 'session', compressionPolicy: 'summarizable', retrievalPolicy: 'always' },
  task: { trustLevel: 'verified', scope: 'task', compressionPolicy: 'summarizable', retrievalPolicy: 'on-demand' },
  working: { trustLevel: 'verified', scope: 'run', compressionPolicy: 'retain', retrievalPolicy: 'on-demand' },
  historical: { trustLevel: 'verified', scope: 'session', compressionPolicy: 'summarizable', retrievalPolicy: 'on-demand' },
  retrieved: { trustLevel: 'external', scope: 'session', compressionPolicy: 'droppable', retrievalPolicy: 'on-demand' },
  runtime: { trustLevel: 'trusted', scope: 'step', compressionPolicy: 'retain', retrievalPolicy: 'never' },
});

export class ContextItemError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ContextItemError';
    this.code = code;
    if (details) this.details = details;
  }
}

function str(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

/**
 * 稳定 ID：scope + 身份绑定 + source + kind + 内容哈希。
 * 同一来源对象在不同 Session/Task/Run/Step 下必须得到不同 ID（身份进入哈希）。
 * 显式 stableKey 也必须与 scope 身份拼接，避免跨 scope 复用同一 key。
 */
export function stableContextItemId({ stableKey, source, kind, scope, scopeRef = {}, content, contentRef }) {
  const identity = SCOPE_IDENTITY_KEYS[scope] ?? [];
  const bound = {};
  for (const key of identity) bound[key] = str(scopeRef?.[key]);
  const tail = JSON.stringify({
    source: str(source), kind: str(kind),
    content: typeof content === 'string' ? content : null,
    contentRef: str(contentRef),
  });
  const basis = `${str(scope)}|${JSON.stringify(bound)}|${str(stableKey)}|${tail}`;
  return `ci-${crypto.createHash('sha256').update(basis).digest('hex').slice(0, 24)}`;
}

/** 从 scopeRef 或 metadata 抽取并校验某 scope 的身份绑定；缺失返回 null（fail-closed）。 */
export function resolveScopeRef(scope, { scopeRef = {}, metadata = {} } = {}) {
  const keys = SCOPE_IDENTITY_KEYS[scope] ?? [];
  const out = {};
  for (const key of keys) {
    const value = str(scopeRef[key]) || str(metadata[key]);
    if (value === '') return null; // 缺绑定 → 拒绝，不 fail-open
    out[key] = value;
  }
  return out;
}

/**
 * 归一化并校验一个 Context Item。
 * 不合法字段抛 ContextItemError；未知枚举不静默回退成「支持」。
 */
export function createContextItem(input = {}) {
  if (!input || typeof input !== 'object') throw new ContextItemError('CONTEXT_ITEM_TYPE', 'Context Item 必须是对象');
  const kind = str(input.kind);
  if (!ITEM_KINDS.includes(kind)) throw new ContextItemError('CONTEXT_ITEM_BAD_KIND', `非法 kind：${kind}`, { kind });
  const defaults = KIND_DEFAULTS[kind];
  const scope = str(input.scope, defaults.scope);
  if (!ITEM_SCOPES.includes(scope)) throw new ContextItemError('CONTEXT_ITEM_BAD_SCOPE', `非法 scope：${scope}`, { scope });
  const trustLevel = str(input.trustLevel, defaults.trustLevel);
  if (!TRUST_LEVELS.includes(trustLevel)) throw new ContextItemError('CONTEXT_ITEM_BAD_TRUST', `非法 trustLevel：${trustLevel}`, { trustLevel });
  const compressionPolicy = str(input.compressionPolicy, defaults.compressionPolicy);
  if (!COMPRESSION_POLICIES.includes(compressionPolicy)) throw new ContextItemError('CONTEXT_ITEM_BAD_COMPRESSION', `非法 compressionPolicy：${compressionPolicy}`, { compressionPolicy });
  const retrievalPolicy = str(input.retrievalPolicy, defaults.retrievalPolicy);
  if (!RETRIEVAL_POLICIES.includes(retrievalPolicy)) throw new ContextItemError('CONTEXT_ITEM_BAD_RETRIEVAL', `非法 retrievalPolicy：${retrievalPolicy}`, { retrievalPolicy });

  // content 支持字符串与结构化内容（图片 parts / 附件 / 工具结果数组），不强转文本。
  const isStructured = input.content !== null && typeof input.content === 'object';
  const hasContent = typeof input.content === 'string' || isStructured;
  const hasRef = typeof input.contentRef === 'string' && input.contentRef !== '';
  if (!hasContent && !hasRef) throw new ContextItemError('CONTEXT_ITEM_NO_CONTENT', 'Context Item 必须有 content 或 contentRef', { kind });

  const metadata = input.metadata && typeof input.metadata === 'object' ? { ...input.metadata } : {};
  // fail-closed：每个 scope 必须有可核实的身份绑定，缺绑定直接拒绝。
  const boundRef = resolveScopeRef(scope, { scopeRef: input.scopeRef ?? {}, metadata });
  if (!boundRef) {
    throw new ContextItemError('CONTEXT_ITEM_SCOPE_UNBOUND', `scope=${scope} 缺少身份绑定：${(SCOPE_IDENTITY_KEYS[scope] ?? []).join('、')}`, { scope, kind });
  }

  const now = str(input.createdAt) || new Date().toISOString();
  const content = hasContent ? input.content : null;
  const costBasis = typeof content === 'string' ? content : (isStructured ? JSON.stringify(content) : '');
  const tokenCost = Number.isFinite(Number(input.tokenCost))
    ? Math.max(0, Number(input.tokenCost))
    : estimateTextTokens(costBasis);

  const item = {
    schemaVersion: CONTEXT_ITEM_VERSION,
    contextItemId: stableContextItemId({
      stableKey: input.stableKey, source: input.source, kind, scope, scopeRef: boundRef,
      content: typeof content === 'string' ? content : null,
      contentRef: hasRef ? input.contentRef : (isStructured ? costBasis : null),
    }),
    kind,
    source: str(input.source, kind),
    scope,
    scopeRef: boundRef,
    trustLevel,
    priority: Number.isFinite(Number(input.priority)) ? Number(input.priority) : 50,
    createdAt: now,
    updatedAt: str(input.updatedAt) || now,
    ...(hasContent ? { content } : {}),
    ...(hasRef ? { contentRef: input.contentRef } : {}),
    tokenCost,
    compressionPolicy,
    retrievalPolicy,
    metadata,
  };
  return Object.freeze(item);
}

/**
 * 把 Source Registry retrieve() 结果适配成 retrieved Context Item。
 * invocation 必须显式给出当前作用域身份（sessionId/taskId/runId/stepId/agentId）；
 * 外部检索结果永远是 external/reference，不继承来源信任，不扩大可见范围。
 */
export function fromSourceResult(result = {}, source = {}, invocation = {}) {
  const scope = source.scope === 'agent' || source.scope === 'task' || source.scope === 'run' || source.scope === 'step'
    ? source.scope : 'session';
  const scopeRef = {};
  for (const key of SCOPE_IDENTITY_KEYS[scope]) {
    if (str(invocation[key]) !== '') scopeRef[key] = str(invocation[key]);
  }
  return createContextItem({
    kind: 'retrieved',
    source: source.id ?? result.sourceId ?? 'source',
    stableKey: result.ref || result.title || undefined,
    scope,
    scopeRef,
    // 外部检索结果永远是 external / unverified，不继承 source 的 trustLevel 作为可信指令。
    trustLevel: 'external',
    priority: Number.isFinite(Number(source.priority)) ? Number(source.priority) : 40,
    content: result.text ?? '',
    ...(result.ref ? { contentRef: result.ref } : {}),
    compressionPolicy: 'droppable',
    retrievalPolicy: 'on-demand',
    metadata: { title: result.title ?? '', score: result.score ?? 0, sourceId: result.sourceId ?? source.id ?? '' },
  });
}
