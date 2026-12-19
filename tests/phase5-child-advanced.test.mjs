// Phase 5.5：多 Child Run 并行/聚合、失败交付、Child 自己等待审批、Parent 取消传播与兄弟取消隔离。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHostService } from '../kernel/runtime/host-service.mjs';
import { createChildRunManager } from '../kernel/runtime/child-run-manager.mjs';
import { createRun, transitionRun, createStep } from '../kernel/domain/index.mjs';
import { createRunPersistence } from '../kernel/runtime/run-persistence.mjs';
import { createInterruptionWait } from '../kernel/runtime/interruption-runtime.mjs';
import { createChildResult, transitionChildRunRequest, createChildRunRequest } from '../kernel/domain/interruptions.mjs';
import { writeChildResultFile, writeChildRequestFile } from '../kernel/runtime/interruption-store.mjs';
import { createHostOwner } from '../kernel/runtime/run-owner.mjs';
import { decideApproval } from '../kernel/runtime/approval-manager.mjs';
import { resolveRunInterruption } from '../kernel/runtime/resume-coordinator.mjs';
import { loadRunState } from '../kernel/runtime/run-state.mjs';
import { listRunLogFiles, inspectRunEventLog } from '../kernel/runtime/event-store.mjs';

const dirs = []; const services = []; const servers = [];
after(async () => {
  for (const service of services) { try { await service.close(); } catch {} }
  for (const server of servers) { try { await server.close(); } catch {} }
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (fn, ms = 9000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(15); }
  return false;
};
const textChunks = (text) => [
  { choices: [{ delta: { content: text } }] },
  { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
];
const toolChunks = (calls) => [
  { choices: [{ delta: { tool_calls: calls.map((call, index) => ({ index, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } })) } }] },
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
    if (!reply) return;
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
async function setupHome(name, memberExtra = {}) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), `myagent-p5-adv-${name}-`));
  dirs.push(home);
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  const ws = path.join(home, 'ws'); await fsp.mkdir(ws, { recursive: true });
  const memberDir = path.join(home, 'members', 'm-adv');
  await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  await fsp.writeFile(path.join(memberDir, 'member.json'), JSON.stringify({
    id: 'm-adv', name: '高级子任务委员', workspaceMode: 'unbound',
    profile: { permissionLevel: 'user', profileRevision: 1 },
    sessions: [{ id: 's-parent', title: '父会话', executionContext: { workspaces: [ws], cwd: ws, env: {} } }],
    ...memberExtra,
  }), 'utf8');
  return { home, memberDir, ws };
}
function startService({ home, memberDir, baseUrl, generation = 1, concurrency = 3 }) {
  const events = [];
  const service = createHostService({
    memberDir, root: home, emitLine: (e) => events.push(e),
    ensureModel: async () => llmFor(baseUrl),
    owner: createHostOwner({ memberId: 'm-adv', generationId: generation }),
    maxConcurrentSessions: concurrency, autoBootstrap: true, bootstrapIntervalMs: 0,
    readJson: (file, fallback = null) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } },
    onDiagnostic: () => {},
  });
  services.push(service);
  return { service, events };
}
function lastUserText(body) {
  const user = [...body.messages].reverse().find((m) => m.role === 'user');
  return typeof user?.content === 'string' ? user.content : JSON.stringify(user?.content ?? '');
}
function runsOf(memberDir) { return listRunLogFiles(memberDir).map((info) => ({ ...info, state: loadRunState({ memberDir, sessionId: info.sessionId, runId: info.runId }) })); }

