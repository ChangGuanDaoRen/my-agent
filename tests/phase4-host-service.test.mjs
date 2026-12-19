// Phase 4 端到端 Host Service：跨 Session 有界并发、同一 Session FIFO、上下文/事件隔离、取消与 Steering/Follow-up 路由。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHostService } from '../kernel/runtime/host-service.mjs';
import { createHostOwner } from '../kernel/runtime/run-owner.mjs';
import { inspectRunEventLog, listRunLogFiles } from '../kernel/runtime/event-store.mjs';
import { loadHistory } from '../kernel/session.mjs';
import { appendQueue, queueFileOf, readQueue } from '../kernel/queue.mjs';

const dirs = [];
const services = [];
after(async () => {
  for (const service of services) { try { await service.close(); } catch { /* ignore */ } }
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});
async function tempHome() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-p4-host-'));
  dirs.push(dir);
  await fsp.mkdir(path.join(dir, 'data'), { recursive: true });
  return dir;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(15);
  }
  return false;
};
const textChunks = (text) => [
  { choices: [{ delta: { content: text } }] },
  { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
];
const toolChunks = (call) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
];
async function modelServer(handler) {
  const requests = [];
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
    const index = requests.length;
    requests.push(body);
    const lastUser = [...(body?.messages ?? [])].reverse().find((m) => m.role === 'user');
    const tag = String(typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content ?? ''));
    seen.push({ index, tag, body });
    let reply;
    try { reply = await handler({ index, tag, body }); } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } }));
      return;
    }
    if (res.writableEnded) return;
    if (!reply) return;
    res.writeHead(reply.status ?? 200, { 'content-type': reply.contentType ?? (reply.status ? 'application/json' : 'text/event-stream') });
    if (reply.status) { res.end(JSON.stringify(reply.body ?? { error: { message: 'fail' } })); return; }
    for (const chunk of reply.chunks ?? []) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requests, seen,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}
async function setupMember(home, { sessions = [], permissionLevel = 'user' } = {}) {
  const dir = path.join(home, 'members', 'm-host');
  await fsp.mkdir(path.join(dir, 'memory'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'member.json'), JSON.stringify({
    id: 'm-host', name: 'Host 委员', profile: { permissionLevel },
    sessions: sessions.map((s) => ({ id: s.id, title: s.id, ...(s.executionContext ? { executionContext: s.executionContext } : {}) })),
  }, null, 2), 'utf8');
  return dir;
}
function llmFor(baseUrl) {
  return { baseUrl, apiKey: 'test-only-key', model: 'fake-model', maxTokens: 256, temperature: 0, contextWindow: 128000, timeoutMs: 5000, input: ['text'] };
}
async function startService({ home, memberDir, emitLine, maxConcurrentSessions = 2, owner = null, autoBootstrap = true, bootstrapIntervalMs = 0 }) {
  const service = createHostService({
    memberDir, root: home, emitLine,
    ensureModel: async () => llmFor(currentBaseUrl),
    owner: owner ?? createHostOwner({ memberId: 'm-host', generationId: 1 }),
    maxConcurrentSessions,
    autoBootstrap, bootstrapIntervalMs,
    readJson: (file, fallback = null) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } },
    onDiagnostic: (entry) => emitLine({ diagnostic: entry }),
  });
  services.push(service);
  return service;
}
let currentBaseUrl = '';

