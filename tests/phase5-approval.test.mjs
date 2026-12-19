// Phase 5.2：Approval 生命周期（Action awaiting_approval → Interruption/Run waiting → 持久化 Approval → 决策幂等/失效）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-p5-approval-'));
process.env.MY_AGENT_HOME = home;
after(async () => { await fsp.rm(home, { recursive: true, force: true }).catch(() => {}); });

const { runCoordinator } = await import('../kernel/runtime/run-coordinator.mjs');
const {
  decideApproval, invalidateApproval, cancelApprovalsForRun, getApproval,
  createApprovalRequest, validateApprovalForAction,
} = await import('../kernel/runtime/approval-manager.mjs');
const { loadRunState } = await import('../kernel/runtime/run-state.mjs');
const { actionFingerprintOf } = await import('../kernel/runtime/action-policy.mjs');
const { createRun, transitionRun, createStep, createAction } = await import('../kernel/domain/index.mjs');
const { createRunPersistence } = await import('../kernel/runtime/run-persistence.mjs');
const { inspectRunEventLog } = await import('../kernel/runtime/event-store.mjs');
const { loadLatestCheckpoint } = await import('../kernel/runtime/checkpoint-store.mjs');
const { readApprovalFile, approvalsDir } = await import('../kernel/runtime/interruption-store.mjs');

const llmFor = (baseUrl) => ({
  baseUrl, apiKey: 'test-key', model: 'fake-model', maxTokens: 512, temperature: 0,
  contextWindow: 128000, timeoutMs: 5000, maxSteps: 8, input: ['text'],
});
async function modelServer(script) {
  const requests = [];
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(body);
    const reply = typeof script === 'function' ? script(index, body) : script[Math.min(index, script.length - 1)];
    index += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply.chunks ?? []) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}
const toolCallChunks = (call) => [{
  choices: [{ delta: { tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }] } }],
}, { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }];
const textChunks = (text) => [
  { choices: [{ delta: { content: text } }] },
  { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } },
];
function makeMemberDir(name) {
  const dir = path.join(home, 'members', name);
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  return dir;
}
function makeMember(extra = {}) {
  return {
    id: 'm-p5-approval', name: '审批测试委员', profile: { permissionLevel: 'user', profileRevision: 1 },
    approvalPolicy: { requiredTools: ['write'], version: 'test-policy-v1' },
    ...extra,
  };
}

