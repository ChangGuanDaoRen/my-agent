// Member Host Service（Phase 4）：stdin/stdout 常驻协议的请求准入、Session Actor、Scheduler、
// Runtime Pool/Lease、Run Owner、Recovery Bootstrap。调度算法与状态在独立模块，不堆进 main.mjs。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createSessionActor } from './session-actor.mjs';
import { createScheduler, normalizeMaxConcurrentSessions, DEFAULT_MAX_CONCURRENT_SESSIONS } from './scheduler.mjs';
import { createRuntimePool } from './runtime-pool.mjs';
import { ownerFromEnv, releaseRunOwnership, claimRunOwnership } from './run-owner.mjs';
import { admitRun, cancelQueuedRun, failQueuedRun } from './run-admission.mjs';
import { bootstrapRecovery } from './recovery-bootstrap.mjs';
import { createInvocationContext, runWithInvocationContext } from './run-context.mjs';
import { runCoordinator } from './run-coordinator.mjs';
import { resumeRun } from './run-recovery.mjs';
import { resumeWaitingRun, recoverPendingWaitingJobs } from './resume-coordinator.mjs';
import { createChildRunManager } from './child-run-manager.mjs';
import { cancelWaitingRun } from './run-cancel.mjs';
import { sessionExecutionContext, executionCwd } from '../execution-context.mjs';
import { buildMcpServers } from '../mcp-servers.mjs';