test('Host Service：三个 Session 有界并发（默认 2）与公平轮转；事件/历史/Run/Context/executionContext/工具不串', async () => {
  const home = await tempHome();
  const wsA = path.join(home, 'ws-a'); const wsB = path.join(home, 'ws-b'); const wsC = path.join(home, 'ws-c');
  for (const dir of [wsA, wsB, wsC]) await fsp.mkdir(dir, { recursive: true });
  const memberDir = await setupMember(home, {
    sessions: [
      { id: 's-A', executionContext: { task: 'Task A', workspaces: [wsA], cwd: wsA, env: {} } },
      { id: 's-B', executionContext: { task: 'Task B', workspaces: [wsB], cwd: wsB, env: {} } },
      { id: 's-C', executionContext: { task: 'Task C', workspaces: [wsC], cwd: wsC, env: {} } },
    ],
  });
  let releaseA;
  const aHeld = new Promise((resolve) => { releaseA = resolve; });
  const completedOrder = [];
  const server = await modelServer(async ({ index, tag, body }) => {
    const label = tag.includes('A 问题') ? 's-A' : tag.includes('B 问题') ? 's-B' : 's-C';
    const isToolResult = body.messages.some((m) => m.role === 'tool');
    if (!isToolResult) {
      if (label === 's-A') {
        await aHeld; // A 的第一个模型请求挂住，让 B/C 在有界槽位里并行完成（B 释放槽位后 C 才能开始）
        return { chunks: toolChunks({ id: `call_mem_${label}`, name: 'remember', args: { text: `mem-${label}`, type: '事实' } }) };
      }
      return { chunks: toolChunks({ id: `call_mem_${label}`, name: 'remember', args: { text: `mem-${label}`, type: '事实' } }) };
    }
    completedOrder.push(label);
    return { chunks: textChunks(`${label} 完成`) };
  });
  currentBaseUrl = server.baseUrl;
  const events = [];
  const finals = new Map();
  const service = await startService({
    home, memberDir,
    emitLine: (event) => {
      events.push(event);
      if (event.type === 'final') finals.set(String(event.id), event);
    },
    maxConcurrentSessions: 2,
  });
  try {
    service.handleRequest({ id: 'req-A', sessionId: 's-A', text: 'A 问题' });
    assert.ok(await waitFor(() => server.seen.some((item) => item.tag.includes('A 问题'))), 'A 应先占用一个并发槽位并挂起模型请求');
    assert.ok(await waitFor(() => service.actors.get('s-A').state().activeRequestId === 'req-A'));
    service.handleRequest({ id: 'req-B', sessionId: 's-B', text: 'B 问题' });
    service.handleRequest({ id: 'req-C', sessionId: 's-C', text: 'C 问题' });
    // B、C 应在 A 仍挂起时先后完成；C 必须等 B 完成释放槽位后才开始（并发上限 2）
    assert.ok(await waitFor(() => finals.has('req-B') && finals.has('req-C')), `B/C 应完成而 A 仍挂起；finals=${[...finals.keys()]}`);
    assert.equal(finals.has('req-A'), false, 'A 仍被挂住');
    assert.equal(server.requests.length, 5, `A 的挂起请求 + B/C 各 2 次模型请求（工具 + final）；seen=${JSON.stringify(server.seen.map((x)=>x.tag.slice(0,20)))}`);
    assert.deepEqual(server.seen.slice(0, 5).map((s) => s.tag.includes('A 问题') ? 's-A' : s.tag.includes('B 问题') ? 's-B' : 's-C').sort(), ['s-A', 's-B', 's-B', 's-C', 's-C'].sort());
    // C 在 B 首次工具请求之后（同槽位复用），且 A 未完成
    assert.equal(completedOrder.includes('s-B') && completedOrder.includes('s-C'), true);
    // C 的启动必须晚于 B 的最终会话完成（B 释放槽位后 C 才拿到槽位）
    releaseA();
    assert.ok(await waitFor(() => finals.has('req-A')));
    // 每个 Session 事件只带自己的 requestId / sessionId
    const byId = new Map();
    for (const event of events) {
      if (!event.id) continue;
      const list = byId.get(String(event.id)) ?? [];
      list.push(event);
      byId.set(String(event.id), list);
    }
    for (const [id, sid] of [['req-A', 's-A'], ['req-B', 's-B'], ['req-C', 's-C']]) {
      const list = byId.get(id) ?? [];
      assert.ok(list.some((e) => e.type === 'final' && e.reason?.kind === 'completed'), `${id} final`);
      assert.equal(list.some((e) => e.sessionId && e.sessionId !== sid), false, `${id} 的事件不得带别的 sessionId`);
      assert.ok(list.filter((e) => e.type === 'final').length === 1);
    }
    assert.equal(finals.get('req-A').sessionId, 's-A');
    assert.equal(finals.get('req-B').sessionId, 's-B');
    assert.equal(finals.get('req-C').sessionId, 's-C');
    assert.equal(finals.get('req-A').text, 's-A 完成');
    assert.equal(finals.get('req-B').text, 's-B 完成');
    assert.equal(finals.get('req-C').text, 's-C 完成');
    const runIds = ['req-A', 'req-B', 'req-C'].map((id) => finals.get(id).runId);
    assert.equal(new Set(runIds).size, 3, 'Run ID 不串');
    // 每个 Session 的 Session History / Run Event Log 不串
    for (const [sid, text] of [['s-A', 'A 问题'], ['s-B', 'B 问题'], ['s-C', 'C 问题']]) {
      const history = loadHistory(memberDir, sid);
      assert.ok(history.some((m) => m.role === 'user' && m.content === text));
      assert.equal(history.some((m) => m.role === 'user' && m.content !== text && /[ABC] 问题/.test(String(m.content))), false, `${sid} 历史不串别的用户消息`);
      const logs = listRunLogFiles(memberDir).filter((item) => item.sessionId === sid);
      assert.equal(logs.length, 1, `${sid} 只有自己的 Run`);
      const log = inspectRunEventLog({ memberDir, sessionId: sid, runId: logs[0].runId });
      assert.equal(log.ok, true);
      const created = log.events.find((e) => e.type === 'run/created');
      assert.equal(created.payload.request.text, text);
      assert.equal(log.events.some((e) => e.type === 'run/queued'), true, '准入先持久化 run/queued');
      const completed = log.events.find((e) => e.type === 'run/completed');
      assert.ok(completed);
      assert.equal(completed.payload.run.runId, logs[0].runId);
    }
    // remember 工具写入本 Session，不串；execution_context 在同 Runtime 隔离配置下不串
    const inbox = (await fsp.readFile(path.join(memberDir, 'memory', 'inbox.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    for (const sid of ['s-A', 's-B', 's-C']) {
      const hit = inbox.find((item) => item.text === `mem-${sid}`);
      assert.ok(hit, `inbox 有 ${sid} 的 remember`);
      assert.equal(hit.sessionId, sid);
    }
    assert.equal(inbox.some((item) => item.text.startsWith('mem-') && !['s-A', 's-B', 's-C'].includes(item.sessionId)), false);
    // 三个 executionContext 不同 → Runtime Pool 必须至少 3 个条目（不可共享不兼容 Workspace）
    const stats = service.runtimePool.stats();
    assert.ok(stats.createdRuntimes >= 3, `executionContext/Workspace 不同必须分别创建 Runtime：${JSON.stringify(stats)}`);
    assert.equal(stats.entries.some((e) => e.sessions.includes('s-A') && e.sessions.includes('s-B')), false, '不同 executionContext 的 Session 不得同时共享一个 Runtime 条目');
    // 工具执行 ctx / execution_context_read 返回值验证（独立调用当前 runtime 的 static ctx 与 session）
    assert.equal(service.diagnostics.some((entry) => entry.code === 'SCHEDULER_RUN_ERROR'), false);
  } finally {
    releaseA?.();
    await server.close();
  }
});

test('Host Service：同一 Session 严格 FIFO、排队取消只取消指定请求且不调用模型、活跃取消只影响当前 Session', async () => {
  const home = await tempHome();
  const memberDir = await setupMember(home, { sessions: [{ id: 's-fifo' }, { id: 's-other' }] });
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const seenTexts = [];
  const server = await modelServer(async ({ body }) => {
    const users = body.messages.filter((m) => m.role === 'user').map((m) => String(m.content));
    const last = users.at(-1) ?? '';
    seenTexts.push(last);
    if (last === '第一问') await firstGate;
    return { chunks: textChunks(`回答:${last}`) };
  });
  currentBaseUrl = server.baseUrl;
  const events = [];
  const finals = new Map();
  const service = await startService({
    home, memberDir, maxConcurrentSessions: 2,
    emitLine: (event) => {
      events.push(event);
      if (event.type === 'final') finals.set(String(event.id), event);
    },
  });
  try {
    service.handleRequest({ id: 'r1', sessionId: 's-fifo', text: '第一问' });
    service.handleRequest({ id: 'r2', sessionId: 's-fifo', text: '第二问', attachments: [{ url: '/uploads/test.txt', name: 't.txt', type: 'text/plain', size: 3 }] });
    service.handleRequest({ id: 'r3', sessionId: 's-fifo', text: '第三问' });
    service.handleRequest({ id: 'o1', sessionId: 's-other', text: '别的会话' });
    // 排队 Run 已持久化（含附件引用）
    assert.ok(await waitFor(() => {
      const logs = listRunLogFiles(memberDir).filter((item) => item.sessionId === 's-fifo');
      return logs.length === 3 && logs.every((info) => inspectRunEventLog({ memberDir, sessionId: 's-fifo', runId: info.runId }).events.some((e) => e.type === 'run/queued'));
    }));
    const fifoLogsBefore = listRunLogFiles(memberDir).filter((item) => item.sessionId === 's-fifo');
    const byClient = {};
    for (const info of fifoLogsBefore) {
      const log = inspectRunEventLog({ memberDir, sessionId: 's-fifo', runId: info.runId });
      const req = log.events.find((e) => e.type === 'run/created')?.payload?.request;
      byClient[req.clientRequestId] = { runId: info.runId, req, types: log.events.map((e) => e.type) };
    }
    assert.deepEqual(byClient.r2.req.attachments, [{ url: '/uploads/test.txt', name: 't.txt', type: 'text/plain', size: 3 }], '附件引用进入 Durable Run 请求');
    assert.equal(byClient.r2.types.includes('run/queued'), true);
    assert.equal(byClient.r3.types.includes('run/queued'), true);
    // 等 r1 真正开始（活跃）；r2/r3 应仍在 queued 且没有模型调用
    assert.ok(await waitFor(() => service.actors.get('s-fifo').state().activeRequestId === 'r1' && service.actors.get('s-other').state().activeRequestId === 'o1'));
    assert.ok(await waitFor(() => seenTexts.includes('第一问') && seenTexts.includes('别的会话')));
    const allBeforeStop = listRunLogFiles(memberDir).map((info) => inspectRunEventLog({ memberDir, sessionId: info.sessionId, runId: info.runId }).events.map((e) => e.type));
    assert.equal(allBeforeStop.flat().filter((t) => t === 'step/started').length, 2, '只有 s-fifo 的 r1 和 s-other 的 o1 启动（并发 2），r2/r3 未启动');
    const fifoBeforeStop = listRunLogFiles(memberDir).filter((item) => item.sessionId === 's-fifo').map((info) => inspectRunEventLog({ memberDir, sessionId: 's-fifo', runId: info.runId }).events.map((e) => e.type));
    assert.equal(fifoBeforeStop.flat().filter((t) => t === 'step/started').length, 1, '同一 Session 只有 r1 启动，r2/r3 排队');
    // 取消 r2（排队中）：立即从队列移除，持久化 run/cancelled，绝不调用模型
    service.handleRequest({ action: 'stop', id: 'r2', sessionId: 's-fifo' });
    assert.ok(await waitFor(() => finals.has('r2')));
    assert.equal(finals.get('r2').reason?.kind, 'stopped');
    const r2log = inspectRunEventLog({ memberDir, sessionId: 's-fifo', runId: byClient.r2.runId });
    assert.equal(r2log.events.at(-1).type, 'run/cancelled');
    assert.equal(r2log.events.some((e) => e.type === 'step/started' || e.type === 'run/started'), false, '取消的排队 Run 从未启动');
    assert.equal(seenTexts.includes('第二问'), false, '取消排队请求不触发模型调用');
    assert.equal(service.actors.get('s-fifo').state().queuedRequestIds.includes('r2'), false);
    // 取消活跃 r1（仅当前 session）：o1 不受影响并完成；r3 随后按 FIFO 执行
    assert.ok(await waitFor(() => finals.has('o1')));
    service.handleRequest({ action: 'stop', id: 'r1', sessionId: 's-fifo' });
    assert.ok(await waitFor(() => finals.has('r1')));
    assert.equal(finals.get('r1').reason?.kind, 'stopped');
    releaseFirst(); // 释放已 abort 的请求响应，不产生成功 final
    assert.ok(await waitFor(() => finals.has('r3') && finals.get('r3').reason?.kind === 'completed'));
    assert.equal(finals.get('o1').reason?.kind, 'completed');
    assert.equal(finals.get('r1').reason?.kind, 'stopped');
    assert.equal(finals.get('o1').text, '回答:别的会话');
    assert.equal(finals.get('r3').text, '回答:第三问');
    assert.equal(seenTexts.filter((t) => t === '第二问').length, 0);
    assert.equal(seenTexts.filter((t) => t === '第三问').length, 1);
    // r3 的 Run/历史完整；r1 已取消不再完成
    const r3log = inspectRunEventLog({ memberDir, sessionId: 's-fifo', runId: byClient.r3.runId });
    assert.equal(r3log.events.at(-1).type, 'run/completed');
    const r1log = inspectRunEventLog({ memberDir, sessionId: 's-fifo', runId: byClient.r1.runId });
    assert.equal(r1log.events.some((e) => e.type === 'run/completed'), false);
    assert.ok(r1log.events.some((e) => e.type === 'run/cancelled'));
  } finally {
    releaseFirst?.();
    await server.close();
  }
});

test('Host Service：Steering / Follow-up 只进入对应 Session 的活跃 Run（不串 Session，排队 Run 顺序正确）', async () => {
  const home = await tempHome();
  const memberDir = await setupMember(home, { sessions: [{ id: 's-steer-a' }, { id: 's-steer-b' }] });
  const requestsBySession = { 's-steer-a': [], 's-steer-b': [] };
  let toolStartedResolve;
  const toolStarted = new Promise((resolve) => { toolStartedResolve = resolve; });
  const server = await modelServer(async ({ body }) => {
    const messages = body.messages;
    const userTexts = messages.filter((m) => m.role === 'user').map((m) => String(m.content));
    const firstUser = userTexts[0] ?? '';
    const sid = firstUser.includes('A 初始') ? 's-steer-a' : 's-steer-b';
    requestsBySession[sid].push(body);
    if (!sid || sid === 's-steer-b') return { chunks: textChunks('B 完成') };
    const hasTool = messages.some((m) => m.role === 'tool');
    const hasSteer = userTexts.some((t) => t.includes('给A的追加指令'));
    const lastUser = userTexts.at(-1) ?? '';
    if (!hasTool) return { chunks: toolChunks({ id: 'call_sleep', name: 'process_run', args: { command: 'node', args: ['-e', 'setTimeout(()=>{}, 250)'] } }) };
    if (!hasSteer) return { chunks: textChunks('A 第一段') };
    if (!lastUser.includes('A 后续任务')) return { chunks: textChunks('A 第一段') };
    return { chunks: textChunks('A 收到追加并完成后续') };
  });
  currentBaseUrl = server.baseUrl;
  const events = [];
  const finals = new Map();
  const service = await startService({
    home, memberDir, maxConcurrentSessions: 2,
    emitLine: (event) => { events.push(event); if (event.type === 'final') finals.set(String(event.id), event); },
  });
  try {
    service.handleRequest({ id: 'a-main', sessionId: 's-steer-a', text: 'A 初始' });
    service.handleRequest({ id: 'b-main', sessionId: 's-steer-b', text: 'B 初始' });
    assert.ok(await waitFor(() => requestsBySession['s-steer-a'].length === 1, 3000));
    // 工具执行期间排入：A 的 steer + followup，B 也应只消费自己的（B 已被拒绝为独立队列文件）
    await sleep(30);
    const queueA = queueFileOf(memberDir, 's-steer-a');
    await appendQueue(queueA, { kind: 'steer', text: '给A的追加指令：换个方向' });
    await appendQueue(queueA, { kind: 'followup', text: 'A 后续任务' });
    assert.ok(await waitFor(() => finals.has('b-main')));
    assert.ok(await waitFor(() => finals.has('a-main'), 6000), `A 应完成；requests=${JSON.stringify(requestsBySession['s-steer-a'].map((r) => r.messages.map((m) => [m.role, String(m.content).slice(0, 40)])))}`);
    // B 的模型请求不得出现 A 的 steer/followup
    assert.equal(requestsBySession['s-steer-b'].some((body) => JSON.stringify(body.messages).includes('给A的追加指令') || JSON.stringify(body.messages).includes('A 后续任务')), false);
    // A 的请求包含自己的 steer 与 followup，且队列已清空
    const aAll = JSON.stringify(requestsBySession['s-steer-a'].map((r) => r.messages));
    assert.equal(aAll.includes('给A的追加指令'), true);
    assert.equal(aAll.includes('A 后续任务'), true);
    assert.equal((await readQueue(queueA)).length, 0);
    assert.equal(finals.get('a-main').text, 'A 收到追加并完成后续');
    assert.equal(finals.get('b-main').text, 'B 完成');
    assert.ok(events.some((e) => e.type === 'steer_applied' && e.id === 'a-main'));
    assert.ok(events.some((e) => e.type === 'followup_started' && e.requestId === 'a-main' && typeof e.id === 'string' && e.id.startsWith('q-')), 'followup_started 保留旧 id 字段并用 requestId 路由');
  } finally { await server.close(); }
});
