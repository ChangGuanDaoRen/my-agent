// Batch 7 / D3：从真实持久化数据构建 Evaluation Record（只读，不修改生产 Run）。
// 数据源：Run Event Log → Projection（+ 已有 Trace，可选）+ 既有 Session 事件/历史 + Artifact 引用。
// 原则：缺失证据保持缺失（null / 空），不默认成功；waiting / outcome_unknown 不得视为 completed。
import fs from 'node:fs';
import { inspectRunEventLog } from '../runtime/event-store.mjs';
import { buildRunProjection } from '../runtime/run-projection.mjs';
import { normalizeModelError } from '../model-client/errors.mjs';
import { loadEvents, loadHistory } from '../session.mjs';

export const EVALUATION_RECORD_VERSION = 1;

const ARTIFACT_RESULT = new Set(['completed']);

/** 默认 Artifact 核实：只认真实存在的文件路径；无法核实返回 false（不得仅凭模型回答）。 */
export function defaultArtifactResolver(ref) {
  try { return typeof ref === 'string' && ref !== '' && fs.existsSync(ref); } catch { return false; }
}

function sumUsage(generations = {}) {
  let prompt = 0;
  let completion = 0;
  let total = 0;
  let seen = false;
  for (const gen of Object.values(generations)) {
    const usage = gen?.usage;
    if (!usage || typeof usage !== 'object') continue;
    const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    if (usage.prompt_tokens !== undefined || usage.total_tokens !== undefined) seen = true;
    prompt += n(usage.prompt_tokens);
    completion += n(usage.completion_tokens);
    total += n(usage.total_tokens);
  }
  return seen ? { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total } : null;
}

/** 从 Session 历史取最后一个 assistant 文本回答（没有就空串）。 */
export function deriveAnswerFromHistory(history = []) {
  if (!Array.isArray(history)) return '';
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const m = history[i];
    if (m?.role === 'assistant' && typeof m.content === 'string' && m.content.trim() !== '') return m.content;
  }
  return '';
}

/** 从既有 Session 事件（legacy）推导 answer / projectionId / modelRequestId / budget 证据。 */
function deriveFromSessionEvents(sessionEvents = []) {
  let answerFromEvents = '';
  let projectionId = null;
  let modelRequestId = null;
  let budgetBlocked = false;
  const hasEvents = Array.isArray(sessionEvents) && sessionEvents.length > 0;
  for (const event of sessionEvents) {
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'step/text' && typeof event.text === 'string' && event.text !== '') answerFromEvents = event.text;
    if (event.type === 'context/projection' && event.projectionId) projectionId = event.projectionId;
    if (event.type === 'model/generation' && event.modelRequestId) modelRequestId = event.modelRequestId;
    if (event.type === 'context/budget_blocked') budgetBlocked = true;
  }
  return { answerFromEvents, projectionId, modelRequestId, budgetBlocked, hasEvents };
}

/** 收集 Projection 中的 Artifact 引用（observations 的落盘结果与子任务引用的 artifactRefs）。 */
export function collectArtifactRefs(projection = null) {
  const refs = [];
  for (const id of projection?.observationOrder ?? []) {
    const obs = projection.observations?.[id];
    const payload = obs?.payload ?? {};
    if (typeof payload.fullResultFile === 'string' && payload.fullResultFile !== '') refs.push({ name: `observation:${id}:fullResultFile`, ref: payload.fullResultFile });
    for (const img of Array.isArray(payload.images) ? payload.images : []) {
      if (typeof img?.path === 'string' && img.path !== '') refs.push({ name: `observation:${id}:image`, ref: img.path });
    }
  }
  for (const id of projection?.childResultOrder ?? []) {
    const result = projection.childResults?.[id];
    for (const ref of Array.isArray(result?.artifactRefs) ? result.artifactRefs : []) {
      refs.push({ name: `child:${id}:artifactRef`, ref: String(ref) });
    }
  }
  return refs;
}

/**
 * 纯派生：用给定的事件与附加数据构建 Evaluation Record。
 * 缺失数据保持 null/空，不伪造。
 */
