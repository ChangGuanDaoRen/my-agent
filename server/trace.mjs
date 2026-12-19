// Trace 摘要：把一轮的版本化事件 + Turn Journal 合成 span 与性能摘要（只读；不含密钥/正文）。
// span 类型：turn / model（每步模型请求）/ tool（按 callId 配对）/ compact（压缩）。
import fs from 'node:fs';
import path from 'node:path';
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
