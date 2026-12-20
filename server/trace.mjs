// Trace 摘要：把一轮的版本化事件 + Turn Journal 合成 span 与性能摘要（只读；不含密钥/正文）。
// span 类型：turn / model（每步模型请求）/ tool（按 callId 配对）/ compact（压缩）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { inspectRunEventLog, listRunLogFiles } from '../kernel/runtime/event-store.mjs';
import { buildRunProjection } from '../kernel/runtime/run-projection.mjs';

function tsOf(event) {
  const value = event?.timestamp ?? event?.at ?? null;
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

/** 从事件流构建 trace：只取最后一轮（按 turnId 分组后的最后一个）。 */
export function buildTrace({ events = [], journal = null } = {}) {
  const list = Array.isArray(events) ? events.filter((event) => event && typeof event === 'object') : [];
  const turnId = journal?.turnId ?? [...list].reverse().find((event) => event.turnId)?.turnId ?? null;
  const turnEvents = turnId ? list.filter((event) => !event.turnId || event.turnId === turnId) : list;
  const spans = [];
  const summary = {
    modelRequests: 0,
    toolCalls: 0,
    toolFailures: 0,
    compacted: false,
    firstTokenMs: journal?.firstTokenMs ?? null,
    durationMs: null,
    tokens: journal?.usage ?? null,
    error: null,
    status: journal?.status ?? null,
  };
  const first = turnEvents.find((event) => tsOf(event) !== null);
  const last = [...turnEvents].reverse().find((event) => tsOf(event) !== null);
  const turnStart = journal?.startedAt ? Date.parse(journal.startedAt) : (first ? tsOf(first) : null);
  const turnEnd = journal?.finishedAt ? Date.parse(journal.finishedAt) : (last ? tsOf(last) : null);
  if (Number.isFinite(turnStart)) {
    spans.push({ kind: 'turn', name: 'turn', start: turnStart, end: Number.isFinite(turnEnd) ? turnEnd : null, ms: Number.isFinite(turnEnd) ? Math.max(0, turnEnd - turnStart) : null });
    if (Number.isFinite(turnEnd)) summary.durationMs = Math.max(0, turnEnd - turnStart);
  }
  // 模型请求：status step_start → status step_end
  const stepStarts = new Map();
  for (const event of turnEvents) {
    if (event.type === 'status' && event.phase === 'step_start') {
      const step = Number.isInteger(event.step) ? event.step : (stepStarts.size + 1);
      stepStarts.set(step, { event, at: tsOf(event) });
    } else if (event.type === 'status' && event.phase === 'step_end') {
      const step = Number.isInteger(event.step) ? event.step : null;
      const startInfo = stepStarts.get(step) ?? [...stepStarts.values()].pop();
      const start = startInfo?.at ?? null;
      const end = tsOf(event) ?? null;
      summary.modelRequests += 1;
      spans.push({ kind: 'model', name: `model step ${step ?? summary.modelRequests}`, step, start, end, ms: start !== null && end !== null ? Math.max(0, end - start) : null, usage: event.usage ?? null });
    }
  }
  // 工具：tool_call / tool_pending → tool_result（按 callId）
  const pending = new Map();
  for (const event of turnEvents) {
    const callId = event.callId ?? null;
    if (!callId) continue;
    if (event.type === 'tool_pending' || event.type === 'tool_call') {
      if (!pending.has(callId)) pending.set(callId, { at: tsOf(event), tool: event.tool ?? '' });
    } else if (event.type === 'tool_result') {
      const started = pending.get(callId) ?? { at: null, tool: '' };
      pending.delete(callId);
      const end = tsOf(event) ?? null;
      summary.toolCalls += 1;
      if (event.status && event.status !== 'completed') summary.toolFailures += 1;
      spans.push({
        kind: 'tool', name: started.tool || event.tool || 'tool', callId,
        start: started.at ?? null, end,
        ms: Number.isFinite(event.ms) ? event.ms : (started.at !== null && end !== null ? Math.max(0, end - started.at) : null),
        status: event.status ?? null,
        bytes: Number.isFinite(event.bytes) ? event.bytes : null,
      });
    }
  }
  // 压缩：status compacting → status compacted（或 compact_failed）
  const compactStart = turnEvents.find((event) => event.type === 'status' && event.phase === 'compacting');
  if (compactStart) {
    const compactEnd = [...turnEvents].reverse().find((event) => event.type === 'status' && (event.phase === 'compacted' || event.phase === 'compact_failed'));
    summary.compacted = Boolean(compactEnd && compactEnd.phase === 'compacted');
    const start = tsOf(compactStart);
    const end = compactEnd ? tsOf(compactEnd) : null;
    spans.push({
      kind: 'compact', name: 'context compact', start, end,
      ms: start !== null && end !== null ? Math.max(0, end - start) : null,
      tokensBefore: compactEnd?.tokensBefore ?? null, tokensAfter: compactEnd?.tokensAfter ?? null,
      ok: summary.compacted,
    });
  }
  const finalEvent = [...turnEvents].reverse().find((event) => event.type === 'final');
  if (finalEvent) {
    if (Number.isFinite(finalEvent.firstTokenMs)) summary.firstTokenMs = finalEvent.firstTokenMs;
    if (Number.isFinite(finalEvent.durationMs)) summary.durationMs = finalEvent.durationMs;
    if (finalEvent.reason?.kind === 'error') summary.error = finalEvent.error ?? 'error';
  }
  if (journal?.status === 'failed' || journal?.status === 'cancelled' || journal?.status === 'interrupted') summary.error = summary.error ?? journal.note ?? journal.status;
  return { turnId, spans, summary };
}

/** 读某会话已持久化的轮次事件（<memberDir>/events/<sid>.jsonl）。 */
export function readPersistedTurnEvents(memberDir, sessionId, limit = 2000) {
  const file = path.join(memberDir, 'events', `${sessionId}.jsonl`);
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-limit);
    const out = [];
    for (const line of lines) {
      try { out.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
    }
    return out;
  } catch {
    return [];
  }
}