test('Policy require_approval：工具未派发；Action awaiting_approval、Step waiting、Run waiting/approval、Approval/Interruption/Checkpoint 持久化', async () => {
  const memberDir = makeMemberDir('wait');
  const member = makeMember();
  const sessionId = 's-p5-approval-wait';
  const server = await modelServer([
    { chunks: toolCallChunks({ id: 'call_write_1', name: 'write', args: { path: 'out.txt', content: 'hello' } }) },
    { chunks: textChunks('不应在此阶段继续') },
  ]);
  let executed = 0;
  const runtime = {
    tools: [{ name: 'write', description: '写文件', parameters: { type: 'object', properties: {} }, execute: async () => { executed += 1; return 'written'; } }],
    stats: { mcpMs: 0 }, close() {},
  };
  const events = [];
  const result = await runCoordinator({
    member, memberDir, sessionId, text: '请写入文件', emit: (e) => events.push(e),
    llm: llmFor(server.baseUrl), runtime, mode: '', researchStage: 'research',
  });
  assert.equal(result.waiting, true);
  assert.equal(result.waitingReason, 'approval');
  assert.equal(executed, 0, '审批前工具绝不能派发');
  assert.equal(server.requests.length, 1);
  const state = loadRunState({ memberDir, sessionId, runId: result.run.runId });
  assert.equal(state.ok, true);
  assert.equal(state.run.status, 'waiting');
  assert.equal(state.run.waitingReason, 'approval');
  const pending = state.projection.interruptions[state.projection.pendingInterruptionId];
  assert.equal(pending.kind, 'approval');
  assert.equal(pending.status, 'pending');
  const approval = state.projection.approvals[result.approval.approvalId];
  assert.equal(approval.status, 'pending');
  assert.equal(approval.actionId, result.approval.action?.actionId ?? pending.payload.actionId);
  assert.equal(approval.policyVersion, 'test-policy-v1');
  assert.equal(approval.actionFingerprint, actionFingerprintOf(state.projection.actions[approval.actionId]));
  const action = state.projection.actions[approval.actionId];
  assert.equal(action.status, 'awaiting_approval');
  const actionStep = state.projection.steps[action.stepId];
  assert.equal(actionStep.status, 'waiting');
  const types = inspectRunEventLog({ memberDir, sessionId, runId: result.run.runId }).events.map((e) => e.type);
  assert.ok(types.includes('action/awaiting_approval'));
  assert.ok(types.includes('approval/requested'));
  assert.ok(types.includes('interruption/created'));
  assert.ok(types.includes('step/waiting'));
  assert.ok(types.includes('run/waiting'));
  assert.equal(types.includes('action/dispatched'), false, '等待审批不得有 dispatched 事件');
  assert.equal(types.includes('tool_result'), false);
  assert.equal(fs.existsSync(path.join(approvalsDir(memberDir, sessionId, result.run.runId), `${approval.approvalId}.json`)), true);
  const cp = loadLatestCheckpoint({ memberDir, sessionId, runId: result.run.runId });
  assert.equal(cp.ok, true);
  assert.equal(cp.snapshot.run.status, 'waiting');
  assert.equal(cp.snapshot.approvals.length, 1);
  assert.equal(cp.snapshot.interruptions.length, 1);
  assert.equal(cp.snapshot.actions.find((a) => a.actionId === approval.actionId).status, 'awaiting_approval');
  // 事件输出带审批/等待字段，保留旧事件兼容
  assert.ok(events.some((e) => e.type === 'status' && e.phase === 'interruption_waiting' && e.waitingReason === 'approval'));
  assert.ok(events.some((e) => e.type === 'approval_requested' && e.approval?.approvalId === approval.approvalId));
  const firstRequestTexts = server.requests[0].messages.filter((m) => m.role === 'user').map((m) => m.content);
  assert.deepEqual(firstRequestTexts, ['请写入文件']);
  await server.close();

  // 决策：批准幂等；不同决策冲突；拒绝后审批终态；决策不派发工具
  const approved = await decideApproval({ memberDir, sessionId, runId: result.run.runId, approvalId: approval.approvalId, decision: 'approved', decidedBy: 'user:chair', note: '只允许这一次' });
  assert.equal(approved.ok, true);
  assert.equal(approved.approval.status, 'approved');
  assert.equal(approved.approval.decision, 'approved');
  assert.equal(approved.approval.decidedBy, 'user:chair');
  assert.equal(executed, 0, 'Approval Manager 决策不直接执行工具');
  const again = await decideApproval({ memberDir, sessionId, runId: result.run.runId, approvalId: approval.approvalId, decision: 'approved', decidedBy: 'user:chair' });
  assert.equal(again.duplicate, true);
  await assert.rejects(() => decideApproval({ memberDir, sessionId, runId: result.run.runId, approvalId: approval.approvalId, decision: 'denied', decidedBy: 'user:chair' }), (e) => e.code === 'APPROVAL_ALREADY_DECIDED');
  const read = readApprovalFile({ memberDir, sessionId, runId: result.run.runId, approvalId: approval.approvalId });
  assert.equal(read.ok, true);
  assert.equal(read.approval.status, 'approved');
  // 参数指纹变化：原审批不能继续生效（纯校验 + 失效记录）
  const changedAction = { ...action, input: { path: 'out.txt', content: 'changed' } };
  const check = validateApprovalForAction({ approval: approved.approval, action: changedAction });
  assert.equal(check.ok, false);
  assert.equal(check.code, 'APPROVAL_FINGERPRINT_MISMATCH');
  // invalidated 记录事件/文件一致；已批准审批可因参数变化被标记失效
  const inv = await invalidateApproval({ memberDir, sessionId, runId: result.run.runId, approvalId: approval.approvalId, reason: '参数变化测试' });
  assert.equal(inv.approval.status, 'invalidated');
  assert.equal(inv.duplicate, false);
  const invAgain = await invalidateApproval({ memberDir, sessionId, runId: result.run.runId, approvalId: approval.approvalId, reason: '重复失效' });
  assert.equal(invAgain.duplicate, true);
});

