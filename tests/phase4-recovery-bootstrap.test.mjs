// Phase 4.3：Run Owner 判定、Recovery Bootstrap、Queued Run 持久化恢复、未知副作用阻断、损坏日志/Checkpoint/历史幂等。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createHostOwner, claimRunOwnership, releaseRunOwnership, inspectRunOwnership,
  isOwnerProcessAlive, runOwnerFile,
} from '../kernel/runtime/run-owner.mjs';
import { admitRun, cancelQueuedRun, loadRunForRecovery } from '../kernel/runtime/run-admission.mjs';
import { bootstrapRecovery } from '../kernel/runtime/recovery-bootstrap.mjs';
import { createRunPersistence } from '../kernel/runtime/run-persistence.mjs';
import { inspectRunEventLog, runEventLogFile } from '../kernel/runtime/event-store.mjs';
import { readOrRebuildRunProjection } from '../kernel/runtime/run-projection.mjs';
import { createCheckpointForRun } from '../kernel/runtime/checkpoint-store.mjs';
import { createAction, createStep, transitionRun, transitionStep, transitionAction } from '../kernel/domain/index.mjs';
import { createToolJournal } from '../kernel/tool-journal.mjs';
import { appendHistoryIdempotentLocked, loadHistory } from '../kernel/session.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); });
async function tempHome() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-p4-rec-'));
  dirs.push(dir);
  const memberDir = path.join(dir, 'members', 'm-rec');
  await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  await fsp.writeFile(path.join(memberDir, 'member.json'), JSON.stringify({
    id: 'm-rec', name: '恢复委员', profile: { permissionLevel: 'user' },
  }), 'utf8');
  return { home: dir, memberDir };
}
const DEAD_PID = 2_000_000_000;
const deadOwner = (tag = 'dead') => createHostOwner({ memberId: 'm-rec', generationId: 1, pid: DEAD_PID, ownerId: `owner-dead-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` });
const liveOwner = (tag = 'live') => createHostOwner({ memberId: 'm-rec', generationId: 2, pid: process.pid, ownerId: `owner-live-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function admitDead(memberDir, { sessionId = 's-rec', text = '恢复请求', requestId = 'req-r', owner = deadOwner() } = {}) {
  const admitted = await admitRun({ memberDir, memberId: 'm-rec', sessionId, text, requestId, owner, attachments: [] });
  return { ...admitted, owner };
}
async function markRunning(memberDir, admitted) {
  const p = createRunPersistence({
    memberDir, memberId: 'm-rec', sessionId: admitted.run.sessionId, runId: admitted.run.runId,
    turnId: admitted.run.turnId, taskId: admitted.run.taskId ?? null, projection: admitted.projection,
  });
  const run = transitionRun(admitted.run, 'running', { at: new Date().toISOString() });
  await p.recordRun(run, 'run/started');
  return { run, persistence: p };
}
async function addDispatchedAction(memberDir, admitted, { providerCallId = 'call_side', state = 'dispatched', resultMessage = null, writeHistory = false, sessionId = 's-rec' } = {}) {
  const started = await markRunning(memberDir, admitted);
  const p = started.persistence;
  const now = new Date().toISOString();
  let step = createStep({ runId: started.run.runId, sequence: 1, kind: 'action_execution' }, { now });
  await p.recordStep(step, 'step/created');
  step = transitionStep(step, 'running', { at: now });
  await p.recordStep(step, 'step/started');
  let action = createAction({
    runId: started.run.runId, stepId: step.stepId, kind: 'tool_call', name: 'write',
    providerCallId, input: { path: 'x' }, status: 'proposed', createdAt: now,
  }, { now });
  await p.recordAction(action, 'action/proposed');
  action = transitionAction(action, 'authorized', { at: now });
  action = transitionAction(action, 'dispatching', { at: now });
  await p.recordAction(action, 'action/dispatch_started');
  action = transitionAction(action, 'dispatched', { at: now });
  await p.recordAction(action, 'action/dispatched');
  const journal = createToolJournal({ memberDir, memberId: 'm-rec', sessionId, turnId: admitted.turnId });
  journal.setCall(providerCallId, {
    turnId: admitted.turnId, runId: started.run.runId, stepId: step.stepId, callId: providerCallId, providerCallId,
    actionId: action.actionId, tool: 'write', state, status: resultMessage ? 'completed' : 'error',
    ...(resultMessage ? { resultMessage: { role: 'tool', content: resultMessage } } : {}),
    ...(state === 'dispatched' ? { startedAt: now } : {}),
    ...(state === 'result_received' ? { ms: 5 } : {}),
  });
  journal.finish('failed');
  if (writeHistory) {
    await appendHistoryIdempotentLocked(memberDir, sessionId, [{ role: 'tool', tool_call_id: providerCallId, content: resultMessage ?? '结果' }], { lineId: 'main' });
  }
  return { runId: started.run.runId, step, action, journal };
}

test('Run Owner：PID 存活判定/接管/释放/损坏阻断，不靠 TTL 或 Run 状态猜测', async () => {
  const { memberDir } = await tempHome();
  assert.equal(isOwnerProcessAlive(deadOwner()), false);
  assert.equal(isOwnerProcessAlive(liveOwner()), true);
  const admitted = await admitDead(memberDir, { sessionId: 's-owner', text: 'owner', requestId: 'req-owner' });
  const file = runOwnerFile(memberDir, 's-owner', admitted.runId);
  const init = inspectRunOwnership({ memberDir, sessionId: 's-owner', runId: admitted.runId });
  assert.equal(init.state, 'dead');
  const live = liveOwner('take');
  const takeoverDead = await claimRunOwnership({ memberDir, sessionId: 's-owner', runId: admitted.runId, owner: live });
  assert.equal(takeoverDead.claimed, true, '死亡 Owner 的 Run 可接管');
  assert.equal(takeoverDead.takenOver, true);
  // 让一个存活 Owner 占住新 Run，验证不能被抢
  const admitted2 = await admitRun({ memberDir, memberId: 'm-rec', sessionId: 's-owner', text: 'alive', requestId: 'req-alive', owner: live });
  const blockAlive = await claimRunOwnership({ memberDir, sessionId: 's-owner', runId: admitted2.runId, owner: liveOwner('other') });
  assert.equal(blockAlive.claimed, false);
  assert.equal(blockAlive.code, 'OWNER_ALIVE');
  // 显式释放后的 Owner 允许接管，并记录 previousOwner
  const rel = await releaseRunOwnership({ memberDir, sessionId: 's-owner', runId: admitted2.runId, owner: live });
  assert.equal(rel.released, true);
  assert.equal(inspectRunOwnership({ memberDir, sessionId: 's-owner', runId: admitted2.runId }).state, 'released');
  const next = liveOwner('next');
  const takeover = await claimRunOwnership({ memberDir, sessionId: 's-owner', runId: admitted2.runId, owner: next });
  assert.equal(takeover.claimed, true);
  assert.equal(takeover.takenOver, true);
  assert.equal(takeover.previous.ownerId, live.ownerId);
  assert.equal(inspectRunOwnership({ memberDir, sessionId: 's-owner', runId: admitted2.runId }).state, 'alive');
  // 损坏 owner 文件：绝不默认接管
  fs.writeFileSync(file, '{broken owner', 'utf8');
  const before = fs.readFileSync(file, 'utf8');
  const corrupt = await claimRunOwnership({ memberDir, sessionId: 's-owner', runId: admitted.runId, owner: liveOwner('c') });
  assert.equal(corrupt.claimed, false);
  assert.equal(corrupt.code, 'OWNER_FILE_CORRUPT');
  assert.equal(fs.readFileSync(file, 'utf8'), before, '损坏 owner.json 不覆盖');
  assert.equal(inspectRunOwnership({ memberDir, sessionId: 's-owner', runId: admitted.runId }).state, 'invalid');
  // 所有权竞争：两个 Owner 同时接管同一个死亡 Owner 的 Run，锁保证只能有一个成功
  const raceRun = await admitDead(memberDir, { sessionId: 's-owner-race', text: 'race', requestId: 'req-race' });
  const contenders = [liveOwner('race-1'), liveOwner('race-2')];
  const claims = await Promise.all(contenders.map((owner) => claimRunOwnership({
    memberDir, sessionId: 's-owner-race', runId: raceRun.runId, owner,
  })));
  const winners = claims.filter((item) => item.claimed);
  const losers = claims.filter((item) => !item.claimed);
  assert.equal(winners.length, 1, '并发接管只能有一个 Owner 获胜');
  assert.equal(losers.length, 1);
  assert.equal(losers[0].code, 'OWNER_ALIVE');
  assert.equal(inspectRunOwnership({ memberDir, sessionId: 's-owner-race', runId: raceRun.runId }).owner.ownerId, winners[0].owner.ownerId);
});

test('Recovery Bootstrap：queued Run 接管后直接重新进入 Scheduler（保留 Run ID/请求/附件），存活 Owner 不重复入队', async () => {
  const { memberDir } = await tempHome();
  const dead = deadOwner('queued');
  const admitted = await admitRun({
    memberDir, memberId: 'm-rec', sessionId: 's-queued', text: '排队请求', requestId: 'req-queued',
    attachments: [{ url: '/uploads/a.txt', name: 'a.txt', type: 'text/plain', size: 1 }], owner: dead,
  });
  assert.equal(admitted.run.status, 'queued');
  const jobs = [];
  const me = liveOwner('boot');
  const result = await bootstrapRecovery({ memberDir, owner: me, enqueue: (job) => { jobs.push(job); return true; } });
  assert.equal(result.queued, 1);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].kind, 'queued');
  assert.equal(jobs[0].runId, admitted.run.runId);
  assert.equal(jobs[0].run.status, 'queued');
  assert.equal(jobs[0].request.text, '排队请求');
  assert.deepEqual(jobs[0].request.attachments, [{ url: '/uploads/a.txt', name: 'a.txt', type: 'text/plain', size: 1 }]);
  const own = inspectRunOwnership({ memberDir, sessionId: 's-queued', runId: admitted.run.runId });
  assert.equal(own.state, 'alive');
  assert.equal(own.owner.ownerId, me.ownerId);
  assert.equal(own.owner.previousOwner.ownerId, dead.ownerId);
  const log = inspectRunEventLog({ memberDir, sessionId: 's-queued', runId: admitted.run.runId });
  assert.deepEqual(log.events.map((e) => e.type), ['run/created', 'run/queued'], 'queued 恢复不改写为 interrupted/新 Run');
  // 后续扫描：Owner 是当前存活 Host → 不重复恢复/入队
  const second = await bootstrapRecovery({ memberDir, owner: me, enqueue: (job) => { jobs.push(job); return true; } });
  assert.equal(second.queued, 0);
  assert.equal(second.actions.some((a) => a.action === 'skip_owner_alive'), true);
  assert.equal(jobs.length, 1);
});

test('Recovery Bootstrap：running + 存活 Owner 不恢复；running + 失效 Owner 调用 recoverRun 进入恢复队列（原 Run ID）', async () => {
  const { memberDir } = await tempHome();
  // 存活 Owner：bootstrap 跳过，事件日志不变
  const aliveAdmit = await admitDead(memberDir, { sessionId: 's-live', text: '活着', requestId: 'req-live' });
  // admitDead 写的是 dead owner；重新 claim 给 live owner? 对已有 dead owner 允许 takeover 成 process.pid 存活 Owner
  await claimRunOwnership({ memberDir, sessionId: 's-live', runId: aliveAdmit.runId, owner: liveOwner('own') });
  await markRunning(memberDir, aliveAdmit);
  const liveBefore = inspectRunEventLog({ memberDir, sessionId: 's-live', runId: aliveAdmit.runId }).events.length;
  const jobs = [];
  const resLive = await bootstrapRecovery({ memberDir, owner: liveOwner('observer'), enqueue: (job) => { jobs.push(job); return true; } });
  assert.equal(resLive.resumed, 0);
  assert.equal(jobs.length, 0);
  assert.equal(inspectRunEventLog({ memberDir, sessionId: 's-live', runId: aliveAdmit.runId }).events.length, liveBefore, '存活 Owner 的 Run 不写 recovery/不恢复');
  assert.equal(resLive.actions.some((a) => a.action === 'skip_owner_alive' && a.runId === aliveAdmit.runId), true);

  // 失效 Owner → claim → recoverRun（interrupted）→ enqueue resume，Run ID 保持不变
  const deadAdmit = await admitDead(memberDir, { sessionId: 's-dead', text: '崩溃运行', requestId: 'req-dead' });
  const started = await markRunning(memberDir, deadAdmit);
  const me = liveOwner('rescuer');
  const resDead = await bootstrapRecovery({ memberDir, owner: me, enqueue: (job) => { jobs.push(job); return true; } });
  assert.equal(resDead.resumed, 1, JSON.stringify(resDead));
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].kind, 'resume');
  assert.equal(jobs[0].runId, started.run.runId);
  assert.equal(jobs[0].request.text, '崩溃运行');
  const rec = jobs[0].recovery;
  assert.equal(rec.outcome, 'resumable');
  assert.equal(rec.status, 'interrupted');
  const log = inspectRunEventLog({ memberDir, sessionId: 's-dead', runId: started.run.runId });
  const types = log.events.map((e) => e.type);
  assert.ok(types.includes('run/interrupted'));
  assert.ok(types.includes('recovery/applied'));
  assert.equal(log.events.at(-1).type, 'recovery/applied');
  assert.equal(readOrRebuildRunProjection({ memberDir, sessionId: 's-dead', runId: started.run.runId }).projection.status, 'interrupted');
  assert.equal(inspectRunOwnership({ memberDir, sessionId: 's-dead', runId: started.run.runId }).owner.ownerId, me.ownerId);
});

test('Recovery Bootstrap：已派发未知结果 → Action outcome_unknown / Run waiting outcome_reconciliation / 不写假历史 / 不自动重派发，后续扫描保持阻断', async () => {
  const { memberDir } = await tempHome();
  const sessionId = 's-unknown';
  const admitted = await admitDead(memberDir, { sessionId, text: '副作用', requestId: 'req-unknown' });
  const added = await addDispatchedAction(memberDir, admitted, { providerCallId: 'call_side', state: 'dispatched', sessionId });
  const jobs = [];
  const me = liveOwner('block');
  const result = await bootstrapRecovery({ memberDir, owner: me, enqueue: (job) => { jobs.push(job); return true; } });
  assert.equal(result.blocked, 1);
  assert.equal(result.resumed, 0);
  assert.equal(jobs.length, 0, '未知副作用不得进入自动恢复队列');
  const log = inspectRunEventLog({ memberDir, sessionId, runId: added.runId });
  assert.equal(log.events.some((e) => e.type === 'action/outcome_unknown'), true);
  assert.equal(log.events.some((e) => e.type === 'observation/recorded'), true);
  assert.equal(log.events.some((e) => e.type === 'run/waiting'), true);
  const projection = readOrRebuildRunProjection({ memberDir, sessionId, runId: added.runId }).projection;
  assert.equal(projection.status, 'waiting');
  assert.equal(projection.waitingReason, 'outcome_reconciliation');
  assert.equal(projection.actions[added.action.actionId].status, 'outcome_unknown');
  assert.equal(Object.values(projection.observations)[0].kind, 'unknown_outcome');
  assert.equal(loadHistory(memberDir, sessionId).filter((m) => m.role === 'tool').length, 0, '不得伪造工具结果历史');
  // Owner 已释放；再次扫描遇到 waiting outcome_reconciliation 只保留阻断
  const own = inspectRunOwnership({ memberDir, sessionId, runId: added.runId });
  assert.equal(own.state, 'released');
  const second = await bootstrapRecovery({ memberDir, owner: liveOwner('block2'), enqueue: (job) => { jobs.push(job); return true; } });
  assert.equal(second.resumed, 0);
  assert.equal(jobs.length, 0);
  assert.equal(second.actions.some((a) => a.action === 'keep_blocked_waiting' && a.waitingReason === 'outcome_reconciliation'), true);
  const logAfter = inspectRunEventLog({ memberDir, sessionId, runId: added.runId });
  assert.equal(logAfter.events.filter((e) => e.type === 'action/outcome_unknown').length, 1, '不重复写 unknown 事件/不重派发');
});

test('Recovery Bootstrap：interrupted Run 经 recoverRun 校验进入恢复队列；Session History 已有结果不重复写入', async () => {
  const { memberDir } = await tempHome();
  // interrupted 安全恢复
  const admitted = await admitDead(memberDir, { sessionId: 's-int', text: '中断恢复', requestId: 'req-int' });
  const started = await markRunning(memberDir, admitted);
  const p = createRunPersistence({
    memberDir, memberId: 'm-rec', sessionId: 's-int', runId: started.run.runId,
    turnId: started.run.turnId, taskId: null, projection: pProjection(memberDir, 's-int', started.run.runId),
  });
  const interrupted = transitionRun(started.run, 'interrupted', { at: new Date().toISOString() });
  await p.recordRun(interrupted, 'run/interrupted');
  const jobs = [];
  const me = liveOwner('int');
  const res = await bootstrapRecovery({ memberDir, owner: me, enqueue: (job) => { jobs.push(job); return true; } });
  assert.equal(res.resumed, 1, JSON.stringify(res));
  assert.equal(jobs[0].kind, 'resume');
  assert.equal(jobs[0].runId, started.run.runId);
  assert.equal(inspectRunOwnership({ memberDir, sessionId: 's-int', runId: started.run.runId }).owner.ownerId, me.ownerId);

  // result_received + 历史已存在：不重复追加
  const sessionId = 's-hist';
  const admitted2 = await admitDead(memberDir, { sessionId, text: '历史幂等', requestId: 'req-hist' });
  const added = await addDispatchedAction(memberDir, admitted2, {
    providerCallId: 'call_r', state: 'result_received', resultMessage: '已收到结果', writeHistory: true, sessionId,
  });
  const beforeCount = loadHistory(memberDir, sessionId).filter((m) => m.role === 'tool' && m.tool_call_id === 'call_r').length;
  assert.equal(beforeCount, 1);
  const jobs2 = [];
  const res2 = await bootstrapRecovery({ memberDir, owner: liveOwner('hist'), enqueue: (job) => { jobs2.push(job); return true; } });
  assert.equal(res2.resumed, 1, JSON.stringify(res2));
  assert.equal(jobs2[0].runId, added.runId);
  assert.equal(loadHistory(memberDir, sessionId).filter((m) => m.role === 'tool' && m.tool_call_id === 'call_r').length, 1, '已有工具历史不重复写入');
  const histLog = inspectRunEventLog({ memberDir, sessionId, runId: added.runId });
  assert.equal(histLog.events.some((e) => e.type === 'recovery/applied'), true);
  const histProj = readOrRebuildRunProjection({ memberDir, sessionId, runId: added.runId }).projection;
  assert.equal(histProj.actions[added.action.actionId].status, 'succeeded');
  assert.equal(histProj.status, 'interrupted');
});
function pProjection(memberDir, sessionId, runId) {
  return readOrRebuildRunProjection({ memberDir, sessionId, runId }).projection;
}

test('Recovery Bootstrap：尾部损坏显式备份修复；中间损坏 blocked 不改原文件；存活 Owner 的损坏 Run 不碰', async () => {
  const { memberDir } = await tempHome();
  // 尾部半行
  const tail = await admitDead(memberDir, { sessionId: 's-tail', text: '尾损', requestId: 'req-tail' });
  await markRunning(memberDir, tail);
  fs.appendFileSync(runEventLogFile(memberDir, 's-tail', tail.runId), '{"broken":', 'utf8');
  const jobs = [];
  const resTail = await bootstrapRecovery({ memberDir, owner: liveOwner('tail'), enqueue: (job) => { jobs.push(job); return true; } });
  assert.equal(resTail.resumed, 1, JSON.stringify(resTail));
  const repairedLog = inspectRunEventLog({ memberDir, sessionId: 's-tail', runId: tail.runId });
  assert.equal(repairedLog.ok, true);
  assert.equal(repairedLog.events.some((e) => e.type === 'recovery/applied'), true);
  const backups = fs.readdirSync(path.dirname(runEventLogFile(memberDir, 's-tail', tail.runId))).filter((name) => name.includes('corrupt-tail'));
  assert.equal(backups.length >= 1, true, '不完整尾部修复前必须留备份');
  assert.equal(fs.readFileSync(path.join(path.dirname(runEventLogFile(memberDir, 's-tail', tail.runId)), backups[0]), 'utf8').includes('{"broken":'), true);

  // 中间损坏：在两个合法事件行之间插入坏行
  const mid = await admitDead(memberDir, { sessionId: 's-mid', text: '中损', requestId: 'req-mid' });
  await markRunning(memberDir, mid);
  const midFile = runEventLogFile(memberDir, 's-mid', mid.runId);
  const lines = fs.readFileSync(midFile, 'utf8').trimEnd().split('\n');
  fs.writeFileSync(midFile, `${lines[0]}\n{not-json-middle}\n${lines.slice(1).join('\n')}\n`, 'utf8');
  const midBefore = fs.readFileSync(midFile, 'utf8');
  const jobs2 = [];
  const resMid = await bootstrapRecovery({ memberDir, owner: liveOwner('mid'), enqueue: (job) => { jobs2.push(job); return true; } });
  assert.equal(resMid.resumed, 0);
  assert.equal(jobs2.length, 0);
  assert.equal(resMid.blocked >= 1, true);
  assert.equal(fs.readFileSync(midFile, 'utf8'), midBefore, '中间损坏不修改/不截断原文件');
  assert.equal(resMid.actions.some((a) => a.runId === mid.runId && a.action === 'recovery_blocked' && a.logCode === 'EVENT_LOG_CORRUPT'), true);
  assert.equal(resMid.diagnostics.some((d) => d.code === 'RUN_RECOVERY_BLOCKED' && d.runId === mid.runId), true);
  // 存活 Owner 的尾损：跳过且不修复、不备份
  const live = liveOwner('live-corrupt');
  const liveAdmit = await admitRun({ memberDir, memberId: 'm-rec', sessionId: 's-live-corrupt', text: '活损', requestId: 'req-lc', owner: live });
  await markRunning(memberDir, liveAdmit);
  const liveFile = runEventLogFile(memberDir, 's-live-corrupt', liveAdmit.runId);
  fs.appendFileSync(liveFile, '{"live-broken":', 'utf8');
  const liveBefore = fs.readFileSync(liveFile, 'utf8');
  const resLive = await bootstrapRecovery({ memberDir, owner: liveOwner('observer'), enqueue: () => true });
  assert.equal(resLive.actions.some((a) => a.runId === liveAdmit.runId && a.action === 'skip_owner_alive'), true);
  assert.equal(fs.readFileSync(liveFile, 'utf8'), liveBefore);
});

test('Recovery Bootstrap：Checkpoint 校验失败不被采用；Projection 缓存损坏可从事件日志重建恢复', async () => {
  const { memberDir } = await tempHome();
  const sessionId = 's-cp';
  const admitted = await admitDead(memberDir, { sessionId, text: '检查点', requestId: 'req-cp' });
  const started = await markRunning(memberDir, admitted);
  const cp = await createCheckpointForRun({
    memberDir, sessionId, runId: started.run.runId, persistence: started.persistence,
    reason: 'before_model',
    snapshotData: {
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '可信上下文' }],
      promptFingerprints: { toolSchemaHashes: {} },
      resumeInfo: { kind: 'model_loop' },
    },
  });
  // 篡改快照（sha256 对不上）
  const cpFile = cp.file;
  fs.writeFileSync(cpFile, fs.readFileSync(cpFile, 'utf8').replace('可信上下文', '被篡改内容'), 'utf8');
  // 破坏 projection.json 缓存
  const projFile = path.join(path.dirname(runEventLogFile(memberDir, sessionId, started.run.runId)), 'projection.json');
  fs.writeFileSync(projFile, '{corrupt projection', 'utf8');
  const jobs = [];
  const res = await bootstrapRecovery({ memberDir, owner: liveOwner('cp'), enqueue: (job) => { jobs.push(job); return true; } });
  assert.equal(res.resumed, 1, JSON.stringify(res));
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].kind, 'resume');
  const rec = jobs[0].recovery;
  assert.equal(rec.recoveryContext, null, '校验失败的 Checkpoint 不能作为恢复上下文');
  assert.equal(rec.checkpoint, null);
  assert.equal(rec.diagnostics.some((d) => /CHECKPOINT/.test(String(d.code ?? ''))), true, `应有 Checkpoint 诊断：${JSON.stringify(rec.diagnostics)}`);
  assert.equal(rec.projection.steps && Object.keys(rec.projection.steps).length, 0);
  // Projection 缓存已经过 recover 事件写回或可从事件重建
  const rebuilt = readOrRebuildRunProjection({ memberDir, sessionId, runId: started.run.runId });
  assert.equal(rebuilt.projection.status, 'interrupted');
  const log = inspectRunEventLog({ memberDir, sessionId, runId: started.run.runId });
  assert.equal(log.events.some((e) => e.type === 'checkpoint/created'), true);
  assert.equal(log.events.some((e) => e.type === 'run/interrupted'), true);
});

test('cancelQueuedRun：取消 queued Run 持久化 run/cancelled 并释放 Owner；已运行 Run 拒绝取消', async () => {
  const { memberDir } = await tempHome();
  const owner = liveOwner('cancel');
  const admitted = await admitRun({ memberDir, memberId: 'm-rec', sessionId: 's-cancelq', text: '排队取消', requestId: 'req-cq', owner });
  const cancelled = await cancelQueuedRun({ memberDir, sessionId: 's-cancelq', runId: admitted.runId, memberId: 'm-rec', owner, reason: 'stopped' });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.cancelled, true);
  const log = inspectRunEventLog({ memberDir, sessionId: 's-cancelq', runId: admitted.runId });
  assert.equal(log.events.at(-1).type, 'run/cancelled');
  assert.equal(log.events.some((e) => e.type === 'step/started'), false);
  assert.equal(inspectRunOwnership({ memberDir, sessionId: 's-cancelq', runId: admitted.runId }).state, 'released');
  const second = await cancelQueuedRun({ memberDir, sessionId: 's-cancelq', runId: admitted.runId, owner });
  assert.equal(second.cancelled, false);
  assert.equal(second.code, 'RUN_NOT_QUEUED');
});