/** 取最后一次 turnId 的事件集合（没有 turnId 时取全部）。 */
export function lastTurnEvents(events = []) {
  const list = Array.isArray(events) ? events : [];
  let turnId = null;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index]?.turnId) { turnId = list[index].turnId; break; }
  }
  if (!turnId) return list;
  return list.filter((event) => event.turnId === turnId);
}


/* ---------------- Phase 5：Run / Interruption / Approval / Child Run Trace ---------------- */

function tsMs(value) {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}
function spanMs(start, end) {
  return start !== null && end !== null ? Math.max(0, end - start) : null;
}

/** 把单个 Run 的权威事件流转换为可观测 spans/timeline（只读；不引入新框架/数据库）。 */
export function buildRunSpans({ events = [], runId = null } = {}) {
  const list = Array.isArray(events) ? events.filter((e) => e && typeof e === 'object') : [];
  const first = list[0] ?? null;
  const last = list[list.length - 1] ?? null;
  const start = tsMs(first?.occurredAt);
  const endAt = [...list].reverse().find((e) => ['run/completed', 'run/failed', 'run/cancelled'].includes(e.type));
  const end = tsMs(endAt?.occurredAt);
  const spans = [];
  spans.push({
    kind: 'run', name: 'run', runId: runId ?? first?.runId ?? null,
    start, end, ms: spanMs(start, end),
    status: endAt ? endAt.payload?.run?.status ?? null : (last?.payload?.run?.status ?? 'running'),
  });
  const stepMap = new Map();
  const actionMap = new Map();
  const approvalMap = new Map();
  const interruptionMap = new Map();
  let resumeStart = null;
  for (const event of list) {
    const at = tsMs(event.occurredAt);
    if (event.type === 'step/created') {
      const step = event.payload?.step;
      if (step) stepMap.set(step.stepId, { kind: step.kind, stepId: step.stepId, start: at, end: null, status: step.status, sequence: step.sequence });
    } else if (event.type === 'step/started') {
      const step = event.payload?.step;
      if (step) {
        const item = stepMap.get(step.stepId) ?? { kind: step.kind, stepId: step.stepId, start: at, end: null, status: step.status, sequence: step.sequence };
        item.start = item.start ?? at; item.status = step.status; stepMap.set(step.stepId, item);
      }
    } else if (['step/completed', 'step/failed', 'step/cancelled', 'step/skipped', 'step/waiting'].includes(event.type)) {
      const step = event.payload?.step;
      if (step) {
        const item = stepMap.get(step.stepId) ?? { kind: step.kind, stepId: step.stepId, start: at, end: null, status: step.status, sequence: step.sequence };
        item.status = step.status;
        if (event.type !== 'step/waiting' && !['completed', 'failed', 'cancelled', 'skipped'].includes(item.status)) item.end = at;
        if (['completed', 'failed', 'cancelled', 'skipped'].includes(step.status)) item.end = at;
        stepMap.set(step.stepId, item);
      }
    } else if (event.type === 'action/proposed') {
      const action = event.payload?.action;
      if (action) actionMap.set(action.actionId, { actionId: action.actionId, tool: action.name, start: at, end: null, status: action.status, stepId: action.stepId, approvalId: null });
    } else if (['action/awaiting_approval', 'action/dispatch_started', 'action/dispatched', 'action/outcome_unknown', 'action/result_persisted', 'action/not_dispatched'].includes(event.type)) {
      const action = event.payload?.action;
      if (action) {
        const item = actionMap.get(action.actionId) ?? { actionId: action.actionId, tool: action.name, start: at, end: null, status: action.status, stepId: action.stepId, approvalId: null };
        item.status = action.status;
        if (['succeeded', 'failed_confirmed', 'not_dispatched', 'cancelled', 'outcome_unknown'].includes(action.status)) item.end = at;
        actionMap.set(action.actionId, item);
      }
    } else if (event.type === 'approval/requested') {
      const approval = event.payload?.approval;
      if (approval) {
        approvalMap.set(approval.approvalId, {
          approvalId: approval.approvalId, actionId: approval.actionId, status: approval.status, decision: approval.decision,
          start: at, end: null, fingerprint: approval.actionFingerprint, policyVersion: approval.policyVersion,
        });
        const actionItem = actionMap.get(approval.actionId);
        if (actionItem) actionItem.approvalId = approval.approvalId;
      }
    } else if (event.type === 'approval/decided' || event.type === 'approval/invalidated') {
      const approval = event.payload?.approval;
      if (approval) {
        const item = approvalMap.get(approval.approvalId) ?? { approvalId: approval.approvalId, actionId: approval.actionId, start: at, end: null };
        item.status = approval.status; item.decision = approval.decision ?? null; item.decidedBy = approval.decidedBy ?? null;
        if (event.type === 'approval/decided' || event.type === 'approval/invalidated') item.end = at;
        approvalMap.set(approval.approvalId, item);
      }
    } else if (event.type === 'interruption/created') {
      const interruption = event.payload?.interruption;
      if (interruption) interruptionMap.set(interruption.interruptionId, {
        interruptionId: interruption.interruptionId, kind: interruption.kind, reason: interruption.reason,
        status: interruption.status, stepId: interruption.stepId ?? null, start: at, end: null,
      });
    } else if (event.type === 'interruption/resolved' || event.type === 'interruption/cancelled') {
      const interruption = event.payload?.interruption;
      if (interruption) {
        const item = interruptionMap.get(interruption.interruptionId) ?? { interruptionId: interruption.interruptionId, kind: interruption.kind, start: at, end: null };
        item.status = interruption.status; item.end = at; interruptionMap.set(interruption.interruptionId, item);
      }
    } else if (event.type === 'run/resume_requested') {
      if (resumeStart === null) resumeStart = at;
    } else if (event.type === 'run/resumed') {
      if (resumeStart !== null) {
        spans.push({ kind: 'resume', name: 'resume', start: resumeStart, end: at, ms: spanMs(resumeStart, at) });
        resumeStart = null;
      }
    } else if (event.type === 'child/requested') {
      const req = event.payload?.childRequest;
      if (req) spans.push({ kind: 'child_request', name: `child ${req.objective ?? ''}`.slice(0, 120), requestId: req.requestId, childRunId: req.childRunId ?? null, start: at, end: null, status: req.status });
    } else if (event.type === 'child/result_recorded') {
      const result = event.payload?.childResult;
      if (result) spans.push({ kind: 'child_result', name: `child result ${result.status}`, childRunId: result.childRunId, requestId: result.requestId ?? null, start: at, end: at, ms: 0, status: result.status });
    }
  }
  for (const [stepId, item] of stepMap) {
    spans.push({
      kind: 'model', name: `${item.kind} step ${item.sequence ?? ''}`.trim(), stepId, stepKind: item.kind,
      start: item.start, end: item.end, ms: spanMs(item.start, item.end), status: item.status,
    });
  }
  for (const item of actionMap.values()) {
    spans.push({
      kind: 'action', name: item.tool, actionId: item.actionId, stepId: item.stepId, approvalId: item.approvalId,
      start: item.start, end: item.end, ms: spanMs(item.start, item.end), status: item.status,
    });
  }
  for (const item of approvalMap.values()) {
    spans.push({
      kind: 'approval', name: `approval ${item.status}`, approvalId: item.approvalId, actionId: item.actionId,
      status: item.status, decision: item.decision ?? null, decidedBy: item.decidedBy ?? null,
      start: item.start, end: item.end, ms: spanMs(item.start, item.end),
    });
  }
  for (const item of interruptionMap.values()) {
    spans.push({
      kind: 'interruption', name: item.kind, interruptionId: item.interruptionId, reason: item.reason,
      status: item.status, stepId: item.stepId, start: item.start, end: item.end, ms: spanMs(item.start, item.end),
    });
  }
  spans.sort((a, b) => (a.start ?? 0) - (b.start ?? 0) || String(a.kind).localeCompare(String(b.kind)));
  return spans;
}

