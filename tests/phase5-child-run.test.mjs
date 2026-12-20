// Phase 5.4/5.5：Child Run 生命周期（真实 HostService + Scheduler/SessionActor + 真实文件系统）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHostService } from '../kernel/runtime/host-service.mjs';
import { createHostOwner } from '../kernel/runtime/run-owner.mjs';
import { loadRunState } from '../kernel/runtime/run-state.mjs';
import { listRunLogFiles, inspectRunEventLog } from '../kernel/runtime/event-store.mjs';
import { loadHistory } from '../kernel/session.mjs';

const dirs = [];
const services = [];
const servers = [];
after(async () => {
  for (const service of services) { try { await service.close(); } catch {} }
  for (const server of servers) { try { await server.close(); } catch {} }
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (fn, ms = 30000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(15); }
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
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const index = requests.length;
    requests.push(body);
    let reply;
    try { reply = await handler({ index, body }); } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } }));
      return;
    }
    if (res.writableEnded) return;
    if (reply.status) {
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body ?? { error: { message: 'model failed' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply.chunks ?? []) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const handle = {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
  servers.push(handle);
  return handle;
}
const llmFor = (baseUrl) => ({ baseUrl, apiKey: 'test-only-key', model: 'fake-model', maxTokens: 256, temperature: 0, contextWindow: 128000, timeoutMs: 5000, input: ['text'] });
function lastUserText(body) {
  const user = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user');
  return typeof user?.content === 'string' ? user.content : JSON.stringify(user?.content ?? '');
}
async function setupHome(name) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), `myagent-p5-child-${name}-`));
  dirs.push(home);
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  const ws = path.join(home, 'ws'); await fsp.mkdir(ws, { recursive: true });
  const memberDir = path.join(home, 'members', 'm-child');
  await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  await fsp.writeFile(path.join(memberDir, 'member.json'), JSON.stringify({
    id: 'm-child', name: '子任务测试委员', workspaceMode: 'unbound',
    profile: { permissionLevel: 'user', profileRevision: 1 },
    sessions: [{ id: 's-parent', title: '父会话', executionContext: { workspaces: [ws], cwd: ws, env: {} } }],
  }), 'utf8');
  return { home, memberDir, ws };
}
function startService({ home, memberDir, baseUrl, generation = 1, bootstrapIntervalMs = 0 }) {
  const events = [];
  const service = createHostService({
    memberDir, root: home, emitLine: (e) => events.push(e),
    ensureModel: async () => llmFor(baseUrl),
    owner: createHostOwner({ memberId: 'm-child', generationId: generation }),
    maxConcurrentSessions: 2, autoBootstrap: true, bootstrapIntervalMs,
    readJson: (file, fallback = null) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } },
    onDiagnostic: () => {},
  });
  services.push(service);
  return { service, events };
}