test('多 Child Run 并行与聚合：两个子 Run 独立并发；一个完成一个失败；父等待全部结果后统一 Resume 并收到两个 Observation/tool 结果', async () => {
  const { home, memberDir } = await setupHome('multi');
  let arrived = 0;
  let releaseBoth;
  const bothArrived = new Promise((resolve) => { releaseBoth = resolve; });
  let parentSecondModelAt = 0;
  let lastChildAt = 0;
  const server = await modelServer(async ({ body }) => {
    const text = lastUserText(body);
    const toolMsgs = body.messages.filter((m) => m.role === 'tool');
    if (text.includes('父多子任务')) {
      if (toolMsgs.length === 0) {
        return { chunks: toolChunks([
          { id: 'call_multi_a', name: 'child_run', args: { objective: '子任务A', input: { n: 'A' }, allowedCapabilities: [] } },
          { id: 'call_multi_b', name: 'child_run', args: { objective: '子任务B失败', input: { n: 'B' }, allowedCapabilities: [] } },
        ]) };
      }
      parentSecondModelAt = Date.now();
      assert.equal(toolMsgs.length, 2, '父模型必须收到两个子结果 tool 消息');
      const results = toolMsgs.map((m) => JSON.parse(String(m.content)));
      assert.deepEqual(results.map((r) => r.status).sort(), ['completed', 'failed']);
      return { chunks: textChunks('父聚合完成') };
    }
    if (text.includes('子任务A') || text.includes('子任务B失败')) {
      arrived += 1;
      lastChildAt = Date.now();
      if (arrived === 2) releaseBoth();
      await Promise.race([bothArrived, sleep(15000)]);
      if (text.includes('子任务A')) return { chunks: textChunks('A结果完成') };
      return { status: 500, body: { error: { message: 'LLM_HTTP_500: child B failed' } } };
    }
    return { chunks: textChunks('未知') };
  });
  const { service } = startService({ home, memberDir, baseUrl: server.baseUrl, concurrency: 3 });
  await service.startupBarrier;
  service.handleRequest({ id: 'req-multi', sessionId: 's-parent', text: '父多子任务' });
  assert.ok(await waitFor(() => {
    const runs = runsOf(memberDir);
    return runs.length === 3 && runs.every((r) => ['completed', 'failed'].includes(r.state.run?.status));
  }, 20000), `父子三个 Run 均到终态；runs=${JSON.stringify(runsOf(memberDir).map((r) => [r.sessionId, r.state.run?.status, r.state.run?.error]))}`);
  assert.equal(arrived, 2, '两个 Child Run 必须并行到达模型请求（否则互相等待会超时）');
  assert.ok(parentSecondModelAt >= lastChildAt, '父 Resume 模型请求必须在两个子结果都到达后发生');
  const parentInfo = runsOf(memberDir).find((r) => r.sessionId === 's-parent');
  const children = runsOf(memberDir).filter((r) => r.sessionId !== 's-parent');
  assert.equal(children.length, 2);
  assert.equal(parentInfo.state.run.status, 'completed');
  assert.equal(new Set(children.map((c) => c.runId)).size, 2);
  assert.equal(children.every((c) => c.state.run.kind === 'child' && c.state.run.parentRunId === parentInfo.runId), true);
  const parent = parentInfo.state;
  assert.equal(parent.projection.childRequestOrder.length, 2);
  assert.equal(parent.projection.childResultOrder.length, 2);
  const statuses = Object.values(parent.projection.childResults).map((r) => r.status).sort();
  assert.deepEqual(statuses, ['completed', 'failed']);
  const parentEvents = inspectRunEventLog({ memberDir, sessionId: 's-parent', runId: parentInfo.runId }).events.map((e) => e.type);
  assert.equal(parentEvents.filter((e) => e === 'child/requested').length, 2);
  assert.equal(parentEvents.filter((e) => e === 'child/result_recorded').length, 2);
  assert.equal(parentEvents.filter((e) => e === 'run/resumed').length, 1);
  assert.equal(parentEvents.filter((e) => e === 'run/completed').length, 1);
  const obsKinds = parent.projection.observationOrder.map((id) => parent.projection.observations[id]).filter((o) => o.kind === 'child_result');
  assert.equal(obsKinds.length, 2);
  assert.equal(parent.projection.interruptions[parent.projection.interruptionOrder[0]].status, 'resolved');
  await server.close();
});

