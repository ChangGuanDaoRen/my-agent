#!/usr/bin/env node
// Phase 3 故障注入子进程：使用真实文件系统与生产模块，在边界处用 SIGKILL 突然退出。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  createRun, transitionRun, createStep, transitionStep, createAction, transitionAction,
  validateRun, validateAction, validateStep, createObservation, newRunId, newStepId, newActionId,
} from '../../kernel/domain/index.mjs';
import { createRunPersistence } from '../../kernel/runtime/run-persistence.mjs';
import { createToolJournal } from '../../kernel/tool-journal.mjs';
import { createActionExecutor } from '../../kernel/runtime/action-executor.mjs';
import { createLegacyEventAdapter } from '../../kernel/runtime/legacy-event-adapter.mjs';
import { createCheckpointForRun, writeCheckpointSnapshot, checkpointStorageRef } from '../../kernel/runtime/checkpoint-store.mjs';
import { appendRunEvent } from '../../kernel/runtime/event-store.mjs';
import { appendHistoryLocked } from '../../kernel/session.mjs';
import { createCheckpoint, createDomainEvent, newCheckpointId } from '../../kernel/domain/index.mjs';

const config = JSON.parse(process.env.PHASE3_CRASH_CONFIG ?? '{}');
const mode = config.mode;
const killNow = () => {
  try { process.kill(process.pid, 'SIGKILL'); } catch { /* Windows fallback below */ }
  // Windows 上 process.kill 可能异步生效；立即同步退出确保边界后半行绝不写盘。
  process.exit(137);
};
function counterIncrement(file) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, 'x\n', 'utf8');
}
const T0 = '2026-12-19T12:00:00.000Z';
function iso(offset) { return new Date(Date.parse(T0) + offset).toISOString(); }

async function seedRunEvents({ home, memberId, sessionId, runId = newRunId(), request = { text: '恢复测试', mode: 'normal', researchStage: null } }) {
  const run0 = createRun({ runId, memberId, sessionId, turnId: 'turn-child-1', status: 'created', createdAt: T0 });
  const persistence = createRunPersistence({ memberDir: home, memberId, sessionId, runId, turnId: 'turn-child-1' });
  await persistence.append('run/created', { run: run0, request }, { turnId: 'turn-child-1' });
  const run1 = transitionRun(run0, 'running', { at: iso(1000) });
  await persistence.recordRun(run1, 'run/started');
  return { runId, run0, run1, persistence };
}

async function coordinatorMode() {
  const { runCoordinator } = await import('../../kernel/runtime/run-coordinator.mjs');
  const member = { id: config.memberId ?? 'm-crash', profile: { permissionLevel: config.permissionLevel ?? 'user' } };
  const runtime = {
    tools: [{
      name: config.toolName ?? 'write_crash', description: '故障注入工具', parameters: { type: 'object', properties: {} },
      execute: async () => {
        if (config.toolMode === 'kill-before-side-effect') killNow();
        if (config.toolMode === 'kill-after-side-effect') { counterIncrement(config.counterFile); killNow(); }
        if (config.toolMode === 'normal') { counterIncrement(config.counterFile); return '工具正常结果'; }
        return '默认';
      },
    }],
    stats: { mcpMs: 0 }, close() {},
  };
  await runCoordinator({
    member, memberDir: config.memberDir, sessionId: config.sessionId, text: config.text ?? '执行任务',
    emit: (event) => { if (config.emitLog) fs.appendFileSync(config.emitLog, `${JSON.stringify(event)}\n`, 'utf8'); },
    llm: {
      baseUrl: config.baseUrl, apiKey: 'sk-crash-child-secret', model: 'fake-model', maxTokens: 256,
      temperature: 0, contextWindow: 128000, timeoutMs: 5000, maxSteps: 8, input: ['text'],
    },
    runtime,
    onObservation: config.killOnObservation ? () => killNow() : null,
  });
}

async function eventTailMode() {
  const runId = newRunId();
  const run0 = createRun({ runId, memberId: config.memberId, sessionId: config.sessionId, turnId: 'turn-child-1', status: 'created', createdAt: T0 });
  const persistence = createRunPersistence({ memberDir: config.home, memberId: config.memberId, sessionId: config.sessionId, runId, turnId: 'turn-child-1' });
  await persistence.append('run/created', { run: run0, request: { text: '恢复测试', mode: 'normal', researchStage: null } }, { turnId: 'turn-child-1' });
  const runStarted = transitionRun(persistence.projection.run, 'running', { at: iso(2000) });
  if (config.boundary === 'before-second-write') killNow();
  if (config.boundary === 'after-second-write') {
    await persistence.recordRun(runStarted, 'run/started');
    killNow();
  }
  if (config.boundary === 'mid-second-write') {
    const eventId = `evt-${crypto.randomUUID()}`;
    const event = createDomainEvent({
      eventId, schemaVersion: 1, sequence: 2, occurredAt: iso(2000), type: 'run/started',
      memberId: config.memberId, sessionId: config.sessionId, runId, turnId: 'turn-child-1', payload: { run: runStarted },
    });
    const line = JSON.stringify(event);
    const half = Math.max(1, Math.floor(line.length / 2));
    const io = {
      ...fs,
      writeSync(fd, buffer, offset, length, position) {
        const partial = buffer.subarray(offset, offset + Math.min(length, Math.max(1, Math.floor(length / 2))));
        fs.writeSync(fd, partial, 0, partial.length, position);
        killNow();
        return partial.length;
      },
    };
    await appendRunEvent({ memberDir: config.home, memberId: config.memberId, sessionId: config.sessionId, runId, event, io });
    void half;
  }
}

