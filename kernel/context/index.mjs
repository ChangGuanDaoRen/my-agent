// Context Manager：统一导出（Host 内嵌能力；外部 MCP 不能直接改内核历史）。
export {
  ContextError, readContextState, contextStateFile, canonicalHistoryFile, messageIdAt, messageIndexFromId,
  pinsForBranch, setPinsForBranch, blocksForBranch, normalizeBranchId, addBranch,
  assertContextUsable, repairContextState,
} from './store.mjs';
export {
  compactBudget,
  buildContextBreakdown,
  evaluateRequestBudget,
  selectionBudgetFor,
  COMPACT_FALLBACK_TRIGGER_TOKENS,
  COMPACT_FALLBACK_TRIGGER_BYTES,
  COMPACT_FALLBACK_KEEP_BYTES,
  SMALL_CONTEXT_SKIP_WINDOW,
} from './budget.mjs';
export {
  estimateTextTokens,
  estimateCharsTokens,
  estimateMessagesTokens,
  estimateToolsTokens,
  TOKEN_SOURCE_ESTIMATE,
  TOKEN_SOURCE_USAGE,
} from './tokens.mjs';
export { flattenForSummary, summarizeMessages } from './compressor.mjs';
export {
  loadCanonicalMessages,
  projectMessages,
  summaryMessages,
  analyzeProtection,
  normalizeRange,
  selectAutoRange,
  previewCompact,
  compactNow,
  compactRange,
  restoreBlock,
  undoLast,
  pinMessage,
  unpinMessage,
  searchContext,
  inspectContext,
  blockSourceMessages,
  evaluateBlockCompression,
  prepareActiveContext,
  idOfMessage,
  indexOfMessageId,
  reconcileContextForLine,
  ensureContextBranch,
  SUMMARY_ESTIMATE_TOKENS,
} from './manager.mjs';
export {
  CONTEXT_SECTION_IDS,
  SECTION_DEFINITIONS,
  mapPromptSectionId,
  buildContextPlan,
  selectDroppableSections,
  partsFromPromptSections,
} from './sections.mjs';
export {
  TOOL_OUTPUT_CATEGORIES,
  RETENTION_POLICIES,
  extractKeyRefs,
  classifyToolOutput,
  governToolOutput,
  analyzeToolOutputs,
} from './tool-output.mjs';
export { extractMustKeepFacts, evaluateCompressionQuality } from './quality.mjs';
export {
  CONTEXT_SOURCE_KINDS,
  normalizeContextSource,
  createContextSourceRegistry,
  createProjectDocsSource,
  loadConfiguredContextSources,
} from './sources.mjs';
