// Phase 2.5：Legacy Event Adapter 保持旧面板/历史协议兼容，Action ID 与旧 callId 语义隔离。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runtimeEventToLegacy, createLegacyEventAdapter } from '../kernel/runtime/legacy-event-adapter.mjs';
import { parseLegacyToolJournal, fromLegacyEventEnvelope } from '../kernel/domain/index.mjs';
import { startTurnEvents, envelopeFor, persistTurnEvents, replayTurnEvents, _resetTurnEventsForTest } from '../server/turn-events.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });

test('Legacy 适配：providerCallId → 旧 callId，actionId/observationId 独立保留，未知字段不丢', () => {
  const event = {
    type: 'tool_result', providerCallId: 'call_model_1', actionId: 'action-11111111-1111-4111-8111-111111111111',
    observationId: 'obs-22222222-2222-4222-8222-222222222222', status: 'completed', result: '完整结果',
    ms: 12, bytes: 8, input: { path: 'a.txt' }, unknownField: { keep: true },
  };
  const mapped = runtimeEventToLegacy(event, { runId: 'run-33333333-3333-4333-8333-333333333333', turnId: 'turn-1', sessionId: 's-1', memberId: 'm-1' });
  assert.equal(mapped.callId, 'call_model_1');
  assert.equal(mapped.providerCallId, 'call_model_1');
  assert.equal(mapped.actionId, event.actionId);
  assert.equal(mapped.observationId, event.observationId);
  assert.equal(mapped.runId, 'run-33333333-3333-4333-8333-333333333333');
  assert.equal(mapped.turnId, 'turn-1');
  assert.equal(mapped.type, 'tool_result');
  assert.equal(mapped.status, 'completed');
  assert.equal(mapped.result, '完整结果');
  assert.equal(mapped.ms, 12);
  assert.equal(mapped.bytes, 8);
  assert.deepEqual(mapped.unknownField, { keep: true }, '未知字段不丢弃');
  // 只有 actionId、没有 providerCallId：旧 callId 必须为 null，绝不能拿 actionId 填
  const noProvider = runtimeEventToLegacy({ type: 'tool_call', actionId: event.actionId, tool: 'read' });
  assert.equal(noProvider.callId, null);
  assert.equal(noProvider.actionId, event.actionId);
  assert.equal(noProvider.providerCallId, undefined);
  // 即使传入错误地让 callId === actionId，也不允许保留
  const badInput = runtimeEventToLegacy({ type: 'tool_result', callId: event.actionId, actionId: event.actionId, result: 'x' });
  assert.equal(badInput.callId, null);
  assert.equal(badInput.actionId, event.actionId);
  // tool_pending 需要旧 callId 字段，兼容补充 null
  assert.equal(runtimeEventToLegacy({ type: 'tool_pending', providerCallId: 'call_p' }).callId, 'call_p');
  assert.equal(runtimeEventToLegacy({ type: 'tool_pending', actionId: event.actionId }).callId, null);
});

test('Adapter 实例：默认 runId/turnId 注入、emitStatus 与 emit 均输出旧协议事件', () => {
  const emitted = [];
  const adapter = createLegacyEventAdapter({ emit: (event) => emitted.push(event), runId: 'run-abc', turnId: 'turn-abc', sessionId: 's-abc', memberId: 'm-abc' });
  adapter.emit({ type: 'thinking', text: '想' });
  adapter.emitStatus('step_end', { step: 1, stepId: 'step-1' });
  adapter.emit({ type: 'tool_result', providerCallId: 'call_1', actionId: 'action-1', status: 'completed', result: 'ok' });
  assert.equal(emitted.length, 3);
  assert.equal(emitted[0].runId, 'run-abc');
  assert.equal(emitted[0].turnId, 'turn-abc');
  assert.equal(emitted[1].type, 'status');
  assert.equal(emitted[1].phase, 'step_end');
  assert.equal(emitted[1].runId, 'run-abc');
  assert.equal(emitted[2].callId, 'call_1');
  assert.equal(emitted[2].actionId, 'action-1');
  assert.equal(emitted[2].runId, 'run-abc');
});

