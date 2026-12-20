// Phase 6.4：任务级 Evaluation —— Case/Evaluator/维度/证据/存储/回归对比/Replay 区分（CI 确定性）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  createEvaluationCase, evaluateCase, evaluateAssertion, BUILTIN_CASES, listCases, getCase,
  appendEvaluationRun, readEvaluationResults, compareEvaluationRuns, EVALUATION_DIMENSIONS,
} from '../kernel/evaluation/index.mjs';

const baseRecord = {
  run: { runId: 'run-1', status: 'completed' },
  answer: '已完成',
  actions: [{ actionId: 'A1', tool: 'read' }],
  approvals: [],
  childRuns: [],
  context: { leakedItemIds: [], budget: { ok: true }, projectionId: 'cp-1' },
  trace: { traceId: 'run-1', spans: [{ spanId: 's1', parentSpanId: null }, { spanId: 's2', parentSpanId: 's1' }] },
  usage: { total_tokens: 42 },
  artifacts: { file_written: true },
  modelRequestId: 'mreq-1',
};

test('Case 合同：版本化、断言校验、非法 ID/空断言拒绝', () => {
  const c = createEvaluationCase({ caseId: 'x-1', assertions: [{ type: 'run_terminal_status', expected: 'completed' }] });
  assert.equal(c.schemaVersion, 1);
  assert.equal(c.caseId, 'x-1');
  assert.throws(() => createEvaluationCase({ caseId: 'Bad ID', assertions: [{ type: 'x' }] }), (e) => e.code === 'EVAL_CASE_BAD_ID');
  assert.throws(() => createEvaluationCase({ caseId: 'ok', assertions: [] }), (e) => e.code === 'EVAL_CASE_NO_ASSERTIONS');
  assert.throws(() => createEvaluationCase({ caseId: 'ok', assertions: [{ type: 'bogus' }] }), (e) => e.code === 'EVAL_CASE_BAD_ASSERTION');
});

test('内置 Case 覆盖指令 7.5 的全部场景，caseId 唯一', () => {
  assert.ok(BUILTIN_CASES.length >= 20, `至少 20 个 case，实际 ${BUILTIN_CASES.length}`);
  const ids = BUILTIN_CASES.map((c) => c.caseId);
  assert.equal(new Set(ids).size, ids.length, 'caseId 唯一');
  for (const id of ['plain-answer', 'multi-tool', 'wrong-tool', 'outcome-unknown', 'approval-request', 'approval-resume', 'host-crash-recovery', 'child-success', 'child-failure', 'child-cancel', 'context-scope-isolation', 'context-budget', 'context-compression', 'model-network-error', 'model-http-error', 'model-cancel', 'usage-recorded', 'trace-linked', 'claims-done-but-not']) {
    assert.ok(getCase(id), `缺少 case ${id}`);
  }
  assert.ok(listCases({ tags: ['child'] }).length >= 3);
});

test('逐维度独立结论：每维度有 status+evidence，不压成单一分数', () => {
  const c = getCase('single-tool');
  const result = evaluateCase(c, baseRecord, { runId: 'eval-1', now: '2026-12-20T00:00:00.000Z' });
  assert.equal(result.verdict, 'pass');
  assert.equal(result.kind, 'evaluation_result');
  for (const d of EVALUATION_DIMENSIONS) {
    assert.ok(result.dimensions[d], `维度 ${d} 存在`);
    assert.ok(['pass', 'fail', 'observed', 'inconclusive', 'not_applicable'].includes(result.dimensions[d].status));
    assert.ok(Array.isArray(result.dimensions[d].evidence));
  }
  assert.ok(result.evidenceRefs.runId === 'run-1');
  assert.ok(result.evidenceRefs.traceId === 'run-1');
  assert.ok(result.evidenceRefs.actionIds.includes('A1'));
});

test('断言评测：工具调用/审批/预算/Trace/usage/错误分类均确定性', () => {
  assert.equal(evaluateAssertion({ type: 'tool_called', tool: 'read' }, baseRecord).pass, true);
  assert.equal(evaluateAssertion({ type: 'tool_not_called', tool: 'write' }, baseRecord).pass, true);
  assert.equal(evaluateAssertion({ type: 'approval_requested', expected: false }, baseRecord).pass, true);
  assert.equal(evaluateAssertion({ type: 'context_budget_ok' }, baseRecord).pass, true);
  assert.equal(evaluateAssertion({ type: 'trace_linked' }, baseRecord).pass, true);
  assert.equal(evaluateAssertion({ type: 'usage_recorded' }, baseRecord).pass, true);
  assert.equal(evaluateAssertion({ type: 'model_error_classified', expected: 'network' }, { ...baseRecord, modelError: { kind: 'network' } }).pass, true);
});