export const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function readJsonFile(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/**
 * 创建 Member Host Service。
 * deps.ensureModel(member, emit): 确保模型配置/隧道（沿用既有实现）。
 */
export function createHostService({
  memberDir, root, emitLine = () => {}, ensureModel, readJson = readJsonFile,
  owner = null, maxConcurrentSessions = null,
  runtimePool = null, scheduler: schedulerOverride = null,
  bootstrapIntervalMs = 750, autoBootstrap = true, onDiagnostic = null,
} = {}) {
  if (!memberDir) throw new Error('MISSING_MY_AGENT_MEMBER_DIR');
  if (!root) throw new Error('MISSING_MY_AGENT_HOME');
  if (typeof ensureModel !== 'function') throw new Error('HOST_SERVICE_NO_ENSURE_MODEL');
  const memberRecord = readJson(path.join(memberDir, 'member.json'));
  const resolvedOwner = owner ?? ownerFromEnv(process.env, { memberId: memberRecord?.id ?? null });
  if (resolvedOwner && memberRecord?.id && !resolvedOwner.memberId) resolvedOwner.memberId = memberRecord.id;
  const concurrency = normalizeMaxConcurrentSessions(
    maxConcurrentSessions ?? process.env.MY_AGENT_MAX_CONCURRENT_SESSIONS,
    DEFAULT_MAX_CONCURRENT_SESSIONS,
  );
  const diagnostics = [];
  const diagnosticSeen = new Set();
  const reportDiagnostic = (entry) => {
    if (!entry) return;
    // 周期扫描会对同一 RUN_OUTCOME_RECONCILIATION_BLOCKED / OWNER_ALIVE 重复发现同一事实；按稳定签名去重，避免日志刷屏。
    const signature = [entry.code, entry.sessionId, entry.runId, entry.waitingReason, entry.pid, entry.ownerId, entry.error].filter((v) => v !== undefined && v !== null).join('|');
    if (signature && diagnosticSeen.has(signature)) return;
    if (signature) diagnosticSeen.add(signature);
    diagnostics.push({ at: new Date().toISOString(), ...entry });
    if (diagnostics.length > 200) diagnostics.splice(0, diagnostics.length - 200);
    try { onDiagnostic?.(entry); } catch { /* 诊断回调失败不影响 Host */ }
  };
  const pool = runtimePool ?? createRuntimePool({ onDiagnostic: reportDiagnostic });
  const scheduler = schedulerOverride ?? createScheduler({
    maxConcurrentSessions: concurrency,
    onError: (error, entry) => reportDiagnostic({ code: 'SCHEDULER_RUN_ERROR', sessionId: entry?.actor?.sessionId ?? null, requestId: entry?.requestId ?? null, error: String(error?.message ?? error) }),
  });
  if (schedulerOverride && Number.isInteger(maxConcurrentSessions) && maxConcurrentSessions >= 1) {
    scheduler.setMaxConcurrentSessions(maxConcurrentSessions);
  }
  const actors = new Map();
  const recoverySubmitted = new Set();
  const service = {
    memberDir, root, owner: resolvedOwner, scheduler, runtimePool: pool, actors,
    diagnostics, lastBootstrap: null, bootstrapError: null, closed: false,
  };

  function emitTurn(eventId, event) {
    const payload = event && typeof event === 'object' ? event : {};
    if (eventId === undefined || eventId === null) { emitLine(payload); return; }
    // 路由字段 requestId 永远指向本次请求；旧 UI 事件自带的 payload.id（如 followup queue item id）保留不改。
    emitLine({ ...payload, id: payload.id !== undefined ? payload.id : eventId, requestId: eventId });
  }

  function emitFinalOnce(item, { reason = 'error', error = '', text = '', sessionId = item.sessionId } = {}) {
    if (item.finalEmitted) return;
    item.finalEmitted = true;
    emitTurn(item.eventId, { type: 'final', sessionId, reason: { kind: reason }, text, error });
  }
  function emitTurnDoneOnce(item) {
    if (item.turnDoneEmitted) return;
    item.turnDoneEmitted = true;
    emitTurn(item.eventId, { type: 'turn_done' });
  }
  function notifyStopped(item) {
    emitFinalOnce(item, { reason: 'stopped', error: '已停止' });
    emitTurnDoneOnce(item);
  }
  function notifyError(item, error) {
    const aborted = error?.name === 'AbortError';
    emitFinalOnce(item, { reason: aborted ? 'stopped' : 'error', error: aborted ? '已停止' : String(error?.message ?? error) });
    emitTurnDoneOnce(item);
  }
  function notifyWaiting(item, result, sessionId = item.sessionId) {
    if (item.finalEmitted) return;
    const waitingReason = result?.waitingReason ?? result?.interruption?.kind ?? 'interruption';
    const interruption = result?.interruption ?? null;
    const approval = result?.approval ?? null;
    item.finalEmitted = true;
    emitTurn(item.eventId, {
      type: 'final', sessionId, reason: { kind: 'waiting', waitingReason }, text: '', error: '',
      waiting: true, waitingReason, runId: result?.run?.runId ?? item.runId ?? null,
      interruptionId: interruption?.interruptionId ?? null,
      approvalId: approval?.approvalId ?? interruption?.payload?.approvalId ?? null,
    });
    emitTurnDoneOnce(item);
  }

  function getOrCreateActor(sessionId, memberId = null) {
    let actor = actors.get(sessionId);
    if (!actor) {
      actor = createSessionActor({
        memberId, sessionId,
        onExecute: (item, ctx) => executeItem(actor, item, ctx),
        onQueuedCancelled: (item, info) => handleQueuedCancelled(actor, item, info),
        onError: (error, item) => {
          reportDiagnostic({ code: 'ACTOR_TASK_ERROR', sessionId, requestId: item?.requestId ?? null, error: String(error?.message ?? error) });
        },
      });
      actors.set(sessionId, actor);
      scheduler.registerActor(actor);
      actor.admissionChain = Promise.resolve();
    } else if (!actor.memberId && memberId) {
      actor.memberId = memberId;
    }
    return actor;
  }

  function handleQueuedCancelled(actor, item, { reason = 'stopped' } = {}) {
    if (!item) return;
    item.canceled = true;
    item.cancelReason = reason;
    // 准入尚未完成：等 admission chain 在 Run 已排队/或跳过创建后统一取消并通知，避免重复 final。
    if (item.admitting && !item.admittedRun) {
      item.cancelNotifyPending = true;
      return;
    }
    if (item.admittedRun?.runId) {
      const runId = item.admittedRun.runId;
      item.cancelWork = (async () => {
        try {
          await cancelQueuedRun({ memberDir, sessionId: item.sessionId, runId, memberId: item.memberId ?? resolvedOwner?.memberId ?? null, owner: item.admittedRun?.owner ?? item.fencedOwner ?? resolvedOwner, reason });
        } catch (error) {
          reportDiagnostic({ code: 'QUEUED_RUN_CANCEL_FAILED', sessionId: item.sessionId, runId, error: String(error?.message ?? error) });
        }
        notifyStopped(item);
      })();
    } else {
      notifyStopped(item);
    }
  }

  async function prepareTurnContext({ member, sessionId, emitTurnForRequest, signal }) {
    const model = await ensureModel(member, emitTurnForRequest);
    const executionContext = sessionExecutionContext(member, sessionId);
    const turnMember = { ...member, executionContext };
    turnMember.mcpServers = buildMcpServers({
      member: turnMember, memberDir, catalog: readJson(path.join(root, 'data', 'mcp.json'), {}), root, executionContext,
    });
    return { model, executionContext, turnMember };
  }

  async function executeAdmitted(actor, item, { signal }) {
    const emitTurnForRequest = (event) => emitTurn(item.eventId, event);
    const admitted = item.admittedRun;
    const sessionId = item.sessionId;
    const runId = admitted.run.runId;
    const turnId = admitted.run.turnId;
    const runOwner = admitted.owner ?? item.fencedOwner ?? null;
    const inv = createInvocationContext({
      memberId: admitted.run.memberId, sessionId, turnId, runId, requestId: item.eventId,
      ownerId: runOwner?.ownerId ?? null, ownerEpoch: runOwner?.epoch ?? null,
      emit: emitTurnForRequest, signal, memberDir,
    });
    return runWithInvocationContext(inv, async () => {
      let lease = null;
      let coordinatorStarted = false;
      try {
        const member = readJson(path.join(memberDir, 'member.json'));
        if (!member) throw new Error(`MEMBER_NOT_FOUND:${memberDir}`);
        const { model, executionContext, turnMember } = await prepareTurnContext({
          member, sessionId, emitTurnForRequest, signal,
        });
        inv.member = turnMember;
        inv.executionContext = executionContext;
        inv.model = model;
        lease = await pool.acquire({ member: turnMember, memberDir, root });
        emitTurnForRequest({ type: 'session', sessionId, cwd: executionCwd({ member: turnMember, executionContext }) });
        coordinatorStarted = true;
        const isChild = admitted.run.kind === 'child' || admitted.request?.kind === 'child';
        const result = await runCoordinator({
          member: turnMember, memberDir, sessionId,
          text: admitted.request.text ?? '',
          attachments: Array.isArray(admitted.request.attachments) ? admitted.request.attachments : [],
          emit: emitTurnForRequest, signal, llm: model, runtime: lease.runtime,
          mode: admitted.request.mode === 'research_plan' ? 'plan' : '',
          researchStage: admitted.request.researchStage ?? 'research',
          admittedRun: { run: admitted.run, projection: admitted.projection, owner: runOwner },
          ...(runOwner ? { owner: runOwner } : {}),
          requestId: item.eventId, childRunManager,
          ...(isChild ? { allowedCapabilities: Array.isArray(admitted.request.allowedCapabilities) ? admitted.request.allowedCapabilities : [] } : {}),
        });
        return result;
      } catch (error) {
        if (!coordinatorStarted) {
          try {
            await failQueuedRun({
              memberDir, sessionId, runId, memberId: admitted.run.memberId ?? null,
              error: String(error?.message ?? error), owner: runOwner ?? resolvedOwner,
            });
          } catch (failError) {
            reportDiagnostic({ code: 'FAIL_QUEUED_RUN_FAILED', sessionId, runId, error: String(failError?.message ?? failError) });
          }
        }
        throw error;
      } finally {
        try { lease?.release(); } catch { /* ignore */ }
        try { await releaseRunOwnership({ memberDir, sessionId, runId, owner: runOwner ?? resolvedOwner }); } catch { /* ignore */ }
      }
    });
  }

  async function executeResume(actor, item, { signal }) {
    const emitTurnForRequest = (event) => emitTurn(item.eventId, event);
    const sessionId = item.sessionId;
    const runId = item.runId;
    const runOwner = item.fencedOwner ?? item.admittedRun?.owner ?? null;
    const fencedOwner = runOwner && Number.isInteger(runOwner.epoch) && runOwner.epoch > 0 ? runOwner : null;
    const inv = createInvocationContext({
      memberId: item.memberId ?? null, sessionId, runId, requestId: item.eventId,
      ownerId: runOwner?.ownerId ?? null, ownerEpoch: runOwner?.epoch ?? null,
      emit: emitTurnForRequest, signal, memberDir,
    });
    return runWithInvocationContext(inv, async () => {
      let lease = null;
      try {
        const member = readJson(path.join(memberDir, 'member.json'));
        if (!member) throw new Error(`MEMBER_NOT_FOUND:${memberDir}`);
        inv.memberId = member.id ?? inv.memberId;
        const { model, executionContext, turnMember } = await prepareTurnContext({
          member, sessionId, emitTurnForRequest, signal,
        });
        inv.member = turnMember;
        inv.executionContext = executionContext;
        inv.model = model;
        lease = await pool.acquire({ member: turnMember, memberDir, root });
        const isChildResume = item.request?.kind === 'child';
        const result = await resumeRun({
          memberDir, sessionId, runId, member: turnMember, llm: model,
          runtime: lease.runtime, emit: emitTurnForRequest, signal,
          ...(fencedOwner ? { owner: fencedOwner } : {}),
          options: isChildResume ? { allowedCapabilities: Array.isArray(item.request.allowedCapabilities) ? item.request.allowedCapabilities : [] } : {},
        });
        if (!result?.ok || result.resumed === false || result.outcome === 'blocked' || result.outcome === 'error' || result.outcome === 'waiting') {
          const detail = result?.error ?? result?.code ?? result?.reason ?? `RESUME_${result?.outcome ?? 'FAILED'}`;
          if (result?.outcome !== 'terminal') emitFinalOnce(item, { reason: 'error', error: String(detail) });
        }
        if (item.recovery) item.recovery = null;
        return result;
      } finally {
        try { lease?.release(); } catch { /* ignore */ }
        try { await releaseRunOwnership({ memberDir, sessionId, runId, owner: runOwner ?? resolvedOwner }); } catch { /* ignore */ }
      }
    });
  }

  async function executeUnifiedResume(actor, item, { signal }) {
    const emitTurnForRequest = (event) => emitTurn(item.eventId, event);
    const sessionId = item.sessionId;
    const runId = item.runId;
    const inv = createInvocationContext({
      memberId: item.memberId ?? null, sessionId, runId, requestId: item.eventId,
      emit: emitTurnForRequest, signal, memberDir,
    });
    return runWithInvocationContext(inv, async () => {
      let lease = null;
      let claimed = false;
      let claimedOwner = null;
      try {
        const member = readJson(path.join(memberDir, 'member.json'));
        if (!member) throw new Error(`MEMBER_NOT_FOUND:${memberDir}`);
        inv.memberId = member.id ?? inv.memberId;
        const { model, executionContext, turnMember } = await prepareTurnContext({
          member, sessionId, emitTurnForRequest, signal,
        });
        inv.member = turnMember;
        inv.executionContext = executionContext;
        inv.model = model;
        if (resolvedOwner) {
          const claim = await claimRunOwnership({ memberDir, sessionId, runId, owner: resolvedOwner, allowCreate: false, allowTakeover: true });
          if (!claim.claimed) {
            return { ok: false, outcome: 'blocked', code: claim.code ?? 'RUN_OWNER_CLAIM_FAILED', error: claim.error ?? '无法接管等待 Run 的 Owner' };
          }
          claimed = true;
          claimedOwner = claim.owner;
          inv.ownerId = claimedOwner.ownerId;
          inv.ownerEpoch = claimedOwner.epoch ?? null;
        }
        lease = await pool.acquire({ member: turnMember, memberDir, root });
        emitTurnForRequest({ type: 'status', phase: 'running', sessionId });
        const result = await resumeWaitingRun({
          memberDir, sessionId, runId, resumeRequestId: item.resumeRequestId ?? null,
          member: turnMember, llm: model, runtime: lease.runtime, emit: emitTurnForRequest, signal,
          ...(claimedOwner ? { owner: claimedOwner } : {}),
          options: { requestId: item.eventId, childRunManager },
        });
        if (result?.waiting) {
          notifyWaiting(item, result, sessionId);
          return result;
        }
        if (!result?.ok || result?.outcome === 'error' || result?.outcome === 'blocked') {
          const detail = result?.error ?? result?.code ?? `RESUME_${result?.outcome ?? 'FAILED'}`;
          if (!item.finalEmitted) emitFinalOnce(item, { reason: 'error', error: String(detail), sessionId });
          return result;
        }
        if (result?.duplicate && result?.outcome === 'terminal') return result;
        if (result && result.ok) {
          emitTurn(item.eventId, {
            type: 'final', sessionId, turnId: result.run?.turnId ?? null, runId: result.run?.runId ?? runId,
            reason: { kind: 'completed' }, text: result.answer ?? '', resumed: true,
            ...(result.run?.turnId ? { turnId: result.run.turnId } : {}),
          });
          emitTurnDoneOnce(item);
        }
        return result;
      } catch (error) {
        if (!item.finalEmitted) emitFinalOnce(item, { reason: error?.name === 'AbortError' ? 'stopped' : 'error', error: String(error?.message ?? error), sessionId });
        return { ok: false, error: String(error?.message ?? error) };
      } finally {
        try { lease?.release(); } catch { /* ignore */ }
        if (claimed) { try { await releaseRunOwnership({ memberDir, sessionId, runId, owner: claimedOwner ?? resolvedOwner }); } catch { /* ignore */ } }
      }
    });
  }

  async function enqueueChild(job) {
    if (!job || !job.sessionId || !job.runId) return false;
    if (!SESSION_ID_RE.test(job.sessionId)) {
      reportDiagnostic({ code: 'CHILD_BAD_SESSION_ID', sessionId: job.sessionId, runId: job.runId });
      return false;
    }
    const actor = getOrCreateActor(job.sessionId, job.memberId ?? null);
    const eventId = `child-${job.childRequestId ?? job.runId}`;
    const fencedOwner = job.fencedOwner ?? job.admittedRun?.owner ?? null;
    const admittedRun = job.admittedRun
      ? { ...job.admittedRun, owner: job.admittedRun.owner ?? fencedOwner }
      : null;
    const item = {
      requestId: eventId, eventId, sessionId: job.sessionId, kind: 'child_run',
      ready: true, canceled: false, admitting: false,
      memberId: job.memberId ?? null, admittedRun, fencedOwner,
      request: job.request ?? null, runId: job.runId,
      childRequestId: job.childRequestId ?? null, parentSessionId: job.parentSessionId ?? null,
      parentRunId: job.parentRunId ?? null, parentStepId: job.parentStepId ?? null,
      providerCallId: job.providerCallId ?? null,
      childRunId: job.runId,
    };
    actor.enqueue(item);
    return true;
  }

  async function onParentResumeReady({ parentSessionId, parentRunId, resumeRequestId } = {}) {
    if (!parentSessionId || !parentRunId || !resumeRequestId) return false;
    return enqueueRecovered({ kind: 'waiting_resume', sessionId: parentSessionId, runId: parentRunId, resumeRequestId, request: null, memberId: null });
  }

  async function stopChild({ childSessionId, childRunId, parentSessionId, parentRunId, childRequestId, reason = 'cancelled' } = {}) {
    const actor = actors.get(childSessionId);
    if (!actor) return false;
    const res = actor.stop({ sessionId: childSessionId, reason });
    if (res?.action === 'abort-active' || res?.action === 'cancel-queued') return { action: res.action, runId: childRunId };
    return false;
  }

  const childRunManager = createChildRunManager({
    memberDir, owner: resolvedOwner, enqueueChild,
    onParentResumeReady: async (info) => { try { return await onParentResumeReady(info); } catch { return false; } },
    stopChild,
    onDiagnostic: (entry) => reportDiagnostic({ code: entry?.code ?? 'CHILD_DIAGNOSTIC', ...entry }),
  });
  service.childRunManager = childRunManager;

  async function maybeRecordChildResult(item, result, error = null) {
    const req = item?.request ?? null;
    const isChild = item?.childRequestId || item?.kind === 'child_run' || req?.kind === 'child' || result?.run?.kind === 'child';
    if (!isChild) return null;
    const childRunId = result?.run?.runId ?? item?.childRunId ?? item?.runId ?? null;
    if (!childRunId) return null;
    const childSessionId = item.sessionId;
    const parentSessionId = item.parentSessionId ?? req?.parentSessionId ?? null;
    const parentRunId = item.parentRunId ?? req?.parentRunId ?? null;
    const childRequestId = item.childRequestId ?? req?.childRequestId ?? null;
    const providerCallId = item.providerCallId ?? req?.providerCallId ?? null;
    if (result?.waiting) {
      if (result.waitingReason === 'outcome_reconciliation') {
        return childRunManager.recordChildOutcome({
          childRunId, childSessionId, parentSessionId, parentRunId, childRequestId, providerCallId,
          status: 'outcome_unknown', summary: 'Child Run 存在未知副作用，等待人工核实；不自动重试',
          output: null, error: { code: 'TOOL_OUTCOME_UNKNOWN', waitingReason: 'outcome_reconciliation' },
        });
      }
      // Child 自己等待审批/输入/外部动作：保留等待，不向 Parent 交付最终结果。
      return null;
    }
    if (error || result?.ok === false || result?.outcome === 'error') {
      const aborted = error?.name === 'AbortError' || result?.code === 'ABORTED' || /ABORTED|停止/.test(String(error?.message ?? result?.error ?? ''));
      const errorCode = error?.code ?? result?.code ?? 'CHILD_RUN_FAILED';
      const outcomeUnknown = errorCode === 'TOOL_OUTCOME_UNKNOWN' || /TOOL_OUTCOME_UNKNOWN/.test(String(error?.message ?? result?.error ?? ''));
      const status = aborted ? 'cancelled' : outcomeUnknown ? 'outcome_unknown' : 'failed';
      return childRunManager.recordChildOutcome({
        childRunId, childSessionId, parentSessionId, parentRunId, childRequestId, providerCallId,
        status,
        summary: status === 'cancelled' ? '子任务已取消' : outcomeUnknown ? '子任务存在未知副作用，等待人工核实；不自动重试' : `子任务失败：${String(error?.message ?? result?.error ?? result?.code ?? 'unknown').slice(0, 500)}`,
        output: null,
        error: { code: outcomeUnknown ? 'TOOL_OUTCOME_UNKNOWN' : errorCode, message: String(error?.message ?? result?.error ?? result?.code ?? 'failed').slice(0, 2000) },
      });
    }
    const runStatus = result?.run?.status ?? (result?.ok ? 'completed' : 'failed');
    const status = runStatus === 'completed' ? 'completed' : runStatus === 'cancelled' ? 'cancelled' : 'failed';
    const answer = result?.answer ?? '';
    return childRunManager.recordChildOutcome({
      childRunId, childSessionId, parentSessionId, parentRunId, childRequestId, providerCallId,
      status,
      summary: status === 'completed' ? String(answer || '子任务完成').slice(0, 8000) : `子任务失败：${String(result?.error ?? runStatus).slice(0, 500)}`,
      output: { text: String(answer ?? ''), runStatus, runId: childRunId },
      error: status === 'completed' ? null : { code: 'CHILD_RUN_' + String(runStatus).toUpperCase(), message: String(result?.error ?? runStatus) },
    });
  }

  async function executeItem(actor, item, { signal }) {
    const emitTurnForRequest = (event) => emitTurn(item.eventId, event);
    try {
      if (item.canceled) {
        // 极端情况：在真正启动前被取消（不应发生，actor 已移除 canceled 项）；不启动模型/工具。
        notifyStopped(item);
        return { stopped: true };
      }
      emitTurnForRequest({ type: 'status', phase: 'running', sessionId: item.sessionId });
      if (item.kind === 'waiting_resume') {
        const result = await executeUnifiedResume(actor, item, { signal });
        await maybeRecordChildResult(item, result, null);
        if (result?.waiting) notifyWaiting(item, result, item.sessionId);
        return result;
      }
      if (item.kind === 'resume') {
        const result = await executeResume(actor, item, { signal });
        await maybeRecordChildResult(item, result, null);
        if (result?.waiting) notifyWaiting(item, result, item.sessionId);
        return result;
      }
      const result = await executeAdmitted(actor, item, { signal });
      await maybeRecordChildResult(item, result, null);
      if (result?.waiting) notifyWaiting(item, result, item.sessionId);
      return result;
    } catch (error) {
      try { await maybeRecordChildResult(item, null, error); } catch { /* 子结果记录失败不覆盖原错误 */ }
      if (!item.finalEmitted) notifyError(item, error);
      else emitTurnDoneOnce(item);
      return { ok: false, error: String(error?.message ?? error) };
    } finally {
      if (item.kind === 'queued' || item.kind === 'resume') {
        if (item.runId) recoverySubmitted.delete(item.runId);
      }
      if (item.kind === 'waiting_resume' && item.runId && item.resumeRequestId) {
        recoverySubmitted.delete(`resume:${item.runId}:${item.resumeRequestId}`);
      }
      emitTurnDoneOnce(item);
    }
  }

  async function enqueueRecovered(job) {
    if (!job || !job.runId || !job.sessionId) return false;
    if (job.kind === 'waiting_resume') {
      if (!job.resumeRequestId) return false;
      const key = `resume:${job.runId}:${job.resumeRequestId}`;
      if (recoverySubmitted.has(key)) return true;
      if (!SESSION_ID_RE.test(job.sessionId)) {
        reportDiagnostic({ code: 'RECOVERY_BAD_SESSION_ID', sessionId: job.sessionId, runId: job.runId });
        return false;
      }
      recoverySubmitted.add(key);
      const actor = getOrCreateActor(job.sessionId, job.memberId ?? null);
      const eventId = `resume-${job.resumeRequestId}`;
      const req = job.request ?? null;
      const item = {
        requestId: eventId, eventId, sessionId: job.sessionId,
        kind: 'waiting_resume', runId: job.runId, resumeRequestId: job.resumeRequestId,
        ready: true, canceled: false, admitting: false,
        memberId: job.memberId ?? null, request: req,
        fencedOwner: job.fencedOwner ?? null,
        addedForRecovery: true, admittedRun: null, recovery: null,
        ...(req?.kind === 'child' ? {
          childRequestId: req.childRequestId ?? null, parentSessionId: req.parentSessionId ?? null,
          parentRunId: req.parentRunId ?? null, parentStepId: req.parentStepId ?? null,
          providerCallId: req.providerCallId ?? null, childRunId: job.runId,
        } : {}),
      };
      actor.enqueue(item);
      return true;
    }
    if (recoverySubmitted.has(job.runId)) return true;
    if (!SESSION_ID_RE.test(job.sessionId)) {
      reportDiagnostic({ code: 'RECOVERY_BAD_SESSION_ID', sessionId: job.sessionId, runId: job.runId });
      return false;
    }
    recoverySubmitted.add(job.runId);
    const actor = getOrCreateActor(job.sessionId, job.memberId ?? null);
    const eventId = `recovered-${job.runId}`;
    const req = job.request ?? null;
    const fencedOwner = job.fencedOwner ?? job.admittedRun?.owner ?? null;
    const item = {
      requestId: eventId, eventId, sessionId: job.sessionId,
      kind: job.kind === 'queued' ? 'queued' : 'resume',
      ready: true, canceled: false, admitting: false,
      runId: job.runId, memberId: job.memberId ?? null,
      fencedOwner,
      addedForRecovery: true,
      admittedRun: job.kind === 'queued' ? { run: job.run, projection: job.projection, request: job.request, owner: fencedOwner } : null,
      request: req,
      recovery: job.recovery ?? null,
      ...(req?.kind === 'child' ? {
        childRequestId: req.childRequestId ?? null, parentSessionId: req.parentSessionId ?? null,
        parentRunId: req.parentRunId ?? null, parentStepId: req.parentStepId ?? null,
        providerCallId: req.providerCallId ?? null, childRunId: job.runId,
      } : {}),
    };
    actor.enqueue(item);
    return true;
  }

  async function runBootstrap() {
    if (service.bootstrapRunning) return service.bootstrapRunning;
    const task = (async () => {
      try {
        const result = await bootstrapRecovery({
          memberDir, owner: resolvedOwner, memberId: resolvedOwner?.memberId ?? null,
          enqueue: enqueueRecovered, onDiagnostic: reportDiagnostic,
        });
        // Phase 5.3：等待恢复只处理已有持久决策/ResumeRequest；无决策审批与 outcome_reconciliation 继续保持阻断。
        const waiting = await recoverPendingWaitingJobs({ memberDir });
        for (const diag of waiting.diagnostics ?? []) reportDiagnostic({ code: diag.code ?? 'WAITING_RECOVERY_DIAGNOSTIC', ...diag });
        let waitingEnqueued = 0;
        for (const job of waiting.jobs ?? []) {
          if (await enqueueRecovered(job)) waitingEnqueued += 1;
        }
        result.waitingRecovery = { jobs: (waiting.jobs ?? []).length, enqueued: waitingEnqueued, diagnostics: waiting.diagnostics ?? [] };
        try {
          const childRecovery = await childRunManager.recoverPendingChildWaits();
          for (const diag of childRecovery.diagnostics ?? []) reportDiagnostic({ code: diag.code ?? 'CHILD_RECOVERY_DIAGNOSTIC', ...diag });
          result.childRecovery = { recovered: childRecovery.recovered?.length ?? 0, diagnostics: childRecovery.diagnostics ?? [] };
        } catch (error) {
          reportDiagnostic({ code: 'CHILD_RECOVERY_FAILED', error: String(error?.message ?? error) });
        }
        service.lastBootstrap = result;
        service.bootstrapError = null;
        return result;
      } catch (error) {
        service.bootstrapError = String(error?.message ?? error);
        reportDiagnostic({ code: 'RECOVERY_BOOTSTRAP_FAILED', error: service.bootstrapError });
        return { ok: false, error: service.bootstrapError, actions: [], diagnostics: [], scanned: 0 };
      } finally {
        service.bootstrapRunning = null;
      }
    })();
    service.bootstrapRunning = task;
    return task;
  }

  // 启动屏障：初始扫描先于新请求准入；失败只记录诊断，不永久停服。
  const startupBarrier = autoBootstrap ? runBootstrap() : Promise.resolve(null);
  service.startupBarrier = startupBarrier;
  service.runBootstrap = runBootstrap;
  let bootstrapTimer = null;
  if (autoBootstrap && bootstrapIntervalMs > 0) {
    bootstrapTimer = setInterval(() => { runBootstrap().catch(() => {}); }, bootstrapIntervalMs);
    bootstrapTimer.unref?.();
  }

  async function submitRequest(req) {
    const rawId = req.id ?? 'turn';
    const eventId = rawId;
    const rawSession = typeof req.sessionId === 'string' && req.sessionId !== '' ? req.sessionId : `s-${Date.now().toString(36)}`;
    const sessionId = rawSession;
    // 与旧协议一致：请求一到达先报告 queued；真正执行前再发 running。
    emitTurn(eventId, { type: 'status', phase: 'queued', sessionId });
    if (!SESSION_ID_RE.test(sessionId)) {
      emitTurn(eventId, { type: 'final', sessionId: '', reason: { kind: 'error' }, text: '', error: `BAD_SESSION_ID:${req.sessionId ?? ''}` });
      emitTurn(eventId, { type: 'turn_done' });
      return;
    }
    const actor = getOrCreateActor(sessionId, null);
    const item = {
      requestId: String(eventId), eventId, sessionId, req,
      kind: 'turn', ready: false, canceled: false, admitting: true,
      memberId: null, admittedRun: null,
    };
    actor.enqueue(item);
    const chain = actor.admissionChain.then(async () => {
      try {
        await startupBarrier;
        if (item.canceled) {
          item.admitting = false;
          notifyStopped(item);
          return;
        }
        const member = readJson(path.join(memberDir, 'member.json'));
        if (!member) {
          item.admitting = false;
          actor.removeItem(item.requestId, { ready: false });
          emitFinalOnce(item, { reason: 'error', error: `MEMBER_NOT_FOUND:${memberDir}` });
          emitTurnDoneOnce(item);
          return;
        }
        item.memberId = member.id ?? null;
        if (!actor.memberId && member.id) actor.memberId = member.id;
        const text = typeof req.text === 'string' ? req.text : '';
        const attachments = Array.isArray(req.attachments) ? req.attachments : [];
        const mode = (req.mode === 'plan' || req.mode === 'research_plan') ? 'plan' : '';
        const researchStage = req.researchStage === 'planning' ? 'planning' : 'research';
        const admitted = await admitRun({
          memberDir, memberId: member.id, sessionId,
          text, attachments, mode, researchStage,
          requestId: eventId,
          submissionId: typeof req.submissionId === 'string' ? req.submissionId : '',
          owner: resolvedOwner,
        });
        item.admittedRun = admitted;
        item.admitting = false;
        item.memberId = member.id;
        if (item.canceled) {
          try {
            await cancelQueuedRun({
              memberDir, sessionId, runId: admitted.runId, memberId: member.id, owner: admitted.owner ?? resolvedOwner, reason: item.cancelReason ?? 'stopped',
            });
          } catch (error) {
            reportDiagnostic({ code: 'QUEUED_RUN_CANCEL_FAILED', sessionId, runId: admitted.runId, error: String(error?.message ?? error) });
          }
          notifyStopped(item);
          return;
        }
        item.ready = true;
        actor.markReady(item.requestId, { admittedRun: admitted, ready: true });
      } catch (error) {
        item.admitting = false;
        actor.removeItem(item.requestId, { ready: false });
        if (!item.admittedRun) {
          emitFinalOnce(item, { reason: error?.name === 'AbortError' ? 'stopped' : 'error', error: error?.name === 'AbortError' ? '已停止' : String(error?.message ?? error) });
          emitTurnDoneOnce(item);
        } else {
          notifyError(item, error);
        }
      }
    });
    actor.admissionChain = chain.then(() => undefined, () => undefined);
    // 同一 Session 的准入串行执行，但不同 Session 并行；chain 不阻塞 stdin 继续收 stop。
  }

  function handleStop(req) {
    const requestId = req.id !== undefined && req.id !== null && String(req.id) !== '' ? String(req.id) : null;
    const sessionId = typeof req.sessionId === 'string' && req.sessionId !== '' ? req.sessionId : null;
    if (!requestId && !sessionId) return;
    const results = scheduler.stop({ requestId, sessionId, reason: 'stopped' });
    if (results.length === 0 && sessionId && !actors.has(sessionId)) {
      // 还没有 Actor（例如请求刚被拒绝）：无需动作。
    }
  }

  service.cancelWaitingRun = async ({ sessionId, runId, reason = 'cancelled' } = {}) => {
    if (!sessionId || !runId) return { ok: false, code: 'CANCEL_ARGS_REQUIRED' };
    return cancelWaitingRun({
      memberDir, sessionId, runId, reason, owner: resolvedOwner,
      onCancelChildren: (info) => childRunManager.cancelChildrenForParent(info),
    });
  };
  service.handleRequest = (req) => {
    if (!req || typeof req !== 'object') return;
    if (req.action === 'stop') { handleStop(req); return; }
    if (req.action === 'cancel_run') { void service.cancelWaitingRun({ sessionId: req.sessionId, runId: req.runId, reason: req.reason ?? 'cancelled' }); return; }
    if (req.action === 'cancel_child') {
      void childRunManager.cancelChildRequest({
        parentSessionId: req.sessionId, parentRunId: req.runId, childRequestId: req.childRequestId,
        reason: req.reason ?? 'cancelled',
      });
      return;
    }
    if (req.action === 'run_bootstrap') { void runBootstrap(); return; }
    if (req.action === 'approval_decide') {
      // 兼容控制指令：API 通常直接持久化决策后唤醒 run_bootstrap；这里只作为可选入口保留。
      void (async () => {
        try {
          const { decideApproval } = await import('./approval-manager.mjs');
          const { resolveRunInterruption } = await import('./resume-coordinator.mjs');
          await decideApproval({ memberDir, sessionId: req.sessionId, runId: req.runId, approvalId: req.approvalId, decision: req.decision, decidedBy: req.decidedBy ?? 'user:chair', note: req.note ?? '' });
          await resolveRunInterruption({ memberDir, sessionId: req.sessionId, runId: req.runId, interruptionId: req.interruptionId ?? null, resolution: { approvalId: req.approvalId, decision: req.decision }, source: 'approval', idempotencyKey: req.idempotencyKey ?? `approval:${req.approvalId}:${req.decision}` });
          await runBootstrap();
        } catch (error) {
          reportDiagnostic({ code: 'APPROVAL_CONTROL_FAILED', error: String(error?.message ?? error) });
        }
      })();
      return;
    }
    void submitRequest(req);
  };
  service.emitTurn = emitTurn;
  service.close = async () => {
    if (service.closed) return;
    service.closed = true;
    if (bootstrapTimer) { clearInterval(bootstrapTimer); bootstrapTimer = null; }
    try { await startupBarrier; } catch { /* 启动恢复失败已在诊断中记录 */ }
    // 等待已接收的请求与恢复任务自然结束（不因 stdin 关闭强杀副作用工具）。
    await scheduler.waitForIdle();
    for (const actor of actors.values()) {
      try { await actor.admissionChain; } catch { /* ignore */ }
    }
    await scheduler.waitForIdle();
    try { pool.dispose(); } catch { /* ignore */ }
  };
  service.recoverySubmitted = recoverySubmitted;
  return service;
}

/** 标准 stdin/stdout 常驻模式（由 kernel/main.mjs --serve 调用）。 */
export async function serveHost(options = {}) {
  const service = createHostService(options);
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let req;
    try { req = JSON.parse(line); } catch { return; }
    try { service.handleRequest(req); } catch (error) {
      service.emitTurn(req?.id ?? undefined, { type: 'final', reason: { kind: 'error' }, text: '', error: String(error?.message ?? error) });
    }
  });
  await new Promise((resolve) => rl.on('close', resolve));
  await service.close();
  return 0;
}