test('Child Run 自己等待审批：Parent 保持 waiting/child_run；子审批恢复后子完成并交付 ChildResult，父 Resume 完成；工具只执行一次', async () => {
  const { home, memberDir, ws } = await setupHome('child-approval', { approvalPolicy: { requiredTools: ['write'], version: 'child-adv-policy' } });
  const childFile = path.join(ws, 'child-approved.txt');
  let parentSecond = 0;
  const server = await modelServer(async ({ body }) => {
    const text = lastUserText(body);
    const toolMsgs = body.messages.filter((m) => m.role === 'tool');
    if (text.includes('父请子写')) {
      if (toolMsgs.length === 0) {
        return { chunks: toolChunks([{ id: 'call_child_approval', name: 'child_run', args: { objective: '子审批写文件任务', allowedCapabilities: ['write'] } }]) };
      }
      parentSecond += 1;
      const parsed = JSON.parse(String(toolMsgs[0].content));
      assert.equal(parsed.status, 'completed');
      return { chunks: textChunks('父收到子审批写入完成') };
    }
    if (text.includes('子审批写文件任务')) {
      if (toolMsgs.length === 0) {
        return { chunks: toolChunks([{ id: 'call_child_write_approval', name: 'write', args: { file_path: childFile, content: 'child-ok' } }]) };
      }
      assert.equal(fs.existsSync(childFile), true);
      assert.ok(toolMsgs.some((m) => String(m.content).includes('已新建') || String(m.content).includes('已覆盖')));
      return { chunks: textChunks('子写文件完成') };
    }
    return { chunks: textChunks('未知') };
  });
  const { service } = startService({ home, memberDir, baseUrl: server.baseUrl, concurrency: 2 });
  await service.startupBarrier;
  service.handleRequest({ id: 'req-ca', sessionId: 's-parent', text: '父请子写文件' });
  assert.ok(await waitFor(() => {
    const runs = runsOf(memberDir);
    return runs.length === 2 && runs.some((r) => r.sessionId !== 's-parent' && r.state.run.status === 'waiting' && r.state.run.waitingReason === 'approval');
  }), 'Child Run 应进入 waiting/approval，Parent 保持 waiting/child_run');
  assert.equal(fs.existsSync(childFile), false, '子审批前不得写文件');
  const parentInfo = runsOf(memberDir).find((r) => r.sessionId === 's-parent');
  const childInfo = runsOf(memberDir).find((r) => r.sessionId !== 's-parent');
  assert.equal(parentInfo.state.run.status, 'waiting');
  assert.equal(parentInfo.state.run.waitingReason, 'child_run');
  assert.equal(childInfo.state.run.status, 'waiting');
  assert.equal(childInfo.state.run.waitingReason, 'approval');
  const childInterruption = childInfo.state.projection.interruptions[childInfo.state.projection.pendingInterruptionId];
  const childApprovalId = childInterruption.payload.approvalId;
  await decideApproval({ memberDir, sessionId: childInfo.sessionId, runId: childInfo.runId, approvalId: childApprovalId, decision: 'approved', decidedBy: 'user:chair' });
  const resolved = await resolveRunInterruption({
    memberDir, sessionId: childInfo.sessionId, runId: childInfo.runId,
    interruptionId: childInterruption.interruptionId,
    resolution: { approvalId: childApprovalId, decision: 'approved' },
    source: 'approval', idempotencyKey: 'child-approval-1',
  });
  assert.equal(resolved.ok, true);
  // Host bootstrap 扫描到 Child ResumeRequest → Scheduler 恢复子 Run → ChildResult → 父 Resume
  await service.runBootstrap();
  assert.ok(await waitFor(() => {
    const runs = runsOf(memberDir);
    return runs.length === 2 && runs.every((r) => r.state.run.status === 'completed');
  }), `父子 Run 应完成；runs=${JSON.stringify(runsOf(memberDir).map((r) => [r.sessionId, r.state.run.status, r.state.run.waitingReason]))} diags=${JSON.stringify(service.diagnostics.slice(-5))}`);
  assert.equal(fs.existsSync(childFile), true);
  assert.equal(fs.readFileSync(childFile, 'utf8'), 'child-ok');
  const parentAfter = loadRunState({ memberDir, sessionId: parentInfo.sessionId, runId: parentInfo.runId });
  const childAfter = loadRunState({ memberDir, sessionId: childInfo.sessionId, runId: childInfo.runId });
  assert.equal(childAfter.run.status, 'completed');
  assert.equal(parentAfter.run.status, 'completed');
  assert.equal(parentAfter.projection.childResults[childAfter.run.runId].status, 'completed');
  assert.equal(parentSecond, 1);
  await server.close();
});

