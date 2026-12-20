// Batch 8 / E5：Projection 重建就地优化后的语义契约——applyRunEvent 纯性 + buildRunProjection 等价。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRun, transitionRun, createStep, transitionStep } from '../kernel/domain/index.mjs';
import { buildRunProjection, applyRunEvent, emptyRunProjection } from '../kernel/runtime/run-projection.mjs';
import { newEventId } from '../kernel/domain/ids.mjs';

const NOW = '2026-12-20T00:00:00.000Z';

function makeEvents(steps = 5) {
  const base = createRun({ memberId: 'm', sessionId: 's', turnId: 't' }, { now: NOW });
  const running = transitionRun(base, 'running', { at: NOW });
  let seq = 0;
  const ev = (type, payload) => ({ schemaVersion: 1, eventId: newEventId(), memberId: 'm', sessionId: 's', runId: base.runId, sequence: ++seq, occurredAt: NOW, type, payload });
  const events = [ev('run/created', { run: base }), ev('run/started', { run: running })];
  for (let i = 0; i < steps; i += 1) {
    const c = createStep({ runId: base.runId, sequence: i + 1, kind: 'model_generation', status: 'pending' }, { now: NOW });
    events.push(ev('step/created', { step: c }));
    const r = transitionStep(c, 'running', { at: NOW });
    events.push(ev('step/started', { step: r }));
    const d = transitionStep(r, 'completed', { at: NOW });
    events.push(ev('step/completed', { step: d }));
  }
  const done = transitionRun(running, 'completed', { at: NOW });
  events.push(ev('run/completed', { run: done }));
  return events;
}

test('applyRunEvent 保持纯性：不修改入参（导出函数仍克隆后应用）', () => {
  const events = makeEvents(2);
  const first = applyRunEvent(emptyRunProjection(), events[0]);
  const snapshot = JSON.stringify(first);
  const second = applyRunEvent(first, events[1]);
  assert.equal(JSON.stringify(first), snapshot, '入参 projection 不得被 applyRunEvent 修改');
  assert.notEqual(second, first, '返回新对象');
  assert.equal(second.lastEventSequence, 2);
  assert.equal(first.lastEventSequence, 1);
});

test('buildRunProjection 与逐事件 applyRunEvent 结果等价（就地优化不改语义）', () => {
  const events = makeEvents(8);
  const viaBuild = buildRunProjection(events, { requireRun: true });
  let viaApply = emptyRunProjection();
  for (const e of events) viaApply = applyRunEvent(viaApply, e);
  assert.deepEqual(viaBuild, viaApply, '两条路径产出完全相同的投影');
  assert.equal(viaBuild.lastEventSequence, events.length);
  assert.equal(viaBuild.run.status, 'completed');
  assert.equal(viaBuild.stepOrder.length, 8);
});
