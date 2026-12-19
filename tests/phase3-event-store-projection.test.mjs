// Phase 3.1：Run Event Store（JSONL/序号/幂等/fsync/损坏分类）与纯函数 Run Projection。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  appendRunEvent, createRunEventStore, inspectRunEventLog, readRunEventLog,
  repairRunEventLogTail, runEventLogFile, listRunLogFiles,
} from '../kernel/runtime/event-store.mjs';
import {
  emptyRunProjection, applyRunEvent, buildRunProjection, saveRunProjection,
  inspectRunProjectionFile, readOrRebuildRunProjection, projectionFile, projectionSummary,
} from '../kernel/runtime/run-projection.mjs';
import {
  createRun, transitionRun, createStep, transitionStep, createAction, transitionAction,
  createObservation, createCheckpoint, newRunId, newStepId, newActionId, newObservationId,
  newCheckpointId, newEventId,
} from '../kernel/domain/index.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); });
async function tempHome() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-phase3-event-'));
  dirs.push(dir);
  return dir;
}
const MEMBER = 'm-phase3';
const SESSION = 's-phase3-event';
const T = (n) => `2026-12-19T09:00:${String(n).padStart(2, '0')}.000Z`;

function makeRun(runId = newRunId()) {
  const created = createRun({ runId, memberId: MEMBER, sessionId: SESSION, turnId: 'turn-p3-1', status: 'created', createdAt: T(1) });
  return transitionRun(created, 'running', { at: T(2) });
}
function eventInput(type, payload, extra = {}) {
  return { type, payload, occurredAt: extra.occurredAt ?? T(1), ...extra };
}
function baseFixture() {
  const runId = newRunId();
  const run0 = createRun({ runId, memberId: MEMBER, sessionId: SESSION, turnId: 'turn-p3-1', status: 'created', createdAt: T(1) });
  const run1 = transitionRun(run0, 'running', { at: T(2) });
  return { runId, run0, run1 };
}

