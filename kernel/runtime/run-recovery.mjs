// Run Recovery / Resume（Phase 3.4）：崩溃后从 Event Log + Checkpoint + Tool Journal + Session History 恢复。
// 原则：Event Log 是唯一 Run 事实源；不确定的外部副作用绝不自动重派发；历史补写幂等；不静默跳过中间损坏。
import fs from 'node:fs';
import path from 'node:path';
import { createObservation, validateObservation } from '../domain/entities.mjs';
import { transitionRun, transitionStep, transitionAction, canTransitionRun, canTransitionStep, canTransitionAction } from '../domain/states.mjs';
import { newObservationId } from '../domain/ids.mjs';
import {
  inspectRunEventLog, readRunEventLog, repairRunEventLogTail, listRunLogFiles, appendRunEvent,
} from './event-store.mjs';
import {
  buildRunProjection, readOrRebuildRunProjection, emptyRunProjection,
} from './run-projection.mjs';
import { createRunPersistence } from './run-persistence.mjs';
import { verifyRunOwnershipFence } from './run-owner.mjs';
import { loadLatestCheckpoint, checkpointStorageRef } from './checkpoint-store.mjs';
import { listToolJournals, readToolJournalReport, writeToolJournalData } from '../tool-journal.mjs';
import { loadHistory, appendHistoryIdempotentLocked, hasToolResult } from '../session.mjs';
import { loadActiveLine } from '../conversation.mjs';
import { loadModel } from '../model.mjs';
import { noteToolMessage } from './tool-result.mjs';

function nowIso() { return new Date().toISOString(); }
function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
function actionNote(action, mode) {
  if (mode === 'not_dispatched') return '恢复：工具未派发（prepared/not_dispatched，确认无外部副作用）；原 Action 保留，不自动重派发';
  if (mode === 'failed_confirmed') return '恢复：工具已确认失败（不存在未决外部副作用）；使用原 Action/调用记录，不自动重派发';
  if (mode === 'result_received') return '恢复：已从 Tool Journal 的 result_received 补写结果，不重新执行工具';
  if (mode === 'result_persisted') return '恢复：结果已在 Tool Journal result_persisted，幂等校验历史，不重新执行工具';
  return '恢复：外部副作用结果未知，进入 outcome_reconciliation 等待人工核实；不自动重试';
}

function canonicalJson(value) { return JSON.stringify(value); }

function actionStatusAfterClose(current, mode) {
  if (!current) return null;
  if (mode === 'unknown') {
    if (current.status === 'outcome_unknown') return current;
    let action = current;
    const seq = [];
    if (action.status === 'proposed') { action = transitionAction(action, 'authorized', { at: nowIso() }); seq.push(action); }
    if (action.status === 'awaiting_approval') { action = transitionAction(action, 'authorized', { at: nowIso() }); seq.push(action); }
    if (action.status === 'authorized') { action = transitionAction(action, 'dispatching', { at: nowIso() }); seq.push(action); }
    if (action.status === 'dispatching') { action = transitionAction(action, 'outcome_unknown', { at: nowIso() }); seq.push(action); }
    else if (action.status === 'dispatched') { action = transitionAction(action, 'outcome_unknown', { at: nowIso() }); seq.push(action); }
    return action;
  }
  const target = mode === 'not_dispatched' ? 'not_dispatched'
    : mode === 'failed_confirmed' ? 'failed_confirmed'
      : mode === 'succeeded' ? 'succeeded'
        : null;
  if (!target || current.status === target) return current;
  if (!canTransitionAction(current.status, target, { verified: current.status === 'outcome_unknown' })) return current;
  return transitionAction(current, target, { at: nowIso(), ...(current.status === 'outcome_unknown' ? { verified: true } : {}) });
}

