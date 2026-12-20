// Run Admission（Phase 4.3）：请求进入 Scheduler 时即建立 Durable Run（run/created + run/queued），
// 保存请求内容/模式/附件引用；调度启动时 Coordinator 接收已 created+queued 的 Run，不重复创建第二个 Run。
import crypto from 'node:crypto';
import { createRun, transitionRun } from '../domain/index.mjs';
import { createRunPersistence } from './run-persistence.mjs';
import { inspectRunEventLog } from './event-store.mjs';
import { buildRunProjection, readOrRebuildRunProjection } from './run-projection.mjs';
import { claimRunOwnership, releaseRunOwnership } from './run-owner.mjs';

function nowIso() { return new Date().toISOString(); }
let admissionCounter = 0;

function jsonSafe(value, fallback) {
  try {
    const text = JSON.stringify(value === undefined ? fallback : value);
    return text === undefined ? fallback : JSON.parse(text);
  } catch { return fallback; }
}

export function normalizeAdmissionRequest({ text = '', attachments = [], mode = '', researchStage = 'research', requestId = null, submissionId = '', admittedAt = null, admissionOrder = null, extra = null } = {}) {
  const planMode = mode === 'plan' || mode === 'research_plan';
  const stage = planMode ? (researchStage === 'planning' ? 'planning' : 'research') : null;
  return {
    text: typeof text === 'string' ? text : '',
    mode: planMode ? 'research_plan' : 'normal',
    researchStage: stage,
    admittedAt: admittedAt ?? nowIso(),
    admissionOrder: admissionOrder ?? `${Date.now().toString().padStart(13, '0')}-${process.pid}-${String(++admissionCounter).padStart(8, '0')}`,
    attachments: jsonSafe(Array.isArray(attachments) ? attachments : [], []),
    attachmentCount: Array.isArray(attachments) ? attachments.length : 0,
    ...(requestId !== null && requestId !== undefined && String(requestId) !== '' ? { clientRequestId: String(requestId) } : {}),
    ...(submissionId ? { submissionId: String(submissionId) } : {}),
    ...(extra && typeof extra === 'object' && !Array.isArray(extra) ? jsonSafe(extra, {}) : {}),
  };
}

