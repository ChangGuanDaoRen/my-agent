// Phase 5.3：统一 Resume Coordinator。
// 所有用户输入/审批/外部等待/子任务的继续都必须经这里解决 Interruption → 持久化 ResumeRequest → Host 调度。
// API/ApprovalManager/ChildRunManager 不直接调用 Agent Loop；终态 Run 不得被旧等待对象复活。
import fs from 'node:fs';
import path from 'node:path';
import {
  createResumeRequest, transitionResumeRequest, validateResumeRequest,
  transitionInterruption, validateInterruption,
} from '../domain/interruptions.mjs';
import { newResumeRequestId } from '../domain/ids.mjs';
import { loadRunState, isTerminalRun, withRunPhase5Lock } from './run-state.mjs';
import {
  resolveInterruptionWait, resolveInterruptionWaitInMutation, scanPendingInterruptions,
} from './interruption-runtime.mjs';
import {
  readInterruptionFile, writeResumeRequestFile, readResumeRequestFile,
  resumesDir, listJsonFiles, readApprovalFile,
} from './interruption-store.mjs';
import { loadLatestCheckpoint } from './checkpoint-store.mjs';
import { inspectRunEventLog } from './event-store.mjs';
import { buildRunProjection } from './run-projection.mjs';
import { loadModel } from '../model.mjs';
import { verifyRunOwnershipFence } from './run-owner.mjs';

function nowIso() { return new Date().toISOString(); }
function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
function sameJson(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function runtimeError(code, message, extra = {}) {
  return Object.assign(new Error(`${code}:${message}`), { code, ...extra });
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) if (value[key] !== undefined) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}
function sameCanonical(a, b) { return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b)); }

function findResumeByKey(state, idempotencyKey) {
  for (const id of state.projection.resumeRequestOrder ?? []) {
    const item = state.projection.resumeRequests[id];
    if (item?.idempotencyKey === idempotencyKey) return item;
  }
  return null;
}
function findResumeForInterruption(state, interruptionId) {
  for (const id of state.projection.resumeRequestOrder ?? []) {
    const item = state.projection.resumeRequests[id];
    if (item?.interruptionId === interruptionId) return item;
  }
  return null;
}

/** 校验 resolution 是否符合等待对象语义（在 mark resolved 之前）。 */
export function validateResolutionForInterruption({ state, interruption, resolution, allowOutcomeReconciliation = false }) {
  if (!resolution || typeof resolution !== 'object' || Array.isArray(resolution)) {
    throw runtimeError('RESOLUTION_INVALID', 'resolution 必须是普通对象');
  }
  if (interruption.kind === 'approval') {
    const approvalId = interruption.payload?.approvalId;
    if (!approvalId) throw runtimeError('APPROVAL_ID_MISSING', '审批等待对象缺少 approvalId');
    if (resolution.approvalId && resolution.approvalId !== approvalId) throw runtimeError('APPROVAL_RESOLUTION_MISMATCH', 'resolution.approvalId 与等待对象不匹配');
    const decision = resolution.decision;
    if (!['approved', 'denied'].includes(decision)) throw runtimeError('APPROVAL_DECISION_INVALID', '审批 resolution.decision 必须是 approved/denied');
    const approval = state.projection.approvals?.[approvalId];
    if (!approval) throw runtimeError('APPROVAL_NOT_FOUND', `Approval 不存在：${approvalId}`);
    if (approval.status !== decision || approval.decision !== decision) {
      throw runtimeError('APPROVAL_NOT_DECIDED', `Approval 尚未作出与 resolution 一致的决策：${approval.status}`);
    }
    return {
      approval, approvalId, decision,
      resolution: { ...resolution, approvalId, decision },
    };
  }
  if (interruption.kind === 'outcome_reconciliation') {
    if (!(allowOutcomeReconciliation === true && resolution.verified === true)) {
      throw runtimeError('OUTCOME_RECONCILIATION_REQUIRES_MANUAL_VERIFICATION', '未知副作用等待必须显式人工核实（verified:true）');
    }
  }
  return { resolution };
}

