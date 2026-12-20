// 读取一 Run 的权威 Event Log 与 Projection，并创建写句柄。不修改文件。
import path from 'node:path';
import { inspectRunEventLog, runDir } from './event-store.mjs';
import { withFileLock } from '../lockfile.mjs';
import { buildRunProjection } from './run-projection.mjs';
import { createRunPersistence } from './run-persistence.mjs';

export function isTerminalRun(run) {
  return Boolean(run && ['completed', 'failed', 'cancelled'].includes(run.status));
}

/** 从 Event Log 新鲜重建 Projection；损坏/缺失明确返回错误，不把损坏当日志空。 */
export function loadRunState({ memberDir, sessionId, runId, projection: overrideProjection = null, owner = null } = {}) {
  const log = inspectRunEventLog({ memberDir, sessionId, runId });
  if (!log.ok) return { ok: false, code: log.code, error: log.detail ?? log.error ?? 'event log invalid', file: log.file, log };
  if (!log.events || log.events.length === 0) return { ok: false, code: 'EVENT_LOG_EMPTY', error: '事件日志为空', file: log.file, log };
  let projection;
  try {
    projection = overrideProjection ?? buildRunProjection(log.events);
  } catch (error) {
    return { ok: false, code: error?.code ?? 'RUN_PROJECTION_FAILED', error: String(error?.message ?? error), log };
  }
  const created = log.events.find((event) => event.type === 'run/created');
  const request = created?.payload?.request ?? null;
  const ownerEvent = created?.payload?.owner ?? null;
  const persistence = createRunPersistence({
    memberDir, memberId: projection.memberId, sessionId, runId,
    turnId: projection.turnId, taskId: projection.taskId ?? null, projection,
    ...(owner && typeof owner === 'object' && owner.ownerId ? { owner } : {}),
  });
  return {
    ok: true, log, projection, run: projection.run, request, ownerEvent, persistence,
    terminal: isTerminalRun(projection.run),
  };
}


/** Phase 5：同一 Run 的等待/审批/子结果写操作串行锁（跨并发 Child 完成、API 重复解决与 bootstrap 扫描）。 */
export function withRunPhase5Lock({ memberDir, sessionId, runId }, fn, options = {}) {
  const lockFile = path.join(runDir(memberDir, sessionId, runId), 'phase5.lock');
  return withFileLock(lockFile, fn, {
    timeoutMs: options.timeoutMs ?? 10000,
    staleMs: options.staleMs ?? 30000,
    onLocked: () => Object.assign(new Error(`RUN_PHASE5_LOCKED:${runId}`), { code: 'RUN_PHASE5_LOCKED' }),
  });
}
