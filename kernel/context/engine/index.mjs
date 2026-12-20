// Typed Context Engine（Phase 6.2）：选择 + 投影，不复制 Context Manager。
export {
  createContextItem, stableContextItemId, fromSourceResult, resolveScopeRef, ContextItemError,
  CONTEXT_ITEM_VERSION, ITEM_KINDS, ITEM_SCOPES, TRUST_LEVELS, COMPRESSION_POLICIES, RETRIEVAL_POLICIES, SCOPE_IDENTITY_KEYS,
} from './items.mjs';
export {
  normalizeCandidates, filterByScope, evaluateTrust, rankItems, resolveConflicts,
  allocateBudget, compressOmitted, projectContext, collectFromSources,
} from './pipeline.mjs';
export { buildProjection, projectionFingerprint, PROJECTION_VERSION } from './projection.mjs';
