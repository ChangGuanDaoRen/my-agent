// Phase 5.7 P0-1/P0-2：统一 Run Mutation 回归测试（真实文件系统/文件锁/子进程/假模型）。
// 覆盖：双 Persistence 实例并发、多异步任务并发、ChildResult+ResumeRequest 并发、Approval 决策与恢复扫描并发、
// 不同 Run 并发、Projection 写失败、事件提交后进程退出、Stale Projection 重建、eventId 幂等/冲突、
// 业务幂等键去重、多进程并发写同一 Event Log、真实 Windows 跨进程文件锁竞争。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { admitRun } from '../kernel/runtime/run-admission.mjs';
import { createRunPersistence } from '../kernel/runtime/run-persistence.mjs';
import { withRunMutation } from '../kernel/runtime/run-mutation.mjs';
import { loadRunState } from '../kernel/runtime/run-state.mjs';
import {
  inspectRunEventLog, appendRunEvent, runEventLogFile,
} from '../kernel/runtime/event-store.mjs';
import {
  readOrRebuildRunProjection, projectionFile, saveRunProjection, inspectRunProjectionFile,
} from '../kernel/runtime/run-projection.mjs';
import { createInterruptionWait } from '../kernel/runtime/interruption-runtime.mjs';
import {
  resolveRunInterruption, scanPendingResumeRequests, recoverPendingWaitingJobs,
} from '../kernel/runtime/resume-coordinator.mjs';
import { decideApproval } from '../kernel/runtime/approval-manager.mjs';
import { createChildRunManager } from '../kernel/runtime/child-run-manager.mjs';
import { runCoordinator } from '../kernel/runtime/run-coordinator.mjs';
import { createRun, transitionRun, createStep } from '../kernel/domain/index.mjs';
import { withFileLock } from '../kernel/lockfile.mjs';
import { listJsonFiles, resumesDir } from '../kernel/runtime/interruption-store.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-p5-mutation-reg-'));
process.env.MY_AGENT_HOME = rootHome;
const dirs = [];
const servers = [];
after(async () => {
  for (const server of servers) { try { await server.close(); } catch {} }
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(rootHome, { recursive: true, force: true }).catch(() => {});
});

