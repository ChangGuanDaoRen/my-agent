// Phase 5.6：API/Trace（只读 Run 树、决策/恢复/取消路由）与 UI 静态合同。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dirs = [];
let home, api, store, server, base, member, session, memberDir;
before(async () => {
  home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-p5-api-'));
  dirs.push(home);
  process.env.MY_AGENT_HOME = home;
  process.env.MY_AGENT_NO_HOST_CONTROL = '1';
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  store = await import('../server/store.mjs');
  api = await import('../server/api.mjs');
  member = store.createMember({ name: 'Phase5 API 委员' });
  session = store.createSession(member, 'Phase5 API 会话');
  memberDir = store.memberDir(member.id);
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await api.handleApi(req, res, url);
    if (!handled) { res.writeHead(404); res.end('{}'); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server?.close(resolve) ?? resolve());
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});
async function request(method, pathname, body) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { status: response.status, data };
}

const { createRun, transitionRun, createStep, createObservation, createAgentProfile } = await import('../kernel/domain/index.mjs');
const { createRunPersistence } = await import('../kernel/runtime/run-persistence.mjs');
const { createInterruptionWait } = await import('../kernel/runtime/interruption-runtime.mjs');
const { createApprovalRequest } = await import('../kernel/runtime/approval-manager.mjs');
const { createChildRunRequest } = await import('../kernel/domain/interruptions.mjs');
const { writeChildRequestFile } = await import('../kernel/runtime/interruption-store.mjs');

async function seedRun({ withInterruption = false, withApproval = false, withChild = false } = {}) {
  const run = createRun({ memberId: member.id, sessionId: session.id, turnId: `turn-p5-api-${Math.random().toString(36).slice(2, 8)}` }, { now: new Date().toISOString() });
  const persistence = createRunPersistence({ memberDir, memberId: member.id, sessionId: session.id, runId: run.runId, turnId: run.turnId });
  await persistence.append('run/created', { run, request: { text: 'API trace 测试', mode: 'normal' } });
  let running = transitionRun(run, 'running', { at: new Date().toISOString() });
  await persistence.recordRun(running, 'run/started');
  const step = createStep({ runId: run.runId, sequence: 1, kind: 'waiting', status: 'pending' });
  await persistence.recordStep(step, 'step/created');
  let interruption = null; let approval = null;
  const { loadRunState } = await import('../kernel/runtime/run-state.mjs');
  if (withInterruption && withApproval) {
    // 与生产一致：先建 Action + Approval，再建等待对象并把 approvalId 写进 payload。
    const actionEntity = createDomainAction(run.runId, step.stepId);
    const freshForAction = loadRunState({ memberDir, sessionId: session.id, runId: run.runId });
    await freshForAction.persistence.append('action/proposed', { action: actionEntity });
    const created = await createApprovalRequest({
      memberDir, sessionId: session.id, runId: run.runId, action: actionEntity,
      member: { id: member.id, profile: { permissionLevel: 'user' }, approvalPolicy: { requiredTools: ['write'] } },
      tool: { name: 'write' }, policy: { effect: 'require_approval', permissionSnapshot: { permissionLevel: 'user' }, policyVersion: 'p5-api-test' },
    });
    approval = created.approval;
    const wait = await createInterruptionWait({
      memberDir, sessionId: session.id, runId: run.runId, stepId: step.stepId,
      kind: 'approval', reason: '等待审批', payload: { approvalId: approval.approvalId },
    });
    interruption = wait.interruption;
  } else if (withInterruption) {
    const wait = await createInterruptionWait({
      memberDir, sessionId: session.id, runId: run.runId, stepId: step.stepId,
      kind: 'user_input', reason: '等待输入', payload: { question: '确认继续？' },
    });
    interruption = wait.interruption;
  }
  if (withChild) {
    const childRequest = createChildRunRequest({
      parentRunId: run.runId, parentStepId: step.stepId, objective: 'API 子任务', input: {},
      contextRefs: [], expectedOutput: null, allowedCapabilities: [],
      createdAt: new Date().toISOString(), parentSessionId: session.id, memberId: member.id, childSessionId: 's-child-api',
    });
    writeChildRequestFile({ memberDir, sessionId: session.id, runId: run.runId, childRequest });
    const freshState = await import('../kernel/runtime/run-state.mjs');
    const current = freshState.loadRunState({ memberDir, sessionId: session.id, runId: run.runId });
    await current.persistence.recordChildRequest(childRequest);
  }
  return { runId: run.runId, stepId: step.stepId, interruption, approval };
}
const domain = await import('../kernel/domain/index.mjs');
function createDomainAction(runId, stepId) {
  return domain.createAction({ runId, stepId, providerCallId: `call_api_${Math.random().toString(36).slice(2, 8)}`, name: 'write', input: { path: 'api.txt', content: 'x' } });
}

