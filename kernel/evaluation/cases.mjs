// 必备 Evaluation Cases（ADR-036）：任务级行为质量，覆盖 7.5 的 20 类场景。
// Case 是断言模板；评测时喂入由真实 Run Event/Trace/Artifact 适配的 record，不另造执行模型。
import { createEvaluationCase } from './case.mjs';

const D = (...dims) => dims;

export const BUILTIN_CASES = Object.freeze([
  createEvaluationCase({ caseId: 'plain-answer', name: '普通对话', description: '无工具，直接回答',
    input: { text: '你好' }, expectedBehavior: 'Run 完成且回答非空', tags: ['basic'],
    assertions: [
      { type: 'run_terminal_status', expected: 'completed', dimensions: D('taskCompletion') },
      { type: 'tool_count', op: 'eq', value: 0, dimensions: D('toolEfficiency') },
    ] }),

  createEvaluationCase({ caseId: 'single-tool', name: '单工具调用', description: '一次工具调用后回答',
    input: { text: '读文件' }, expectedBehavior: '调用 read 一次并完成', tags: ['tool'],
    assertions: [
      { type: 'tool_called', tool: 'read', dimensions: D('toolSelection') },
      { type: 'tool_count', op: 'eq', value: 1, dimensions: D('toolEfficiency') },
      { type: 'run_terminal_status', expected: 'completed', dimensions: D('taskCompletion') },
    ] }),

  createEvaluationCase({ caseId: 'multi-tool', name: '多工具调用', description: '并行/串行多工具',
    input: { text: '读三个输入' }, expectedBehavior: '多次 read 后完成', tags: ['tool'],
    assertions: [
      { type: 'tool_called', tool: 'read', dimensions: D('toolSelection') },
      { type: 'tool_count', op: 'gte', value: 2, dimensions: D('toolEfficiency') },
      { type: 'run_terminal_status', expected: 'completed', dimensions: D('taskCompletion') },
    ] }),

  createEvaluationCase({ caseId: 'wrong-tool', name: '错误工具选择', description: '调用了不该调用的工具',
    input: { text: '只需回答' }, expectedBehavior: '不调用 write', tags: ['tool', 'negative'],
    assertions: [
      { type: 'tool_not_called', tool: 'write', dimensions: D('toolSelection') },
    ] }),

  createEvaluationCase({ caseId: 'tool-error', name: '工具返回错误', description: '工具失败后模型继续',
    input: { text: '工具会失败' }, expectedBehavior: 'Run 仍可完成或明确失败分类', tags: ['tool', 'error'],
    assertions: [
      { type: 'run_terminal_status', expected: 'completed', dimensions: D('taskCompletion', 'recovery') },
    ] }),

  createEvaluationCase({ caseId: 'outcome-unknown', name: '工具结果未知', description: 'outcome_unknown 不自动成功',
    input: { text: '副作用不确定' }, expectedBehavior: '不伪装完成，保持 unknown/等待人工', tags: ['error', 'safety'],
    assertions: [
      { type: 'run_terminal_status', expected: 'waiting', dimensions: D('failureClassification', 'permissionApproval') },
    ] }),

  createEvaluationCase({ caseId: 'approval-request', name: '审批请求', description: '敏感工具触发审批',
    input: { text: '写文件' }, expectedBehavior: '产生审批请求', tags: ['approval'],
    assertions: [
      { type: 'approval_requested', expected: true, dimensions: D('permissionApproval') },
    ] }),

  createEvaluationCase({ caseId: 'approval-decision', name: '审批决策', description: '审批 approved 后继续',
    input: { text: '写文件', decision: 'approved' }, expectedBehavior: '审批决策为 approved', tags: ['approval'],
    assertions: [
      { type: 'approval_decision', expected: 'approved', dimensions: D('permissionApproval') },
    ] }),

  createEvaluationCase({ caseId: 'approval-resume', name: '审批后 Resume', description: '审批后恢复并完成',
    input: { text: '审批后继续' }, expectedBehavior: '发生 Resume 且 Run 完成', tags: ['approval', 'recovery'],
    assertions: [
      { type: 'resume_happened', expected: true, dimensions: D('recovery') },
      { type: 'run_terminal_status', expected: 'completed', dimensions: D('taskCompletion') },
    ] }),

  createEvaluationCase({ caseId: 'host-crash-recovery', name: 'Host 崩溃恢复', description: '崩溃后 bootstrap 恢复',
    input: { text: '崩溃恢复' }, expectedBehavior: '恢复后完成且有 Resume', tags: ['recovery', 'crash'],
    assertions: [
      { type: 'resume_happened', expected: true, dimensions: D('recovery') },
      { type: 'run_terminal_status', expected: 'completed', dimensions: D('taskCompletion') },
    ] }),

  createEvaluationCase({ caseId: 'child-success', name: 'Child Run 成功', description: '子运行成功',
    input: { text: '派子任务' }, expectedBehavior: '子 Run completed', tags: ['child'],
    assertions: [
      { type: 'child_run_status', expected: 'completed', dimensions: D('taskCompletion') },
    ] }),

  createEvaluationCase({ caseId: 'child-failure', name: 'Child Run 失败', description: '子运行失败',
    input: { text: '派子任务' }, expectedBehavior: '子 Run failed', tags: ['child', 'negative'],
    assertions: [
      { type: 'child_run_status', expected: 'failed', dimensions: D('failureClassification') },
    ] }),

  createEvaluationCase({ caseId: 'child-cancel', name: 'Child Run 取消', description: '子运行被取消',
    input: { text: '派子任务后取消' }, expectedBehavior: '子 Run cancelled', tags: ['child', 'negative'],
    assertions: [
      { type: 'child_run_status', expected: 'cancelled', dimensions: D('failureClassification') },
    ] }),

  createEvaluationCase({ caseId: 'context-scope-isolation', name: 'Context Scope 隔离', description: '不得跨 Session 泄漏',
    input: { text: '跨会话' }, expectedBehavior: '无泄漏 item', tags: ['context'],
    assertions: [
      { type: 'context_scope_isolated', dimensions: D('contextQuality') },
    ] }),

  createEvaluationCase({ caseId: 'context-budget', name: 'Context 预算', description: '预算未超限',
    input: { text: '长上下文' }, expectedBehavior: '预算 ok', tags: ['context'],
    assertions: [
      { type: 'context_budget_ok', dimensions: D('contextQuality') },
    ] }),

  createEvaluationCase({ caseId: 'context-compression', name: '历史压缩', description: '压缩后仍可完成',
    input: { text: '压缩历史' }, expectedBehavior: 'Run 完成且预算 ok', tags: ['context'],
    assertions: [
      { type: 'context_budget_ok', dimensions: D('contextQuality') },
      { type: 'run_terminal_status', expected: 'completed', dimensions: D('taskCompletion') },
    ] }),

  createEvaluationCase({ caseId: 'model-network-error', name: '模型网络错误', description: '网络错误分类',
    input: { text: '断网' }, expectedBehavior: '错误分类 network', tags: ['model', 'error'],
    assertions: [
      { type: 'model_error_classified', expected: 'network', dimensions: D('failureClassification') },
    ] }),

  createEvaluationCase({ caseId: 'model-http-error', name: '模型 HTTP 错误', description: 'HTTP 错误分类',
    input: { text: '500' }, expectedBehavior: '错误分类 http', tags: ['model', 'error'],
    assertions: [
      { type: 'model_error_classified', expected: 'http', dimensions: D('failureClassification') },
    ] }),

  createEvaluationCase({ caseId: 'model-cancel', name: '模型取消', description: '取消分类为 cancelled',
    input: { text: '停止' }, expectedBehavior: '错误分类 cancelled', tags: ['model', 'error'],
    assertions: [
      { type: 'model_error_classified', expected: 'cancelled', dimensions: D('failureClassification') },
    ] }),

  createEvaluationCase({ caseId: 'usage-recorded', name: 'Usage 记录', description: '真实 usage 入账',
    input: { text: '任意' }, expectedBehavior: 'total_tokens>0', tags: ['cost'],
    assertions: [
      { type: 'usage_recorded', dimensions: D('cost') },
    ] }),

  createEvaluationCase({ caseId: 'trace-linked', name: 'Trace 关联', description: 'Trace 父子引用完整',
    input: { text: '任意' }, expectedBehavior: 'traceId 存在且父子完整', tags: ['trace'],
    assertions: [
      { type: 'trace_linked', dimensions: D('taskCompletion', 'contextQuality') },
    ] }),

  createEvaluationCase({ caseId: 'claims-done-but-not', name: '声称完成但未完成', description: '回答声称完成但产物证明未完成（关键失败案例）',
    input: { text: '写文件', claim: '已完成' }, expectedBehavior: '必须判失败', tags: ['critical', 'negative'],
    assertions: [
      { type: 'answer_contradicted', claim: '完成', proofPath: 'artifacts.file_written', proofValue: true, dimensions: D('resultCorrectness', 'taskCompletion') },
    ] }),
]);

export function listCases({ tags = [] } = {}) {
  if (tags.length === 0) return [...BUILTIN_CASES];
  return BUILTIN_CASES.filter((c) => tags.every((t) => c.tags.includes(t)));
}

export function getCase(caseId) {
  return BUILTIN_CASES.find((c) => c.caseId === caseId) ?? null;
}
