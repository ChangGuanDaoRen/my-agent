// Phase 3.4 单元：recoverRun 对 Tool Journal 各状态（prepared/result_received/result_persisted/dispatched）
// 的幂等协调、Session History 去重、未知副作用阻断与事件补写。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createRun, transitionRun, createStep, transitionStep, createAction, transitionAction, newRunId, newStepId, newActionId,
} from '../kernel/domain/index.mjs';
import { createRunPersistence } from '../kernel/runtime/run-persistence.mjs';
import { createToolJournal, listToolJournals, readToolJournalReport } from '../kernel/tool-journal.mjs';
import { recoverRun, recoverAllRuns, scanNonTerminalRuns } from '../kernel/runtime/run-recovery.mjs';
import { readOrRebuildRunProjection } from '../kernel/runtime/run-projection.mjs';
import { appendHistoryLocked, loadHistory } from '../kernel/session.mjs';
import { inspectRunEventLog, runEventLogFile } from '../kernel/runtime/event-store.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); });
async function tempHome() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-phase3-rec-'));
  dirs.push(dir);
  return dir;
}
const MEMBER = 'm-rec';
const SESSION = 's-rec';
const T = (n) => `2026-12-19T11:00:${String(n).padStart(2, '0')}.000Z`;

async function seedRun({ home, journalState = 'result_received', resultMessage = '工具结果文本', withObservation = true, historyPreWrite = false, actionState = null } = {}) {
  const runId = newRunId();
  const run0 = createRun({ runId, memberId: MEMBER, sessionId: SESSION, turnId: 'turn-rec-1', status: 'created', createdAt: T(1) });
  const persistence = createRunPersistence({ memberDir: home, memberId: MEMBER, sessionId: SESSION, runId, turnId: 'turn-rec-1' });
  await persistence.append('run/created', { run: run0, request: { text: '恢复测试', mode: 'normal', researchStage: null } }, { turnId: 'turn-rec-1' });
  const run1 = transitionRun(run0, 'running', { at: T(2) });
  await persistence.recordRun(run1, 'run/started');
  const modelStep0 = createStep({ stepId: newStepId(), runId, sequence: 1, kind: 'model_generation', status: 'pending' }, { now: T(2) });
  const modelStep1 = transitionStep(modelStep0, 'running', { at: T(2) });
  const modelStep2 = transitionStep(modelStep1, 'completed', { at: T(3) });
  await persistence.recordStep(modelStep0, 'step/created');
  await persistence.recordStep(modelStep1, 'step/started');
  await persistence.recordStep(modelStep2, 'step/completed');
  await persistence.recordGeneration(modelStep2, { model: 'fake', provider: null, finishReason: 'tool_calls', usage: null, textChars: 0, hasToolCalls: true });
  const actionStep0 = createStep({ stepId: newStepId(), runId, sequence: 2, kind: 'action_execution', status: 'pending' }, { now: T(3) });
  await persistence.recordStep(actionStep0, 'step/created');
  const providerCallId = 'call_rec_1';
  let action = createAction({ actionId: newActionId(), runId, stepId: actionStep0.stepId, name: 'read', providerCallId, input: {}, status: 'proposed', createdAt: T(3), metadata: { modelStepId: modelStep2.stepId } });
  await persistence.recordAction(action, 'action/proposed');
  let actionStep = actionStep0;
  if (['result_received', 'result_persisted', 'dispatched', 'dispatching', 'cancel_requested', 'outcome_unknown'].includes(journalState) || actionState === 'dispatched') {
    action = transitionAction(action, 'authorized', { at: T(4) });
    action = transitionAction(action, 'dispatching', { at: T(4) });
    await persistence.recordAction(action, 'action/dispatch_started');
    actionStep = transitionStep(actionStep, 'running', { at: T(4) });
    await persistence.recordStep(actionStep, 'step/started');
    action = transitionAction(action, 'dispatched', { at: T(4) });
    await persistence.recordAction(action, 'action/dispatched');
    if (['cancel_requested', 'outcome_unknown'].includes(journalState)) {
      action = transitionAction(action, 'outcome_unknown', { at: T(5) });
      await persistence.recordAction(action, 'action/outcome_unknown');
    }
  }
  const journal = createToolJournal({ memberDir: home, memberId: MEMBER, sessionId: SESSION, turnId: 'turn-rec-1' });
  const entry = {
    turnId: 'turn-rec-1', runId, stepId: actionStep.stepId, callId: providerCallId, providerCallId,
    actionId: action.actionId, tool: 'read', state: journalState, status: journalState === 'result_received' || journalState === 'result_persisted' ? 'completed' : 'error',
    actionState: action.status,
  };
  if (['result_received', 'result_persisted'].includes(journalState)) {
    entry.resultMessage = { role: 'tool', content: resultMessage };
    entry.resultDigest = 'deadbeef';
    if (journalState === 'result_received') entry.observation = withObservation ? undefined : undefined;
  }
  journal.setCall(providerCallId, entry);
  journal.finish('failed');
  if (historyPreWrite) {
    await appendHistoryLocked(home, SESSION, [
      { role: 'user', content: '恢复测试' },
      { role: 'tool', tool_call_id: providerCallId, content: resultMessage },
    ]);
  } else {
    await appendHistoryLocked(home, SESSION, [{ role: 'user', content: '恢复测试' }]);
  }
  return { runId, actionId: action.actionId, actionStepId: actionStep.stepId, providerCallId, stepId: actionStep.stepId };
}