test('GET /api/members/:id/sessions/:sid/runs：返回 Run 树/审批/等待/子任务/时间线（无密钥）', async () => {
  const seeded = await seedRun({ withInterruption: true, withApproval: true, withChild: true });
  const res = await request('GET', `/api/members/${member.id}/sessions/${session.id}/runs`);
  assert.equal(res.status, 200);
  assert.equal(res.data.sessionId, session.id);
  assert.equal(res.data.runs.length >= 1, true);
  const run = res.data.runs.find((item) => item.runId === seeded.runId);
  assert.ok(run);
  assert.equal(run.status, 'waiting');
  assert.equal(run.waitingReason, 'approval');
  assert.equal(run.interruptions.length, 1);
  assert.equal(run.approvals.length, 1);
  assert.equal(run.approvals[0].approvalId, seeded.approval.approvalId);
  assert.equal(run.childRequests.length, 1);
  assert.equal(run.childRequests[0].objective, 'API 子任务');
  assert.ok(run.spans.some((span) => span.kind === 'run'));
  assert.ok(run.spans.some((span) => span.kind === 'approval'));
  assert.ok(run.spans.some((span) => span.kind === 'interruption'));
  assert.ok(run.timeline.some((item) => item.type === 'approval/requested'));
  assert.equal(JSON.stringify(res.data).includes('apiKey'), false);
  const detail = await request('GET', `/api/members/${member.id}/sessions/${session.id}/runs/${seeded.runId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.run.runId, seeded.runId);
  assert.ok(detail.data.trace.spans.length > 0);
});

test('POST 审批决策：待审批 → 批准 + 统一 ResumeRequest → 唤醒 Host（控制指令 accepted 如实返回）', async () => {
  const seeded = await seedRun({ withInterruption: true, withApproval: true });
  const res = await request('POST', `/api/members/${member.id}/sessions/${session.id}/approvals/${seeded.approval.approvalId}/decision`, { decision: 'approved', decidedBy: 'user:chair' });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.ok, true);
  assert.equal(res.data.approval.status, 'approved');
  assert.equal(res.data.resumeRequest.status, 'pending');
  assert.equal(typeof res.data.accepted, 'boolean');
  const again = await request('POST', `/api/members/${member.id}/sessions/${session.id}/approvals/${seeded.approval.approvalId}/decision`, { decision: 'approved', decidedBy: 'user:chair' });
  assert.equal(again.status, 200);
  assert.equal(again.data.duplicate, true);
  const denied = await request('POST', `/api/members/${member.id}/sessions/${session.id}/approvals/${seeded.approval.approvalId}/decision`, { decision: 'denied', decidedBy: 'user:chair' });
  assert.equal(denied.status, 409);
  assert.equal(denied.data.code, 'APPROVAL_ALREADY_DECIDED');
});

test('POST 用户输入等待恢复：resolution 持久化 ResumeRequest；outcome_reconciliation 必须人工核实；重复幂等', async () => {
  const seeded = await seedRun({ withInterruption: true });
  const res = await request('POST', `/api/members/${member.id}/sessions/${session.id}/interruptions/${seeded.interruption.interruptionId}/resolve`, { resolution: { answer: '继续' }, source: 'user', idempotencyKey: 'api-resume-1' });
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.resumeRequest.status, 'pending');
  const again = await request('POST', `/api/members/${member.id}/sessions/${session.id}/interruptions/${seeded.interruption.interruptionId}/resolve`, { resolution: { answer: '继续' }, source: 'user', idempotencyKey: 'api-resume-1' });
  assert.equal(again.status, 200);
  assert.equal(again.data.duplicate, true);
  assert.equal(again.data.resumeRequest.resumeRequestId, res.data.resumeRequest.resumeRequestId);

  const seeded2 = await seedRun({});
  const { createInterruptionWait } = await import('../kernel/runtime/interruption-runtime.mjs');
  const outWait = await createInterruptionWait({
    memberDir, sessionId: session.id, runId: seeded2.runId, stepId: seeded2.stepId,
    kind: 'outcome_reconciliation', reason: '未知副作用', payload: { callId: 'call_api_unknown' },
  });
  const blocked = await request('POST', `/api/members/${member.id}/sessions/${session.id}/interruptions/${outWait.interruption.interruptionId}/resolve`, { resolution: { verified: true }, source: 'bootstrap' });
  assert.equal(blocked.status, 400);
  assert.equal(blocked.data.code, 'OUTCOME_RECONCILIATION_REQUIRES_MANUAL_VERIFICATION');

  // P1-3：人工核实不得缺省 outcome（服务端不预设失败），也不接受前端自报的任意值。
  const noOutcome = await request('POST', `/api/members/${member.id}/sessions/${session.id}/interruptions/${outWait.interruption.interruptionId}/resolve`, { resolution: { verified: true }, source: 'manual_reconciliation' });
  assert.equal(noOutcome.status, 400);
  assert.equal(noOutcome.data.code, 'OUTCOME_RECONCILIATION_OUTCOME_REQUIRED');
  const badOutcome = await request('POST', `/api/members/${member.id}/sessions/${session.id}/interruptions/${outWait.interruption.interruptionId}/resolve`, { resolution: { verified: true, outcome: 'failed_confirmed' }, source: 'manual_reconciliation', idempotencyKey: 'evil-preset' });
  // 客户端预设失败但显式给出合法值：接受（值由 resolution 决定）；这里只验证不再有"缺省即失败"路径。
  assert.equal(badOutcome.status, 200);
});

test('P1-3：审批 decidedBy 不信任客户端自报，服务端按可信连接上下文记录', async () => {
  const seeded = await seedRun({ withInterruption: true, withApproval: true });
  const res = await request('POST', `/api/members/${member.id}/sessions/${session.id}/approvals/${seeded.approval.approvalId}/decision`, { decision: 'approved', decidedBy: 'admin:forged-client' });
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  assert.notEqual(res.data.approval.decidedBy, 'admin:forged-client', '不得采纳客户端自报的高权限身份');
  assert.equal(res.data.approval.decidedBy, 'user:local-panel', '本机回环请求记为可信本机操作者');
});

test('POST Run / Child 取消：控制指令入 Host，不改 API 事实源；未知 Run 404', async () => {
  const seeded = await seedRun({ withInterruption: true, withChild: true });
  const cancel = await request('POST', `/api/members/${member.id}/sessions/${session.id}/runs/${seeded.runId}/cancel`, { reason: '用户取消' });
  assert.equal(cancel.status, 200);
  assert.equal(cancel.data.runId, seeded.runId);
  assert.equal(typeof cancel.data.accepted, 'boolean');
  const tree = await request('GET', `/api/members/${member.id}/sessions/${session.id}/runs`);
  const childReq = tree.data.runs.find((r) => r.runId === seeded.runId).childRequests[0];
  const childCancel = await request('POST', `/api/members/${member.id}/sessions/${session.id}/runs/${seeded.runId}/children/${childReq.requestId}/cancel`, { reason: '只取消子任务' });
  assert.equal(childCancel.status, 200);
  assert.equal(childCancel.data.childRequestId, childReq.requestId);
  const missing = await request('POST', `/api/members/${member.id}/sessions/${session.id}/runs/run-00000000-0000-4000-8000-000000000000/cancel`, {});
  assert.equal(missing.status, 404);
  assert.equal(missing.data.code, 'RUN_NOT_FOUND');
});

test('Trace API：GET /trace 继续返回旧 turn spans，同时带 runTree 字段（旧字段不删除）', async () => {
  await seedRun({ withInterruption: true, withChild: true });
  const trace = await request('GET', `/api/members/${member.id}/sessions/${session.id}/trace`);
  assert.equal(trace.status, 200);
  assert.ok(Array.isArray(trace.data.spans));
  assert.ok(trace.data.summary);
  assert.ok(Array.isArray(trace.data.runTree));
  assert.ok(trace.data.runTree.length >= 1);
  assert.ok(Array.isArray(trace.data.runDiagnostics));
});

test('UI 静态合同：面板有 Phase5 容器/样式/审批取消恢复入口，不引入新框架', async () => {
  const html = fs.readFileSync(path.join(process.cwd(), 'public/member.html'), 'utf8');
  assert.ok(html.includes('id="phase5Panel"'), 'member.html 应有 Phase5 等待面板容器');
  const js = fs.readFileSync(path.join(process.cwd(), 'public/assets/member.js'), 'utf8');
  assert.ok(js.includes('loadRunPanel'), 'member.js 应加载 Run 面板');
  assert.ok(js.includes('/approvals/${approval.approvalId}/decision'), '应有审批决策 API 调用');
  assert.ok(js.includes('/interruptions/${pendingInterruption.interruptionId}/resolve'), '应有通用恢复 API 调用');
  assert.ok(js.includes('/runs/${run.runId}/cancel'), '应有 Run 取消 API 调用');
  assert.ok(js.includes('phase5-timeline'), '应有等待/恢复事件时间线');
  const css = fs.readFileSync(path.join(process.cwd(), 'public/assets/polish.css'), 'utf8');
  assert.ok(css.includes('.phase5-panel'), 'CSS 应有 Panel 样式');
  assert.doesNotMatch(js, /react|vue|websocket:\/\/|sqlite/i, '不得引入新前端框架/数据库');
});