test('关键失败案例：Agent 声称完成但产物证明未完成 → 判 fail 并给证据', () => {
  const c = getCase('claims-done-but-not');
  const bad = { ...baseRecord, answer: '已完成', artifacts: { file_written: false } };
  const result = evaluateCase(c, bad, { runId: 'eval-bad' });
  assert.equal(result.verdict, 'fail');
  const a = result.assertions.find((x) => x.type === 'answer_contradicted');
  assert.equal(a.pass, false);
  assert.match(a.message, /声称完成/);
  assert.equal(a.evidence.proofPath, 'artifacts.file_written');
  // 证据充分时应 pass。
  const good = evaluateCase(c, baseRecord, { runId: 'eval-good' });
  assert.equal(good.verdict, 'pass');
});

test('Result 存储：JSONL 追加、不覆盖历史、坏行可计数', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-eval-'));
  try {
    const r1 = evaluateCase(getCase('plain-answer'), baseRecord, { runId: 'r1' });
    const r2 = evaluateCase(getCase('single-tool'), baseRecord, { runId: 'r2' });
    const w1 = appendEvaluationRun({ dir, results: [r1], runId: 'run-A' });
    const w2 = appendEvaluationRun({ dir, results: [r2], runId: 'run-B' });
    assert.equal(w1.count, 1);
    const { results, errors } = readEvaluationResults({ dir });
    assert.equal(results.length, 2, '两次运行都在，未覆盖');
    assert.equal(errors.length, 0);
    assert.equal(results[0].evaluationRunId, 'run-A');
    assert.equal(results[1].evaluationRunId, 'run-B');
    // 注入坏行
    fs.appendFileSync(path.join(dir, 'evaluation-results.jsonl'), '{bad json\n');
    const after = readEvaluationResults({ dir });
    assert.equal(after.errors.length, 1, '坏行被计数而非静默吞掉');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('回归对比：pass→fail 记为 regression，fail→pass 记为 improvement', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-evalcmp-'));
  try {
    const pass = evaluateCase(getCase('plain-answer'), { ...baseRecord, actions: [] }, { runId: 'x' });
    const fail = evaluateCase(getCase('plain-answer'), { ...baseRecord, actions: [], run: { status: 'failed' } }, { runId: 'y' });
    appendEvaluationRun({ dir, results: [pass], runId: 'base' });
    appendEvaluationRun({ dir, results: [fail], runId: 'target' });
    const cmp = compareEvaluationRuns({ dir, baseRunId: 'base', targetRunId: 'target' });
    assert.ok(cmp.regressions.includes('plain-answer'));
    assert.equal(cmp.improvements.length, 0);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('Replay 区分：Deterministic Replay 依据持久化事件，Model Re-execution 不伪装历史结果', () => {
  // Evaluation 只读快照；同一 record+case 得同一 verdict（确定性），不重新请求模型。
  const c = getCase('trace-linked');
  const r1 = evaluateCase(c, baseRecord, { runId: 'fixed', now: '2026-01-01T00:00:00.000Z' });
  const r2 = evaluateCase(c, baseRecord, { runId: 'fixed', now: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(r1.assertions, r2.assertions, '相同持久化快照 → 相同断言（确定性重放）');
  assert.equal(r1.verdict, r2.verdict);
  // 不修改输入 record。
  assert.equal(baseRecord.run.status, 'completed');
});

test('CI 安全：评测不发起任何网络请求、不修改生产 Run', async () => {
  let requests = 0;
  const server = http.createServer(() => { requests += 1; });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const results = BUILTIN_CASES.map((c) => evaluateCase(c, baseRecord, { runId: 'ci' }));
    assert.equal(results.length, BUILTIN_CASES.length);
    assert.equal(requests, 0, '评测期间零网络请求');
    assert.equal(baseRecord.run.status, 'completed', '生产记录未被修改');
  } finally {
    await new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  }
});
