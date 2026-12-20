// Phase 5.1：通用 Interruption 持久化生命周期。
// 顺序：持久化等待对象文件 → append interruption/created → Step waiting → Run waiting；解决/取消同样先写对象再写事件。
// P0-1/P0-2：所有状态判断与转换都在 Run Mutation 事务内基于最新 Projection 执行；
// 对象文件是 Event Log 的可校验副本（文件先写为意图、事件 append 为提交点），读取时与投影严格比对。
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

function ensureWaitStepFromProjection(projection, run, stepId = null, at = nowIso()) {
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

function transitionRunForWait(run, waitingReason, at) {
  return transitionRun(run, 'waiting', { at, waitingReason });
}

/**
 * 在已持有的 Run Mutation 事务中创建持久等待对象。
 * 事务内基于最新 Projection 检查 pending 幂等 / Run 状态，并按 文件 → 事件 顺序提交。
 */
export async function createInterruptionWaitInMutation(mutation, {
  memberDir, sessionId, runId, memberId = null, stepId = null, kind, reason = '',
  requestedBy = 'runtime', payload = {}, expiresAt = null,
  now = null, createStep: wantsStep = true, interruptionId = null,
} = {}) {
  const projection = mutation.projection;
  const run = projection.run;
  if (!run) throw runtimeError('RUN_NOT_FOUND', `Run 不存在：${runId}`);
  if (memberId && projection.memberId !== memberId) throw runtimeError('RUN_MEMBER_MISMATCH', `${projection.memberId}!=${memberId}`);
  const existingId = projection.pendingInterruptionId;
  if (existingId) {
    const existing = projection.interruptions[existingId];
    if (existing && existing.status === 'pending' && existing.kind === kind && existing.reason === reason) {
      const file = readInterruptionFile({ memberDir, sessionId, runId, interruptionId: existingId });
      if (!file.ok) throw runtimeError(file.code ?? 'INTERRUPTION_FILE_INVALID', file.error ?? '解等待对象文件损坏');
      return { ok: true, duplicate: true, interruption: existing, run, file };
    }
    throw runtimeError('INTERRUPTION_ALREADY_PENDING', `Run 已有 pending Interruption：${existingId}`);
  }
  if (run.status !== 'running') {
    throw runtimeError('RUN_NOT_RUNNING', `只有 running Run 可以进入等待，当前 ${run.status}`);
  }
  const at = now ?? nowIso();
  const waitReason = waitingReasonForInterruption(kind);
  if (!wantsStep && !stepId) throw runtimeError('INTERRUPTION_STEP_REQUIRED', 'createInterruptionWait 必须提供 stepId 或创建 waiting Step');
  // 先验证等待转移合法（未知 kind / waitingReason 非法时不写任何文件/事件）。
  let waitingRun;
  try {
    waitingRun = transitionRunForWait(run, waitReason, at);
  } catch (error) {
    throw runtimeError('INTERRUPTION_WAIT_FAILED', String(error?.message ?? error));
  }
  const waitStep = ensureWaitStepFromProjection(projection, run, stepId, at);
  if (!waitStep.ok) throw runtimeError(waitStep.code, waitStep.error);
  for (const [type, step] of waitStep.events) {
    mutation.append({ type, payload: { step }, refs: { stepId: step.stepId } });
  }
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
  mutation.append({ type: 'interruption/created', payload: { interruption }, refs: { stepId: interruption.stepId ?? undefined } });
  // 最新 Projection 中的 Run 仍是 running；再按最新状态生成 waiting 快照。
  try {
    waitingRun = transitionRunForWait(mutation.projection.run, waitReason, at);
  } catch (error) {
    throw runtimeError('INTERRUPTION_WAIT_FAILED', String(error?.message ?? error));
  }
  mutation.append({ type: 'run/waiting', payload: { run: waitingRun } });
  return { ok: true, duplicate: false, interruption, run: waitingRun, step: waitStep.step, file, at };
}

/**
 * 创建持久等待对象并让 Run 进入 waiting。
 * 文件先落盘，再写事件；Run 的 waiting 状态最后写。可重复调用同一 pending 对象（幂等返回）。
 */
export async function createInterruptionWait(params = {}) {
  const { memberDir, sessionId, runId } = params;
  assertSessionId(sessionId);
  assertDomainId('run', runId);
  const state = loadRunState({ memberDir, sessionId, runId, owner: params.owner ?? null });
  if (!state.ok) throw runtimeError(state.code ?? 'RUN_LOAD_FAILED', state.error ?? state.code);
  if (params.memberId && state.projection.memberId !== params.memberId) throw runtimeError('RUN_MEMBER_MISMATCH', `${state.projection.memberId}!=${params.memberId}`);
  const { persistence } = state;
  let outcome = null;
  await persistence.mutate(async (m) => {
    outcome = await createInterruptionWaitInMutation(m, { ...params, memberDir, sessionId, runId });
  });
  const freshState = { ...state, projection: persistence.projection, run: persistence.projection.run };
  return { ...outcome, run: freshState.run, persistence, state: freshState };
}

/** 在已持有的 Run Mutation 事务中解决 pending 等待对象。 */
export async function resolveInterruptionWaitInMutation(mutation, {
  memberDir, sessionId, runId, interruptionId, resolution, source = 'runtime',
  allowOutcomeReconciliation = false, now = null,
} = {}) {
  const projection = mutation.projection;
  const run = projection.run;
  if (!run) throw runtimeError('RUN_NOT_FOUND', `Run 不存在：${runId}`);
  if (isTerminalRun(run)) {
    throw runtimeError('RUN_TERMINAL', `Run 已是终态 ${run.status}，旧等待对象不得复活`);
  }
  if (run.status !== 'waiting') {
    throw runtimeError('RUN_NOT_WAITING', `Run 当前 ${run.status}，不是 waiting`);
  }
  const projectionInterruption = projection.interruptions[interruptionId];
  if (!projectionInterruption) throw runtimeError('INTERRUPTION_NOT_FOUND', `Interruption 不存在：${interruptionId}`);
  if (projectionInterruption.runId !== runId) throw runtimeError('INTERRUPTION_RUN_MISMATCH', 'Interruption 与 Run 不匹配');
  const fileRead = readInterruptionFile({ memberDir, sessionId, runId, interruptionId });
  if (!fileRead.ok) throw runtimeError(fileRead.code ?? 'INTERRUPTION_FILE_INVALID', fileRead.error ?? '等待对象文件缺失/损坏', { file: fileRead.file });
  if (!sameJson(fileRead.interruption, projectionInterruption)) {
    throw runtimeError('INTERRUPTION_FILE_MISMATCH', '等待对象文件与 Event Log 快照不一致');
  }
  if (projectionInterruption.status === 'resolved') {
    if (sameJson(projectionInterruption.resolution, resolution)) {
      return { ok: true, duplicate: true, interruption: projectionInterruption, run, source };
    }
    throw runtimeError('INTERRUPTION_ALREADY_RESOLVED', 'Interruption 已解决且 resolution 不同');
  }
  if (projectionInterruption.status !== 'pending') {
    throw runtimeError('INTERRUPTION_TERMINAL', `Interruption 已处于终态 ${projectionInterruption.status}`);
  }
  if (projectionInterruption.interruptionId !== projection.pendingInterruptionId) {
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
  mutation.append({ type: 'interruption/resolved', payload: { interruption: resolved }, refs: { stepId: resolved.stepId ?? undefined } });
  return { ok: true, duplicate: false, interruption: resolved, run, file, source, at };
}

/** 解决 pending 等待对象（Run 必须处于 waiting；终态 Run 拒绝复活）。 */
export async function resolveInterruptionWait(params = {}) {
  const { memberDir, sessionId, runId, interruptionId } = params;
  assertSessionId(sessionId);
  assertDomainId('run', runId);
  assertDomainId('interruption', interruptionId);
  const state = loadRunState({ memberDir, sessionId, runId });
  if (!state.ok) throw runtimeError(state.code ?? 'RUN_LOAD_FAILED', state.error ?? state.code);
  const { persistence } = state;
  let outcome = null;
  await persistence.mutate(async (m) => {
    outcome = await resolveInterruptionWaitInMutation(m, { ...params, memberDir, sessionId, runId });
  });
  const freshState = { ...state, projection: persistence.projection, run: persistence.projection.run };
  return { ...outcome, run: freshState.run, persistence, state: freshState };
}

/** 在已持有的 Run Mutation 事务中取消 pending 等待对象（不改变 Run 状态）。 */
export async function cancelInterruptionWaitInMutation(mutation, {
  memberDir, sessionId, runId, interruptionId, reason = 'cancelled', now = null,
} = {}) {
  const projection = mutation.projection;
  const current = projection.interruptions[interruptionId];
  if (!current) throw runtimeError('INTERRUPTION_NOT_FOUND', `Interruption 不存在：${interruptionId}`);
  if (current.status === 'cancelled') return { ok: true, duplicate: true, interruption: current, run: projection.run };
  if (current.status !== 'pending') throw runtimeError('INTERRUPTION_TERMINAL', `Interruption 已处于终态 ${current.status}`);
  const fileRead = readInterruptionFile({ memberDir, sessionId, runId, interruptionId });
  if (!fileRead.ok) throw runtimeError(fileRead.code ?? 'INTERRUPTION_FILE_INVALID', fileRead.error ?? '等待对象文件缺失/损坏');
  if (!sameJson(fileRead.interruption, current)) throw runtimeError('INTERRUPTION_FILE_MISMATCH', '等待对象文件与 Event Log 不一致');
  const at = now ?? nowIso();
  const cancelled = transitionInterruption(current, 'cancelled', { at, reason });
  const file = writeInterruptionFile({ memberDir, sessionId, runId, interruption: cancelled });
  mutation.append({ type: 'interruption/cancelled', payload: { interruption: cancelled }, refs: { stepId: cancelled.stepId ?? undefined } });
  return { ok: true, duplicate: false, interruption: cancelled, run: projection.run, file, at };
}

/** 取消 pending 等待对象（不改变 Run 状态；终态不得复活）。 */
export async function cancelInterruptionWait(params = {}) {
  const { memberDir, sessionId, runId, interruptionId } = params;
  assertSessionId(sessionId);
  assertDomainId('run', runId);
  assertDomainId('interruption', interruptionId);
  const state = loadRunState({ memberDir, sessionId, runId });
  if (!state.ok) throw runtimeError(state.code ?? 'RUN_LOAD_FAILED', state.error ?? state.code);
  const { persistence } = state;
  let outcome = null;
  await persistence.mutate(async (m) => {
    outcome = await cancelInterruptionWaitInMutation(m, { ...params, memberDir, sessionId, runId });
  });
  const freshState = { ...state, projection: persistence.projection, run: persistence.projection.run };
  return { ...outcome, run: freshState.run, persistence, state: freshState };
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