test('Parent 取消传播：父等待 child_run 取消 → 子 Run 取消（不复活父，不留下运行中子 Run）', async () => {
  const { home, memberDir } = await setupHome('parent-cancel');
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const server = await modelServer(async ({ body }) => {
    const text = lastUserText(body);
    if (text.includes('父取消传播')) {
      return { chunks: toolChunks([
        { id: 'call_pc_a', name: 'child_run', args: { objective: '慢子一', allowedCapabilities: [] } },
        { id: 'call_pc_b', name: 'child_run', args: { objective: '慢子二', allowedCapabilities: [] } },
      ]) };
    }
    if (text.includes('慢子一') || text.includes('慢子二')) {
      await held;
      return { chunks: textChunks('子结果不应交付父') };
    }
    return { chunks: textChunks('父不应完成') };
  });
  const { service } = startService({ home, memberDir, baseUrl: server.baseUrl, concurrency: 3 });
  await service.startupBarrier;
  service.handleRequest({ id: 'req-pc', sessionId: 's-parent', text: '父取消传播' });
  assert.ok(await waitFor(() => {
    const runs = runsOf(memberDir);
    return runs.length === 3 && runs.filter((r) => r.sessionId !== 's-parent').every((r) => r.state.run.status === 'running');
  }), '两个子 Run 应已开始运行');
  const parentInfo = runsOf(memberDir).find((r) => r.sessionId === 's-parent');
  assert.equal(parentInfo.state.run.status, 'waiting');
  const cancelled = await service.cancelWaitingRun({ sessionId: 's-parent', runId: parentInfo.runId, reason: '用户取消父任务' });
  assert.equal(cancelled.ok, true);
  release();
  assert.ok(await waitFor(() => {
    const runs = runsOf(memberDir);
    return runs.every((r) => ['cancelled', 'completed', 'failed'].includes(r.state.run.status));
  }), `父/子 Run 应结束；runs=${JSON.stringify(runsOf(memberDir).map((r) => [r.sessionId, r.state.run.status]))}`);
  const parentAfter = loadRunState({ memberDir, sessionId: parentInfo.sessionId, runId: parentInfo.runId });
  assert.equal(parentAfter.run.status, 'cancelled', '父 Run 不得被迟到子结果复活');
  const childRuns = runsOf(memberDir).filter((r) => r.sessionId !== 's-parent');
  assert.equal(childRuns.every((r) => r.state.run.status === 'cancelled'), true, 'Parent 取消应传播到活跃 Child Run');
  const parentEvents = inspectRunEventLog({ memberDir, sessionId: parentAfter.run.sessionId, runId: parentAfter.run.runId }).events.map((e) => e.type);
  assert.ok(parentEvents.includes('run/cancelled'));
  assert.ok(parentEvents.includes('interruption/cancelled'));
  assert.equal(parentEvents.includes('run/resumed'), false);
  // 迟到子结果仍持久化但不恢复父：
  for (const child of childRuns) {
    assert.ok(await waitFor(() => fs.existsSync(path.join(memberDir, 'runs', child.sessionId, child.runId, 'child-result.json'))), '迟到/取消 ChildResult 仍应持久化');
  }
  await server.close();
});