test('recovery result_received：补历史一次、升 result_persisted、补 Observation/Action 事件、Run interrupted；二次恢复不重复', async () => {
  const home = await tempHome();
  const seeded = await seedRun({ home, journalState: 'result_received', resultMessage: '外部读取结果完整内容' });
  const rec = await recoverRun({ memberDir: home, sessionId: SESSION, runId: seeded.runId });
  assert.equal(rec.ok, true);
  assert.equal(rec.outcome, 'resumable');
  assert.equal(rec.status, 'interrupted');
  assert.equal(rec.projection.actions[seeded.actionId].status, 'succeeded');
  const obs = Object.values(rec.projection.observations)[0];
  assert.ok(obs);
  assert.equal(obs.kind, 'action_result');
  assert.equal(obs.payload.text, '外部读取结果完整内容');
  assert.equal(obs.payload.historyPersisted, true);
  assert.equal(rec.projection.steps[seeded.actionStepId].status, 'completed');
  const history = loadHistory(home, SESSION).filter((m) => m.role === 'tool' && m.tool_call_id === 'call_rec_1');
  assert.equal(history.length, 1);
  assert.equal(history[0].content, '外部读取结果完整内容');
  const journal = readToolJournalReport(home, SESSION, 'turn-rec-1').data.calls.call_rec_1;
  assert.equal(journal.state, 'result_persisted');
  assert.equal(journal.historyPersisted, true);
  assert.equal(journal.actionState, 'succeeded');
  const log = inspectRunEventLog({ memberDir: home, sessionId: SESSION, runId: seeded.runId });
  assert.equal(log.ok, true);
  assert.equal(log.events.some((e) => e.type === 'observation/recorded'), true);
  assert.equal(log.events.some((e) => e.type === 'action/result_persisted'), true);
  assert.equal(log.events.some((e) => e.type === 'run/interrupted'), true);
  assert.equal(log.events.some((e) => e.type === 'recovery/applied'), true);
  // 二次恢复：幂等，无重复历史/事件；已是 interrupted 仍可 resumable（或已处理）
  const before = loadHistory(home, SESSION).length;
  const again = await recoverRun({ memberDir: home, sessionId: SESSION, runId: seeded.runId });
  assert.equal(again.ok, true);
  assert.equal(again.outcome, 'resumable');
  assert.equal(loadHistory(home, SESSION).length, before);
  assert.equal(listToolJournals(home, SESSION)[0].data.calls.call_rec_1.state, 'result_persisted');
  const all = await recoverAllRuns({ memberDir: home });
  assert.equal(all.length, 1);
  assert.equal(all[0].runId, seeded.runId);
});

