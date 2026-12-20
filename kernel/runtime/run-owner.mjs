// Run Owner / Ownership Lease（Phase 4.3）：
// 用独立 owner.json + 文件锁记录「哪个 Host 进程 / 哪个 Generation 持有 Run」。
// 判定 Owner 是否失效以 PID 存活检查 + 锁内接管为主，不依赖固定 TTL，也不因任务运行久就回收所有权。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withFileLock, pidAlive } from '../lockfile.mjs';
import { atomicWriteFileSync } from './fs-atomic.mjs';
import { assertSessionId, assertDomainId } from '../domain/ids.mjs';
import { runDir } from './event-store.mjs';

export const RUN_OWNER_VERSION = 1;
export const RUN_OWNER_FILE = 'owner.json';

export function runOwnerFile(memberDir, sessionId, runId) {
  assertSessionId(sessionId);
  assertDomainId('run', runId);
  return path.join(runDir(memberDir, sessionId, runId), RUN_OWNER_FILE);
}
export function runOwnerLockFile(memberDir, sessionId, runId) {
  return `${runOwnerFile(memberDir, sessionId, runId)}.lock`;
}

function nowIso() { return new Date().toISOString(); }

/** 构造本 Host 进程的 Owner 身份（JSON 可序列化，不包含凭据）。 */
export function createHostOwner({
  memberId = null, hostId = null, generationId = null, pid = process.pid,
  ownerId = null, startedAt = nowIso(), hostInstanceId = null,
} = {}) {
  const resolvedPid = Number.isInteger(pid) && pid > 0 ? pid : process.pid;
  const resolvedGeneration = Number.isInteger(Number(generationId)) ? Number(generationId) : 0;
  const resolvedHostId = typeof hostId === 'string' && hostId ? hostId : `host-${resolvedPid}-${resolvedGeneration}`;
  const resolvedOwnerId = typeof ownerId === 'string' && ownerId
    ? ownerId
    : `owner-${resolvedPid}-${resolvedGeneration}-${crypto.randomUUID().slice(0, 8)}`;
  return {
    v: RUN_OWNER_VERSION,
    ownerId: resolvedOwnerId,
    hostId: resolvedHostId,
    generationId: resolvedGeneration,
    pid: resolvedPid,
    memberId: memberId ?? null,
    hostInstanceId: hostInstanceId ?? crypto.randomUUID(),
    startedAt,
    processStartedAt: new Date(Date.now() - Math.floor(process.uptime() * 1000)).toISOString(),
  };
}

export function validateOwnerRecord(owner) {
  if (!owner || typeof owner !== 'object' || Array.isArray(owner)) return false;
  if (owner.v !== RUN_OWNER_VERSION) return false;
  if (typeof owner.ownerId !== 'string' || owner.ownerId.trim() === '') return false;
  if (!Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  if (owner.generationId !== undefined && !Number.isInteger(owner.generationId)) return false;
  if (owner.epoch !== undefined && (!Number.isInteger(owner.epoch) || owner.epoch <= 0)) return false;
  return true;
}

function currentEpochOf(record) {
  return Number.isInteger(record?.epoch) && record.epoch > 0 ? record.epoch : 1;
}

function ownerSummary(record) {
  if (!record) return null;
  return {
    ownerId: record.ownerId,
    hostId: record.hostId ?? null,
    generationId: record.generationId ?? null,
    pid: record.pid,
    epoch: Number.isInteger(record.epoch) ? record.epoch : null,
    releasedAt: record.releasedAt ?? null,
    startedAt: record.startedAt ?? null,
  };
}

function readOwnerFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, ok: false, missing: true, owner: null, file };
    return { exists: true, ok: false, code: 'OWNER_FILE_READ_ERROR', error: String(error?.message ?? error), owner: null, file };
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch (error) {
    return { exists: true, ok: false, code: 'OWNER_FILE_CORRUPT', error: `owner.json 不是合法 JSON：${error?.message ?? error}`, owner: null, file };
  }
  if (!validateOwnerRecord(parsed)) {
    return { exists: true, ok: false, code: 'OWNER_FILE_CORRUPT', error: 'owner.json 缺少合法 ownerId/pid/v', owner: null, file };
  }
  return { exists: true, ok: true, owner: parsed, file };
}

