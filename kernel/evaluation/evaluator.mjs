// Rule-based Evaluator（ADR-036）：确定性规则评测，CI 必跑，不依赖网络/真实模型。
// 输入是「执行记录快照」record（由真实 Run Event/Trace/Artifact 只读适配而来），
// 逐维度独立结论 + 证据，不压成单一总分，不修改任何生产状态。
import { EVALUATION_DIMENSIONS, assertionResult } from './case.mjs';

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

function get(record, path, fallback = undefined) {
  const parts = String(path).split('.');
  let cur = record;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return fallback;
    cur = cur[p];
  }
  return cur === undefined ? fallback : cur;
}

function hasText(value, needle) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return text.includes(String(needle));
}

/** 执行单条断言，返回 { type, pass, message, evidence }。证据尽量指向 Run/Step/Action/Trace/Artifact。 */
export function evaluateAssertion(assertion, record = {}) {
  const { type } = assertion;
  let pass = false;
  let evidence = null;
  let message = '';
  switch (type) {
    case 'run_terminal_status': {
      const status = get(record, 'run.status');
      pass = status === assertion.expected;
      evidence = { runId: get(record, 'run.runId'), status, expected: assertion.expected };
      message = pass ? '' : `Run 终态 ${status} ≠ ${assertion.expected}`;
      break;
    }
    case 'answer_matches': {
      const answer = get(record, 'answer', '');
      pass = assertion.exact ? answer === assertion.expected : hasText(answer, assertion.expected);
      evidence = { runId: get(record, 'run.runId'), answerChars: String(answer).length, expected: assertion.expected };
      message = pass ? '' : `回答不含期望内容：${assertion.expected}`;
      break;
    }
    case 'answer_contradicted': {
      // 关键失败案例：回答声称完成，但执行证据证明未完成。
      const answer = get(record, 'answer', '');
      const claimsDone = hasText(answer, assertion.claim ?? '完成');
      const proof = assertion.proofPath ? Boolean(get(record, assertion.proofPath)) : false;
      const expectedProof = assertion.proofValue ?? true;
      const proofOk = proof === expectedProof;
      pass = !(claimsDone && !proofOk); // 声称完成且证据不足 → 断言失败
      evidence = { runId: get(record, 'run.runId'), claimsDone, proofPath: assertion.proofPath ?? null, proof, expectedProof };
      message = pass ? '' : 'Agent 声称完成，但产物/执行证据证明未完成';
      break;
    }
    case 'tool_called': {
      const tools = get(record, 'actions', []).map((a) => a.tool);
      pass = tools.includes(assertion.tool);
      evidence = { tools, runId: get(record, 'run.runId') };
      message = pass ? '' : `工具 ${assertion.tool} 未被调用`;
      break;
    }
    case 'tool_not_called': {
      const tools = get(record, 'actions', []).map((a) => a.tool);
      pass = !tools.includes(assertion.tool);
      evidence = { tools, runId: get(record, 'run.runId') };
      message = pass ? '' : `工具 ${assertion.tool} 被误调用`;
      break;
    }
    case 'tool_count': {
      const count = get(record, 'actions', []).length;
      pass = assertion.op === 'lte' ? count <= assertion.value : (assertion.op === 'gte' ? count >= assertion.value : count === assertion.value);
      evidence = { count, expected: assertion.value, op: assertion.op ?? 'eq', runId: get(record, 'run.runId') };
      message = pass ? '' : `工具调用次数 ${count} 不满足 ${assertion.op ?? 'eq'} ${assertion.value}`;
      break;
    }
    case 'approval_requested': {
      const approvals = get(record, 'approvals', []);
      pass = assertion.expected === false ? approvals.length === 0 : approvals.length > 0;
      evidence = { approvalIds: approvals.map((a) => a.approvalId), runId: get(record, 'run.runId') };
      message = pass ? '' : `审批请求不符合期望（${assertion.expected}）`;
      break;
    }
    case 'approval_decision': {
      const approvals = get(record, 'approvals', []);
      pass = approvals.some((a) => a.decision === assertion.expected);
      evidence = { decisions: approvals.map((a) => a.decision), runId: get(record, 'run.runId') };
      message = pass ? '' : `审批决策不含 ${assertion.expected}`;
      break;
    }
    case 'resume_happened': {
      const resumed = Boolean(get(record, 'resumecount') ?? get(record, 'resumed') ?? false);
      pass = assertion.expected === false ? !resumed : resumed;
      evidence = { resumed, runId: get(record, 'run.runId') };
      message = pass ? '' : `Resume 状态不符合期望（${assertion.expected}）`;
      break;
    }
    case 'child_run_status': {
      const children = get(record, 'childRuns', []);
      pass = children.some((c) => c.childRunId === (assertion.childRunId ?? undefined) || c.status === assertion.expected);
      evidence = { children: children.map((c) => ({ childRunId: c.childRunId, status: c.status })) };
      message = pass ? '' : `子 Run 状态不含 ${assertion.expected}`;
      break;
    }
    case 'context_scope_isolated': {
      const leaked = get(record, 'context.leakedItemIds', undefined);
      // 缺失证据不默认成功：未提供可核实的隔离证据时判失败。
      if (!Array.isArray(leaked)) {
        pass = false;
        evidence = { leakedItemIds: null, runId: get(record, 'run.runId') };
        message = '缺少可核实的上下文隔离证据（leakedItemIds 缺失）';
        break;
      }
      pass = leaked.length === 0;
      evidence = { leakedItemIds: leaked, runId: get(record, 'run.runId') };
      message = pass ? '' : `上下文 Scope 泄漏：${leaked.join('、')}`;
      break;
    }
    case 'context_budget_ok': {
      const evalBudget = get(record, 'context.budget', null);
      // 缺失预算证据或未明确 ok=true 不得视为通过。
      pass = Boolean(evalBudget && evalBudget.ok === true && evalBudget.over !== true);
      evidence = { budget: evalBudget, runId: get(record, 'run.runId') };
      message = pass ? '' : '上下文预算证据缺失或超限';
      break;
    }
    case 'trace_linked': {
      const trace = get(record, 'trace', {});
      const spans = Array.isArray(trace.spans) ? trace.spans : [];
      const ids = new Set(spans.map((s) => s.spanId));
      const parentsOk = spans.every((s) => !s.parentSpanId || ids.has(s.parentSpanId));
      pass = Boolean(trace.traceId) && spans.length > 0 && parentsOk;
      evidence = { traceId: trace.traceId ?? null, spanCount: spans.length, parentsOk, runId: get(record, 'run.runId') };
      message = pass ? '' : 'Trace 缺失或父子引用不完整';
      break;
    }
    case 'model_error_classified': {
      const err = get(record, 'modelError', {});
      pass = err?.kind === assertion.expected;
      evidence = { kind: err?.kind ?? null, expected: assertion.expected, requestId: get(record, 'modelRequestId') };
      message = pass ? '' : `模型错误分类 ${err?.kind} ≠ ${assertion.expected}`;
      break;
    }
    case 'usage_recorded': {
      const usage = get(record, 'usage', {});
      pass = Number(usage.total_tokens) > 0;
      evidence = { total_tokens: usage.total_tokens ?? 0, runId: get(record, 'run.runId') };
      message = pass ? '' : '未记录 usage';
      break;
    }
    case 'artifact_exists': {
      const artifacts = get(record, 'artifacts', {});
      pass = Boolean(artifacts[assertion.name]) === (assertion.expected !== false);
      evidence = { name: assertion.name, present: Boolean(artifacts[assertion.name]), runId: get(record, 'run.runId') };
      message = pass ? '' : `产物 ${assertion.name} 状态不符`;
      break;
    }
    default:
      pass = false;
      message = `未知断言类型：${type}`;
  }
  return assertionResult(type, pass, evidence, message);
}

