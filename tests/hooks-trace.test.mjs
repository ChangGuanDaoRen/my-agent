// Stage 7：Hooks 注册表（只读 payload、失败/超时隔离、不可改权限）、主循环接入、Trace 摘要与 API。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHookRegistry, HOOK_POINTS, defaultHookRegistry } from '../kernel/hooks.mjs';
import { buildTrace, lastTurnEvents } from '../server/trace.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});

test('Hook 注册：校验 id/point/handler；重复 id 拒绝；列表只暴露公开字段', () => {
  const registry = createHookRegistry();
  assert.ok(HOOK_POINTS.includes('beforeModelCall'));
  assert.throws(() => registry.register({ id: 'Bad ID', point: 'turn.started', handler: () => {} }), /HOOK_BAD_ID/);
  assert.throws(() => registry.register({ id: 'h1', point: 'no.such.point', handler: () => {} }), /HOOK_BAD_POINT/);
  assert.throws(() => registry.register({ id: 'h1', point: 'turn.started', handler: 'nope' }), /HOOK_BAD_HANDLER/);
  const listed = registry.register({ id: 'h1', point: 'turn.started', handler: () => {}, description: '只读旁路' });
  assert.deepEqual(Object.keys(listed).sort(), ['description', 'enabled', 'id', 'point', 'timeoutMs']);
  assert.throws(() => registry.register({ id: 'h1', point: 'turn.completed', handler: () => {} }), /HOOK_DUPLICATE_ID/);
  assert.equal(registry.list().length, 1);
  registry.unregister('h1');
  assert.equal(registry.list().length, 0);
});

test('Hook 执行：payload 只读；返回值不参与主流程；抛错/超时隔离且记录耗时', async () => {
  const registry = createHookRegistry();
  const seen = [];
  registry.register({
    id: 'ok-hook', point: 'turn.started', timeoutMs: 200,
    handler: (payload) => {
      seen.push(payload.sessionId);
      try { payload.sessionId = '改掉试试'; } catch { seen.push('mutation-blocked'); }
      return { note: 'advisory' };
    },
  });
  registry.register({ id: 'throw-hook', point: 'turn.started', handler: () => { throw new Error('boom'); } });
  registry.register({ id: 'slow-hook', point: 'turn.started', timeoutMs: 30, handler: () => new Promise(() => {}) });
  registry.register({ id: 'other-point', point: 'turn.completed', handler: () => { throw new Error('不该被调用'); } });
  const payload = { sessionId: 's-1', secret: 'not-a-credential' };
  const out = await registry.run('turn.started', payload);
  assert.equal(out.point, 'turn.started');
  assert.equal(out.ok, false, '有失败 hook 时 ok=false，但不抛错');
  assert.equal(out.runs.length, 3);
  const byId = Object.fromEntries(out.runs.map((run) => [run.hookId, run]));
  assert.equal(byId['ok-hook'].ok, true);
  assert.equal(byId['throw-hook'].ok, false);
  assert.match(byId['throw-hook'].error, /boom/);
  assert.equal(byId['slow-hook'].ok, false);
  assert.match(byId['slow-hook'].error, /HOOK_TIMEOUT/);
  assert.ok(Number.isFinite(byId['ok-hook'].ms));
  assert.match(String(byId['ok-hook'].result), /advisory/, '返回值只作参考记录，不参与主流程');
  assert.deepEqual(seen, ['s-1', 'mutation-blocked']);
  assert.equal(payload.sessionId, 's-1', 'Hook 改的是只读副本，原 payload 不受影响');
  // 未知 hook 点：忽略，不抛错
  const unknown = await registry.run('nope', {});
  assert.equal(unknown.ok, true);
  assert.equal(unknown.runs.length, 0);
  // 禁用 hook 不执行
  const off = createHookRegistry({ hooks: [{ id: 'off', point: 'turn.started', enabled: false, handler: () => { throw new Error('不该跑'); } }] });
  const offOut = await off.run('turn.started', {});
  assert.equal(offOut.runs.length, 0);
});

function mockModelServer(script) {
  const requests = [];
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(body);
    const reply = script[Math.min(index, script.length - 1)];
    index += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply.chunks ?? []) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests,
    close: () => new Promise((done) => server.close(done)),
  })));
}

