// Phase 5.5：等待中的 Run 取消（含 Interruption/Approval/ResumeRequest 失效与 Child Run 传播）。
// 取消不复活终态 Run；审批/等待对象保留历史并标记 cancelled/rejected。
import { transitionRun } from '../domain/states.mjs';
import { assertDomainId, assertSessionId } from '../domain/ids.mjs';
import { loadRunState, isTerminalRun } from './run-state.mjs';
import { cancelInterruptionWait } from './interruption-runtime.mjs';
import { cancelApprovalsForRun } from './approval-manager.mjs';
import { rejectResumeRequest } from './resume-coordinator.mjs';
import { releaseRunOwnership } from './run-owner.mjs';

function nowIso() { return new Date().toISOString(); }
function runtimeError(code, message, extra = {}) { return Object.assign(new Error(`${code}:${message}`), { code, ...extra }); }

export async function cancelWaitingRun({
  memberDir, sessionId, runId, reason = 'cancelled', owner = null,
  onCancelChildren = null, now = null,
} = {}) {
  assertSessionId(sessionId);
  assertDomainId('run', runId);
  const initial = loadRunState({ memberDir, sessionId, runId });
  if (!initial.ok) throw runtimeError(initial.code ?? 'RUN_LOAD_FAILED', initial.error ?? initial.code);
  if (isTerminalRun(initial.run)) {
    return { ok: true, duplicate: true, alreadyTerminal: true, run: initial.run, status: initial.run.status };
  }
  if (initial.run.status !== 'waiting') {
    throw runtimeError('RUN_NOT_WAITING', `Run 当前 ${initial.run.status}，不是可取消的 waiting 状态`);
  }
  const at = now ?? nowIso();
  const pendingId = initial.projection.pendingInterruptionId;
  const childRequestIds = [];
  if (pendingId) {
    const interruption = initial.projection.interruptions?.[pendingId];
    if (interruption?.kind === 'child_run' && Array.isArray(interruption.payload?.childRequestIds)) {
      childRequestIds.push(...interruption.payload.childRequestIds);
    }
  }
  let run = transitionRun(initial.run, 'cancelling', { at });
  await initial.persistence.recordRun(run, 'run/cancelling');
  let interruptionCancelled = null;
  const diagnostics = [];
  if (pendingId) {
    try {
      const out = await cancelInterruptionWait({ memberDir, sessionId, runId, interruptionId: pendingId, reason, now: at });
      interruptionCancelled = out.interruption;
    } catch (error) {
      diagnostics.push({ code: error?.code ?? 'CANCEL_INTERRUPTION_FAILED', error: String(error?.message ?? error) });
    }
  }
  let approvals = [];
  try {
    const approvalOut = await cancelApprovalsForRun({ memberDir, sessionId, runId, reason, now: at });
    approvals = approvalOut.cancelled ?? [];
  } catch (error) {
    diagnostics.push({ code: error?.code ?? 'CANCEL_APPROVALS_FAILED', error: String(error?.message ?? error) });
  }
  const rejectedResumes = [];
  for (let guard = 0; guard < 20; guard += 1) {
    const fresh = loadRunState({ memberDir, sessionId, runId });
    if (!fresh.ok) break;
    const pending = (fresh.projection.resumeRequestOrder ?? [])
      .map((id) => fresh.projection.resumeRequests[id])
      .find((req) => req?.status === 'pending');
    if (!pending) break;
    try {
      const rejected = await rejectResumeRequest({ memberDir, sessionId, runId, resumeRequestId: pending.resumeRequestId, error: `RUN_CANCELLED:${reason}`, now: at });
      rejectedResumes.push(rejected.resumeRequest);
    } catch (error) {
      diagnostics.push({ code: error?.code ?? 'CANCEL_RESUME_REJECT_FAILED', resumeRequestId: pending.resumeRequestId, error: String(error?.message ?? error) });
      break;
    }
  }
  const beforeFinal = loadRunState({ memberDir, sessionId, runId });
  if (!beforeFinal.ok) throw runtimeError(beforeFinal.code ?? 'RUN_LOAD_FAILED', beforeFinal.error ?? beforeFinal.code);
  if (!['cancelled', 'failed', 'completed'].includes(beforeFinal.run.status)) {
    run = transitionRun(beforeFinal.run, 'cancelled', { at, error: String(reason ?? 'cancelled') });
    await beforeFinal.persistence.recordRun(run, 'run/cancelled');
  } else {
    run = beforeFinal.run;
  }
  if (owner) {
    try { await releaseRunOwnership({ memberDir, sessionId, runId, owner }); } catch { /* ignore */ }
  }
  let childrenCancelled = [];
  if (typeof onCancelChildren === 'function') {
    try {
      const childOut = await onCancelChildren({ parentSessionId: sessionId, parentRunId: runId, reason, childRequestIds });
      childrenCancelled = childOut?.cancelled ?? childOut ?? [];
    } catch (error) {
      diagnostics.push({ code: error?.code ?? 'CANCEL_CHILDREN_FAILED', error: String(error?.message ?? error) });
    }
  }
  return {
    ok: true, duplicate: false, run, status: run.status,
    interruption: interruptionCancelled, approvals, rejectedResumes,
    childRequestIds, childrenCancelled, diagnostics,
  };
}
