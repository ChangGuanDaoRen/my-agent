// Evaluation Result 存储（ADR-037）：JSONL 追加，隔离于生产 Run 数据，不覆盖历史、可重建、可对比。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const EVAL_RESULT_FILE = 'evaluation-results.jsonl';

function runIdFor(results, now = Date.now()) {
  return `eval-${new Date(now).toISOString().slice(0, 10)}-${crypto.randomBytes(4).toString('hex')}`;
}

/** 追加一次评测运行的结果数组；返回 runId 与写入的文件路径。 */
export function appendEvaluationRun({ dir, results = [], runId = null, now = null } = {}) {
  if (!dir || typeof dir !== 'string') throw new Error('EVAL_STORE_NO_DIR');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, EVAL_RESULT_FILE);
  const id = runId ?? runIdFor(results, now ? Date.parse(now) : Date.now());
  const stamp = now ?? new Date().toISOString();
  const lines = results.map((result) => JSON.stringify({
    ...result,
    evaluationRunId: id,
    evaluatedAt: result.evaluatedAt ?? stamp,
  }));
  fs.appendFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  return { runId: id, file, count: results.length };
}

/** 读取全部结果（按行解析；坏行跳过并计数，不静默吞掉）。 */
export function readEvaluationResults({ dir } = {}) {
  const file = path.join(dir ?? '', EVAL_RESULT_FILE);
  if (!fs.existsSync(file)) return { results: [], errors: [] };
  const results = [];
  const errors = [];
  fs.readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
    if (line.trim() === '') return;
    try { results.push(JSON.parse(line)); } catch (error) { errors.push({ line: index + 1, error: String(error?.message ?? error) }); }
  });
  return { results, errors };
}

/** 对比两次评测运行：按 caseId 给出 verdict 变化（回归检测）。 */
export function compareEvaluationRuns({ dir, baseRunId, targetRunId } = {}) {
  const { results } = readEvaluationResults({ dir });
  const pick = (id) => new Map(results.filter((r) => r.evaluationRunId === id).map((r) => [r.caseId, r]));
  const base = pick(baseRunId);
  const target = pick(targetRunId);
  const caseIds = [...new Set([...base.keys(), ...target.keys()])].sort();
  const changes = caseIds.map((caseId) => {
    const b = base.get(caseId)?.verdict ?? 'missing';
    const t = target.get(caseId)?.verdict ?? 'missing';
    return { caseId, base: b, target: t, regression: b === 'pass' && t === 'fail', improved: b === 'fail' && t === 'pass' };
  });
  return {
    baseRunId, targetRunId, changes,
    regressions: changes.filter((c) => c.regression).map((c) => c.caseId),
    improvements: changes.filter((c) => c.improved).map((c) => c.caseId),
  };
}
