// Run Projection（Phase 3.1/3.2）：从 Run Event Log 纯函数重建的当前状态视图。
// projection.json 只是缓存，不是事实来源；损坏或落后时可从事件日志重建。
import fs from 'node:fs';
import path from 'node:path';
import { validateDomainEvent } from '../domain/events.mjs';
import {
  validateRun, validateStep, validateAction,
  validateObservation, validateCheckpoint,
} from '../domain/entities.mjs';
import {
  validateInterruption, validateApproval, validateResumeRequest,
  validateChildRunRequest, validateChildResult, transitionChildRunRequest, canTransitionApproval,
} from '../domain/interruptions.mjs';
import { canTransitionRun, canTransitionStep, canTransitionAction } from '../domain/states.mjs';
import { atomicWriteFileSync } from './fs-atomic.mjs';
import {
  inspectRunEventLog, readRunEventLog, runDir, runEventLogFile,
} from './event-store.mjs';

export const RUN_PROJECTION_VERSION = 1;

export const RUN_EVENT_TYPES = Object.freeze([
  'run/created',
  'run/queued',
  'run/started',
  'run/waiting',
  'run/interrupted',
  'run/resumed',
  'run/completed',
  'run/cancelling',
  'run/failed',
  'run/cancelled',
  'step/created',
  'step/started',
  'step/completed',
  'step/failed',
  'step/cancelled',
  'step/skipped',
  'step/waiting',
  'model/generation_completed',
  'action/proposed',
  'action/awaiting_approval',
  'action/dispatch_started',
  'action/dispatched',
  'action/not_dispatched',
  'action/outcome_unknown',
  'action/result_persisted',
  'observation/recorded',
  'checkpoint/created',
  'recovery/applied',
  'interruption/created',
  'interruption/resolved',
  'interruption/cancelled',
  'approval/requested',
  'approval/decided',
  'approval/invalidated',
  'run/resume_requested',
  'run/resume_applied',
  'run/resume_rejected',
  'child/requested',
  'child/result_recorded',
  'child/cancelled',
]);

export const RUN_EVENT_SET = new Set(RUN_EVENT_TYPES);

export const RUN_EVENT_STATUS = Object.freeze({
  'run/created': 'created',
  'run/queued': 'queued',
  'run/started': 'running',
  'run/waiting': 'waiting',
  'run/interrupted': 'interrupted',
  'run/resumed': 'running',
  'run/cancelling': 'cancelling',
  'run/completed': 'completed',
  'run/failed': 'failed',
  'run/cancelled': 'cancelled',
});

const STEP_EVENT_STATUS = Object.freeze({
  'step/created': null,
  'step/started': 'running',
  'step/completed': 'completed',
  'step/failed': 'failed',
  'step/cancelled': 'cancelled',
  'step/skipped': 'skipped',
  'step/waiting': 'waiting',
});

const ACTION_EVENT_STATUS = Object.freeze({
  'action/proposed': 'proposed',
  'action/awaiting_approval': 'awaiting_approval',
  'action/dispatch_started': 'dispatching',
  'action/dispatched': 'dispatched',
  'action/not_dispatched': 'not_dispatched',
  'action/outcome_unknown': 'outcome_unknown',
  'action/result_persisted': null,
});

const ACTION_NONTERMINAL = new Set(['proposed', 'awaiting_approval', 'authorized', 'dispatching', 'dispatched', 'outcome_unknown']);

