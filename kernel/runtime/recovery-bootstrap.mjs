// Recovery Bootstrap（Phase 4.3）：
// 启动/后续检查时扫描 Run，先识别 Owner（owner.json + PID 存活 + 发布状态），再决定是否恢复：
//   queued              → Owner 失效则接管并重新进入 Scheduler（保留原 Run ID/Request）
//   running + Owner 活  → 跳过，绝不恢复
//   running + Owner 死  → claim → Phase 3 recoverRun → 安全可恢复进恢复队列 / 未知副作用保持阻断
//   interrupted         → Owner 失效则校验后进入恢复队列
//   waiting outcome_reconciliation → 保持阻断，不自动重派发
//   completed/failed/cancelled → 跳过
// 日志损坏时不静默当空 Run；中间损坏 blocked 并给出诊断；不会在 Owner 未知时调用 recoverRun/recoverAllRuns。
import { scanRuns, recoverRun } from './run-recovery.mjs';
import { inspectRunEventLog } from './event-store.mjs';
import fs from 'node:fs';
import { inspectRunOwnership, claimRunOwnership, releaseRunOwnership } from './run-owner.mjs';
import { loadRunForRecovery } from './run-admission.mjs';

function nowIso() { return new Date().toISOString(); }
function isTerminal(status) { return ['completed', 'failed', 'cancelled'].includes(status); }

