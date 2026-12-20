// Phase 5.4/5.5：Child Run Manager。
// 职责：持久化 ChildRunRequest、创建独立 Child Run/子 Session/Owner/Event Log、调度（经 Host Scheduler/Actor）、
// 收集 ChildResult、聚合/幂等/取消传播/父子崩溃恢复；不直接修改 Parent Step/Action/History，也不调用 Parent Loop。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createChildRunRequest, transitionChildRunRequest, createChildResult, validateChildResult,
  validateChildRunRequest,
} from '../domain/interruptions.mjs';
import { newChildRequestId, assertDomainId, assertSessionId } from '../domain/ids.mjs';
import { loadRunState, isTerminalRun, withRunPhase5Lock } from './run-state.mjs';
import {
  writeChildRequestFile, readChildRequestFile, writeChildResultFile, readChildResultFile,
  childrenDir, listJsonFiles,
} from './interruption-store.mjs';
import { admitRun, cancelQueuedRun, loadRunForRecovery } from './run-admission.mjs';
import { claimRunOwnership, releaseRunOwnership } from './run-owner.mjs';
import { createRunPersistence } from './run-persistence.mjs';
import { resolveRunInterruption } from './resume-coordinator.mjs';
import { scanPendingInterruptions } from './interruption-runtime.mjs';