function fail(code, message, details) {
  const error = new Error(`${code}:${message}`);
  error.code = code;
  if (details) error.details = details;
  return error;
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function projectionFile(memberDir, sessionId, runId) {
  return path.join(runDir(memberDir, sessionId, runId), 'projection.json');
}

export function emptyRunProjection() {
  return {
    schemaVersion: RUN_PROJECTION_VERSION,
    runId: null,
    memberId: null,
    sessionId: null,
    turnId: null,
    taskId: null,
    run: null,
    status: null,
    waitingReason: null,
    steps: {},
    stepOrder: [],
    actions: {},
    actionOrder: [],
    observations: {},
    observationOrder: [],
    generations: {},
    activeStepIds: [],
    activeStepId: null,
    pendingActions: [],
    pendingReconciliation: [],
    interruptions: {},
    interruptionOrder: [],
    pendingInterruptionId: null,
    approvals: {},
    approvalOrder: [],
    resumeRequests: {},
    resumeRequestOrder: [],
    childRequests: {},
    childRequestOrder: [],
    childResults: {},
    childResultOrder: [],
    lastEventSequence: 0,
    lastEventId: null,
    lastCheckpoint: null,
    checkpoints: [],
    recoveries: [],
    updatedAt: null,
  };
}

function recomputeActionLists(projection) {
  const pending = [];
  const reconciliation = [];
  for (const id of projection.actionOrder) {
    const action = projection.actions[id];
    if (!action) continue;
    if (action.status === 'outcome_unknown') reconciliation.push(action);
    else if (ACTION_NONTERMINAL.has(action.status)) pending.push(action);
  }
  projection.pendingActions = pending;
  projection.pendingReconciliation = reconciliation;
}

function activeStepIdOf(projection) {
  projection.activeStepId = projection.activeStepIds.length ? projection.activeStepIds[projection.activeStepIds.length - 1] : null;
}

function ensureUniqueStepSequence(projection, step) {
  for (const [id, existing] of Object.entries(projection.steps)) {
    if (id !== step.stepId && existing.sequence === step.sequence) {
      throw fail('RUN_PROJECTION_STEP_SEQUENCE_DUPLICATE', `Step sequence ${step.sequence} 已被 ${id} 占用`);
    }
  }
}

function applyRunSnapshot(projection, event, run) {
  const expectedTypeStatus = RUN_EVENT_STATUS[event.type] ?? null;
  if (event.runId !== undefined && event.runId !== run.runId) throw fail('RUN_PROJECTION_RUN_MISMATCH', `事件 runId ${event.runId} 与 Run ${run.runId} 不一致`);
  if (event.memberId !== run.memberId) throw fail('RUN_PROJECTION_MEMBER_MISMATCH', `事件 memberId ${event.memberId} 与 Run ${run.memberId} 不一致`);
  if (event.sessionId !== run.sessionId) throw fail('RUN_PROJECTION_SESSION_MISMATCH', `事件 sessionId ${event.sessionId} 与 Run ${run.sessionId} 不一致`);
  if (event.turnId !== undefined && event.turnId !== null && event.turnId !== run.turnId) {
    throw fail('RUN_PROJECTION_TURN_MISMATCH', `事件 turnId ${event.turnId} 与 Run ${run.turnId} 不一致`);
  }
  if (event.type === 'run/created') {
    if (projection.run || projection.runId) throw fail('RUN_PROJECTION_RUN_ALREADY_CREATED', 'run/created 只能出现一次');
    if (run.status !== 'created') throw fail('RUN_PROJECTION_RUN_EVENT_MISMATCH', `run/created 的快照状态必须是 created，实际 ${run.status}`);
  } else if (!RUN_EVENT_STATUS[event.type]) {
    throw fail('RUN_PROJECTION_NOT_RUN_EVENT', `${event.type} 不是 Run 生命周期事件`);
  } else if (!projection.run) {
    throw fail('RUN_PROJECTION_RUN_MISSING', `${event.type} 之前必须有 run/created`);
  } else {
    if (run.runId !== projection.run.runId) throw fail('RUN_PROJECTION_RUN_MISMATCH', 'Run ID 不能改变');
    if (run.sessionId !== projection.run.sessionId || run.memberId !== projection.run.memberId || run.turnId !== projection.run.turnId) {
      throw fail('RUN_PROJECTION_RUN_IDENTITY_CHANGED', 'Run 身份字段不能改变');
    }
    const expected = expectedTypeStatus;
    if (expected && run.status !== expected) {
      throw fail('RUN_PROJECTION_RUN_EVENT_MISMATCH', `${event.type} 的快照状态必须是 ${expected}，实际 ${run.status}`);
    }
    const old = projection.run;
    if (old.status !== run.status) {
      const options = event.type === 'run/resumed' ? { resume: true, waitingReason: run.waitingReason ?? undefined } : { waitingReason: run.waitingReason ?? undefined };
      if (!canTransitionRun(old.status, run.status, options)) {
        throw fail('RUN_PROJECTION_ILLEGAL_TRANSITION', `Run 状态不能从 ${old.status} 变为 ${run.status}（事件 ${event.type}）`);
      }
    } else if (event.type !== 'recovery/applied' && event.type !== 'run/cancelling') {
      throw fail('RUN_PROJECTION_DUPLICATE_STATE', `${event.type} 没有改变 Run 状态（仍为 ${run.status}）`);
    }
  }
  if (run.status === 'waiting' && !run.waitingReason) throw fail('RUN_PROJECTION_WAITING_REASON_REQUIRED', 'waiting Run 必须有 waitingReason');
  if (run.status !== 'waiting' && run.waitingReason) throw fail('RUN_PROJECTION_WAITING_REASON_MISMATCH', '非 waiting Run 不能有 waitingReason');
  projection.run = clone(run);
  projection.runId = run.runId;
  projection.memberId = run.memberId;
  projection.sessionId = run.sessionId;
  projection.turnId = run.turnId;
  projection.taskId = run.taskId ?? null;
  projection.status = run.status;
  projection.waitingReason = run.waitingReason ?? null;
  if (event.type === 'run/created') projection.createdAt = run.createdAt;
  projection.updatedAt = event.occurredAt ?? run.finishedAt ?? run.startedAt ?? run.createdAt ?? null;
}

function applyStepSnapshot(projection, event, step) {
  if (event.runId !== undefined && event.runId !== projection.runId) throw fail('RUN_PROJECTION_RUN_MISMATCH', `Step 事件 runId ${event.runId} 与 Projection ${projection.runId} 不一致`);
  if (step.runId !== projection.runId) throw fail('RUN_PROJECTION_RUN_MISMATCH', `Step.runId ${step.runId} 与 Projection ${projection.runId} 不一致`);
  const old = projection.steps[step.stepId] ?? null;
  const expected = STEP_EVENT_STATUS[event.type];
  if (event.type === 'step/created') {
    if (old) throw fail('RUN_PROJECTION_STEP_DUPLICATE', `Step 已存在：${step.stepId}`);
    if (step.status !== 'pending') throw fail('RUN_PROJECTION_STEP_EVENT_MISMATCH', `step/created 的 Step 状态必须是 pending，实际 ${step.status}`);
    ensureUniqueStepSequence(projection, step);
    projection.steps[step.stepId] = clone(step);
    projection.stepOrder.push(step.stepId);
    return;
  }
  if (expected && step.status !== expected) {
    throw fail('RUN_PROJECTION_STEP_EVENT_MISMATCH', `${event.type} 的 Step 状态必须是 ${expected}，实际 ${step.status}`);
  }
  if (old) {
    if (old.sequence !== step.sequence || old.kind !== step.kind || old.runId !== step.runId) {
      throw fail('RUN_PROJECTION_STEP_IDENTITY_CHANGED', `Step 身份字段不能改变：${step.stepId}`);
    }
    if (old.status !== step.status) {
      if (!canTransitionStep(old.status, step.status)) {
        throw fail('RUN_PROJECTION_ILLEGAL_TRANSITION', `Step ${step.stepId} 不能从 ${old.status} 变为 ${step.status}`);
      }
    } else if (event.type !== 'model/generation_completed') {
      throw fail('RUN_PROJECTION_DUPLICATE_STATE', `${event.type} 没有改变 Step 状态（${step.stepId} 仍为 ${step.status}）`);
    }
  } else {
    // 没有 step/created 时只允许从 step/started 重建，且状态必须 running；其他中间事件要求先有 Step。
    if (event.type !== 'step/started') throw fail('RUN_PROJECTION_STEP_MISSING', `${event.type} 之前必须有 step/created：${step.stepId}`);
    ensureUniqueStepSequence(projection, step);
    projection.stepOrder.push(step.stepId);
  }
  projection.steps[step.stepId] = clone(step);
  if (step.status === 'running') {
    if (!projection.activeStepIds.includes(step.stepId)) projection.activeStepIds.push(step.stepId);
  } else {
    projection.activeStepIds = projection.activeStepIds.filter((id) => id !== step.stepId);
  }
  activeStepIdOf(projection);
  projection.updatedAt = event.occurredAt ?? step.finishedAt ?? step.startedAt ?? projection.updatedAt;
}

function applyActionSnapshot(projection, event, action) {
  if (event.runId !== undefined && event.runId !== projection.runId) throw fail('RUN_PROJECTION_RUN_MISMATCH', `Action 事件 runId ${event.runId} 与 Projection ${projection.runId} 不一致`);
  if (action.runId !== projection.runId) throw fail('RUN_PROJECTION_RUN_MISMATCH', `Action.runId ${action.runId} 与 Projection ${projection.runId} 不一致`);
  if (!projection.steps[action.stepId]) throw fail('RUN_PROJECTION_STEP_MISSING', `Action 引用的 Step 不存在：${action.stepId}`);
  if (event.actionId !== undefined && event.actionId !== action.actionId) throw fail('RUN_PROJECTION_ACTION_MISMATCH', `事件 actionId ${event.actionId} 与 Action ${action.actionId} 不一致`);
  if (event.providerCallId !== undefined && action.providerCallId && event.providerCallId !== action.providerCallId) {
    throw fail('RUN_PROJECTION_PROVIDER_CALL_MISMATCH', '事件 providerCallId 与 Action 不一致');
  }
  const old = projection.actions[action.actionId] ?? null;
  const expected = ACTION_EVENT_STATUS[event.type];
  if (expected && action.status !== expected) {
    throw fail('RUN_PROJECTION_ACTION_EVENT_MISMATCH', `${event.type} 的 Action 状态必须是 ${expected}，实际 ${action.status}`);
  }
  if (event.type === 'action/proposed') {
    if (old) throw fail('RUN_PROJECTION_ACTION_DUPLICATE', `Action 已存在：${action.actionId}`);
    if (action.status !== 'proposed') throw fail('RUN_PROJECTION_ACTION_EVENT_MISMATCH', 'action/proposed 状态必须 proposed');
    projection.actions[action.actionId] = clone(action);
    projection.actionOrder.push(action.actionId);
  } else {
    if (!old) throw fail('RUN_PROJECTION_ACTION_MISSING', `${event.type} 之前必须有 action/proposed：${action.actionId}`);
    if (old.runId !== action.runId || old.stepId !== action.stepId || old.providerCallId !== action.providerCallId) {
      throw fail('RUN_PROJECTION_ACTION_IDENTITY_CHANGED', `Action 身份字段不能改变：${action.actionId}`);
    }
    if (event.type === 'action/result_persisted') {
      if (!['succeeded', 'failed_confirmed', 'not_dispatched', 'cancelled'].includes(action.status)) {
        throw fail('RUN_PROJECTION_ACTION_EVENT_MISMATCH', `action/result_persisted 需要 Action 终态，实际 ${action.status}`);
      }
    }
    if (old.status !== action.status) {
      const options = { verified: old.status === 'outcome_unknown' };
      // 事件表示阶段快照：proposed→dispatching/dispatched 在领域状态机里经过 authorized 中间态，允许阶段事件复合推进。
      const composite = (event.type === 'action/dispatch_started'
          && ['proposed', 'awaiting_approval', 'authorized'].includes(old.status) && action.status === 'dispatching')
        || (event.type === 'action/dispatched'
          && ['proposed', 'awaiting_approval', 'authorized', 'dispatching'].includes(old.status) && action.status === 'dispatched')
        || (event.type === 'action/not_dispatched'
          && ['proposed', 'awaiting_approval', 'authorized'].includes(old.status) && action.status === 'not_dispatched');
      if (!composite && !canTransitionAction(old.status, action.status, options)) {
        throw fail('RUN_PROJECTION_ILLEGAL_TRANSITION', `Action ${action.actionId} 不能从 ${old.status} 变为 ${action.status}（${event.type}）`);
      }
    } else if (event.type === 'action/result_persisted' && old.finishedAt && action.finishedAt) {
      // 幂等的终态快照允许（例如恢复重放结果事件）
    } else if (old.status === action.status) {
      throw fail('RUN_PROJECTION_DUPLICATE_STATE', `${event.type} 没有改变 Action 状态（${action.actionId} 仍为 ${action.status}）`);
    }
    projection.actions[action.actionId] = clone(action);
  }
  recomputeActionLists(projection);
  projection.updatedAt = event.occurredAt ?? action.finishedAt ?? action.dispatchedAt ?? action.startedAt ?? projection.updatedAt;
}

function applyObservation(projection, event, observation) {
  if (event.runId !== undefined && event.runId !== projection.runId) throw fail('RUN_PROJECTION_RUN_MISMATCH', `Observation 事件 runId 不一致：${event.runId}`);
  if (observation.runId !== projection.runId) throw fail('RUN_PROJECTION_RUN_MISMATCH', `Observation.runId 不一致：${observation.runId}`);
  if (event.observationId !== undefined && event.observationId !== observation.observationId) {
    throw fail('RUN_PROJECTION_OBSERVATION_MISMATCH', '事件 observationId 与 Observation 不一致');
  }
  if (observation.actionId && !projection.actions[observation.actionId]) {
    throw fail('RUN_PROJECTION_ACTION_MISSING', `Observation 引用的 Action 不存在：${observation.actionId}`);
  }
  if (observation.stepId && !projection.steps[observation.stepId]) {
    throw fail('RUN_PROJECTION_STEP_MISSING', `Observation 引用的 Step 不存在：${observation.stepId}`);
  }
  if (event.actionId !== undefined && observation.actionId && event.actionId !== observation.actionId) {
    throw fail('RUN_PROJECTION_ACTION_MISMATCH', 'Observation 事件 actionId 与快照不一致');
  }
  const old = projection.observations[observation.observationId];
  if (old) {
    if (JSON.stringify(old) !== JSON.stringify(observation)) {
      throw fail('RUN_PROJECTION_OBSERVATION_CONFLICT', `Observation 重复且内容不同：${observation.observationId}`);
    }
    return;
  }
  projection.observations[observation.observationId] = clone(observation);
  projection.observationOrder.push(observation.observationId);
  projection.updatedAt = event.occurredAt ?? observation.createdAt ?? projection.updatedAt;
}

function applyGeneration(projection, event, payload) {
  if (!payload.step) throw fail('RUN_PROJECTION_REQUIRED_FIELD', 'model/generation_completed 缺 payload.step');
  const step = validateStep(payload.step);
  applyStepSnapshot(projection, event, step);
  if (step.kind !== 'model_generation') throw fail('RUN_PROJECTION_STEP_KIND', 'model/generation_completed 的 Step.kind 必须是 model_generation');
  if (step.status !== 'completed') throw fail('RUN_PROJECTION_STEP_EVENT_MISMATCH', 'model/generation_completed 的 Step 必须 completed');
  projection.generations[step.stepId] = {
    stepId: step.stepId,
    sequence: step.sequence,
    model: payload.model ?? null,
    provider: payload.provider ?? null,
    finishReason: payload.finishReason ?? null,
    usage: payload.usage ?? null,
    textChars: Number.isInteger(payload.textChars) ? payload.textChars : null,
    hasToolCalls: payload.hasToolCalls === true,
    completedAt: payload.completedAt ?? event.occurredAt ?? null,
  };
}

// 就地应用事件（只给内部 buildRunProjection / 已克隆的对象用）；对外导出的 applyRunEvent 仍克隆保持纯性。
function applyRunEventInPlace(projection, rawEvent) {
  const event = validateDomainEvent(rawEvent);
  if (event.schemaVersion !== 1) throw fail('DOMAIN_EVENT_UNSUPPORTED_SCHEMA_VERSION', `不支持的 schemaVersion ${event.schemaVersion}`);
  if (!RUN_EVENT_SET.has(event.type)) throw fail('RUN_EVENT_UNKNOWN_TYPE', `未知 Run 事件类型：${event.type}`);
  if (event.sequence !== projection.lastEventSequence + 1) {
    throw fail('RUN_PROJECTION_SEQUENCE', `事件序号不连续：期望 ${projection.lastEventSequence + 1}，收到 ${event.sequence}`);
  }
  if (projection.lastEventId && event.eventId === projection.lastEventId) throw fail('RUN_PROJECTION_DUPLICATE_EVENT', `重复事件 ${event.eventId}`);
  if (projection.runId && event.runId !== projection.runId) {
    throw fail('RUN_PROJECTION_RUN_MISMATCH', `事件 runId ${event.runId} 与 Projection ${projection.runId} 不一致`);
  }
  if (projection.run) {
    if (event.memberId !== projection.memberId || event.sessionId !== projection.sessionId) {
      throw fail('RUN_PROJECTION_IDENTITY_MISMATCH', '事件 memberId/sessionId 与 Run 不一致');
    }
    if (event.turnId && event.turnId !== projection.turnId) throw fail('RUN_PROJECTION_TURN_MISMATCH', '事件 turnId 与 Run 不一致');
  }
  const payload = event.payload ?? {};
  if (RUN_EVENT_STATUS[event.type]) {
    const run = validateRun(payload.run);
    applyRunSnapshot(projection, event, run);
  } else if (STEP_EVENT_STATUS[event.type] !== undefined) {
    const step = validateStep(payload.step);
    applyStepSnapshot(projection, event, step);
  } else if (event.type === 'model/generation_completed') {
    applyGeneration(projection, event, payload);
  } else if (ACTION_EVENT_STATUS[event.type] !== undefined) {
    const action = validateAction(payload.action);
    applyActionSnapshot(projection, event, action);
  } else if (event.type === 'observation/recorded') {
    const observation = validateObservation(payload.observation);
    applyObservation(projection, event, observation);
  } else if (event.type === 'interruption/created') {
    if (!projection.run) throw fail('RUN_PROJECTION_RUN_MISSING', 'interruption/created 之前必须有 Run');
    const interruption = validateInterruption(payload.interruption);
    if (interruption.runId !== projection.runId) throw fail('RUN_PROJECTION_INTERRUPTION_RUN_MISMATCH', 'Interruption.runId 不一致');
    if (interruption.status !== 'pending') throw fail('RUN_PROJECTION_INTERRUPTION_EVENT_MISMATCH', 'interruption/created 必须为 pending');
    if (projection.interruptions[interruption.interruptionId]) throw fail('RUN_PROJECTION_INTERRUPTION_DUPLICATE', `Interruption 已存在：${interruption.interruptionId}`);
    if (projection.interruptions[projection.pendingInterruptionId]?.status === 'pending') {
      throw fail('RUN_PROJECTION_INTERRUPTION_PENDING', '同一 Run 不能同时存在多个 pending Interruption');
    }
    if (projection.run.status !== 'running') throw fail('RUN_PROJECTION_INTERRUPTION_RUN_STATE', `只有 running Run 可以创建等待对象，当前 ${projection.run.status}`);
    if (interruption.stepId && projection.steps[interruption.stepId]) {
      // step 可为当前 Action Step，允许尚未终态。
    }
    projection.interruptions[interruption.interruptionId] = clone(interruption);
    projection.interruptionOrder.push(interruption.interruptionId);
    projection.pendingInterruptionId = interruption.interruptionId;
  } else if (event.type === 'interruption/resolved' || event.type === 'interruption/cancelled') {
    const interruption = validateInterruption(payload.interruption);
    const old = projection.interruptions[interruption.interruptionId];
    if (!old) throw fail('RUN_PROJECTION_INTERRUPTION_MISSING', `Interruption 不存在：${interruption.interruptionId}`);
    if (interruption.runId !== projection.runId) throw fail('RUN_PROJECTION_INTERRUPTION_RUN_MISMATCH', 'Interruption.runId 不一致');
    const target = event.type === 'interruption/resolved' ? 'resolved' : 'cancelled';
    if (interruption.status !== target) throw fail('RUN_PROJECTION_INTERRUPTION_EVENT_MISMATCH', `${event.type} 的 Interruption 必须是 ${target}，实际 ${interruption.status}`);
    if (old.status !== 'pending') throw fail('RUN_PROJECTION_INTERRUPTION_TERMINAL', `Interruption 已处于终态 ${old.status}，不能再次变更`);
    projection.interruptions[interruption.interruptionId] = clone(interruption);
    if (projection.pendingInterruptionId === interruption.interruptionId) projection.pendingInterruptionId = null;
  } else if (event.type === 'approval/requested') {
    if (!projection.run) throw fail('RUN_PROJECTION_RUN_MISSING', 'approval/requested 之前必须有 Run');
    const approval = validateApproval(payload.approval);
    if (approval.runId !== projection.runId) throw fail('RUN_PROJECTION_APPROVAL_RUN_MISMATCH', 'Approval.runId 不一致');
    const action = projection.actions[approval.actionId];
    if (!action) throw fail('RUN_PROJECTION_ACTION_MISSING', `Approval 引用的 Action 不存在：${approval.actionId}`);
    if (action.runId !== approval.runId || action.stepId !== approval.stepId) throw fail('RUN_PROJECTION_APPROVAL_ACTION_MISMATCH', 'Approval 与 Action 的 runId/stepId 不一致');
    if (approval.status !== 'pending') throw fail('RUN_PROJECTION_APPROVAL_EVENT_MISMATCH', 'approval/requested 必须为 pending');
    if (projection.approvals[approval.approvalId]) throw fail('RUN_PROJECTION_APPROVAL_DUPLICATE', `Approval 已存在：${approval.approvalId}`);
    if (projection.approvalOrder.some((id) => projection.approvals[id]?.actionId === approval.actionId && projection.approvals[id]?.status === 'pending')) {
      throw fail('RUN_PROJECTION_APPROVAL_PENDING', '同一 Action 不能同时存在多个 pending Approval');
    }
    projection.approvals[approval.approvalId] = clone(approval);
    projection.approvalOrder.push(approval.approvalId);
  } else if (event.type === 'approval/decided' || event.type === 'approval/invalidated') {
    const approval = validateApproval(payload.approval);
    const old = projection.approvals[approval.approvalId];
    if (!old) throw fail('RUN_PROJECTION_APPROVAL_MISSING', `Approval 不存在：${approval.approvalId}`);
    if (approval.runId !== projection.runId) throw fail('RUN_PROJECTION_APPROVAL_RUN_MISMATCH', 'Approval.runId 不一致');
    if (old.status === approval.status) throw fail('RUN_PROJECTION_APPROVAL_DUPLICATE_STATE', `Approval 状态未变化：${approval.status}`);
    const target = event.type === 'approval/invalidated' ? 'invalidated' : approval.status;
    if (target === 'invalidated' && approval.status !== 'invalidated') throw fail('RUN_PROJECTION_APPROVAL_EVENT_MISMATCH', 'approval/invalidated 必须是 invalidated');
    if (event.type === 'approval/decided' && !['approved', 'denied', 'cancelled'].includes(approval.status)) {
      throw fail('RUN_PROJECTION_APPROVAL_EVENT_MISMATCH', `approval/decided 状态不合法：${approval.status}`);
    }
    if (!canTransitionApproval(old.status, approval.status)) {
      throw fail('RUN_PROJECTION_APPROVAL_ILLEGAL_TRANSITION', `Approval 不能从 ${old.status} 转为 ${approval.status}`);
    }
    projection.approvals[approval.approvalId] = clone(approval);
  } else if (event.type === 'run/resume_requested') {
    if (!projection.run) throw fail('RUN_PROJECTION_RUN_MISSING', 'run/resume_requested 之前必须有 Run');
    const request = validateResumeRequest(payload.resumeRequest);
    if (request.runId !== projection.runId) throw fail('RUN_PROJECTION_RESUME_RUN_MISMATCH', 'ResumeRequest.runId 不一致');
    if (projection.run.status !== 'waiting') throw fail('RUN_PROJECTION_RESUME_RUN_STATE', `只有 waiting Run 可以创建 ResumeRequest，当前 ${projection.run.status}`);
    const interruption = projection.interruptions[request.interruptionId];
    if (!interruption) throw fail('RUN_PROJECTION_INTERRUPTION_MISSING', `ResumeRequest 引用的 Interruption 不存在：${request.interruptionId}`);
    if (interruption.runId !== projection.runId) throw fail('RUN_PROJECTION_INTERRUPTION_RUN_MISMATCH', 'Interruption.runId 不一致');
    if (interruption.status !== 'resolved') throw fail('RUN_PROJECTION_INTERRUPTION_UNRESOLVED', `Interruption 尚未解决：${interruption.status}`);
    if (request.status !== 'pending') throw fail('RUN_PROJECTION_RESUME_EVENT_MISMATCH', '新 ResumeRequest 必须为 pending');
    if (projection.resumeRequests[request.resumeRequestId]) throw fail('RUN_PROJECTION_RESUME_DUPLICATE', `ResumeRequest 已存在：${request.resumeRequestId}`);
    if (projection.resumeRequestOrder.some((id) => projection.resumeRequests[id]?.idempotencyKey === request.idempotencyKey)) {
      throw fail('RUN_PROJECTION_RESUME_IDEMPOTENCY_DUPLICATE', `ResumeRequest idempotencyKey 重复：${request.idempotencyKey}`);
    }
    projection.resumeRequests[request.resumeRequestId] = clone(request);
    projection.resumeRequestOrder.push(request.resumeRequestId);
  } else if (event.type === 'run/resume_applied' || event.type === 'run/resume_rejected') {
    if (!projection.run) throw fail('RUN_PROJECTION_RUN_MISSING', `${event.type} 之前必须有 Run`);
    const request = validateResumeRequest(payload.resumeRequest);
    const old = projection.resumeRequests[request.resumeRequestId];
    if (!old) throw fail('RUN_PROJECTION_RESUME_MISSING', `ResumeRequest 不存在：${request.resumeRequestId}`);
    if (request.runId !== projection.runId || old.runId !== request.runId) throw fail('RUN_PROJECTION_RESUME_RUN_MISMATCH', 'ResumeRequest.runId 不一致');
    const target = event.type === 'run/resume_applied' ? 'applied' : 'rejected';
    if (request.status !== target) throw fail('RUN_PROJECTION_RESUME_EVENT_MISMATCH', `${event.type} 必须为 ${target}`);
    if (old.status !== 'pending') throw fail('RUN_PROJECTION_RESUME_TERMINAL', `ResumeRequest 已处于 ${old.status}`);
    projection.resumeRequests[request.resumeRequestId] = clone(request);
  } else if (event.type === 'child/requested') {
    if (!projection.run) throw fail('RUN_PROJECTION_RUN_MISSING', 'child/requested 之前必须有 Run');
    const req = validateChildRunRequest(payload.childRequest);
    if (req.parentRunId !== projection.runId) throw fail('RUN_PROJECTION_CHILD_PARENT_MISMATCH', 'ChildRunRequest.parentRunId 不一致');
    if (projection.childRequests[req.requestId]) throw fail('RUN_PROJECTION_CHILD_DUPLICATE', `ChildRunRequest 已存在：${req.requestId}`);
    projection.childRequests[req.requestId] = clone(req);
    projection.childRequestOrder.push(req.requestId);
  } else if (event.type === 'child/result_recorded') {
    if (!projection.run) throw fail('RUN_PROJECTION_RUN_MISSING', 'child/result_recorded 之前必须有 Run');
    const result = validateChildResult(payload.childResult);
    if (result.parentRunId !== projection.runId) throw fail('RUN_PROJECTION_CHILD_PARENT_MISMATCH', 'ChildResult.parentRunId 不一致');
    if (result.requestId && !projection.childRequests[result.requestId]) throw fail('RUN_PROJECTION_CHILD_REQUEST_MISSING', `ChildResult 引用的 ChildRunRequest 不存在：${result.requestId}`);
    if (projection.childResults[result.childRunId]) throw fail('RUN_PROJECTION_CHILD_RESULT_DUPLICATE', `ChildResult 已存在：${result.childRunId}`);
    projection.childResults[result.childRunId] = clone(result);
    projection.childResultOrder.push(result.childRunId);
    if (result.requestId && projection.childRequests[result.requestId]) {
      const old = projection.childRequests[result.requestId];
      if (!['completed', 'failed', 'cancelled'].includes(old.status)) {
        const target = result.status === 'completed' ? 'completed' : result.status === 'cancelled' ? 'cancelled' : 'failed';
        projection.childRequests[result.requestId] = clone(transitionChildRunRequest(old, target, { at: event.occurredAt }));
      }
    }
  } else if (event.type === 'child/cancelled') {
    if (!projection.run) throw fail('RUN_PROJECTION_RUN_MISSING', 'child/cancelled 之前必须有 Run');
    const requestId = payload.requestId;
    const old = projection.childRequests[requestId];
    if (!old) throw fail('RUN_PROJECTION_CHILD_REQUEST_MISSING', `ChildRunRequest 不存在：${String(requestId)}`);
    if (old.status !== 'cancelled') {
      const next = transitionChildRunRequest(old, 'cancelled', { at: event.occurredAt });
      projection.childRequests[requestId] = clone(next);
    }
  } else if (event.type === 'checkpoint/created') {
    if (!projection.run) throw fail('RUN_PROJECTION_RUN_MISSING', 'checkpoint/created 之前必须有 Run');
    const checkpoint = validateCheckpoint(payload.checkpoint);
    if (checkpoint.runId !== projection.runId) throw fail('RUN_PROJECTION_RUN_MISMATCH', 'Checkpoint.runId 与 Run 不一致');
    if (checkpoint.eventSequence === null || checkpoint.eventSequence === undefined) {
      throw fail('RUN_PROJECTION_CHECKPOINT_EVENT_SEQUENCE', 'Checkpoint.eventSequence 必填');
    }
    if (checkpoint.eventSequence > event.sequence - 1) {
      throw fail('RUN_PROJECTION_CHECKPOINT_EVENT_SEQUENCE', `Checkpoint.eventSequence ${checkpoint.eventSequence} 不能超过快照前事件序号 ${event.sequence - 1}`);
    }
    if (projection.checkpoints.some((item) => item.checkpointId === checkpoint.checkpointId)) {
      throw fail('RUN_PROJECTION_CHECKPOINT_DUPLICATE', `Checkpoint 重复：${checkpoint.checkpointId}`);
    }
    const stored = clone(checkpoint);
    projection.checkpoints.push(stored);
    projection.lastCheckpoint = clone(stored);
    projection.updatedAt = event.occurredAt ?? checkpoint.createdAt ?? projection.updatedAt;
  } else if (event.type === 'recovery/applied') {
    if (!projection.run) throw fail('RUN_PROJECTION_RUN_MISSING', 'recovery/applied 之前必须有 Run');
    projection.recoveries.push({ eventId: event.eventId, sequence: event.sequence, at: event.occurredAt, ...clone(payload.recovery ?? {}) });
  } else {
    throw fail('RUN_EVENT_UNKNOWN_TYPE', `未实现的事件类型：${event.type}`);
  }
  projection.lastEventSequence = event.sequence;
  projection.lastEventId = event.eventId;
  if (event.occurredAt && (!projection.updatedAt || event.occurredAt > projection.updatedAt)) projection.updatedAt = event.occurredAt;
  return projection;
}

/** 纯函数式应用：不修改入参（克隆后应用）。run-mutation 事务内每次 append 用它。 */
export function applyRunEvent(projectionInput, rawEvent) {
  if (!projectionInput || typeof projectionInput !== 'object') throw fail('RUN_PROJECTION_INVALID', 'projection 必须是对象');
  return applyRunEventInPlace(clone(projectionInput), rawEvent);
}

export function buildRunProjection(events = [], options = {}) {
  if (!Array.isArray(events)) throw fail('RUN_PROJECTION_INVALID', 'events 必须是数组');
  let projection = options.base ? clone(options.base) : emptyRunProjection();
  if (options.runId && projection.runId && options.runId !== projection.runId) {
    throw fail('RUN_PROJECTION_RUN_MISMATCH', `Projection base runId 不匹配：${options.runId}`);
  }
  for (const event of events) {
    if (options.afterSequence !== undefined && event.sequence <= options.afterSequence) continue;
    // E5：重建用就地应用，避免每事件深拷贝整个 Projection（O(n²) → O(n)）。
    projection = applyRunEventInPlace(projection, event);
  }
  if (options.requireRun !== false && !projection.run && events.length > 0) {
    throw fail('RUN_PROJECTION_RUN_MISSING', 'Projection 重建完成但没有 Run');
  }
  return projection;
}

export function verifyProjection(projection) {
  if (!projection || typeof projection !== 'object' || Array.isArray(projection)) throw fail('RUN_PROJECTION_INVALID', 'projection 必须是对象');
  if (projection.schemaVersion !== RUN_PROJECTION_VERSION) throw fail('RUN_PROJECTION_UNSUPPORTED_VERSION', `不支持 projection 版本：${projection.schemaVersion}`);
  if (!projection.runId) throw fail('RUN_PROJECTION_INVALID', 'projection.runId 缺失');
  const run = validateRun(projection.run);
  if (run.runId !== projection.runId) throw fail('RUN_PROJECTION_RUN_MISMATCH', 'projection.runId 与 run.runId 不一致');
  if (!Number.isInteger(projection.lastEventSequence) || projection.lastEventSequence < 0) {
    throw fail('RUN_PROJECTION_INVALID', 'projection.lastEventSequence 不合法');
  }
  for (const step of Object.values(projection.steps ?? {})) validateStep(step);
  for (const action of Object.values(projection.actions ?? {})) validateAction(action);
  for (const observation of Object.values(projection.observations ?? {})) validateObservation(observation);
  for (const checkpoint of projection.checkpoints ?? []) validateCheckpoint(checkpoint);
  for (const interruption of Object.values(projection.interruptions ?? {})) validateInterruption(interruption);
  for (const approval of Object.values(projection.approvals ?? {})) validateApproval(approval);
  for (const request of Object.values(projection.resumeRequests ?? {})) validateResumeRequest(request);
  for (const request of Object.values(projection.childRequests ?? {})) validateChildRunRequest(request);
  for (const result of Object.values(projection.childResults ?? {})) validateChildResult(result);
  return true;
}

export function saveRunProjection({ memberDir, sessionId, runId, projection, io = fs } = {}) {
  verifyProjection(projection);
  if (projection.runId !== runId) throw fail('RUN_PROJECTION_RUN_MISMATCH', 'projection.runId 与目标 runId 不一致');
  const file = projectionFile(memberDir, sessionId, runId);
  const wrapper = {
    v: RUN_PROJECTION_VERSION,
    runId,
    savedAt: new Date().toISOString(),
    lastEventSequence: projection.lastEventSequence,
    lastEventId: projection.lastEventId,
    projection,
  };
  atomicWriteFileSync(file, `${JSON.stringify(wrapper)}\n`, { io, label: 'RUN_PROJECTION_WRITE' });
  return file;
}

export function inspectRunProjectionFile({ memberDir, sessionId, runId } = {}) {
  const file = projectionFile(memberDir, sessionId, runId);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, exists: false, code: 'MISSING', file };
    return { ok: false, exists: true, code: 'READ_ERROR', error: String(error?.message ?? error), file };
  }
  let wrapper;
  try { wrapper = JSON.parse(text); } catch (error) {
    return { ok: false, exists: true, code: 'CORRUPT', error: String(error?.message ?? error), file };
  }
  if (!wrapper || wrapper.v !== RUN_PROJECTION_VERSION || wrapper.runId !== runId || !wrapper.projection) {
    return { ok: false, exists: true, code: wrapper?.v !== RUN_PROJECTION_VERSION ? 'UNSUPPORTED_VERSION' : 'INVALID', file };
  }
  try {
    verifyProjection(wrapper.projection);
  } catch (error) {
    return { ok: false, exists: true, code: 'INVALID', error: String(error?.message ?? error), file };
  }
  if (wrapper.projection.runId !== runId) return { ok: false, exists: true, code: 'INVALID', file };
  return { ok: true, exists: true, file, projection: wrapper.projection, wrapper };
}