async function checkpointCrashMode() {
  const { persistence, runId } = await seedRunEvents({ home: config.home, memberId: config.memberId, sessionId: config.sessionId });
  const checkpointId = newCheckpointId();
  const checkpoint = createCheckpoint({
    checkpointId, runId, sequence: 1, snapshotVersion: 1, eventSequence: persistence.projection.lastEventSequence,
    createdAt: iso(1500), storageRef: checkpointStorageRef(checkpointId), metadata: { reason: 'crash-test' },
  });
  const snapshot = {
    run: persistence.projection.run, memberId: config.memberId, sessionId: config.sessionId, turnId: 'turn-child-1',
    lineId: 'main', steps: Object.values(persistence.projection.steps), actions: [], observations: [],
    messages: [{ role: 'user', content: '崩溃前上下文' }], historyCursor: { sessionMessageCount: 0 }, reason: 'crash-test',
  };
  if (config.boundary === 'before-rename') {
    const io = { ...fs, renameSync() { killNow(); } };
    try { writeCheckpointSnapshot({ memberDir: config.home, sessionId: config.sessionId, runId, checkpoint, snapshot, io }); } catch { /* killed */ }
    try { writeCheckpointSnapshot({ memberDir: config.home, sessionId: config.sessionId, runId, checkpoint, snapshot, io }); } catch { /* killed */ }
  } else if (config.boundary === 'after-snapshot-before-event') {
    writeCheckpointSnapshot({ memberDir: config.home, sessionId: config.sessionId, runId, checkpoint, snapshot });
    killNow();
  } else if (config.boundary === 'after-atomic-before-event-normal') {
    // 用正式 createCheckpointForRun 的前半段（写文件）后被杀——通过 kill 在 event append 前（见 parent 测试的另一种方式）
    writeCheckpointSnapshot({ memberDir: config.home, sessionId: config.sessionId, runId, checkpoint, snapshot });
    await persistence.recordRecovery({ kind: 'probe' });
    killNow();
  }
}

async function terminalCrashMode() {
  const { persistence, runId } = await seedRunEvents({ home: config.home, memberId: config.memberId, sessionId: config.sessionId });
  const run = persistence.projection.run;
  const modelStep0 = createStep({ stepId: newStepId(), runId, sequence: 1, kind: 'model_generation', status: 'pending' }, { now: iso(1000) });
  const modelStep1 = transitionStep(modelStep0, 'running', { at: iso(1500) });
  const modelStep2 = transitionStep(modelStep1, 'completed', { at: iso(2000) });
  await persistence.recordStep(modelStep0, 'step/created');
  await persistence.recordStep(modelStep1, 'step/started');
  await persistence.recordStep(modelStep2, 'step/completed');
  await persistence.recordGeneration(modelStep2, { model: 'fake', provider: null, finishReason: 'stop', usage: null, textChars: 4, hasToolCalls: false });
  await appendHistoryLocked(config.home, config.sessionId, [{ role: 'user', content: '恢复测试' }, { role: 'assistant', content: '恢复完成' }]);
  await createCheckpointForRun({
    memberDir: config.home, sessionId: config.sessionId, runId, persistence, reason: 'before_completion',
    snapshotData: {
      lineId: 'main', nextStepSequence: 2,
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '恢复测试' }, { role: 'assistant', content: '恢复完成' }],
      historyCursor: { sessionMessageCount: 2, messageCount: 3 }, resumeInfo: { kind: 'before_completion', answer: '恢复完成' },
    },
  });
  if (config.boundary === 'before-terminal') killNow();
  const completed = transitionRun(persistence.projection.run, 'completed', { at: iso(3000) });
  await persistence.recordRun(completed, 'run/completed');
  if (config.boundary === 'after-terminal') killNow();
}