test('单个 Child 取消不取消兄弟：一个被取消交付 cancelled，另一个正常完成，父聚合两者后恢复完成', async () => {
  const { home, memberDir } = await setupHome('sibling-cancel');
  let releaseB;
  const holdB = new Promise((resolve) => { releaseB = resolve; });
  let arrivedB = false;
  const server = await modelServer(async ({ body }) => {
    const text = lastUserText(body);
    const toolMsgs = body.messages.filter((m) => m.role === 'tool');
    if (text.includes('父单子取消')) {
      if (toolMsgs.length === 0) {
        return { chunks: toolChunks([
          { id: 'call_sc_a', name: 'child_run', args: { objective: '可取消子A', allowedCapabilities: [] } },
          { id: 'call_sc_b', name: 'child_run', args: { objective: '兄弟子B', allowedCapabilities: [] } },
        ]) };
      }
      const parsed = toolMsgs.map((m) => JSON.parse(String(m.content)));
      const statuses = parsed.map((r) => r.status).sort();
      assert.deepEqual(statuses, ['cancelled', 'completed']);
      return { chunks: textChunks('父收到一取消一完成') };
    }
    if (text.includes('可取消子A')) {
      // 子 A 慢请求，等待被取消
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return { chunks: textChunks('A 不应完成') };
    }
    if (text.includes('兄弟子B')) {
      arrivedB = true;
      await holdB;
      return { chunks: textChunks('B 正常完成') };
    }
    return { chunks: textChunks('未知') };
  });
  const { service } = startService({ home, memberDir, baseUrl: server.baseUrl, concurrency: 3 });
  await service.startupBarrier;
  service.handleRequest({ id: 'req-sc', sessionId: 's-parent', text: '父单子取消' });
  assert.ok(await waitFor(() => {
    const runs = runsOf(memberDir);
    return runs.length === 3 && runs.filter((r) => r.sessionId !== 's-parent').every((r) => r.state.run.status === 'running') && arrivedB;
  }), '两个子 Run 应运行中');
  const parentInfo = runsOf(memberDir).find((r) => r.sessionId === 's-parent');
  const childRuns = runsOf(memberDir).filter((r) => r.sessionId !== 's-parent');
  const target = childRuns.find((r) => Object.values(r.state.projection.actions).length === 0 && r.state.request?.objective === undefined ? false : true);
  // 通过 request objective 对齐
  const parentState = parentInfo.state;
  const reqA = Object.values(parentState.projection.childRequests).find((r) => r.objective === '可取消子A');
  const reqB = Object.values(parentState.projection.childRequests).find((r) => r.objective === '兄弟子B');
  const cancelOut = await service.childRunManager.cancelChildRequest({
    parentSessionId: 's-parent', parentRunId: parentInfo.runId, childRequestId: reqA.requestId, reason: '只取消 A',
  });
  assert.equal(cancelOut.ok, true);
  releaseB();
  assert.ok(await waitFor(() => {
    const runs = runsOf(memberDir);
    return runs.length === 3 && runs.every((r) => ['completed', 'failed', 'cancelled'].includes(r.state.run.status));
  }), `应一取消一完成并父完成；runs=${JSON.stringify(runsOf(memberDir).map((r) => [r.sessionId, r.state.run.status]))}`);
  const childA = loadRunState({ memberDir, sessionId: reqA.childSessionId, runId: reqA.childRunId });
  const childB = loadRunState({ memberDir, sessionId: reqB.childSessionId, runId: reqB.childRunId });
  assert.equal(childA.run.status, 'cancelled', '被取消的子 Run 应 cancelled，兄弟不被取消');
  assert.equal(childB.run.status, 'completed', '兄弟 Child Run 正常完成');
  const parentAfter = loadRunState({ memberDir, sessionId: parentInfo.sessionId, runId: parentInfo.runId });
  assert.equal(parentAfter.run.status, 'completed');
  const results = Object.values(parentAfter.projection.childResults);
  assert.deepEqual(results.map((r) => r.status).sort(), ['cancelled', 'completed']);
  await server.close();
});


test('重复 ChildRunRequest：同幂等键/同 providerCallId 幂等返回同一 Child Run，不重复创建；内容冲突拒绝', async () => {
  const { memberDir } = await setupHome('duplicate');
  const parentSession = 's-parent-dup';
  const parent = createRun({ memberId: 'm-dup', sessionId: parentSession, turnId: 'turn-dup', kind: 'primary' }, { now: new Date().toISOString() });
  const persistence = createRunPersistence({ memberDir, memberId: 'm-dup', sessionId: parentSession, runId: parent.runId, turnId: parent.turnId });
  await persistence.append('run/created', { run: parent, request: { text: 'dup', mode: 'normal' } });
  const running = transitionRun(parent, 'running', { at: new Date().toISOString() });
  await persistence.recordRun(running, 'run/started');
  const parentStep = createStep({ runId: parent.runId, sequence: 1, kind: 'waiting', status: 'pending' });
  await persistence.recordStep(parentStep, 'step/created');
  const manager = createChildRunManager({ memberDir, owner: null, enqueueChild: null });
  const first = await manager.requestChildRun({
    parentSessionId: parentSession, parentRunId: parent.runId, parentStepId: parentStep.stepId,
    objective: '重复请求内容', input: { a: 1 }, allowedCapabilities: [], providerCallId: 'call_dup_1',
    memberId: 'm-dup', idempotencyKey: 'dup-key-1', schedule: false,
  });
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  const before = listRunLogFiles(memberDir).length;
  assert.equal(before, 2, '父 Run + 一个 Child Run');
  const second = await manager.requestChildRun({
    parentSessionId: parentSession, parentRunId: parent.runId, parentStepId: parentStep.stepId,
    objective: '重复请求内容', input: { a: 1 }, allowedCapabilities: [], providerCallId: 'call_dup_1',
    memberId: 'm-dup', idempotencyKey: 'dup-key-1', schedule: false,
  });
  assert.equal(second.duplicate, true);
  assert.equal(second.childRequest.requestId, first.childRequest.requestId);
  assert.equal(second.childRequest.childRunId, first.childRequest.childRunId);
  assert.equal(listRunLogFiles(memberDir).length, before, '重复请求不得创建第二个 Child Run');
  await assert.rejects(() => manager.requestChildRun({
    parentSessionId: parentSession, parentRunId: parent.runId, parentStepId: parentStep.stepId,
    objective: '不同内容', input: { a: 1 }, allowedCapabilities: [], providerCallId: 'call_dup_1',
    memberId: 'm-dup', idempotencyKey: 'dup-key-1', schedule: false,
  }), (e) => e.code === 'CHILD_REQUEST_CONFLICT');
  const parentState = loadRunState({ memberDir, sessionId: parentSession, runId: parent.runId });
  assert.equal(parentState.projection.childRequestOrder.length, 1);
});

