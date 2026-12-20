// Batch 7 / D3：Host Service 真实端到端场景 → Evaluation Record → Case 评测
// 覆盖：审批等待→决策→Resume 完成；Child 成功；Child 失败。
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
import { listRunLogFiles } from '../kernel/runtime/event-store.mjs';
import { decideApproval } from '../kernel/runtime/approval-manager.mjs';
import { resolveRunInterruption } from '../kernel/runtime/resume-coordinator.mjs';
import { loadEvaluationRecord, evaluateCase, getCase } from '../kernel/evaluation/index.mjs';

const dirs = []; const services = []; const servers = [];
after(async () => {
  for (const service of services) { try { await service.close(); } catch {} }
  for (const server of servers) { try { await server.close(); } catch {} }
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 20000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(15); }
  return false;
};

const llmFor = (baseUrl) => ({ baseUrl, apiKey: 'test-only-key', model: 'fake-model', maxTokens: 256, temperature: 0, contextWindow: 128000, timeoutMs: 5000, input: ['text'] });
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
    for await (const c of req) chunks.push(c);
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
    if (reply.status) { res.writeHead(reply.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(reply.body ?? { error: { message: 'model failed' } })); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply.chunks ?? []) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n'); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const handle = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
  servers.push(handle);
  return handle;
}

async function setupHome(name, memberExtra = {}) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), `myagent-b7h-${name}-`));
  dirs.push(home);
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  const ws = path.join(home, 'ws'); await fsp.mkdir(ws, { recursive: true });
  const memberDir = path.join(home, 'members', 'm-b7h');
  await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  await fsp.writeFile(path.join(memberDir, 'member.json'), JSON.stringify({
    id: 'm-b7h', name: 'B7H 委员', workspaceMode: 'unbound',
    profile: { permissionLevel: 'user', profileRevision: 1 },
    sessions: [{ id: 's-parent', title: '父会话', executionContext: { workspaces: [ws], cwd: ws, env: {} } }],
    ...memberExtra,
  }), 'utf8');
  return { home, memberDir, ws };
}

function startService({ home, memberDir, baseUrl }) {
  const events = [];
  const service = createHostService({
    memberDir, root: home, emitLine: (e) => events.push(e),
    ensureModel: async () => llmFor(baseUrl),
    owner: createHostOwner({ memberId: 'm-b7h', generationId: 1 }),
    maxConcurrentSessions: 2, autoBootstrap: true, bootstrapIntervalMs: 0,
    readJson: (file, fallback = null) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } },
    onDiagnostic: () => {},
  });
  services.push(service);
  return { service, events };
}

function loadRecordFor(memberDir, sessionId, runId) {
  const loaded = loadEvaluationRecord({ memberDir, sessionId, runId });
  assert.equal(loaded.ok, true, `加载 record 失败: ${loaded.code}`);
  return loaded.record;
}

test('E2E 审批等待→决策→Resume：真实 record 评测 approval-request / approval-decision / approval-resume 通过', async () => {
  const { home, memberDir, ws } = await setupHome('approval', { approvalPolicy: { requiredTools: ['write'], version: 'b7-policy' } });
  const outFile = path.join(ws, 'approved-b7.txt');
  const server = await modelServer(async ({ body }) => {
    const toolMsgs = body.messages.filter((m) => m.role === 'tool');
    if (toolMsgs.length === 0) return { chunks: toolChunks({ id: 'call_b7_write', name: 'write', args: { file_path: outFile, content: 'approved-b7' } }) };
    return { chunks: textChunks('审批后写入完成') };
  });
  const { service } = startService({ home, memberDir, baseUrl: server.baseUrl });
  await service.startupBarrier;
  service.handleRequest({ id: 'req-b7-appr', sessionId: 's-parent', text: '请写审批文件' });
  const info = await (async () => {
    const ok = await waitFor(() => listRunLogFiles(memberDir).length === 1 && loadRunState({ memberDir, sessionId: 's-parent', runId: listRunLogFiles(memberDir)[0].runId }).run?.status === 'waiting');
    assert.ok(ok, 'Run 应进入 waiting');
    return listRunLogFiles(memberDir)[0];
  })();
  // 1) 等待审批时：record + approval-request 评测通过
  let record = loadRecordFor(memberDir, 's-parent', info.runId);
  assert.equal(record.run.status, 'waiting');
  assert.equal(record.approvals.length, 1);
  assert.equal(record.approvals[0].status, 'pending');
  assert.equal(evaluateCase(getCase('approval-request'), record, { runId: info.runId }).verdict, 'pass');
  const state = loadRunState({ memberDir, sessionId: 's-parent', runId: info.runId });
  const approvalId = state.projection.approvals[record.approvals[0].approvalId] ? record.approvals[0].approvalId : Object.keys(state.projection.approvals)[0];
  const interruption = state.projection.interruptions[state.projection.pendingInterruptionId];
  // 2) 决策 + 统一解决 + bootstrap
  await decideApproval({ memberDir, sessionId: 's-parent', runId: info.runId, approvalId, decision: 'approved', decidedBy: 'user:chair' });
  const resolved = await resolveRunInterruption({
    memberDir, sessionId: 's-parent', runId: info.runId, interruptionId: interruption.interruptionId,
    resolution: { approvalId, decision: 'approved' }, source: 'approval', idempotencyKey: 'b7-approve-1',
  });
  assert.equal(resolved.ok, true);
  await service.runBootstrap();
  const done = await waitFor(() => loadRunState({ memberDir, sessionId: 's-parent', runId: info.runId }).run?.status === 'completed');
  assert.ok(done, '审批后恢复应完成');
  assert.equal(fs.existsSync(outFile), true);
  // 3) 完成后的 record：approval-decision / approval-resume 评测通过
  record = loadRecordFor(memberDir, 's-parent', info.runId);
  assert.equal(record.run.status, 'completed');
  assert.equal(record.approvals[0].decision, 'approved');
  assert.equal(record.resumed, true);
  assert.equal(evaluateCase(getCase('approval-decision'), record, { runId: info.runId }).verdict, 'pass');
  assert.equal(evaluateCase(getCase('approval-resume'), record, { runId: info.runId }).verdict, 'pass');
});