let homeSeq = 0;
async function setupMember(name) {
  const home = path.join(rootHome, `${name}-${++homeSeq}`);
  const memberDir = path.join(home, 'members', 'm-reg');
  await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  dirs.push(home);
  return { home, memberDir, memberId: 'm-reg' };
}
const MEMBER_ID = 'm-reg';
function newRun(overrides = {}) {
  const at = new Date().toISOString();
  return createRun({
    memberId: MEMBER_ID, sessionId: 's-reg', turnId: `turn-reg-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
    kind: 'primary', status: 'created', createdAt: at, ...overrides,
  }, { now: at });
}
async function admitQueued(memberDir, sessionId, text = '回归测试任务') {
  return admitRun({ memberDir, memberId: MEMBER_ID, sessionId, text });
}
function eventTypes(memberDir, sessionId, runId) {
  return inspectRunEventLog({ memberDir, sessionId, runId }).events.map((e) => e.type);
}
function assertContinuousSequences(memberDir, sessionId, runId) {
  const log = inspectRunEventLog({ memberDir, sessionId, runId });
  assert.equal(log.ok, true, `Event Log 必须完整可读：${log.code ?? ''}`);
  assert.deepEqual(log.events.map((e) => e.sequence), log.events.map((_, i) => i + 1), '事件序号必须从 1 连续');
  return log;
}

const textChunks = (text) => [
  { choices: [{ delta: { content: text } }] },
  { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } },
];
const toolChunks = (call) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
];
const llmFor = (baseUrl) => ({ baseUrl, apiKey: 'test-only-key', model: 'fake-model', maxTokens: 256, temperature: 0, contextWindow: 128000, timeoutMs: 5000, input: ['text'] });
async function modelServer(script) {
  let index = 0;
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(body);
    const reply = typeof script === 'function' ? await script(index, body) : script[Math.min(index, script.length - 1)];
    index += 1;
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

function runNodeScript(scriptFile, args, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptFile, ...args], {
      cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error(`子进程超时：${path.basename(scriptFile)} stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}
async function writeTempScript(home, name, content) {
  await fsp.mkdir(home, { recursive: true });
  const file = path.join(home, name);
  await fsp.writeFile(file, content, 'utf8');
  return file;
}

test('P0-1-01：两个独立 Persistence 实例基于过期 Projection 并发追加同一 Run，序号连续且事件不丢', async () => {
  const { memberDir } = await setupMember('two-instances');
  const sessionId = 's-two-instances';
  const admitted = await admitQueued(memberDir, sessionId);
  assert.equal(admitted.projection.lastEventSequence, 2);
  const staleA = createRunPersistence({ memberDir, memberId: MEMBER_ID, sessionId, runId: admitted.runId, projection: admitted.projection });
  const staleB = createRunPersistence({ memberDir, memberId: MEMBER_ID, sessionId, runId: admitted.runId, projection: admitted.projection });
  const [resA, resB] = await Promise.all([
    staleA.append('recovery/applied', { recovery: { kind: 'two_instances', tag: 'A' } }, {}, { eventId: 'evt-reg-two-a' }),
    staleB.append('recovery/applied', { recovery: { kind: 'two_instances', tag: 'B' } }, {}, { eventId: 'evt-reg-two-b' }),
  ]);
  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);
  assert.equal(resA.duplicate, false);
  assert.equal(resB.duplicate, false);
  assert.deepEqual([resA.sequence, resB.sequence].sort((a, b) => a - b), [3, 4]);
  const log = assertContinuousSequences(memberDir, sessionId, admitted.runId);
  assert.equal(log.events.length, 4);
  const rebuilt = readOrRebuildRunProjection({ memberDir, sessionId, runId: admitted.runId });
  assert.equal(rebuilt.projection.lastEventSequence, 4);
  const tags = rebuilt.projection.recoveries.map((r) => r.tag).sort();
  assert.deepEqual(tags, ['A', 'B']);
  assert.equal(rebuilt.rebuilt, false, '最后完成的实例应写回包含全部事件的 Projection 缓存');
});

test('P0-1-02：多个异步任务同时追加同一 Run，全部成功且序号无重复、无跳号', async () => {
  const { memberDir } = await setupMember('async-tasks');
  const sessionId = 's-async-tasks';
  const admitted = await admitQueued(memberDir, sessionId);
  const count = 8;
  const instances = Array.from({ length: count }, () => createRunPersistence({
    memberDir, memberId: MEMBER_ID, sessionId, runId: admitted.runId, projection: admitted.projection,
  }));
  const results = await Promise.all(instances.map((p, i) => p.append(
    'recovery/applied',
    { recovery: { kind: 'async_tasks', tag: `T${i}` } },
    {},
    { eventId: `evt-reg-async-${i}` },
  )));
  assert.equal(results.every((r) => r.ok === true && r.duplicate === false), true);
  assert.deepEqual(results.map((r) => r.sequence).sort((a, b) => a - b), [3, 4, 5, 6, 7, 8, 9, 10]);
  const log = assertContinuousSequences(memberDir, sessionId, admitted.runId);
  assert.equal(log.events.length, 2 + count);
  const rebuilt = readOrRebuildRunProjection({ memberDir, sessionId, runId: admitted.runId });
  assert.equal(rebuilt.projection.lastEventSequence, 2 + count);
  assert.equal(new Set(rebuilt.projection.recoveries.map((r) => r.tag)).size, count);
});

test('P0-1-03：同一 Run 的 ChildResult 与 ResumeRequest 并发写入，最终状态连贯且只有一次结果/恢复事件', async () => {
  const { memberDir } = await setupMember('child-resume-race');
  const parentSession = 's-parent-race';
  const parent = newRun({ sessionId: parentSession, turnId: 'turn-parent-race' });
  const persistence = createRunPersistence({
    memberDir, memberId: MEMBER_ID, sessionId: parentSession, runId: parent.runId, turnId: parent.turnId,
  });
  await persistence.append('run/created', { run: parent, request: { text: '父并发测试', mode: 'normal' } });
  const running = transitionRun(parent, 'running', { at: new Date().toISOString() });
  await persistence.recordRun(running, 'run/started');
  const step = createStep({ runId: parent.runId, sequence: 1, kind: 'waiting', status: 'pending' });
  await persistence.recordStep(step, 'step/created');
  const manager = createChildRunManager({ memberDir, owner: null, enqueueChild: null });
  const made = await manager.requestChildRun({
    parentSessionId: parentSession, parentRunId: parent.runId, parentStepId: step.stepId,
    objective: '并发子任务', allowedCapabilities: [], providerCallId: 'call_race_child',
    memberId: MEMBER_ID, idempotencyKey: 'race-child-1', schedule: false,
  });
  const childRequest = made.childRequest;
  const wait = await createInterruptionWait({
    memberDir, sessionId: parentSession, runId: parent.runId, stepId: step.stepId,
    kind: 'child_run', reason: '等待 1 个 Child Run',
    payload: { childRequestIds: [childRequest.requestId], providerCallIds: ['call_race_child'] },
  });
  const childRunId = childRequest.childRunId;
  const resolution = {
    childResults: [{
      childRunId, requestId: childRequest.requestId, status: 'completed',
      summary: '并发子结果', output: null, artifactRefs: [], error: null,
    }],
    childRequestIds: [childRequest.requestId],
    reason: 'child_result',
  };
  const [recordOutcome, resumeResolved] = await Promise.allSettled([
    manager.recordChildOutcome({
      childRunId, childSessionId: childRequest.childSessionId,
      parentSessionId: parentSession, parentRunId: parent.runId, childRequestId: childRequest.requestId,
      status: 'completed', summary: '并发子结果', output: null, artifactRefs: [], error: null,
    }),
    resolveRunInterruption({
      memberDir, sessionId: parentSession, runId: parent.runId,
      interruptionId: wait.interruption.interruptionId, resolution,
      source: 'child_run',
      idempotencyKey: `child-results:${parent.runId}:${wait.interruption.interruptionId}:${childRunId}`,
      requestedBy: 'child_run_manager',
    }),
  ]);
  assert.equal(recordOutcome.status, 'fulfilled', `recordChildOutcome 失败：${recordOutcome.reason?.stack ?? ''}`);
  assert.equal(resumeResolved.status, 'fulfilled', `resolveRunInterruption 失败：${resumeResolved.reason?.stack ?? ''}`);
  assert.equal(recordOutcome.value.ok, true);
  assert.equal(resumeResolved.value.ok, true);
  const finalState = loadRunState({ memberDir, sessionId: parentSession, runId: parent.runId });
  assert.equal(finalState.ok, true);
  assert.equal(finalState.projection.childResults[childRunId]?.status, 'completed');
  assert.equal(finalState.projection.childResults[childRunId]?.summary, '并发子结果');
  assert.equal(finalState.projection.interruptions[wait.interruption.interruptionId]?.status, 'resolved');
  assert.equal(finalState.projection.resumeRequestOrder.length, 1);
  const resumeReq = finalState.projection.resumeRequests[finalState.projection.resumeRequestOrder[0]];
  assert.equal(resumeReq.status, 'pending');
  const log = assertContinuousSequences(memberDir, parentSession, parent.runId);
  const types = log.events.map((e) => e.type);
  assert.equal(types.filter((t) => t === 'child/result_recorded').length, 1);
  assert.equal(types.filter((t) => t === 'interruption/resolved').length, 1);
  assert.equal(types.filter((t) => t === 'run/resume_requested').length, 1);
  assert.equal(log.events.some((e) => e.eventId && e.sequence < 0), false);
});

test('P0-1-04：Approval 决策与 Parent 恢复扫描并发，审批/事件/文件一致且不产生重复 ResumeRequest', async () => {
  const { memberDir } = await setupMember('approval-scan-race');
  const sessionId = 's-approval-race';
  const member = {
    id: MEMBER_ID, name: '审批并发测试委员', profile: { permissionLevel: 'user', profileRevision: 1 },
    approvalPolicy: { requiredTools: ['write'], version: 'reg-policy-v1' },
  };
  const server = await modelServer([
    { chunks: toolChunks({ id: 'call_reg_write', name: 'write', args: { file_path: 'reg.txt', content: 'x' } }) },
  ]);
  let executed = 0;
  const runtime = {
    tools: [{ name: 'write', description: '写文件', parameters: { type: 'object', properties: {} }, execute: async () => { executed += 1; return 'written'; } }],
    stats: { mcpMs: 0 }, close() {},
  };
  const result = await runCoordinator({
    member, memberDir, sessionId, text: '审批并发测试', emit: () => {}, llm: llmFor(server.baseUrl), runtime,
    mode: '', researchStage: 'research',
  });
  await server.close();
  assert.equal(result.waiting, true);
  assert.equal(result.waitingReason, 'approval');
  assert.equal(executed, 0);
  const runId = result.run.runId;
  const approvalId = result.approval.approvalId;
  const initialState = loadRunState({ memberDir, sessionId, runId });
  const interruptionId = initialState.projection.pendingInterruptionId;
  const [decisionResult, scanA, scanB] = await Promise.all([
    decideApproval({ memberDir, sessionId, runId, approvalId, decision: 'approved', decidedBy: 'user:chair', note: '并发批准' }),
    recoverPendingWaitingJobs({ memberDir }).catch((e) => ({ jobs: [], diagnostics: [{ code: 'SCAN_THREW', message: String(e?.message ?? e) }] })),
    recoverPendingWaitingJobs({ memberDir }).catch((e) => ({ jobs: [], diagnostics: [{ code: 'SCAN_THREW', message: String(e?.message ?? e) }] })),
  ]);
  assert.equal(decisionResult.ok, true);
  assert.equal(decisionResult.approval.status, 'approved');
  assert.deepEqual(scanA.diagnostics.filter((d) => /ORDER|SEQUENCE|CORRUPT|MISMATCH/i.test(JSON.stringify(d))), []);
  assert.deepEqual(scanB.diagnostics.filter((d) => /ORDER|SEQUENCE|CORRUPT|MISMATCH/i.test(JSON.stringify(d))), []);
  let state = loadRunState({ memberDir, sessionId, runId });
  const approval = state.projection.approvals[approvalId];
  assert.equal(approval.status, 'approved');
  assert.equal(approval.decision, 'approved');
  if (state.projection.interruptions[interruptionId].status === 'pending') {
    await resolveRunInterruption({
      memberDir, sessionId, runId, interruptionId,
      resolution: { approvalId, decision: 'approved' },
      source: 'approval', idempotencyKey: `recover-approval:${approvalId}`, requestedBy: 'recovery',
    });
  }
  const duplicateResolve = await resolveRunInterruption({
    memberDir, sessionId, runId, interruptionId,
    resolution: { approvalId, decision: 'approved' },
    source: 'approval', idempotencyKey: 'manual-retry-after-race', requestedBy: 'user',
  });
  assert.equal(duplicateResolve.ok, true);
  assert.equal(duplicateResolve.resumeRequest.status, 'pending');
  state = loadRunState({ memberDir, sessionId, runId });
  assert.equal(state.projection.interruptions[interruptionId].status, 'resolved');
  assert.equal(state.projection.resumeRequestOrder.length, 1);
  const scan = scanPendingResumeRequests({ memberDir });
  assert.equal(scan.jobs.filter((j) => j.runId === runId).length, 1);
  assert.equal(scan.jobs.find((j) => j.runId === runId).resumeRequestId, duplicateResolve.resumeRequest.resumeRequestId);
  const log = assertContinuousSequences(memberDir, sessionId, runId);
  const types = log.events.map((e) => e.type);
  assert.equal(types.filter((t) => t === 'approval/decided').length, 1);
  assert.equal(types.filter((t) => t === 'interruption/resolved').length, 1);
  assert.equal(types.filter((t) => t === 'run/resume_requested').length, 1);
  assert.equal(executed, 0, '审批决策/恢复扫描不直接派发工具');
});

test('P0-1-05：不同 Run 并发写互不阻塞、不串数据，各自序号独立连续', async () => {
  const { memberDir } = await setupMember('different-runs');
  const [runA, runB] = await Promise.all([
    admitQueued(memberDir, 's-diff-a', '任务 A'),
    admitQueued(memberDir, 's-diff-b', '任务 B'),
  ]);
  const tasks = [];
  for (let i = 0; i < 3; i += 1) {
    const pA = createRunPersistence({ memberDir, memberId: MEMBER_ID, sessionId: 's-diff-a', runId: runA.runId, projection: runA.projection });
    const pB = createRunPersistence({ memberDir, memberId: MEMBER_ID, sessionId: 's-diff-b', runId: runB.runId, projection: runB.projection });
    tasks.push(pA.append('recovery/applied', { recovery: { kind: 'diff_run', tag: `A${i}` } }, {}, { eventId: `evt-diff-a-${i}` }));
    tasks.push(pB.append('recovery/applied', { recovery: { kind: 'diff_run', tag: `B${i}` } }, {}, { eventId: `evt-diff-b-${i}` }));
  }
  const settled = await Promise.all(tasks);
  assert.equal(settled.every((r) => r.ok === true && r.duplicate === false), true);
  const logA = assertContinuousSequences(memberDir, 's-diff-a', runA.runId);
  const logB = assertContinuousSequences(memberDir, 's-diff-b', runB.runId);
  assert.equal(logA.events.length, 5);
  assert.equal(logB.events.length, 5);
  assert.equal(logA.events.every((e) => e.runId === runA.runId), true);
  assert.equal(logB.events.every((e) => e.runId === runB.runId), true);
  const projA = readOrRebuildRunProjection({ memberDir, sessionId: 's-diff-a', runId: runA.runId });
  const projB = readOrRebuildRunProjection({ memberDir, sessionId: 's-diff-b', runId: runB.runId });
  assert.deepEqual(projA.projection.recoveries.map((r) => r.tag).sort(), ['A0', 'A1', 'A2']);
  assert.deepEqual(projB.projection.recoveries.map((r) => r.tag).sort(), ['B0', 'B1', 'B2']);
  assert.equal(projA.projection.runId !== projB.projection.runId, true);
});

test('P0-1-06：Event fsync 已提交但 Projection 写失败：事件保留、告警记录、可从 Event Log 重建', async () => {
  const { memberDir } = await setupMember('projection-write-fail');
  const sessionId = 's-proj-fail';
  const admitted = await admitQueued(memberDir, sessionId);
  const projFile = projectionFile(memberDir, sessionId, admitted.runId);
  fs.rmSync(projFile, { force: true });
  fs.mkdirSync(projFile, { recursive: true });
  fs.writeFileSync(path.join(projFile, 'marker'), 'block rename', 'utf8');
  const persistence = createRunPersistence({
    memberDir, memberId: MEMBER_ID, sessionId, runId: admitted.runId, projection: admitted.projection,
  });
  const res = await persistence.append(
    'recovery/applied', { recovery: { kind: 'projection_fail', tag: 'committed-only-in-log' } }, {}, { eventId: 'evt-proj-fail-1' },
  );
  assert.equal(res.ok, true);
  assert.equal(res.duplicate, false);
  assert.equal(res.sequence, 3);
  assert.equal(persistence.projectionWarnings.length >= 1, true, 'Projection 写失败必须记录 warn 而非回滚事件');
  assert.equal(persistence.projectionWarnings[0].code, 'RUN_PROJECTION_WRITE_FAILED');
  const log = assertContinuousSequences(memberDir, sessionId, admitted.runId);
  assert.equal(log.events.length, 3);
  const rebuiltWhileBlocked = readOrRebuildRunProjection({ memberDir, sessionId, runId: admitted.runId });
  assert.equal(rebuiltWhileBlocked.rebuilt, true);
  assert.equal(rebuiltWhileBlocked.written, false);
  assert.equal(rebuiltWhileBlocked.projection.lastEventSequence, 3);
  assert.equal(rebuiltWhileBlocked.projection.recoveries.some((r) => r.tag === 'committed-only-in-log'), true);
  fs.rmSync(projFile, { recursive: true, force: true });
  const rebuiltAfter = readOrRebuildRunProjection({ memberDir, sessionId, runId: admitted.runId });
  assert.equal(rebuiltAfter.projection.lastEventSequence, 3);
  assert.equal(rebuiltAfter.written, true);
  assert.equal(readOrRebuildRunProjection({ memberDir, sessionId, runId: admitted.runId }).rebuilt, false);
  assert.equal(loadRunState({ memberDir, sessionId, runId: admitted.runId }).ok, true);
});

test('P0-1-07：事件提交后进程在更新 Projection 前退出：重启后从 Event Log 重建，不丢已提交事件', async () => {
  const { home, memberDir } = await setupMember('exit-after-event');
  const sessionId = 's-exit-event';
  const admitted = await admitQueued(memberDir, sessionId);
  const projBefore = inspectRunProjectionFile({ memberDir, sessionId, runId: admitted.runId });
  assert.equal(projBefore.ok, true);
  assert.equal(projBefore.projection.lastEventSequence, 2);
  const appendScript = await writeTempScript(home, 'append-and-exit.mjs', `
import { appendRunEvent } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'kernel/runtime/event-store.mjs')).href)};
const [memberDir, sessionId, runId] = process.argv.slice(2);
const res = await appendRunEvent({
  memberDir, memberId: ${JSON.stringify(MEMBER_ID)}, sessionId, runId,
  event: { type: 'recovery/applied', payload: { recovery: { kind: 'crash_exit', tag: 'after_event_commit' } }, occurredAt: new Date().toISOString() },
});
process.stdout.write(JSON.stringify({ ok: res.ok, sequence: res.sequence }));
process.exit(0);
`);
  const child = await runNodeScript(appendScript, [memberDir, sessionId, admitted.runId]);
  assert.equal(child.code, 0, `子进程应正常退出：${child.stderr}`);
  const parsed = JSON.parse(child.stdout.trim().split('\n').pop());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.sequence, 3);
  const preCrashCache = inspectRunProjectionFile({ memberDir, sessionId, runId: admitted.runId });
  assert.equal(preCrashCache.ok, true);
  assert.equal(preCrashCache.projection.lastEventSequence, 2, '崩溃后磁盘上的 Projection 缓存应停留在 seq 2');
  const log = assertContinuousSequences(memberDir, sessionId, admitted.runId);
  assert.equal(log.events.length, 3);
  const rebuilt = readOrRebuildRunProjection({ memberDir, sessionId, runId: admitted.runId });
  assert.equal(rebuilt.rebuilt, true);
  assert.equal(rebuilt.projection.lastEventSequence, 3);
  assert.equal(rebuilt.projection.recoveries.some((r) => r.tag === 'after_event_commit'), true);
  const state = loadRunState({ memberDir, sessionId, runId: admitted.runId });
  assert.equal(state.ok, true);
  assert.equal(state.run.status, 'queued');
  assert.equal(state.projection.lastEventSequence, 3);
});

