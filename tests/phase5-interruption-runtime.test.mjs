// Phase 5.1：通用 Interruption 持久等待生命周期（真实文件系统/Run Event Log）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRun, transitionRun } from '../kernel/domain/index.mjs';
import { createRunPersistence as makePersistence } from '../kernel/runtime/run-persistence.mjs';
import {
  createInterruptionWait, resolveInterruptionWait, cancelInterruptionWait,
  getInterruption, listInterruptionsForRun, scanPendingInterruptions,
} from '../kernel/runtime/interruption-runtime.mjs';
import { interruptionFile, readInterruptionFile } from '../kernel/runtime/interruption-store.mjs';
import { loadRunState } from '../kernel/runtime/run-state.mjs';
import { inspectRunEventLog } from '../kernel/runtime/event-store.mjs';
import { createCheckpointForRun, loadLatestCheckpoint } from '../kernel/runtime/checkpoint-store.mjs';

const MEMBER = 'm-p5-interrupt';
const SESSION = 's-p5-interrupt';
const dirs = [];
after(async () => { for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); });

async function seedRunningRun(sessionId = SESSION, runId = null) {
  const memberDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-p5-int-'));
  dirs.push(memberDir);
  const createdAt = '2026-12-20T02:00:00.000Z';
  let run = createRun({ memberId: MEMBER, sessionId, turnId: 'turn-p5-int', kind: 'primary' }, { now: createdAt });
  if (runId) {
    run = createRun({ memberId: MEMBER, sessionId, turnId: 'turn-p5-int', runId }, { now: createdAt });
  }
  const persistence = makePersistence({ memberDir, memberId: MEMBER, sessionId, runId: run.runId, turnId: run.turnId });
  await persistence.append('run/created', { run, request: { text: '等待测试', mode: 'normal' } }, { eventId: 'evt-p5-created' });
  const running = transitionRun(run, 'running', { at: '2026-12-20T02:00:01.000Z' });
  await persistence.recordRun(running, 'run/started');
  return { memberDir, sessionId, runId: run.runId, running };
}

test('Interruption 持久化：文件先写、事件重放、Step waiting、Run waiting、Checkpoint 引用、幂等创建', async () => {
  const { memberDir, sessionId, runId } = await seedRunningRun();
  const result = await createInterruptionWait({
    memberDir, sessionId, runId, kind: 'user_input', reason: '等待用户选择目录',
    payload: { question: '用哪个目录？' }, requestedBy: 'model',
    expiresAt: '2026-12-21T02:00:00.000Z', now: '2026-12-20T02:00:02.000Z',
  });
  assert.equal(result.ok, true);
  assert.equal(result.duplicate, false);
  const interruption = result.interruption;
  assert.equal(interruption.status, 'pending');
  assert.equal(interruption.kind, 'user_input');
  assert.equal(interruption.stepId, result.step.stepId);
  assert.equal(result.step.status, 'waiting');
  assert.equal(result.step.kind, 'waiting');
  assert.equal(result.run.status, 'waiting');
  assert.equal(result.run.waitingReason, 'user_input');
  const file = interruptionFile(memberDir, sessionId, runId, interruption.interruptionId);
  assert.equal(fs.existsSync(file), true);
  assert.equal(readInterruptionFile({ memberDir, sessionId, runId, interruptionId: interruption.interruptionId }).interruption.reason, '等待用户选择目录');
  const log = inspectRunEventLog({ memberDir, sessionId, runId });
  assert.equal(log.ok, true);
  assert.deepEqual(log.events.map((e) => e.type), ['run/created', 'run/started', 'step/created', 'step/waiting', 'interruption/created', 'run/waiting']);
  const state = loadRunState({ memberDir, sessionId, runId });
  assert.equal(state.projection.pendingInterruptionId, interruption.interruptionId);
  assert.equal(state.projection.steps[result.step.stepId].status, 'waiting');
  // Checkpoint 保存等待对象引用
  const cp = await createCheckpointForRun({
    memberDir, sessionId, runId, persistence: state.persistence, reason: 'waiting',
    snapshotData: { lineId: 'main', messages: [{ role: 'user', content: '等待测试' }] },
  });
  assert.equal(cp.checkpoint.eventSequence, 6);
  const latest = loadLatestCheckpoint({ memberDir, sessionId, runId });
  assert.equal(latest.ok, true);
  assert.equal(latest.snapshot.interruptions.length, 1);
  assert.equal(latest.snapshot.interruptions[0].interruptionId, interruption.interruptionId);
  assert.equal(latest.snapshot.run.status, 'waiting');
  // 重复创建同内容幂等；内容不同/已有 pending 拒绝
  const again = await createInterruptionWait({ memberDir, sessionId, runId, kind: 'user_input', reason: '等待用户选择目录', payload: { question: '用哪个目录？' } });
  assert.equal(again.duplicate, true);
  assert.equal(again.interruption.interruptionId, interruption.interruptionId);
  await assert.rejects(() => createInterruptionWait({ memberDir, sessionId, runId, kind: 'approval', reason: '另一个等待' }), (e) => e.code === 'INTERRUPTION_ALREADY_PENDING');
  // 编号不能把已落盘事件重复构造
  assert.equal(inspectRunEventLog({ memberDir, sessionId, runId }).events.filter((e) => e.type === 'interruption/created').length, 1);
});

