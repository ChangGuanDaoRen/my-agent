// Phase 5.3：统一 Resume Coordinator + Approval 恢复全链路（批准/拒绝/权限降级/幂等/不重复派发）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-p5-resume-'));
process.env.MY_AGENT_HOME = home;
const servers = [];
after(async () => { for (const item of servers) { try { await item.close(); } catch {} } await fsp.rm(home, { recursive: true, force: true }).catch(() => {}); });

const { runCoordinator } = await import('../kernel/runtime/run-coordinator.mjs');
const { decideApproval } = await import('../kernel/runtime/approval-manager.mjs');
const {
  resolveRunInterruption, resumeWaitingRun, scanPendingResumeRequests, rejectResumeRequest,
} = await import('../kernel/runtime/resume-coordinator.mjs');
const { loadRunState } = await import('../kernel/runtime/run-state.mjs');
const { loadHistory } = await import('../kernel/session.mjs');
const { inspectRunEventLog } = await import('../kernel/runtime/event-store.mjs');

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
    let reply = typeof script === 'function' ? script(index, body) : script[Math.min(index, script.length - 1)];
    if (typeof reply === 'function') reply = reply(index, body);
    index += 1;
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
    id: 'm-p5-resume', name: '恢复测试委员', profile: { permissionLevel: 'user', profileRevision: 1 },
    approvalPolicy: { requiredTools: ['write'], version: 'resume-policy-v1' }, ...extra,
  };
}
function runtimeFor(counter) {
  return {
    tools: [{
      name: 'write', description: '写文件', parameters: { type: 'object', properties: {} },
      execute: async (args) => { counter.count += 1; return `written:${args.path ?? ''}`; },
    }],
    stats: { mcpMs: 0 }, close() {},
  };
}

