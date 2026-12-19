// Phase 4.2：Session Actor FIFO / 取消隔离 / 错误隔离 + Scheduler 有界并发与跨 Session 公平轮转。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionActor } from '../kernel/runtime/session-actor.mjs';
import { createScheduler, normalizeMaxConcurrentSessions } from '../kernel/runtime/scheduler.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const deferred = () => {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

test('SessionActor：同一 Session 严格 FIFO，同一时刻最多一个主 Run，排队取消不触发执行', async () => {
  const order = [];
  const started = [];
  const gate = deferred();
  const actor = createSessionActor({
    memberId: 'm-1', sessionId: 's-A',
    onExecute: async (item, { signal }) => {
      order.push(item.requestId);
      if (item.requestId === 'r1') await gate.promise;
      assert.equal(actor.active.requestId, item.requestId);
      return { ok: true };
    },
  });
  actor.enqueue({ requestId: 'r1', payload: 1 });
  actor.enqueue({ requestId: 'r2', payload: 2 });
  actor.enqueue({ requestId: 'r3', payload: 3 });
  const handle = actor.tryStart();
  assert.equal(handle.requestId, 'r1');
  assert.equal(actor.tryStart(), null, '已有活跃 Run 时不能再起第二个');
  actor.stop({ requestId: 'r2' });
  assert.equal(actor.state().queuedRequestIds.includes('r2'), false);
  gate.resolve();
  await handle.done;
  const next = actor.tryStart();
  assert.equal(next.requestId, 'r3', 'r2 被取消后直接轮到 r3，FIFO 不跳序到不存在的执行');
  await next.done;
  assert.deepEqual(order, ['r1', 'r3']);
  assert.equal(actor.state().active, false);
  assert.equal(actor.state().queuedCount, 0);
  started.length = 0;
});