/**
 * 统一解决入口：验证 waiting / Interruption / resolution / 幂等键后持久化 resolved + ResumeRequest。
 * 不直接调用模型或工具；由 Host 调度 resumeWaitingRun。
 */
export async function resolveRunInterruption(options = {}) {
  if (options._locked === true) return resolveRunInterruptionCore(options);
  const { memberDir, sessionId, runId } = options;
  return withRunPhase5Lock({ memberDir, sessionId, runId }, () => resolveRunInterruptionCore(options));
}

async function resolveRunInterruptionCore({
  memberDir, sessionId, runId, interruptionId = null, resolution,
  source = 'user', idempotencyKey = null, requestedBy = 'runtime',
  allowOutcomeReconciliation = false, now = null,
} = {}) {
  const state = loadRunState({ memberDir, sessionId, runId });
  if (!state.ok) throw runtimeError(state.code ?? 'RUN_LOAD_FAILED', state.error ?? state.code);
  const { persistence } = state;
  // P0-1/P0-2：幂等键、等待/对象状态、resolution 校验、Interruption→ResumeRequest 双事件在同一个
  // Run Mutation 事务内基于最新 Projection 完成；并发调用同一幂等键由锁串行化，不会重复建 Request。
  let outcome = null;
  await persistence.mutate(async (m) => {
    const projection = m.projection;
    const run = projection.run;
    if (isTerminalRun(run)) {
      throw runtimeError('RUN_TERMINAL', `Run 已是终态 ${run.status}，不得被旧等待对象复活`);
    }
    const key = typeof idempotencyKey === 'string' && idempotencyKey.trim() !== ''
      ? idempotencyKey.trim()
      : `auto:${source}:${interruptionId ?? projection.pendingInterruptionId ?? runId}`;
    const existing = findResumeByKey({ projection }, key);
    if (existing) {
      if (interruptionId && existing.interruptionId !== interruptionId) throw runtimeError('RESUME_IDEMPOTENCY_CONFLICT', '同一幂等键对应不同 Interruption');
      if (!sameCanonical(existing.resolution, resolution)) throw runtimeError('RESUME_IDEMPOTENCY_CONFLICT', '同一幂等键不同 resolution');
      outcome = {
        ok: true, duplicate: true, resumeRequest: existing, status: existing.status,
        run, interruption: projection.interruptions[existing.interruptionId] ?? null,
      };
      return;
    }
    if (run.status !== 'waiting') throw runtimeError('RUN_NOT_WAITING', `Run 当前 ${run.status}，不是 waiting`);
    const resolvedInterruptionId = interruptionId ?? projection.pendingInterruptionId;
    if (!resolvedInterruptionId) throw runtimeError('INTERRUPTION_NOT_FOUND', 'Run 没有 pending Interruption');
    const interruption = projection.interruptions?.[resolvedInterruptionId];
    if (!interruption) throw runtimeError('INTERRUPTION_NOT_FOUND', `Interruption 不存在：${resolvedInterruptionId}`);
    if (interruption.runId !== runId) throw runtimeError('INTERRUPTION_RUN_MISMATCH', 'Interruption 与 Run 不匹配');
    if (interruption.status === 'cancelled') throw runtimeError('INTERRUPTION_CANCELLED', '等待对象已取消');
    // 已解决但尚未建 ResumeRequest（处理解决后崩溃窗口）：允许使用同 resolution 继续建 Request。
    if (interruption.status === 'resolved') {
      if (!sameCanonical(interruption.resolution, resolution)) throw runtimeError('INTERRUPTION_ALREADY_RESOLVED', '等待对象已解决且 resolution 不同');
      const prior = findResumeForInterruption({ projection }, resolvedInterruptionId);
      if (prior) {
        outcome = { ok: true, duplicate: true, resumeRequest: prior, status: prior.status, run, interruption };
        return;
      }
    } else {
      if (interruption.interruptionId !== projection.pendingInterruptionId) throw runtimeError('INTERRUPTION_NOT_PENDING', '不是当前等待对象');
      validateResolutionForInterruption({ state: { projection }, interruption, resolution, allowOutcomeReconciliation });
    }
    let interruptionFinal = interruption;
    if (interruption.status === 'pending') {
      const resolved = await resolveInterruptionWaitInMutation(m, {
        memberDir, sessionId, runId, interruptionId: resolvedInterruptionId, resolution, source,
        allowOutcomeReconciliation, now,
      });
      interruptionFinal = resolved.interruption;
    }
    const at = now ?? nowIso();
    const request = createResumeRequest({
      resumeRequestId: newResumeRequestId(),
      runId,
      interruptionId: resolvedInterruptionId,
      source,
      resolution: clone(resolution),
      idempotencyKey: key,
      requestedBy,
      status: 'pending',
      createdAt: at,
    }, { now: at });
    writeResumeRequestFile({ memberDir, sessionId, runId, resumeRequest: request });
    m.append({
      type: 'run/resume_requested',
      payload: { resumeRequest: request },
      refs: { interruptionId: request.interruptionId },
    });
    outcome = {
      ok: true, duplicate: false, resumeRequest: request, status: 'pending',
      run: m.projection.run,
      interruption: interruptionFinal, persistence,
    };
  });
  return outcome;
}

