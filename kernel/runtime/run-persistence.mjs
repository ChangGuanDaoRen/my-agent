// RunPersistence：把 Coordinator/ActionExecutor 的领域对象变化写入 Run Event Log，
// 并维护可丢弃的 projection.json 缓存。事件日志是唯一事实来源；projection 写失败不反向污染事件。
import { newEventId } from '../domain/ids.mjs';
import { createDomainEvent, validateDomainEvent } from '../domain/events.mjs';
import { assertDomainId, assertSessionId, assertMemberId } from '../domain/ids.mjs';
import {
  createRunEventStore, readRunEventLog, inspectRunEventLog, runEventLogFile,
} from './event-store.mjs';
import {
  emptyRunProjection, applyRunEvent, saveRunProjection, projectionFile,
  readOrRebuildRunProjection, projectionSummary,
} from './run-projection.mjs';

function nowIso() { return new Date().toISOString(); }

function cleanRefs(refs = {}) {
  const out = {};
  for (const key of ['turnId', 'taskId', 'runId', 'stepId', 'actionId', 'observationId', 'providerCallId', 'correlationId', 'causationId']) {
    if (refs[key] !== undefined && refs[key] !== null && refs[key] !== '') out[key] = refs[key];
  }
  return out;
}

export function createRunPersistence({
  memberDir, memberId, sessionId, runId, turnId = null, taskId = null,
  projection = null, eventStore = null,
} = {}) {
  assertMemberId(memberId);
  assertSessionId(sessionId);
  assertDomainId('run', runId);
  const store = eventStore ?? createRunEventStore({ memberDir, memberId, sessionId, runId });
  let localProjection = projection ? JSON.parse(JSON.stringify(projection)) : emptyRunProjection();
  if (localProjection.runId && localProjection.runId !== runId) {
    throw Object.assign(new Error(`RUN_PERSISTENCE_PROJECTION_MISMATCH:${localProjection.runId}!=${runId}`), { code: 'RUN_PERSISTENCE_PROJECTION_MISMATCH' });
  }
  const projectionWarnings = [];
  const appendedEvents = [];
  let appendChain = Promise.resolve();

  async function appendInternal(type, payload = {}, refs = {}, options = {}) {
    const base = {
      type,
      payload,
      ...cleanRefs({ turnId, taskId, runId, ...refs }),
    };
    const eventId = options.eventId ?? newEventId();
    const occurredAt = options.occurredAt ?? nowIso();
    const expectedSequence = localProjection.lastEventSequence + 1;
    const candidate = validateDomainEvent(createDomainEvent({
      ...base,
      eventId,
      schemaVersion: 1,
      sequence: expectedSequence,
      occurredAt,
      memberId,
      sessionId,
      runId,
    }, { now: occurredAt }));
    // 先纯函数验证 Projection 转换，避免把 reducer 不接受的非法事件写进权威日志。
    const nextProjection = applyRunEvent(localProjection, candidate);
    const appended = await store.append(candidate);
    // 事件日志中若已有相同 eventId（幂等重放），以 store 返回事件与本地投影校准。
    const committed = appended.event;
    if (!appended.duplicate) {
      localProjection = nextProjection;
      appendedEvents.push(committed);
    } else if (committed.sequence > localProjection.lastEventSequence) {
      localProjection = applyRunEvent(localProjection, committed);
    }
    // Projection 是可重建缓存：事件日志每次 fsync；projection.json 仅在关键边界/显式要求时原子写回。
    const milestone = options.saveProjection === true || (options.saveProjection !== false && [
      'run/created', 'run/started', 'run/queued', 'run/waiting', 'run/interrupted', 'run/resumed',
      'run/completed', 'run/failed', 'run/cancelled', 'checkpoint/created', 'recovery/applied',
      'interruption/created', 'interruption/resolved', 'interruption/cancelled',
      'approval/requested', 'approval/decided', 'approval/invalidated',
      'run/resume_requested', 'run/resume_applied', 'run/resume_rejected', 'child/requested', 'child/result_recorded', 'child/cancelled',
    ].includes(type));
    if (!appended.duplicate && milestone) {
      try {
        saveRunProjection({ memberDir, sessionId, runId, projection: localProjection });
      } catch (error) {
        projectionWarnings.push({ code: 'RUN_PROJECTION_WRITE_FAILED', error: String(error?.message ?? error), at: nowIso() });
      }
    }
    return { event: committed, duplicate: appended.duplicate === true, projection: localProjection };
  }

  // 同 Run 事件写入/投影更新/缓存写入串行化（并行只读工具会并发触发回调）。
  function append(type, payload = {}, refs = {}, options = {}) {
    const next = appendChain.then(() => appendInternal(type, payload, refs, options), () => appendInternal(type, payload, refs, options));
    appendChain = next.then(() => undefined, () => undefined);
    return next;
  }

  function refsForEntity(entity, extra = {}) {
    if (!entity || typeof entity !== 'object') return cleanRefs({ turnId, taskId, ...extra });
    const refs = { turnId, taskId, ...extra };
    if (entity.runId) refs.runId = entity.runId;
    if (entity.stepId) refs.stepId = entity.stepId;
    if (entity.actionId) refs.actionId = entity.actionId;
    if (entity.observationId) refs.observationId = entity.observationId;
    if (entity.providerCallId) refs.providerCallId = entity.providerCallId;
    return cleanRefs(refs);
  }

  return {
    memberDir, memberId, sessionId, runId, turnId, taskId,
    eventStore: store,
    eventLogFile: runEventLogFile(memberDir, sessionId, runId),
    projectionFile: projectionFile(memberDir, sessionId, runId),
    get projection() { return localProjection; },
    get appendedEvents() { return appendedEvents; },
    get projectionWarnings() { return projectionWarnings; },
    append,
    recordRun(run, type) {
      return append(type, { run }, refsForEntity(run));
    },
    recordStep(step, type) {
      return append(type, { step }, refsForEntity(step));
    },
    recordGeneration(step, info = {}) {
      const payload = {
        step,
        model: info.model ?? null,
        provider: info.provider ?? null,
        finishReason: info.finishReason ?? null,
        usage: info.usage ?? null,
        textChars: Number.isInteger(info.textChars) ? info.textChars : null,
        hasToolCalls: info.hasToolCalls === true,
        completedAt: info.completedAt ?? nowIso(),
      };
      return append('model/generation_completed', payload, refsForEntity(step));
    },
    recordAction(action, type, extra = {}) {
      const payload = { action, ...(extra && typeof extra === 'object' ? extra : {}) };
      return append(type, payload, refsForEntity(action, { actionId: action.actionId, providerCallId: action.providerCallId ?? undefined }));
    },
    recordObservation(observation) {
      return append('observation/recorded', { observation }, refsForEntity(observation, {
        observationId: observation.observationId,
        actionId: observation.actionId ?? undefined,
        stepId: observation.stepId ?? undefined,
        providerCallId: observation.metadata?.providerCallId ?? undefined,
      }));
    },
    recordCheckpoint(checkpoint, extra = {}) {
      return append('checkpoint/created', { checkpoint, ...(extra || {}) }, cleanRefs({ turnId, taskId, runId }));
    },
    recordRecovery(recovery) {
      return append('recovery/applied', { recovery }, cleanRefs({ turnId, taskId, runId }));
    },
    recordInterruption(interruption, type = 'interruption/created') {
      return append(type, { interruption }, cleanRefs({ turnId, taskId, runId, stepId: interruption.stepId ?? undefined }));
    },
    recordApproval(approval, type = 'approval/requested') {
      return append(type, { approval }, cleanRefs({ turnId, taskId, runId, stepId: approval.stepId, actionId: approval.actionId }));
    },
    recordResumeRequest(resumeRequest, type = 'run/resume_requested') {
      return append(type, { resumeRequest }, cleanRefs({ turnId, taskId, runId, interruptionId: resumeRequest.interruptionId }));
    },
    recordChildRequest(childRequest) {
      return append('child/requested', { childRequest }, cleanRefs({ turnId, taskId, runId, stepId: childRequest.parentStepId }));
    },
    recordChildResult(childResult) {
      return append('child/result_recorded', { childResult }, cleanRefs({ turnId, taskId, runId, stepId: childResult.parentStepId ?? undefined }));
    },
    async readLog() { return readRunEventLog({ memberDir, sessionId, runId }); },
    inspectLog() { return inspectRunEventLog({ memberDir, sessionId, runId }); },
    readProjectionView() { return readOrRebuildRunProjection({ memberDir, sessionId, runId }); },
    summary() { return projectionSummary(localProjection); },
  };
}
