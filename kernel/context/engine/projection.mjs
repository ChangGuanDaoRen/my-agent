// Context Projection（ADR-031）：一次模型请求实际采用的上下文选择，只读派生数据，不是事实存储。
// fingerprint 对「有序 itemRefs + 关键配置 + 版本」做稳定哈希；不依赖对象遍历顺序/随机值。
import crypto from 'node:crypto';

export const PROJECTION_VERSION = 1;

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

/**
 * 稳定 fingerprint：相同输入顺序与配置产生相同值。
 * 反映真实模型输入相关的：作用范围身份、策略、item 顺序、内容哈希、配置与版本。
 * 不同 Session/Task/Run/Step 身份即使内容相同，fingerprint 也不同。
 */
export function projectionFingerprint({
  selected = [], itemRefs = [], config = {}, promptFingerprint = null, toolFingerprint = null,
  access = null,
} = {}) {
  const basis = {
    version: PROJECTION_VERSION,
    promptFingerprint: promptFingerprint ?? null,
    toolFingerprint: toolFingerprint ?? null,
    // 作用范围身份进入 fingerprint：同内容不同 Session/Task/Run/Step 必须不同。
    access: access ? {
      agentId: access.agentId ?? null, sessionId: access.sessionId ?? null,
      taskId: access.taskId ?? null, runId: access.runId ?? null, stepId: access.stepId ?? null,
    } : null,
    config: {
      contextWindow: config.contextWindow ?? null,
      maxTokens: config.maxTokens ?? null,
      model: config.model ?? null,
      provider: config.provider ?? null,
    },
    // itemRefs 保序；每项带 scope 身份、策略与内容哈希，任一变化 fingerprint 即变。
    items: itemRefs.map((ref, index) => ({
      index,
      contextItemId: ref.contextItemId ?? null,
      kind: ref.kind ?? null,
      scope: ref.scope ?? null,
      scopeRef: ref.scopeRef ?? null,
      trustLevel: ref.trustLevel ?? null,
      contentHash: ref.contentHash ?? null,
    })),
    selectedCount: selected.length,
  };
  return crypto.createHash('sha256').update(stableStringify(basis)).digest('hex').slice(0, 32);
}

export function sha256Short(text) {
  const value = text !== null && typeof text === 'object' ? stableStringify(text) : String(text ?? '');
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);
}

/** 构建一个完整 Projection 对象。 */
export function buildProjection({
  projectionId,
  runId = null, stepId = null, modelGenerationId = null, requestId = null,
  selected = [], omitted = [], sourceRefs = [], budgetBreakdown = {},
  estimatedTokens = 0, config = {}, promptFingerprint = null, toolFingerprint = null, now = null,
  access = null,
} = {}) {
  const itemRefs = selected.map((item) => ({
    contextItemId: item.contextItemId,
    kind: item.kind,
    scope: item.scope,
    scopeRef: item.scopeRef ?? null,
    trustLevel: item.trustLevel,
    contentHash: sha256Short(item.content ?? item.contentRef ?? ''),
    tokenCost: item.tokenCost,
    selectedReason: item.selectedReason ?? null,
  }));
  const omittedItems = omitted.map((item) => ({
    contextItemId: item.contextItemId,
    kind: item.kind,
    scope: item.scope,
    trustLevel: item.trustLevel,
    tokenCost: item.tokenCost,
    omittedReason: item.omittedReason ?? 'unspecified',
  }));
  const fingerprint = projectionFingerprint({ selected, itemRefs, config, promptFingerprint, toolFingerprint, access });
  return Object.freeze({
    schemaVersion: PROJECTION_VERSION,
    projectionId: projectionId ?? `cp-${fingerprint.slice(0, 16)}`,
    version: PROJECTION_VERSION,
    createdAt: now ?? new Date().toISOString(),
    runId, stepId, modelGenerationId, requestId,
    fingerprint,
    itemRefs,
    sourceRefs: [...sourceRefs],
    selectedItems: itemRefs,
    omittedItems,
    selectedReason: selected.map((s) => s.selectedReason ?? null),
    omittedReason: omitted.map((o) => o.omittedReason ?? 'unspecified'),
    estimatedTokens,
    budgetBreakdown: { ...budgetBreakdown },
    promptFingerprint: promptFingerprint ?? null,
    toolFingerprint: toolFingerprint ?? null,
  });
}