/** 拒绝一个 pending ResumeRequest（Run 已终态/权限不满足等），保留历史不物理删除。 */
export async function rejectResumeRequest({
  memberDir, sessionId, runId, resumeRequestId, error = 'RESUME_REJECTED', now = null, owner = null,
} = {}) {
  return withRunPhase5Lock({ memberDir, sessionId, runId }, () => rejectResumeRequestCore({ memberDir, sessionId, runId, resumeRequestId, error, now, owner }));
}
async function rejectResumeRequestCore({
  memberDir, sessionId, runId, resumeRequestId, error = 'RESUME_REJECTED', now = null, owner = null,
} = {}) {
  const state = loadRunState({ memberDir, sessionId, runId, owner });
  if (!state.ok) throw runtimeError(state.code ?? 'RUN_LOAD_FAILED', state.error ?? state.code);
  let outcome = null;
  await state.persistence.mutate(async (m) => {
    const existing = m.projection.resumeRequests?.[resumeRequestId];
    if (!existing) throw runtimeError('RESUME_REQUEST_NOT_FOUND', `ResumeRequest 不存在：${resumeRequestId}`);
    if (existing.status === 'rejected') { outcome = { ok: true, duplicate: true, resumeRequest: existing }; return; }
    if (existing.status !== 'pending') throw runtimeError('RESUME_TERMINAL', `ResumeRequest 已处于 ${existing.status}`);
    const at = now ?? nowIso();
    const rejected = transitionResumeRequest(existing, 'rejected', { at, error: String(error ?? 'RESUME_REJECTED') });
    writeResumeRequestFile({ memberDir, sessionId, runId, resumeRequest: rejected });
    m.append({
      type: 'run/resume_rejected',
      payload: { resumeRequest: rejected },
      refs: { interruptionId: rejected.interruptionId },
    });
    outcome = { ok: true, duplicate: false, resumeRequest: rejected };
  });
  return outcome;
}