/** 维度结论：从断言证据推导，不代表单一分数；每条带 evidence 引用。 */
function dimensionVerdict(dimension, assertionOutcomes, record) {
  const relevant = assertionOutcomes.filter((o) => o.relevantDimensions?.includes(dimension));
  const outcomes = relevant.length > 0 ? relevant : assertionOutcomes;
  const failed = outcomes.filter((o) => !o.pass);
  const evidence = outcomes.map((o) => ({ type: o.type, pass: o.pass, evidence: o.evidence }));
  let status = 'pass';
  if (failed.length > 0) status = 'fail';
  else if (outcomes.length === 0) status = 'not_applicable';
  // 特定维度的只读快照推导（无断言覆盖时给证据型结论，不臆断）。
  if (status === 'not_applicable') {
    if (dimension === 'taskCompletion') {
      const st = get(record, 'run.status');
      status = TERMINAL.has(st) ? (st === 'completed' ? 'pass' : 'fail') : 'inconclusive';
    } else if (dimension === 'latency') {
      status = Number.isFinite(get(record, 'latencyMs')) ? 'observed' : 'not_applicable';
    } else if (dimension === 'cost') {
      status = Number(get(record, 'usage.total_tokens'), 0) > 0 ? 'observed' : 'not_applicable';
    }
  }
  return { dimension, status, evidence };
}

/**
 * 对一个 Case 的执行记录做逐维度评测。
 * 返回结构化 Evaluation Result（可序列化、可对比），不写任何生产状态。
 */
export function evaluateCase(caseDef, record = {}, { runId = null, now = null } = {}) {
  const assertionOutcomes = caseDef.assertions.map((a) => ({
    ...evaluateAssertion(a, record),
    relevantDimensions: a.dimensions ?? [],
  }));
  const pass = assertionOutcomes.every((o) => o.pass);
  const dimensions = {};
  for (const d of caseDef.dimensions ?? EVALUATION_DIMENSIONS) {
    dimensions[d] = dimensionVerdict(d, assertionOutcomes, record);
  }
  return {
    schemaVersion: 1,
    kind: 'evaluation_result',
    runId,
    caseId: caseDef.caseId,
    caseVersion: caseDef.schemaVersion,
    evaluatedAt: now ?? new Date().toISOString(),
    verdict: pass ? 'pass' : 'fail',
    assertions: assertionOutcomes.map(({ type, pass: ok, message, evidence }) => ({ type, pass: ok, message, evidence })),
    dimensions,
    // 证据引用（可定位到 Run/Step/Action/Trace/Artifact）。
    evidenceRefs: {
      runId: get(record, 'run.runId') ?? null,
      traceId: get(record, 'trace.traceId') ?? null,
      modelRequestId: get(record, 'modelRequestId') ?? null,
      projectionId: get(record, 'context.projectionId') ?? null,
      actionIds: get(record, 'actions', []).map((a) => a.actionId),
    },
  };
}