test('Child Run 正常生命周期：显式委派 → Parent waiting/child_run → 独立子 Session/Event Log/Result → Parent Observation/Resume 完成', async () => {
  const { home, memberDir } = await setupHome('basic');
  const childRequests = [];
  const parentRequests = [];
  const server = await modelServer(async ({ body }) => {
    const last = [...body.messages].reverse().find((m) => m.role === 'user');
    const text = typeof last?.content === 'string' ? last.content : '';
    const toolMsgs = body.messages.filter((m) => m.role === 'tool');
    if (text.includes('父任务：检查')) {
      parentRequests.push(body);
      if (toolMsgs.length === 0) {
        return { chunks: toolChunks({ id: 'call_child_1', name: 'child_run', args: {
          objective: '独立子任务：汇总两行', input: { lines: ['a', 'b'] }, contextRefs: ['artifact:ref-1'],
          expectedOutput: { format: 'json' }, allowedCapabilities: [],
        } }) };
      }
      const childMsg = toolMsgs.find((m) => m.tool_call_id === 'call_child_1');
      assert.ok(childMsg, '父模型必须收到 child_run 的 tool 消息');
      const parsed = JSON.parse(String(childMsg.content));
      assert.equal(parsed.status, 'completed');
      assert.equal(parsed.summary, '子任务结果：a+b');
      return { chunks: textChunks('父任务完成，收到子结果') };
    }
    if (text.includes('独立子任务：汇总两行')) {
      childRequests.push(body);
      // 子 Run 只有自己的显式输入，不应包含父用户消息/父历史
      assert.notEqual(body.messages.some((m) => JSON.stringify(m.content ?? '').includes('父任务：检查')), true, 'Child Run 不得复制父 Session 历史');
      assert.ok(text.includes('"lines":["a","b"]'));
      assert.ok(text.includes('artifact:ref-1'));
      assert.ok(text.includes('允许能力：（无工具能力'));
      assert.equal(body.messages.filter((m) => m.role === 'user').length, 1);
      return { chunks: textChunks('子任务结果：a+b') };
    }
    return { chunks: textChunks('未知请求') };
  });
  const { service, events } = startService({ home, memberDir, baseUrl: server.baseUrl });
  await service.startupBarrier;
  service.handleRequest({ id: 'req-parent', sessionId: 's-parent', text: '父任务：检查两个文件' });
  assert.ok(await waitFor(() => {
    const runs = listRunLogFiles(memberDir);
    return runs.length === 2 && runs.every((item) => {
      const state = loadRunState({ memberDir, sessionId: item.sessionId, runId: item.runId });
      return state.ok && state.run.status === 'completed';
    });
  }), `父/子 Run 都应完成；runs=${JSON.stringify(listRunLogFiles(memberDir).map((i) => [i.sessionId, i.runId]))} parent=${JSON.stringify((()=>{const i=listRunLogFiles(memberDir)[0];const st=loadRunState({memberDir,sessionId:i.sessionId,runId:i.runId});return {run:st.run,events:st.log.events.map(e=>e.type),childReqs:st.projection.childRequests};})())} diag=${JSON.stringify(service.diagnostics.slice(-8))} finals=${JSON.stringify(events.slice(-6))}`);
  const runs = listRunLogFiles(memberDir);
  const parentInfo = runs.find((item) => item.sessionId === 's-parent');
  const childInfo = runs.find((item) => item.sessionId !== 's-parent');
  assert.ok(parentInfo && childInfo, 'Child Run 必须使用独立子 Session ID');
  assert.notEqual(childInfo.sessionId, parentInfo.sessionId);
  assert.notEqual(childInfo.runId, parentInfo.runId);
  const parent = loadRunState({ memberDir, sessionId: parentInfo.sessionId, runId: parentInfo.runId });
  const child = loadRunState({ memberDir, sessionId: childInfo.sessionId, runId: childInfo.runId });
  assert.equal(parent.run.status, 'completed');
  assert.equal(parent.run.kind, 'primary');
  assert.equal(child.run.kind, 'child');
  assert.equal(child.run.parentRunId, parent.run.runId);
  assert.ok(child.run.parentStepId);
  assert.equal(child.run.childRequestId, parent.projection.childRequestOrder[0]);
  const childReq = parent.projection.childRequests[child.run.childRequestId];
  assert.equal(childReq.status, 'completed');
  assert.equal(childReq.childRunId, child.run.runId);
  assert.equal(childReq.parentRunId, parent.run.runId);
  assert.equal(childReq.parentStepId, child.run.parentStepId);
  const childResult = parent.projection.childResults[child.run.runId];
  assert.equal(childResult.status, 'completed');
  assert.equal(childResult.summary, '子任务结果：a+b');
  assert.equal(childResult.parentRunId, parent.run.runId);
  assert.equal(childResult.requestId, childReq.requestId);
  const obs = parent.projection.observations[parent.projection.observationOrder.at(-1)];
  assert.equal(obs.kind, 'child_result');
  assert.equal(obs.payload.childRunId, child.run.runId);
  assert.equal(obs.payload.status, 'completed');
  assert.equal(obs.payload.text.includes('子任务结果：a+b'), true);
  const parentEvents = inspectRunEventLog({ memberDir, sessionId: parentInfo.sessionId, runId: parentInfo.runId }).events.map((e) => e.type);
  assert.ok(parentEvents.includes('child/requested'));
  assert.ok(parentEvents.includes('interruption/created'));
  assert.ok(parentEvents.includes('run/waiting'));
  assert.ok(parentEvents.includes('child/result_recorded'));
  assert.ok(parentEvents.includes('interruption/resolved'));
  assert.ok(parentEvents.includes('run/resume_requested'));
  assert.ok(parentEvents.includes('run/resumed'));
  assert.ok(parentEvents.includes('run/completed'));
  assert.equal(parentEvents.filter((e) => e === 'run/started').length, 1);
  const childEvents = inspectRunEventLog({ memberDir, sessionId: childInfo.sessionId, runId: childInfo.runId }).events.map((e) => e.type);
  assert.ok(childEvents.includes('run/created'));
  assert.ok(childEvents.includes('run/started'));
  assert.ok(childEvents.includes('run/completed'));
  assert.ok(fs.existsSync(path.join(memberDir, 'runs', childInfo.sessionId, childInfo.runId, 'child-result.json')), true);
  assert.ok(fs.existsSync(path.join(memberDir, 'runs', parentInfo.sessionId, parentInfo.runId, 'interruptions')), true);
  // 父子 Session History 独立：父历史不进入子文件，子结果通过 tool/observation 回父
  const childHistory = loadHistory(memberDir, childInfo.sessionId);
  assert.equal(childHistory.some((m) => String(m.content ?? '').includes('父任务：检查')), false);
  assert.equal(childHistory.some((m) => m.role === 'assistant' && m.content === '子任务结果：a+b'), true);
  const parentHistory = loadHistory(memberDir, parentInfo.sessionId);
  assert.equal(parentHistory.filter((m) => m.role === 'tool' && m.tool_call_id === 'call_child_1').length, 1);
  assert.ok(parentHistory.some((m) => m.role === 'assistant' && m.content === '父任务完成，收到子结果'));
  assert.equal(parentRequests.length, 2);
  assert.equal(childRequests.length, 1);
  // Child 没有创建新委员文件
  assert.equal(fs.existsSync(path.join(memberDir, 'member.json')), true);
  await server.close();
});

