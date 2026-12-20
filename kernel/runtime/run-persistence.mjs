// RunPersistence：把 Coordinator/ActionExecutor 的领域对象变化写入 Run Event Log，
// 并维护可丢弃的 projection.json 缓存。事件日志是唯一事实来源；projection 写失败不反向污染事件。
// P0-1：所有写入统一经 withRunMutation 事务（Run 事件锁内读取最新日志 → 重建最新 Projection →
// 校验转换 → 锁内分配序号 → 追加 JSONL + fsync → 更新内存 Projection → 原子写回缓存 → 释放锁）。
import { newEventId, assertSessionId, assertMemberId, assertDomainId } from '../domain/ids.mjs';
import {
  createRunEventStore, readRunEventLog, inspectRunEventLog, runEventLogFile,
} from './event-store.mjs';
import { withRunMutation } from './run-mutation.mjs';
import { verifyRunOwnershipFence } from './run-owner.mjs';
import {
  emptyRunProjection, saveRunProjection, projectionFile,
  readOrRebuildRunProjection, projectionSummary,
} from './run-projection.mjs';

function nowIso() { return new Date().toISOString(); }

const MILESTONE_EVENT_TYPES = new Set([
  'run/created', 'run/started', 'run/queued', 'run/waiting', 'run/interrupted', 'run/resumed',
  'run/completed', 'run/failed', 'run/cancelled', 'checkpoint/created', 'recovery/applied',
  'interruption/created', 'interruption/resolved', 'interruption/cancelled',
  'approval/requested', 'approval/decided', 'approval/invalidated',
  'run/resume_requested', 'run/resume_applied', 'run/resume_rejected',
  'child/requested', 'child/result_recorded', 'child/cancelled',
]);

function cleanRefs(refs = {}) {
  const out = {};
  for (const key of ['turnId', 'taskId', 'runId', 'stepId', 'actionId', 'observationId', 'providerCallId', 'correlationId', 'causationId']) {
    if (refs[key] !== undefined && refs[key] !== null && refs[key] !== '') out[key] = refs[key];
  }
  return out;
}

