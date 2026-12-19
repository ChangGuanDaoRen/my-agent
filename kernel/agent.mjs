// 兼容入口：真实主执行路径已移交给 kernel/runtime/run-coordinator.mjs。
// runTurn() 保留旧调用合同（返回最终回答字符串），供 main / elevated-worker / 测试继续使用；
// 领域对象、Agent Loop、Action Executor、RunContext 与 Legacy Event Adapter 均在 kernel/runtime/。
import { runCoordinator, executeRun } from './runtime/run-coordinator.mjs';

export { createRuntime } from './mcp/manager.mjs';
export { isParallelReadOnly, isPlanAllowed, isToolAllowedForMember } from './mcp/policy.mjs';
export { renderMcpInstructions } from './prompt/composer.mjs';
export { compactBudget, flattenForSummary } from './context/index.mjs';
export { normalizeArgs, callFingerprint, parseArgs, scrubToolInput, messagesForWire } from './runtime/message-utils.mjs';
export { governToolResultText, persistToolImages, buildToolMessageContent } from './runtime/tool-result.mjs';
export { fileTextNote, withVision } from './runtime/attachments.mjs';
export { recoverToolJournals } from './runtime/tool-recovery.mjs';
export { runCoordinator, executeRun, DEFAULT_MAX_STEPS, TOOL_REPEAT_LIMIT, TOOL_CONSECUTIVE_LIMIT } from './runtime/run-coordinator.mjs';

/**
 * 兼容 runTurn：返回最终回答字符串（失败/取消时抛出原错误，与原主循环一致）。
 * 需要 Run/Step/Action/Observation 详细对象的调用方使用 runCoordinator()/executeRun()。
 */
export async function runTurn(options = {}) {
  const result = await runCoordinator(options);
  return result.answer;
}