test('P0-1-08：Stale/损坏 Projection 缓存加载时按 Event Log 重建，不返回旧快照', async () => {
  const { memberDir } = await setupMember('stale-projection');
  const sessionId = 's-stale-proj';
  const admitted = await admitQueued(memberDir, sessionId);
  await appendRunEvent({
    memberDir, memberId: MEMBER_ID, sessionId, runId: admitted.runId,
    event: { type: 'recovery/applied', payload: { recovery: { kind: 'stale_proj', tag: 'newer-event' } }, occurredAt: new Date().toISOString() },
  });
  const staleReport = inspectRunProjectionFile({ memberDir, sessionId, runId: admitted.runId });
  assert.equal(staleReport.ok, true);
  assert.equal(staleReport.projection.lastEventSequence, 2);
  const rebuiltFromStale = readOrRebuildRunProjection({ memberDir, sessionId, runId: admitted.runId });
  assert.equal(rebuiltFromStale.rebuilt, true);
  assert.equal(rebuiltFromStale.projection.lastEventSequence, 3);
  assert.equal(rebuiltFromStale.projection.recoveries.some((r) => r.tag === 'newer-event'), true);
  // 人为写回旧缓存并破坏为不可解析内容，仍必须重建而非使用/崩溃
  saveRunProjection({ memberDir, sessionId, runId: admitted.runId, projection: admitted.projection });
  fs.writeFileSync(projectionFile(memberDir, sessionId, admitted.runId), '{broken-json', 'utf8');
  const corrupted = inspectRunProjectionFile({ memberDir, sessionId, runId: admitted.runId });
  assert.equal(corrupted.ok, false);
  const rebuiltFromCorrupt = readOrRebuildRunProjection({ memberDir, sessionId, runId: admitted.runId });
  assert.equal(rebuiltFromCorrupt.rebuilt, true);
  assert.equal(rebuiltFromCorrupt.projection.lastEventSequence, 3);
  assert.equal(rebuiltFromCorrupt.projection.recoveries.some((r) => r.tag === 'newer-event'), true);
  const state = loadRunState({ memberDir, sessionId, runId: admitted.runId });
  assert.equal(state.ok, true);
  assert.equal(state.projection.lastEventSequence, 3);
});