function nowIso() { return new Date().toISOString(); }
function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
function sameJson(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function runtimeError(code, message, extra = {}) {
  return Object.assign(new Error(`${code}:${message}`), { code, ...extra });
}
function childCapabilityPrompt(request) {
  const lines = [request.objective];
  if (request.input !== undefined && request.input !== null && !(typeof request.input === 'object' && Object.keys(request.input).length === 0)) {
    lines.push(`输入（仅父 Run 明确提供）：${JSON.stringify(request.input)}`);
  }
  if (Array.isArray(request.contextRefs) && request.contextRefs.length > 0) {
    lines.push(`contextRefs（仅可引用这些持久化引用，不复制父 Session 历史）：${JSON.stringify(request.contextRefs)}`);
  }
  if (request.expectedOutput !== undefined && request.expectedOutput !== null) {
    lines.push(`期望输出：${JSON.stringify(request.expectedOutput)}`);
  }
  if (Array.isArray(request.allowedCapabilities)) {
    lines.push(`允许能力：${request.allowedCapabilities.length ? request.allowedCapabilities.join(', ') : '（无工具能力，只能直接回答）'}`);
  }
  return lines.join('\n');
}

export function createChildRunManager({
  memberDir, owner = null, enqueueChild = null, onParentResumeReady = null,
  stopChild = null, onDiagnostic = null,
} = {}) {
  const manager = {
    memberDir, owner, enqueueChild, onParentResumeReady, stopChild,
    diagnostics: [],
  };
  const diag = (entry) => {
    if (!entry) return;
    manager.diagnostics.push({ at: nowIso(), ...entry });
    if (manager.diagnostics.length > 200) manager.diagnostics.splice(0, manager.diagnostics.length - 200);
    try { onDiagnostic?.(entry); } catch { /* ignore */ }
  };

  function findRequestByContent(projection, { parentRunId, providerCallId, idempotencyKey, requestId }) {
    for (const id of projection.childRequestOrder ?? []) {
      const req = projection.childRequests[id];
      if (!req) continue;
      if (requestId && req.requestId === requestId) return req;
      if (idempotencyKey && (req.metadata?.idempotencyKey === idempotencyKey)) return req;
      if (providerCallId && req.metadata?.providerCallId === providerCallId) return req;
    }
    return null;
  }

  /**
   * 显式 Child Run 委派：校验父 Run/Step/参数 → admit 子 Run（独立 Run ID/Event Log/Owner/子 Session）→ 持久化 ChildRunRequest。
   * schedule=false 由 Coordinator 在父 Run 等待落盘后再调用 scheduleChildRequests（避免父 Run 并发写/过早完成竞态）。
   */
  async function requestChildRun({
    parentSessionId, parentRunId, parentStepId, objective, input = {}, contextRefs = [],
    expectedOutput = null, allowedCapabilities = [], providerCallId = null, modelStepId = null,
    requestId = null, idempotencyKey = null, memberId = null, member = null,
    persistence: providedPersistence = null, state: providedState = null,
    schedule = false, now = null,
  } = {}) {
    assertSessionId(parentSessionId);
    assertDomainId('run', parentRunId);
    assertDomainId('step', parentStepId);
    let persistence = providedPersistence ?? null;
    if (!persistence) {
      const loaded = providedState ?? loadRunState({ memberDir, sessionId: parentSessionId, runId: parentRunId });
      if (!loaded.ok) throw runtimeError(loaded.code ?? 'PARENT_RUN_LOAD_FAILED', loaded.error ?? loaded.code);
      persistence = loaded.persistence;
    }
    // P0-1/P0-2：父 Run 状态/幂等检查、子 Run admission、ChildRunRequest 文件与父事件在同一父 Run 事务内完成，
    // 并发同幂等键请求由父 Run 事件锁串行化，避免重复创建子 Run 或父子状态分裂。
    let outcome = null;
    let scheduleAfter = false;
    await persistence.mutate(async (m) => {
      const projection = m.projection;
      if (isTerminalRun(projection.run)) throw runtimeError('PARENT_RUN_TERMINAL', `父 Run 已是终态 ${projection.run.status}`);
      if (projection.run.status !== 'running') throw runtimeError('PARENT_RUN_NOT_RUNNING', `父 Run 当前 ${projection.run.status}，不能委派子任务`);
      if (projection.run.kind === 'child') throw runtimeError('CHILD_RUN_NESTING_FORBIDDEN', 'Child Run 不能再委派 Child Run');
      if (projection.run.sessionId !== parentSessionId || projection.run.runId !== parentRunId) throw runtimeError('PARENT_RUN_MISMATCH', '父 Run 身份不匹配');
      const step = projection.steps?.[parentStepId] ?? null;
      if (!step || step.runId !== parentRunId) throw runtimeError('CHILD_PARENT_STEP_NOT_FOUND', `父 Step 不存在：${parentStepId}`);
      if (['completed', 'failed', 'cancelled', 'skipped'].includes(step.status)) throw runtimeError('CHILD_PARENT_STEP_TERMINAL', `父 Step 已终态：${step.status}`);
      const resolvedKey = typeof idempotencyKey === 'string' && idempotencyKey.trim() !== ''
        ? idempotencyKey.trim()
        : (providerCallId ? `${parentRunId}:${providerCallId}` : null);
      const existingReq = findRequestByContent(projection, { parentRunId, providerCallId, idempotencyKey: resolvedKey, requestId });
      if (existingReq) {
        const same = existingReq.objective === String(objective ?? '')
          && sameJson(existingReq.input, input ?? {})
          && sameJson(existingReq.contextRefs, Array.isArray(contextRefs) ? contextRefs : [])
          && sameJson(existingReq.allowedCapabilities, Array.isArray(allowedCapabilities) ? allowedCapabilities : []);
        if (!same) throw runtimeError('CHILD_REQUEST_CONFLICT', '重复 ChildRunRequest 内容不同');
        const file = readChildRequestFile({ memberDir, sessionId: parentSessionId, runId: parentRunId, requestId: existingReq.requestId });
        if (!file.ok) throw runtimeError(file.code ?? 'CHILD_REQUEST_FILE_INVALID', file.error ?? 'ChildRunRequest 文件缺失/损坏');
        const childRunId = existingReq.childRunId ?? null;
        scheduleAfter = Boolean(schedule && childRunId);
        outcome = { ok: true, duplicate: true, childRequest: existingReq, file: file.file, persistence, childRunId, duplicateRequestId: existingReq.requestId };
        return;
      }
      const at = now ?? nowIso();
      const reqId = requestId ?? newChildRequestId();
      const childSessionId = `s-child-${reqId.slice(-12)}-${crypto.randomBytes(2).toString('hex')}`.slice(0, 120);
      const baseInput = {
        requestId: reqId, parentRunId, parentStepId,
        objective: String(objective ?? ''),
        input: input === undefined ? {} : input,
        contextRefs: Array.isArray(contextRefs) ? contextRefs.map(String) : [],
        expectedOutput: expectedOutput === undefined ? null : expectedOutput,
        allowedCapabilities: Array.isArray(allowedCapabilities) ? allowedCapabilities.map(String) : [],
        createdAt: at, status: 'requested',
        parentSessionId, memberId: memberId ?? projection.memberId ?? null,
        childSessionId,
        metadata: {
          providerCallId: providerCallId ?? null, modelStepId: modelStepId ?? null,
          idempotencyKey: resolvedKey,
        },
      };
      // 先校验纯领域规则（objective 非空/JSON/ID），再创建子 Run。
      const validatedShape = createChildRunRequest(baseInput, { now: at });
      const childText = childCapabilityPrompt(validatedShape);
      const ownerForChild = owner ?? null;
      const childAdmitted = await admitRun({
        memberDir, memberId: validatedShape.memberId ?? projection.memberId, sessionId: childSessionId,
        text: childText, attachments: [], mode: 'normal', researchStage: 'research',
        taskId: projection.taskId ?? null, requestId: reqId, submissionId: '',
        owner: ownerForChild, kind: 'child', parentRunId, parentStepId, childRequestId: reqId,
        extraRequest: {
          kind: 'child', parentRunId, parentStepId, parentSessionId, childRequestId: reqId,
          objective: validatedShape.objective, childInput: validatedShape.input,
          contextRefs: validatedShape.contextRefs, expectedOutput: validatedShape.expectedOutput,
          allowedCapabilities: validatedShape.allowedCapabilities,
          providerCallId: providerCallId ?? null, modelStepId: modelStepId ?? null,
        },
      });
      const childRequest = transitionChildRunRequest(createChildRunRequest({
        ...baseInput,
        childRunId: childAdmitted.runId,
        status: 'requested',
      }, { now: at }), 'scheduled', { at });
      const file = writeChildRequestFile({ memberDir, sessionId: parentSessionId, runId: parentRunId, childRequest });
      // 文件先落盘，再追加 Parent 事件；事件为提交点。
      m.append({ type: 'child/requested', payload: { childRequest }, refs: { stepId: childRequest.parentStepId } });
      outcome = {
        ok: true, duplicate: false, childRequest: { ...childRequest, childRunId: childAdmitted.runId },
        childRunId: childAdmitted.runId, childSessionId, file, persistence,
        childAdmitted,
      };
    });
    if (scheduleAfter && outcome?.duplicateRequestId) {
      await scheduleChildRequests([outcome.duplicateRequestId]);
    }
    if (outcome) delete outcome.duplicateRequestId;
    return outcome;
  }

  /** 把已持久化的 Child Run 交给 Host Scheduler/SessionActor（子 Session 独立 Actor，受总槽位约束）。 */
  async function scheduleChildRequests(requestIds, { parentSessionId, parentRunId } = {}) {
    const scheduled = [];
    for (const requestId of requestIds ?? []) {
      // 找父 Run（优先显式；否则按 requestId 扫描最近文件成本低）
      let parentState = null;
      if (parentSessionId && parentRunId) parentState = loadRunState({ memberDir, sessionId: parentSessionId, runId: parentRunId });
      if (!parentState || !parentState.ok) {
        diag({ code: 'CHILD_SCHEDULE_PARENT_UNKNOWN', requestId, parentSessionId: parentSessionId ?? null, parentRunId: parentRunId ?? null });
        continue;
      }
      const req = parentState.projection.childRequests?.[requestId];
      if (!req) { diag({ code: 'CHILD_REQUEST_NOT_FOUND', requestId, parentRunId }); continue; }
      if (req.status === 'cancelled') continue;
      const childRunId = req.childRunId;
      if (!childRunId) { diag({ code: 'CHILD_REQUEST_NO_RUN', requestId }); continue; }
      const childState = loadRunForRecovery({ memberDir, sessionId: req.childSessionId, runId: childRunId });
      if (!childState.ok) { diag({ code: 'CHILD_RUN_LOAD_FAILED', requestId, childRunId, code2: childState.code }); continue; }
      if (childState.run.status !== 'queued') continue;
      if (typeof enqueueChild !== 'function') {
        diag({ code: 'CHILD_ENQUEUE_UNAVAILABLE', requestId, childRunId });
        continue;
      }
      const ownerToken = childState.owner && typeof childState.owner === 'object' && childState.owner.ownerId
        ? (childState.owner.v ? childState.owner : { ...childState.owner, v: 1 })
        : null;
      const queued = await enqueueChild({
        kind: 'child_run', sessionId: req.childSessionId, runId: childRunId,
        memberId: req.memberId ?? parentState.projection.memberId,
        parentSessionId, parentRunId, parentStepId: req.parentStepId,
        childRequestId: req.requestId, providerCallId: req.metadata?.providerCallId ?? null,
        childRequest: req,
        admittedRun: { run: childState.run, projection: childState.projection, request: childState.request, owner: ownerToken },
        fencedOwner: ownerToken,
        request: childState.request,
      });
      if (queued !== false) scheduled.push({ requestId, childRunId, childSessionId: req.childSessionId });
    }
    return { ok: true, scheduled };
  }

  function findParentOfChildRun({ childRunId, childSessionId, parentRunId = null, parentSessionId = null }) {
    if (parentRunId && parentSessionId) return { parentRunId, parentSessionId };
    const scan = loadRunForRecovery({ memberDir, sessionId: childSessionId, runId: childRunId });
    if (!scan.ok) return null;
    const req = scan.request ?? {};
    if (req.parentRunId && req.parentSessionId) return { parentRunId: req.parentRunId, parentSessionId: req.parentSessionId, request: req };
    return null;
  }

  /** 子 Run 结束（完成/失败/取消/未知）→ 持久化 ChildResult → 父事件 → 满足条件经统一 Resume 恢复父 Run。 */
  async function recordChildOutcome({
    childRunId, childSessionId, parentSessionId = null, parentRunId = null,
    childRequestId = null, providerCallId = null, status, summary = '', output = null,
    artifactRefs = [], error = null, now = null,
  } = {}) {
    assertDomainId('run', childRunId);
    const childState = loadRunState({ memberDir, sessionId: childSessionId, runId: childRunId });
    if (!childState.ok) return { ok: false, code: childState.code, error: childState.error };
    const childRun = childState.run;
    if (childRun.kind !== 'child') return { ok: false, code: 'NOT_A_CHILD_RUN' };
    const parentInfo = findParentOfChildRun({ childRunId, childSessionId, parentRunId, parentSessionId });
    if (!parentInfo) return { ok: false, code: 'CHILD_PARENT_UNKNOWN' };
    return withRunPhase5Lock({ memberDir, sessionId: parentInfo.parentSessionId, runId: parentInfo.parentRunId }, async () => {
      const parentState = loadRunState({ memberDir, sessionId: parentInfo.parentSessionId, runId: parentInfo.parentRunId });
      if (!parentState.ok) return { ok: false, code: parentState.code, error: parentState.error };
      const at = now ?? nowIso();
      const resultStatus = ['completed', 'failed', 'cancelled', 'waiting', 'outcome_unknown'].includes(status) ? status : 'failed';
      // P0-1/P0-2：Result 文件与 Parent child/result_recorded 事件在 Parent Run Mutation 事务内提交，
      // 基于最新 Projection 检查重复/冲突，防止并发 ChildResult 重复注入或越界覆盖。
      let outcome = null;
      let shouldResolveWait = false;
      let resolveReason = 'child_result';
      await parentState.persistence.mutate(async (m) => {
        const projection = m.projection;
        const reqId = childRequestId ?? parentInfo.request?.childRequestId ?? childRun.childRequestId ?? null;
        const req = reqId ? projection.childRequests?.[reqId] ?? null : null;
        if (!req) {
          outcome = { ok: false, code: 'CHILD_REQUEST_NOT_FOUND', childRequestId: reqId };
          return;
        }
        const existingFile = readChildResultFile({ memberDir, sessionId: childSessionId, childRunId });
        if (existingFile.ok) {
          const existing = existingFile.result;
          if (existing.status === resultStatus) {
            outcome = { ok: true, duplicate: true, result: existing };
            shouldResolveWait = true;
            resolveReason = 'duplicate_child_result';
            return;
          }
          diag({ code: 'CHILD_RESULT_CONFLICT', childRunId, existingStatus: existing.status, incomingStatus: resultStatus });
          outcome = { ok: false, code: 'CHILD_RESULT_CONFLICT', childRunId };
          return;
        }
        const priorProjectionResult = projection.childResults?.[childRunId] ?? null;
        if (priorProjectionResult) {
          if (priorProjectionResult.status !== resultStatus) {
            diag({ code: 'CHILD_RESULT_CONFLICT', childRunId, existingStatus: priorProjectionResult.status, incomingStatus: resultStatus });
            outcome = { ok: false, code: 'CHILD_RESULT_CONFLICT', childRunId };
            return;
          }
          // Event Log 已有结果但文件缺失：补写文件作为可校验副本，不重复追加事件。
          try { writeChildResultFile({ memberDir, sessionId: childSessionId, childRunId, result: priorProjectionResult }); } catch { /* 诊断由后续读取给出 */ }
          outcome = { ok: true, duplicate: true, result: priorProjectionResult };
          shouldResolveWait = true;
          resolveReason = 'duplicate_child_result';
          return;
        }
        const result = createChildResult({
          childRunId, parentRunId: parentInfo.parentRunId, requestId: reqId, parentStepId: req.parentStepId,
          status: resultStatus, summary: String(summary ?? '').slice(0, 8000), output: output === undefined ? null : output,
          artifactRefs: Array.isArray(artifactRefs) ? artifactRefs : [], error: error === undefined ? null : error,
          completedAt: at,
        }, { now: at });
        const childFile = writeChildResultFile({ memberDir, sessionId: childSessionId, childRunId, result });
        if (isTerminalRun(projection.run)) {
          try {
            m.append({
              type: 'child/result_recorded',
              payload: { childResult: result },
              refs: { stepId: result.parentStepId ?? undefined },
            });
          } catch (e) {
            diag({ code: 'CHILD_PARENT_EVENT_FAILED', childRunId, error: String(e?.message ?? e) });
          }
          outcome = { ok: true, duplicate: false, result, file: childFile, parentTerminal: true, parentResolution: { ok: false, code: 'PARENT_RUN_TERMINAL' }, skipResolve: true };
          return;
        }
        m.append({
          type: 'child/result_recorded',
          payload: { childResult: result },
          refs: { stepId: result.parentStepId ?? undefined },
        });
        outcome = { ok: true, duplicate: false, result, file: childFile };
        shouldResolveWait = true;
      });
      if (!outcome || outcome.skipResolve || !shouldResolveWait) {
        if (outcome) delete outcome.skipResolve;
        return outcome;
      }
      const parentResolution = await maybeResolveParentWait({
        parentSessionId: parentInfo.parentSessionId, parentRunId: parentInfo.parentRunId, reason: resolveReason, _locked: true,
      });
      return { ...outcome, parentResolution };
    });
  }

  /** 若 Parent 正等待 child_run 且所有子请求都有最终 ChildResult → 通过统一 Resume 入口解决等待。 */
  async function maybeResolveParentWait({ parentSessionId, parentRunId, reason = 'child_result', _locked = false }) {
    if (!_locked) return withRunPhase5Lock({ memberDir, sessionId: parentSessionId, runId: parentRunId }, () => maybeResolveParentWait({ parentSessionId, parentRunId, reason, _locked: true }));
    const state = loadRunState({ memberDir, sessionId: parentSessionId, runId: parentRunId });
    if (!state.ok) return { ok: false, code: state.code };
    if (isTerminalRun(state.run)) return { ok: false, code: 'PARENT_RUN_TERMINAL' };
    if (state.run.status !== 'waiting' || state.run.waitingReason !== 'child_run') return { ok: false, code: 'PARENT_NOT_WAITING_CHILD' };
    const interruption = state.projection.interruptions?.[state.projection.pendingInterruptionId] ?? null;
    if (!interruption || interruption.kind !== 'child_run' || interruption.status !== 'pending') return { ok: false, code: 'CHILD_INTERRUPTION_NOT_PENDING' };
    const requestIds = Array.isArray(interruption.payload?.childRequestIds) ? interruption.payload.childRequestIds : [];
    const results = [];
    for (const requestId of requestIds) {
      const req = state.projection.childRequests?.[requestId];
      if (!req) return { ok: false, code: 'CHILD_REQUEST_MISSING', requestId };
      const childRunId = req.childRunId;
      const childResult = state.projection.childResults?.[childRunId] ?? null;
      if (!childResult || !['completed', 'failed', 'cancelled', 'outcome_unknown'].includes(childResult.status)) {
        return { ok: false, code: 'CHILD_RESULTS_PENDING', pending: requestIds.filter((id) => !state.projection.childResults?.[state.projection.childRequests?.[id]?.childRunId]) };
      }
      results.push({ childRunId, requestId, status: childResult.status, summary: childResult.summary, output: childResult.output, artifactRefs: childResult.artifactRefs, error: childResult.error });
    }
    const idempotencyKey = `child-results:${parentRunId}:${interruption.interruptionId}:${results.map((r) => r.childRunId).sort().join(',')}`;
    try {
      const resolved = await resolveRunInterruption({
        memberDir, sessionId: parentSessionId, runId: parentRunId,
        interruptionId: interruption.interruptionId,
        resolution: { childResults: results, childRequestIds: requestIds, reason },
        source: 'child_run', idempotencyKey, requestedBy: 'child_run_manager', _locked: true,
      });
      if (resolved.ok && resolved.resumeRequest && typeof onParentResumeReady === 'function') {
        try { await onParentResumeReady({ parentSessionId, parentRunId, resumeRequestId: resolved.resumeRequest.resumeRequestId, duplicate: resolved.duplicate === true }); } catch (e) { diag({ code: 'PARENT_RESUME_ENQUEUE_FAILED', parentRunId, error: String(e?.message ?? e) }); }
      }
      return { ok: true, resumeRequestId: resolved.resumeRequest?.resumeRequestId ?? null, duplicate: resolved.duplicate === true };
    } catch (error) {
      return { ok: false, code: error?.code ?? 'PARENT_RESOLVE_FAILED', error: String(error?.message ?? error) };
    }
  }

  /** 单个 Child 取消：排队/created 直接取消并交付 cancelled 结果；活跃由 Host stopChild 取消（不自动取消兄弟）。 */
  async function cancelChildRequest({
    parentSessionId, parentRunId, childRequestId, reason = 'child_cancelled', propagateToQueued = true, now = null,
  } = {}) {
    const state = loadRunState({ memberDir, sessionId: parentSessionId, runId: parentRunId });
    if (!state.ok) return { ok: false, code: state.code };
    const req = state.projection.childRequests?.[childRequestId];
    if (!req) return { ok: false, code: 'CHILD_REQUEST_NOT_FOUND' };
    if (req.status === 'cancelled') return { ok: true, duplicate: true, cancelled: true };
    if (['completed', 'failed'].includes(req.status)) return { ok: false, code: 'CHILD_REQUEST_TERMINAL', status: req.status };
    const childRunId = req.childRunId;
    if (childRunId) {
      const childState = loadRunState({ memberDir, sessionId: req.childSessionId, runId: childRunId });
      const childOwnerToken = childState.ok && childState.ownerEvent && childState.ownerEvent.ownerId
        ? (childState.ownerEvent.v ? childState.ownerEvent : { ...childState.ownerEvent, v: 1 })
        : owner;
      if (childState.ok && childState.run.status === 'waiting') {
        try {
          const { cancelWaitingRun } = await import('./run-cancel.mjs');
          await cancelWaitingRun({ memberDir, sessionId: req.childSessionId, runId: childRunId, reason, owner: childOwnerToken, now });
          await recordChildOutcome({
            childRunId, childSessionId: req.childSessionId, parentSessionId, parentRunId,
            childRequestId, status: 'cancelled', summary: `子任务取消：${reason}`, output: null,
            error: { code: 'CHILD_CANCELLED', reason }, now,
          });
          return { ok: true, cancelled: true, childRunId, waiting: true };
        } catch (e) { diag({ code: 'CHILD_WAITING_CANCEL_FAILED', childRunId, error: String(e?.message ?? e) }); }
      }
      if (childState.ok && ['created', 'queued', 'interrupted'].includes(childState.run.status) && propagateToQueued) {
        try {
          await cancelQueuedRun({ memberDir, sessionId: req.childSessionId, runId: childRunId, memberId: req.memberId ?? null, owner: childOwnerToken, reason });
        } catch (e) { diag({ code: 'CHILD_QUEUED_CANCEL_FAILED', childRunId, error: String(e?.message ?? e) }); }
        await recordChildOutcome({
          childRunId, childSessionId: req.childSessionId, parentSessionId, parentRunId,
          childRequestId, status: 'cancelled', summary: `子任务取消：${reason}`, output: null,
          error: { code: 'CHILD_CANCELLED', reason }, now,
        });
        return { ok: true, cancelled: true, childRunId, queued: true };
      }
      if (typeof stopChild === 'function') {
        const stopped = await stopChild({ childRunId, childSessionId: req.childSessionId, parentSessionId, parentRunId, childRequestId, reason });
        if (stopped) return { ok: true, cancelled: true, childRunId, active: true, stop: stopped };
      }
    }
    // 尚未创建子 Run 或无法停止：持久标记请求取消并交付 cancelled 结果（不伪造成功）。
    try {
      const current = loadRunState({ memberDir, sessionId: parentSessionId, runId: parentRunId });
      if (current.ok) {
        await current.persistence.mutate(async (m) => {
          const cur = m.projection.childRequests?.[childRequestId];
          if (!cur) return;
          if (cur.status === 'cancelled') return;
          if (['completed', 'failed'].includes(cur.status)) {
            throw runtimeError('CHILD_REQUEST_TERMINAL', `ChildRequest 已终态：${cur.status}`);
          }
          const next = transitionChildRunRequest(cur, 'cancelled', { at: now ?? nowIso() });
          writeChildRequestFile({ memberDir, sessionId: parentSessionId, runId: parentRunId, childRequest: next });
          m.append({
            type: 'child/cancelled',
            payload: { requestId: childRequestId, reason },
            refs: { turnId: m.projection.turnId ?? undefined },
          });
        });
      }
    } catch (e) { diag({ code: 'CHILD_CANCEL_EVENT_FAILED', childRequestId, error: String(e?.message ?? e) }); }
    return { ok: true, cancelled: true, childRunId, marked: true };
  }

  /** Parent 取消默认向活跃 Child Run 传播（逐个取消，不取消父 Run 本身；由调用方负责父 Run）。 */
  async function cancelChildrenForParent({ parentSessionId, parentRunId, reason = 'parent_cancelled' } = {}) {
    const state = loadRunState({ memberDir, sessionId: parentSessionId, runId: parentRunId });
    if (!state.ok) return { ok: false, code: state.code, cancelled: [] };
    const ids = (state.projection.childRequestOrder ?? []).filter((id) => {
      const req = state.projection.childRequests[id];
      return req && !['completed', 'failed', 'cancelled'].includes(req.status);
    });
    const cancelled = [];
    for (const id of ids) {
      try {
        const result = await cancelChildRequest({ parentSessionId, parentRunId, childRequestId: id, reason });
        cancelled.push({ requestId: id, ...result });
      } catch (e) {
        cancelled.push({ requestId: id, ok: false, code: e?.code ?? 'CHILD_CANCEL_FAILED', error: String(e?.message ?? e) });
      }
    }
    return { ok: true, cancelled };
  }

  /** 父/子崩溃恢复：已有 ChildResult 但父仍在等待 → 统一解决父等待；返回是否产生恢复任务。 */
  async function recoverPendingChildWaits({ scan = null } = {}) {
    const diagnostics = [];
    const interruptScan = scan ?? scanPendingInterruptions({ memberDir });
    diagnostics.push(...(interruptScan.diagnostics ?? []));
    const recovered = [];
    for (const item of interruptScan.found ?? []) {
      if (item.interruption.kind !== 'child_run') continue;
      const state = loadRunState({ memberDir, sessionId: item.sessionId, runId: item.runId });
      if (!state.ok || state.run.status !== 'waiting') continue;
      const result = await maybeResolveParentWait({ parentSessionId: item.sessionId, parentRunId: item.runId, reason: 'recovery' });
      if (result.ok) recovered.push({ parentSessionId: item.sessionId, parentRunId: item.runId, resumeRequestId: result.resumeRequestId });
      else if (!['CHILD_RESULTS_PENDING', 'CHILD_INTERRUPTION_NOT_PENDING'].includes(result.code)) {
        diagnostics.push({ code: result.code ?? 'RECOVER_CHILD_WAIT_FAILED', sessionId: item.sessionId, runId: item.runId, error: result.error ?? null });
      }
    }
    return { recovered, diagnostics };
  }

  /** 列出某 Parent 的所有 ChildRequest/ChildResult（API/Trace 用）。 */
  function listChildrenForParent({ parentSessionId, parentRunId } = {}) {
    const state = loadRunState({ memberDir, sessionId: parentSessionId, runId: parentRunId });
    if (!state.ok) return { ok: false, code: state.code };
    const requests = (state.projection.childRequestOrder ?? []).map((id) => {
      const req = state.projection.childRequests[id];
      const result = req?.childRunId ? state.projection.childResults?.[req.childRunId] ?? null : null;
      return { request: req, result };
    });
    return { ok: true, parentRunId, children: requests };
  }

  manager.requestChildRun = requestChildRun;
  manager.scheduleChildRequests = scheduleChildRequests;
  manager.recordChildOutcome = recordChildOutcome;
  manager.maybeResolveParentWait = maybeResolveParentWait;
  manager.cancelChildRequest = cancelChildRequest;
  manager.cancelChildrenForParent = cancelChildrenForParent;
  manager.recoverPendingChildWaits = recoverPendingChildWaits;
  manager.listChildrenForParent = listChildrenForParent;
  manager.diagnostics = manager.diagnostics;
  return manager;
}