/** 请求准入：先 claim Owner，再写 run/created 与 run/queued；返回的 projection 可交给 Coordinator 续跑。 */
export async function admitRun({
  memberDir, memberId, sessionId, text = '', attachments = [], mode = '', researchStage = 'research',
  taskId = null, requestId = null, submissionId = '', owner = null, turnId = null, now = null,
  kind = 'primary', parentRunId = null, parentStepId = null, childRequestId = null, extraRequest = null,
} = {}) {
  const createdAt = now ?? nowIso();
  const resolvedTurnId = turnId ?? `turn-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  let run = createRun({
    memberId, sessionId, turnId: resolvedTurnId, kind, status: 'created', createdAt,
    ...(taskId ? { taskId } : {}),
    ...(parentRunId ? { parentRunId } : {}),
    ...(parentStepId ? { parentStepId } : {}),
    ...(childRequestId ? { childRequestId } : {}),
  }, { now: createdAt });
  let claimedOwner = null;
  if (owner) {
    const claimed = await claimRunOwnership({ memberDir, sessionId, runId: run.runId, owner, allowCreate: true });
    if (!claimed.claimed) {
      throw Object.assign(new Error(`RUN_OWNER_CLAIM_FAILED:${claimed.code}:${claimed.error ?? ''}`), { code: 'RUN_OWNER_CLAIM_FAILED', detail: claimed });
    }
    claimedOwner = claimed.owner;
  }
  const persistence = createRunPersistence({
    memberDir, memberId, sessionId, runId: run.runId, turnId: resolvedTurnId, taskId: taskId ?? null,
    ...(claimedOwner ? { owner: claimedOwner } : {}),
  });
  const request = normalizeAdmissionRequest({ text, attachments, mode, researchStage, requestId, submissionId, admittedAt: createdAt, extra: extraRequest });
  await persistence.append('run/created', {
    run,
    request,
    ...(claimedOwner ? { owner: {
      v: claimedOwner.v, ownerId: claimedOwner.ownerId, hostId: claimedOwner.hostId ?? null,
      generationId: claimedOwner.generationId ?? 0, pid: claimedOwner.pid, epoch: claimedOwner.epoch,
    } } : {}),
  }, { turnId: resolvedTurnId });
  run = transitionRun(run, 'queued', { at: nowIso() });
  await persistence.recordRun(run, 'run/queued');
  return {
    run, projection: persistence.projection, request, runId: run.runId, turnId: resolvedTurnId,
    owner: claimedOwner, ownerEpoch: claimedOwner?.epoch ?? null,
  };
}

function currentRunState({ memberDir, sessionId, runId }) {
  const log = inspectRunEventLog({ memberDir, sessionId, runId });
  if (!log.ok) return { ok: false, code: log.code, error: log.detail ?? log.error ?? 'event log invalid' };
  if (log.events.length === 0) return { ok: false, code: 'EVENT_LOG_EMPTY' };
  try {
    const projection = buildRunProjection(log.events);
    const event = log.events.find((item) => item.type === 'run/created');
    return { ok: true, projection, run: projection.run, request: event?.payload?.request ?? null, log };
  } catch (error) {
    return { ok: false, code: error?.code ?? 'RUN_PROJECTION_FAILED', error: String(error?.message ?? error) };
  }
}

/** 取消尚未开始的 queued/created Run；写入 run/cancelled（不启动模型/工具），并释放 Owner。 */
export async function cancelQueuedRun({
  memberDir, sessionId, runId, memberId = null, owner = null, reason = 'stopped', lockTimeoutMs = 5000,
} = {}) {
  const state = currentRunState({ memberDir, sessionId, runId });
  if (!state.ok) return { ok: false, code: state.code, error: state.error, cancelled: false };
  if (!['created', 'queued', 'interrupted'].includes(state.run.status)) {
    return { ok: false, cancelled: false, code: 'RUN_NOT_QUEUED', status: state.run.status };
  }
  if (state.run.status === 'interrupted') return { ok: false, cancelled: false, code: 'RUN_NOT_QUEUED', status: state.run.status };
  const fenceOwner = owner && Number.isInteger(owner.epoch) && owner.epoch > 0 ? owner : null;
  const persistence = createRunPersistence({
    memberDir, memberId: memberId ?? state.run.memberId, sessionId, runId,
    turnId: state.run.turnId, taskId: state.run.taskId ?? null, projection: state.projection,
    ...(fenceOwner ? { owner: fenceOwner } : {}),
  });
  const cancelled = transitionRun(state.run, 'cancelled', { at: nowIso(), error: reason });
  await persistence.recordRun(cancelled, 'run/cancelled');
  if (owner) {
    try { await releaseRunOwnership({ memberDir, sessionId, runId, owner, lockTimeoutMs }); } catch { /* owner release 失败不掩盖取消事实 */ }
  }
  return { ok: true, cancelled: true, run: cancelled, projection: persistence.projection };
}

/** 执行前 setup（ensureModel/runtime/admission 后）失败：把 queued/created Run 持久化为 failed，不留 running/queued 假象。 */
export async function failQueuedRun({
  memberDir, sessionId, runId, memberId = null, error = 'RUN_SETUP_FAILED', owner = null,
} = {}) {
  const state = currentRunState({ memberDir, sessionId, runId });
  if (!state.ok) return { ok: false, code: state.code, error: state.error, failed: false };
  if (!['created', 'queued'].includes(state.run.status)) {
    return { ok: false, failed: false, code: 'RUN_NOT_QUEUED', status: state.run.status };
  }
  const fenceOwner = owner && Number.isInteger(owner.epoch) && owner.epoch > 0 ? owner : null;
  const persistence = createRunPersistence({
    memberDir, memberId: memberId ?? state.run.memberId, sessionId, runId,
    turnId: state.run.turnId, taskId: state.run.taskId ?? null, projection: state.projection,
    ...(fenceOwner ? { owner: fenceOwner } : {}),
  });
  const failed = transitionRun(state.run, 'failed', { at: nowIso(), error: String(error ?? 'RUN_SETUP_FAILED') });
  await persistence.recordRun(failed, 'run/failed');
  if (owner) {
    try { await releaseRunOwnership({ memberDir, sessionId, runId, owner }); } catch { /* ignore */ }
  }
  return { ok: true, failed: true, run: failed, projection: persistence.projection };
}

/** 恢复扫描读取一个 Run 的完整 Projection 与持久化请求（不修改文件）。 */
export function loadRunForRecovery({ memberDir, sessionId, runId } = {}) {
  const log = inspectRunEventLog({ memberDir, sessionId, runId });
  if (!log.ok) return { ok: false, code: log.code, error: log.detail ?? log.error ?? 'event log invalid', log };
  if (log.events.length === 0) return { ok: false, code: 'EVENT_LOG_EMPTY', log };
  try {
    const projection = buildRunProjection(log.events);
    const request = log.events.find((event) => event.type === 'run/created')?.payload?.request ?? null;
    const owner = log.events.find((event) => event.type === 'run/created')?.payload?.owner ?? null;
    return { ok: true, projection, run: projection.run, request, owner, log };
  } catch (error) {
    return { ok: false, code: error?.code ?? 'RUN_PROJECTION_FAILED', error: String(error?.message ?? error), log };
  }
}

/** 读 projection 缓存/重建（兼容导出）。 */
export function readRunProjectionForAdmission({ memberDir, sessionId, runId } = {}) {
  return readOrRebuildRunProjection({ memberDir, sessionId, runId });
}