/** 单 Run 事件时间线（只保留观测/排障字段，不含密钥与完整模型正文）。 */
export function buildRunTimeline({ events = [] } = {}) {
  const list = Array.isArray(events) ? events : [];
  return list.map((event) => {
    const payload = event.payload ?? {};
    const out = { sequence: event.sequence, eventId: event.eventId, type: event.type, occurredAt: event.occurredAt, runId: event.runId ?? null };
    if (event.stepId) out.stepId = event.stepId;
    if (event.actionId) out.actionId = event.actionId;
    if (event.observationId) out.observationId = event.observationId;
    if (event.type.startsWith('run/')) out.status = payload.run?.status ?? null;
    if (payload.interruption) out.interruption = { interruptionId: payload.interruption.interruptionId, kind: payload.interruption.kind, status: payload.interruption.status, reason: payload.interruption.reason };
    if (payload.approval) out.approval = { approvalId: payload.approval.approvalId, actionId: payload.approval.actionId, status: payload.approval.status, decision: payload.approval.decision ?? null, decidedBy: payload.approval.decidedBy ?? null };
    if (payload.resumeRequest) out.resumeRequest = { resumeRequestId: payload.resumeRequest.resumeRequestId, status: payload.resumeRequest.status, source: payload.resumeRequest.source, idempotencyKey: payload.resumeRequest.idempotencyKey };
    if (payload.childRequest) out.childRequest = { requestId: payload.childRequest.requestId, childRunId: payload.childRequest.childRunId ?? null, objective: payload.childRequest.objective, status: payload.childRequest.status };
    if (payload.childResult) out.childResult = { childRunId: payload.childResult.childRunId, requestId: payload.childResult.requestId ?? null, status: payload.childResult.status, summary: String(payload.childResult.summary ?? '').slice(0, 300) };
    if (event.type === 'checkpoint/created') out.checkpointId = payload.checkpoint?.checkpointId ?? null;
    return out;
  });
}

