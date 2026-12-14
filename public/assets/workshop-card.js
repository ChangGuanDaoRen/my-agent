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

/** 任务身份：runId 只在它所属工作区的数据根下唯一，两张不同工作区的卡可能撞号。
 *  所以「一张卡属于哪条任务」要用 工作区 + runId 一起认（工具前缀 server 由调用方上下文给出）。
 *  规范化规则与内核一致：斜杠统一、去掉末尾分隔符、Windows 不区分大小写。
 *  回执里没有 workshop（旧数据）时只给 runId，调用方据此知道「这条分不清属主」。 */
export function workshopTaskKey(summary) {
  const runId = typeof summary?.runId === 'string' ? summary.runId : '';
  const normalize = (value) => String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const workshop = normalize(summary?.workshop);
  if (workshop === '') return runId;
  return `${workshop}::${runId}`;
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

/** 多工作区面板基址：按「这条 run 属于哪个工作区」挑 URL。
 *  workshopUrls 是 { 工作区路径: 面板 URL }；找不到对应映射就不给链接，
 *  宁缺勿错链——拿 A 工作区的面板去开 B 的 runId，只会看到别人的任务或者 404。
 *  回执里没有工作区（旧数据）时才退回全局那一个。 */
export function workshopBaseFor(workshop, {
  workshopUrls = null, workshopUrl = '',
} = {}) {
  const normalize = (value) => String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const wanted = normalize(workshop);
  if (wanted !== '' && workshopUrls && typeof workshopUrls === 'object') {
    for (const [path, url] of Object.entries(workshopUrls)) {
      if (normalize(path) === wanted && typeof url === 'string' && url !== '') return url;
    }
  }
  if (wanted === '') return String(workshopUrl ?? '');
  return '';
}

/** 具体到一次运行的链接：面板配到车间一级（…/w/<车间>）才带得上工序与 run；
 *  只配到根就只能落到控制台——不猜工作区，免得点开是别人的车间。 */
export function workshopRunUrl(runId, programId, workshop, options = {}) {
  const base = workshopBaseFor(workshop, options).replace(/\/+$/, '');
  if (base === '') return '';
  const query = `?run=${encodeURIComponent(runId)}`;
  if (/\/w\/[^/]+$/.test(base)) return `${base}/p/${encodeURIComponent(programId)}${query}`;
  return `${base}/${query}`;
}

/** 状态 → 中文。等待中、运行中、正在取消、已取消、中断必须各说各的：
 *  把等待说成运行、把取消请求说成已取消，是任务卡最容易骗人的地方。 */
export function workshopStatusText(status) {
  // 与 my-workshop 面板、委员页其它地方同一套词：已完成 / 运行中 / 等待执行 / 正在停止 /
  // 已取消 / 已中断 / 跳过。同一件事不能两个界面两种说法。
  if (status === 'succeeded') return '已完成';
  if (status === 'failed') return '失败';
  if (status === 'cancelling') return '正在停止';
  if (status === 'cancelled') return '已取消';
  if (status === 'running') return '运行中';
  if (status === 'pending') return '等待执行';
  if (status === 'skipped') return '跳过';
  if (status === 'abandoned') return '已中断';
  return status || '—';
}
