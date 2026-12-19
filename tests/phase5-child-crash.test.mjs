// Phase 5.5 真实子进程崩溃恢复：Parent waiting/child_run + Child running 时 Host SIGKILL，
// 新 Host 经 Phase 4 Recovery Bootstrap 恢复 Child Run，ChildResult 经统一 Resume 恢复 Parent Run（原 Run ID）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadRunState } from '../kernel/runtime/run-state.mjs';
import { inspectRunEventLog, listRunLogFiles } from '../kernel/runtime/event-store.mjs';
import { inspectRunOwnership } from '../kernel/runtime/run-owner.mjs';
import { loadHistory } from '../kernel/session.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAIN = path.join(HERE, '..', 'kernel', 'main.mjs');
const dirs = []; const children = []; const servers = [];
after(async () => {
  for (const child of children) { try { child.kill('SIGKILL'); } catch {} }
  for (const server of servers) { try { await server.close(); } catch {} }
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (fn, ms = 12000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(20); }
  return false;
};
const textChunks = (text) => [
  { choices: [{ delta: { content: text } }] },
  { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } },
];
const toolChunks = (call) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } },
];
async function modelServer(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
    const lastUser = [...(body?.messages ?? [])].reverse().find((m) => m.role === 'user');
    const tag = String(typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content ?? ''));
    requests.push({ body, tag });
    let reply;
    try { reply = await handler({ index: requests.length - 1, tag, body, res }); } catch (error) {
      if (!res.destroyed) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })); }
      return;
    }
    if (!reply || res.destroyed || res.writableEnded) return;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply.chunks ?? []) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const handle = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }) };
  servers.push(handle);
  return handle;
}
function spawnKernelHost({ home, memberDir, generation }) {
  const child = spawn(process.execPath, [MAIN, '--serve'], {
    cwd: home,
    env: {
      ...process.env, MY_AGENT_HOME: home, MY_AGENT_MEMBER_DIR: memberDir,
      MY_AGENT_HOST_GENERATION: String(generation), MY_AGENT_HOST_ID: `host-child-crash-gen-${generation}`,
      MY_AGENT_MAX_CONCURRENT_SESSIONS: '3',
    },
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  children.push(child);
  let stderr = '';
  const events = [];
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n'); buffer = lines.pop() ?? '';
    for (const line of lines) { if (!line.trim()) continue; try { events.push(JSON.parse(line)); } catch {} }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-6000); });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return { child, events, exited, send(req) { child.stdin.write(`${JSON.stringify(req)}\n`); }, closeInput() { try { child.stdin.end(); } catch {} }, get stderr() { return stderr; } };
}