/**
 * 读取 projection.json；缺失/损坏/落后时从 Event Log 重建（并尽力原子写回缓存）。
 * 事件日志损坏时抛错，不把损坏日志当空。
 */
export function readOrRebuildRunProjection({ memberDir, sessionId, runId, writeProjection = true } = {}) {
  const log = inspectRunEventLog({ memberDir, sessionId, runId });
  if (!log.ok) {
    const error = new Error(`${log.code}:${log.detail ?? log.error ?? log.file}`);
    error.code = log.code;
    error.report = log;
    throw error;
  }
  const report = inspectRunProjectionFile({ memberDir, sessionId, runId });
  if (report.ok && report.projection.lastEventSequence === log.lastSequence) {
    return { projection: report.projection, rebuilt: false, projectionReport: report, log };
  }
  const projection = buildRunProjection(log.events, { requireRun: log.events.length > 0 });
  let written = false;
  let writeError = null;
  if (writeProjection && projection.run) {
    try { saveRunProjection({ memberDir, sessionId, runId, projection }); written = true; } catch (error) { writeError = String(error?.message ?? error); }
  }
  return {
    projection, rebuilt: true, written, writeError, projectionReport: report, log,
    rebuildReason: report.exists ? (report.code === 'UNSUPPORTED_VERSION' ? 'unsupported_projection_version' : report.code) : 'projection_missing',
  };
}

