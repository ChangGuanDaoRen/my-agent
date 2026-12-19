// Phase 5.3 Host 集成：等待审批 → Host 重启（真实新 HostService/新 Owner Generation）→ 决策/统一 Resume → Scheduler 恢复原 Run。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHostService } from '../kernel/runtime/host-service.mjs';
import { createHostOwner } from '../kernel/runtime/run-owner.mjs';
import { decideApproval } from '../kernel/runtime/approval-manager.mjs';
import { resolveRunInterruption } from '../kernel/runtime/resume-coordinator.mjs';
import { loadRunState } from '../kernel/runtime/run-state.mjs';
import { listRunLogFiles } from '../kernel/runtime/event-store.mjs';

const dirs = [];
const services = [];
const servers = [];
after(async () => {
  for (const service of services) { try { await service.close(); } catch { /* ignore */ } }
  for (const server of servers) { try { await server.close(); } catch { /* ignore */ } }
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (fn, ms = 8000) => {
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
function llmFor(baseUrl) {
  return { baseUrl, apiKey: 'test-only-key', model: 'fake-model', maxTokens: 256, temperature: 0, contextWindow: 128000, timeoutMs: 5000, input: ['text'] };
}

test('等待审批期间 Host 重启（等待对象持久化）：新 Host 不误恢复，决策/统一 Resume 后经 Scheduler 原 Run 完成且工具只派发一次', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-p5-host-'));
  dirs.push(home);
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  const ws = path.join(home, 'ws'); await fsp.mkdir(ws, { recursive: true });
  const memberDir = path.join(home, 'members', 'm-host-wait');
  await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const outFile = path.join(ws, 'approved.txt');
  const targetFile = path.join(ws, 'denied.txt');
  await fsp.writeFile(path.join(memberDir, 'member.json'), JSON.stringify({
    id: 'm-host-wait', name: '等待测试委员', workspaceMode: 'unbound',
    profile: { permissionLevel: 'user', profileRevision: 1 },
    approvalPolicy: { requiredTools: ['write'], version: 'host-wait-policy' },
    sessions: [{ id: 's-host-wait', title: '等待', executionContext: { workspaces: [ws], cwd: ws, env: {} } }],
  }), 'utf8');
  const server = await modelServer(async ({ index, body }) => {
    const toolMessages = body.messages.filter((m) => m.role === 'tool');
    if (toolMessages.length === 0) {
      return { chunks: toolChunks({ id: 'call_host_write', name: 'write', args: { file_path: outFile, content: 'approved-content' } }) };
    }
    assert.equal(toolMessages.some((m) => m.role === 'tool' && String(m.content).includes('已新建') || String(m.content).includes('已覆盖')), true);
    return { chunks: textChunks('Host 恢复后写入完成') };
  });
  const makeService = (generation) => {
    const events = [];
    const service = createHostService({
      memberDir, root: home, emitLine: (e) => events.push(e),
      ensureModel: async () => llmFor(server.baseUrl),
      owner: createHostOwner({ memberId: 'm-host-wait', generationId: generation }),
      maxConcurrentSessions: 2, autoBootstrap: true, bootstrapIntervalMs: 0,
      readJson: (file, fallback = null) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } },
      onDiagnostic: () => {},
    });
    services.push(service);
    return { service, events };
  };
  const host1 = makeService(1);
  await host1.service.startupBarrier;
  host1.service.handleRequest({ id: 'req-wait', sessionId: 's-host-wait', text: '请写审批文件' });
  assert.ok(await waitFor(() => host1.events.some((e) => e.type === 'final' && e.reason?.kind === 'waiting' && e.waitingReason === 'approval')), `Host 应报告等待审批：${JSON.stringify(host1.events.slice(-6))}`);
  assert.equal(fs.existsSync(outFile), false, '审批前文件不得写入');
  const runInfo = listRunLogFiles(memberDir).find((item) => item.sessionId === 's-host-wait');
  assert.ok(runInfo);
  const state1 = loadRunState({ memberDir, sessionId: 's-host-wait', runId: runInfo.runId });
  assert.equal(state1.run.status, 'waiting');
  assert.equal(state1.run.waitingReason, 'approval');
  const interruption = state1.projection.interruptions[state1.projection.pendingInterruptionId];
  const approvalId = interruption.payload.approvalId;
  // 模拟 Host 崩溃/停机（不解决审批），新 Generation Host 启动
  await host1.service.close();
  const host2 = makeService(2);
  await host2.service.startupBarrier;
  await sleep(80);
  assert.equal(loadRunState({ memberDir, sessionId: 's-host-wait', runId: runInfo.runId }).run.status, 'waiting', '新 Host 对未决策审批保持等待，不自动恢复/不派发');
  assert.equal(fs.existsSync(outFile), false);
  assert.equal(server.requests.length, 1);
  // 决策并统一解决（持久化 ResumeRequest）；Host bootstrap 扫描后由 Scheduler/SessionActor 恢复
  await decideApproval({ memberDir, sessionId: 's-host-wait', runId: runInfo.runId, approvalId, decision: 'approved', decidedBy: 'user:chair' });
  const resolved = await resolveRunInterruption({
    memberDir, sessionId: 's-host-wait', runId: runInfo.runId,
    interruptionId: interruption.interruptionId,
    resolution: { approvalId, decision: 'approved' }, source: 'approval', idempotencyKey: 'host-approve-1',
  });
  assert.equal(resolved.ok, true);
  await host2.service.runBootstrap();
  assert.ok(await waitFor(() => loadRunState({ memberDir, sessionId: 's-host-wait', runId: runInfo.runId }).run.status === 'completed'), `等待恢复应经 Scheduler 完成：${JSON.stringify(loadRunState({ memberDir, sessionId: 's-host-wait', runId: runInfo.runId }).run)}`);
  assert.equal(fs.existsSync(outFile), true, '批准恢复后工具应执行一次');
  assert.equal(fs.readFileSync(outFile, 'utf8'), 'approved-content');
  assert.ok(await waitFor(() => host2.events.some((e) => e.type === 'final' && e.reason?.kind === 'completed' && e.text === 'Host 恢复后写入完成')), `恢复完成最终事件：${JSON.stringify(host2.events.slice(-8))}`);
  const state2 = loadRunState({ memberDir, sessionId: 's-host-wait', runId: runInfo.runId });
  assert.equal(Object.values(state2.projection.actions)[0].status, 'succeeded');
  assert.equal(state2.projection.resumeRequests[resolved.resumeRequest.resumeRequestId].status, 'applied');
  assert.equal(server.requests.length, 2);
  assert.equal(state2.projection.owner, undefined);
  await server.close();
});