export async function bootstrapRecovery({
  memberDir, owner, memberId = null, enqueue = null, onDiagnostic = null,
  repairTail = true, allowUnowned = false,
} = {}) {
  const diagnostics = [];
  const actions = [];
  const diag = (entry) => {
    diagnostics.push(entry);
    try { onDiagnostic?.(entry); } catch { /* 诊断回调失败不影响恢复 */ }
  };
  if (!memberDir) throw new Error('RECOVERY_BOOTSTRAP_NO_MEMBER_DIR');
  const rawScans = scanRuns({ memberDir });
  // 按原请求准入顺序处理（同一 Session 的 quota/恢复队列必须保持 FIFO）；损坏日志用文件 mtime 兜底。
  const scans = rawScans.map((scan) => {
    let order = '';
    try {
      const log = inspectRunEventLog({ memberDir, sessionId: scan.sessionId, runId: scan.runId });
      const created = log.events?.find((event) => event.type === 'run/created');
      order = created?.payload?.request?.admissionOrder
        ?? created?.payload?.request?.admittedAt
        ?? created?.occurredAt
        ?? created?.payload?.run?.createdAt
        ?? '';
    } catch { order = ''; }
    if (!order) {
      try { order = String(fs.statSync(scan.file).mtimeMs).padStart(16, '0'); } catch { order = ''; }
    }
    return { ...scan, admissionOrder: order };
  }).sort((a, b) => (a.admissionOrder < b.admissionOrder ? -1 : a.admissionOrder > b.admissionOrder ? 1 : (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0)));
  const result = { owner: owner ?? null, scanned: scans.length, actions, diagnostics, queued: 0, resumed: 0, blocked: 0, skipped: 0, errors: 0 };

  const claim = async (scan) => {
    if (!owner) return { claimed: false, code: 'NO_CURRENT_OWNER', error: 'bootstrap 未提供当前 Host owner' };
    try {
      return await claimRunOwnership({ memberDir, sessionId: scan.sessionId, runId: scan.runId, owner, allowCreate: false, allowTakeover: true });
    } catch (error) {
      return { claimed: false, code: error?.code ?? 'OWNER_CLAIM_FAILED', error: String(error?.message ?? error) };
    }
  };
  const release = async (scan, claimResult = null) => {
    const token = claimResult?.owner ?? owner;
    if (!token) return;
    try { await releaseRunOwnership({ memberDir, sessionId: scan.sessionId, runId: scan.runId, owner: token }); } catch { /* ignore */ }
  };
  const enqueueJob = async (job) => {
    if (typeof enqueue !== 'function') return false;
    try {
      const queued = await enqueue(job);
      return queued !== false;
    } catch (error) {
      diag({ code: 'RECOVERY_ENQUEUE_FAILED', sessionId: job.sessionId, runId: job.runId, error: String(error?.message ?? error) });
      return false;
    }
  };

  for (const scan of scans) {
    const base = { sessionId: scan.sessionId, runId: scan.runId };
    // terminal Run 无需 Owner 恢复；直接跳过（不重复执行）。
    if (scan.terminal) {
      result.skipped += 1;
      actions.push({ ...base, action: 'skip_terminal', status: scan.status });
      continue;
    }
    const ownership = inspectRunOwnership({ memberDir, sessionId: scan.sessionId, runId: scan.runId });
    if (ownership.state === 'alive') {
      result.skipped += 1;
      actions.push({ ...base, action: 'skip_owner_alive', status: scan.status, owner: ownership.owner });
      diag({ code: 'RUN_OWNER_ALIVE', ...base, pid: ownership.owner?.pid ?? null, ownerId: ownership.owner?.ownerId ?? null });
      continue;
    }
    if (ownership.state === 'missing' || ownership.state === 'invalid') {
      if (allowUnowned) {
        // 显式允许无 Owner（默认关闭）：仅用于测试/离线人工入口，不用于 Host 启动默认路径。
      } else {
        result.skipped += 1;
        actions.push({ ...base, action: `skip_owner_${ownership.state}`, status: scan.status });
        diag({ code: `OWNER_${ownership.state.toUpperCase()}`, ...base, error: ownership.error ?? null });
        continue;
      }
    }
    if (!owner) {
      result.skipped += 1;
      actions.push({ ...base, action: 'skip_no_current_owner', status: scan.status });
      diag({ code: 'BOOTSTRAP_NO_CURRENT_OWNER', ...base });
      continue;
    }

    // 日志不可读：先看 Owner；失效 Owner 的损坏 Run 由 recoverRun 显式诊断/尾部备份修复，中间损坏保持 blocked。
    if (!scan.logOk) {
      const claimResult = await claim(scan);
      if (!claimResult.claimed) {
        result.skipped += 1;
        actions.push({ ...base, action: 'skip_claim_blocked', code: claimResult.code, logCode: scan.logCode });
        diag({ code: 'OWNER_CLAIM_BLOCKED', ...base, claimCode: claimResult.code, error: claimResult.error ?? null, logCode: scan.logCode });
        continue;
      }
      const rec = await recoverRun({ memberDir, sessionId: scan.sessionId, runId: scan.runId, memberId, repairTail, owner: claimResult.owner });
      if (!rec.ok || rec.outcome === 'blocked' || rec.outcome === 'waiting' || rec.outcome === 'error') {
        result.blocked += 1;
        actions.push({ ...base, action: 'recovery_blocked', code: rec.code ?? scan.logCode, outcome: rec.outcome ?? 'blocked', logCode: scan.logCode });
        diag({ code: 'RUN_RECOVERY_BLOCKED', ...base, recoveryCode: rec.code ?? scan.logCode, outcome: rec.outcome ?? 'blocked', error: rec.error ?? null });
        await release(scan, claimResult);
        continue;
      }
      if (rec.outcome === 'resumable' && rec.status === 'interrupted') {
        const requested = await enqueueJob({
          kind: 'resume', sessionId: scan.sessionId, runId: scan.runId, memberId, recovery: rec, request: rec.request ?? null,
          tailRepair: rec.tailRepair ?? null, fencedOwner: claimResult.owner ?? null, ownerEpoch: claimResult.owner?.epoch ?? null,
        });
        if (requested) {
          result.resumed += 1;
          actions.push({ ...base, action: 'enqueue_resume', outcome: 'resumable', tailRepair: rec.tailRepair ? { droppedBytes: rec.tailRepair.droppedBytes } : null });
        } else {
          result.blocked += 1;
          actions.push({ ...base, action: 'recovery_not_enqueued', outcome: 'resumable' });
          diag({ code: 'RECOVERY_NOT_ENQUEUED', ...base });
          await release(scan, claimResult);
        }
      } else {
        result.skipped += 1;
        actions.push({ ...base, action: `skip_${rec.outcome ?? rec.status}`, status: rec.status ?? null });
        await release(scan, claimResult);
      }
      continue;
    }

    const loaded = loadRunForRecovery({ memberDir, sessionId: scan.sessionId, runId: scan.runId });
    if (!loaded.ok) {
      result.errors += 1;
      actions.push({ ...base, action: 'load_failed', code: loaded.code });
      diag({ code: 'RUN_LOAD_FAILED', ...base, loadCode: loaded.code, error: loaded.error ?? null });
      continue;
    }
    const runStatus = loaded.run.status;
    if (isTerminal(runStatus)) {
      result.skipped += 1;
      actions.push({ ...base, action: 'skip_terminal', status: runStatus });
      continue;
    }
    if (runStatus === 'waiting') {
      result.blocked += 1;
      const waitingReason = loaded.run.waitingReason ?? null;
      actions.push({ ...base, action: 'keep_blocked_waiting', status: runStatus, waitingReason });
      if (waitingReason === 'outcome_reconciliation') {
        diag({ code: 'RUN_OUTCOME_RECONCILIATION_BLOCKED', ...base, waitingReason });
      }
      continue;
    }

    // queued：Owner 已失效（或 released）→ 锁内接管，保持 queued 状态直接重新进入 Scheduler，不调用 recoverRun 改状态。
    if (runStatus === 'queued') {
      const claimResult = await claim(scan);
      if (!claimResult.claimed) {
        result.skipped += 1;
        actions.push({ ...base, action: 'skip_claim_blocked', code: claimResult.code, status: runStatus });
        diag({ code: 'OWNER_CLAIM_BLOCKED', ...base, claimCode: claimResult.code, error: claimResult.error ?? null });
        continue;
      }
      if (!loaded.request || typeof loaded.request.text !== 'string') {
        result.blocked += 1;
        actions.push({ ...base, action: 'queued_request_missing', status: runStatus });
        diag({ code: 'QUEUED_RUN_REQUEST_MISSING', ...base });
        await release(scan, claimResult);
        continue;
      }
      const requested = await enqueueJob({
        kind: 'queued', sessionId: scan.sessionId, runId: scan.runId, runIdSet: true, memberId: loaded.run.memberId ?? memberId,
        run: loaded.run, projection: loaded.projection, request: loaded.request,
        fencedOwner: claimResult.owner ?? null, ownerEpoch: claimResult.owner?.epoch ?? null,
        ownership: claimResult.takenOver ? { previousOwner: claimResult.previous ?? null, takenOverAt: nowIso(), ownerEpoch: claimResult.owner?.epoch ?? null } : null,
      });
      if (requested) {
        result.queued += 1;
        actions.push({ ...base, action: 'enqueue_queued', status: runStatus, takenOver: Boolean(claimResult.takenOver) });
      } else {
        result.blocked += 1;
        actions.push({ ...base, action: 'queued_not_enqueued', status: runStatus });
        diag({ code: 'QUEUED_RUN_NOT_ENQUEUED', ...base });
        await release(scan, claimResult);
      }
      continue;
    }

    // interrupted：Owner 失效时也应经 recoverRun 校验（可能残留安全收尾）后进入恢复队列。
    if (runStatus === 'interrupted') {
      const claimResult = await claim(scan);
      if (!claimResult.claimed) {
        result.skipped += 1;
        actions.push({ ...base, action: 'skip_claim_blocked', code: claimResult.code, status: runStatus });
        diag({ code: 'OWNER_CLAIM_BLOCKED', ...base, claimCode: claimResult.code, error: claimResult.error ?? null });
        continue;
      }
      const rec = await recoverRun({ memberDir, sessionId: scan.sessionId, runId: scan.runId, memberId: loaded.run.memberId ?? memberId, repairTail, owner: claimResult.owner });
      const requested = (rec.ok && rec.outcome === 'resumable' && rec.status === 'interrupted')
        ? await enqueueJob({
          kind: 'resume', sessionId: scan.sessionId, runId: scan.runId, memberId: loaded.run.memberId ?? memberId, recovery: rec, request: loaded.request ?? null,
          fencedOwner: claimResult.owner ?? null, ownerEpoch: claimResult.owner?.epoch ?? null,
        })
        : false;
      if (requested) {
        result.resumed += 1;
        actions.push({ ...base, action: 'enqueue_resume', status: rec.status });
      } else {
        result.blocked += 1;
        actions.push({ ...base, action: 'recovery_blocked', outcome: rec.outcome ?? 'error', code: rec.code ?? null });
        diag({ code: 'INTERRUPTED_RECOVERY_BLOCKED', ...base, recoveryCode: rec.code ?? null, outcome: rec.outcome ?? 'error' });
        await release(scan, claimResult);
      }
      continue;
    }

    // created / running / cancelling：Owner 已死 → claim → Phase 3 recoverRun。
    const claimResult = await claim(scan);
    if (!claimResult.claimed) {
      result.skipped += 1;
      actions.push({ ...base, action: 'skip_claim_blocked', code: claimResult.code, status: runStatus });
      diag({ code: 'OWNER_CLAIM_BLOCKED', ...base, claimCode: claimResult.code, error: claimResult.error ?? null });
      continue;
    }
    const rec = await recoverRun({ memberDir, sessionId: scan.sessionId, runId: scan.runId, memberId: loaded.run.memberId ?? memberId, repairTail, owner: claimResult.owner });
    if (!rec.ok || rec.outcome === 'blocked' || rec.outcome === 'waiting' || rec.outcome === 'error') {
      result.blocked += 1;
      actions.push({ ...base, action: 'recovery_blocked', status: runStatus, outcome: rec.outcome ?? 'blocked', code: rec.code ?? null, reason: rec.reason ?? null });
      diag({ code: 'RUN_RECOVERY_BLOCKED', ...base, recoveryCode: rec.code ?? null, outcome: rec.outcome ?? 'blocked', error: rec.error ?? null });
      await release(scan, claimResult);
      continue;
    }
    if (rec.outcome === 'resumable' && rec.status === 'interrupted') {
      const requested = await enqueueJob({
        kind: 'resume', sessionId: scan.sessionId, runId: scan.runId, memberId: loaded.run.memberId ?? memberId, recovery: rec, request: loaded.request ?? null,
        fencedOwner: claimResult.owner ?? null, ownerEpoch: claimResult.owner?.epoch ?? null,
      });
      if (requested) {
        result.resumed += 1;
        actions.push({ ...base, action: 'enqueue_resume', status: rec.status, recoveredFrom: runStatus });
      } else {
        result.blocked += 1;
        actions.push({ ...base, action: 'recovery_not_enqueued', status: rec.status });
        diag({ code: 'RECOVERY_NOT_ENQUEUED', ...base });
        await release(scan, claimResult);
      }
      continue;
    }
    result.skipped += 1;
    actions.push({ ...base, action: `skip_${rec.outcome ?? rec.status}`, status: rec.status ?? null });
    await release(scan, claimResult);
  }
  return result;
}