/** Owner PID 是否仍存活（仅进程存活 + 未释放；不按时间阈值判定失效）。 */
export function isOwnerProcessAlive(owner) {
  if (!validateOwnerRecord(owner)) return false;
  if (owner.releasedAt) return false;
  return pidAlive(owner.pid);
}

/** 只读检测 Run Owner 状态：alive / dead / released / missing / invalid。 */
export function inspectRunOwnership({ memberDir, sessionId, runId } = {}) {
  const file = runOwnerFile(memberDir, sessionId, runId);
  const report = readOwnerFile(file);
  if (!report.exists) return { ...report, state: 'missing', alive: false };
  if (!report.ok) return { ...report, state: 'invalid', alive: false };
  if (report.owner.releasedAt) {
    return { ...report, state: 'released', alive: false };
  }
  const alive = pidAlive(report.owner.pid);
  return { ...report, state: alive ? 'alive' : 'dead', alive };
}

function writeOwner(file, owner) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFileSync(file, `${JSON.stringify(owner, null, 2)}\n`);
}

/**
 * 锁内登记/接管 Run Owner。
 * - 新 Run（allowCreate）或同 ownerId 续期：直接写；
 * - 已有合法 Owner 且 PID 存活：绝不抢占；
 * - 已有 Owner 已失效（PID 不存在或已显式 released）且 allowTakeover：原子替换并记录 previousOwner；
 * - 文件损坏/缺失（非 allowCreate）：保守阻断，不猜、不抢占。
 */
export async function claimRunOwnership({
  memberDir, sessionId, runId, owner, allowCreate = false, allowTakeover = true,
  lockTimeoutMs = 5000, staleMs = 20000,
} = {}) {
  if (!validateOwnerRecord(owner)) {
    return { claimed: false, code: 'OWNER_INVALID', error: 'owner 记录不合法' };
  }
  const file = runOwnerFile(memberDir, sessionId, runId);
  const lockFile = runOwnerLockFile(memberDir, sessionId, runId);
  return withFileLock(lockFile, async () => {
    const current = readOwnerFile(file);
    const callerEpoch = Number.isInteger(owner.epoch) && owner.epoch > 0 ? owner.epoch : null;
    if (!current.exists) {
      if (!allowCreate) return { claimed: false, code: 'OWNER_MISSING', error: 'owner.json 不存在，拒绝无依据接管', file };
      const at = nowIso();
      const next = { ...owner, epoch: callerEpoch ?? 1, claimedAt: at, heartbeatAt: at };
      writeOwner(file, next);
      return { claimed: true, created: true, previous: null, owner: next, file };
    }
    if (!current.ok) {
      return { claimed: false, code: current.code ?? 'OWNER_FILE_CORRUPT', error: current.error, file };
    }
    const prev = current.owner;
    const prevEpoch = currentEpochOf(prev);
    if (prev.ownerId === owner.ownerId) {
      if (!prev.releasedAt) {
        if (callerEpoch !== null && callerEpoch !== prevEpoch) {
          return { claimed: false, code: 'OWNER_EPOCH_STALE', error: `Owner epoch 已过期（当前 ${prevEpoch}，收到 ${callerEpoch}）`, currentOwner: prev, file };
        }
        const next = {
          ...prev, ...owner, epoch: prevEpoch,
          claimedAt: prev.claimedAt ?? prev.startedAt ?? nowIso(), heartbeatAt: nowIso(),
        };
        writeOwner(file, next);
        return { claimed: true, sameOwner: true, previous: prev, owner: next, file };
      }
      // 同 ownerId 释放后重新认领：epoch 递增，隔离释放前的迟到回调。
      if (callerEpoch !== null && callerEpoch !== prevEpoch) {
        return { claimed: false, code: 'OWNER_EPOCH_STALE', error: `Owner epoch 已过期（当前 ${prevEpoch}，收到 ${callerEpoch}）`, currentOwner: prev, file };
      }
      if (!allowTakeover) {
        return { claimed: false, code: 'OWNER_RELEASED', error: '不允许接管已释放 Owner', currentOwner: prev, file };
      }
      const at = nowIso();
      const nextEpoch = prevEpoch + 1;
      const next = {
        ...prev, ...owner, epoch: nextEpoch, claimedAt: at, heartbeatAt: at,
        releasedAt: undefined, releaseReason: undefined,
        previousOwner: ownerSummary(prev),
        takeoverReason: 'released_reclaim', takeoverAt: at,
        takeoverHistory: [...(Array.isArray(prev.takeoverHistory) ? prev.takeoverHistory : []), {
          fromEpoch: prevEpoch, toEpoch: nextEpoch, fromOwnerId: prev.ownerId, toOwnerId: owner.ownerId, reason: 'released_reclaim', at,
        }].slice(-20),
      };
      delete next.releasedAt;
      delete next.releaseReason;
      writeOwner(file, next);
      return { claimed: true, takenOver: true, reclaimed: true, previous: prev, owner: next, file };
    }
    if (!prev.releasedAt && pidAlive(prev.pid)) {
      return {
        claimed: false, code: 'OWNER_ALIVE', error: `Run 仍由存活 Host PID ${prev.pid}（owner ${prev.ownerId}）持有`, currentOwner: prev, file,
      };
    }
    if (!allowTakeover) {
      return { claimed: false, code: prev.releasedAt ? 'OWNER_RELEASED' : 'OWNER_DEAD', error: '不允许接管失效 Owner', currentOwner: prev, file };
    }
    const at = nowIso();
    const nextEpoch = prevEpoch + 1;
    const reason = prev.releasedAt ? 'released' : 'owner_process_dead';
    const next = {
      ...owner,
      epoch: nextEpoch,
      claimedAt: at,
      heartbeatAt: at,
      previousOwner: ownerSummary(prev),
      takeoverReason: reason,
      takeoverAt: at,
      takeoverHistory: [...(Array.isArray(prev.takeoverHistory) ? prev.takeoverHistory : []), {
        fromEpoch: prevEpoch, toEpoch: nextEpoch, fromOwnerId: prev.ownerId, toOwnerId: owner.ownerId, reason, at,
      }].slice(-20),
    };
    writeOwner(file, next);
    return { claimed: true, takenOver: true, previous: prev, owner: next, file };
  }, { timeoutMs: lockTimeoutMs, staleMs });
}