test('Interruption 解决幂等并终态不可复活；取消/已解决冲突；读取投影一致', async () => {
  const { memberDir, sessionId, runId } = await seedRunningRun();
  const { interruption } = await createInterruptionWait({ memberDir, sessionId, runId, kind: 'user_input', reason: '等输入' });
  const resolved = await resolveInterruptionWait({
    memberDir, sessionId, runId, interruptionId: interruption.interruptionId, resolution: { answer: 'A' }, source: 'user',
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.interruption.status, 'resolved');
  assert.deepEqual(resolved.interruption.resolution, { answer: 'A' });
  const same = await resolveInterruptionWait({
    memberDir, sessionId, runId, interruptionId: interruption.interruptionId, resolution: { answer: 'A' }, source: 'user',
  });
  assert.equal(same.duplicate, true);
  await assert.rejects(() => resolveInterruptionWait({
    memberDir, sessionId, runId, interruptionId: interruption.interruptionId, resolution: { answer: 'B' },
  }), (e) => e.code === 'INTERRUPTION_ALREADY_RESOLVED');
  await assert.rejects(() => cancelInterruptionWait({ memberDir, sessionId, runId, interruptionId: interruption.interruptionId }), (e) => e.code === 'INTERRUPTION_TERMINAL');
  const state = loadRunState({ memberDir, sessionId, runId });
  assert.equal(state.run.status, 'waiting');
  assert.equal(state.projection.pendingInterruptionId, null);
  assert.equal(state.projection.interruptions[interruption.interruptionId].status, 'resolved');
  const list = listInterruptionsForRun({ memberDir, sessionId, runId });
  assert.equal(list.interruptions.length, 1);
});

test('Interruption 取消：pending→cancelled 幂等；终态 Run 拒绝旧等待对象解决（不能复活）', async () => {
  const { memberDir, sessionId, runId } = await seedRunningRun();
  const { interruption } = await createInterruptionWait({ memberDir, sessionId, runId, kind: 'external_action', reason: '等外部任务' });
  const cancelled = await cancelInterruptionWait({ memberDir, sessionId, runId, interruptionId: interruption.interruptionId, reason: '用户取消' });
  assert.equal(cancelled.interruption.status, 'cancelled');
  const again = await cancelInterruptionWait({ memberDir, sessionId, runId, interruptionId: interruption.interruptionId });
  assert.equal(again.duplicate, true);
  await assert.rejects(() => resolveInterruptionWait({
    memberDir, sessionId, runId, interruptionId: interruption.interruptionId, resolution: { ok: true },
  }), (e) => e.code === 'INTERRUPTION_TERMINAL');

  const second = await seedRunningRun('s-p5-terminal');
  const wait = await createInterruptionWait({ memberDir: second.memberDir, sessionId: second.sessionId, runId: second.runId, kind: 'user_input', reason: '终态前等待' });
  const state = loadRunState({ memberDir: second.memberDir, sessionId: second.sessionId, runId: second.runId });
  const failed = transitionRun(state.run, 'failed', { at: '2026-12-20T02:00:09.000Z', error: 'simulated terminal' });
  await state.persistence.recordRun(failed, 'run/failed');
  await assert.rejects(() => resolveInterruptionWait({
    memberDir: second.memberDir, sessionId: second.sessionId, runId: second.runId,
    interruptionId: wait.interruption.interruptionId, resolution: { answer: 'late' },
  }), (e) => e.code === 'RUN_TERMINAL');
  const afterState = loadRunState({ memberDir: second.memberDir, sessionId: second.sessionId, runId: second.runId });
  assert.equal(afterState.run.status, 'failed');
  assert.equal(afterState.projection.interruptions[wait.interruption.interruptionId].status, 'pending');
});

test('outcome_reconciliation 不能自动解除；仅显式 verified 人工核实可解决', async () => {
  const { memberDir, sessionId, runId } = await seedRunningRun();
  const { interruption } = await createInterruptionWait({
    memberDir, sessionId, runId, kind: 'outcome_reconciliation', reason: '工具结果未知，等待人工核实', payload: { callId: 'call_x' },
  });
  await assert.rejects(() => resolveInterruptionWait({
    memberDir, sessionId, runId, interruptionId: interruption.interruptionId, resolution: { note: '普通恢复' }, source: 'bootstrap',
  }), (e) => e.code === 'OUTCOME_RECONCILIATION_REQUIRES_MANUAL_VERIFICATION');
  await assert.rejects(() => resolveInterruptionWait({
    memberDir, sessionId, runId, interruptionId: interruption.interruptionId, resolution: { verified: true }, source: 'bootstrap',
    allowOutcomeReconciliation: false,
  }), (e) => e.code === 'OUTCOME_RECONCILIATION_REQUIRES_MANUAL_VERIFICATION');
  const ok = await resolveInterruptionWait({
    memberDir, sessionId, runId, interruptionId: interruption.interruptionId,
    resolution: { verified: true, outcome: 'failed_confirmed', note: '已核对无副作用' }, source: 'manual_reconciliation',
    allowOutcomeReconciliation: true,
  });
  assert.equal(ok.interruption.status, 'resolved');
});

test('scanPendingInterruptions：只扫描等待对象文件，返回 pending、忽略 resolved、损坏文件诊断不改原文件', async () => {
  const { memberDir, sessionId, runId } = await seedRunningRun();
  const wait = await createInterruptionWait({ memberDir, sessionId, runId, kind: 'user_input', reason: '待发现' });
  const found = scanPendingInterruptions({ memberDir });
  assert.equal(found.found.length, 1);
  assert.equal(found.found[0].interruptionId, wait.interruption.interruptionId);
  assert.equal(found.found[0].sessionId, sessionId);
  await resolveInterruptionWait({ memberDir, sessionId, runId, interruptionId: wait.interruption.interruptionId, resolution: { answer: '已解决' } });
  assert.equal(scanPendingInterruptions({ memberDir }).found.length, 0);
  const badFile = path.join(memberDir, 'runs', sessionId, runId, 'interruptions', 'interruption-00000000-0000-4000-8000-000000000001.json');
  fs.writeFileSync(badFile, '{broken-json', 'utf8');
  const scan = scanPendingInterruptions({ memberDir });
  assert.equal(scan.found.length, 0);
  assert.equal(scan.diagnostics.some((d) => d.code === 'INTERRUPTION_FILE_CORRUPT'), true);
  assert.equal(fs.readFileSync(badFile, 'utf8'), '{broken-json');
  assert.equal(getInterruption({ memberDir, sessionId, runId, interruptionId: wait.interruption.interruptionId }).interruption.status, 'resolved');
});
