// Phase 6.4 Evaluation：任务级行为质量评测（与性能 Benchmark 分离）。
export { createEvaluationCase, assertionResult, EVALUATION_DIMENSIONS, ASSERTION_TYPES, EVALUATION_CASE_SCHEMA_VERSION, EvaluationCaseError } from './case.mjs';
export { evaluateAssertion, evaluateCase } from './evaluator.mjs';
export { BUILTIN_CASES, listCases, getCase } from './cases.mjs';
export { appendEvaluationRun, readEvaluationResults, compareEvaluationRuns, EVAL_RESULT_FILE } from './store.mjs';
export {
  buildEvaluationRecord, loadEvaluationRecord, deriveAnswerFromHistory,
  collectArtifactRefs, defaultArtifactResolver, EVALUATION_RECORD_VERSION,
} from './record-from-run.mjs';