function observationFromJournal(entry, projection, action, mode) {
  if (entry.observation) {
    try { return validateObservation(entry.observation); } catch { /* fallthrough */ }
  }
  const status = entry.status === 'completed' || mode === 'succeeded' ? 'completed' : 'error';
  let text = '';
  if (entry.resultMessage) {
    const content = entry.resultMessage.content;
    text = typeof content === 'string' ? content : JSON.stringify(content);
  }
  if (!text) text = actionNote(action, mode) || '恢复：结果未知';
  const kind = mode === 'unknown' ? 'unknown_outcome'
    : (status === 'completed' ? 'action_result' : 'execution_error');
  const payload = {
    status,
    outcome: mode === 'unknown' ? 'unknown' : (mode === 'not_dispatched' ? 'not_dispatched' : (status === 'completed' ? 'succeeded' : 'failed_confirmed')),
    state: entry.state,
    tool: action?.name ?? entry.tool ?? '',
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    ms: Number.isFinite(entry.ms) ? entry.ms : null,
    category: null,
    truncated: false,
    fullResultFile: entry.resultRef ?? null,
    images: [],
    dispatched: mode !== 'not_dispatched',
    recovered: true,
    historyPersisted: false,
  };
  return createObservation({
    observationId: entry.observationId ?? newObservationId(),
    runId: projection.runId,
    actionId: action?.actionId ?? entry.actionId ?? null,
    stepId: action?.stepId ?? entry.stepId ?? null,
    kind,
    payload,
    summary: text.slice(0, 200),
    createdAt: nowIso(),
    metadata: { providerCallId: entry.providerCallId ?? entry.callId ?? null, modelStepId: entry.modelStepId ?? action?.metadata?.modelStepId ?? null, recovered: true },
  });
}

/** 扫描所有 Run 日志并重建摘要（只读；不修改文件）。 */
export function scanRuns({ memberDir } = {}) {
  const files = listRunLogFiles(memberDir);
  const out = [];
  for (const item of files) {
    const log = inspectRunEventLog({ memberDir: item.memberDir, sessionId: item.sessionId, runId: item.runId });
    let projection = null;
    let buildError = null;
    if (log.ok) {
      try { projection = buildRunProjection(log.events, { requireRun: log.events.length > 0 }); } catch (error) { buildError = String(error?.message ?? error); }
    }
    out.push({
      memberDir: item.memberDir, sessionId: item.sessionId, runId: item.runId, file: item.file,
      logOk: log.ok, logCode: log.ok ? 'OK' : log.code, tailCorrupt: log.tailCorrupt === true,
      projection, buildError,
      status: projection?.status ?? null,
      terminal: projection ? ['completed', 'failed', 'cancelled'].includes(projection.status) : false,
      nonTerminal: !projection || !['completed', 'failed', 'cancelled'].includes(projection.status),
      lastEventSequence: log.lastSequence ?? null,
    });
  }
  return out;
}

export function scanNonTerminalRuns({ memberDir } = {}) {
  return scanRuns({ memberDir }).filter((entry) => entry.nonTerminal);
}

function findJournalsForRun({ memberDir, sessionId, runId, projection }) {
  const rows = listToolJournals(memberDir, sessionId);
  const corrupt = rows.filter((row) => !row.ok);
  const matched = [];
  const actionIds = new Set((projection?.actions ? Object.keys(projection.actions) : []));
  const providerIds = new Set((projection?.actions ? Object.values(projection.actions).map((a) => a.providerCallId).filter(Boolean) : []));
  for (const row of rows) {
    if (!row.ok) continue;
    const data = row.data;
    for (const [callId, entry] of Object.entries(data.calls ?? {})) {
      if (!entry || typeof entry !== 'object') continue;
      const relevant = entry.runId === runId
        || (entry.actionId && actionIds.has(entry.actionId))
        || (entry.providerCallId && providerIds.has(entry.providerCallId))
        || callId && providerIds.has(callId)
        || data.turnId === projection?.turnId;
      if (relevant) matched.push({ journalRow: row, data, callId, entry });
    }
  }
  return { rows, corrupt, matched };
}

function persistStepTerminal(persistence, step) {
  if (!step) return null;
  const map = { completed: 'step/completed', failed: 'step/failed', cancelled: 'step/cancelled', skipped: 'step/skipped' };
  const type = map[step.status];
  if (!type) return null;
  return persistence.recordStep(step, type);
}

function closeActionStep(persistence, action, mode) {
  if (!action) return null;
  let step = persistence.projection.steps[action.stepId];
  if (!step) return null;
  const target = mode === 'unknown' ? 'failed'
    : mode === 'not_dispatched' ? 'skipped'
      : mode === 'succeeded' ? 'completed'
        : mode === 'cancelled' ? 'cancelled' : 'failed';
  if (step.status === target) return step;
  if (!canTransitionStep(step.status, target)) return step;
  step = transitionStep(step, target, { at: nowIso() });
  return { step, eventPromise: persistStepTerminal(persistence, step) };
}

/**
 * 修复一个 Run：尾部损坏显式备份截断；重建 Projection；清理 Checkpoint；协调 Tool Journal/History/事件；
 * 安全结果可恢复为 interrupted，未知副作用进入 waiting outcome_reconciliation 并阻断。
 */