test('Approval 生命周期：pending 可拒绝；取消 Run 后审批失效拒绝；终态 Run 拒绝旧审批；取消已批准审批保留历史', async () => {
  const memberDir = makeMemberDir('lifecycle');
  const member = makeMember();
  const sessionId = 's-p5-approval-life';
  const server = await modelServer([{ chunks: toolCallChunks({ id: 'call_write_2', name: 'write', args: { path: 'a.txt', content: 'x' } }) }]);
  let executed = 0;
  const runtime = { tools: [{ name: 'write', description: 'w', parameters: { type: 'object', properties: {} }, execute: async () => { executed += 1; return 'ok'; } }], stats: { mcpMs: 0 }, close() {} };
  const result = await runCoordinator({
    member, memberDir, sessionId, text: '写 a', emit: () => {}, llm: llmFor(server.baseUrl), runtime,
  });
  await server.close();
  const state = loadRunState({ memberDir, sessionId, runId: result.run.runId });
  const approvalId = state.projection.approvalOrder[0];
  assert.equal(executed, 0);
  // 拒绝
  const denied = await decideApproval({ memberDir, sessionId, runId: result.run.runId, approvalId, decision: 'denied', decidedBy: 'user:chair', note: '不允许' });
  assert.equal(denied.approval.status, 'denied');
  assert.equal(denied.approval.decision, 'denied');
  assert.equal(executed, 0);
  const state2 = loadRunState({ memberDir, sessionId, runId: result.run.runId });
  assert.equal(state2.run.status, 'waiting', '决策本身不改变 Run 状态/不派发');

  // 第二个 Run：取消后审批失效
  const session2 = 's-p5-approval-cancel';
  const server2 = await modelServer([{ chunks: toolCallChunks({ id: 'call_write_3', name: 'write', args: { path: 'b.txt', content: 'y' } }) }]);
  const result2 = await runCoordinator({ member, memberDir, sessionId: session2, text: '写 b', emit: () => {}, llm: llmFor(server2.baseUrl), runtime });
  await server2.close();
  const st = loadRunState({ memberDir, sessionId: session2, runId: result2.run.runId });
  const appr2 = st.projection.approvals[result2.approval.approvalId];
  await cancelApprovalsForRun({ memberDir, sessionId: session2, runId: result2.run.runId, reason: 'run_cancelled' });
  const cancelled = getApproval({ memberDir, sessionId: session2, runId: result2.run.runId, approvalId: appr2.approvalId });
  assert.equal(cancelled.approval.status, 'cancelled');
  await assert.rejects(() => decideApproval({ memberDir, sessionId: session2, runId: result2.run.runId, approvalId: appr2.approvalId, decision: 'approved', decidedBy: 'user' }), (e) => e.code === 'APPROVAL_ALREADY_DECIDED' || e.code === 'RUN_TERMINAL' || e.code === 'APPROVAL_NO_LONGER_APPLICABLE');
  // 将 Run 置为终态后，任何旧审批决策都被拒绝，且不再写新决策
  const failState = loadRunState({ memberDir, sessionId: session2, runId: result2.run.runId });
  const failed = transitionRun(failState.run, 'failed', { at: new Date().toISOString(), error: 'simulated' });
  await failState.persistence.recordRun(failed, 'run/failed');
  await assert.rejects(() => decideApproval({ memberDir, sessionId: session2, runId: result2.run.runId, approvalId: appr2.approvalId, decision: 'approved', decidedBy: 'user' }), (e) => e.code === 'RUN_TERMINAL');
  assert.equal(executed, 0);
});
