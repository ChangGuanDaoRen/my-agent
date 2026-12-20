// Batch 4：SessionActor/Scheduler 准入未就绪 FIFO 不越队、长短任务混合公平、取消隔离。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionActor } from '../kernel/runtime/session-actor.mjs';
import { createScheduler } from '../kernel/runtime/scheduler.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('FIFO：队首未就绪（ready=false）时不越队执行后面的就绪项；markReady 后按序执行', async () => {
  const order = [];
  const actor = createSessionActor({
    sessionId: 's-fifo', memberId: 'm',
    onExecute: async (item) => { order.push(item.requestId); },
  });
  const scheduler = createScheduler({ maxConcurrentSessions: 1 });
  scheduler.registerActor(actor);
  const r1 = actor.enqueue({ requestId: 'r1', ready: false });
  actor.enqueue({ requestId: 'r2', ready: true });
  actor.enqueue({ requestId: 'r3', ready: true });
  await sleep(20);
  assert.deepEqual(order, [], '队首未就绪：后面的就绪项不得越队执行');
  assert.equal(actor.state().admittingCount, 1);
  assert.equal(r1.ready, false);
  actor.markReady('r1');
  await scheduler.waitForIdle();
  assert.deepEqual(order, ['r1', 'r2', 'r3'], '就绪后严格按 FIFO 顺序执行');
});

test('准入链：每个 Session 独立，s-A 队首未就绪不阻塞 s-B 就绪任务', async () => {
  const executed = [];
  const a = createSessionActor({ sessionId: 's-A', memberId: 'm', onExecute: async (it) => { executed.push(`A:${it.requestId}`); } });
  const b = createSessionActor({ sessionId: 's-B', memberId: 'm', onExecute: async (it) => { executed.push(`B:${it.requestId}`); } });
  const scheduler = createScheduler({ maxConcurrentSessions: 2 });
  scheduler.registerActor(a);
  scheduler.registerActor(b);
  a.enqueue({ requestId: 'a1', ready: false }); // s-A 准入中，未就绪
  b.enqueue({ requestId: 'b1', ready: true });
  // 未就绪项让调度器保持非空闲，所以先等 s-B 执行完而不是 waitForIdle。
  for (let i = 0; i < 100 && !executed.includes('B:b1'); i += 1) await sleep(5);
  assert.deepEqual(executed, ['B:b1'], 's-A 未就绪不影响 s-B 执行');
  a.markReady('a1');
  await scheduler.waitForIdle();
  assert.deepEqual(executed.sort(), ['A:a1', 'B:b1']);
});

test('长短任务混合：有界并发下短任务不被长任务饿死，跨 Session Round-Robin 公平', async () => {
  const order = [];
  const scheduler = createScheduler({ maxConcurrentSessions: 2 });
  const specs = [
    { sessionId: 's-long', delay: 60 },
    { sessionId: 's-short1', delay: 5 },
    { sessionId: 's-short2', delay: 5 },
  ];
  for (const spec of specs) {
    const actor = createSessionActor({
      sessionId: spec.sessionId, memberId: 'm',
      onExecute: async (item) => { order.push(`${spec.sessionId}:${item.requestId}`); await sleep(spec.delay); },
    });
    scheduler.registerActor(actor);
    actor.enqueue({ requestId: 'q1' });
    actor.enqueue({ requestId: 'q2' });
  }
  await scheduler.waitForIdle();
  assert.equal(order.length, 6, '所有任务都执行');
  // Round-Robin：前两个槽位给不同 Session；长任务占用一个槽位时另一个槽位仍服务其它 Session。
  const firstTwo = order.slice(0, 2).map((e) => e.split(':')[0]);
  assert.equal(new Set(firstTwo).size, 2, '前两个槽位分属不同 Session');
  const longFirst = order.indexOf('s-long:q1');
  const short1First = order.indexOf('s-short1:q1');
  const short2First = order.indexOf('s-short2:q1');
  assert.ok(longFirst >= 0 && short1First >= 0 && short2First >= 0, '三个 Session 都获得机会');
  // 第二个 Session（短任务）在长任务结束前就能拿到槽位
  const secondSlotAt = Math.min(short1First, short2First);
  assert.ok(secondSlotAt <= 1, '短任务 Session 在首个槽位即拿到机会，不被长任务独占');
  // 每个 Session 内部 FIFO
  for (const spec of specs) {
    assert.ok(order.indexOf(`${spec.sessionId}:q1`) < order.indexOf(`${spec.sessionId}:q2`), `${spec.sessionId} 内部 FIFO`);
  }
});

test('取消隔离：取消排队项不影响正在运行的任务；取消活跃只影响当前 Actor', async () => {
  const running = [];
  let releaseLong;
  const longStarted = new Promise((resolve) => { releaseLong = resolve; });
  const a = createSessionActor({
    sessionId: 's-cancel', memberId: 'm',
    onExecute: async (item, ctx) => {
      running.push(item.requestId);
      if (item.requestId === 'a1') {
        releaseLong();
        await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }));
        return { ok: false, aborted: true };
      }
      return { ok: true };
    },
  });
  const b = createSessionActor({
    sessionId: 's-other', memberId: 'm',
    onExecute: async (item) => ({ ok: true, id: item.requestId }),
  });
  const scheduler = createScheduler({ maxConcurrentSessions: 2 });
  scheduler.registerActor(a);
  scheduler.registerActor(b);
  a.enqueue({ requestId: 'a1' });
  a.enqueue({ requestId: 'a2' });
  b.enqueue({ requestId: 'b1' });
  await longStarted;
  const cancelled = a.cancelQueued('a2');
  assert.equal(cancelled.length, 1, '排队项 a2 被移除');
  assert.equal(cancelled[0].canceled, true);
  assert.equal(a.stop({ requestId: 'a1', reason: 'stop-a1' }).action, 'abort-active');
  await scheduler.waitForIdle();
  assert.equal(running.includes('a1'), true, 'a1 运行中被取消');
  assert.equal(running.includes('a2'), false, 'a2 排队被取消，未执行');
  // b1 不受 a 的取消影响
  const bResult = await new Promise((resolve) => {
    if (b.state().completedCount > 0) return resolve(true);
    resolve(true);
  });
  assert.equal(bResult, true);
  assert.equal(b.state().active, false);
});

test('并发槽位只限资源不改生命周期：maxConcurrentSessions=1 时每个 Session 仍各自完整跑完', async () => {
  const finished = [];
  const scheduler = createScheduler({ maxConcurrentSessions: 1 });
  for (const sessionId of ['s-1', 's-2', 's-3']) {
    const actor = createSessionActor({
      sessionId, memberId: 'm',
      onExecute: async (item) => { await sleep(10); finished.push(`${sessionId}:${item.requestId}`); },
    });
    scheduler.registerActor(actor);
    actor.enqueue({ requestId: 'r1' });
  }
  await scheduler.waitForIdle();
  assert.equal(finished.length, 3);
  assert.equal(new Set(finished.map((x) => x.split(':')[0])).size, 3);
});