export async function recoverRun({ memberDir, sessionId, runId, memberId: memberIdHint = null, repairTail = true, owner = null } = {}) {
  const diagnostics = [];
  if (owner) {
    const fence = verifyRunOwnershipFence({ memberDir, sessionId, runId, owner });
    if (!fence.ok) {
      return { ok: false, outcome: 'blocked', code: fence.code, error: fence.error, diagnostics, runId, sessionId };
    }
  }
  let log = inspectRunEventLog({ memberDir, sessionId, runId });
  let tailRepair = null;
  if (!log.ok) {
    if (log.code === 'EVENT_LOG_CORRUPT_TAIL' && repairTail) {
      try {
        tailRepair = repairRunEventLogTail({ memberDir, sessionId, runId });
        log = inspectRunEventLog({ memberDir, sessionId, runId });
        if (!log.ok) return { ok: false, outcome: 'blocked', code: log.code, error: log.detail ?? log.error ?? 'tail repair incomplete', diagnostics, runId, sessionId };
      } catch (error) {
        return { ok: false, outcome: 'blocked', code: error?.code ?? 'EVENT_LOG_REPAIR_FAILED', error: String(error?.message ?? error), diagnostics, runId, sessionId };
      }
    } else {
      return { ok: false, outcome: 'blocked', code: log.code, error: log.detail ?? log.error ?? 'event log corrupt', diagnostics, runId, sessionId };
    }
  }
  if (log.events.length === 0) {
    return { ok: false, outcome: 'blocked', code: 'EVENT_LOG_EMPTY', error: '事件日志没有完整事件，无法重建 Run', diagnostics, runId, sessionId };
  }
  let projection;
  try {
    projection = buildRunProjection(log.events);
  } catch (error) {
    return { ok: false, outcome: 'blocked', code: error?.code ?? 'RECOVERY_PROJECTION_FAILED', error: String(error?.message ?? error), diagnostics, runId, sessionId };
  }
  const memberId = projection.memberId ?? memberIdHint;
  if (!memberId) return { ok: false, outcome: 'blocked', code: 'RECOVERY_MEMBER_UNKNOWN', diagnostics, runId, sessionId };
  const persistence = createRunPersistence({
    memberDir, memberId, sessionId, runId, turnId: projection.turnId, taskId: projection.taskId ?? null, projection,
    ...(owner ? { owner } : {}),
  });

  if (tailRepair?.repaired && log.events.length > 0) {
    try {
      await persistence.recordRecovery({ kind: 'incomplete_event_tail_repaired', backupFile: path.basename(tailRepair.backupFile), droppedBytes: tailRepair.droppedBytes, at: nowIso() });
    } catch (error) {
      diagnostics.push({ code: 'RECOVERY_TAIL_EVENT_FAILED', error: String(error?.message ?? error) });
    }
  }

  // 1) 最新有效 Checkpoint（用于恢复上下文；损坏/版本不兼容/孤立列入诊断，不影响事件事实源）。
  let latestCheckpoint = null;
  try { latestCheckpoint = loadLatestCheckpoint({ memberDir, sessionId, runId }); } catch (error) {
    diagnostics.push({ code: 'CHECKPOINT_SCAN_FAILED', error: String(error?.message ?? error) });
  }
  if (latestCheckpoint && !latestCheckpoint.ok && latestCheckpoint.code !== 'CHECKPOINT_NONE') {
    diagnostics.push({ code: latestCheckpoint.code, diagnostics: latestCheckpoint.diagnostics ?? [] });
  } else if (latestCheckpoint?.diagnostics?.length) {
    diagnostics.push(...latestCheckpoint.diagnostics);
  }
  // 校验 Checkpoint 状态与事件重放到 eventSequence 的状态一致（防止外部篡改但校验和仍匹配旧状态）。
  if (latestCheckpoint?.ok && latestCheckpoint.snapshot) {
    try {
      const baseEvents = log.events.filter((event) => event.sequence <= latestCheckpoint.checkpoint.eventSequence);
      const atSeq = buildRunProjection(baseEvents);
      const snapRun = latestCheckpoint.snapshot.run;
      const snapSteps = Object.fromEntries((latestCheckpoint.snapshot.steps ?? []).map((s) => [s.stepId, s]));
      const snapActions = Object.fromEntries((latestCheckpoint.snapshot.actions ?? []).map((a) => [a.actionId, a]));
      const snapObs = Object.fromEntries((latestCheckpoint.snapshot.observations ?? []).map((o) => [o.observationId, o]));
      const consistent = canonicalJson(snapRun) === canonicalJson(atSeq.run)
        && canonicalJson(snapSteps) === canonicalJson(atSeq.steps)
        && canonicalJson(snapActions) === canonicalJson(atSeq.actions)
        && canonicalJson(snapObs) === canonicalJson(atSeq.observations);
      if (!consistent) {
        diagnostics.push({ code: 'CHECKPOINT_STATE_MISMATCH', checkpointId: latestCheckpoint.checkpoint.checkpointId, detail: 'Checkpoint 状态与事件重放不一致，不能作为恢复上下文' });
        latestCheckpoint = { ...latestCheckpoint, ok: false, code: 'CHECKPOINT_STATE_MISMATCH', snapshot: null };
      }
    } catch (error) {
      diagnostics.push({ code: 'CHECKPOINT_REPLAY_FAILED', error: String(error?.message ?? error) });
      latestCheckpoint = { ...latestCheckpoint, ok: false, code: 'CHECKPOINT_REPLAY_FAILED', snapshot: null };
    }
  }

  const runSnapshot = persistence.projection.run;
  if (['completed', 'failed', 'cancelled'].includes(runSnapshot.status)) {
    return {
      ok: true, outcome: 'terminal', runId, sessionId, status: runSnapshot.status,
      projection: persistence.projection, checkpoint: latestCheckpoint?.ok ? latestCheckpoint : null,
      diagnostics, tailRepair, reconciliations: [],
    };
  }

  // 2) Tool Journal / History / Action / Observation 协调。
  const reconciliations = [];
  const { corrupt: corruptJournals, matched } = findJournalsForRun({ memberDir, sessionId, runId, projection: persistence.projection });
  if (corruptJournals.length > 0) {
    try { await persistence.recordRecovery({ kind: 'blocked', code: 'TOOL_JOURNAL_CORRUPT', at: nowIso() }); } catch { /* ignore */ }
    return { ok: false, outcome: 'blocked', code: 'TOOL_JOURNAL_CORRUPT', diagnostics: corruptJournals.map((j) => ({ turnId: j.turnId, code: j.code })), projection: persistence.projection, runId, sessionId };
  }
  const journalByAction = new Map();
  for (const item of matched) {
    const aid = item.entry.actionId;
    if (aid) {
      if (!journalByAction.has(aid)) journalByAction.set(aid, item);
      else if (item.entry.state !== journalByAction.get(aid).entry.state) diagnostics.push({ code: 'DUPLICATE_TOOL_JOURNAL_ACTION', actionId: aid });
    }
  }
  let unresolved = false;
  const pendingUnknown = [];

  for (const action of Object.values(persistence.projection.actions)) {
    if (['succeeded', 'failed_confirmed', 'not_dispatched', 'cancelled'].includes(action.status)) {
      // 终态 Action 仍检查 Journal/历史一致性（不重派发、不重复历史）。
      const item = journalByAction.get(action.actionId);
      if (item && item.entry.state === 'result_received') {
        // 结果已收到但历史/Journal 未持久化完 → 走下面统一协调（临时当作待处理）
      } else {
        continue;
      }
    }
    const item = journalByAction.get(action.actionId) ?? null;
    if (!item) {
      if (['proposed', 'awaiting_approval', 'authorized'].includes(action.status)) {
        // 没有 Tool Journal 记录：确认未进入派发阶段，安全关闭为 not_dispatched。
        const nextAction = actionStatusAfterClose(action, 'not_dispatched');
        const note = actionNote(action, 'not_dispatched');
        await appendHistoryIdempotentLocked(memberDir, sessionId, [noteToolMessage(action.providerCallId ?? action.actionId, note)], { lineId: latestCheckpoint?.snapshot?.activeLineId ?? 'main' });
        await persistence.recordAction(nextAction, 'action/result_persisted');
        const obs = observationFromJournal({ state: 'not_dispatched', tool: action.name, status: 'error', observationId: newObservationId() }, persistence.projection, nextAction, 'not_dispatched');
        const obsFinal = createObservation({ ...obs, payload: { ...obs.payload, text: note, historyPersisted: true } });
        await persistence.recordObservation(obsFinal);
        const stepRes = closeActionStep(persistence, nextAction, 'not_dispatched');
        if (stepRes?.eventPromise) await stepRes.eventPromise;
        reconciliations.push({ actionId: action.actionId, mode: 'not_dispatched', reason: 'no_tool_journal' });
        continue;
      }
      diagnostics.push({ code: 'ACTION_WITHOUT_JOURNAL', actionId: action.actionId, status: action.status });
      unresolved = true;
      pendingUnknown.push({ actionId: action.actionId, callId: action.providerCallId, state: 'missing_journal' });
      continue;
    }
    const { journalRow, data, callId, entry } = item;
    const state = entry.state;
    const prevState = entry.priorState ?? state;
    if (['dispatching', 'dispatched', 'cancel_requested', 'outcome_unknown'].includes(state)) {
      // 已派发/结果未知：保留原日志证据，Action outcome_unknown，Run waiting outcome_reconciliation，不写假结果。
      const nextAction = actionStatusAfterClose(persistence.projection.actions[action.actionId], 'unknown');
      if (nextAction && JSON.stringify(nextAction) !== JSON.stringify(action)) {
        await persistence.recordAction(nextAction, 'action/outcome_unknown');
      }
      const obs = observationFromJournal(entry, persistence.projection, nextAction ?? action, 'unknown');
      if (!entry.observation && !persistence.projection.observations[obs.observationId]) {
        await persistence.recordObservation(obs);
      } else if (obs && !persistence.projection.observations[obs.observationId]) {
        await persistence.recordObservation(obs);
      }
      const patch = {
        ...entry,
        priorState: prevState,
        actionState: 'outcome_unknown',
        observationId: obs?.observationId ?? entry.observationId,
        observation: entry.observation ?? obs,
        recoveredAt: nowIso(),
      };
      try { writeToolJournalData(memberDir, sessionId, journalRow.turnId, { ...data, calls: { ...data.calls, [callId]: patch } }); } catch (error) {
        diagnostics.push({ code: 'TOOL_JOURNAL_UPDATE_FAILED', callId, error: String(error?.message ?? error) });
      }
      unresolved = true;
      pendingUnknown.push({ actionId: action.actionId, callId, state, priorState: prevState });
      reconciliations.push({ actionId: action.actionId, callId, state, outcome: 'outcome_unknown', blocked: true });
      continue;
    }

    const mode = state === 'result_received' || state === 'result_persisted' ? 'result_received'
      : state === 'failed_confirmed' ? 'failed_confirmed'
        : state === 'not_dispatched' || state === 'prepared' ? 'not_dispatched'
          : (entry.status === 'completed' ? 'succeeded' : 'failed_confirmed');
    const closeMode = state === 'not_dispatched' || state === 'prepared' ? 'not_dispatched'
      : state === 'failed_confirmed' ? (entry.actionState === 'not_dispatched' ? 'not_dispatched' : 'failed_confirmed')
        : (entry.status === 'completed' ? 'succeeded' : 'failed_confirmed');
    let nextAction = action;
    // 预派发阶段 action 可能已标 dispatching（事件先于 Tool Journal dispatching 崩溃）：Journal prepared 证明未派发。
    const effectiveMode = (state === 'prepared' && action.status === 'dispatching') ? 'failed_confirmed' : closeMode;
    nextAction = actionStatusAfterClose(action, effectiveMode);
    const obs = observationFromJournal(entry, persistence.projection, nextAction, effectiveMode);
    let toolContent = null;
    if (entry.resultMessage && typeof entry.resultMessage.content !== 'undefined') toolContent = entry.resultMessage.content;
    else if (state === 'result_received' || state === 'result_persisted') toolContent = obs.payload.text;
    else toolContent = actionNote(nextAction, effectiveMode);
    const lineId = latestCheckpoint?.snapshot?.activeLineId ?? latestCheckpoint?.snapshot?.lineId ?? loadActiveLine(memberDir, sessionId).lineId;
    const hadHistory = hasToolResult(memberDir, sessionId, callId);
    if (!hadHistory && toolContent !== null) {
      await appendHistoryIdempotentLocked(memberDir, sessionId, [{ role: 'tool', tool_call_id: callId, content: toolContent }], { lineId });
    }
    const obsFinal = createObservation({
      ...obs,
      observationId: obs.observationId,
      payload: { ...obs.payload, text: typeof toolContent === 'string' ? toolContent : JSON.stringify(toolContent), historyPersisted: true },
    });
    if (!persistence.projection.observations[obsFinal.observationId]) {
      await persistence.recordObservation(obsFinal);
    }
    if (nextAction && JSON.stringify(nextAction) !== JSON.stringify(action)) {
      await persistence.recordAction(nextAction, 'action/result_persisted');
    } else if (!persistence.projection.actions[action.actionId] || persistence.projection.actions[action.actionId].status !== nextAction?.status) {
      await persistence.recordAction(nextAction, 'action/result_persisted');
    } else if (!(persistence.projection.pendingActions ?? []).some((a) => a.actionId === action.actionId)) {
      // Action 已是终态；若事件日志中没有对应终态事件（例如崩溃在终态事件前），补一条 result_persisted（状态相同的幂等快照）。
      const lastActionEvent = [...log.events].reverse().find((event) => event.actionId === action.actionId && (event.type === 'action/result_persisted' || event.type === 'action/outcome_unknown'));
      if (!lastActionEvent) await persistence.recordAction(nextAction, 'action/result_persisted');
    }
    const stepRes = closeActionStep(persistence, nextAction, effectiveMode);
    if (stepRes?.eventPromise) await stepRes.eventPromise;
    const newState = state === 'result_received' ? 'result_persisted'
      : state === 'prepared' ? 'not_dispatched'
        : state === 'not_dispatched' ? 'not_dispatched'
          : state;
    const patch = {
      ...entry,
      state: newState,
      historyPersisted: true,
      actionState: nextAction.status,
      observationId: obsFinal.observationId,
      observation: obsFinal,
      recoveredAt: nowIso(),
      resultMessage: entry.resultMessage ?? { role: 'tool', content: typeof toolContent === 'string' ? toolContent : JSON.stringify(toolContent) },
      ...(state === 'result_received' ? { persistedAt: nowIso() } : {}),
    };
    try {
      writeToolJournalData(memberDir, sessionId, journalRow.turnId, { ...data, calls: { ...data.calls, [callId]: patch } });
    } catch (error) {
      diagnostics.push({ code: 'TOOL_JOURNAL_UPDATE_FAILED', callId, error: String(error?.message ?? error) });
    }
    reconciliations.push({
      actionId: action.actionId, callId, priorState: prevState, state: newState, outcome: mode,
      historyAppended: !hadHistory, observationId: obsFinal.observationId, actionStatus: nextAction.status,
    });
  }

  // 未在 Actions 中但有 Journal 的安全记录（例如崩溃在 ActionProposed 前；理论上不存在）：记录诊断并保守阻断。
  for (const [actionId, item] of journalByAction.entries()) {
    if (!persistence.projection.actions[actionId]) {
      diagnostics.push({ code: 'TOOL_JOURNAL_WITHOUT_ACTION', actionId, callId: item.callId, state: item.entry.state });
      if (['dispatching', 'dispatched', 'cancel_requested', 'outcome_unknown'].includes(item.entry.state)) {
        unresolved = true;
        pendingUnknown.push({ actionId, callId: item.callId, state: item.entry.state });
      }
    }
  }

  // 3) 收尾 Step 与 Run 状态。
  if (unresolved) {
    // Run 进入 waiting outcome_reconciliation（若仍在 running）；原 Step 保留证据，不伪造完成。
    const currentRun = persistence.projection.run;
    if (currentRun.status === 'running') {
      try {
        const waiting = transitionRun(currentRun, 'waiting', { at: nowIso(), waitingReason: 'outcome_reconciliation' });
        await persistence.recordRun(waiting, 'run/waiting');
      } catch (error) {
        diagnostics.push({ code: 'RECOVERY_WAITING_FAILED', error: String(error?.message ?? error) });
      }
    }
    try {
      await persistence.recordRecovery({
        kind: 'crash_recovery', outcome: 'blocked_outcome_reconciliation', at: nowIso(),
        pendingUnknown, tailRepair: tailRepair ? { backupFile: path.basename(tailRepair.backupFile), droppedBytes: tailRepair.droppedBytes } : null,
      });
    } catch (error) { diagnostics.push({ code: 'RECOVERY_EVENT_FAILED', error: String(error?.message ?? error) }); }
    return {
      ok: true, outcome: 'blocked', reason: 'outcome_reconciliation', code: 'TOOL_OUTCOME_UNKNOWN',
      runId, sessionId, status: persistence.projection.run.status,
      projection: persistence.projection, checkpoint: latestCheckpoint?.ok ? latestCheckpoint : null,
      diagnostics, tailRepair, reconciliations, pendingUnknown,
    };
  }

  // 没有未决副作用：关闭残留的非终态模型/动作 Step，并把 Run 置为可恢复的 interrupted（或完成 cancel）。
  const currentProjection = persistence.projection;
  for (const stepId of currentProjection.stepOrder ?? []) {
    let st = persistence.projection.steps[stepId];
    if (!st) continue;
    if (!['completed', 'failed', 'cancelled', 'skipped'].includes(st.status)) {
      let target = null;
      if (st.kind === 'model_generation') target = st.status === 'pending' ? 'skipped' : 'failed';
      else if (st.kind === 'action_execution') {
        const act = Object.values(persistence.projection.actions).find((a) => a.stepId === st.stepId);
        target = act ? (act.status === 'succeeded' ? 'completed' : act.status === 'not_dispatched' ? 'skipped' : act.status === 'cancelled' ? 'cancelled' : 'failed') : 'skipped';
      } else target = 'failed';
      if (target && canTransitionStep(st.status, target)) {
        st = transitionStep(st, target, { at: nowIso() });
        await persistence.recordStep(st, target === 'completed' ? 'step/completed' : target === 'failed' ? 'step/failed' : target === 'cancelled' ? 'step/cancelled' : 'step/skipped');
      }
    }
  }
  let currentRun = persistence.projection.run;
  let finalOutcome = 'resumable';
  if (currentRun.status === 'created') {
    let next = transitionRun(currentRun, 'queued', { at: nowIso() });
    await persistence.recordRun(next, 'run/queued');
    next = transitionRun(next, 'interrupted', { at: nowIso() });
    currentRun = next;
    await persistence.recordRun(currentRun, 'run/interrupted');
  } else if (currentRun.status === 'running') {
    currentRun = transitionRun(currentRun, 'interrupted', { at: nowIso() });
    await persistence.recordRun(currentRun, 'run/interrupted');
  } else if (currentRun.status === 'waiting') {
    if (currentRun.waitingReason === 'outcome_reconciliation') {
      currentRun = transitionRun(currentRun, 'interrupted', { at: nowIso() });
      await persistence.recordRun(currentRun, 'run/interrupted');
    } else {
      finalOutcome = 'waiting';
    }
  } else if (currentRun.status === 'cancelling') {
    currentRun = transitionRun(currentRun, 'cancelled', { at: nowIso() });
    await persistence.recordRun(currentRun, 'run/cancelled');
    finalOutcome = 'cancelled';
  } else if (currentRun.status === 'queued') {
    currentRun = transitionRun(currentRun, 'interrupted', { at: nowIso() });
    await persistence.recordRun(currentRun, 'run/interrupted');
  }
  try {
    await persistence.recordRecovery({
      kind: 'crash_recovery', outcome: finalOutcome, at: nowIso(),
      checkpointId: latestCheckpoint?.ok ? latestCheckpoint.checkpoint.checkpointId : null,
      reconciliations: reconciliations.map((item) => ({ actionId: item.actionId, callId: item.callId, priorState: item.priorState, state: item.state, outcome: item.outcome, historyAppended: item.historyAppended })),
      diagnostics: diagnostics.map((item) => item.code ?? String(item)),
      tailRepair: tailRepair ? { backupFile: path.basename(tailRepair.backupFile), droppedBytes: tailRepair.droppedBytes } : null,
    });
  } catch (error) { diagnostics.push({ code: 'RECOVERY_EVENT_FAILED', error: String(error?.message ?? error) }); }

  const requestEvent = log.events.find((event) => event.type === 'run/created');
  return {
    ok: true, outcome: finalOutcome, runId, sessionId,
    status: persistence.projection.run.status,
    projection: persistence.projection,
    checkpoint: latestCheckpoint?.ok ? latestCheckpoint : null,
    recoveryContext: latestCheckpoint?.ok ? {
      checkpoint: latestCheckpoint.checkpoint,
      snapshot: latestCheckpoint.snapshot,
      messages: latestCheckpoint.snapshot.messages,
      historyCursor: latestCheckpoint.snapshot.historyCursor,
      promptFingerprints: latestCheckpoint.snapshot.promptFingerprints,
      lineId: latestCheckpoint.snapshot.activeLineId ?? latestCheckpoint.snapshot.lineId ?? 'main',
      resumeInfo: latestCheckpoint.snapshot.resumeInfo ?? null,
      checkpointEventSequence: latestCheckpoint.checkpoint.eventSequence,
    } : null,
    request: requestEvent?.payload?.request ?? null,
    diagnostics, tailRepair, reconciliations,
  };
}