test('recovery result_persisted + 历史已存在：不重派发/不重复追加；历史缺失时补写一次', async () => {
  const home = await tempHome();
  const seeded = await seedRun({ home, journalState: 'result_persisted', resultMessage: '已持久结果', historyPreWrite: true });
  const rec = await recoverRun({ memberDir: home, sessionId: SESSION, runId: seeded.runId });
  assert.equal(rec.ok, true);
  assert.equal(rec.outcome, 'resumable');
  assert.equal(rec.projection.actions[seeded.actionId].status, 'succeeded');
  assert.equal(loadHistory(home, SESSION).filter((m) => m.role === 'tool' && m.tool_call_id === 'call_rec_1').length, 1, '历史已有结果不重复');
  // 另一个 Run：result_persisted 但历史缺失 → 补写一次
  const home2 = await tempHome();
  const seeded2 = await seedRun({ home: home2, journalState: 'result_persisted', resultMessage: '需要补写的结果' });
  const rec2 = await recoverRun({ memberDir: home2, sessionId: SESSION, runId: seeded2.runId });
  assert.equal(rec2.ok, true);
  assert.equal(rec2.outcome, 'resumable');
  const rows = loadHistory(home2, SESSION).filter((m) => m.role === 'tool' && m.tool_call_id === 'call_rec_1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].content, '需要补写的结果');
  const journal = readToolJournalReport(home2, SESSION, 'turn-rec-1').data.calls.call_rec_1;
  assert.equal(journal.state, 'result_persisted');
});

test('recovery prepared：安全关闭为 not_dispatched，保留原 Action/providerCallId，补历史/Observation，不自动派发', async () => {
  const home = await tempHome();
  const seeded = await seedRun({ home, journalState: 'prepared', actionState: 'proposed' });
  const logBefore = inspectRunEventLog({ memberDir: home, sessionId: SESSION, runId: seeded.runId });
  const rec = await recoverRun({ memberDir: home, sessionId: SESSION, runId: seeded.runId });
  assert.equal(rec.ok, true);
  assert.equal(rec.outcome, 'resumable');
  assert.equal(rec.status, 'interrupted');
  assert.equal(rec.projections?.actions, undefined);
  assert.equal(rec.projection.actions[seeded.actionId].status, 'not_dispatched');
  assert.equal(rec.projection.actions[seeded.actionId].providerCallId, 'call_rec_1');
  const obs = Object.values(rec.projection.observations)[0];
  assert.equal(obs.kind, 'execution_error');
  assert.equal(obs.payload.dispatched, false);
  assert.equal(rec.projection.steps[seeded.actionStepId].status, 'skipped');
  const journal = readToolJournalReport(home, SESSION, 'turn-rec-1').data.calls.call_rec_1;
  assert.equal(journal.state, 'not_dispatched');
  assert.equal(journal.actionId, seeded.actionId, '原 Action ID 保留');
  assert.equal(journal.providerCallId, 'call_rec_1');
  const history = loadHistory(home, SESSION).filter((m) => m.role === 'tool' && m.tool_call_id === 'call_rec_1');
  assert.equal(history.length, 1);
  assert.match(String(history[0].content), /未派发|不自动重派发/);
  const logAfter = inspectRunEventLog({ memberDir: home, sessionId: SESSION, runId: seeded.runId });
  assert.equal(logAfter.events.filter((e) => e.type === 'action/dispatched').length, 0, 'prepared 不得补成已派发');
  assert.ok(logAfter.events.length > logBefore.events.length);
  // 再恢复一次不重复历史
  const before = loadHistory(home, SESSION).length;
  await recoverRun({ memberDir: home, sessionId: SESSION, runId: seeded.runId });
  assert.equal(loadHistory(home, SESSION).length, before);
});

test('recovery dispatched 未知结果：Action outcome_unknown、Run waiting outcome_reconciliation、不写假结果、resume 阻断', async () => {
  const home = await tempHome();
  const seeded = await seedRun({ home, journalState: 'dispatched', actionState: 'dispatched' });
  const historyBefore = loadHistory(home, SESSION).filter((m) => m.role === 'tool').length;
  const rec = await recoverRun({ memberDir: home, sessionId: SESSION, runId: seeded.runId });
  assert.equal(rec.ok, true);
  assert.equal(rec.outcome, 'blocked');
  assert.equal(rec.reason, 'outcome_reconciliation');
  assert.equal(rec.status, 'waiting');
  assert.equal(rec.projection.waitingReason, 'outcome_reconciliation');
  assert.equal(rec.projection.actions[seeded.actionId].status, 'outcome_unknown');
  const obs = Object.values(rec.projection.observations)[0];
  assert.equal(obs.kind, 'unknown_outcome');
  assert.equal(obs.payload.outcome, 'unknown');
  assert.equal(loadHistory(home, SESSION).filter((m) => m.role === 'tool').length, historyBefore, '未知结果不能伪造工具结果历史');
  const journal = readToolJournalReport(home, SESSION, 'turn-rec-1').data.calls.call_rec_1;
  assert.equal(journal.state, 'dispatched', '保留原始不安全状态证据');
  assert.equal(journal.priorState, 'dispatched');
  assert.equal(journal.actionState, 'outcome_unknown');
  const log = inspectRunEventLog({ memberDir: home, sessionId: SESSION, runId: seeded.runId });
  assert.equal(log.events.at(-1).type, 'recovery/applied');
  assert.equal(log.events.some((e) => e.type === 'run/waiting'), true);
  assert.equal(log.events.some((e) => e.type === 'action/outcome_unknown'), true);
  const scans = scanNonTerminalRuns({ memberDir: home });
  assert.equal(scans.length, 1);
  assert.equal(scans[0].status, 'waiting');
  // recoverRun 再次运行仍阻断，不产生历史/不重派发
  const again = await recoverRun({ memberDir: home, sessionId: SESSION, runId: seeded.runId });
  assert.equal(again.outcome, 'blocked');
  assert.equal(loadHistory(home, SESSION).filter((m) => m.role === 'tool').length, historyBefore);
});

test('recovery 尾部不完整：显式备份截断并记录 recovery 事件；中间损坏 blocked 不改文件', async () => {
  const home = await tempHome();
  const seeded = await seedRun({ home, journalState: 'result_persisted', resultMessage: '尾部修复结果', historyPreWrite: true });
  const file = runEventLogFile(home, SESSION, seeded.runId);
  fs.appendFileSync(file, '{"type":"run/partial","schemaVersion":1', 'utf8');
  const beforeSize = fs.statSync(file).size;
  const rec = await recoverRun({ memberDir: home, sessionId: SESSION, runId: seeded.runId });
  assert.equal(rec.ok, true);
  assert.equal(rec.tailRepair.repaired, true);
  assert.equal(fs.existsSync(rec.tailRepair.backupFile), true);
  assert.equal(fs.readFileSync(file, 'utf8').includes('run/partial'), false);
  assert.equal(fs.readFileSync(rec.tailRepair.backupFile, 'utf8').includes('run/partial'), true);
  assert.ok(beforeSize > 0);
  const log = inspectRunEventLog({ memberDir: home, sessionId: SESSION, runId: seeded.runId });
  assert.equal(log.ok, true);
  assert.equal(log.events.some((e) => e.type === 'recovery/applied' && e.payload?.recovery?.kind === 'incomplete_event_tail_repaired'), true);
  // 中间损坏：拒绝且不截断/修改
  const home2 = await tempHome();
  const seeded2 = await seedRun({ home: home2, journalState: 'result_persisted', resultMessage: 'x', historyPreWrite: true });
  const file2 = runEventLogFile(home2, SESSION, seeded2.runId);
  const lines = fs.readFileSync(file2, 'utf8').trimEnd().split('\n');
  lines[1] = '{"middle-corrupt":';
  const corruptText = `${lines.join('\n')}\n`;
  fs.writeFileSync(file2, corruptText, 'utf8');
  const blocked = await recoverRun({ memberDir: home2, sessionId: SESSION, runId: seeded2.runId });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.outcome, 'blocked');
  assert.equal(blocked.code, 'EVENT_LOG_CORRUPT');
  assert.equal(fs.readFileSync(file2, 'utf8'), corruptText);
});
