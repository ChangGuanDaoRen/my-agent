// my-workshop 回执的解析：纯函数，不碰 DOM，方便在 node 里回归测试。
// 回执有两种形状：run_inline / run_program 直接给 inspect 结果 {state, live, summary}；
// wait 给 {waitedMs, timedOut, state, live, summary}。summary 里才有 runId 与 steps。
export function workshopReceiptOf(text) {
  let data = null;
  try { data = JSON.parse(String(text ?? '')); } catch { return null; }
  if (!data || typeof data !== 'object') return null;
  const summary = data.summary && typeof data.summary === 'object' ? data.summary : data;
  if (typeof summary.runId !== 'string' || !Array.isArray(summary.steps)) return null;
  if (typeof summary.programId !== 'string') return null;
  return { receipt: data, summary };
}

/** 交付件：promote-file 的输出带 path、bytes、sha256；write-file 的算暂存。 */
export function workshopArtifacts(summary) {
  const out = [];
  for (const step of summary.steps ?? []) {
    const value = step.output;
    if (!value || typeof value !== 'object') continue;
    if (typeof value.path !== 'string') continue;
    out.push({
      step: step.id,
      capability: step.capability,
      kind: step.capability === 'promote-file' ? 'delivered' : 'staged',
      path: value.path,
      bytes: Number.isFinite(value.bytes) ? value.bytes : null,
      sha256: typeof value.sha256 === 'string' ? value.sha256 : '',
      renamed: value.renamed === true,
      backup: typeof value.backup === 'string' ? value.backup : '',
    });
  }
  return out;
}

/** 验收：judge / verify-data 这类 verify 步骤全过才算过；没有这类步骤就返回 null（没验收，不是通过）。 */
export function workshopAcceptance(summary) {
  const checks = (summary.steps ?? []).filter((step) => step.capability === 'judge' || step.capability === 'verify-data');
  if (checks.length === 0) return null;
  const failed = checks.filter((step) => step.status !== 'succeeded');
  return {
    passed: failed.length === 0,
    total: checks.length,
    failed: failed.map((step) => ({ step: step.id, error: step.error ?? '' })),
  };
}

/** 进度：summary.steps[].progress 里挑一个还在跑的步骤（mapped）。 */
export function workshopProgress(summary) {
  for (const step of summary.steps ?? []) {
    if (step.progress && Number.isFinite(step.progress.total) && step.progress.total > 0) return { step: step.id, ...step.progress };
  }
  return null;
}

export function workshopUsage(summary) {
  const usage = summary.usage;
  if (!usage || !Number.isFinite(usage.total_tokens) || usage.total_tokens <= 0) return null;
  return {
    prompt: Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens : 0,
    completion: Number.isFinite(usage.completion_tokens) ? usage.completion_tokens : 0,
    total: usage.total_tokens,
  };
}

export function summarizeWorkshopStep(step) {
  return {
    id: String(step.id ?? ''),
    capability: String(step.capability ?? ''),
    status: String(step.status ?? ''),
    durationMs: Number.isFinite(step.durationMs) ? step.durationMs : null,
    attempts: Number.isFinite(step.attempts) ? step.attempts : 1,
    mapped: step.mapped === true,
    count: Number.isFinite(step.count) ? step.count : null,
    error: typeof step.error === 'string' ? step.error : '',
    progress: step.progress && Number.isFinite(step.progress.total) ? { ...step.progress } : null,
  };
}