test('主循环接入 Hooks：turn/tool/model 各点按序触发，payload 只给摘要不含密钥与正文', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'myagent-hooks-turn-'));
  dirs.push(home);
  process.env.MY_AGENT_HOME = home;
  const server = await mockModelServer([
    { chunks: [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_h1', type: 'function', function: { name: 'fake_ping', arguments: '{}' } }] } }] }] },
    { chunks: [{ choices: [{ delta: { content: '完成。' } }] }, { choices: [{ finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }] },
  ]);
  const calls = [];
  const hooks = [
    ['hook-start', 'turn.started'], ['hook-model-before', 'beforeModelCall'], ['hook-model-after', 'afterModelResponse'],
    ['hook-tool-before', 'beforeToolCall'], ['hook-tool-after', 'afterToolResult'], ['hook-done', 'turn.completed'],
  ].map(([id, point]) => ({ id, point, handler: (payload) => { calls.push({ id, point, keys: Object.keys(payload).sort() }); return { ok: true }; } }));
  for (const hook of hooks) defaultHookRegistry.register(hook);
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const memberDir = path.join(home, 'member');
    await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
    const runtime = {
      tools: [{ name: 'fake_ping', description: '测试用', parameters: { type: 'object', properties: {} }, execute: async () => 'pong' }],
      stats: { mcpMs: 0 }, close() {},
    };
    const out = await runTurn({
      member: { id: 'm-test', name: '测试', mcp: [], model: { provider: 'x', model: 'gpt-4o-mini' } },
      memberDir, sessionId: 's-hooks', text: '打个招呼', emit: () => {},
      llm: { baseUrl: server.baseUrl, apiKey: 'test-key', model: 'gpt-4o-mini', maxTokens: 100, temperature: 0 },
      runtime,
    });
    assert.equal(out, '完成。');
    const order = calls.map((call) => call.id);
    assert.deepEqual(order, ['hook-start', 'hook-model-before', 'hook-model-after', 'hook-tool-before', 'hook-tool-after', 'hook-model-before', 'hook-model-after', 'hook-done']);
    const keysOf = (id) => calls.find((call) => call.id === id).keys;
    assert.ok(keysOf('hook-model-before').includes('messageCount'));
    assert.equal(keysOf('hook-model-before').includes('messages'), false, '不下发完整消息正文给 hook');
    assert.equal(keysOf('hook-done').includes('usage'), true);
    assert.equal(JSON.stringify(calls).includes('test-key'), false, '不含凭据');
  } finally {
    for (const hook of hooks) defaultHookRegistry.unregister(hook.id);
    await server.close();
    delete process.env.MY_AGENT_HOME;
  }
});

test('Trace：事件流 → turn/model/tool/compact span 与性能摘要；lastTurnEvents 只取最后一轮', () => {
  const events = [
    { type: 'status', phase: 'step_start', turnId: 't1', step: 1, timestamp: '2026-12-18T10:00:00.000Z' },
    { type: 'status', phase: 'step_end', turnId: 't1', step: 1, timestamp: '2026-12-18T10:00:01.000Z' },
    { type: 'tool_pending', turnId: 't1', callId: 'c1', tool: 'read', timestamp: '2026-12-18T10:00:01.100Z' },
    { type: 'tool_result', turnId: 't1', callId: 'c1', status: 'completed', ms: 50, bytes: 12, timestamp: '2026-12-18T10:00:01.200Z' },
    { type: 'status', phase: 'compacting', turnId: 't1', timestamp: '2026-12-18T10:00:01.300Z' },
    { type: 'status', phase: 'compacted', turnId: 't1', tokensBefore: 1000, tokensAfter: 400, timestamp: '2026-12-18T10:00:01.900Z' },
    { type: 'status', phase: 'step_start', turnId: 't1', step: 2, timestamp: '2026-12-18T10:00:02.000Z' },
    { type: 'status', phase: 'step_end', turnId: 't1', step: 2, timestamp: '2026-12-18T10:00:03.000Z' },
    { type: 'final', turnId: 't1', firstTokenMs: 400, durationMs: 3200, timestamp: '2026-12-18T10:00:03.200Z' },
    { type: 'status', phase: 'step_start', turnId: 't2', step: 1, timestamp: '2026-12-18T10:05:00.000Z' },
    { type: 'status', phase: 'step_end', turnId: 't2', step: 1, timestamp: '2026-12-18T10:05:02.000Z' },
  ];
  const trace = buildTrace({
    events,
    journal: { turnId: 't1', status: 'completed', startedAt: '2026-12-18T10:00:00.000Z', finishedAt: '2026-12-18T10:00:03.200Z', firstTokenMs: 400, usage: { total_tokens: 15 } },
  });
  assert.equal(trace.turnId, 't1');
  const kinds = trace.spans.map((span) => span.kind);
  assert.deepEqual(kinds.sort(), ['compact', 'model', 'model', 'tool', 'turn']);
  const modelSpans = trace.spans.filter((span) => span.kind === 'model');
  assert.deepEqual(modelSpans.map((span) => span.ms), [1000, 1000]);
  const toolSpan = trace.spans.find((span) => span.kind === 'tool');
  assert.equal(toolSpan.name, 'read');
  assert.equal(toolSpan.ms, 50);
  const compactSpan = trace.spans.find((span) => span.kind === 'compact');
  assert.equal(compactSpan.ok, true);
  assert.equal(compactSpan.tokensAfter, 400);
  assert.equal(trace.summary.modelRequests, 2);
  assert.equal(trace.summary.toolCalls, 1);
  assert.equal(trace.summary.toolFailures, 0);
  assert.equal(trace.summary.compacted, true);
  assert.equal(trace.summary.firstTokenMs, 400);
  assert.equal(trace.summary.durationMs, 3200);
  assert.equal(trace.summary.tokens.total_tokens, 15);
  // 失败工具计入 toolFailures；失败轮次带 error，不伪装成功
  const failed = buildTrace({
    events: [
      { type: 'tool_pending', turnId: 'tx', callId: 'c9', tool: 'write', timestamp: '2026-12-18T10:10:00.000Z' },
      { type: 'tool_result', turnId: 'tx', callId: 'c9', status: 'error', ms: 10, timestamp: '2026-12-18T10:10:00.010Z' },
      { type: 'final', turnId: 'tx', reason: { kind: 'error' }, error: 'LLM_TIMEOUT', timestamp: '2026-12-18T10:10:01.000Z' },
    ],
    journal: { turnId: 'tx', status: 'failed' },
  });
  assert.equal(failed.summary.toolFailures, 1);
  assert.equal(failed.summary.status, 'failed');
  // lastTurnEvents 只留最后一轮
  const last = lastTurnEvents(events);
  assert.ok(last.length > 0);
  assert.ok(last.every((event) => event.turnId === 't2'));
  // 空输入不崩
  const empty = buildTrace({ events: [], journal: null });
  assert.equal(empty.summary.modelRequests, 0);
  assert.deepEqual(empty.spans, []);
});

test('API GET /trace：从落盘事件与 Turn Journal 返回最后一轮摘要', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-trace-api-'));
  dirs.push(home);
  process.env.MY_AGENT_HOME = home;
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  const store = await import('../server/store.mjs');
  const api = await import('../server/api.mjs');
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await api.handleApi(req, res, url);
    if (!handled) { res.writeHead(404); res.end('{}'); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const member = store.createMember({ name: 'Trace委员' });
    const session = store.createSession(member, 'trace 测试');
    const dir = store.memberDir(member.id);
    await fsp.mkdir(path.join(dir, 'events'), { recursive: true });
    const lines = [
      { type: 'status', phase: 'step_start', turnId: 't-1', step: 1, timestamp: '2026-12-18T10:00:00.000Z' },
      { type: 'status', phase: 'step_end', turnId: 't-1', step: 1, timestamp: '2026-12-18T10:00:01.000Z' },
      { type: 'final', turnId: 't-1', durationMs: 1000, timestamp: '2026-12-18T10:00:01.000Z' },
    ];
    await fsp.writeFile(path.join(dir, 'events', `${session.id}.jsonl`), lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');
    const res = await fetch(`${base}/api/members/${member.id}/sessions/${session.id}/trace`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.sessionId, session.id);
    assert.equal(data.turnId, 't-1');
    assert.equal(data.summary.modelRequests, 1);
    assert.ok(data.spans.some((span) => span.kind === 'model' && span.ms === 1000));
    // 未知会话 404
    const missing = await fetch(`${base}/api/members/${member.id}/sessions/nope/trace`);
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    delete process.env.MY_AGENT_HOME;
  }
});