/**
 * 校验当前调用者是否仍持有该 Run 的当前 Owner Epoch（只读 owner.json，不获取锁）。
 * 用于关键状态写入前与 Action 派发前的 fencing 检查。
 */
export function verifyRunOwnershipFence({
  memberDir, sessionId, runId, owner, requireEpoch = true, allowReleased = false,
} = {}) {
  if (!owner || typeof owner !== 'object' || typeof owner.ownerId !== 'string' || owner.ownerId.trim() === '') {
    return { ok: false, code: 'OWNER_FENCE_REQUIRED', error: '缺少 Owner Fencing Token' };
  }
  if (!validateOwnerRecord(owner)) {
    return { ok: false, code: 'OWNER_FENCE_INVALID', error: 'Owner Fencing Token 不合法' };
  }
  const hasEpoch = Number.isInteger(owner.epoch) && owner.epoch > 0;
  if (requireEpoch && !hasEpoch) {
    return { ok: false, code: 'OWNER_EPOCH_REQUIRED', error: 'Owner Fencing Token 缺少 epoch' };
  }
  const file = runOwnerFile(memberDir, sessionId, runId);
  const current = readOwnerFile(file);
  if (!current.exists) return { ok: false, code: 'OWNER_FENCE_MISSING', error: 'owner.json 不存在，拒绝写入', file };
  if (!current.ok) return { ok: false, code: 'OWNER_FENCE_INVALID', error: current.error ?? 'owner.json 损坏', file };
  const currentOwner = current.owner;
  if (currentOwner.ownerId !== owner.ownerId) {
    return { ok: false, code: 'OWNER_FENCE_STALE', error: `Owner 已变更（当前 ${currentOwner.ownerId}，调用者 ${owner.ownerId}）`, currentOwner, file };
  }
  const currentEpoch = currentEpochOf(currentOwner);
  if (hasEpoch && currentEpoch !== owner.epoch) {
    return { ok: false, code: 'OWNER_EPOCH_STALE', error: `Owner epoch 已过期（当前 ${currentEpoch}，调用者 ${owner.epoch}）`, currentOwner, file };
  }
  if (currentOwner.releasedAt && !allowReleased) {
    return { ok: false, code: 'OWNER_FENCE_RELEASED', error: 'Owner 已释放，拒绝写入', currentOwner, file };
  }
  return { ok: true, owner: currentOwner, currentOwner, epoch: currentEpoch, file };
}

