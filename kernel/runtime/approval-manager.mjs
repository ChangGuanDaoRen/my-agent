// Phase 5.2：Approval 生命周期管理。只持久化/校验/决策审批，不执行工具、不调用模型。
// 审批绑定具体 Action 与参数指纹；决策幂等；恢复时由 Coordinator/ActionExecutor 重新校验权限与策略。
import {
  createApproval, transitionApproval, validateApproval,
  canTransitionApproval, APPROVAL_STATUSES,
} from '../domain/interruptions.mjs';
import { newApprovalId, assertDomainId, assertSessionId } from '../domain/ids.mjs';
import { loadRunState, isTerminalRun } from './run-state.mjs';
import {
  writeApprovalFile, readApprovalFile, approvalsDir, listJsonFiles,
} from './interruption-store.mjs';
import {
  evaluateActionPolicy, actionFingerprintOf, approvalPolicyVersionOf, permissionSnapshotOf,
  approvalMatchesAction,
} from './action-policy.mjs';

function nowIso() { return new Date().toISOString(); }
function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
function sameJson(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function runtimeError(code, message, extra = {}) {
  return Object.assign(new Error(`${code}:${message}`), { code, ...extra });
}

function findApprovalEntry(state, approvalId) {
  const projectionApproval = state.projection.approvals[approvalId] ?? null;
  const file = projectionApproval
    ? readApprovalFile({ memberDir: state.persistence.memberDir, sessionId: state.persistence.sessionId, runId: state.persistence.runId, approvalId })
    : { ok: false, code: 'APPROVAL_FILE_MISSING' };
  return { projectionApproval, file };
}

/** 创建并持久化 Approval（文件先在事件前；由 ActionExecutor/Coordinator 在 Action awaiting_approval 后调用）。 */
export async function createApprovalRequest({
  memberDir, sessionId, runId, action, member, tool = null, policy = null,
  planMode = false, planStage = 'research', requestedBy = 'policy',
  state: providedState = null, persistence: providedPersistence = null, now = null,
} = {}) {
  assertSessionId(sessionId);
  assertDomainId('run', runId);
  const state = providedState ?? (providedPersistence
    ? { ok: true, projection: providedPersistence.projection, run: providedPersistence.projection.run, persistence: providedPersistence }
    : loadRunState({ memberDir, sessionId, runId }));
  if (!state.ok) throw runtimeError(state.code ?? 'RUN_LOAD_FAILED', state.error ?? state.code);
  const { persistence, projection } = state;
  if (isTerminalRun(projection.run)) throw runtimeError('RUN_TERMINAL', `Run 已是终态 ${projection.run.status}`);
  const actionFromProjection = projection.actions?.[action?.actionId] ?? null;
  if (!actionFromProjection) throw runtimeError('ACTION_NOT_FOUND', `Action 不存在：${action?.actionId ?? ''}`);
  if (!actionFromProjection.runId || actionFromProjection.runId !== runId) throw runtimeError('ACTION_RUN_MISMATCH', 'Action 与 Run 不匹配');
  if (action?.stepId && actionFromProjection.stepId !== action.stepId) throw runtimeError('ACTION_STEP_MISMATCH', 'Action Step 不匹配');
  const fingerprint = actionFingerprintOf(actionFromProjection);
  if (!fingerprint) throw runtimeError('ACTION_FINGERPRINT_FAILED', '无法计算 Action 指纹');
  const policyResult = policy ?? evaluateActionPolicy({
    member, tool, toolName: actionFromProjection.name, planMode, planStage,
  });
  const at = now ?? nowIso();
  let approval = createApproval({
    approvalId: newApprovalId(),
    runId,
    stepId: actionFromProjection.stepId,
    actionId: actionFromProjection.actionId,
    requestedBy,
    permissionSnapshot: policyResult.permissionSnapshot ?? permissionSnapshotOf(member, {
      planMode, planStage, requiredTools: [], requireAll: false,
    }),
    policyVersion: policyResult.policyVersion ?? approvalPolicyVersionOf(member),
    actionFingerprint: fingerprint,
    status: 'pending',
    decision: null,
    decidedBy: null,
    createdAt: at,
    decidedAt: null,
  }, { now: at });
  // 同 Action 已存在 pending 且相同策略/参数：幂等复用，不新建记录。
  const existing = (projection.approvalOrder ?? [])
    .map((id) => projection.approvals[id])
    .find((item) => item && item.actionId === approval.actionId && item.status === 'pending');
  if (existing) {
    if (existing.actionFingerprint === fingerprint && existing.permissionSnapshot && existing.policyVersion === approval.policyVersion) {
      const file = readApprovalFile({ memberDir, sessionId, runId, approvalId: existing.approvalId });
      if (!file.ok) throw runtimeError(file.code ?? 'APPROVAL_FILE_INVALID', file.error ?? 'Approval 文件缺失/损坏');
      return { ok: true, duplicate: true, approval: existing, file: file.file };
    }
    throw runtimeError('APPROVAL_ALREADY_PENDING', `Action 已有 pending Approval：${existing.approvalId}`);
  }
  const file = writeApprovalFile({ memberDir, sessionId, runId, approval });
  await persistence.recordApproval(approval, 'approval/requested');
  return { ok: true, duplicate: false, approval, file };
}

/** 审批决策：approved/denied；仅持久化决策（不派发工具、不调用模型）。Decision 幂等。 */
export async function decideApproval({
  memberDir, sessionId, runId, approvalId, decision, decidedBy = 'user', note = '', reason = '', now = null,
} = {}) {
  assertSessionId(sessionId);
  assertDomainId('run', runId);
  assertDomainId('approval', approvalId);
  if (!['approved', 'denied'].includes(decision)) throw runtimeError('APPROVAL_DECISION_INVALID', `decision 必须是 approved 或 denied：${String(decision)}`);
  if (typeof decidedBy !== 'string' || decidedBy.trim() === '') throw runtimeError('APPROVAL_DECIDED_BY_REQUIRED', 'decidedBy 必填');
  const state = loadRunState({ memberDir, sessionId, runId });
  if (!state.ok) throw runtimeError(state.code ?? 'RUN_LOAD_FAILED', state.error ?? state.code);
  const current = state.projection.approvals?.[approvalId];
  if (!current) throw runtimeError('APPROVAL_NOT_FOUND', `Approval 不存在：${approvalId}`);
  if (current.runId !== runId) throw runtimeError('APPROVAL_RUN_MISMATCH', 'Approval 与 Run 不匹配');
  const fileRead = readApprovalFile({ memberDir, sessionId, runId, approvalId });
  if (!fileRead.ok) throw runtimeError(fileRead.code ?? 'APPROVAL_FILE_INVALID', fileRead.error ?? 'Approval 文件缺失/损坏', { file: fileRead.file });
  if (!sameJson(fileRead.approval, current)) throw runtimeError('APPROVAL_FILE_MISMATCH', 'Approval 文件与 Event Log 不一致');
  if (isTerminalRun(state.run)) throw runtimeError('RUN_TERMINAL', `Run 已是终态 ${state.run.status}，旧审批不得触发执行`);
  if (current.status === decision) {
    return { ok: true, duplicate: true, approval: current, file: fileRead.file };
  }
  if (current.status !== 'pending') {
    throw runtimeError('APPROVAL_ALREADY_DECIDED', `Approval 已处于 ${current.status}，不能改为 ${decision}`);
  }
  // Run 不再等待该审批（被取消/恢复等）：旧审批失效，拒绝决策。
  const pendingInterruption = state.projection.pendingInterruptionId ? state.projection.interruptions?.[state.projection.pendingInterruptionId] : null;
  if (state.run.status !== 'waiting' || state.run.waitingReason !== 'approval' || !pendingInterruption || pendingInterruption.kind !== 'approval'
    || pendingInterruption.payload?.approvalId !== approvalId) {
    const invalidated = transitionApproval(current, 'invalidated', { at: now ?? nowIso(), reason: 'run_not_waiting_approval', decidedBy: 'system' });
    writeApprovalFile({ memberDir, sessionId, runId, approval: invalidated });
    await state.persistence.recordApproval(invalidated, 'approval/invalidated');
    throw runtimeError('APPROVAL_NO_LONGER_APPLICABLE', 'Run 已不在等待该审批，原审批失效');
  }
  // 绑定校验：Action 仍存在且参数指纹一致。
  const action = state.projection.actions?.[current.actionId] ?? null;
  const actionFinal = action && current.actionId === action.actionId && action.runId === runId && action.stepId === current.stepId;
  if (!actionFinal || actionFingerprintOf(action) !== current.actionFingerprint) {
    const invalidated = transitionApproval(current, 'invalidated', { at: now ?? nowIso(), reason: 'action_changed_or_missing', decidedBy: 'system' });
    writeApprovalFile({ memberDir, sessionId, runId, approval: invalidated });
    await state.persistence.recordApproval(invalidated, 'approval/invalidated');
    throw runtimeError('APPROVAL_STALE', 'Action 已变化或不存在，原审批失效');
  }
  const at = now ?? nowIso();
  const next = transitionApproval(current, decision, { at, decidedBy, note: note || undefined, reason: reason || undefined });
  const file = writeApprovalFile({ memberDir, sessionId, runId, approval: next });
  await state.persistence.recordApproval(next, 'approval/decided');
  return { ok: true, duplicate: false, approval: next, file, state };
}

export async function invalidateApproval({
  memberDir, sessionId, runId, approvalId, reason = 'invalidated', now = null,
  persistence: providedPersistence = null,
} = {}) {
  assertSessionId(sessionId);
  assertDomainId('run', runId);
  assertDomainId('approval', approvalId);
  const state = providedPersistence
    ? { ok: true, projection: providedPersistence.projection, run: providedPersistence.projection.run, persistence: providedPersistence }
    : loadRunState({ memberDir, sessionId, runId });
  if (!state.ok) throw runtimeError(state.code ?? 'RUN_LOAD_FAILED', state.error ?? state.code);
  const current = state.projection.approvals?.[approvalId];
  if (!current) throw runtimeError('APPROVAL_NOT_FOUND', `Approval 不存在：${approvalId}`);
  if (current.status === 'invalidated') return { ok: true, duplicate: true, approval: current };
  if (!canTransitionApproval(current.status, 'invalidated')) throw runtimeError('APPROVAL_ILLEGAL_TRANSITION', `Approval ${current.status} 不能失效`);
  const fileRead = readApprovalFile({ memberDir, sessionId, runId, approvalId });
  if (!fileRead.ok) throw runtimeError(fileRead.code ?? 'APPROVAL_FILE_INVALID', fileRead.error ?? 'Approval 文件缺失/损坏');
  if (!sameJson(fileRead.approval, current)) throw runtimeError('APPROVAL_FILE_MISMATCH', 'Approval 文件与 Event Log 不一致');
  const at = now ?? nowIso();
  const next = transitionApproval(current, 'invalidated', { at, reason, decidedBy: 'system' });
  const file = writeApprovalFile({ memberDir, sessionId, runId, approval: next });
  await state.persistence.recordApproval(next, 'approval/invalidated');
  return { ok: true, duplicate: false, approval: next, file };
}

/** Run 取消/终止时使所有 pending/approved 审批失效（保留历史，不物理删除）。 */
export async function cancelApprovalsForRun({ memberDir, sessionId, runId, reason = 'run_cancelled', now = null } = {}) {
  const state = loadRunState({ memberDir, sessionId, runId });
  if (!state.ok) return { ok: false, code: state.code, error: state.error, cancelled: [] };
  const cancelled = [];
  const at = now ?? nowIso();
  for (const approvalId of state.projection.approvalOrder ?? []) {
    const current = state.projection.approvals[approvalId];
    if (!current || !['pending', 'approved'].includes(current.status)) continue;
    try {
      const fileRead = readApprovalFile({ memberDir, sessionId, runId, approvalId });
      if (!fileRead.ok) continue;
      const next = transitionApproval(current, 'cancelled', { at, reason, decidedBy: 'system' });
      writeApprovalFile({ memberDir, sessionId, runId, approval: next });
      await state.persistence.recordApproval(next, 'approval/decided');
      cancelled.push(next);
    } catch { /* 单个审批失败不阻断其余取消记录 */ }
  }
  return { ok: true, cancelled };
}

export function getApproval({ memberDir, sessionId, runId, approvalId } = {}) {
  const state = loadRunState({ memberDir, sessionId, runId });
  if (!state.ok) return { ok: false, code: state.code, error: state.error };
  const approval = state.projection.approvals?.[approvalId] ?? null;
  if (!approval) return { ok: false, code: 'APPROVAL_NOT_FOUND' };
  const file = readApprovalFile({ memberDir, sessionId, runId, approvalId });
  return { ok: true, approval, file };
}

export function listApprovalsForRun({ memberDir, sessionId, runId } = {}) {
  const state = loadRunState({ memberDir, sessionId, runId });
  if (!state.ok) return state;
  return { ok: true, approvals: (state.projection.approvalOrder ?? []).map((id) => state.projection.approvals[id]), runId, sessionId };
}

/** 恢复/派发前校验：审批已批准且仍绑定当前 Action 指纹。 */
export function validateApprovalForAction({ approval, action }) {
  return approvalMatchesAction(approval, action);
}

export function latestApprovalForAction({ state, actionId }) {
  const ids = state?.projection?.approvalOrder ?? [];
  for (let i = ids.length - 1; i >= 0; i -= 1) {
    const approval = state.projection.approvals[ids[i]];
    if (approval && approval.actionId === actionId) return approval;
  }
  return null;
}

export function listApprovalFilesForRun(memberDir, sessionId, runId) {
  return listJsonFiles(approvalsDir(memberDir, sessionId, runId));
}

export { APPROVAL_STATUSES, validateApproval, clone };