test('Child Run 未知副作用：交付 outcome_unknown ChildResult 给 Parent，Child 保持 waiting/outcome_reconciliation，不自动重派发', async () => {
  const { home, memberDir, ws } = await setupHome('child-unknown');
  const server = await modelServer(async ({ body }) => {
    const text = lastUserText(body);
    const toolMsgs = body.messages.filter((m) => m.role === 'tool');
    if (text.includes('父未知副作用测试')) {
      if (toolMsgs.length === 0) {
        return { chunks: toolChunks([{ id: 'call_child_unknown', name: 'child_run', args: { objective: '子未知副作用任务', allowedCapabilities: ['write'] } }]) };
      }
      const parsed = JSON.parse(String(toolMsgs[0].content));
      assert.equal(parsed.status, 'outcome_unknown');
      return { chunks: textChunks('父收到子任务未知副作用结果并停在安全边界') };
    }
    if (text.includes('子未知副作用任务')) {
      if (toolMsgs.length === 0) {
        // 写到秘密路径：写工具在派发后抛错；非只读工具保守判 outcome_unknown（不伪造未发生）
        return { chunks: toolChunks([{ id: 'call_child_unknown_write', name: 'write', args: { file_path: 'C:/my/key/p5-child-unknown-secret.txt', content: 'x' } }]) };
      }
      throw new Error('子模型不应再次被请求');
    }
    return { chunks: textChunks('未知') };
  });
  const { service } = startService({ home, memberDir, baseUrl: server.baseUrl, concurrency: 2 });
  await service.startupBarrier;
  service.handleRequest({ id: 'req-unknown', sessionId: 's-parent', text: '父未知副作用测试' });
  assert.ok(await waitFor(() => {
    const parent = runsOf(memberDir).find((r) => r.sessionId === 's-parent');
    return parent?.state.run.status === 'completed';
  }), `父 Run 应收到 outcome_unknown 子结果后完成；runs=${JSON.stringify(runsOf(memberDir).map((r) => [r.sessionId, r.state.run.status, r.state.run.waitingReason, r.state.run.error, r.state.log.events.map(e=>e.type)]))} diag=${JSON.stringify(service.diagnostics.slice(-5))}`);
  const parentInfo = runsOf(memberDir).find((r) => r.sessionId === 's-parent');
  const childInfo = runsOf(memberDir).find((r) => r.sessionId !== 's-parent');
  const childState = loadRunState({ memberDir, sessionId: childInfo.sessionId, runId: childInfo.runId });
  assert.equal(childState.run.status, 'waiting');
  assert.equal(childState.run.waitingReason, 'outcome_reconciliation');
  const result = loadRunState({ memberDir, sessionId: parentInfo.sessionId, runId: parentInfo.runId }).projection.childResults[childInfo.runId];
  assert.equal(result.status, 'outcome_unknown');
  assert.equal(result.error?.code, 'TOOL_OUTCOME_UNKNOWN');
  const childEvents = inspectRunEventLog({ memberDir, sessionId: childInfo.sessionId, runId: childInfo.runId }).events.map((e) => e.type);
  assert.equal(childEvents.filter((e) => e === 'action/dispatched').length, 1);
  assert.equal(childEvents.includes('action/outcome_unknown'), true);
  const reqCountBefore = server.requests.length;
  await service.runBootstrap();
  await sleep(120);
  assert.equal(server.requests.length, reqCountBefore, '周期/重启恢复不得重新请求模型或重派发未知副作用');
  const childAfter = loadRunState({ memberDir, sessionId: childInfo.sessionId, runId: childInfo.runId });
  assert.equal(childAfter.run.status, 'waiting');
  assert.equal(childAfter.run.waitingReason, 'outcome_reconciliation');
  const afterLog = inspectRunEventLog({ memberDir, sessionId: childInfo.sessionId, runId: childInfo.runId });
  assert.equal(afterLog.events.filter((e) => e.type === 'action/dispatched').length, 1);
  await server.close();
});