test('Child Run 能力白名单与失败：子工具不在 allowedCapabilities 不派发；子失败交付 failed ChildResult，父决定继续完成', async () => {
  const { home, memberDir, ws } = await setupHome('failure');
  const outFile = path.join(ws, 'child-should-not-write.txt');
  const server = await modelServer(async ({ body }) => {
    const last = [...body.messages].reverse().find((m) => m.role === 'user');
    const text = typeof last?.content === 'string' ? last.content : '';
    if (text.includes('父失败测试')) {
      const toolMsgs = body.messages.filter((m) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        return { chunks: toolChunks({ id: 'call_child_fail', name: 'child_run', args: {
          objective: '子任务会失败且不能写文件', allowedCapabilities: ['read'], input: { x: 1 },
        } }) };
      }
      const parsed = JSON.parse(String(toolMsgs.find((m) => m.tool_call_id === 'call_child_fail').content));
      assert.equal(parsed.status, 'failed');
      assert.equal(JSON.stringify(parsed.error).includes('LLM_HTTP_500') || JSON.stringify(parsed.error).includes('failed'), true);
      return { chunks: textChunks('父已收到子失败并继续') };
    }
    if (text.includes('子任务会失败且不能写文件')) {
      // 子模型先尝试 write（不在 allowedCapabilities=['read']），不得执行；然后模型请求失败
      const toolMsgs = body.messages.filter((m) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        return { chunks: toolChunks({ id: 'call_child_write_denied', name: 'write', args: { file_path: outFile, content: 'bad' } }) };
      }
      assert.equal(toolMsgs.some((m) => String(m.content).includes('TOOL_POLICY_DENIED') || String(m.content).includes('没有这个工具')), true);
      return { status: 500, body: { error: { message: 'LLM_HTTP_500: child model failed' } } };
    }
    return { chunks: textChunks('未知') };
  });
  const { service, events } = startService({ home, memberDir, baseUrl: server.baseUrl });
  await service.startupBarrier;
  service.handleRequest({ id: 'req-fail-parent', sessionId: 's-parent', text: '父失败测试' });
  const assertDone = await waitFor(() => {
    const runs = listRunLogFiles(memberDir);
    return runs.length === 2 && runs.every((item) => ['completed', 'failed'].includes(loadRunState({ memberDir, sessionId: item.sessionId, runId: item.runId }).run?.status));
  });
  if (!assertDone) {
    const snapshot = listRunLogFiles(memberDir).map((i) => {
      const st = loadRunState({ memberDir, sessionId: i.sessionId, runId: i.runId });
      return [i.sessionId, i.runId, st.run?.status, st.log?.events?.map((e) => e.type).slice(-8)];
    });
    const finals = events.filter((e) => e.type === 'final' || (e.type === 'status' && e.phase === 'child_schedule_failed')).slice(-8);
    assert.fail(`父子 Run 应到达终态（父 completed / 子 failed） runs=${JSON.stringify(snapshot)} diag=${JSON.stringify(service.diagnostics.slice(-8))} events=${JSON.stringify(finals)}`);
  }
  const parentInfo = listRunLogFiles(memberDir).find((item) => item.sessionId === 's-parent');
  const childInfo = listRunLogFiles(memberDir).find((item) => item.sessionId !== 's-parent');
  const parent = loadRunState({ memberDir, sessionId: parentInfo.sessionId, runId: parentInfo.runId });
  const child = loadRunState({ memberDir, sessionId: childInfo.sessionId, runId: childInfo.runId });
  assert.equal(parent.run.status, 'completed');
  assert.equal(child.run.status, 'failed');
  assert.equal(fs.existsSync(outFile), false, 'allowedCapabilities 外工具不得派发');
  assert.equal(fs.existsSync(path.join(memberDir, 'runs', childInfo.sessionId, childInfo.runId, 'child-result.json')), true);
  const result = parent.projection.childResults[child.run.runId];
  assert.equal(result.status, 'failed');
  assert.ok(result.error);
  assert.equal(parent.projection.childRequests[child.run.childRequestId].status, 'failed');
  const obs = parent.projection.observations[parent.projection.observationOrder.at(-1)];
  assert.equal(obs.kind, 'child_result');
  assert.equal(obs.payload.resultStatus, 'failed');
  assert.ok(loadHistory(memberDir, parentInfo.sessionId).some((m) => m.role === 'assistant' && m.content === '父已收到子失败并继续'));
  await server.close();
});
