// Run Mutation（P0-1）：同一 Run 的所有领域写操作统一走「Run Mutation / Run Transaction」。
// 事务流程：获取 Run Event Log 跨进程写锁 → 校验日志完整性 → 读取最新日志并重建最新 Projection
// → eventId / 业务幂等检查 → 基于最新 Projection 生成并校验事件（Domain Reducer）
// → 在锁内分配序号并追加 JSONL + fsync → 更新内存 Projection → 释放锁（Projection 缓存写回由 Persistence 完成）。
// 锁顺序：外层业务锁（如 phase5.lock）→ 内层 events.jsonl.lock；事件锁内禁止调用模型/外部工具/再次申请外层锁。
import fs from 'node:fs';
import { withFileLock } from '../lockfile.mjs';
import { createDomainEvent, validateDomainEvent, DOMAIN_EVENT_SCHEMA_VERSION } from '../domain/events.mjs';
import { assertSessionId, assertDomainId, newEventId } from '../domain/ids.mjs';
import {
  inspectRunEventLog, runEventLogFile, eventsLockFile, appendLineDurable, sameCanonicalJson,
} from './event-store.mjs';
import { emptyRunProjection, applyRunEvent, buildRunProjection } from './run-projection.mjs';

function mutationError(code, message, extra = {}) {
  const error = new Error(`${code}:${message}`);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function defaultNow() { return new Date().toISOString(); }

/**
 * 在 Run Event Log 写锁内执行一次 Mutation 事务。
 * fn(tx) 中 tx.append(spec) 基于当前事务内最新 Projection 校验并持久化事件；
 * 同一事务内的多次 append 顺序生效，后续 append 会看到前面 append 后的 Projection。
 */
export async function withRunMutation({
  memberDir, memberId = null, sessionId, runId, io = fs,
  lockTimeoutMs = 5000, staleMs = 20000, lock = true, now = defaultNow,
} = {}, fn) {
  if (typeof fn !== 'function') throw mutationError('RUN_MUTATION_INVALID', 'withRunMutation 需要事务回调');
  assertSessionId(sessionId);
  assertDomainId('run', runId);
  const file = runEventLogFile(memberDir, sessionId, runId);
  const lockFile = eventsLockFile(memberDir, sessionId, runId);

  const run = async () => {
    const report = inspectRunEventLog({ memberDir, sessionId, runId });
    if (!report.ok) {
      throw mutationError(report.code, report.detail ?? report.error ?? file, { report });
    }
    const events = report.events.slice();
    let projection = events.length > 0
      ? buildRunProjection(events, { requireRun: true })
      : emptyRunProjection();
    if (projection.run && memberId && projection.memberId !== memberId) {
      throw mutationError('RUN_MUTATION_MEMBER_MISMATCH', `${memberId} != ${projection.memberId}`);
    }

    const tx = {
      memberDir, sessionId, runId, file, lockHeld: lock === true,
      get events() { return events.slice(); },
      get projection() { return projection; },
      get lastSequence() { return projection.lastEventSequence; },
      get lastEventId() { return projection.lastEventId ?? null; },
      hasEventId(eventId) { return events.some((item) => item.eventId === eventId); },
      findEvent(eventId) { return events.find((item) => item.eventId === eventId) ?? null; },
      append(spec = {}) {
        if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
          throw mutationError('RUN_EVENT_INVALID', 'append 需要事件规格对象');
        }
        const type = spec.type;
        if (typeof type !== 'string' || type.trim() === '') {
          throw mutationError('RUN_EVENT_INVALID', '事件 type 必填');
        }
        if (spec.runId !== undefined && spec.runId !== runId) {
          throw mutationError('RUN_EVENT_RUN_MISMATCH', `${spec.runId} != ${runId}`);
        }
        if (spec.sessionId !== undefined && spec.sessionId !== sessionId) {
          throw mutationError('RUN_EVENT_SESSION_MISMATCH', `${spec.sessionId} != ${sessionId}`);
        }
        const resolvedMemberId = spec.memberId ?? projection.memberId ?? memberId;
        if (!resolvedMemberId) throw mutationError('RUN_EVENT_MEMBER_REQUIRED', 'memberId 必填');
        if (projection.memberId && resolvedMemberId !== projection.memberId) {
          throw mutationError('RUN_EVENT_MEMBER_MISMATCH', `${resolvedMemberId} != ${projection.memberId}`);
        }
        if (spec.schemaVersion !== undefined && spec.schemaVersion !== DOMAIN_EVENT_SCHEMA_VERSION) {
          throw mutationError('DOMAIN_EVENT_UNSUPPORTED_SCHEMA_VERSION', String(spec.schemaVersion));
        }
        const eventId = spec.eventId ?? newEventId();
        const refs = spec.refs && typeof spec.refs === 'object' ? spec.refs : {};
        const base = { ...refs, type, payload: spec.payload === undefined ? {} : spec.payload };
        delete base.schemaVersion;
        const prior = events.find((item) => item.eventId === eventId);
        if (prior) {
          const candidateInput = {
            ...base,
            schemaVersion: DOMAIN_EVENT_SCHEMA_VERSION,
            eventId,
            memberId: resolvedMemberId,
            sessionId,
            runId,
            sequence: spec.sequence ?? prior.sequence,
            occurredAt: spec.occurredAt ?? prior.occurredAt,
          };
          let candidate;
          try { candidate = validateDomainEvent(candidateInput); } catch (error) {
            throw mutationError('EVENT_ID_CONFLICT', `${eventId} 已存在且新内容非法：${error?.message ?? error}`, { cause: error });
          }
          if (!sameCanonicalJson(candidate, prior)) {
            throw mutationError('EVENT_ID_CONFLICT', `${eventId} 已存在但内容不同`);
          }
          return { ok: true, duplicate: true, event: prior, sequence: prior.sequence, projection };
        }
        const nextSequence = projection.lastEventSequence + 1;
        if (spec.sequence !== undefined && spec.sequence !== null && spec.sequence !== nextSequence) {
          throw mutationError('EVENT_SEQUENCE_OUT_OF_ORDER', `期望 ${nextSequence}，收到 ${spec.sequence}`);
        }
        const occurredAt = spec.occurredAt ?? now();
        const created = createDomainEvent({
          ...base,
          schemaVersion: DOMAIN_EVENT_SCHEMA_VERSION,
          eventId,
          memberId: resolvedMemberId,
          sessionId,
          runId,
          sequence: nextSequence,
          occurredAt,
        }, { eventId, now: occurredAt });
        // 关键：用最新 Projection 校验状态转换，非法转换在落盘前拒绝。
        const nextProjection = applyRunEvent(projection, created);
        appendLineDurable(file, `${JSON.stringify(created)}\n`, io);
        events.push(created);
        projection = nextProjection;
        return { ok: true, duplicate: false, event: created, sequence: created.sequence, projection };
      },
    };
    return fn(tx);
  };

  if (!lock) return run();
  return withFileLock(lockFile, run, {
    timeoutMs: lockTimeoutMs, staleMs,
    onLocked: () => mutationError('RUN_EVENT_LOG_LOCKED', runId),
  });
}

/** 只读一致性快照：锁外/锁内读取最新日志并重建 Projection（不写缓存）。 */
export function readRunMutationSnapshot({ memberDir, sessionId, runId, lockTimeoutMs = 5000, staleMs = 20000 } = {}) {
  return withRunMutation({ memberDir, sessionId, runId, lockTimeoutMs, staleMs }, async (tx) => ({
    projection: tx.projection,
    events: tx.events,
    lastSequence: tx.lastSequence,
  }));
}