test('Event Store 正常追加、严格序号、eventId 幂等/冲突与回放', async () => {
  const home = await tempHome();
  const { runId, run0 } = baseFixture();
  const store = createRunEventStore({ memberDir: home, memberId: MEMBER, sessionId: SESSION, runId });
  const e1Input = eventInput('run/created', { run: run0 }, { eventId: newEventId() });
  const r1 = await store.append(e1Input);
  assert.equal(r1.ok, true);
  assert.equal(r1.duplicate, false);
  assert.equal(r1.sequence, 1);
  assert.equal(r1.event.eventId, e1Input.eventId);
  assert.equal(r1.event.schemaVersion, 1);
  assert.equal(r1.event.runId, runId);
  assert.equal(r1.event.memberId, MEMBER);
  const again = await store.append(e1Input);
  assert.equal(again.duplicate, true);
  assert.equal(again.sequence, 1);
  assert.deepEqual(again.event, r1.event);
  await assert.rejects(() => store.append({ ...e1Input, payload: { run: { ...run0, status: 'created', metadata: { different: true } } } }), (e) => e.code === 'EVENT_ID_CONFLICT');
  await assert.rejects(() => store.append(eventInput('run/started', { run: { ...run0, status: 'running' } }, { sequence: 5 })), (e) => e.code === 'EVENT_SEQUENCE_OUT_OF_ORDER');
  const run1 = transitionRun(run0, 'running', { at: T(2) });
  const r2 = await store.append(eventInput('run/started', { run: run1 }, { occurredAt: T(2) }));
  assert.equal(r2.sequence, 2);
  const log = inspectRunEventLog({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(log.ok, true);
  assert.deepEqual(log.events.map((e) => e.sequence), [1, 2]);
  assert.equal(readRunEventLog({ memberDir: home, sessionId: SESSION, runId }).length, 2);
  assert.equal(fs.readFileSync(runEventLogFile(home, SESSION, runId), 'utf8').trim().split('\n').length, 2);
  assert.equal(listRunLogFiles(home).length, 1);
  // 并发追加（不同 eventId）由文件锁串行，序号不重复、不跳号
  const concurrent = await Promise.all([1, 2, 3].map(() => store.append({ type: 'recovery/applied', payload: { recovery: { kind: 'concurrent_probe' } }, occurredAt: T(3) })));
  assert.deepEqual(concurrent.map((r) => r.sequence).sort((a, b) => a - b), [3, 4, 5]);
  assert.equal(inspectRunEventLog({ memberDir: home, sessionId: SESSION, runId }).events.length, 5);
});

test('Event Store：缺失返回空、尾部不完整显式备份修复、中间损坏拒绝且不跳过', async () => {
  const home = await tempHome();
  const { runId, run0, run1 } = baseFixture();
  const missing = inspectRunEventLog({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(missing.ok, true);
  assert.equal(missing.exists, false);
  assert.deepEqual(readRunEventLog({ memberDir: home, sessionId: SESSION, runId }), []);
  await appendRunEvent({ memberDir: home, memberId: MEMBER, sessionId: SESSION, runId, event: eventInput('run/created', { run: run0 }) });
  await appendRunEvent({ memberDir: home, memberId: MEMBER, sessionId: SESSION, runId, event: eventInput('run/started', { run: run1 }, { occurredAt: T(2) }) });
  const file = runEventLogFile(home, SESSION, runId);
  // 尾部半行（真实崩溃残留）
  fs.appendFileSync(file, '{"type":"run/progress","schemaVersion":1', 'utf8');
  const tail = inspectRunEventLog({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(tail.ok, false);
  assert.equal(tail.code, 'EVENT_LOG_CORRUPT_TAIL');
  assert.equal(tail.tailCorrupt, true);
  assert.equal(tail.events.length, 2);
  await assert.rejects(() => appendRunEvent({ memberDir: home, memberId: MEMBER, sessionId: SESSION, runId, event: { type: 'recovery/applied', payload: {} } }), (e) => e.code === 'EVENT_LOG_CORRUPT_TAIL');
  const repaired = repairRunEventLogTail({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(repaired.repaired, true);
  assert.equal(repaired.droppedBytes > 0, true);
  assert.equal(fs.existsSync(repaired.backupFile), true);
  assert.equal(inspectRunEventLog({ memberDir: home, sessionId: SESSION, runId }).ok, true);
  // 修复后可继续追加
  await appendRunEvent({ memberDir: home, memberId: MEMBER, sessionId: SESSION, runId, event: { type: 'recovery/applied', payload: { recovery: { kind: 'tail_repaired' } } } });
  // 中间损坏：第二行写坏但保留第三行 → 中间损坏，绝不跳过/修复
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  lines[1] = '{"broken-middle":';
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  const mid = inspectRunEventLog({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(mid.ok, false);
  assert.equal(mid.code, 'EVENT_LOG_CORRUPT');
  assert.equal(mid.middleCorrupt, true);
  assert.throws(() => readRunEventLog({ memberDir: home, sessionId: SESSION, runId }), (e) => e.code === 'EVENT_LOG_CORRUPT');
  assert.throws(() => repairRunEventLogTail({ memberDir: home, sessionId: SESSION, runId }), (e) => e.code === 'EVENT_LOG_CORRUPT');
});

test('Event Store：未知 schemaVersion 明确拒绝；重复序号/重复 eventId 拒绝；写入 fsync 失败不报成功', async () => {
  const home = await tempHome();
  const { runId, run0 } = baseFixture();
  const file = runEventLogFile(home, SESSION, runId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const good = await appendRunEvent({ memberDir: home, memberId: MEMBER, sessionId: SESSION, runId, event: eventInput('run/created', { run: run0 }) });
  assert.equal(good.sequence, 1);
  const original = fs.readFileSync(file, 'utf8');
  const unknown = JSON.parse(original.trim());
  unknown.schemaVersion = 2;
  unknown.sequence = 2;
  unknown.eventId = newEventId();
  fs.writeFileSync(file, `${original}${JSON.stringify(unknown)}\n`, 'utf8');
  const report = inspectRunEventLog({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(report.ok, false);
  assert.equal(report.code, 'DOMAIN_EVENT_UNSUPPORTED_SCHEMA_VERSION');
  assert.throws(() => readRunEventLog({ memberDir: home, sessionId: SESSION, runId }), (e) => e.code === 'DOMAIN_EVENT_UNSUPPORTED_SCHEMA_VERSION');
  // 重复 eventId 行
  fs.writeFileSync(file, `${original}${original}`, 'utf8');
  assert.equal(inspectRunEventLog({ memberDir: home, sessionId: SESSION, runId }).code, 'EVENT_SEQUENCE_DUPLICATE');
  // 恢复干净文件并测试 fsync 失败：append 拒绝且不能返回成功
  fs.writeFileSync(file, original, 'utf8');
  const badIo = { ...fs, fsyncSync() { throw new Error('injected fsync failure'); } };
  await assert.rejects(() => appendRunEvent({ memberDir: home, memberId: MEMBER, sessionId: SESSION, runId, event: { type: 'recovery/applied', payload: { recovery: { kind: 'should_fail' } } }, io: badIo }), (e) => e.code === 'EVENT_LOG_WRITE_FAILED' || /fsync/.test(String(e.message)));
});

test('Projection：Run/Step/Action/Observation/Checkpoint 重建、outcome_unknown 待核实、非法转换拒绝', () => {
  const runId = newRunId();
  const run0 = createRun({ runId, memberId: MEMBER, sessionId: SESSION, turnId: 'turn-p3-1', status: 'created', createdAt: T(1) });
  const run1 = transitionRun(run0, 'running', { at: T(2) });
  const step0 = createStep({ stepId: newStepId(), runId, sequence: 1, kind: 'model_generation', status: 'pending' }, { now: T(3) });
  const step1 = transitionStep(step0, 'running', { at: T(3) });
  const step2 = transitionStep(step1, 'completed', { at: T(4) });
  const actionStep0 = createStep({ stepId: newStepId(), runId, sequence: 2, kind: 'action_execution', status: 'pending' }, { now: T(4) });
  const actionStep1 = transitionStep(actionStep0, 'running', { at: T(4) });
  const action0 = createAction({ actionId: newActionId(), runId, stepId: actionStep0.stepId, name: 'write', providerCallId: 'call_p3', status: 'proposed', createdAt: T(4) });
  const actionDispatching = transitionAction(transitionAction(action0, 'authorized', { at: T(5) }), 'dispatching', { at: T(5) });
  const actionDispatched = transitionAction(actionDispatching, 'dispatched', { at: T(5) });
  const actionUnknown = transitionAction(actionDispatched, 'outcome_unknown', { at: T(6) });
  const observation = createObservation({ observationId: newObservationId(), runId, actionId: action0.actionId, stepId: actionStep0.stepId, kind: 'unknown_outcome', payload: { outcome: 'unknown', text: '结果未知' }, createdAt: T(6) });
  const checkpoint = createCheckpoint({ checkpointId: newCheckpointId(), runId, sequence: 1, snapshotVersion: 1, eventSequence: 6, storageRef: 'checkpoints/x.json', createdAt: T(6) });
  const events = [
    { eventId: newEventId(), schemaVersion: 1, sequence: 1, occurredAt: T(1), type: 'run/created', memberId: MEMBER, sessionId: SESSION, runId, turnId: 'turn-p3-1', payload: { run: run0 } },
    { eventId: newEventId(), schemaVersion: 1, sequence: 2, occurredAt: T(2), type: 'run/started', memberId: MEMBER, sessionId: SESSION, runId, turnId: 'turn-p3-1', payload: { run: run1 } },
    { eventId: newEventId(), schemaVersion: 1, sequence: 3, occurredAt: T(3), type: 'step/created', memberId: MEMBER, sessionId: SESSION, runId, turnId: 'turn-p3-1', stepId: step0.stepId, payload: { step: step0 } },
    { eventId: newEventId(), schemaVersion: 1, sequence: 4, occurredAt: T(3), type: 'step/started', memberId: MEMBER, sessionId: SESSION, runId, turnId: 'turn-p3-1', stepId: step0.stepId, payload: { step: step1 } },
    { eventId: newEventId(), schemaVersion: 1, sequence: 5, occurredAt: T(4), type: 'step/completed', memberId: MEMBER, sessionId: SESSION, runId, turnId: 'turn-p3-1', stepId: step0.stepId, payload: { step: step2 } },
    { eventId: newEventId(), schemaVersion: 1, sequence: 6, occurredAt: T(4), type: 'step/created', memberId: MEMBER, sessionId: SESSION, runId, stepId: actionStep0.stepId, payload: { step: actionStep0 } },
    { eventId: newEventId(), schemaVersion: 1, sequence: 7, occurredAt: T(4), type: 'action/proposed', memberId: MEMBER, sessionId: SESSION, runId, stepId: actionStep0.stepId, actionId: action0.actionId, providerCallId: 'call_p3', payload: { action: action0 } },
    { eventId: newEventId(), schemaVersion: 1, sequence: 8, occurredAt: T(4), type: 'step/started', memberId: MEMBER, sessionId: SESSION, runId, stepId: actionStep0.stepId, payload: { step: actionStep1 } },
    { eventId: newEventId(), schemaVersion: 1, sequence: 9, occurredAt: T(5), type: 'action/dispatch_started', memberId: MEMBER, sessionId: SESSION, runId, stepId: actionStep0.stepId, actionId: action0.actionId, payload: { action: actionDispatching } },
    { eventId: newEventId(), schemaVersion: 1, sequence: 10, occurredAt: T(5), type: 'action/dispatched', memberId: MEMBER, sessionId: SESSION, runId, stepId: actionStep0.stepId, actionId: action0.actionId, payload: { action: actionDispatched } },
    { eventId: newEventId(), schemaVersion: 1, sequence: 11, occurredAt: T(6), type: 'action/outcome_unknown', memberId: MEMBER, sessionId: SESSION, runId, stepId: actionStep0.stepId, actionId: action0.actionId, payload: { action: actionUnknown } },
    { eventId: newEventId(), schemaVersion: 1, sequence: 12, occurredAt: T(6), type: 'observation/recorded', memberId: MEMBER, sessionId: SESSION, runId, stepId: actionStep0.stepId, actionId: action0.actionId, observationId: observation.observationId, payload: { observation } },
    { eventId: newEventId(), schemaVersion: 1, sequence: 13, occurredAt: T(6), type: 'checkpoint/created', memberId: MEMBER, sessionId: SESSION, runId, payload: { checkpoint } },
  ];
  const projection = buildRunProjection(events);
  assert.equal(projection.runId, runId);
  assert.equal(projection.status, 'running');
  assert.equal(projection.steps[step0.stepId].status, 'completed');
  assert.equal(projection.steps[actionStep0.stepId].status, 'running'); // 动作步骤已派发尚未收尾
  assert.equal(projection.actions[action0.actionId].status, 'outcome_unknown');
  assert.equal(projection.pendingReconciliation.length, 1);
  assert.equal(projection.pendingReconciliation[0].actionId, action0.actionId);
  assert.equal(projection.observations[observation.observationId].kind, 'unknown_outcome');
  assert.equal(projection.lastEventSequence, 13);
  assert.equal(projection.activeStepId, actionStep0.stepId);
  assert.equal(projection.lastCheckpoint.checkpointId, checkpoint.checkpointId);
  assert.equal(projectionSummary(projection).pendingReconciliation.length, 1);
  // 从 Checkpoint 事件序号之后重放：从 base 投影 + 后续事件重建结果一致
  const baseProjection = buildRunProjection(events.slice(0, 6));
  const replayed = buildRunProjection(events.slice(6), { base: baseProjection });
  assert.equal(replayed.actions[action0.actionId].status, 'outcome_unknown');
  assert.equal(replayed.lastEventSequence, 13);
  // 纯函数不修改输入
  const before = JSON.stringify(baseProjection);
  buildRunProjection(events.slice(6), { base: baseProjection });
  assert.equal(JSON.stringify(baseProjection), before);
  // 非法：outcome_unknown 回到 dispatched
  const badAction = { ...actionDispatched, status: 'dispatched' };
  assert.throws(() => applyRunEvent(replayed, { ...events[9], eventId: newEventId(), sequence: 14, payload: { action: badAction } }), (e) => e.code === 'RUN_PROJECTION_DUPLICATE_STATE' || e.code === 'RUN_PROJECTION_ILLEGAL_TRANSITION' || e.code === 'RUN_PROJECTION_ACTION_MISSING');
  // 非法 Run 转换：completed 后 failed
  const runCompleted = transitionRun(replayed.run, 'completed', { at: T(7) });
  const completedProjection = applyRunEvent(replayed, { ...events[1], eventId: newEventId(), sequence: 14, occurredAt: T(7), type: 'run/completed', payload: { run: runCompleted } });
  assert.equal(completedProjection.status, 'completed');
  assert.throws(() => applyRunEvent(completedProjection, { ...events[1], eventId: newEventId(), sequence: 15, occurredAt: T(8), type: 'run/failed', payload: { run: { ...runCompleted, status: 'failed', error: 'x', finishedAt: T(8) } } }), (e) => e.code === 'RUN_PROJECTION_ILLEGAL_TRANSITION');
});

test('Projection 文件：原子写/读取；projection 损坏后从事件日志重建；rename 失败不动旧文件', async () => {
  const home = await tempHome();
  const { runId, run0, run1 } = baseFixture();
  await appendRunEvent({ memberDir: home, memberId: MEMBER, sessionId: SESSION, runId, event: eventInput('run/created', { run: run0 }) });
  await appendRunEvent({ memberDir: home, memberId: MEMBER, sessionId: SESSION, runId, event: eventInput('run/started', { run: run1 }, { occurredAt: T(2) }) });
  const first = readOrRebuildRunProjection({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(first.rebuilt, true);
  assert.equal(first.written, true);
  assert.equal(first.projection.status, 'running');
  const file = projectionFile(home, SESSION, runId);
  const goodText = fs.readFileSync(file, 'utf8');
  const cached = readOrRebuildRunProjection({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(cached.rebuilt, false);
  // 损坏 projection.json
  fs.writeFileSync(file, '{"corrupt":', 'utf8');
  assert.equal(inspectRunProjectionFile({ memberDir: home, sessionId: SESSION, runId }).code, 'CORRUPT');
  const rebuilt = readOrRebuildRunProjection({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(rebuilt.rebuilt, true);
  assert.equal(rebuilt.projection.status, 'running');
  assert.equal(rebuilt.projection.lastEventSequence, 2);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).projection.status, 'running');
  // rename 失败：原 projection 不动，临时文件清理，错误明确
  fs.writeFileSync(file, goodText, 'utf8');
  const before = fs.readFileSync(file, 'utf8');
  const badIo = { ...fs, renameSync() { throw new Error('rename denied'); } };
  const projection = buildRunProjection(readRunEventLog({ memberDir: home, sessionId: SESSION, runId }));
  assert.throws(() => saveRunProjection({ memberDir: home, sessionId: SESSION, runId, projection, io: badIo }), (e) => e.code === 'RUN_PROJECTION_WRITE_FAILED');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.readdirSync(path.dirname(file)).some((name) => name.endsWith('.tmp')), false);
  // 事件日志中间损坏时重建抛错，不把 projection 当空写入
  const logFile = runEventLogFile(home, SESSION, runId);
  fs.writeFileSync(logFile, '{"bad-middle":\n{}\n', 'utf8');
  assert.throws(() => readOrRebuildRunProjection({ memberDir: home, sessionId: SESSION, runId }), (e) => e.code === 'EVENT_LOG_CORRUPT' || e.code === 'EVENT_LOG_CORRUPT_TAIL');
});