test('与现有 Turn Events v1 兼容：旧信封字段完整，新领域 ID 可随扩展字段保留并映射', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'phase2-adapter-'));
  dirs.push(dir);
  _resetTurnEventsForTest();
  const memberId = 'm-adapter';
  const sessionId = 's-adapter';
  startTurnEvents({ memberId, memberDir: dir, sessionId, turnId: 'turn-adapter' });
  const legacy = runtimeEventToLegacy({
    type: 'tool_result', providerCallId: 'call_model_9',
    actionId: 'action-11111111-1111-4111-8111-111111111111',
    observationId: 'obs-22222222-2222-4222-8222-222222222222',
    status: 'completed', result: 'ok', bytes: 2, ms: 3,
    runId: 'run-33333333-3333-4333-8333-333333333333',
  }, { turnId: 'turn-adapter' });
  const envelope = envelopeFor({ memberId, memberDir: dir, sessionId, event: legacy });
  assert.equal(envelope.v, 1, '旧 v1 信封版本保留');
  assert.equal(envelope.seq, 1);
  assert.equal(envelope.type, 'tool_result');
  assert.equal(envelope.callId, 'call_model_9');
  assert.equal(envelope.actionId, 'action-11111111-1111-4111-8111-111111111111');
  assert.equal(envelope.observationId, 'obs-22222222-2222-4222-8222-222222222222');
  assert.equal(envelope.runId, 'run-33333333-3333-4333-8333-333333333333');
  for (const key of ['eventId', 'seq', 'memberId', 'sessionId', 'turnId', 'runId', 'callId', 'stepId', 'timestamp', 'type', 'status', 'usage']) {
    assert.ok(key in envelope, `旧信封缺字段 ${key}`);
  }
  // 旧信封回读/持久化/回放不改写旧格式；Domain 映射保留 actionId/providerCallId 隔离
  persistTurnEvents({ memberId, memberDir: dir, sessionId });
  const replayed = replayTurnEvents({ memberId, memberDir: dir, sessionId });
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0].v, 1);
  assert.equal(replayed[0].callId, 'call_model_9');
  assert.equal(replayed[0].actionId, envelope.actionId);
  const mapped = fromLegacyEventEnvelope(envelope);
  assert.equal(mapped.providerCallId, 'call_model_9');
  assert.equal(mapped.actionId, envelope.actionId);
  assert.equal(mapped.observationId, envelope.observationId);
  assert.equal(mapped.sequence, 1);
  assert.equal(mapped.occurredAt, envelope.timestamp);
});

test('Tool Journal 兼容：旧日志无 actionId 仍可读；新日志保留 actionId/providerCallId 与精确 actionState', () => {
  const oldJournal = {
    v: 1, turnId: 'turn-old', memberId: 'm-1', sessionId: 's-old', status: 'running',
    calls: { call_old: { callId: 'call_old', tool: 'write', state: 'failed_confirmed', status: 'error' } },
  };
  const oldParsed = parseLegacyToolJournal(oldJournal);
  assert.equal(oldParsed.calls[0].providerCallId, 'call_old');
  assert.equal(oldParsed.calls[0].actionState, 'failed_confirmed');
  assert.equal('actionId' in oldParsed.calls[0], false, '旧日志没有 actionId 不臆造');
  const newJournal = {
    v: 1, turnId: 'turn-new', memberId: 'm-1', sessionId: 's-new', status: 'running',
    calls: {
      call_new: {
        callId: 'call_new', providerCallId: 'call_new',
        actionId: 'action-11111111-1111-4111-8111-111111111111',
        state: 'result_persisted', status: 'error', actionState: 'not_dispatched',
        observationId: 'obs-22222222-2222-4222-8222-222222222222',
      },
      call_unknown: {
        callId: 'call_unknown', actionId: 'action-33333333-3333-4333-8333-333333333333',
        state: 'outcome_unknown', status: 'unknown', actionState: 'outcome_unknown',
      },
    },
  };
  const parsed = parseLegacyToolJournal(newJournal);
  const byId = new Map(parsed.calls.map((call) => [call.callId, call]));
  assert.equal(byId.get('call_new').actionId, newJournal.calls.call_new.actionId);
  assert.equal(byId.get('call_new').providerCallId, 'call_new');
  assert.equal(byId.get('call_new').actionState, 'not_dispatched', '预派发拒绝保留精确 Action 状态');
  assert.equal(byId.get('call_new').observationId, newJournal.calls.call_new.observationId);
  assert.equal(byId.get('call_unknown').actionState, 'outcome_unknown');
  assert.equal(byId.get('call_unknown').actionId, newJournal.calls.call_unknown.actionId);
});