test('P0-1-09：相同 eventId+相同内容幂等返回原事件；同 eventId 不同内容拒绝', async () => {
  const { memberDir } = await setupMember('eventid-idem');
  const sessionId = 's-eventid-idem';
  const admitted = await admitQueued(memberDir, sessionId);
  const occurredAt = '2026-12-20T03:00:00.000Z';
  const spec = {
    eventId: 'evt-reg-idem-fixed', type: 'recovery/applied', occurredAt,
    payload: { recovery: { kind: 'idempotent', tag: 'same' } },
  };
  const first = await withRunMutation({ memberDir, sessionId, runId: admitted.runId }, (tx) => tx.append(spec));
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.sequence, 3);
  const retry = await withRunMutation({ memberDir, sessionId, runId: admitted.runId }, (tx) => tx.append(spec));
  assert.equal(retry.ok, true);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.sequence, 3);
  assert.equal(retry.event.eventId, 'evt-reg-idem-fixed');
  const parallelRetries = await Promise.all([1, 2, 3].map(() => withRunMutation({ memberDir, sessionId, runId: admitted.runId }, (tx) => tx.append(spec))));
  assert.equal(parallelRetries.every((r) => r.duplicate === true && r.sequence === 3), true);
  let conflictError = null;
  try {
    await withRunMutation({ memberDir, sessionId, runId: admitted.runId }, (tx) => tx.append({
      ...spec, payload: { recovery: { kind: 'idempotent', tag: 'different' } },
    }));
  } catch (error) { conflictError = error; }
  assert.equal(conflictError?.code, 'EVENT_ID_CONFLICT');
  const log = assertContinuousSequences(memberDir, sessionId, admitted.runId);
  assert.equal(log.events.length, 3);
  assert.equal(log.events.filter((e) => e.eventId === 'evt-reg-idem-fixed').length, 1);
  assert.equal(log.events[2].payload.recovery.tag, 'same');
});

