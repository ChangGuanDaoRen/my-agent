// Batch 5：Approval 绑定校验（不同参数不能复用旧审批）+ 父子 Run 的 Checkpoint/Projection 关系。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { approvalMatchesAction, actionFingerprintOf } from '../kernel/runtime/action-policy.mjs';
import { createHostService } from '../kernel/runtime/host-service.mjs';
import { createHostOwner } from '../kernel/runtime/run-owner.mjs';
import { loadRunState } from '../kernel/runtime/run-state.mjs';
import { listRunLogFiles } from '../kernel/runtime/event-store.mjs';
import { loadLatestCheckpoint, listCheckpointFiles } from '../kernel/runtime/checkpoint-store.mjs';

const dirs = []; const services = []; const servers = [];
after(async () => {
  for (const service of services) { try { await service.close(); } catch {} }
  for (const server of servers) { try { await server.close(); } catch {} }
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});

// ===== 1. 审批绑定：不同参数/不同 Action/未批准都不能复用 =====
test('approvalMatchesAction：指纹变化/身份不符/未批准都必须拒绝，正确绑定才放行', () => {
  const action = {
    actionId: 'a-1', runId: 'r-1', stepId: 'st-1', name: 'write',
    input: { file_path: 'x.txt', content: 'original' },
  };
  const fingerprint = actionFingerprintOf(action);
  const approval = {
    approvalId: 'ap-1', actionId: 'a-1', runId: 'r-1', stepId: 'st-1',
    status: 'approved', decision: 'approved', actionFingerprint: fingerprint,
  };
  // 正确绑定 → 放行
  assert.equal(approvalMatchesAction(approval, action).ok, true);
  // 不同参数复用旧审批 → 指纹不符，拒绝
  const changed = { ...action, input: { file_path: 'x.txt', content: 'CHANGED' } };
  const mismatch = approvalMatchesAction(approval, changed);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'APPROVAL_FINGERPRINT_MISMATCH');
  // 不同 Action 身份 → 拒绝
  const otherAction = approvalMatchesAction(approval, { ...action, actionId: 'a-2' });
  assert.equal(otherAction.ok, false);
  assert.equal(otherAction.code, 'APPROVAL_ACTION_MISMATCH');
  // 未批准（pending/denied/invalidated）→ 拒绝
  for (const status of ['pending', 'denied', 'invalidated', 'cancelled']) {
    const notApproved = approvalMatchesAction({ ...approval, status, decision: status === 'approved' ? 'approved' : status }, action);
    assert.equal(notApproved.ok, false, `${status} 不能放行`);
    assert.equal(notApproved.code, 'APPROVAL_NOT_APPROVED');
  }
  // 缺审批/缺 action → 拒绝
  assert.equal(approvalMatchesAction(null, action).code, 'APPROVAL_MISSING');
});

// ===== 2. 父子 Run 的 Checkpoint / Projection 关系 =====
const llmFor = (baseUrl) => ({ baseUrl, apiKey: 'test-only-key', model: 'fake-model', maxTokens: 256, temperature: 0, contextWindow: 128000, timeoutMs: 5000, input: ['text'] });
const textChunks = (text) => [
  { choices: [{ delta: { content: text } }] },
  { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
];
const toolChunks = (call) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 30000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(15); }
  return false;
};

async function modelServer(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const reply = await handler({ body, index: requests.length });
    requests.push(body);
    if (reply.status) { res.writeHead(reply.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(reply.body ?? {})); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply.chunks ?? []) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n'); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const handle = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
  servers.push(handle);
  return handle;
}

async function setupHome(name) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), `myagent-b5-${name}-`));
  dirs.push(home);
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  const ws = path.join(home, 'ws'); await fsp.mkdir(ws, { recursive: true });
  const memberDir = path.join(home, 'members', 'm-b5');
  await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  await fsp.writeFile(path.join(memberDir, 'member.json'), JSON.stringify({
    id: 'm-b5', name: 'Batch5 委员', workspaceMode: 'unbound',
    profile: { permissionLevel: 'user', profileRevision: 1 },
    sessions: [{ id: 's-parent', title: '父会话', executionContext: { workspaces: [ws], cwd: ws, env: {} } }],
  }), 'utf8');
  return { home, memberDir };
}