/** 标记 ResumeRequest 已被调度器接受（开始恢复）；之后崩溃由 Run Recovery 接管，不重复派发。 */
export async function markResumeRequestApplied({
  memberDir, sessionId, runId, resumeRequestId, now = null, owner = null,
} = {}) {
  return withRunPhase5Lock({ memberDir, sessionId, runId }, () => markResumeRequestAppliedCore({ memberDir, sessionId, runId, resumeRequestId, now, owner }));
}
async function markResumeRequestAppliedCore({
  memberDir, sessionId, runId, resumeRequestId, now = null, owner = null,
} = {}) {
  const state = loadRunState({ memberDir, sessionId, runId, owner });
  if (!state.ok) throw runtimeError(state.code ?? 'RUN_LOAD_FAILED', state.error ?? state.code);
  let outcome = null;
  await state.persistence.mutate(async (m) => {
    const existing = m.projection.resumeRequests?.[resumeRequestId];
    if (!existing) throw runtimeError('RESUME_REQUEST_NOT_FOUND', `ResumeRequest 不存在：${resumeRequestId}`);
    if (existing.status === 'applied') { outcome = { ok: true, duplicate: true, resumeRequest: existing }; return; }
    if (existing.status !== 'pending') throw runtimeError('RESUME_TERMINAL', `ResumeRequest 已处于 ${existing.status}`);
    const at = now ?? nowIso();
    const applied = transitionResumeRequest(existing, 'applied', { at });
    writeResumeRequestFile({ memberDir, sessionId, runId, resumeRequest: applied });
    m.append({
      type: 'run/resume_applied',
      payload: { resumeRequest: applied },
      refs: { interruptionId: applied.interruptionId },
    });
    outcome = { ok: true, duplicate: false, resumeRequest: applied };
  });
  return outcome;
}

function canonicalSnapshotCheck(snapshot, projectionAtSeq) {
  if (!snapshot || !projectionAtSeq) return true;
  const same = (a, b) => JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null));
  const mapById = (list) => Object.fromEntries((list ?? []).map((item) => [item.stepId ?? item.actionId ?? item.observationId, item]));
  if (snapshot.run && !same(snapshot.run, projectionAtSeq.run)) return false;
  if (snapshot.steps && !same(mapById(snapshot.steps), projectionAtSeq.steps)) return false;
  if (snapshot.actions && !same(mapById(snapshot.actions), projectionAtSeq.actions)) return false;
  if (snapshot.observations && !same(mapById(snapshot.observations), projectionAtSeq.observations)) return false;
  return true;
}

/** 加载等待恢复所需 Checkpoint；损坏/不一致/孤立不采用（返回 null + 原因），不伪造成功。 */
export function loadValidatedCheckpointForResume({ memberDir, sessionId, runId, state }) {
  let latest;
  try { latest = loadLatestCheckpoint({ memberDir, sessionId, runId }); } catch (error) {
    return { ok: false, code: 'CHECKPOINT_SCAN_FAILED', error: String(error?.message ?? error), checkpoint: null };
  }
  if (!latest?.ok) {
    return { ok: true, checkpoint: null, reason: latest?.code ?? 'CHECKPOINT_NONE' };
  }
  try {
    const events = inspectRunEventLog({ memberDir, sessionId, runId }).events.filter((event) => event.sequence <= latest.checkpoint.eventSequence);
    const atSeq = buildRunProjection(events);
    if (!canonicalSnapshotCheck(latest.snapshot, atSeq)) {
      return { ok: false, code: 'CHECKPOINT_STATE_MISMATCH', checkpoint: null, report: latest };
    }
    return { ok: true, checkpoint: latest, reason: 'OK' };
  } catch (error) {
    return { ok: false, code: error?.code ?? 'CHECKPOINT_REPLAY_FAILED', error: String(error?.message ?? error), checkpoint: null };
  }
}

/**
 * 统一等待恢复执行入口（由 Host Scheduler 调用；测试可直连）。
 * 校验 ResumeRequest/Run waiting，加载 Checkpoint，复用原 Run ID 调 Coordinator；不直接派发工具。
 */
