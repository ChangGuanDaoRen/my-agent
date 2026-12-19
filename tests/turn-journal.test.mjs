// P1-2 Turn Journal：普通轮次的状态、阶段、工具调用与用量；中断识别与「结果未知不自动重试」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTurnJournal, readJournal, reconcileJournal, shouldPersist, JOURNAL_STATUSES } from '../server/turn-journal.mjs';

function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-journal-'));
}

test('Turn Journal：字段齐全、工具调用从未完成到完成、用量累计、最终状态', () => {
  const dir = scratch();
  const sessionId = 's-j1';
  const journal = createTurnJournal({ memberDir: dir, memberId: 'm-1', sessionId, turnId: 'turn-abc', submissionState: 'accepted' });
  const started = readJournal(dir, sessionId);
  assert.equal(started.turnId, 'turn-abc');
  assert.equal(started.memberId, 'm-1');
  assert.equal(started.sessionId, sessionId);
  assert.equal(started.submissionState, 'accepted');
  assert.equal(started.status, 'running');
  assert.equal(started.finishedAt, null);
  assert.equal(typeof started.startedAt, 'string');
  assert.deepEqual(started.pendingCalls, []);
  assert.deepEqual(started.completedCalls, []);

  journal.observe({ type: 'status', phase: 'step_start', step: 1 });
  journal.observe({ type: 'tool_call', callId: 'call-1', tool: 'read', input: { file_path: 'a' } });
  let snapshot = readJournal(dir, sessionId);
  assert.equal(snapshot.phase, 'tool');
  assert.equal(snapshot.pendingCalls.length, 1);
  assert.equal(snapshot.pendingCalls[0].callId, 'call-1');
  journal.observe({ type: 'tool_result', callId: 'call-1', status: 'completed', ms: 12, bytes: 34 });
  snapshot = readJournal(dir, sessionId);
  assert.equal(snapshot.pendingCalls.length, 0);
  assert.equal(snapshot.completedCalls.length, 1);
  assert.equal(snapshot.completedCalls[0].tool, 'read');
  assert.equal(snapshot.completedCalls[0].status, 'completed');
  journal.observe({ type: 'status', phase: 'step_end', step: 1, usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 3 } } });
  journal.observe({ type: 'status', phase: 'step_start', step: 2 });
  journal.observe({ type: 'tool_call', callId: 'call-2', tool: 'agent-toolkit__run_inline', input: {} });
  journal.finish({ status: 'completed', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cached_tokens: 2, reasoning_tokens: 3, steps: 1 } });
  const finished = readJournal(dir, sessionId);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.finalStatus, 'completed');
  assert.ok(finished.finishedAt);
  assert.equal(finished.usage.total_tokens, 15);
  assert.equal(finished.usage.cached_tokens, 2);
  assert.equal(finished.usage.reasoning_tokens, 3);
  assert.ok(JOURNAL_STATUSES.includes(finished.status));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Turn Journal：进程被强杀后（日志还 running 但没进程在跑）下次加载判 interrupted，未完成调用标注结果未知', () => {
  const dir = scratch();
  const sessionId = 's-j2';
  const journal = createTurnJournal({ memberDir: dir, memberId: 'm-1', sessionId, turnId: 'turn-int' });
  journal.observe({ type: 'tool_call', callId: 'call-write', tool: 'write', input: {} });
  // 模拟强杀：没有 finish，文件里还是 running
  assert.equal(readJournal(dir, sessionId).status, 'running');
  // 会话还在跑（running=true）不能误判
  const whileRunning = reconcileJournal({ memberDir: dir, sessionId, running: true });
  assert.equal(whileRunning.status, 'running');
  // Host 重启后再加载：没有进程在跑 → interrupted
  const after = reconcileJournal({ memberDir: dir, sessionId, running: false });
  assert.equal(after.status, 'interrupted');
  assert.equal(after.finalStatus, 'interrupted');
  assert.equal(after.interruptedCalls.length, 1);
  assert.equal(after.interruptedCalls[0].callId, 'call-write');
  assert.match(after.note, /不要自动重试/);
  assert.ok(after.finishedAt);
  // 再读一次仍然是 interrupted（幂等）
  assert.equal(readJournal(dir, sessionId).status, 'interrupted');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Turn Journal：节流参数真正生效——高频 status 不每次写盘，finish 强制落最终态', () => {
  // 纯节流判定：force 必写；间隔内跳过；到点写入。
  assert.equal(shouldPersist(1000, 0, {}), true, '首次必写');
  assert.equal(shouldPersist(1050, 1000, {}), false, '间隔内跳过');
  assert.equal(shouldPersist(1150, 1000, {}), true, '到间隔写入');
  assert.equal(shouldPersist(1050, 1000, { force: true }), true, 'force 无视间隔');
  // 集成：连发多个 status 后 phase 变化可能还没落盘，但 finish 一定把最终态写下去。
  const dir = scratch();
  try {
    const journal = createTurnJournal({ memberDir: dir, memberId: 'm', sessionId: 's-throttle', turnId: 't' });
    for (let i = 0; i < 20; i += 1) journal.observe({ type: 'status', phase: `step-${i}` });
    journal.finish({ status: 'completed', usage: { total_tokens: 7 } });
    const final = readJournal(dir, 's-throttle');
    assert.equal(final.status, 'completed');
    assert.equal(final.phase, 'done');
    assert.equal(final.usage.total_tokens, 7);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Turn Journal：cancelled / failed 状态分别记清', () => {
  const dir = scratch();
  const cancelled = createTurnJournal({ memberDir: dir, memberId: 'm', sessionId: 's-c', turnId: 't-c' });
  cancelled.finish({ status: 'cancelled', error: '已停止' });
  assert.equal(readJournal(dir, 's-c').status, 'cancelled');
  const failed = createTurnJournal({ memberDir: dir, memberId: 'm', sessionId: 's-f', turnId: 't-f' });
  failed.finish({ status: 'failed', error: 'LLM_HTTP_500' });
  assert.equal(readJournal(dir, 's-f').status, 'failed');
  fs.rmSync(dir, { recursive: true, force: true });
});
