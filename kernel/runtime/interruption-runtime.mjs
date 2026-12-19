// Phase 5.1：通用 Interruption 持久化生命周期。
// 顺序：持久化等待对象文件 → append interruption/created → Step waiting → Run waiting；解决/取消同样先写对象再写事件。
import fs from 'node:fs';
import path from 'node:path';
import {
  createInterruption, transitionInterruption, validateInterruption,
  waitingReasonForInterruption, isTerminalInterruptionStatus,
} from '../domain/interruptions.mjs';
import { createStep, transitionStep } from '../domain/index.mjs';
import { transitionRun } from '../domain/states.mjs';
import { newInterruptionId, assertDomainId, assertSessionId } from '../domain/ids.mjs';
import { loadRunState, isTerminalRun } from './run-state.mjs';
import {
  writeInterruptionFile, readInterruptionFile, interruptionsDir, listJsonFiles,
} from './interruption-store.mjs';
import { listRunLogFiles } from './event-store.mjs';

function nowIso() { return new Date().toISOString(); }
function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
function sameJson(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function runtimeError(code, message, extra = {}) {
  return Object.assign(new Error(`${code}:${message}`), { code, ...extra });
}

function ensureWaitStep({ persistence, run, stepId = null, at = nowIso() }) {
  const projection = persistence.projection;
  if (stepId) {
    const step = projection.steps[stepId];
    if (!step) return { ok: false, code: 'INTERRUPTION_STEP_NOT_FOUND', error: `Step 不存在：${stepId}` };
    if (['completed', 'failed', 'cancelled', 'skipped'].includes(step.status)) {
      return { ok: false, code: 'INTERRUPTION_STEP_TERMINAL', error: `Step 已终态：${step.stepId}:${step.status}` };
    }
    if (step.status !== 'waiting') {
      const waiting = transitionStep(step, 'waiting', { at });
      return { ok: true, step: waiting, events: [['step/waiting', waiting]], created: false };
    }
    return { ok: true, step, events: [], created: false };
  }
  const maxSeq = Object.values(projection.steps ?? {}).reduce((max, item) => Math.max(max, Number(item.sequence) || 0), 0);
  let step = createStep({ runId: run.runId, sequence: maxSeq + 1, kind: 'waiting', status: 'pending' }, { now: at });
  const createdEvents = [['step/created', step]];
  step = transitionStep(step, 'waiting', { at });
  return { ok: true, step, events: [...createdEvents, ['step/waiting', step]], created: true };
}

/**
 * 创建持久等待对象并让 Run 进入 waiting。
 * 文件先落盘，再写事件；Run 的 waiting 状态最后写。可重复调用同一 pending 对象（幂等返回）。
 */
export async function createInterruptionWait({
  memberDir, sessionId, runId, memberId = null, stepId = null, kind, reason = '',
  requestedBy = 'runtime', payload = {}, expiresAt = null,
  owner = null, now = null, createStep: wantsStep = true, interruptionId = null,
} = {}) {
  assertSessionId(sessionId);
  assertDomainId('run', runId);
  const state = loadRunState({ memberDir, sessionId, runId });
  if (!state.ok) throw runtimeError(state.code ?? 'RUN_LOAD_FAILED', state.error ?? state.code);
  if (memberId && state.projection.memberId !== memberId) throw runtimeError('RUN_MEMBER_MISMATCH', `${state.projection.memberId}!=${memberId}`);
  const { persistence } = state;
  const run = state.run;
  const existingId = state.projection.pendingInterruptionId;
  if (existingId) {
    const existing = state.projection.interruptions[existingId];
    if (existing && existing.status === 'pending' && existing.kind === kind && existing.reason === reason) {
      const file = readInterruptionFile({ memberDir, sessionId, runId, interruptionId: existingId });
      if (!file.ok) throw runtimeError(file.code ?? 'INTERRUPTION_FILE_INVALID', file.error ?? '解等待对象文件损坏');
      return { ok: true, duplicate: true, interruption: existing, run, persistence, state };
    }
    throw runtimeError('INTERRUPTION_ALREADY_PENDING', `Run 已有 pending Interruption：${existingId}`);
  }
  if (run.status !== 'running') {
    throw runtimeError('RUN_NOT_RUNNING', `只有 running Run 可以进入等待，当前 ${run.status}`);
  }
  const at = now ?? nowIso();
  const waitReason = waitingReasonForInterruption(kind);
  if (!wantsStep && !stepId) throw runtimeError('INTERRUPTION_STEP_REQUIRED', 'createInterruptionWait 必须提供 stepId 或创建 waiting Step');
  const waitStep = ensureWaitStep({ persistence, run, stepId, at });
  if (!waitStep.ok) throw runtimeError(waitStep.code, waitStep.error);
  for (const [type, step] of waitStep.events) await persistence.recordStep(step, type);

  const interruption = createInterruption({
    interruptionId: interruptionId ?? newInterruptionId(),
    runId,
    stepId: waitStep.step.stepId,
    kind,
    status: 'pending',
    reason: String(reason ?? '').trim() || `等待：${kind}`,
    requestedBy,
    payload: payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {},
    expiresAt,
    createdAt: at,
  }, { now: at });
  const file = writeInterruptionFile({ memberDir, sessionId, runId, interruption });
  await persistence.recordInterruption(interruption, 'interruption/created');
  let waitingRun;
  try {
    waitingRun = transitionRunForWait(persistence.projection.run, waitReason, at);
  } catch (error) {
    // Run 状态转换失败：已写等待对象/事件（事实保留），明确报错，不静默回滚事件。
    throw runtimeError('INTERRUPTION_WAIT_FAILED', String(error?.message ?? error));
  }
  await persistence.recordRun(waitingRun, 'run/waiting');
  return {
    ok: true, duplicate: false, interruption, run: waitingRun, step: waitStep.step,
    persistence, state, file,
  };
}

function transitionRunForWait(run, waitingReason, at) {
  return transitionRun(run, 'waiting', { at, waitingReason });
}

/** 只读恢复 pending 中断（以 Event Log 投影为准，同时校验等待文件存在/有效）。 */
export async function resolveInterruptionWait({
  memberDir, sessionId, runId, interruptionId, resolution, source = 'runtime',
  allowOutcomeReconciliation = false, now = null, markApproval = null,
} = {}) {
  assertSessionId(sessionId);
  assertDomainId('run', runId);
  assertDomainId('interruption', interruptionId);
  const state = loadRunState({ memberDir, sessionId, runId });
  if (!state.ok) throw runtimeError(state.code ?? 'RUN_LOAD_FAILED', state.error ?? state.code);
  const { persistence } = state;
  if (isTerminalRun(state.run)) {
    throw runtimeError('RUN_TERMINAL', `Run 已是终态 ${state.run.status}，旧等待对象不得复活`);
  }
  if (state.run.status !== 'waiting') {
    throw runtimeError('RUN_NOT_WAITING', `Run 当前 ${state.run.status}，不是 waiting`);
  }
  const projectionInterruption = state.projection.interruptions[interruptionId];
  if (!projectionInterruption) throw runtimeError('INTERRUPTION_NOT_FOUND', `Interruption 不存在：${interruptionId}`);
  if (projectionInterruption.runId !== runId) throw runtimeError('INTERRUPTION_RUN_MISMATCH', 'Interruption 与 Run 不匹配');
  const fileRead = readInterruptionFile({ memberDir, sessionId, runId, interruptionId });
  if (!fileRead.ok) throw runtimeError(fileRead.code ?? 'INTERRUPTION_FILE_INVALID', fileRead.error ?? '等待对象文件缺失/损坏', { file: fileRead.file });
  if (!sameJson(fileRead.interruption, projectionInterruption)) {
    throw runtimeError('INTERRUPTION_FILE_MISMATCH', '等待对象文件与 Event Log 快照不一致');
  }
  if (projectionInterruption.status === 'resolved') {
    if (sameJson(projectionInterruption.resolution, resolution)) {
      return { ok: true, duplicate: true, interruption: projectionInterruption, run: state.run, persistence, state };
    }
    throw runtimeError('INTERRUPTION_ALREADY_RESOLVED', 'Interruption 已解决且 resolution 不同');
  }
  if (projectionInterruption.status !== 'pending') {
    throw runtimeError('INTERRUPTION_TERMINAL', `Interruption 已处于终态 ${projectionInterruption.status}`);
  }
  if (projectionInterruption.interruptionId !== state.projection.pendingInterruptionId) {
    throw runtimeError('INTERRUPTION_NOT_PENDING', `Interruption 不是当前等待对象：${interruptionId}`);
  }
  if (projectionInterruption.kind === 'outcome_reconciliation') {
    const manual = allowOutcomeReconciliation === true && resolution && resolution.verified === true;
    if (!manual) throw runtimeError('OUTCOME_RECONCILIATION_REQUIRES_MANUAL_VERIFICATION', '未知副作用等待必须人工核实（verified:true），不能自动解除');
  }
  if (!resolution || typeof resolution !== 'object' || Array.isArray(resolution)) {
    throw runtimeError('RESOLUTION_INVALID', 'resolution 必须是普通对象');
  }
  const at = now ?? nowIso();
  const resolved = transitionInterruption(projectionInterruption, 'resolved', { at, resolution });
  const file = writeInterruptionFile({ memberDir, sessionId, runId, interruption: resolved });
  await persistence.recordInterruption(resolved, 'interruption/resolved');
  return {
    ok: true, duplicate: false, interruption: resolved, run: state.run,
    persistence, state, file, source, at,
  };
}

/** 取消 pending 等待对象（不改变 Run 状态；终态不得复活）。 */
export async function cancelInterruptionWait({
  memberDir, sessionId, runId, interruptionId, reason = 'cancelled', now = null,
} = {}) {
  assertSessionId(sessionId);
  assertDomainId('run', runId);
  assertDomainId('interruption', interruptionId);
  const state = loadRunState({ memberDir, sessionId, runId });
  if (!state.ok) throw runtimeError(state.code ?? 'RUN_LOAD_FAILED', state.error ?? state.code);
  const { persistence } = state;
  const current = state.projection.interruptions[interruptionId];
  if (!current) throw runtimeError('INTERRUPTION_NOT_FOUND', `Interruption 不存在：${interruptionId}`);
  if (current.status === 'cancelled') return { ok: true, duplicate: true, interruption: current, run: state.run, persistence };
  if (current.status !== 'pending') throw runtimeError('INTERRUPTION_TERMINAL', `Interruption 已处于终态 ${current.status}`);
  const fileRead = readInterruptionFile({ memberDir, sessionId, runId, interruptionId });
  if (!fileRead.ok) throw runtimeError(fileRead.code ?? 'INTERRUPTION_FILE_INVALID', fileRead.error ?? '等待对象文件缺失/损坏');
  if (!sameJson(fileRead.interruption, current)) throw runtimeError('INTERRUPTION_FILE_MISMATCH', '等待对象文件与 Event Log 不一致');
  const at = now ?? nowIso();
  const cancelled = transitionInterruption(current, 'cancelled', { at, reason });
  const file = writeInterruptionFile({ memberDir, sessionId, runId, interruption: cancelled });
  await persistence.recordInterruption(cancelled, 'interruption/cancelled');
  return { ok: true, duplicate: false, interruption: cancelled, run: state.run, persistence, file, at };
}

export function getInterruption({ memberDir, sessionId, runId, interruptionId } = {}) {
  const state = loadRunState({ memberDir, sessionId, runId });
  if (!state.ok) return { ok: false, code: state.code, error: state.error };
  const interruption = state.projection.interruptions[interruptionId] ?? null;
  if (!interruption) return { ok: false, code: 'INTERRUPTION_NOT_FOUND' };
  const file = readInterruptionFile({ memberDir, sessionId, runId, interruptionId });
  return { ok: true, interruption, file };
}

/** 扫描所有 pending 等待对象（仅遍历实际存在 interruptions 目录的 Run，避免全历史事件解析）。 */
export function scanPendingInterruptions({ memberDir } = {}) {
  const found = [];
  const diagnostics = [];
  let sessions = [];
  const runsBase = path.join(memberDir, 'runs');
  try { sessions = fs.readdirSync(runsBase, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { return { ok: true, found, diagnostics }; }
  for (const sessionId of sessions) {
    const sessionDir = path.join(runsBase, sessionId);
    let runs = [];
    try { runs = fs.readdirSync(sessionDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { continue; }
    for (const runId of runs) {
      const dir = interruptionsDir(memberDir, sessionId, runId);
      for (const file of listJsonFiles(dir)) {
        const id = path.basename(file, '.json');
        const report = readInterruptionFile({ memberDir, sessionId, runId, interruptionId: id, file });
        if (!report.ok) { diagnostics.push({ code: report.code, sessionId, runId, file, error: report.error ?? null }); continue; }
        if (report.interruption.status === 'pending') {
          found.push({ memberDir, sessionId, runId, interruptionId: report.interruption.interruptionId, interruption: report.interruption, file });
        }
      }
    }
  }
  return { ok: true, found, diagnostics };
}

/** 列出某 Run 的所有等待对象事件投影（含终态），按创建顺序。 */
export function listInterruptionsForRun({ memberDir, sessionId, runId } = {}) {
  const state = loadRunState({ memberDir, sessionId, runId });
  if (!state.ok) return state;
  const list = state.projection.interruptionOrder.map((id) => state.projection.interruptions[id]);
  return { ok: true, runId, sessionId, interruptions: list, pendingInterruptionId: state.projection.pendingInterruptionId, run: state.run };
}