export function rebuildRunProjection({ memberDir, sessionId, runId, writeProjection = true } = {}) {
  return readOrRebuildRunProjection({ memberDir, sessionId, runId, writeProjection });
}

export function projectionSummary(projection) {
  return {
    runId: projection?.runId ?? null,
    status: projection?.status ?? null,
    waitingReason: projection?.waitingReason ?? null,
    lastEventSequence: projection?.lastEventSequence ?? 0,
    activeStepId: projection?.activeStepId ?? null,
    pendingActions: (projection?.pendingActions ?? []).map((item) => ({ actionId: item.actionId, status: item.status, name: item.name })),
    pendingReconciliation: (projection?.pendingReconciliation ?? []).map((item) => ({ actionId: item.actionId, status: item.status, name: item.name })),
    lastCheckpointId: projection?.lastCheckpoint?.checkpointId ?? null,
    pendingInterruptionId: projection?.pendingInterruptionId ?? null,
    pendingApprovalIds: (projection?.approvalOrder ?? []).map((id) => projection.approvals?.[id]).filter((a) => a?.status === 'pending').map((a) => a.approvalId),
    pendingResumeRequestIds: (projection?.resumeRequestOrder ?? []).map((id) => projection.resumeRequests?.[id]).filter((r) => r?.status === 'pending').map((r) => r.resumeRequestId),
    childRequestIds: projection?.childRequestOrder ?? [],
  };
}

export { runEventLogFile };