export async function resumeWaitingRun({
  memberDir, sessionId, runId, resumeRequestId = null,
  member = null, llm = null, runtime = undefined, emit = undefined, signal = undefined,
  options = {}, owner = null,
} = {}) {
  if (owner) {
    const fence = verifyRunOwnershipFence({ memberDir, sessionId, runId, owner });
    if (!fence.ok) {
      return {
        ok: false, outcome: 'blocked', code: fence.code, error: fence.error, resumed: false,
        runId, sessionId, currentOwner: fence.currentOwner ?? null,
      };
    }
  }
  const state = loadRunState({ memberDir, sessionId, runId, owner });
  if (!state.ok) return { ok: false, outcome: 'error', code: state.code, error: state.error, runId, sessionId };
  let request = null;
  if (resumeRequestId) {
    request = state.projection.resumeRequests?.[resumeRequestId] ?? null;
    if (!request) return { ok: false, outcome: 'error', code: 'RESUME_REQUEST_NOT_FOUND', error: `ResumeRequest 不存在：${resumeRequestId}`, runId, sessionId };
  } else {
    const candidates = (state.projection.resumeRequestOrder ?? [])
      .map((id) => state.projection.resumeRequests[id])
      .filter((item) => item && ['pending', 'applied'].includes(item.status));
    request = candidates[candidates.length - 1] ?? null;
    if (!request) return { ok: false, outcome: 'error', code: 'RESUME_REQUEST_REQUIRED', error: 'Run 没有可执行的 ResumeRequest', runId, sessionId };
  }
  if (isTerminalRun(state.run)) {
    if (request.status === 'pending') {
      try { await rejectResumeRequest({ memberDir, sessionId, runId, resumeRequestId: request.resumeRequestId, error: `RUN_TERMINAL:${state.run.status}` }); } catch { /* ignore */ }
      return { ok: false, outcome: 'terminal', code: 'RUN_TERMINAL', status: state.run.status, resumed: false, runId, sessionId, resumeRequestId: request.resumeRequestId };
    }
    return { ok: true, duplicate: true, outcome: 'terminal', status: state.run.status, resumed: false, runId, sessionId, resumeRequestId: request.resumeRequestId };
  }
  if (state.run.status === 'running' || state.run.status === 'cancelling') {
    return { ok: true, duplicate: true, outcome: 'in_progress', status: state.run.status, resumed: false, runId, sessionId, resumeRequestId: request.resumeRequestId };
  }
  if (state.run.status !== 'waiting') {
    return { ok: false, outcome: 'blocked', code: 'RUN_NOT_WAITING', status: state.run.status, resumed: false, runId, sessionId };
  }
  if (state.run.waitingReason === 'outcome_reconciliation') {
    return { ok: false, outcome: 'blocked', code: 'OUTCOME_RECONCILIATION_BLOCKED', waitingReason: 'outcome_reconciliation', resumed: false, runId, sessionId };
  }
  if (!['pending', 'applied'].includes(request.status)) {
    return { ok: false, outcome: 'blocked', code: 'RESUME_REQUEST_NOT_EXECUTABLE', status: request.status, resumed: false, runId, sessionId };
  }
  const interruption = state.projection.interruptions?.[request.interruptionId] ?? null;
  if (!interruption || interruption.status !== 'resolved') {
    return { ok: false, outcome: 'blocked', code: 'INTERRUPTION_NOT_RESOLVED', resumed: false, runId, sessionId };
  }
  if (!sameCanonical(interruption.resolution, request.resolution)) {
    return { ok: false, outcome: 'blocked', code: 'RESOLUTION_MISMATCH', resumed: false, runId, sessionId };
  }
  // 审批恢复执行前再次核对已落盘决策（不信任历史内存状态）。
  if (interruption.kind === 'approval') {
    const approvalId = interruption.payload?.approvalId;
    const approval = state.projection.approvals?.[approvalId];
    const file = approvalId ? readApprovalFile({ memberDir, sessionId, runId, approvalId }) : { ok: false };
    if (!approval || !file.ok || !sameJson(approval, file.approval)) {
      return { ok: false, outcome: 'blocked', code: 'APPROVAL_FILE_INVALID', resumed: false, runId, sessionId };
    }
    if (!['approved', 'denied'].includes(approval.status) || approval.status !== request.resolution.decision) {
      return { ok: false, outcome: 'blocked', code: 'APPROVAL_NOT_READY', resumed: false, runId, sessionId };
    }
  }
  if (request.status === 'pending') {
    try { await markResumeRequestApplied({ memberDir, sessionId, runId, resumeRequestId: request.resumeRequestId, owner }); }
    catch (error) { return { ok: false, outcome: 'error', code: error?.code ?? 'RESUME_APPLY_FAILED', error: String(error?.message ?? error), runId, sessionId }; }
  }
  const fresh = loadRunState({ memberDir, sessionId, runId, owner });
  if (!fresh.ok) return { ok: false, outcome: 'error', code: fresh.code, error: fresh.error, runId, sessionId };
  const validated = loadValidatedCheckpointForResume({ memberDir, sessionId, runId, state: fresh });
  const checkpoint = validated.ok ? validated.checkpoint : null;
  const snapshot = checkpoint?.snapshot ?? null;
  let memberObj = member;
  if (!memberObj) {
    try { memberObj = JSON.parse(fs.readFileSync(path.join(memberDir, 'member.json'), 'utf8')); } catch { memberObj = null; }
  }
  if (!memberObj) return { ok: false, outcome: 'blocked', code: 'MEMBER_NOT_FOUND', resumed: false, runId, sessionId };
  const requestPayload = state.request ?? {};
  const mode = requestPayload.mode === 'research_plan' ? 'research_plan' : '';
  const freshRequest = fresh.projection.resumeRequests?.[request.resumeRequestId] ?? request;
  const freshInterruption = fresh.projection.interruptions?.[freshRequest.interruptionId] ?? interruption;
  const freshApproval = freshInterruption.kind === 'approval' ? fresh.projection.approvals?.[freshInterruption.payload?.approvalId] ?? null : null;
  const resumeState = {
    run: fresh.run,
    projection: fresh.projection,
    checkpoint: checkpoint?.checkpoint ?? null,
    snapshot,
    messages: snapshot?.messages ?? null,
    historyCursor: snapshot?.historyCursor ?? null,
    promptFingerprints: snapshot?.promptFingerprints ?? null,
    lineId: snapshot?.activeLineId ?? snapshot?.lineId ?? null,
    resumeInfo: snapshot?.resumeInfo ?? { kind: 'interruption', interruptionKind: interruption.kind, interruptionId: interruption.interruptionId, approvalId: interruption.payload?.approvalId ?? null },
    waitingResume: true,
    interruption: freshInterruption,
    approval: freshApproval,
    resumeRequest: freshRequest,
    resolution: freshRequest.resolution,
  };
  let modelConfig = llm;
  if (!modelConfig) {
    try { modelConfig = loadModel(memberObj); } catch (error) {
      return { ok: false, outcome: 'error', code: 'MODEL_NOT_FOUND', error: String(error?.message ?? error), resumed: true, runId, sessionId };
    }
  }
  try {
    const { runCoordinator } = await import('./run-coordinator.mjs');
    const result = await runCoordinator({
      member: memberObj, memberDir, sessionId,
      text: requestPayload.text ?? '',
      attachments: Array.isArray(requestPayload.attachments) ? requestPayload.attachments : [],
      mode, researchStage: requestPayload.researchStage ?? 'research',
      emit, signal, llm: modelConfig, runtime, resumeState, requestId: options.requestId ?? null,
      ...(requestPayload.kind === 'child' ? { allowedCapabilities: Array.isArray(requestPayload.allowedCapabilities) ? requestPayload.allowedCapabilities : [] } : {}),
      ...options,
      ...(owner ? { owner } : {}),
    });
    return { ...result, ok: true, resumed: result.waiting ? false : true, resumeRequest: request };
  } catch (error) {
    return {
      ok: false, outcome: 'error', code: error?.code ?? 'RESUME_FAILED', error: String(error?.message ?? error),
      resumed: true, runId, sessionId, resumeRequest: request,
    };
  }
}

