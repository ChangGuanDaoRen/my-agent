// Stop 的作用范围：只停指定的那一轮，不牵连同委员的其它会话，也不碰 Workshop 任务。
// resolveStop 是纯函数，直接测它的决定（真实现按这个决定执行）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveStop } from '../server/runner.mjs';

test('常驻进程里有多个会话在跑：只发「按会话 stop」，绝不杀进程', () => {
  const decision = resolveStop({ pendingSessionIds: ['s1', 's2'], sessionId: 's2' });
  assert.equal(decision.action, 'signal-host');
  // 关键：这里不能出现任何 kill 语义
  assert.ok(!decision.action.includes('kill'));
});

test('这个会话没在跑：即使别的会话在跑也不许动手', () => {
  assert.equal(resolveStop({ pendingSessionIds: ['s1'], sessionId: 's9' }).action, 'none');
  assert.equal(resolveStop({ pendingSessionIds: [], sessionId: 's1' }).action, 'none');
});

test('一次性单会话进程才允许 kill', () => {
  assert.equal(resolveStop({ pendingSessionIds: [], hasOnceChild: true, sessionId: 's1' }).action, 'kill-once');
  // 常驻进程在跑时优先按会话发 stop，不会退化成 kill
  assert.equal(resolveStop({ pendingSessionIds: ['s1'], hasOnceChild: true, sessionId: 's1' }).action, 'signal-host');
});

test('空 sessionId 不做任何事（不误停「最后一个」）', () => {
  assert.equal(resolveStop({ pendingSessionIds: ['s1'], hasOnceChild: true, sessionId: '' }).action, 'none');
  assert.equal(resolveStop({ pendingSessionIds: ['s1'], hasOnceChild: true }).action, 'none');
});