test('P0-1-10：不同 Persistence 实例并发提交同一业务幂等键，只产生一个 ResumeRequest/事件/文件', async () => {
  const { memberDir } = await setupMember('business-idem');
  const sessionId = 's-biz-idem';
  const admitted = await admitQueued(memberDir, sessionId);
  const state = loadRunState({ memberDir, sessionId, runId: admitted.runId });
  const running = transitionRun(state.run, 'running', { at: new Date().toISOString() });
  await state.persistence.recordRun(running, 'run/started');
  const wait = await createInterruptionWait({
    memberDir, sessionId, runId: admitted.runId, kind: 'user_input', reason: '等待用户输入', payload: { question: '继续吗' },
  });
  const resolution = { text: '继续执行', confirmed: true };
  const calls = await Promise.all([1, 2, 3].map(() => resolveRunInterruption({
    memberDir, sessionId, runId: admitted.runId, interruptionId: wait.interruption.interruptionId,
    resolution, source: 'user', idempotencyKey: 'biz-idem-key-1', requestedBy: 'user',
  })));
  assert.equal(calls.every((r) => r.ok === true), true);
  assert.equal(calls.filter((r) => r.duplicate === false).length, 1);
  assert.equal(calls.filter((r) => r.duplicate === true).length, 2);
  assert.equal(new Set(calls.map((r) => r.resumeRequest.resumeRequestId)).size, 1);
  const finalState = loadRunState({ memberDir, sessionId, runId: admitted.runId });
  assert.equal(finalState.projection.resumeRequestOrder.length, 1);
  assert.equal(finalState.projection.resumeRequests[finalState.projection.resumeRequestOrder[0]].status, 'pending');
  assert.equal(listJsonFiles(resumesDir(memberDir, sessionId, admitted.runId)).length, 1);
  const log = assertContinuousSequences(memberDir, sessionId, admitted.runId);
  const types = log.events.map((e) => e.type);
  assert.equal(types.filter((t) => t === 'interruption/resolved').length, 1);
  assert.equal(types.filter((t) => t === 'run/resume_requested').length, 1);
  // 不同幂等键但不同 resolution 不能覆盖既有等待/请求
  await assert.rejects(() => resolveRunInterruption({
    memberDir, sessionId, runId: admitted.runId, interruptionId: wait.interruption.interruptionId,
    resolution: { text: '不同结果' }, source: 'user', idempotencyKey: 'biz-idem-key-1', requestedBy: 'user',
  }), (e) => e.code === 'RESUME_IDEMPOTENCY_CONFLICT');
  assert.equal(assertContinuousSequences(memberDir, sessionId, admitted.runId).events.length, log.events.length);
});