test('真实 Host SIGKILL：Parent waiting/child_run + Child running → 新 Host 恢复 Child、ChildResult 统一 Resume Parent（原 Run ID/历史不重复）', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-p5-child-crash-'));
  dirs.push(home);
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  const ws = path.join(home, 'ws'); await fsp.mkdir(ws, { recursive: true });
  const memberDir = path.join(home, 'members', 'm-child-crash');
  await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  await fsp.writeFile(path.join(memberDir, 'member.json'), JSON.stringify({
    id: 'm-child-crash', name: '子崩溃委员', workspaceMode: 'unbound',
    profile: { permissionLevel: 'user', profileRevision: 1 },
    sessions: [{ id: 's-parent', title: '父会话', executionContext: { workspaces: [ws], cwd: ws, env: {} } }],
  }), 'utf8');
  let phase = 'old';
  const held = [];
  const server = await modelServer(async ({ tag, body, res }) => {
    const toolMsgs = body.messages.filter((m) => m.role === 'tool');
    if (tag.includes('父崩溃测试')) {
      if (toolMsgs.length === 0) {
        return { chunks: toolChunks({ id: 'call_crash_child', name: 'child_run', args: { objective: '子崩溃测试', input: { from: 'parent' }, allowedCapabilities: [] } }) };
      }
      const parsed = JSON.parse(String(toolMsgs.find((m) => m.tool_call_id === 'call_crash_child').content));
      assert.equal(parsed.status, 'completed');
      assert.equal(parsed.summary, '子崩溃恢复完成');
      return { chunks: textChunks('父崩溃恢复完成') };
    }
    if (tag.includes('子崩溃测试')) {
      if (phase === 'old') {
        return await new Promise((resolve) => { held.push(() => resolve(null)); res.on('close', () => resolve(null)); });
      }
      return { chunks: textChunks('子崩溃恢复完成') };
    }
    return { chunks: textChunks('未知') };
  });
  await fsp.writeFile(path.join(home, 'models.json'), JSON.stringify({
    default: { provider: 'local', model: 'fake' },
    providers: { local: { baseURL: server.baseUrl, apiKey: 'test-only-key', models: [{ id: 'fake' }] } },
  }), 'utf8');
  const host1 = spawnKernelHost({ home, memberDir, generation: 1 });
  host1.send({ id: 'req-parent-crash', sessionId: 's-parent', text: '父崩溃测试' });
  assert.ok(await waitFor(() => server.requests.some((r) => r.tag.includes('子崩溃测试'))), 'Child Run 应已进入模型请求（被挂住）');
  assert.ok(await waitFor(() => listRunLogFiles(memberDir).length === 2 && listRunLogFiles(memberDir).every((info) => {
    const st = loadRunState({ memberDir, sessionId: info.sessionId, runId: info.runId });
    return st.ok && (st.run.status === 'waiting' || st.run.status === 'running');
  })), `父 waiting/child_run + 子 running 落盘；logs=${JSON.stringify(listRunLogFiles(memberDir).map((i) => i.sessionId))} stderr=${host1.stderr.slice(-1000)}`);
  const runsBefore = listRunLogFiles(memberDir);
  const parentInfo = runsBefore.find((i) => i.sessionId === 's-parent');
  const childInfo = runsBefore.find((i) => i.sessionId !== 's-parent');
  assert.ok(parentInfo && childInfo && childInfo.sessionId !== parentInfo.sessionId);
  const parentBefore = loadRunState({ memberDir, sessionId: parentInfo.sessionId, runId: parentInfo.runId });
  const childBefore = loadRunState({ memberDir, sessionId: childInfo.sessionId, runId: childInfo.runId });
  assert.equal(parentBefore.run.status, 'waiting');
  assert.equal(parentBefore.run.waitingReason, 'child_run');
  assert.equal(childBefore.run.status, 'running');
  assert.equal(childBefore.run.kind, 'child');
  assert.equal(childBefore.run.parentRunId, parentBefore.run.runId);
  assert.equal(inspectRunOwnership({ memberDir, sessionId: childInfo.sessionId, runId: childInfo.runId }).owner.pid, host1.child.pid);
  const parentRunId = parentBefore.run.runId;
  const childRunId = childBefore.run.runId;
  // 真杀 Host：父子都在同一 Host 进程内，Owner PID 失效
  host1.child.kill('SIGKILL');
  const exitInfo = await host1.exited;
  assert.ok(exitInfo.signal === 'SIGKILL' || exitInfo.code !== 0);
  for (const release of held.splice(0)) release();
  assert.ok(await waitFor(() => inspectRunOwnership({ memberDir, sessionId: childInfo.sessionId, runId: childInfo.runId }).state === 'dead'));
  phase = 'new';
  const host2 = spawnKernelHost({ home, memberDir, generation: 2 });
  assert.ok(await waitFor(() => {
    const p = loadRunState({ memberDir, sessionId: parentInfo.sessionId, runId: parentRunId });
    const c = loadRunState({ memberDir, sessionId: childInfo.sessionId, runId: childRunId });
    return p.ok && c.ok && p.run.status === 'completed' && c.run.status === 'completed';
  }, 15000), `新 Host 应恢复子并恢复父：parent=${JSON.stringify(loadRunState({ memberDir, sessionId: parentInfo.sessionId, runId: parentRunId }).run)} child=${JSON.stringify(loadRunState({ memberDir, sessionId: childInfo.sessionId, runId: childRunId }).run)} events=${JSON.stringify(listRunLogFiles(memberDir).map((i) => [i.sessionId, inspectRunEventLog({ memberDir, sessionId: i.sessionId, runId: i.runId }).events.map((e) => e.type)]))} stderr=${host2.stderr.slice(-2000)}`);
  assert.equal(listRunLogFiles(memberDir).length, 2, '恢复不得创建第二个 Parent/Child Run');
  const parentAfter = loadRunState({ memberDir, sessionId: parentInfo.sessionId, runId: parentRunId });
  const childAfter = loadRunState({ memberDir, sessionId: childInfo.sessionId, runId: childRunId });
  assert.equal(parentAfter.run.runId, parentRunId);
  assert.equal(childAfter.run.runId, childRunId);
  const childEvents = inspectRunEventLog({ memberDir, sessionId: childInfo.sessionId, runId: childRunId }).events.map((e) => e.type);
  assert.ok(childEvents.includes('run/interrupted'));
  assert.ok(childEvents.includes('recovery/applied'));
  assert.ok(childEvents.includes('run/resumed'));
  assert.ok(childEvents.includes('run/completed'));
  const parentEvents = inspectRunEventLog({ memberDir, sessionId: parentInfo.sessionId, runId: parentRunId }).events.map((e) => e.type);
  assert.ok(parentEvents.includes('child/result_recorded'));
  assert.ok(parentEvents.includes('interruption/resolved'));
  assert.ok(parentEvents.includes('run/resume_requested'));
  assert.ok(parentEvents.includes('run/resumed'));
  assert.ok(parentEvents.includes('run/completed'));
  assert.equal(parentEvents.filter((e) => e === 'run/completed').length, 1);
  assert.equal(parentAfter.projection.childResults[childRunId].status, 'completed');
  assert.equal(parentAfter.projection.childResults[childRunId].summary, '子崩溃恢复完成');
  assert.ok(parentAfter.projection.observationOrder.some((id) => parentAfter.projection.observations[id].kind === 'child_result'));
  const parentHistory = loadHistory(memberDir, parentInfo.sessionId);
  assert.equal(parentHistory.filter((m) => m.role === 'user' && m.content === '父崩溃测试').length, 1);
  assert.equal(parentHistory.filter((m) => m.role === 'tool' && m.tool_call_id === 'call_crash_child').length, 1);
  assert.ok(parentHistory.some((m) => m.role === 'assistant' && m.content === '父崩溃恢复完成'));
  const childHistory = loadHistory(memberDir, childInfo.sessionId);
  assert.equal(childHistory.filter((m) => m.role === 'assistant' && m.content === '子崩溃恢复完成').length, 1);
  assert.ok(await waitFor(() => inspectRunOwnership({ memberDir, sessionId: childInfo.sessionId, runId: childRunId }).state === 'released'));
  assert.ok(await waitFor(() => inspectRunOwnership({ memberDir, sessionId: parentInfo.sessionId, runId: parentRunId }).state === 'released'));
  host2.closeInput();
  await host2.exited;
  await server.close();
});