test('SessionActor：取消排队回调只取消指定请求；取消活跃只影响当前 Actor', async () => {
  const events = [];
  const gateA = deferred();
  const gateB = deferred();
  const actorA = createSessionActor({
    memberId: 'm-1', sessionId: 's-A',
    onQueuedCancelled: (item) => events.push(`A-cancel-${item.requestId}`),
    onExecute: async (item, { signal }) => {
      if (item.requestId === 'a1') {
        await new Promise((resolve, reject) => {
          gateA.promise.then(resolve);
          signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        });
      }
      events.push(`A-run-${item.requestId}`);
    },
  });
  const actorB = createSessionActor({
    memberId: 'm-2', sessionId: 's-B',
    onExecute: async (item, { signal }) => {
      await new Promise((resolve, reject) => {
        gateB.promise.then(resolve);
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
      events.push(`B-run-${item.requestId}`);
    },
  });
  const scheduler = createScheduler({ maxConcurrentSessions: 2 });
  scheduler.registerActor(actorA);
  scheduler.registerActor(actorB);
  actorA.enqueue({ requestId: 'a1' });
  actorA.enqueue({ requestId: 'a2' });
  actorB.enqueue({ requestId: 'b1' });
  assert.equal(scheduler.stats().active, 2);
  const stopResult = actorA.stop({ requestId: 'a2' });
  assert.equal(stopResult.action, 'cancel-queued');
  assert.deepEqual(events, ['A-cancel-a2']);
  const stoppedA = actorA.stop({ requestId: 'a1' });
  assert.equal(stoppedA.action, 'abort-active');
  await sleep(25);
  gateB.resolve();
  await sleep(25);
  assert.equal(events.includes('A-run-a1'), false, '被取消的活跃请求不会正常完成执行体');
  assert.equal(events.includes('B-run-b1'), true, '停止 A 不影响 B');
  await scheduler.waitForIdle();
  assert.equal(actorA.state().active, false);
  assert.equal(actorA.state().queuedCount, 0);
});

test('SessionActor：一个 Actor 执行报错不破坏其它 Actor 与自身后续请求', async () => {
  const errors = [];
  const ran = [];
  const actorA = createSessionActor({
    memberId: 'm-1', sessionId: 's-A',
    onError: (error, item) => errors.push(`${item.requestId}:${error.message}`),
    onExecute: async (item) => {
      ran.push(`A:${item.requestId}`);
      if (item.requestId === 'a1') throw new Error('boom');
      return { ok: true };
    },
  });
  const actorB = createSessionActor({
    memberId: 'm-2', sessionId: 's-B',
    onExecute: async (item) => { ran.push(`B:${item.requestId}`); return { ok: true }; },
  });
  const scheduler = createScheduler({ maxConcurrentSessions: 2 });
  scheduler.registerActor(actorA);
  scheduler.registerActor(actorB);
  actorA.enqueue({ requestId: 'a1' });
  actorA.enqueue({ requestId: 'a2' });
  actorB.enqueue({ requestId: 'b1' });
  await scheduler.waitForIdle();
  assert.deepEqual(errors, ['a1:boom']);
  assert.equal(ran.includes('A:a2'), true);
  assert.equal(ran.includes('B:b1'), true);
  assert.equal(scheduler.stats().failedTotal, 1);
});

test('Scheduler：有界并发默认 2、可配置为 1；超过槽位排队；跨 Actor Round-Robin 公平', async () => {
  assert.equal(normalizeMaxConcurrentSessions(undefined), 2);
  assert.equal(normalizeMaxConcurrentSessions('1'), 1);
  assert.equal(normalizeMaxConcurrentSessions(0), 2);
  assert.equal(normalizeMaxConcurrentSessions(4), 4);

  // 配置 1：全部串行
  {
    const active = { count: 0, max: 0 };
    const order = [];
    const scheduler = createScheduler({ maxConcurrentSessions: 1 });
    const actors = ['s-1', 's-2'].map((sessionId) => {
      const actor = createSessionActor({
        memberId: `m-${sessionId}`, sessionId,
        onExecute: async (item) => {
          active.count += 1; active.max = Math.max(active.max, active.count);
          order.push(`${sessionId}:${item.requestId}`);
          await sleep(20);
          active.count -= 1;
        },
      });
      scheduler.registerActor(actor);
      actor.enqueue({ requestId: 'r1' });
      return actor;
    });
    await scheduler.waitForIdle();
    assert.equal(active.max, 1);
    assert.equal(order.length, 2);
    assert.deepEqual(order.map((x) => x.split(':')[0]), ['s-1', 's-2']);
    void actors;
  }

  // 默认 2 + 三个 Session 各两个请求：并发不超过 2，且 Round-Robin 不让先在的 Session 连续占满两轮
  {
    const active = { count: 0, max: 0 };
    const order = [];
    const scheduler = createScheduler();
    assert.equal(scheduler.maxConcurrentSessions, 2);
    for (const sessionId of ['s-A', 's-B', 's-C']) {
      const actor = createSessionActor({
        memberId: `m-${sessionId}`, sessionId,
        onExecute: async (item) => {
          active.count += 1; active.max = Math.max(active.max, active.count);
          order.push(`${sessionId}:${item.requestId}`);
          await sleep(25);
          active.count -= 1;
        },
      });
      scheduler.registerActor(actor);
      actor.enqueue({ requestId: 'r1' });
      actor.enqueue({ requestId: 'r2' });
    }
    await scheduler.waitForIdle();
    assert.equal(order.length, 6);
    assert.equal(active.max, 2, '有界并发不超过默认槽位 2');
    const firstSeen = [];
    for (const entry of order) {
      const session = entry.split(':')[0];
      if (!firstSeen.includes(session)) firstSeen.push(session);
    }
    assert.deepEqual(firstSeen.slice(0, 3).sort(), ['s-A', 's-B', 's-C'], '三个 Session 都先获得执行机会，饥饿不发生');
    const firstTwo = order.slice(0, 2).map((entry) => entry.split(':')[0]);
    assert.deepEqual(firstTwo.sort(), ['s-A', 's-B'], '前两个槽位给两个不同的 Session');
    assert.equal(order.indexOf('s-A:r2') > order.indexOf('s-C:r1'), true, 'r2 不能早于第三 Session 的首个请求');
    // 每个 Session 内部 FIFO
    for (const session of ['s-A', 's-B', 's-C']) {
      assert.equal(order.indexOf(`${session}:r1`) < order.indexOf(`${session}:r2`), true);
    }
  }
});