test('P0-1-11：多进程并发写同一 Run Event Log，跨进程锁串行化且序号连续无重复', async () => {
  const { home, memberDir } = await setupMember('multi-process');
  const sessionId = 's-multi-process';
  const admitted = await admitQueued(memberDir, sessionId);
  const script = await writeTempScript(home, 'append-multiprocess.mjs', `
import { withRunMutation } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'kernel/runtime/run-mutation.mjs')).href)};
const [memberDir, sessionId, runId, tag] = process.argv.slice(2);
const res = await withRunMutation({ memberDir, sessionId, runId, lockTimeoutMs: 20000 }, async (tx) => tx.append({
  type: 'recovery/applied',
  payload: { recovery: { kind: 'multiprocess', tag } },
  occurredAt: new Date().toISOString(),
}));
process.stdout.write(JSON.stringify({ tag, ok: res.ok, sequence: res.sequence, duplicate: res.duplicate }));
`);
  const tags = ['MP1', 'MP2', 'MP3', 'MP4'];
  const children = await Promise.all(tags.map((tag) => runNodeScript(script, [memberDir, sessionId, admitted.runId, tag])));
  for (const child of children) {
    assert.equal(child.code, 0, `子进程写事件失败：${child.stderr}`);
  }
  const parsed = children.map((child) => JSON.parse(child.stdout.trim().split('\n').pop()));
  assert.equal(parsed.every((r) => r.ok === true && r.duplicate === false), true);
  assert.deepEqual(parsed.map((r) => r.sequence).sort((a, b) => a - b), [3, 4, 5, 6]);
  const log = assertContinuousSequences(memberDir, sessionId, admitted.runId);
  assert.equal(log.events.length, 6);
  const logTags = log.events.filter((e) => e.type === 'recovery/applied').map((e) => e.payload.recovery.tag).sort();
  assert.deepEqual(logTags, tags);
  const rebuilt = readOrRebuildRunProjection({ memberDir, sessionId, runId: admitted.runId });
  assert.equal(rebuilt.projection.lastEventSequence, 6);
  assert.equal(rebuilt.projection.recoveries.length, 4);
});

