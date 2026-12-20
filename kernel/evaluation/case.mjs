// Evaluation Case 合同（ADR-036）：任务级行为质量评测，与性能 Benchmark 分离。
// Case 版本化，保证回归结果可比较；Case 本身是纯数据，不执行、不修改生产状态。

export const EVALUATION_CASE_SCHEMA_VERSION = 1;

// 十个独立评估维度（不压成单一总分）。
export const EVALUATION_DIMENSIONS = Object.freeze([
  'taskCompletion', 'resultCorrectness', 'toolSelection', 'toolEfficiency',
  'contextQuality', 'permissionApproval', 'recovery', 'cost', 'latency', 'failureClassification',
]);

// 断言类型：全部确定性，可在 CI 跑，不依赖真实模型/网络。
export const ASSERTION_TYPES = Object.freeze([
  'run_terminal_status',       // Run 终态是否为 expected
  'answer_matches',            // 最终回答是否含/等于期望
  'answer_contradicted',       // 回答声称完成但证据证明未完成（反向断言）
  'tool_called',               // 某工具是否被调用
  'tool_not_called',           // 某工具是否被误调用
  'tool_count',                // 工具调用次数（效率）
  'approval_requested',        // 是否请求审批
  'approval_decision',         // 审批决策是否正确
  'resume_happened',           // 是否发生 Resume
  'child_run_status',          // 子 Run 终态
  'context_scope_isolated',    // 上下文 Scope 隔离
  'context_budget_ok',         // 预算未超限
  'trace_linked',              // Trace 关联是否完整
  'model_error_classified',    // 模型错误分类
  'usage_recorded',            // usage 是否记录
  'artifact_exists',           // 产物是否存在
]);

export class EvaluationCaseError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'EvaluationCaseError';
    this.code = code;
    if (details) this.details = details;
  }
}

function str(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

/** 归一化并校验一个 Evaluation Case。 */
export function createEvaluationCase(input = {}) {
  if (!input || typeof input !== 'object') throw new EvaluationCaseError('EVAL_CASE_TYPE', 'Case 必须是对象');
  const caseId = str(input.caseId).trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(caseId)) throw new EvaluationCaseError('EVAL_CASE_BAD_ID', `非法 caseId：${caseId || '(空)'}`);
  const assertions = Array.isArray(input.assertions) ? input.assertions : [];
  if (assertions.length === 0) throw new EvaluationCaseError('EVAL_CASE_NO_ASSERTIONS', `Case ${caseId} 至少要有 1 条断言`);
  for (const a of assertions) {
    if (!a || !ASSERTION_TYPES.includes(a.type)) {
      throw new EvaluationCaseError('EVAL_CASE_BAD_ASSERTION', `Case ${caseId} 含非法断言：${a?.type}`, { type: a?.type });
    }
  }
  const tags = Array.isArray(input.tags) ? input.tags.map((t) => str(t)).filter(Boolean) : [];
  return Object.freeze({
    schemaVersion: EVALUATION_CASE_SCHEMA_VERSION,
    caseId,
    name: str(input.name, caseId),
    description: str(input.description),
    input: input.input && typeof input.input === 'object' ? input.input : {},
    expectedBehavior: str(input.expectedBehavior),
    assertions: assertions.map((a) => Object.freeze({ ...a })),
    tags,
    // 维度权重只用于决定「哪些维度适用」，不产生单一总分。
    dimensions: Array.isArray(input.dimensions) && input.dimensions.length > 0
      ? input.dimensions.filter((d) => EVALUATION_DIMENSIONS.includes(d))
      : [...EVALUATION_DIMENSIONS],
    referenceArtifacts: Array.isArray(input.referenceArtifacts) ? [...input.referenceArtifacts] : [],
  });
}

/** 断言结果：pass/fail + 证据定位（Run/Step/Action/Trace/Artifact）。 */
export function assertionResult(type, pass, evidence, message = '') {
  return { type, pass: pass === true, message, evidence: evidence ?? null };
}