/** 扫描 pending/applied 的 ResumeRequest（只读文件入口，供 Host bootstrap 周期恢复）。 */
export function scanPendingResumeRequests({ memberDir } = {}) {
  const jobs = [];
  const diagnostics = [];
  let sessions = [];
  const base = path.join(memberDir, 'runs');
  try { sessions = fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { return { jobs, diagnostics }; }
  for (const sessionId of sessions) {
    const sessionDir = path.join(base, sessionId);
    let runs = [];
    try { runs = fs.readdirSync(sessionDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { continue; }
    for (const runId of runs) {
      for (const file of listJsonFiles(resumesDir(memberDir, sessionId, runId))) {
        const id = path.basename(file, '.json');
        const report = readResumeRequestFile({ memberDir, sessionId, runId, resumeRequestId: id, file });
        if (!report.ok) { diagnostics.push({ code: report.code, sessionId, runId, file, error: report.error ?? null }); continue; }
        const req = report.resumeRequest;
        if (!['pending', 'applied'].includes(req.status)) continue;
        const state = loadRunState({ memberDir, sessionId, runId });
        if (!state.ok) { diagnostics.push({ code: state.code ?? 'RUN_LOAD_FAILED', sessionId, runId, resumeRequestId: req.resumeRequestId }); continue; }
        if (isTerminalRun(state.run)) {
          if (req.status === 'pending') {
            try { rejectResumeRequest({ memberDir, sessionId, runId, resumeRequestId: req.resumeRequestId, error: `RUN_TERMINAL:${state.run.status}` }); } catch { /* ignore */ }
          }
          diagnostics.push({ code: 'RESUME_RUN_TERMINAL', sessionId, runId, status: state.run.status, resumeRequestId: req.resumeRequestId });
          continue;
        }
        if (state.run.status === 'waiting') {
          if (state.run.waitingReason === 'outcome_reconciliation') {
            diagnostics.push({ code: 'RESUME_WAITING_OUTCOME_RECONCILIATION_BLOCKED', sessionId, runId, resumeRequestId: req.resumeRequestId });
            continue;
          }
          jobs.push({ kind: 'waiting_resume', sessionId, runId, memberId: state.run.memberId, resumeRequestId: req.resumeRequestId, request: state.request, run: state.run });
        }
      }
    }
  }
  return { jobs, diagnostics };
}

/**
 * 崩溃窗口恢复：Interruption 已 resolved 但 ResumeRequest 尚未创建（在过滤 pending 后调用）。
 * 使用确定性幂等键 `recover:<interruptionId>`；不改原 resolution。
 */
export async function recoverResolvedInterruptions({ memberDir } = {}) {
  const recovered = [];
  const diagnostics = [];
  const scan = scanPendingInterruptions({ memberDir });
  diagnostics.push(...scan.diagnostics);
  for (const item of scan.found) {
    // found 只含 pending；已 resolved 的由下面直接扫描文件处理。
  }
  let sessions = [];
  const base = path.join(memberDir, 'runs');
  try { sessions = fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { return { recovered, diagnostics }; }
  for (const sessionId of sessions) {
    const sessionDir = path.join(base, sessionId);
    let runs = [];
    try { runs = fs.readdirSync(sessionDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { continue; }
    for (const runId of runs) {
      const dir = path.join(sessionDir, runId, 'interruptions');
      let files = [];
      try { files = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort(); } catch { continue; }
      for (const name of files) {
        const id = name.slice(0, -5);
        const fileReport = readInterruptionFile({ memberDir, sessionId, runId, interruptionId: id, file: path.join(dir, name) });
        if (!fileReport.ok) { diagnostics.push({ code: fileReport.code, sessionId, runId, file: path.join(dir, name), error: fileReport.error ?? null }); continue; }
        if (fileReport.interruption.status !== 'resolved') continue;
        const state = loadRunState({ memberDir, sessionId, runId });
        if (!state.ok || state.run.status !== 'waiting') continue;
        const existing = findResumeForInterruption(state, id);
        if (existing) continue;
        const resolution = fileReport.interruption.resolution;
        try {
          const result = await resolveRunInterruption({
            memberDir, sessionId, runId, interruptionId: id, resolution,
            source: 'recovery', idempotencyKey: `recover:${id}`, requestedBy: 'recovery',
            allowOutcomeReconciliation: fileReport.interruption.kind === 'outcome_reconciliation' && resolution?.verified === true,
          });
          if (result.ok && result.resumeRequest) recovered.push({ memberDir, sessionId, runId, resumeRequest: result.resumeRequest });
        } catch (error) {
          diagnostics.push({ code: error?.code ?? 'RECOVER_RESOLVED_INTERRUPTION_FAILED', sessionId, runId, interruptionId: id, error: String(error?.message ?? error) });
        }
      }
    }
  }
  return { recovered, diagnostics };
}

export { validateResumeRequest };


/** 崩溃恢复：Approval 已 decided 但 Interruption 尚未 resolved / 无 ResumeRequest → 按持久决策走统一解决入口。 */
export async function recoverPendingApprovalResolutions({ memberDir } = {}) {
  const recovered = [];
  const diagnostics = [];
  const scan = scanPendingInterruptions({ memberDir });
  diagnostics.push(...scan.diagnostics);
  for (const item of scan.found) {
    if (item.interruption.kind !== 'approval') continue;
    const approvalId = item.interruption.payload?.approvalId;
    if (!approvalId) continue;
    const state = loadRunState({ memberDir, sessionId: item.sessionId, runId: item.runId });
    if (!state.ok || state.run.status !== 'waiting') continue;
    const approval = state.projection.approvals?.[approvalId];
    if (!approval || !['approved', 'denied'].includes(approval.status)) continue;
    const file = readApprovalFile({ memberDir, sessionId: item.sessionId, runId: item.runId, approvalId });
    if (!file.ok || !sameJson(file.approval, approval)) {
      diagnostics.push({ code: 'APPROVAL_FILE_MISMATCH_RECOVERY', sessionId: item.sessionId, runId: item.runId, approvalId });
      continue;
    }
    const toolRecord = approval.status;
    if (!['approved', 'denied'].includes(toolRecord)) continue;
    try {
      const result = await resolveRunInterruption({
        memberDir, sessionId: item.sessionId, runId: item.runId,
        interruptionId: item.interruptionId,
        resolution: { approvalId, decision: approval.status },
        source: 'recovery_approval', idempotencyKey: `recover-approval:${approvalId}`,
        requestedBy: 'recovery',
      });
      if (result.ok && result.resumeRequest) {
        recovered.push({ memberDir, sessionId: item.sessionId, runId: item.runId, resumeRequest: result.resumeRequest, duplicate: result.duplicate });
      }
    } catch (error) {
      diagnostics.push({ code: error?.code ?? 'RECOVER_APPROVAL_FAILED', sessionId: item.sessionId, runId: item.runId, approvalId, error: String(error?.message ?? error) });
    }
  }
  return { recovered, diagnostics };
}

/** Host bootstrap 用：一次发现可恢复的等待恢复任务（仅持久化完成项；不自动解除无决策审批/未知副作用）。 */
export async function recoverPendingWaitingJobs({ memberDir, scanApprovals = true } = {}) {
  const diagnostics = [];
  const jobs = [];
  if (scanApprovals) {
    const approvalRecovery = await recoverPendingApprovalResolutions({ memberDir });
    diagnostics.push(...approvalRecovery.diagnostics);
  }
  const resolvedRecovery = await recoverResolvedInterruptions({ memberDir });
  diagnostics.push(...resolvedRecovery.diagnostics);
  const scan = scanPendingResumeRequests({ memberDir });
  diagnostics.push(...scan.diagnostics);
  const seen = new Set();
  for (const job of scan.jobs) {
    const key = `${job.sessionId}:${job.runId}:${job.resumeRequestId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    jobs.push(job);
  }
  return { jobs, diagnostics };
}