/** 读取成员目录全部 Run 并构建 Parent/Child 树与 trace spans（只读；损坏日志作为诊断节点返回，不静默忽略）。 */
export function buildRunTree({ memberDir, sessionId = null, runId: rootRunId = null } = {}) {
  const files = listRunLogFiles(memberDir);
  const nodes = new Map();
  const diagnostics = [];
  for (const info of files) {
    const log = inspectRunEventLog({ memberDir: info.memberDir, sessionId: info.sessionId, runId: info.runId });
    if (!log.ok) {
      diagnostics.push({ code: log.code, sessionId: info.sessionId, runId: info.runId, error: log.detail ?? log.error ?? null });
      continue;
    }
    let projection;
    try { projection = buildRunProjection(log.events); } catch (error) {
      diagnostics.push({ code: error?.code ?? 'RUN_PROJECTION_FAILED', sessionId: info.sessionId, runId: info.runId, error: String(error?.message ?? error) });
      continue;
    }
    const created = log.events.find((e) => e.type === 'run/created');
    const node = {
      runId: info.runId, sessionId: info.sessionId, memberDir: info.memberDir,
      run: projection.run, status: projection.status, waitingReason: projection.waitingReason ?? null,
      kind: projection.run?.kind ?? 'primary', parentRunId: projection.run?.parentRunId ?? null,
      parentStepId: projection.run?.parentStepId ?? null, childRequestId: projection.run?.childRequestId ?? null,
      createdAt: projection.run?.createdAt ?? null, updatedAt: projection.updatedAt ?? null,
      request: created?.payload?.request ?? null,
      interruptions: (projection.interruptionOrder ?? []).map((id) => projection.interruptions[id]).filter(Boolean),
      approvals: (projection.approvalOrder ?? []).map((id) => projection.approvals[id]).filter(Boolean),
      resumeRequests: (projection.resumeRequestOrder ?? []).map((id) => projection.resumeRequests[id]).filter(Boolean),
      childRequests: (projection.childRequestOrder ?? []).map((id) => projection.childRequests[id]).filter(Boolean),
      childResults: (projection.childResultOrder ?? []).map((id) => projection.childResults[id]).filter(Boolean),
      observations: (projection.observationOrder ?? []).map((id) => projection.observations[id]).filter(Boolean),
      spans: buildRunSpans({ events: log.events, runId: info.runId }),
      timeline: buildRunTimeline({ events: log.events }),
      unifiedTrace: buildUnifiedTrace({ events: log.events, runId: info.runId }),
      children: [],
    };
    nodes.set(info.runId, node);
  }
  for (const node of nodes.values()) {
    if (node.parentRunId && nodes.has(node.parentRunId)) nodes.get(node.parentRunId).children.push(node);
  }
  const roots = [...nodes.values()].filter((node) => {
    if (node.parentRunId && nodes.has(node.parentRunId)) return false;
    if (rootRunId) return node.runId === rootRunId;
    if (sessionId) return node.sessionId === sessionId;
    return true;
  });
  for (const node of nodes.values()) node.children.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  return { roots, all: [...nodes.values()], diagnostics };
}