test('Child 完成但 Parent 尚未恢复（崩溃窗口）：recoverPendingChildWaits 从持久化 ChildResult 统一解决 Parent 等待并产生 ResumeRequest', async () => {
  const { memberDir } = await setupHome('crash-window');
  const parentSession = 's-parent-cw';
  const parent = createRun({ memberId: 'm-cw', sessionId: parentSession, turnId: 'turn-cw', kind: 'primary' }, { now: new Date().toISOString() });
  const persistence = createRunPersistence({ memberDir, memberId: 'm-cw', sessionId: parentSession, runId: parent.runId, turnId: parent.turnId });
  await persistence.append('run/created', { run: parent, request: { text: 'cw', mode: 'normal' } });
  let run = transitionRun(parent, 'running', { at: new Date().toISOString() });
  await persistence.recordRun(run, 'run/started');
  const step = createStep({ runId: parent.runId, sequence: 1, kind: 'waiting', status: 'pending' });
  await persistence.recordStep(step, 'step/created');
  const manager = createChildRunManager({ memberDir, owner: null, enqueueChild: null });
  const made = await manager.requestChildRun({
    parentSessionId: parentSession, parentRunId: parent.runId, parentStepId: step.stepId,
    objective: '已完成但父未恢复', allowedCapabilities: [], providerCallId: 'call_cw_child',
    memberId: 'm-cw', idempotencyKey: 'cw-child-1', schedule: false,
  });
  const worker = await createInterruptionWait({
    memberDir, sessionId: parentSession, runId: parent.runId, stepId: step.stepId,
    kind: 'child_run', reason: '等待 1 个 Child Run',
    payload: { childRequestIds: [made.childRequest.requestId], providerCallIds: ['call_cw_child'] },
  });
  // 模拟子 Run 已完成并落盘 ChildResult，但 Manager 在 resolve Parent 前崩溃：
  const childRequest = made.childRequest;
  const childResult = createChildResult({
    childRunId: childRequest.childRunId, parentRunId: parent.runId, requestId: childRequest.requestId,
    parentStepId: step.stepId, status: 'completed', summary: '崩溃窗口子结果',
    output: { text: '崩溃窗口子结果' }, artifactRefs: [], error: null,
  }, { now: new Date().toISOString() });
  writeChildResultFile({ memberDir, sessionId: childRequest.childSessionId, childRunId: childRequest.childRunId, result: childResult });
  // 父 Run 已记录 child/result_recorded 事件但未解决 interruption（用新持久化句柄写入事件）
  const parentState = loadRunState({ memberDir, sessionId: parentSession, runId: parent.runId });
  await parentState.persistence.recordChildResult(childResult);
  const before = loadRunState({ memberDir, sessionId: parentSession, runId: parent.runId });
  assert.equal(before.run.status, 'waiting');
  assert.equal(before.projection.interruptions[worker.interruption.interruptionId].status, 'pending');
  assert.equal(before.projection.resumeRequestOrder.length, 0);
  const resumeCallbacks = [];
  const recovering = createChildRunManager({ memberDir, owner: null, enqueueChild: null, onParentResumeReady: async (info) => { resumeCallbacks.push(info); return true; } });
  const recovered = await recovering.recoverPendingChildWaits();
  assert.equal(recovered.recovered.length, 1);
  assert.equal(resumeCallbacks.length, 1);
  const after = loadRunState({ memberDir, sessionId: parentSession, runId: parent.runId });
  assert.equal(after.projection.interruptions[worker.interruption.interruptionId].status, 'resolved');
  assert.equal(after.projection.resumeRequestOrder.length, 1);
  const req = after.projection.resumeRequests[after.projection.resumeRequestOrder[0]];
  assert.equal(req.status, 'pending');
  assert.equal(req.source, 'child_run');
  assert.equal(resumeCallbacks[0].parentRunId, parent.runId);
  // 再次恢复幂等：不重复创建 ResumeRequest
  await recovering.recoverPendingChildWaits();
  assert.equal(loadRunState({ memberDir, sessionId: parentSession, runId: parent.runId }).projection.resumeRequestOrder.length, 1);
});