test('批准恢复：统一 ResumeRequest 幂等；重新校验权限后派发一次；模型收到 tool 结果并完成原 Run', async () => {
  const memberDir = makeMemberDir('approve');
  const member = makeMember();
  const sessionId = 's-p5-resume-approve';
  const server = await modelServer([
    { chunks: toolCallChunks({ id: 'call_write_ok', name: 'write', args: { path: 'ok.txt', content: 'hello' } }) },
    (index, body) => {
      const toolMessages = body.messages.filter((m) => m.role === 'tool');
      assert.ok(toolMessages.some((m) => String(m.content).includes('written:ok.txt')));
      return { chunks: textChunks('写入完成') };
    },
  ]);
  const counter = { count: 0 };
  const runtime = runtimeFor(counter);
  const first = await runCoordinator({ member, memberDir, sessionId, text: '写 ok.txt', emit: () => {}, llm: llmFor(server.baseUrl), runtime });
  assert.equal(first.waiting, true);
  assert.equal(counter.count, 0);
  const runId = first.run.runId;
  const approvalId = first.approval.approvalId;
  const decided = await decideApproval({ memberDir, sessionId, runId, approvalId, decision: 'approved', decidedBy: 'user:chair' });
  assert.equal(decided.approval.status, 'approved');
  const resolved = await resolveRunInterruption({
    memberDir, sessionId, runId, interruptionId: first.interruption.interruptionId,
    resolution: { approvalId, decision: 'approved' }, source: 'approval', idempotencyKey: 'approve-1',
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.duplicate, false);
  assert.equal(resolved.resumeRequest.status, 'pending');
  const duplicate = await resolveRunInterruption({
    memberDir, sessionId, runId, interruptionId: first.interruption.interruptionId,
    resolution: { approvalId, decision: 'approved' }, source: 'approval', idempotencyKey: 'approve-1',
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.resumeRequest.resumeRequestId, resolved.resumeRequest.resumeRequestId);
  await assert.rejects(() => resolveRunInterruption({
    memberDir, sessionId, runId, interruptionId: first.interruption.interruptionId,
    resolution: { approvalId, decision: 'approved', extra: true }, source: 'approval', idempotencyKey: 'approve-1',
  }), (e) => e.code === 'RESUME_IDEMPOTENCY_CONFLICT');
  const scan = scanPendingResumeRequests({ memberDir });
  assert.equal(scan.jobs.some((job) => job.runId === runId && job.resumeRequestId === resolved.resumeRequest.resumeRequestId), true);

  const resumed = await resumeWaitingRun({
    memberDir, sessionId, runId, resumeRequestId: resolved.resumeRequest.resumeRequestId,
    member, llm: llmFor(server.baseUrl), runtime,
  });
  assert.equal(resumed.ok, true, `resume failed=${JSON.stringify({code:resumed.code,error:resumed.error,outcome:resumed.outcome})} events=${JSON.stringify(inspectRunEventLog({memberDir,sessionId,runId}).events.map(e=>e.type))}`);
  assert.equal(resumed.waiting, undefined);
  assert.equal(resumed.answer, '写入完成', `answer=${JSON.stringify(resumed.answer)} waiting=${resumed.waiting} counter=${counter.count} reqs=${server.requests.length} events=${JSON.stringify(inspectRunEventLog({memberDir,sessionId,runId}).events.map(e=>e.type))} history=${JSON.stringify(loadHistory(memberDir,sessionId))}`);
  assert.equal(counter.count, 1, '批准后只派发一次');
  assert.equal(server.requests.length, 2);
  const state = loadRunState({ memberDir, sessionId, runId });
  assert.equal(state.run.status, 'completed');
  assert.equal(state.run.runId, runId);
  const events = inspectRunEventLog({ memberDir, sessionId, runId }).events.map((e) => e.type);
  assert.ok(events.includes('run/resumed'));
  assert.ok(events.includes('run/completed'));
  assert.equal(events.filter((e) => e === 'action/dispatched').length, 1);
  assert.equal(events.filter((e) => e === 'action/result_persisted').length, 1);
  assert.equal(events.filter((e) => e === 'run/completed').length, 1);
  const action = Object.values(state.projection.actions)[0];
  assert.equal(action.status, 'succeeded');
  assert.equal(Object.values(state.projection.steps).find((s) => s.stepId === action.stepId).status, 'completed');
  const resumeReq = state.projection.resumeRequests[resolved.resumeRequest.resumeRequestId];
  assert.equal(resumeReq.status, 'applied');
  const history = loadHistory(memberDir, sessionId);
  assert.equal(history.filter((m) => m.role === 'user' && m.content === '写 ok.txt').length, 1);
  assert.equal(history.filter((m) => m.role === 'tool' && m.tool_call_id === 'call_write_ok').length, 1);
  assert.ok(history.some((m) => m.role === 'assistant' && m.content === '写入完成'));
  // 已完成 Run 再次恢复：幂等返回，不再派发/请求模型
  const again = await resumeWaitingRun({ memberDir, sessionId, runId, resumeRequestId: resolved.resumeRequest.resumeRequestId, member, llm: llmFor(server.baseUrl), runtime });
  assert.equal(again.duplicate, true);
  assert.equal(again.outcome, 'terminal');
  assert.equal(counter.count, 1);
  assert.equal(server.requests.length, 2);
  await server.close();
});

test('拒绝恢复：不派发工具；模型收到拒绝 Observation 后正常结束；ResumeRequest 状态 applied', async () => {
  const memberDir = makeMemberDir('deny');
  const member = makeMember();
  const sessionId = 's-p5-resume-deny';
  const server = await modelServer([
    { chunks: toolCallChunks({ id: 'call_write_no', name: 'write', args: { path: 'no.txt', content: 'x' } }) },
    (index, body) => {
      const toolMessage = body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_write_no');
      assert.ok(toolMessage && String(toolMessage.content).includes('审批被拒绝'));
      return { chunks: textChunks('已取消写文件') };
    },
  ]);
  const counter = { count: 0 };
  const runtime = runtimeFor(counter);
  const first = await runCoordinator({ member, memberDir, sessionId, text: '写 no.txt', emit: () => {}, llm: llmFor(server.baseUrl), runtime });
  const runId = first.run.runId;
  const approvalId = first.approval.approvalId;
  await decideApproval({ memberDir, sessionId, runId, approvalId, decision: 'denied', decidedBy: 'user:chair', note: '不允许' });
  const resolved = await resolveRunInterruption({
    memberDir, sessionId, runId, interruptionId: first.interruption.interruptionId,
    resolution: { approvalId, decision: 'denied' }, source: 'approval', idempotencyKey: 'deny-1',
  });
  assert.equal(resolved.ok, true);
  const resumed = await resumeWaitingRun({ memberDir, sessionId, runId, resumeRequestId: resolved.resumeRequest.resumeRequestId, member, llm: llmFor(server.baseUrl), runtime });
  assert.equal(resumed.ok, true, `deny resume failed ${JSON.stringify({code:resumed.code,error:resumed.error,outcome:resumed.outcome})} events=${JSON.stringify(inspectRunEventLog({memberDir,sessionId,runId}).events.map(e=>e.type))}`);
  assert.equal(resumed.answer, '已取消写文件');
  assert.equal(counter.count, 0, '拒绝审批绝不能派发工具');
  const state = loadRunState({ memberDir, sessionId, runId });
  assert.equal(state.run.status, 'completed');
  const action = Object.values(state.projection.actions)[0];
  assert.equal(action.status, 'not_dispatched');
  const obs = state.projection.observations[state.projection.observationOrder.at(-1)];
  assert.equal(obs.kind, 'approval_decision');
  assert.equal(obs.payload.decision, 'denied');
  assert.equal(obs.payload.dispatched, false);
  const steps = Object.values(state.projection.steps);
  assert.equal(steps.find((s) => s.stepId === action.stepId).status, 'skipped');
  const events = inspectRunEventLog({ memberDir, sessionId, runId }).events.map((e) => e.type);
  assert.equal(events.includes('action/dispatched'), false);
  const history = loadHistory(memberDir, sessionId);
  const toolRows = history.filter((m) => m.role === 'tool' && m.tool_call_id === 'call_write_no');
  assert.equal(toolRows.length, 1);
  assert.ok(String(toolRows[0].content).includes('审批被拒绝'));
  await server.close();
});

test('权限降级后旧审批不绕过当前权限：工具不派发、旧审批失效、模型继续安全收尾', async () => {
  const memberDir = makeMemberDir('downgrade');
  const member = makeMember();
  const sessionId = 's-p5-resume-downgrade';
  const server = await modelServer([
    { chunks: toolCallChunks({ id: 'call_write_drop', name: 'write', args: { path: 'drop.txt', content: 'x' } }) },
    (index, body) => {
      const toolMessage = body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_write_drop');
      assert.ok(toolMessage && /TOOL_POLICY_DENIED|审批已失效|未派发/.test(String(toolMessage.content)));
      return { chunks: textChunks('权限不足，未写入') };
    },
  ]);
  const counter = { count: 0 };
  const runtime = runtimeFor(counter);
  const first = await runCoordinator({ member, memberDir, sessionId, text: '写 drop.txt', emit: () => {}, llm: llmFor(server.baseUrl), runtime });
  const runId = first.run.runId;
  const approvalId = first.approval.approvalId;
  await decideApproval({ memberDir, sessionId, runId, approvalId, decision: 'approved', decidedBy: 'user:chair' });
  const resolved = await resolveRunInterruption({
    memberDir, sessionId, runId, interruptionId: first.interruption.interruptionId,
    resolution: { approvalId, decision: 'approved' }, source: 'approval', idempotencyKey: 'approve-downgrade',
  });
  const downgraded = makeMember({ profile: { permissionLevel: 'restricted', profileRevision: 2 } });
  const resumed = await resumeWaitingRun({
    memberDir, sessionId, runId, resumeRequestId: resolved.resumeRequest.resumeRequestId,
    member: downgraded, llm: llmFor(server.baseUrl), runtime,
  });
  assert.equal(resumed.ok, true, `downgrade resume failed ${JSON.stringify({code:resumed.code,error:resumed.error,outcome:resumed.outcome})} events=${JSON.stringify(inspectRunEventLog({memberDir,sessionId,runId}).events.map(e=>e.type))}`);
  assert.equal(resumed.answer, '权限不足，未写入');
  assert.equal(counter.count, 0, '权限降级后即使有历史批准也不得派发');
  const state = loadRunState({ memberDir, sessionId, runId });
  assert.equal(state.run.status, 'completed');
  const action = Object.values(state.projection.actions)[0];
  assert.equal(action.status, 'not_dispatched');
  const approval = state.projection.approvals[approvalId];
  assert.equal(approval.status, 'invalidated');
  const events = inspectRunEventLog({ memberDir, sessionId, runId }).events.map((e) => e.type);
  assert.equal(events.includes('action/dispatched'), false);
  assert.ok(events.includes('approval/invalidated'));
  assert.equal(counter.count, 0);
  await server.close();
});

test('resume 校验：未决定审批不能解决等待；终态 Run 不能由旧等待对象复活；拒绝 ResumeRequest 不物理删除', async () => {
  const memberDir = makeMemberDir('validate');
  const member = makeMember();
  const sessionId = 's-p5-resume-validate';
  const server = await modelServer([{ chunks: toolCallChunks({ id: 'call_write_v', name: 'write', args: { path: 'v.txt', content: 'v' } }) }]);
  const runtime = runtimeFor({ count: 0 });
  const first = await runCoordinator({ member, memberDir, sessionId, text: '写 v', emit: () => {}, llm: llmFor(server.baseUrl), runtime });
  await server.close();
  const runId = first.run.runId;
  const approvalId = first.approval.approvalId;
  await assert.rejects(() => resolveRunInterruption({
    memberDir, sessionId, runId, interruptionId: first.interruption.interruptionId,
    resolution: { approvalId, decision: 'approved' }, source: 'approval', idempotencyKey: 'not-decided',
  }), (e) => e.code === 'APPROVAL_NOT_DECIDED');
  // 失败解决不应留下 ResumeRequest
  let state = loadRunState({ memberDir, sessionId, runId });
  assert.equal(state.projection.resumeRequestOrder.length, 0);
  assert.equal(state.run.status, 'waiting');
  assert.equal(state.projection.interruptions[first.interruption.interruptionId].status, 'pending');
  // 正常解决后拒绝 ResumeRequest；再次执行不复活/不派发
  await decideApproval({ memberDir, sessionId, runId, approvalId, decision: 'approved', decidedBy: 'user' });
  const resolved = await resolveRunInterruption({
    memberDir, sessionId, runId, interruptionId: first.interruption.interruptionId,
    resolution: { approvalId, decision: 'approved' }, source: 'approval', idempotencyKey: 'reject-test',
  });
  const rejected = await rejectResumeRequest({ memberDir, sessionId, runId, resumeRequestId: resolved.resumeRequest.resumeRequestId, error: 'MANUAL_REJECT' });
  assert.equal(rejected.resumeRequest.status, 'rejected');
  const rejectedAgain = await rejectResumeRequest({ memberDir, sessionId, runId, resumeRequestId: resolved.resumeRequest.resumeRequestId, error: 'MANUAL_REJECT' });
  assert.equal(rejectedAgain.duplicate, true);
  const exec = await resumeWaitingRun({ memberDir, sessionId, runId, resumeRequestId: resolved.resumeRequest.resumeRequestId, member, llm: llmFor('http://127.0.0.1:1'), runtime });
  assert.equal(exec.ok, false);
  assert.equal(exec.code, 'RESUME_REQUEST_NOT_EXECUTABLE');
  state = loadRunState({ memberDir, sessionId, runId });
  assert.equal(state.run.status, 'waiting');
  assert.ok(state.projection.resumeRequests[resolved.resumeRequest.resumeRequestId]);
});

test('Resume 崩溃窗口：审批已决策未解决 → 恢复自动生成 ResumeRequest；ResumeRequest 已 applied 未恢复 → 重新调度同请求；outcome_reconciliation 仍阻断不重派发', async () => {
  const memberDir = makeMemberDir('crash-windows');
  const member = makeMember();
  const sessionId = 's-p5-crash-window';
  const server = await modelServer([
    { chunks: toolCallChunks({ id: 'call_write_cw', name: 'write', args: { path: 'cw.txt', content: 'cw' } }) },
    { chunks: textChunks('崩溃窗口恢复完成') },
  ]);
  const counter = { count: 0 };
  const runtime = runtimeFor(counter);
  const first = await runCoordinator({ member, memberDir, sessionId, text: '写 cw', emit: () => {}, llm: llmFor(server.baseUrl), runtime });
  const runId = first.run.runId;
  const approvalId = first.approval.approvalId;
  const interruptionId = first.interruption.interruptionId;
  // 1) 审批决策已落盘但尚未 resolve（模拟 API 决定后崩溃）
  await decideApproval({ memberDir, sessionId, runId, approvalId, decision: 'approved', decidedBy: 'user:chair' });
  const { recoverPendingWaitingJobs, markResumeRequestApplied, scanPendingResumeRequests } = await import('../kernel/runtime/resume-coordinator.mjs');
  const recovered = await recoverPendingWaitingJobs({ memberDir });
  assert.equal(recovered.jobs.some((job) => job.runId === runId), true, '已决策审批应恢复出 ResumeRequest 任务');
  let state = loadRunState({ memberDir, sessionId, runId });
  assert.equal(state.projection.interruptions[interruptionId].status, 'resolved');
  const requestId = state.projection.resumeRequestOrder.at(-1);
  assert.ok(requestId);
  // 2) 模拟调度前崩溃：标记 applied 但 Run 仍 waiting
  await markResumeRequestApplied({ memberDir, sessionId, runId, resumeRequestId: requestId });
  state = loadRunState({ memberDir, sessionId, runId });
  assert.equal(state.run.status, 'waiting');
  assert.equal(state.projection.resumeRequests[requestId].status, 'applied');
  const scanned = scanPendingResumeRequests({ memberDir });
  assert.equal(scanned.jobs.some((job) => job.resumeRequestId === requestId), true, 'applied 且 Run waiting 的请求重启后仍应重新调度');
  const resumed = await resumeWaitingRun({ memberDir, sessionId, runId, resumeRequestId: requestId, member, llm: llmFor(server.baseUrl), runtime });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.answer, '崩溃窗口恢复完成');
  assert.equal(counter.count, 1, '恢复只派发一次工具');
  assert.equal(loadRunState({ memberDir, sessionId, runId }).run.status, 'completed');
  await server.close();

  // 3) outcome_reconciliation：即使已有 applied ResumeRequest，也绝不自动解除/重新派发
  const { createRun, transitionRun } = await import('../kernel/domain/index.mjs');
  const { createRunPersistence } = await import('../kernel/runtime/run-persistence.mjs');
  const { createInterruptionWait } = await import('../kernel/runtime/interruption-runtime.mjs');
  const memberDir2 = makeMemberDir('outcome-block');
  const session2 = 's-p5-outcome-block';
  let runEntity = createRun({ memberId: member.memberId ?? 'm-p5-resume', sessionId: session2, turnId: 'turn-outcome-block' });
  const persistence = createRunPersistence({ memberDir: memberDir2, memberId: member.memberId ?? 'm-p5-resume', sessionId: session2, runId: runEntity.runId, turnId: runEntity.turnId });
  await persistence.append('run/created', { run: runEntity, request: { text: '未知副作用', mode: 'normal' } });
  runEntity = transitionRun(runEntity, 'running', { at: new Date().toISOString() });
  await persistence.recordRun(runEntity, 'run/started');
  const wait = await createInterruptionWait({
    memberDir: memberDir2, sessionId: session2, runId: runEntity.runId,
    kind: 'outcome_reconciliation', reason: '工具结果未知', payload: { callId: 'call_unknown' },
  });
  const resolved = await resolveRunInterruption({
    memberDir: memberDir2, sessionId: session2, runId: runEntity.runId,
    interruptionId: wait.interruption.interruptionId,
    resolution: { verified: true, outcome: 'failed_confirmed' }, source: 'manual_reconciliation',
    idempotencyKey: 'manual-outcome-1', allowOutcomeReconciliation: true,
  });
  await markResumeRequestApplied({ memberDir: memberDir2, sessionId: session2, runId: runEntity.runId, resumeRequestId: resolved.resumeRequest.resumeRequestId });
  assert.equal(scanPendingResumeRequests({ memberDir: memberDir2 }).jobs.length, 0, 'outcome_reconciliation 不进入自动恢复队列');
  let modelCalled = 0;
  const blocked = await resumeWaitingRun({
    memberDir: memberDir2, sessionId: session2, runId: runEntity.runId,
    resumeRequestId: resolved.resumeRequest.resumeRequestId, member, llm: { baseUrl: 'http://127.0.0.1:1/v1', model: 'fake', apiKey: 'test', maxTokens: 100, temperature: 0, contextWindow: 128000, timeoutMs: 500, input: ['text'] }, runtime: { tools: [], close() {}, stats: {} },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'OUTCOME_RECONCILIATION_BLOCKED');
  assert.equal(loadRunState({ memberDir: memberDir2, sessionId: session2, runId: runEntity.runId }).run.status, 'waiting');
  assert.equal(loadRunState({ memberDir: memberDir2, sessionId: session2, runId: runEntity.runId }).run.waitingReason, 'outcome_reconciliation');
  assert.equal(modelCalled, 0);
});