// ===== Phase 6.3：统一 Span Trace（只读诊断投影，Event Log 仍是唯一事实源）=====

function spanTime(event) {
  const value = event?.occurredAt ?? event?.timestamp ?? event?.at ?? null;
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

/** 稳定 spanId：同 kind+业务键永远得到同一值，不随机、不依赖查询次数。 */
function stableSpanId(traceId, kind, businessKey) {
  return `sp-${crypto.createHash('sha256').update(`${traceId}|${kind}|${businessKey}`).digest('hex').slice(0, 16)}`;
}

const SAFE_ATTRIBUTE_KEYS = new Set([
  'stepId', 'actionId', 'observationId', 'approvalId', 'childRunId', 'modelGenerationId',
  'modelRequestId', 'contextProjectionId', 'model', 'provider', 'finishReason', 'tool', 'status',
  'decision', 'decidedBy', 'fingerprint', 'sequence', 'step', 'kind', 'runId', 'requestId',
  'projectionId', 'estimatedTokens', 'selectedCount', 'omittedCount', 'version',
]);

function safeAttributes(event) {
  const payload = event?.payload ?? {};
  const attrs = {};
  for (const key of SAFE_ATTRIBUTE_KEYS) {
    const value = payload[key] ?? event?.[key];
    if (value === null || value === undefined) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') attrs[key] = value;
  }
  // usage 只保留计数，不带正文。
  const usage = payload.usage ?? event?.usage;
  if (usage && typeof usage === 'object') {
    attrs.usage = {
      prompt_tokens: Number.isFinite(Number(usage.prompt_tokens)) ? Number(usage.prompt_tokens) : null,
      completion_tokens: Number.isFinite(Number(usage.completion_tokens)) ? Number(usage.completion_tokens) : null,
      total_tokens: Number.isFinite(Number(usage.total_tokens)) ? Number(usage.total_tokens) : null,
    };
  }
  return attrs;
}

/**
 * 从单个 Run 的 Event Log 构建统一 Span 树。
 * 返回 { traceId, rootSpanId, spans, incomplete, links }。
 * 不修改事件、不发请求、不写任何状态；Span ID 稳定可重建。
 */
export function buildUnifiedTrace({ events = [], runId = null } = {}) {
  const list = Array.isArray(events) ? events.filter((e) => e && typeof e === 'object') : [];
  const traceId = runId ?? list.find((e) => e.type === 'run/created')?.runId ?? list[0]?.runId ?? 'unknown';
  const rootSpanId = stableSpanId(traceId, 'run', traceId);
  const spans = [];
  const incomplete = [];
  const put = (span) => spans.push(span);

  // run span（根）
  const runCreated = list.find((e) => e.type === 'run/created');
  const runEnd = [...list].reverse().find((e) => ['run/completed', 'run/failed', 'run/cancelled'].includes(e.type));
  const runStart = spanTime(runCreated) ?? spanTime(list[0]);
  const runEndMs = spanTime(runEnd);
  const runStatus = runEnd?.payload?.run?.status ?? (list.at(-1)?.payload?.run?.status ?? 'running');
  put({
    traceId, spanId: rootSpanId, parentSpanId: null, name: 'run', kind: 'run',
    startTime: runStart, endTime: runEndMs, status: runStatus,
    attributes: safeAttributes({ ...(runCreated ?? {}), payload: { ...(runCreated?.payload ?? {}), status: runStatus } }),
    links: [], runId: traceId,
  });
  if (!runEnd) incomplete.push({ kind: 'run', runId: traceId, reason: 'no_terminal_event' });

  const stepSpans = new Map();
  const actionSpans = new Map();
  const approvalSpans = new Map();
  const childLinks = [];
  let lastStepSpanForContext = rootSpanId;

  for (const event of list) {
    const at = spanTime(event);
    const type = event.type;
    const payload = event.payload ?? {};

    if (type === 'step/created' || type === 'step/started') {
      const step = payload.step;
      if (!step?.stepId) continue;
      const sid = stableSpanId(traceId, 'step', step.stepId);
      if (!stepSpans.has(step.stepId)) {
        stepSpans.set(step.stepId, {
          traceId, spanId: sid, parentSpanId: rootSpanId, name: `${step.kind} step ${step.sequence ?? ''}`.trim(),
          // step 用通用 kind 'step'（stepKind 保留原始类型）；model_generation 专指模型生成事件 span。
          kind: 'step', stepKind: step.kind,
          startTime: at, endTime: null, status: step.status ?? 'pending',
          attributes: safeAttributes(event), links: [], runId: traceId, stepId: step.stepId,
        });
        lastStepSpanForContext = sid;
      } else if (type === 'step/started') {
        const s = stepSpans.get(step.stepId);
        s.startTime = s.startTime ?? at; s.status = step.status ?? s.status;
      }
    } else if (['step/completed', 'step/failed', 'step/cancelled', 'step/skipped'].includes(type)) {
      const step = payload.step;
      if (step?.stepId && stepSpans.has(step.stepId)) {
        const s = stepSpans.get(step.stepId);
        s.endTime = at; s.status = step.status ?? s.status;
        Object.assign(s.attributes, safeAttributes(event));
      }
    } else if (type === 'context/projection') {
      const p = payload;
      const sid = stableSpanId(traceId, 'context_projection', p.projectionId ?? String(at));
      put({
        traceId, spanId: sid, parentSpanId: lastStepSpanForContext, name: 'context_projection', kind: 'context_projection',
        startTime: at, endTime: at, status: 'ok',
        attributes: {
          projectionId: p.projectionId ?? null, fingerprint: p.fingerprint ?? null,
          selectedCount: p.selectedCount ?? null, omittedCount: p.omittedCount ?? null, version: p.version ?? null,
        },
        links: [], runId: traceId, contextProjectionId: p.projectionId ?? null,
      });
    } else if (type === 'model/generation') {
      const p = payload;
      const sid = stableSpanId(traceId, 'model_generation', p.stepId ?? p.modelRequestId ?? String(at));
      const stepSpan = p.stepId && stepSpans.has(p.stepId) ? stepSpans.get(p.stepId) : null;
      put({
        traceId, spanId: sid, parentSpanId: stepSpan?.spanId ?? rootSpanId, name: 'model_generation', kind: 'model_generation',
        startTime: at, endTime: at, status: p.finishReason === 'error' ? 'error' : 'ok',
        attributes: safeAttributes(event),
        links: p.projectionId ? [{ traceId, spanId: stableSpanId(traceId, 'context_projection', p.projectionId), type: 'context_projection' }] : [],
        runId: traceId, stepId: p.stepId ?? null, modelGenerationId: p.modelRequestId ?? null,
        modelRequestId: p.modelRequestId ?? null, contextProjectionId: p.projectionId ?? null,
      });
    } else if (type === 'action/proposed') {
      const action = payload.action;
      if (!action?.actionId) continue;
      const sid = stableSpanId(traceId, 'action', action.actionId);
      const stepSpan = action.stepId && stepSpans.has(action.stepId) ? stepSpans.get(action.stepId) : null;
      actionSpans.set(action.actionId, {
        traceId, spanId: sid, parentSpanId: stepSpan?.spanId ?? rootSpanId, name: action.name ?? 'action', kind: 'action',
        startTime: at, endTime: null, status: action.status ?? 'proposed',
        attributes: safeAttributes(event), links: [], runId: traceId, actionId: action.actionId, stepId: action.stepId ?? null,
      });
    } else if (['action/awaiting_approval', 'action/dispatched', 'action/result_persisted', 'action/outcome_unknown', 'action/not_dispatched', 'action/cancelled'].includes(type)) {
      const action = payload.action;
      if (action?.actionId && actionSpans.has(action.actionId)) {
        const s = actionSpans.get(action.actionId);
        s.status = action.status ?? s.status;
        if (['succeeded', 'failed_confirmed', 'not_dispatched', 'cancelled', 'outcome_unknown'].includes(action.status)) s.endTime = at;
        Object.assign(s.attributes, safeAttributes(event));
      }
    } else if (type === 'approval/requested') {
      const approval = payload.approval;
      if (!approval?.approvalId) continue;
      const sid = stableSpanId(traceId, 'approval', approval.approvalId);
      const actionSpan = approval.actionId && actionSpans.has(approval.actionId) ? actionSpans.get(approval.actionId) : null;
      approvalSpans.set(approval.approvalId, {
        traceId, spanId: sid, parentSpanId: actionSpan?.spanId ?? rootSpanId, name: 'approval', kind: 'approval',
        startTime: at, endTime: null, status: approval.status ?? 'pending',
        attributes: safeAttributes(event), links: [], runId: traceId, approvalId: approval.approvalId, actionId: approval.actionId ?? null,
      });
      // D4：policy_evaluation span —— 审批请求是策略评估的真实结果（require_approval）。
      const policySid = stableSpanId(traceId, 'policy_evaluation', `${approval.actionId ?? approval.approvalId}:require_approval`);
      put({
        traceId, spanId: policySid, parentSpanId: actionSpan?.spanId ?? rootSpanId,
        name: 'policy_evaluation', kind: 'policy_evaluation',
        startTime: at, endTime: at, status: 'ok',
        attributes: {
          actionId: approval.actionId ?? null, approvalId: approval.approvalId,
          effect: 'require_approval', policyVersion: approval.policyVersion ?? null,
          actionFingerprint: approval.actionFingerprint ?? null,
        },
        links: [{ traceId, spanId: sid, type: 'approval' }], runId: traceId,
        actionId: approval.actionId ?? null, approvalId: approval.approvalId,
      });
      approvalSpans.get(approval.approvalId).links.push({ traceId, spanId: policySid, type: 'policy_evaluation' });
    } else if (type === 'approval/decided' || type === 'approval/invalidated') {
      const approval = payload.approval;
      if (approval?.approvalId && approvalSpans.has(approval.approvalId)) {
        const s = approvalSpans.get(approval.approvalId);
        s.status = approval.status ?? s.status; s.endTime = at;
        Object.assign(s.attributes, safeAttributes(event));
        // decision/decidedBy 嵌在 payload.approval 内，单独提取安全字段。
        for (const key of ['decision', 'decidedBy', 'status']) {
          if (approval[key] !== undefined) s.attributes[key] = approval[key];
        }
      }
    } else if (type === 'observation/created' || type === 'observation/recorded') {
      const obs = payload.observation;
      if (!obs?.observationId) continue;
      const sid = stableSpanId(traceId, 'observation', obs.observationId);
      const actionSpan = obs.actionId && actionSpans.has(obs.actionId) ? actionSpans.get(obs.actionId) : null;
      put({
        traceId, spanId: sid, parentSpanId: actionSpan?.spanId ?? rootSpanId, name: 'observation', kind: 'observation',
        startTime: at, endTime: at, status: 'ok', attributes: safeAttributes(event), links: [],
        runId: traceId, observationId: obs.observationId, actionId: obs.actionId ?? null,
      });
      // D4：策略拒绝（TOOL_POLICY_DENIED / APPROVAL_INVALID 等）→ policy_evaluation span（真实派发前拒绝证据）。
      const obsText = typeof obs?.payload?.text === 'string' ? obs.payload.text : '';
      const policyMatch = /^(TOOL_POLICY_DENIED|APPROVAL_INVALID|APPROVAL_NOT_APPROVED|APPROVAL_FINGERPRINT_MISMATCH|APPROVAL_ACTION_MISMATCH)(?::([^:]*))?/.exec(obsText);
      if (policyMatch) {
        put({
          traceId, spanId: stableSpanId(traceId, 'policy_evaluation', `${obs.actionId ?? obs.observationId}:deny`),
          parentSpanId: actionSpan?.spanId ?? rootSpanId, name: 'policy_evaluation', kind: 'policy_evaluation',
          startTime: at, endTime: at, status: 'denied',
          attributes: {
            actionId: obs.actionId ?? null, observationId: obs.observationId,
            effect: 'deny', policyCode: policyMatch[1],
            reason: (policyMatch[2] ?? '').slice(0, 120),
          },
          links: actionSpan ? [{ traceId, spanId: actionSpan.spanId, type: 'action' }] : [],
          runId: traceId, actionId: obs.actionId ?? null,
        });
      }
    } else if (type === 'interruption/created') {
      const it = payload.interruption;
      if (!it?.interruptionId) continue;
      const sid = stableSpanId(traceId, 'interruption', it.interruptionId);
      const approvalId = it.payload?.approvalId ?? null;
      const itLinks = approvalId ? [{ traceId, spanId: stableSpanId(traceId, 'approval', approvalId), type: 'approval' }] : [];
      put({
        traceId, spanId: sid, parentSpanId: rootSpanId, name: it.kind ?? 'interruption', kind: 'interruption',
        startTime: at, endTime: null, status: it.status ?? 'pending',
        attributes: { ...safeAttributes(event), ...(approvalId ? { approvalId } : {}) }, links: itLinks, runId: traceId,
      });
      // D4：Approval ↔ Interruption 双向 link（等待对象绑定该审批）。
      if (approvalId && approvalSpans.has(approvalId)) {
        approvalSpans.get(approvalId).links.push({ traceId, spanId: sid, type: 'interruption' });
      }
    } else if (type === 'run/resume_requested' || type === 'run/resumed') {
      const sid = stableSpanId(traceId, 'resume', 'main');
      let s = spans.find((x) => x.spanId === sid);
      if (!s) {
        s = { traceId, spanId: sid, parentSpanId: rootSpanId, name: 'resume', kind: 'resume', startTime: at, endTime: null, status: 'pending', attributes: {}, links: [], runId: traceId };
        spans.push(s);
      }
      if (type === 'run/resumed') { s.endTime = at; s.status = 'ok'; }
    } else if (type === 'child/requested') {
      const req = payload.childRequest;
      if (!req) continue;
      const childRunId = req.childRunId ?? null;
      if (childRunId) childLinks.push({ traceId: childRunId, spanId: stableSpanId(childRunId, 'run', childRunId), type: 'child_run', runId: childRunId });
      put({
        traceId, spanId: stableSpanId(traceId, 'child_run', req.requestId ?? String(at)), parentSpanId: rootSpanId,
        name: 'child_run', kind: 'child_run', startTime: at, endTime: null, status: req.status ?? 'pending',
        attributes: { requestId: req.requestId ?? null, childRunId }, links: childLinks.slice(-1), runId: traceId, childRunId,
      });
    }
  }

  for (const s of stepSpans.values()) put(s);
  for (const s of actionSpans.values()) put(s);
  for (const s of approvalSpans.values()) put(s);

  // 无终态事件的 span 明确标记 incomplete，不伪装 completed。
  for (const s of spans) {
    if (s.endTime === null && s.kind !== 'run' && s.kind !== 'child_run') incomplete.push({ kind: s.kind, spanId: s.spanId, reason: 'no_terminal_event' });
  }

  spans.sort((a, b) => (a.startTime ?? 0) - (b.startTime ?? 0) || a.kind.localeCompare(b.kind) || a.spanId.localeCompare(b.spanId));
  return { traceId, rootSpanId, spans, incomplete, links: childLinks };
}