export function createRunPersistence({
  memberDir, memberId, sessionId, runId, turnId = null, taskId = null,
  projection = null, eventStore = null, owner = null,
} = {}) {
  assertMemberId(memberId);
  assertSessionId(sessionId);
  assertDomainId('run', runId);
  const fenceOwner = owner && typeof owner === 'object' && typeof owner.ownerId === 'string' && owner.ownerId ? owner : null;
  const assertWriteFence = () => {
    if (!fenceOwner) return;
    const report = verifyRunOwnershipFence({ memberDir, sessionId, runId, owner: fenceOwner });
    if (!report.ok) {
      throw Object.assign(new Error(`${report.code}:${report.error ?? report.code}`), { code: report.code, currentOwner: report.currentOwner ?? null });
    }
  };
  const store = eventStore ?? createRunEventStore({ memberDir, memberId, sessionId, runId });
  let localProjection = projection ? JSON.parse(JSON.stringify(projection)) : emptyRunProjection();
  if (localProjection.runId && localProjection.runId !== runId) {
    throw Object.assign(new Error(`RUN_PERSISTENCE_PROJECTION_MISMATCH:${localProjection.runId}!=${runId}`), { code: 'RUN_PERSISTENCE_PROJECTION_MISMATCH' });
  }
  const projectionWarnings = [];
  const appendedEvents = [];

  function maybeSaveProjection(type, options = {}) {
    if (options && options.saveProjection === false) return;
    const milestone = (options && options.saveProjection === true) || MILESTONE_EVENT_TYPES.has(type);
    if (!milestone) return;
    if (!localProjection.run) return;
    try {
      saveRunProjection({ memberDir, sessionId, runId, projection: localProjection });
    } catch (error) {
      projectionWarnings.push({ code: 'RUN_PROJECTION_WRITE_FAILED', error: String(error?.message ?? error), at: nowIso() });
    }
  }

  function mutationView(tx, defaultOptions = {}) {
    const view = {
      memberDir, memberId, sessionId, runId,
      lockHeld: tx.lockHeld,
      get projection() { return tx.projection; },
      get events() { return tx.events; },
      get lastSequence() { return tx.lastSequence; },
      get lastEventId() { return tx.lastEventId; },
      hasEventId: (eventId) => tx.hasEventId(eventId),
      findEvent: (eventId) => tx.findEvent(eventId),
      append(spec = {}, options = {}) {
        assertWriteFence();
        const mergedRefs = cleanRefs({ turnId, taskId, runId, ...(spec.refs ?? {}) });
        const eventId = spec.eventId ?? options.eventId ?? spec.refs?.eventId;
        const res = tx.append({
          type: spec.type, payload: spec.payload, refs: mergedRefs,
          eventId, occurredAt: spec.occurredAt ?? options.occurredAt, sequence: spec.sequence,
        });
        localProjection = tx.projection;
        if (!res.duplicate) {
          appendedEvents.push(res.event);
          maybeSaveProjection(spec.type, { ...defaultOptions, ...options });
        }
        return { ...res, projection: localProjection };
      },
    };
    return view;
  }

  /**
   * 单事件追加。可传 (type, payload, refs, options)，也可传 builder: async (mutation) => spec|null。
   * builder 返回 null 或 {duplicate:true} 时不写入；静态 payload 也会基于最新 Projection 重新校验转换。
   */
  async function append(typeOrBuilder, payload = {}, refs = {}, options = {}) {
    let result = null;
    await withRunMutation({ memberDir, memberId, sessionId, runId }, async (tx) => {
      assertWriteFence();
      const mutation = mutationView(tx, options);
      let spec;
      if (typeof typeOrBuilder === 'function') {
        spec = await typeOrBuilder(mutation);
        assertWriteFence();
        if (spec === null || spec === undefined) {
          localProjection = tx.projection;
          result = { ok: true, duplicate: true, skipped: true, event: null, entity: null, projection: localProjection };
          return;
        }
        if (spec.duplicate === true) {
          localProjection = tx.projection;
          result = { ok: true, duplicate: true, skipped: true, event: spec.event ?? null, entity: spec.entity ?? null, projection: localProjection };
          return;
        }
      } else {
        spec = {
          type: typeOrBuilder,
          payload,
          refs,
          eventId: options.eventId ?? refs?.eventId,
          occurredAt: options.occurredAt,
          sequence: options.sequence,
          saveProjection: options.saveProjection,
        };
      }
      const res = mutation.append(spec, options);
      result = { ...res, entity: spec.entity ?? null, projection: localProjection };
    });
    return result;
  }

  /** 多事件事务：fn(mutation) 在同一 Run 事件锁内执行，可连续 append 并读取最新 Projection。 */
  async function mutate(fn, options = {}) {
    if (typeof fn !== 'function') {
      throw Object.assign(new Error('RUN_MUTATION_INVALID:mutate 需要回调'), { code: 'RUN_MUTATION_INVALID' });
    }
    let result = null;
    await withRunMutation({ memberDir, memberId, sessionId, runId }, async (tx) => {
      assertWriteFence();
      const mutation = mutationView(tx, options);
      result = await fn(mutation);
      assertWriteFence();
    });
    return result;
  }

  function defineRecord(type, buildSpec, fallbackOptions = {}) {
    return (entityOrBuilder, extra) => append(async (mutation) => {
      const entity = typeof entityOrBuilder === 'function'
        ? await entityOrBuilder(mutation.projection, mutation)
        : entityOrBuilder;
      if (entity === null || entity === undefined) return null;
      if (entity.duplicate === true) return entity;
      const spec = buildSpec(entity, extra, mutation);
      if (!spec) return null;
      return { ...spec, type: spec.type ?? type, entity };
    }, {}, {}, fallbackOptions);
  }

  function refsForEntity(entity, extra = {}) {
    if (!entity || typeof entity !== 'object') return cleanRefs({ turnId, taskId, ...extra });
    const r = { turnId, taskId, ...extra };
    if (entity.runId) r.runId = entity.runId;
    if (entity.stepId) r.stepId = entity.stepId;
    if (entity.actionId) r.actionId = entity.actionId;
    if (entity.observationId) r.observationId = entity.observationId;
    if (entity.providerCallId) r.providerCallId = entity.providerCallId;
    return cleanRefs(r);
  }

  return {
    memberDir, memberId, sessionId, runId, turnId, taskId, owner: fenceOwner,
    eventStore: store,
    eventLogFile: runEventLogFile(memberDir, sessionId, runId),
    projectionFile: projectionFile(memberDir, sessionId, runId),
    get projection() { return localProjection; },
    get appendedEvents() { return appendedEvents; },
    get projectionWarnings() { return projectionWarnings; },
    append,
    mutate,
    recordRun(runOrBuilder, type) {
      return append(async (m) => {
        const run = typeof runOrBuilder === 'function' ? await runOrBuilder(m.projection, m) : runOrBuilder;
        if (run === null || run === undefined) return null;
        if (run.duplicate === true) return run;
        const refs = refsForEntity(run);
        return { type, payload: { run }, refs, entity: run };
      });
    },
    recordStep(stepOrBuilder, type) {
      return append(async (m) => {
        const step = typeof stepOrBuilder === 'function' ? await stepOrBuilder(m.projection, m) : stepOrBuilder;
        if (step === null || step === undefined) return null;
        if (step.duplicate === true) return step;
        return { type, payload: { step }, refs: refsForEntity(step), entity: step };
      });
    },
    recordGeneration(stepOrBuilder, info = {}) {
      return append(async (m) => {
        const step = typeof stepOrBuilder === 'function' ? await stepOrBuilder(m.projection, m) : stepOrBuilder;
        if (step === null || step === undefined) return null;
        if (step.duplicate === true) return step;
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
        return { type: 'model/generation_completed', payload, refs: refsForEntity(step), entity: step };
      });
    },
    recordAction(actionOrBuilder, type, extra = {}) {
      return append(async (m) => {
        const action = typeof actionOrBuilder === 'function' ? await actionOrBuilder(m.projection, m) : actionOrBuilder;
        if (action === null || action === undefined) return null;
        if (action.duplicate === true) return action;
        const extraObj = typeof extra === 'function' ? await extra(m.projection, m) : extra;
        const payload = { action, ...(extraObj && typeof extraObj === 'object' ? extraObj : {}) };
        const refs = refsForEntity(action, { actionId: action.actionId, providerCallId: action.providerCallId ?? undefined });
        return { type, payload, refs, entity: action };
      });
    },
    recordObservation(obsOrBuilder) {
      return append(async (m) => {
        const observation = typeof obsOrBuilder === 'function' ? await obsOrBuilder(m.projection, m) : obsOrBuilder;
        if (observation === null || observation === undefined) return null;
        if (observation.duplicate === true) return observation;
        const refs = refsForEntity(observation, {
          observationId: observation.observationId,
          actionId: observation.actionId ?? undefined,
          stepId: observation.stepId ?? undefined,
          providerCallId: observation.metadata?.providerCallId ?? undefined,
        });
        return { type: 'observation/recorded', payload: { observation }, refs, entity: observation };
      });
    },
    recordCheckpoint(checkpointOrBuilder, extra = {}) {
      return append(async (m) => {
        const checkpoint = typeof checkpointOrBuilder === 'function' ? await checkpointOrBuilder(m.projection, m) : checkpointOrBuilder;
        if (checkpoint === null || checkpoint === undefined) return null;
        const extraObj = typeof extra === 'function' ? await extra(m.projection, m) : extra;
        const refs = cleanRefs({ turnId, taskId, runId });
        return { type: 'checkpoint/created', payload: { checkpoint, ...(extraObj || {}) }, refs, entity: checkpoint };
      });
    },
    recordRecovery(recoveryOrBuilder) {
      return append(async (m) => {
        const recovery = typeof recoveryOrBuilder === 'function' ? await recoveryOrBuilder(m.projection, m) : recoveryOrBuilder;
        if (recovery === null || recovery === undefined) return null;
        return { type: 'recovery/applied', payload: { recovery }, refs: cleanRefs({ turnId, taskId, runId }) };
      });
    },
    recordInterruption(interruptionOrBuilder, type = 'interruption/created') {
      return append(async (m) => {
        const interruption = typeof interruptionOrBuilder === 'function' ? await interruptionOrBuilder(m.projection, m) : interruptionOrBuilder;
        if (interruption === null || interruption === undefined) return null;
        if (interruption.duplicate === true) return interruption;
        const refs = cleanRefs({ turnId, taskId, runId, stepId: interruption.stepId ?? undefined });
        return { type, payload: { interruption }, refs, entity: interruption };
      });
    },
    recordApproval(approvalOrBuilder, type = 'approval/requested') {
      return append(async (m) => {
        const approval = typeof approvalOrBuilder === 'function' ? await approvalOrBuilder(m.projection, m) : approvalOrBuilder;
        if (approval === null || approval === undefined) return null;
        if (approval.duplicate === true) return approval;
        const refs = cleanRefs({ turnId, taskId, runId, stepId: approval.stepId, actionId: approval.actionId });
        return { type, payload: { approval }, refs, entity: approval };
      });
    },
    recordResumeRequest(resumeRequestOrBuilder, type = 'run/resume_requested') {
      return append(async (m) => {
        const resumeRequest = typeof resumeRequestOrBuilder === 'function' ? await resumeRequestOrBuilder(m.projection, m) : resumeRequestOrBuilder;
        if (resumeRequest === null || resumeRequest === undefined) return null;
        if (resumeRequest.duplicate === true) return resumeRequest;
        const refs = cleanRefs({ turnId, taskId, runId, interruptionId: resumeRequest.interruptionId });
        return { type, payload: { resumeRequest }, refs, entity: resumeRequest };
      });
    },
    recordChildRequest(childRequestOrBuilder) {
      return append(async (m) => {
        const childRequest = typeof childRequestOrBuilder === 'function' ? await childRequestOrBuilder(m.projection, m) : childRequestOrBuilder;
        if (childRequest === null || childRequest === undefined) return null;
        if (childRequest.duplicate === true) return childRequest;
        const refs = cleanRefs({ turnId, taskId, runId, stepId: childRequest.parentStepId });
        return { type: 'child/requested', payload: { childRequest }, refs, entity: childRequest };
      });
    },
    recordChildResult(childResultOrBuilder) {
      return append(async (m) => {
        const childResult = typeof childResultOrBuilder === 'function' ? await childResultOrBuilder(m.projection, m) : childResultOrBuilder;
        if (childResult === null || childResult === undefined) return null;
        if (childResult.duplicate === true) return childResult;
        const refs = cleanRefs({ turnId, taskId, runId, stepId: childResult.parentStepId ?? undefined });
        return { type: 'child/result_recorded', payload: { childResult }, refs, entity: childResult };
      });
    },
    async readLog() { return readRunEventLog({ memberDir, sessionId, runId }); },
    inspectLog() { return inspectRunEventLog({ memberDir, sessionId, runId }); },
    readProjectionView() { return readOrRebuildRunProjection({ memberDir, sessionId, runId }); },
    summary() { return projectionSummary(localProjection); },
  };
}