export function buildEvaluationRecord({
  runEvents = [], sessionEvents = [], projection = null, trace = null,
  answer = null, history = null, artifacts = {}, artifactResolver = defaultArtifactResolver,
  leakedItemIds = null, latencyMs = null,
} = {}) {
  const proj = projection ?? (runEvents.length > 0 ? buildRunProjection(runEvents, { requireRun: true }) : null);
  const run = proj?.run ?? null;
  const eventsFromProjection = sessionEvents;
  const sess = deriveFromSessionEvents(eventsFromProjection);

  const actions = Object.values(proj?.actions ?? {}).map((a) => ({ actionId: a.actionId, tool: a.name, status: a.status, stepId: a.stepId }));
  const approvals = Object.values(proj?.approvals ?? {}).map((a) => ({ approvalId: a.approvalId, status: a.status, decision: a.decision ?? null, actionId: a.actionId }));
  const childRuns = Object.values(proj?.childResults ?? {}).map((c) => ({ childRunId: c.childRunId, status: c.status }));
  const interrupted = Object.values(proj?.interruptions ?? {}).map((it) => ({ interruptionId: it.interruptionId, kind: it.kind, status: it.status }));

  let resolvedAnswer = typeof answer === 'string' ? answer : null;
  if (resolvedAnswer === null) {
    if (Array.isArray(history)) resolvedAnswer = deriveAnswerFromHistory(history);
    else resolvedAnswer = sess.answerFromEvents || '';
  }

  const usage = sumUsage(proj?.generations ?? {});
  const latency = latencyMs !== null
    ? latencyMs
    : (run?.startedAt && run?.finishedAt ? Math.max(0, Date.parse(run.finishedAt) - Date.parse(run.startedAt)) : null);

  // 模型错误分类：取消→cancelled；failed 且有 run.error→按 Model Client 错误分类；其余无错误证据为 null。
  let modelError = null;
  if (run?.status === 'cancelled') modelError = { kind: 'cancelled' };
  else if (run?.status === 'failed' && run?.error) {
    const norm = normalizeModelError(typeof run.error === 'string' ? new Error(run.error) : run.error);
    modelError = { kind: norm.kind, message: String(norm.message ?? '').slice(0, 200) };
  }

  // Artifact 核实：字符串值走 artifactResolver 核实真实存在；布尔值保持；无法核实=不在 map 里。
  const resolvedArtifacts = {};
  for (const [name, value] of Object.entries(artifacts ?? {})) {
    if (typeof value === 'boolean') resolvedArtifacts[name] = value;
    else resolvedArtifacts[name] = artifactResolver(value);
  }
  for (const item of collectArtifactRefs(proj)) {
    if (!(item.name in resolvedArtifacts)) resolvedArtifacts[item.name] = artifactResolver(item.ref);
  }

  const resumed = (proj?.resumeRequestOrder?.length ?? 0) > 0
    || runEvents.some((e) => e?.type === 'run/resumed');

  return {
    schemaVersion: EVALUATION_RECORD_VERSION,
    run: run ? { runId: run.runId, status: run.status, waitingReason: run.waitingReason ?? null, kind: run.kind ?? 'primary', parentRunId: run.parentRunId ?? null, error: run.error ?? null } : null,
    answer: resolvedAnswer ?? '',
    actions,
    approvals,
    childRuns,
    interruptions: interrupted,
    context: {
      projectionId: sess.projectionId,
      // 预算证据：只有在真的有 Session 事件可观察时才谈 ok；没有事件 = 无证据 → null。
      budget: sess.hasEvents ? { ok: !sess.budgetBlocked, blocked: sess.budgetBlocked } : null,
      // 上下文隔离证据：未传入具体泄漏证据时保持 null（不默认成功）。
      leakedItemIds: Array.isArray(leakedItemIds) ? leakedItemIds : null,
    },
    trace: trace ?? null,
    usage,
    artifacts: resolvedArtifacts,
    artifactRefs: collectArtifactRefs(proj),
    modelRequestId: sess.modelRequestId,
    modelError,
    resumed,
    resumecount: proj?.resumeRequestOrder?.length ?? 0,
    latencyMs: latency,
  };
}

/**
 * 从真实持久化数据加载 Evaluation Record。
 * 只读：仅调用 inspectRunEventLog / buildRunProjection / loadEvents / loadHistory，不写任何文件。
 */
export function loadEvaluationRecord({
  memberDir, sessionId, runId, trace = null, readSessionEvents = true,
  answer = null, history = null, artifacts = {}, artifactResolver = defaultArtifactResolver,
  leakedItemIds = null,
} = {}) {
  const log = inspectRunEventLog({ memberDir, sessionId, runId });
  if (!log.ok) {
    return { ok: false, code: log.code, error: log.detail ?? log.error ?? log.code, record: null };
  }
  const projection = buildRunProjection(log.events, { requireRun: log.events.length > 0 });
  let sessionEvents = [];
  let loadedHistory = history;
  if (readSessionEvents) {
    try {
      sessionEvents = loadEvents(memberDir, sessionId);
      if (loadedHistory === null) loadedHistory = loadHistory(memberDir, sessionId);
    } catch { /* 缺 Session 事件仍能基于 Run Event Log 出 record（缺失字段按 null/空） */ }
  }
  const record = buildEvaluationRecord({
    runEvents: log.events, sessionEvents, projection, trace,
    answer, history: loadedHistory, artifacts, artifactResolver, leakedItemIds,
  });
  return { ok: true, record, projection, events: log.events };
}