test('P0-1-12：真实 Windows 跨进程文件锁竞争：持锁进程存活时超时拒绝，释放后可获取', async () => {
  const { home } = await setupMember('file-lock');
  const lockScript = await writeTempScript(home, 'hold-lock.mjs', `
import { withFileLock } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'kernel/lockfile.mjs')).href)};
const [lockFile, holdMs] = process.argv.slice(2);
await withFileLock(lockFile, async () => {
  process.stdout.write('LOCKED\\n');
  await new Promise((resolve) => setTimeout(resolve, Number(holdMs)));
}, { timeoutMs: 10000, staleMs: 60000 });
process.stdout.write('RELEASED\\n');
`);
  const lockFile = path.join(home, 'contend.lock');
  const holdMs = 700;
  const holder = spawn(process.execPath, [lockScript, lockFile, String(holdMs)], {
    cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const holderExit = new Promise((resolve, reject) => {
    holder.on('error', reject);
    holder.on('close', (code) => resolve(code));
  });
  let holderOut = '';
  let holderErr = '';
  const locked = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等待持锁进程超时 stdout=${holderOut} stderr=${holderErr}`)), 10000);
    holder.stdout.on('data', (chunk) => {
      holderOut += String(chunk);
      if (holderOut.includes('LOCKED')) { clearTimeout(timer); resolve(); }
    });
    holder.stderr.on('data', (chunk) => { holderErr += String(chunk); });
    holder.on('error', (error) => { clearTimeout(timer); reject(error); });
    holder.on('close', (code) => { if (!holderOut.includes('LOCKED')) { clearTimeout(timer); reject(new Error(`持锁进程提前退出 code=${code} stderr=${holderErr}`)); } });
  });
  await locked;
  let timeoutError = null;
  try {
    await withFileLock(lockFile, async () => 'should-not-run', {
      timeoutMs: 150, staleMs: 60000,
      onLocked: () => Object.assign(new Error('TEST_LOCK_TIMEOUT:锁被存活进程持有'), { code: 'TEST_LOCK_TIMEOUT' }),
    });
  } catch (error) { timeoutError = error; }
  assert.equal(timeoutError?.code, 'TEST_LOCK_TIMEOUT', '存活进程持锁期间不得抢占或误回收');
  const waitStarted = Date.now();
  const acquired = await withFileLock(lockFile, async () => 'acquired', { timeoutMs: 10000, staleMs: 60000 });
  const waitedMs = Date.now() - waitStarted;
  assert.equal(acquired, 'acquired');
  assert.equal(waitedMs >= 100, true, `应等待持锁进程释放后再获取，实际等待 ${waitedMs}ms`);
  const exitCode = await holderExit;
  assert.equal(exitCode, 0, `持锁进程应正常退出：${holderErr}`);
  assert.equal(holderOut.includes('RELEASED'), true);
  assert.equal(fs.existsSync(lockFile), false, '锁释放后不应残留锁文件');
});