/** 扫描并恢复所有非终态 Run（含损坏/尾部崩溃诊断，不因单个 Run 失败而中断其它 Run）。 */
export async function recoverAllRuns({ memberDir, memberId = null, repairTail = true } = {}) {
  const scans = scanRuns({ memberDir });
  const results = [];
  for (const scan of scans) {
    if (!scan.nonTerminal) {
      results.push({ ok: true, outcome: 'terminal', runId: scan.runId, sessionId: scan.sessionId, status: scan.status, skipped: true });
      continue;
    }
    try {
      const result = await recoverRun({ memberDir, sessionId: scan.sessionId, runId: scan.runId, memberId, repairTail });
      results.push(result);
    } catch (error) {
      results.push({ ok: false, outcome: 'error', runId: scan.runId, sessionId: scan.sessionId, code: error?.code ?? 'RECOVERY_ERROR', error: String(error?.message ?? error) });
    }
  }
  return results;
}

/**
 * 从安全恢复边界恢复 Run 并继续执行（内部 Runtime API）。
 * 原 Run ID 不变；未核实外部副作用时返回 blocked，不自动重派发。
 */
export async function resumeRun({
  memberDir, sessionId, runId, member = null, llm = null, runtime = undefined,
  emit = undefined, signal = undefined, options = {}, owner = null,
} = {}) {
  const recovery = await recoverRun({ memberDir, sessionId, runId, memberId: member?.id ?? null, owner });
  if (!recovery.ok) return recovery;
  if (recovery.outcome === 'terminal' || recovery.outcome === 'cancelled') return { ...recovery, resumed: false };
  if (recovery.outcome === 'blocked' || recovery.outcome === 'waiting') return { ...recovery, resumed: false };
  const view = readOrRebuildRunProjection({ memberDir, sessionId, runId });
  let projection = view.projection;
  const runSnapshot = projection.run;
  if (runSnapshot.status !== 'interrupted') {
    return { ...recovery, ok: false, outcome: 'blocked', code: 'RUN_NOT_RESUMABLE', status: runSnapshot.status, resumed: false, projection };
  }
  const ctx = recovery.recoveryContext;
  const resumeInfo = ctx?.resumeInfo ?? null;
  let memberObj = member;
  if (!memberObj) {
    try { memberObj = JSON.parse(fs.readFileSync(path.join(memberDir, 'member.json'), 'utf8')); } catch { memberObj = null; }
  }
  if (!memberObj) return { ...recovery, ok: false, outcome: 'blocked', code: 'MEMBER_NOT_FOUND', resumed: false, projection };
  const persistence = createRunPersistence({
    memberDir, memberId: projection.memberId, sessionId, runId, turnId: projection.turnId, taskId: projection.taskId ?? null, projection,
    ...(owner ? { owner } : {}),
  });
  // 完成前检查点：崩溃发生在最终历史写入后、Run completed 事件前；直接显式恢复并完成，不再请求模型/工具。
  if (resumeInfo?.kind === 'before_completion') {
    let run = transitionRun(projection.run, 'running', { at: nowIso(), resume: true });
    await persistence.recordRun(run, 'run/resumed');
    try {
      await persistence.recordRecovery({ kind: 'resume', mode: 'before_completion', at: nowIso(), runId, resumed: true });
    } catch { /* recovery event noncritical */ }
    run = transitionRun(run, 'completed', { at: nowIso() });
    await persistence.recordRun(run, 'run/completed');
    const finalProjection = readOrRebuildRunProjection({ memberDir, sessionId, runId }).projection;
    return {
      ok: true, resumed: true, outcome: 'completed', runId, sessionId, answer: resumeInfo.answer ?? '',
      run: finalProjection.run, projection: finalProjection, steps: Object.values(finalProjection.steps), actions: Object.values(finalProjection.actions),
      observations: Object.values(finalProjection.observations), recovery,
    };
  }
  const modelConfig = llm ?? loadModel(memberObj);
  const resumeState = {
    run: projection.run,
    projection,
    checkpoint: ctx?.checkpoint ?? null,
    snapshot: ctx?.snapshot ?? null,
    messages: ctx?.messages ?? null,
    historyCursor: ctx?.historyCursor ?? null,
    promptFingerprints: ctx?.promptFingerprints ?? null,
    lineId: ctx?.lineId ?? null,
    resumeInfo,
    request: recovery.request ?? null,
  };
  try {
    const result = await (await import('./run-coordinator.mjs')).runCoordinator({
      member: memberObj, memberDir, sessionId,
      text: recovery.request?.text ?? '',
      mode: recovery.request?.mode === 'research_plan' ? 'research_plan' : (options.mode ?? ''),
      researchStage: recovery.request?.researchStage ?? options.researchStage,
      emit, signal, llm: modelConfig, runtime, resumeState, ...options,
      ...(owner ? { owner } : {}),
    });
    return { ...result, ok: true, resumed: true, outcome: 'completed', recovery };
  } catch (error) {
    return {
      ...recovery, ok: false, outcome: 'error', code: error?.code ?? 'RESUME_FAILED', error: String(error?.message ?? error), resumed: true,
    };
  }
}