test('E2E Child 成功：parent record 评测 child-success 通过，child record 独立评测', async () => {
  const { home, memberDir } = await setupHome('child-ok');
  const server = await modelServer(async ({ body }) => {
    const last = [...body.messages].reverse().find((m) => m.role === 'user');
    const text = typeof last?.content === 'string' ? last.content : '';
    const toolMsgs = body.messages.filter((m) => m.role === 'tool');
    if (text.includes('父任务：派子成功')) {
      if (toolMsgs.length === 0) return { chunks: toolChunks({ id: 'call_b7_child_ok', name: 'child_run', args: { objective: '子任务成功', input: {}, contextRefs: [], allowedCapabilities: [] } }) };
      return { chunks: textChunks('父收到子成功') };
    }
    return { chunks: textChunks('子任务完成') };
  });
  const { service } = startService({ home, memberDir, baseUrl: server.baseUrl });
  await service.startupBarrier;
  service.handleRequest({ id: 'req-b7-child-ok', sessionId: 's-parent', text: '父任务：派子成功' });
  assert.ok(await waitFor(() => {
    const runs = listRunLogFiles(memberDir);
    return runs.length === 2 && runs.every((i) => loadRunState({ memberDir, sessionId: i.sessionId, runId: i.runId }).run?.status === 'completed');
  }), '父/子 Run 都应完成');
  const runs = listRunLogFiles(memberDir);
  const parentInfo = runs.find((r) => r.sessionId === 's-parent');
  const childInfo = runs.find((r) => r.sessionId !== 's-parent');
  const parentRecord = loadRecordFor(memberDir, 's-parent', parentInfo.runId);
  assert.equal(parentRecord.childRuns.length, 1);
  assert.equal(parentRecord.childRuns[0].status, 'completed');
  assert.equal(evaluateCase(getCase('child-success'), parentRecord, { runId: parentInfo.runId }).verdict, 'pass');
  // 子 record 自己也可评测（同为 completed、独立 Run）
  const childRecord = loadRecordFor(memberDir, childInfo.sessionId, childInfo.runId);
  assert.equal(childRecord.run.status, 'completed');
  assert.equal(childRecord.run.kind, 'child');
  assert.equal(childRecord.run.parentRunId, parentInfo.runId);
  assert.equal(evaluateCase(getCase('plain-answer'), childRecord, { runId: childInfo.runId }).verdict, 'pass');
});

test('E2E Child 失败：父继续完成，parent record 评测 child-failure 通过', async () => {
  const { home, memberDir, ws } = await setupHome('child-fail');
  const outFile = path.join(ws, 'child-should-not-write.txt');
  const server = await modelServer(async ({ body }) => {
    const last = [...body.messages].reverse().find((m) => m.role === 'user');
    const text = typeof last?.content === 'string' ? last.content : '';
    const toolMsgs = body.messages.filter((m) => m.role === 'tool');
    if (text.includes('父任务：派子失败')) {
      if (toolMsgs.length === 0) return { chunks: toolChunks({ id: 'call_b7_child_fail', name: 'child_run', args: { objective: '子任务会失败', input: {}, contextRefs: [], allowedCapabilities: [] } }) };
      return { chunks: textChunks('父已收到子失败并继续') };
    }
    // 子模型请求失败
    return { status: 500, body: { error: { message: 'LLM_HTTP_500: child model failed' } } };
  });
  const { service } = startService({ home, memberDir, baseUrl: server.baseUrl });
  await service.startupBarrier;
  service.handleRequest({ id: 'req-b7-child-fail', sessionId: 's-parent', text: '父任务：派子失败' });
  const reached = await waitFor(() => {
    const runs = listRunLogFiles(memberDir);
    return runs.length === 2 && runs.every((i) => ['completed', 'failed'].includes(loadRunState({ memberDir, sessionId: i.sessionId, runId: i.runId }).run?.status));
  });
  assert.ok(reached, '父 completed / 子 failed');
  const runs = listRunLogFiles(memberDir);
  const parentInfo = runs.find((r) => r.sessionId === 's-parent');
  const parentRecord = loadRecordFor(memberDir, 's-parent', parentInfo.runId);
  assert.equal(parentRecord.childRuns.length, 1);
  assert.equal(parentRecord.childRuns[0].status, 'failed');
  assert.equal(evaluateCase(getCase('child-failure'), parentRecord, { runId: parentInfo.runId }).verdict, 'pass');
  assert.equal(fs.existsSync(outFile), false);
});