async function actionBoundaryMode() {
  const seeded = await seedRunEvents({ home: config.home, memberId: config.memberId, sessionId: config.sessionId });
  const { persistence, runId } = seeded;
  const providerCallId = 'call_child_action';
  const modelStep0 = createStep({ stepId: newStepId(), runId, sequence: 1, kind: 'model_generation', status: 'pending' }, { now: iso(1000) });
  const modelStep1 = transitionStep(modelStep0, 'running', { at: iso(1000) });
  const modelStep2 = transitionStep(modelStep1, 'completed', { at: iso(1500) });
  await persistence.recordStep(modelStep0, 'step/created');
  await persistence.recordStep(modelStep1, 'step/started');
  await persistence.recordStep(modelStep2, 'step/completed');
  await persistence.recordGeneration(modelStep2, { model: 'fake', provider: null, finishReason: 'tool_calls', usage: null, textChars: 0, hasToolCalls: true });
  const actionStep0 = createStep({ stepId: newStepId(), runId, sequence: 2, kind: 'action_execution', status: 'pending' }, { now: iso(1500) });
  await persistence.recordStep(actionStep0, 'step/created');
  let action = createAction({ actionId: newActionId(), runId, stepId: actionStep0.stepId, name: 'read', providerCallId, input: {}, status: 'proposed', createdAt: iso(1500), metadata: { modelStepId: modelStep2.stepId } });
  await persistence.recordAction(action, 'action/proposed');
  await appendHistoryLocked(config.home, config.sessionId, [{ role: 'user', content: '恢复测试' }]);

  const journal = createToolJournal({ memberDir: config.home, memberId: config.memberId, sessionId: config.sessionId, turnId: 'turn-child-1' });
  let wrappedJournal = journal;
  if (config.boundary === 'before-journal-result-received') {
    wrappedJournal = {
      file: journal.file,
      data: journal.data,
      getCall: (id) => journal.getCall(id),
      finish: (s) => journal.finish(s),
      setCall(id, patch) {
        if (patch?.state === 'result_received') killNow();
        return journal.setCall(id, patch);
      },
    };
  }
  const record = {
    request: { providerCallId, tool: 'read', argumentsText: '{}', args: {}, argsError: null },
    providerCallId, toolName: 'read', args: {}, argsError: null,
    action, step: actionStep0, stepIndex: 1, modelStepId: modelStep2.stepId, observation: null, finalized: false,
  };
  const events = [];
  const adapter = createLegacyEventAdapter({ emit: (event) => events.push(event), runId, turnId: 'turn-child-1', sessionId: config.sessionId, memberId: config.memberId });
  const executor = createActionExecutor({
    member: { id: config.memberId, profile: { permissionLevel: 'user' } },
    memberDir: config.home, sessionId: config.sessionId, turnId: 'turn-child-1', runId, llm: { input: ['text'] },
    toolJournal: wrappedJournal, events: adapter,
    allowedTools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} }, execute: async () => '工具边界结果' }],
    allTools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} }, execute: async () => '工具边界结果' }],
    onStepEvent: async (type, rec) => { await persistence.recordStep(rec.step, type); },
    onActionEvent: async (type, rec) => { await persistence.recordAction(rec.action, type); },
    onObservationRecorded: async ({ observation }) => {
      if (config.boundary === 'after-journal-result-received-before-observation') killNow();
      await persistence.recordObservation(observation);
      if (config.boundary === 'after-observation-recorded-before-history') killNow();
    },
    onObservationReady: async ({ toolMessage }) => {
      if (config.boundary === 'before-history') killNow();
      await appendHistoryLocked(config.home, config.sessionId, [toolMessage]);
      if (config.boundary === 'after-history-before-journal-persisted') killNow();
    },
    onActionResultPersisted: async ({ record: rec, observation }) => {
      if (config.boundary === 'after-journal-result-persisted-before-action-event') killNow();
      await persistence.recordAction(rec.action, 'action/result_persisted');
    },
  });
  const outcome = await executor.dispatch(record);
  record.action = action = outcome.record.action;
  const finalized = await executor.finalize(outcome);
  record.observation = finalized.observation;
  record.step = executor.finalizeStep(record);
  await persistence.recordStep(record.step, record.step.status === 'completed' ? 'step/completed' : record.step.status === 'failed' ? 'step/failed' : record.step.status === 'skipped' ? 'step/skipped' : 'step/cancelled');
  // 正常走完不崩溃（如果 boundary 未命中）直接退出
}

const handlers = {
  'coordinator-tool': coordinatorMode,
  'event-tail': eventTailMode,
  'checkpoint-crash': checkpointCrashMode,
  'terminal-crash': terminalCrashMode,
  'action-boundary': actionBoundaryMode,
};
try {
  if (!handlers[mode]) throw new Error(`unknown crash child mode: ${mode}`);
  await handlers[mode]();
  process.stdout.write('CHILD_COMPLETED_WITHOUT_CRASH\n');
  process.exit(0);
} catch (error) {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exit(1);
}