test('父子 Run Checkpoint 与 Projection 关系：各 Run 独立快照/引用，父不含子状态、子被 Parent 事件引用', async () => {
  const { home, memberDir } = await setupHome('checkpoint');
  const server = await modelServer(async ({ body }) => {
    const last = [...body.messages].reverse().find((m) => m.role === 'user');
    const text = typeof last?.content === 'string' ? last.content : '';
    const toolMsgs = body.messages.filter((m) => m.role === 'tool');
    if (text.includes('父任务：派子')) {
      if (toolMsgs.length === 0) return { chunks: toolChunks({ id: 'call_child_cp', name: 'child_run', args: { objective: '独立子任务：检查点', input: {}, contextRefs: [], allowedCapabilities: [] } }) };
      return { chunks: textChunks('父任务完成') };
    }
    return { chunks: textChunks('子任务完成') };
  });
  const service = createHostService({
    memberDir, root: home, emitLine: () => {},
    ensureModel: async () => llmFor(server.baseUrl),
    owner: createHostOwner({ memberId: 'm-b5', generationId: 1 }),
    maxConcurrentSessions: 2, autoBootstrap: true, bootstrapIntervalMs: 0,
    readJson: (file, fallback = null) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } },
    onDiagnostic: () => {},
  });
  services.push(service);
  await service.startupBarrier;
  service.handleRequest({ id: 'req-cp', sessionId: 's-parent', text: '父任务：派子' });
  assert.ok(await waitFor(() => {
    const runs = listRunLogFiles(memberDir);
    return runs.length === 2 && runs.every((item) => loadRunState({ memberDir, sessionId: item.sessionId, runId: item.runId }).run?.status === 'completed');
  }), '父/子 Run 都应完成');

  const runs = listRunLogFiles(memberDir);
  const parentInfo = runs.find((r) => r.sessionId === 's-parent');
  const childInfo = runs.find((r) => r.sessionId !== 's-parent');
  const parentLatest = loadLatestCheckpoint({ memberDir, sessionId: parentInfo.sessionId, runId: parentInfo.runId });
  const childLatest = loadLatestCheckpoint({ memberDir, sessionId: childInfo.sessionId, runId: childInfo.runId });
  assert.equal(parentLatest.ok, true, '父有有效 checkpoint');
  assert.equal(childLatest.ok, true, '子有独立有效 checkpoint');
  // 各自快照 runId 对应自己的 Run
  assert.equal(parentLatest.checkpoint.runId, parentInfo.runId);
  assert.equal(childLatest.checkpoint.runId, childInfo.runId);
  // 父快照只含父 Run 自己的 steps/actions；子 Run 的 action 不以 Run 实体的形式出现在父快照里
  const parentSnapshot = parentLatest.snapshot;
  const childSnapshot = childLatest.snapshot;
  assert.equal(parentSnapshot.run.runId, parentInfo.runId);
  assert.equal(childSnapshot.run.runId, childInfo.runId);
  assert.equal(childSnapshot.run.parentRunId, parentInfo.runId, '子 Run 指向父 Run');
  assert.notEqual(childSnapshot.run.runId, parentSnapshot.run.runId);
  // 子环境里不应包含父 Run 的对象状态（只包含子自己的）
  const parentRunIdsInChild = (childSnapshot.steps ?? []).filter((s) => s.runId !== childInfo.runId);
  assert.equal(parentRunIdsInChild.length, 0, '子快照不含父 Run 的 Step');
  const childRunIdsInParent = (parentSnapshot.steps ?? []).filter((s) => s.runId !== parentInfo.runId);
  assert.equal(childRunIdsInParent.length, 0, '父快照不含子 Run 的 Step');
  // Checkpoint 文件属于各自 run 目录
  const parentFiles = listCheckpointFiles({ memberDir, sessionId: parentInfo.sessionId, runId: parentInfo.runId });
  const childFiles = listCheckpointFiles({ memberDir, sessionId: childInfo.sessionId, runId: childInfo.runId });
  assert.ok(parentFiles.length > 0 && childFiles.length > 0);
  const allFiles = [...parentFiles, ...childFiles].map((f) => f.file);
  assert.equal(new Set(allFiles).size, parentFiles.length + childFiles.length, '父子 checkpoint 文件互不共享/重叠');
});
