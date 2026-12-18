// P1-3 版本化事件信封、seq 与 SSE 回放：断线/刷新后可从未收到的 seq 续传，不重复。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-events-'));
process.env.MY_AGENT_HOME = home;
const memberId = 'm-ev';
const dir = path.join(home, 'data', 'members', memberId);
fs.mkdirSync(dir, { recursive: true });

const { envelopeFor, startTurnEvents, persistTurnEvents, replayTurnEvents, replayActiveTurn, _resetTurnEventsForTest } = await import('../server/turn-events.mjs');
const { attachEvents, poke } = await import('../server/events.mjs');

after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
});

function readUntil(reader, predicate, timeoutMs = 3000) {
  const decoder = new TextDecoder();
  let text = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等待事件超时；已收到：${text.slice(0, 500)}`)), timeoutMs);
    (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
          if (predicate(text)) { clearTimeout(timer); resolve(text); return; }
        }
        clearTimeout(timer);
        resolve(text);
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    })();
  });
}

test('事件信封：字段齐全，seq 按会话递增，旧字段保留', () => {
  const sessionId = 's-e1';
  const turnId = startTurnEvents({ memberId, memberDir: dir, sessionId });
  const a = envelopeFor({ memberId, memberDir: dir, sessionId, event: { type: 'status', phase: 'step_start', step: 1 } });
  const b = envelopeFor({ memberId, memberDir: dir, sessionId, event: { type: 'tool_call', callId: 'c1', tool: 'read', input: {} } });
  const c = envelopeFor({ memberId, memberDir: dir, sessionId, event: { type: 'tool_result', callId: 'c1', status: 'completed', result: 'x', usage: { total_tokens: 3 } } });
  assert.equal(a.seq, 1);
  assert.equal(b.seq, 2);
  assert.equal(c.seq, 3);
  assert.equal(a.v, 1);
  for (const key of ['eventId', 'seq', 'memberId', 'sessionId', 'turnId', 'runId', 'callId', 'stepId', 'timestamp', 'type', 'status', 'usage']) {
    assert.ok(key in a, `信封缺字段 ${key}`);
  }
  assert.equal(a.turnId, turnId);
  assert.equal(a.stepId, 'step-1');
  assert.equal(a.memberId, memberId);
  assert.equal(a.sessionId, sessionId);
  assert.equal(b.callId, 'c1');
  assert.equal(c.status, 'completed');
  assert.equal(c.usage.total_tokens, 3);
  // 旧字段照旧可读（兼容旧协议前端）
  assert.equal(a.type, 'status');
  assert.equal(a.phase, 'step_start');
  // 另一个会话的 seq 独立
  const other = envelopeFor({ memberId, memberDir: dir, sessionId: 's-e1b', event: { type: 'status', phase: 'turn_start' } });
  assert.equal(other.seq, 1);
});

test('事件持久化与回放：按 seq 过滤，text 增量只落最后累计全文', () => {
  const sessionId = 's-e2';
  startTurnEvents({ memberId, memberDir: dir, sessionId });
  envelopeFor({ memberId, memberDir: dir, sessionId, event: { type: 'text', text: 'a' } });
  envelopeFor({ memberId, memberDir: dir, sessionId, event: { type: 'text', text: 'ab' } });
  envelopeFor({ memberId, memberDir: dir, sessionId, event: { type: 'tool_call', callId: 'c', tool: 'read', input: {} } });
  envelopeFor({ memberId, memberDir: dir, sessionId, event: { type: 'done', ok: true, answer: 'ab' } });
  const flushed = persistTurnEvents({ memberId, memberDir: dir, sessionId });
  assert.equal(flushed, 3, '两条 text 增量只落最后一条，其余事件全留');
  const all = replayTurnEvents({ memberId, memberDir: dir, sessionId, afterSeq: 0 });
  assert.equal(all.length, 4, '同进程内存里仍有完整 4 条（两条 text 都在）');
  assert.equal(all[0].type, 'text');
  assert.equal(all[0].text, 'a');
  assert.equal(all[1].text, 'ab');
  assert.equal(all[2].seq, 3);
  assert.equal(all[3].type, 'done');
  const afterSeq = replayTurnEvents({ memberId, memberDir: dir, sessionId, afterSeq: 3 });
  assert.equal(afterSeq.length, 1);
  assert.equal(afterSeq[0].type, 'done');
  assert.equal(replayActiveTurn({ memberId, sessionId }).length, 0, 'done 之后不再算进行中的一轮');
  // 模拟 Host 重启（内存清空）：仍能从持久化记录读到（text 只剩最后一条累计全文）
  _resetTurnEventsForTest();
  const fromDisk = replayTurnEvents({ memberId, memberDir: dir, sessionId, afterSeq: 0 });
  assert.equal(fromDisk.length, 3);
  assert.equal(fromDisk[0].type, 'text');
  assert.equal(fromDisk[0].text, 'ab');
  // 重启后新一轮 seq 接着旧记录往下排，不回退
  startTurnEvents({ memberId, memberDir: dir, sessionId });
  const next = envelopeFor({ memberId, memberDir: dir, sessionId, event: { type: 'status', phase: 'turn_start' } });
  assert.equal(next.seq, 5, 'seq 必须接着持久化记录递增');
});

test('SSE：带 afterSeq 只补它之后的事件；live 事件带 seq 与 SSE id 行', async () => {
  const sessionId = 's-e3';
  startTurnEvents({ memberId, memberDir: dir, sessionId });
  envelopeFor({ memberId, memberDir: dir, sessionId, event: { type: 'status', phase: 'step_start', step: 1 } }); // seq1
  envelopeFor({ memberId, memberDir: dir, sessionId, event: { type: 'tool_call', callId: 'c1', tool: 'read', input: {} } }); // seq2
  envelopeFor({ memberId, memberDir: dir, sessionId, event: { type: 'tool_result', callId: 'c1', status: 'completed', result: 'ok' } }); // seq3

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/events') return attachEvents(req, res, url);
    res.writeHead(404); res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const controller = new AbortController();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/events?memberId=${memberId}&sessionId=${sessionId}&afterSeq=1`, { signal: controller.signal });
    const reader = res.body.getReader();
    let text = await readUntil(reader, (t) => t.includes('"seq":3'));
    assert.equal(text.includes('"seq":1'), false, 'afterSeq 之前的不能再发');
    assert.equal(text.includes('"seq":2'), true);
    assert.equal(text.includes('"seq":3'), true);
    assert.match(text, /id: 2\n/);
    // 接着有新的实时事件：带 seq 与 id 行
    const live = envelopeFor({ memberId, memberDir: dir, sessionId, event: { type: 'text', text: 'live' } }); // seq4
    poke('turn', { memberId, sessionId, event: live });
    text = await readUntil(reader, (t) => t.includes('"seq":4'));
    assert.match(text, /id: 4\n/);
    assert.ok(text.includes('"text":"live"'));
    controller.abort();
  } finally {
    controller.abort();
    await new Promise((resolve) => server.close(resolve));
  }
});