export function assertRunOwnershipFence(params = {}) {
  const report = verifyRunOwnershipFence(params);
  if (!report.ok) {
    throw Object.assign(new Error(`${report.code}:${report.error ?? report.code}`), { code: report.code, currentOwner: report.currentOwner ?? null });
  }
  return report;
}

/** 续写 heartbeatAt（仅本人持有；不改变 Owner 判定依据：判定仍看 PID 存活）。 */
export async function touchRunOwnership({ memberDir, sessionId, runId, owner, lockTimeoutMs = 5000 } = {}) {
  if (!validateOwnerRecord(owner)) return { touched: false, code: 'OWNER_INVALID' };
  const file = runOwnerFile(memberDir, sessionId, runId);
  return withFileLock(runOwnerLockFile(memberDir, sessionId, runId), async () => {
    const current = readOwnerFile(file);
    if (!current.ok || current.owner.ownerId !== owner.ownerId) return { touched: false, code: 'OWNER_NOT_CURRENT', current: current.owner ?? null };
    if (Number.isInteger(owner.epoch) && owner.epoch > 0 && currentEpochOf(current.owner) !== owner.epoch) {
      return { touched: false, code: 'OWNER_EPOCH_STALE', currentOwner: current.owner };
    }
    if (current.owner.releasedAt) return { touched: false, code: 'OWNER_FENCE_RELEASED', currentOwner: current.owner };
    const next = { ...current.owner, heartbeatAt: nowIso() };
    writeOwner(file, next);
    return { touched: true, owner: next };
  }, { timeoutMs: lockTimeoutMs });
}

/** 释放 Owner（Run 完成/失败/取消或恢复后不再活跃执行时调用；保留历史 owner 记录）。 */
export async function releaseRunOwnership({ memberDir, sessionId, runId, owner, lockTimeoutMs = 5000 } = {}) {
  if (!validateOwnerRecord(owner)) return { released: false, code: 'OWNER_INVALID' };
  const file = runOwnerFile(memberDir, sessionId, runId);
  return withFileLock(runOwnerLockFile(memberDir, sessionId, runId), async () => {
    const current = readOwnerFile(file);
    if (!current.exists) return { released: false, code: 'OWNER_MISSING' };
    if (!current.ok) return { released: false, code: current.code ?? 'OWNER_FILE_CORRUPT' };
    if (current.owner.ownerId !== owner.ownerId) {
      return { released: false, code: 'OWNER_NOT_CURRENT', currentOwner: current.owner };
    }
    const currentEpoch = currentEpochOf(current.owner);
    if (Number.isInteger(owner.epoch) && owner.epoch > 0 && owner.epoch !== currentEpoch) {
      return { released: false, code: 'OWNER_EPOCH_STALE', currentOwner: current.owner };
    }
    if (current.owner.releasedAt) {
      return { released: true, alreadyReleased: true, owner: current.owner, file };
    }
    const next = { ...current.owner, releasedAt: nowIso(), releaseReason: 'host_run_finished', releasedEpoch: currentEpoch };
    writeOwner(file, next);
    return { released: true, owner: next, file };
  }, { timeoutMs: lockTimeoutMs });
}

/** 从环境变量还原 Host Generation 标识（由 server/runner spawnHost 注入）。 */
export function ownerFromEnv(env = process.env, { memberId = null } = {}) {
  const gen = Number(env.MY_AGENT_HOST_GENERATION);
  return createHostOwner({
    memberId,
    hostId: env.MY_AGENT_HOST_ID || null,
    generationId: Number.isInteger(gen) && gen > 0 ? gen : 0,
  });
}
