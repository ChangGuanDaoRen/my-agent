// Phase 5 P0-3：Run Owner Fencing（单调 Owner Epoch、RunContext 捕获、关键写入与 Action 派发前校验、
// 旧 Owner 迟到回调拒绝、并发接管唯一赢家、终态释放校验、接管持久证据、未知副作用保持阻断）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  createHostOwner, claimRunOwnership, releaseRunOwnership, touchRunOwnership, inspectRunOwnership,
  verifyRunOwnershipFence, runOwnerFile,
} from '../kernel/runtime/run-owner.mjs';
import { admitRun } from '../kernel/runtime/run-admission.mjs';
import { bootstrapRecovery } from '../kernel/runtime/recovery-bootstrap.mjs';
import { recoverRun, resumeRun } from '../kernel/runtime/run-recovery.mjs';
import { createRunPersistence } from '../kernel/runtime/run-persistence.mjs';
import { createRunContext, assertRunContext, createInvocationContext } from '../kernel/runtime/run-context.mjs';
import { runCoordinator } from '../kernel/runtime/run-coordinator.mjs';
import { createActionExecutor } from '../kernel/runtime/action-executor.mjs';
import { createLegacyEventAdapter } from '../kernel/runtime/legacy-event-adapter.mjs';
import { createHostService } from '../kernel/runtime/host-service.mjs';
import { inspectRunEventLog, runEventLogFile, listRunLogFiles } from '../kernel/runtime/event-store.mjs';
import { readOrRebuildRunProjection } from '../kernel/runtime/run-projection.mjs';
import { createToolJournal, readToolJournalReport } from '../kernel/tool-journal.mjs';
import { loadHistory, loadEvents } from '../kernel/session.mjs';
import {
  createRun, createStep, createAction, transitionRun, transitionStep, transitionAction,
} from '../kernel/domain/index.mjs';

const HOME = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-p5-fenc-'));
process.env.MY_AGENT_HOME = HOME;
const dirs = [HOME];
const servers = [];
const services = [];
const children = [];
after(async () => {
  for (const child of children) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
  for (const service of services) { try { await service.close(); } catch { /* ignore */ } }
  for (const server of servers) { try { await server.close(); } catch { /* ignore */ } }
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});

const DEAD_PID = 2_000_000_000;
const MEMBER = 'm-fence';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(15);
  }
  return false;
};
let seq = 0;
function uniqueId(prefix) {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq}-${Math.random().toString(36).slice(2, 6)}`;
}
function ownerFor(tag, { pid = process.pid, generationId = 1, memberId = MEMBER, startedAt = undefined } = {}) {
  return createHostOwner({
    memberId, generationId, pid, ownerId: uniqueId(`owner-${tag}`),
    ...(startedAt ? { startedAt } : {}),
  });
}
async function tempMember(tag = 'fence', memberId = MEMBER) {
  const dir = path.join(HOME, 'members', `${memberId}-${tag}-${Math.random().toString(36).slice(2, 6)}`);
  await fsp.mkdir(path.join(dir, 'memory'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'member.json'), JSON.stringify({
    id: memberId, name: 'Fence 委员', profile: { permissionLevel: 'user' },
  }), 'utf8');
  return dir;
}
const logBytesOf = (memberDir, sessionId, runId) => fs.readFileSync(runEventLogFile(memberDir, sessionId, runId), 'utf8');
const readOwnerJson = (memberDir, sessionId, runId) => JSON.parse(fs.readFileSync(runOwnerFile(memberDir, sessionId, runId), 'utf8'));

const llmFor = (baseUrl, extra = {}) => ({
  baseUrl, apiKey: 'test-only-key', model: 'fake-model', maxTokens: 256, temperature: 0,
  contextWindow: 128000, timeoutMs: 8000, maxSteps: 8, input: ['text'], ...extra,
});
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
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
    const index = requests.length;
    requests.push({ body });
    let reply;
    try { reply = await handler({ index, body }); } catch (error) {
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } }));
      }
      return;
    }
    if (res.destroyed || res.writableEnded || !reply) return;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply.chunks ?? []) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const handle = {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
  servers.push(handle);
  return handle;
}

test('Owner Epoch 生命周期：新 Owner 初始 epoch=1，续期不递增，释放/接管递增并保留持久证据，释放校验 ownerId+epoch', async () => {
  const memberDir = await tempMember('epoch');
  const sessionId = uniqueId('s-epoch');
  const ownerA = ownerFor('A');
  const admitted = await admitRun({ memberDir, memberId: MEMBER, sessionId, text: 'epoch', requestId: uniqueId('req-epoch'), owner: ownerA });
  assert.equal(admitted.owner.epoch, 1, '新 Owner 初始 epoch 必须为 1');
  assert.equal(admitted.ownerEpoch, 1);
  const runId = admitted.runId;
  const initial = inspectRunOwnership({ memberDir, sessionId, runId });
  assert.equal(initial.state, 'alive');
  assert.equal(initial.owner.epoch, 1);
  assert.equal(initial.owner.ownerId, ownerA.ownerId);

  // 同 ownerId 活跃期间续期不递增 epoch；带错误的 epoch 续期被拒。
  const renewed = await claimRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 1 } });
  assert.equal(renewed.claimed, true);
  assert.equal(renewed.sameOwner, true);
  assert.equal(renewed.owner.epoch, 1);
  const wrongClaim = await claimRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 2 } });
  assert.equal(wrongClaim.claimed, false);
  assert.equal(wrongClaim.code, 'OWNER_EPOCH_STALE');
  assert.equal(readOwnerJson(memberDir, sessionId, runId).epoch, 1, '被拒的续期不得改写 owner.json');

  // Fence 校验：当前 token 通过；错误 epoch / 缺 epoch 被拒。
  const okFence = verifyRunOwnershipFence({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 1 } });
  assert.equal(okFence.ok, true);
  assert.equal(okFence.epoch, 1);
  const staleFence = verifyRunOwnershipFence({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 2 } });
  assert.equal(staleFence.ok, false);
  assert.equal(staleFence.code, 'OWNER_EPOCH_STALE');
  const noEpochFence = verifyRunOwnershipFence({ memberDir, sessionId, runId, owner: ownerA });
  assert.equal(noEpochFence.ok, false);
  assert.equal(noEpochFence.code, 'OWNER_EPOCH_REQUIRED');
  assert.equal(verifyRunOwnershipFence({ memberDir, sessionId, runId, owner: null }).code, 'OWNER_FENCE_REQUIRED');

  // 释放校验当前 ownerId + epoch：错误 ownerId / 错误 epoch 都不得释放。
  const badOwnerRelease = await releaseRunOwnership({ memberDir, sessionId, runId, owner: ownerFor('other') });
  assert.equal(badOwnerRelease.released, false);
  assert.equal(badOwnerRelease.code, 'OWNER_NOT_CURRENT');
  const badEpochRelease = await releaseRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 2 } });
  assert.equal(badEpochRelease.released, false);
  assert.equal(badEpochRelease.code, 'OWNER_EPOCH_STALE');
  assert.equal(inspectRunOwnership({ memberDir, sessionId, runId }).state, 'alive', '校验失败的释放不得改变所有权');
  const badTouch = await touchRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 2 } });
  assert.equal(badTouch.touched, false);
  assert.equal(badTouch.code, 'OWNER_EPOCH_STALE');
  const released = await releaseRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 1 } });
  assert.equal(released.released, true);
  assert.equal(released.owner.ownerId, ownerA.ownerId);
  assert.equal(released.owner.releasedEpoch, 1);
  assert.ok(released.owner.releasedAt);
  const releasedFence = verifyRunOwnershipFence({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 1 } });
  assert.equal(releasedFence.ok, false);
  assert.equal(releasedFence.code, 'OWNER_FENCE_RELEASED');
  const repeatRelease = await releaseRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 1 } });
  assert.equal(repeatRelease.released, true);
  assert.equal(repeatRelease.alreadyReleased, true);

  // 同 ownerId 释放后重新认领：epoch 递增到 2，旧 epoch 的释放/续期被拒，接管证据落盘。
  const reclaimed = await claimRunOwnership({ memberDir, sessionId, runId, owner: ownerA });
  assert.equal(reclaimed.claimed, true);
  assert.equal(reclaimed.takenOver, true);
  assert.equal(reclaimed.reclaimed, true);
  assert.equal(reclaimed.owner.epoch, 2);
  assert.equal(reclaimed.owner.previousOwner.ownerId, ownerA.ownerId);
  assert.equal(reclaimed.owner.previousOwner.epoch, 1);
  assert.equal(reclaimed.owner.takeoverReason, 'released_reclaim');
  assert.ok(reclaimed.owner.takeoverAt);
  assert.equal(reclaimed.owner.takeoverHistory.length, 1);
  assert.deepEqual(
    {
      fromEpoch: reclaimed.owner.takeoverHistory[0].fromEpoch,
      toEpoch: reclaimed.owner.takeoverHistory[0].toEpoch,
      fromOwnerId: reclaimed.owner.takeoverHistory[0].fromOwnerId,
      toOwnerId: reclaimed.owner.takeoverHistory[0].toOwnerId,
      reason: reclaimed.owner.takeoverHistory[0].reason,
    },
    { fromEpoch: 1, toEpoch: 2, fromOwnerId: ownerA.ownerId, toOwnerId: ownerA.ownerId, reason: 'released_reclaim' },
  );
  assert.equal((await releaseRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 1 } })).code, 'OWNER_EPOCH_STALE');
  assert.equal((await touchRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 1 } })).code, 'OWNER_EPOCH_STALE');
  assert.equal(verifyRunOwnershipFence({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 1 } }).code, 'OWNER_EPOCH_STALE');

  // 释放后被另一 Owner 接管：epoch 递增到 3，保留上一手 epoch 与完整接管历史。
  assert.equal((await releaseRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 2 } })).released, true);
  const ownerB = ownerFor('B');
  const taken = await claimRunOwnership({ memberDir, sessionId, runId, owner: ownerB });
  assert.equal(taken.claimed, true);
  assert.equal(taken.takenOver, true);
  assert.equal(taken.owner.epoch, 3);
  assert.equal(taken.owner.ownerId, ownerB.ownerId);
  assert.equal(taken.owner.previousOwner.ownerId, ownerA.ownerId);
  assert.equal(taken.owner.previousOwner.epoch, 2);
  assert.equal(taken.owner.takeoverReason, 'released');
  assert.equal(taken.owner.takeoverHistory.length, 2);
  assert.deepEqual(
    { fromEpoch: taken.owner.takeoverHistory[1].fromEpoch, toEpoch: taken.owner.takeoverHistory[1].toEpoch, reason: taken.owner.takeoverHistory[1].reason },
    { fromEpoch: 2, toEpoch: 3, reason: 'released' },
  );
  // 终态释放校验：旧 epoch 与旧 ownerId 都不能释放当前 Owner 的 Run。
  assert.equal((await releaseRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 3 } })).code, 'OWNER_NOT_CURRENT');
  assert.equal((await releaseRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerB, epoch: 2 } })).code, 'OWNER_EPOCH_STALE');
  const finalRelease = await releaseRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerB, epoch: 3 } });
  assert.equal(finalRelease.released, true);
  assert.equal(finalRelease.owner.releasedEpoch, 3);
  assert.equal(verifyRunOwnershipFence({ memberDir, sessionId, runId, owner: { ...ownerB, epoch: 3 } }).code, 'OWNER_FENCE_RELEASED');
});

test('Run Owner 不按固定 TTL/心跳时间回收存活长任务 Owner', async () => {
  const memberDir = await tempMember('ttl');
  const sessionId = uniqueId('s-ttl');
  const longOwner = ownerFor('long', { startedAt: '2000-01-01T00:00:00.000Z' });
  const admitted = await admitRun({ memberDir, memberId: MEMBER, sessionId, text: '长任务', requestId: uniqueId('req-ttl'), owner: longOwner });
  const file = runOwnerFile(memberDir, sessionId, admitted.runId);
  const record = readOwnerJson(memberDir, sessionId, admitted.runId);
  record.startedAt = '2000-01-01T00:00:00.000Z';
  record.claimedAt = '2000-01-01T00:00:00.000Z';
  record.heartbeatAt = '2000-01-01T00:00:00.000Z';
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  const contender = ownerFor('taker');
  const blocked = await claimRunOwnership({ memberDir, sessionId, runId: admitted.runId, owner: contender });
  assert.equal(blocked.claimed, false);
  assert.equal(blocked.code, 'OWNER_ALIVE', '存活 PID 的长任务不得因时间久被回收');
  assert.equal(inspectRunOwnership({ memberDir, sessionId, runId: admitted.runId }).owner.ownerId, longOwner.ownerId);
  const touch = await touchRunOwnership({ memberDir, sessionId, runId: admitted.runId, owner: { ...longOwner, epoch: 1 } });
  assert.equal(touch.touched, true, '存活 Owner 可正常续写心跳且不改变 epoch');
  assert.equal(touch.owner.epoch, 1);
});

test('RunContext / InvocationContext 捕获 Owner Epoch，非法 epoch 明确拒绝；正常 Coordinator 运行全程携带并完成', async () => {
  const baseRun = createRun({ memberId: MEMBER, sessionId: uniqueId('s-ctx'), turnId: uniqueId('turn-ctx'), status: 'created' });
  const ctx = createRunContext({
    memberId: MEMBER, sessionId: baseRun.sessionId, turnId: baseRun.turnId, runId: baseRun.runId,
    ownerId: 'owner-ctx-1', ownerEpoch: 3, permissionLevel: 'user', sessionMode: 'normal',
    model: { model: 'fake' }, emit: () => {}, startedAt: new Date().toISOString(),
  });
  assert.equal(ctx.ownerId, 'owner-ctx-1');
  assert.equal(ctx.ownerEpoch, 3);
  assert.equal(assertRunContext(ctx, { allowNullRuntime: true }).ownerEpoch, 3);
  assert.throws(
    () => createRunContext({
      memberId: MEMBER, sessionId: baseRun.sessionId, turnId: baseRun.turnId, runId: baseRun.runId,
      ownerId: 'owner-ctx-1', ownerEpoch: 0, permissionLevel: 'user', sessionMode: 'normal', model: {}, emit: () => {},
    }),
    (error) => error?.code === 'DOMAIN_FIELD_VALUE',
  );
  assert.throws(
    () => createRunContext({
      memberId: MEMBER, sessionId: baseRun.sessionId, turnId: baseRun.turnId, runId: baseRun.runId,
      ownerId: 'owner-ctx-1', ownerEpoch: '2', permissionLevel: 'user', sessionMode: 'normal', model: {}, emit: () => {},
    }),
    (error) => error?.code === 'DOMAIN_FIELD_VALUE',
  );
  assert.throws(() => assertRunContext({ ...ctx, ownerEpoch: -1 }), (error) => error?.code === 'DOMAIN_FIELD_VALUE');
  const inv = createInvocationContext({ memberId: MEMBER, sessionId: baseRun.sessionId, runId: baseRun.runId, ownerId: 'owner-inv', ownerEpoch: 4 });
  assert.equal(inv.ownerId, 'owner-inv');
  assert.equal(inv.ownerEpoch, 4);
  assert.throws(() => createInvocationContext({ sessionId: baseRun.sessionId, ownerEpoch: 1.5 }), (error) => error?.code === 'DOMAIN_FIELD_VALUE');

  // 正常 Coordinator 运行：fenced persistence 全程成功，RunContext 捕获 ownerId/ownerEpoch，终态释放校验 epoch。
  const memberDir = await tempMember('ctx');
  const sessionId = uniqueId('s-ctx-run');
  const server = await modelServer(async () => ({ chunks: textChunks('正常完成') }));
  const owner = ownerFor('normal');
  const admitted = await admitRun({ memberDir, memberId: MEMBER, sessionId, text: '正常运行', requestId: uniqueId('req-ctx'), owner });
  const result = await runCoordinator({
    member: { id: MEMBER, name: 'Fence 委员', profile: { permissionLevel: 'user' } },
    memberDir, sessionId, text: '正常运行', llm: llmFor(server.baseUrl),
    runtime: { tools: [], stats: { mcpMs: 0 }, close() {} },
    admittedRun: { run: admitted.run, projection: admitted.projection, owner: admitted.owner },
    owner: admitted.owner, requestId: uniqueId('req-ctx-run'),
  });
  assert.equal(result.answer, '正常完成');
  assert.equal(result.run.status, 'completed');
  assert.equal(result.runContext.ownerId, admitted.owner.ownerId);
  assert.equal(result.runContext.ownerEpoch, 1);
  const created = inspectRunEventLog({ memberDir, sessionId, runId: admitted.runId }).events.find((e) => e.type === 'run/created');
  assert.equal(created.payload.owner.ownerId, admitted.owner.ownerId);
  assert.equal(created.payload.owner.epoch, 1);
  const rel = await releaseRunOwnership({ memberDir, sessionId, runId: admitted.runId, owner: { ...admitted.owner, epoch: 1 } });
  assert.equal(rel.released, true);
  assert.equal(rel.owner.releasedEpoch, 1);
});

test('RunPersistence 关键写入 Fence：旧 Owner 释放/同 ownerId 重认领后的迟到写入被拒且 Event Log 不变', async () => {
  const memberDir = await tempMember('persist');
  const sessionId = uniqueId('s-persist');
  const ownerA = ownerFor('A');
  const admitted = await admitRun({ memberDir, memberId: MEMBER, sessionId, text: '写入隔离', requestId: uniqueId('req-persist'), owner: ownerA });
  const runId = admitted.runId;
  const pA = createRunPersistence({
    memberDir, memberId: MEMBER, sessionId, runId, turnId: admitted.run.turnId,
    projection: admitted.projection, owner: admitted.owner,
  });
  const started = transitionRun(admitted.run, 'running', { at: new Date().toISOString() });
  await pA.recordRun(started, 'run/started');
  assert.equal(readOrRebuildRunProjection({ memberDir, sessionId, runId }).projection.status, 'running');

  // 旧 Owner 释放，新 Owner 接管（epoch 2）。
  assert.equal((await releaseRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 1 } })).released, true);
  const ownerB = ownerFor('B');
  const taken = await claimRunOwnership({ memberDir, sessionId, runId, owner: ownerB });
  assert.equal(taken.owner.epoch, 2);
  const bytesAfterTakeover = logBytesOf(memberDir, sessionId, runId);
  await assert.rejects(
    () => pA.append('run/failed', { run: transitionRun(started, 'failed', { at: new Date().toISOString(), error: 'stale' }) }),
    (error) => error?.code === 'OWNER_FENCE_STALE',
  );
  await assert.rejects(
    () => pA.mutate((m) => m.append({ type: 'run/failed', payload: { run: transitionRun(started, 'failed', { at: new Date().toISOString(), error: 'stale-mutate' }) } })),
    (error) => error?.code === 'OWNER_FENCE_STALE',
  );
  assert.equal(logBytesOf(memberDir, sessionId, runId), bytesAfterTakeover, '旧 Owner 被拒写入不得改变 Event Log');

  // 新 Owner（当前 epoch）可以正常写入。
  const projectionB = readOrRebuildRunProjection({ memberDir, sessionId, runId }).projection;
  const pB = createRunPersistence({
    memberDir, memberId: MEMBER, sessionId, runId, turnId: admitted.run.turnId,
    projection: projectionB, owner: { ...ownerB, epoch: 2 },
  });
  const waiting = transitionRun(projectionB.run, 'waiting', { at: new Date().toISOString(), waitingReason: 'user_input' });
  await pB.recordRun(waiting, 'run/waiting');
  assert.equal(readOrRebuildRunProjection({ memberDir, sessionId, runId }).projection.status, 'waiting');

  // 同 ownerId 释放后重认领：epoch 递增到 3，旧 epoch 持久化 token 被拒。
  assert.equal((await releaseRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerB, epoch: 2 } })).released, true);
  const reclaimed = await claimRunOwnership({ memberDir, sessionId, runId, owner: ownerB });
  assert.equal(reclaimed.owner.epoch, 3);
  const projectionC = readOrRebuildRunProjection({ memberDir, sessionId, runId }).projection;
  const pOldEpoch = createRunPersistence({
    memberDir, memberId: MEMBER, sessionId, runId, turnId: admitted.run.turnId,
    projection: projectionC, owner: { ...ownerB, epoch: 2 },
  });
  const bytesBeforeOldEpoch = logBytesOf(memberDir, sessionId, runId);
  await assert.rejects(
    () => pOldEpoch.append('run/failed', { run: transitionRun(projectionC.run, 'failed', { at: new Date().toISOString(), error: 'old-epoch' }) }),
    (error) => error?.code === 'OWNER_EPOCH_STALE',
  );
  assert.equal(logBytesOf(memberDir, sessionId, runId), bytesBeforeOldEpoch, '旧 epoch 迟到写入不得改变 Event Log');
  assert.equal((await releaseRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerB, epoch: 2 } })).code, 'OWNER_EPOCH_STALE');
});

test('真实子进程崩溃后新 Host 接管：Owner Epoch 递增、接管证据落盘，queued Run 带 fencedOwner 重新入队', async () => {
  const memberDir = await tempMember('crash');
  const sessionId = uniqueId('s-child-crash');
  const scriptFile = path.join(HOME, `child-admit-${Date.now()}.mjs`);
  const admissionUrl = pathToFileURL(path.resolve('kernel/runtime/run-admission.mjs')).href;
  const ownerUrl = pathToFileURL(path.resolve('kernel/runtime/run-owner.mjs')).href;
  await fsp.writeFile(scriptFile, `
import { admitRun } from ${JSON.stringify(admissionUrl)};
import { createHostOwner } from ${JSON.stringify(ownerUrl)};
const [memberDir, sessionId] = process.argv.slice(2);
const owner = createHostOwner({ memberId: ${JSON.stringify(MEMBER)}, generationId: 1, pid: process.pid, ownerId: 'owner-child-' + process.pid });
const admitted = await admitRun({ memberDir, memberId: ${JSON.stringify(MEMBER)}, sessionId, text: '崩溃前排队请求', requestId: 'req-child-crash', owner });
process.stdout.write(JSON.stringify({ runId: admitted.runId, ownerId: owner.ownerId, pid: process.pid, epoch: admitted.owner.epoch }) + '\\n');
process.exit(0);
`, 'utf8');
  const child = spawn(process.execPath, [scriptFile, memberDir, sessionId], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exitCode = await new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  assert.equal(exitCode, 0, `子进程应正常写出 run 后退出：stderr=${stderr}`);
  const childInfo = JSON.parse(stdout.trim().split('\n').at(-1));
  assert.equal(childInfo.epoch, 1);
  const runId = childInfo.runId;
  assert.ok(await waitFor(() => inspectRunOwnership({ memberDir, sessionId, runId }).state === 'dead'), '子进程退出后 Owner 必须判定为 dead（非 TTL）');
  const deadRecord = readOwnerJson(memberDir, sessionId, runId);
  assert.equal(deadRecord.pid, childInfo.pid);
  assert.equal(deadRecord.epoch, 1);
  assert.equal(deadRecord.releasedAt, undefined);

  const newOwner = ownerFor('newhost');
  const jobs = [];
  const res = await bootstrapRecovery({ memberDir, owner: newOwner, enqueue: (job) => { jobs.push(job); return true; } });
  assert.equal(res.queued, 1, JSON.stringify(res));
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].kind, 'queued');
  assert.equal(jobs[0].runId, runId);
  assert.equal(jobs[0].fencedOwner.ownerId, newOwner.ownerId);
  assert.equal(jobs[0].fencedOwner.epoch, 2);
  assert.equal(jobs[0].ownerEpoch, 2);
  const ownerRecord = readOwnerJson(memberDir, sessionId, runId);
  assert.equal(ownerRecord.ownerId, newOwner.ownerId);
  assert.equal(ownerRecord.epoch, 2);
  assert.equal(ownerRecord.previousOwner.ownerId, childInfo.ownerId);
  assert.equal(ownerRecord.previousOwner.pid, childInfo.pid);
  assert.equal(ownerRecord.previousOwner.epoch, 1);
  assert.equal(ownerRecord.takeoverReason, 'owner_process_dead');
  assert.ok(ownerRecord.takeoverAt);
  assert.equal(ownerRecord.takeoverHistory.length, 1);
  assert.deepEqual(
    { fromEpoch: ownerRecord.takeoverHistory[0].fromEpoch, toEpoch: ownerRecord.takeoverHistory[0].toEpoch, reason: ownerRecord.takeoverHistory[0].reason },
    { fromEpoch: 1, toEpoch: 2, reason: 'owner_process_dead' },
  );
  const oldFence = verifyRunOwnershipFence({ memberDir, sessionId, runId, owner: { v: 1, ownerId: childInfo.ownerId, pid: childInfo.pid, epoch: 1 } });
  assert.equal(oldFence.ok, false);
  assert.equal(oldFence.code, 'OWNER_FENCE_STALE');
  assert.equal(inspectRunEventLog({ memberDir, sessionId, runId }).events.map((e) => e.type).join(','), 'run/created,run/queued', 'queued 接管不得改写 Run 事件历史');
});

test('两个 Host 同时恢复同一 Run：只有一个接管并进入恢复队列，Epoch 与接管历史唯一', async () => {
  const memberDir = await tempMember('race');
  const sessionId = uniqueId('s-race-recover');
  const dead = ownerFor('dead', { pid: DEAD_PID, generationId: 1 });
  const admitted = await admitRun({ memberDir, memberId: MEMBER, sessionId, text: '并发恢复', requestId: uniqueId('req-race'), owner: dead });
  const runId = admitted.runId;
  const seedPersistence = createRunPersistence({ memberDir, memberId: MEMBER, sessionId, runId, turnId: admitted.run.turnId, projection: admitted.projection });
  const running = transitionRun(admitted.run, 'running', { at: new Date().toISOString() });
  await seedPersistence.recordRun(running, 'run/started');
  const ownerX = ownerFor('hostX', { generationId: 2 });
  const ownerY = ownerFor('hostY', { generationId: 2 });
  const jobs = [];
  const enqueue = (job) => { jobs.push(job); return true; };
  const [resX, resY] = await Promise.all([
    bootstrapRecovery({ memberDir, owner: ownerX, enqueue }),
    bootstrapRecovery({ memberDir, owner: ownerY, enqueue }),
  ]);
  assert.equal(resX.resumed + resY.resumed, 1, `只能有一个 Host 恢复成功：resX=${JSON.stringify(resX)} resY=${JSON.stringify(resY)}`);
  assert.equal(jobs.length, 1, '只能产生一个恢复任务');
  const winner = resX.resumed === 1 ? ownerX : ownerY;
  const loser = winner === ownerX ? ownerY : ownerX;
  const loserOwnFence = verifyRunOwnershipFence({ memberDir, sessionId, runId, owner: { ...loser, epoch: 2 } });
  assert.equal(loserOwnFence.ok, false);
  assert.equal(loserOwnFence.code, 'OWNER_FENCE_STALE');
  assert.equal(jobs[0].runId, runId);
  assert.equal(jobs[0].fencedOwner.ownerId, winner.ownerId);
  assert.equal(jobs[0].fencedOwner.epoch, 2);
  const record = readOwnerJson(memberDir, sessionId, runId);
  assert.equal(record.ownerId, winner.ownerId);
  assert.equal(record.epoch, 2);
  assert.equal(record.previousOwner.ownerId, dead.ownerId);
  assert.equal(record.previousOwner.epoch, 1);
  assert.equal(record.takeoverReason, 'owner_process_dead');
  assert.equal(record.takeoverHistory.length, 1);
  const events = inspectRunEventLog({ memberDir, sessionId, runId }).events;
  assert.equal(events.filter((e) => e.type === 'recovery/applied').length, 1, '只能应用一次恢复，不得重复记录');
  assert.equal(events.filter((e) => e.type === 'run/interrupted').length, 1);
});

test('旧 Host 暂停后迟到模型回调恢复：已在接管后的旧 Owner 被拒，不派发工具、不写 Run 事件与 Session 历史', async () => {
  const memberDir = await tempMember('paused');
  const sessionId = uniqueId('s-paused');
  let releaseModel;
  const gate = new Promise((resolve) => { releaseModel = resolve; });
  const server = await modelServer(async ({ body }) => {
    const hasToolMsg = (body?.messages ?? []).some((m) => m.role === 'tool');
    if (!hasToolMsg) {
      await gate;
      return { chunks: toolChunks({ id: 'call_late', name: 'ext_write', args: { value: 1 } }) };
    }
    return { chunks: textChunks('不应到达这里') };
  });
  let toolCalls = 0;
  const runtime = {
    tools: [{
      name: 'ext_write', description: '外部写测试', parameters: { type: 'object', properties: {} },
      execute: async () => { toolCalls += 1; return 'written'; },
    }],
    stats: { mcpMs: 0 }, close() {},
  };
  const ownerA = ownerFor('pausedA', { generationId: 1 });
  const admitted = await admitRun({ memberDir, memberId: MEMBER, sessionId, text: '暂停恢复', requestId: uniqueId('req-paused'), owner: ownerA });
  const runId = admitted.runId;
  const runPromise = runCoordinator({
    member: { id: MEMBER, name: 'Fence 委员', profile: { permissionLevel: 'user' } },
    memberDir, sessionId, text: '暂停恢复', llm: llmFor(server.baseUrl), runtime,
    admittedRun: { run: admitted.run, projection: admitted.projection, owner: admitted.owner },
    owner: admitted.owner, requestId: uniqueId('req-paused-run'),
  });
  assert.ok(await waitFor(() => server.requests.length >= 1), '旧 Host 模型请求应已发出并挂起');
  assert.equal(readOrRebuildRunProjection({ memberDir, sessionId, runId }).projection.status, 'running');
  // 旧 Host 释放所有权，新 Host 接管 epoch 2；旧 Host 的模型回调此时才返回。
  const rel = await releaseRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 1 } });
  assert.equal(rel.released, true);
  const ownerB = ownerFor('pausedB', { generationId: 2 });
  const takeover = await claimRunOwnership({ memberDir, sessionId, runId, owner: ownerB });
  assert.equal(takeover.claimed, true);
  assert.equal(takeover.owner.epoch, 2);
  const bytesBeforeResume = logBytesOf(memberDir, sessionId, runId);
  const historyBefore = loadHistory(memberDir, sessionId);
  releaseModel();
  await assert.rejects(runPromise, (error) => ['OWNER_FENCE_STALE', 'OWNER_EPOCH_STALE'].includes(error?.code));
  assert.equal(toolCalls, 0, '旧 Owner 不得派发工具外部副作用');
  assert.equal(logBytesOf(memberDir, sessionId, runId), bytesBeforeResume, '旧 Owner 不得追加 Run 状态/动作事件');
  const events = inspectRunEventLog({ memberDir, sessionId, runId }).events;
  assert.equal(events.some((e) => e.type.startsWith('action/')), false);
  assert.equal(events.some((e) => e.type === 'run/failed' || e.type === 'run/completed'), false);
  const historyAfter = loadHistory(memberDir, sessionId);
  assert.deepEqual(historyAfter, historyBefore, '旧 Owner 迟到回调不得写 Session 历史（无伪造工具结果/助手消息）');
  assert.equal(loadEvents(memberDir, sessionId).filter((e) => e.type === 'turn/end').length, 0, '旧 Owner 不得写 turn/end 收尾');
  assert.equal(verifyRunOwnershipFence({ memberDir, sessionId, runId, owner: { ...ownerB, epoch: 2 } }).ok, true);
});

test('Action 派发前 Fence：旧 Owner Epoch 被拒时不产生 dispatch_started、不调用工具，Action 记 not_dispatched', async () => {
  const memberDir = await tempMember('dispatch');
  const sessionId = uniqueId('s-dispatch');
  const run = transitionRun(createRun({ memberId: MEMBER, sessionId, turnId: uniqueId('turn-dispatch'), status: 'created' }), 'running', { at: new Date().toISOString() });
  const modelStep = transitionStep(createStep({ runId: run.runId, sequence: 1, kind: 'model_generation' }), 'running', { at: new Date().toISOString() });
  const actionStep = createStep({ runId: run.runId, sequence: 2, kind: 'action_execution', status: 'pending' });
  let executed = 0;
  const tool = { name: 'ext_write', description: '外部写', parameters: { type: 'object', properties: {} }, execute: async () => { executed += 1; return 'ok'; } };
  const action = createAction({ runId: run.runId, stepId: actionStep.stepId, kind: 'tool_call', name: 'ext_write', providerCallId: 'call_fence', input: { x: 1 } });
  const record = {
    request: { providerCallId: 'call_fence', tool: 'ext_write', argumentsText: '{"x":1}', args: { x: 1 }, argsError: null },
    providerCallId: 'call_fence', toolName: 'ext_write', args: { x: 1 }, argsError: null,
    action, step: actionStep, stepIndex: 0, modelStepId: modelStep.stepId, observation: null, finalized: false,
  };
  const calls = {};
  const journalLog = [];
  const toolJournal = {
    getCall(callId) { return calls[callId] ?? null; },
    setCall(callId, patch) { calls[callId] = { ...(calls[callId] ?? { callId }), ...patch, callId }; journalLog.push({ callId, state: patch.state }); return calls[callId]; },
    finish() {},
  };
  const events = [];
  const adapter = createLegacyEventAdapter({ emit: (event) => events.push(event), runId: run.runId, turnId: uniqueId('turn-ae'), sessionId });
  const handler = createActionExecutor({
    member: { id: MEMBER, profile: { permissionLevel: 'user' } }, memberDir, sessionId, turnId: uniqueId('turn-ae'), runId: run.runId,
    llm: { input: ['text'] }, toolJournal, events: adapter, allowedTools: [tool], allTools: [tool],
    hooks: { run: async () => ({ ok: true }) },
    authorizeDispatch: async () => ({
      ok: false, code: 'OWNER_EPOCH_STALE', error: 'Owner epoch 已过期（当前 2，调用者 1）',
    }),
  });
  await assert.rejects(() => handler.dispatch(record), (error) => error?.code === 'OWNER_EPOCH_STALE');
  assert.equal(executed, 0, 'Fence 拒绝时工具不得执行');
  assert.equal(record.action.status, 'not_dispatched');
  assert.equal(record.step.status, 'skipped');
  assert.equal(events.some((e) => e.type === 'tool_result'), false, '被 Fence 拒绝不得发 tool_result 事件');
  assert.deepEqual(journalLog.map((item) => item.state), ['prepared', 'not_dispatched']);
  const journalCall = toolJournal.getCall('call_fence');
  assert.equal(journalCall.state, 'not_dispatched');
  assert.equal(journalCall.error, 'OWNER_EPOCH_STALE');
});

test('已派发外部副作用期间 Owner 被接管：结果证据保留在 Tool Journal，旧 Owner 不能伪造终态，新 Owner 恢复不重派发', async () => {
  const memberDir = await tempMember('mid');
  const sessionId = uniqueId('s-mid');
  let releaseTool;
  let startedTool;
  const toolStarted = new Promise((resolve) => { startedTool = resolve; });
  const toolGate = new Promise((resolve) => { releaseTool = resolve; });
  let toolCalls = 0;
  const runtime = {
    tools: [{
      name: 'ext_write', description: '外部写', parameters: { type: 'object', properties: {} },
      execute: async () => {
        toolCalls += 1;
        startedTool();
        await toolGate;
        return 'external-effect-result-完整结果';
      },
    }],
    stats: { mcpMs: 0 }, close() {},
  };
  const server = await modelServer(async () => ({ chunks: toolChunks({ id: 'call_mid', name: 'ext_write', args: { value: 7 } }) }));
  const ownerA = ownerFor('midA', { generationId: 1 });
  const admitted = await admitRun({ memberDir, memberId: MEMBER, sessionId, text: '外部副作用进行中', requestId: uniqueId('req-mid'), owner: ownerA });
  const runId = admitted.runId;
  const runPromise = runCoordinator({
    member: { id: MEMBER, name: 'Fence 委员', profile: { permissionLevel: 'user' } },
    memberDir, sessionId, text: '外部副作用进行中', llm: llmFor(server.baseUrl), runtime,
    admittedRun: { run: admitted.run, projection: admitted.projection, owner: admitted.owner },
    owner: admitted.owner, requestId: uniqueId('req-mid-run'),
  });
  await toolStarted;
  assert.equal(toolCalls, 1);
  // 工具已执行中，旧 Host 释放所有权限，新 Host 接管 epoch 2。
  assert.equal((await releaseRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 1 } })).released, true);
  const ownerB = ownerFor('midB', { generationId: 2 });
  const takeover = await claimRunOwnership({ memberDir, sessionId, runId, owner: ownerB });
  assert.equal(takeover.claimed, true);
  assert.equal(takeover.owner.epoch, 2);
  releaseTool();
  await assert.rejects(runPromise, (error) => ['OWNER_FENCE_STALE', 'OWNER_EPOCH_STALE'].includes(error?.code));
  assert.equal(toolCalls, 1, '外部副作用已发生，不得由旧 Owner 重试');
  const logAfterStale = inspectRunEventLog({ memberDir, sessionId, runId });
  const typesAfterStale = logAfterStale.events.map((e) => e.type);
  assert.ok(typesAfterStale.includes('action/dispatch_started'));
  assert.ok(typesAfterStale.includes('action/dispatched'));
  assert.equal(typesAfterStale.includes('observation/recorded'), false, '旧 Owner 被拒后不得写 Observation 事件');
  assert.equal(typesAfterStale.includes('action/result_persisted'), false);
  assert.equal(typesAfterStale.includes('run/completed') || typesAfterStale.includes('run/failed'), false, '旧 Owner 不得伪造 Run 终态');
  assert.equal(readOrRebuildRunProjection({ memberDir, sessionId, runId }).projection.status, 'running');
  assert.equal(loadHistory(memberDir, sessionId).filter((m) => m.role === 'tool').length, 0, '旧 Owner 不得写工具结果历史');
  // 结果证据完整保留在 Tool Journal（result_received，不静默丢失）。
  const journalCall = readToolJournalReport(memberDir, sessionId, admitted.run.turnId).data.calls.call_mid;
  assert.equal(journalCall.state, 'result_received');
  assert.equal(journalCall.resultMessage.content, 'external-effect-result-完整结果');

  // 新 Owner 通过 recoverRun 接管恢复：回填结果、不重派发工具、不重复副作用。
  const rec = await recoverRun({ memberDir, sessionId, runId, owner: { ...ownerB, epoch: 2 } });
  assert.equal(rec.ok, true, JSON.stringify(rec));
  assert.equal(rec.outcome, 'resumable');
  assert.equal(rec.status, 'interrupted');
  const projection = readOrRebuildRunProjection({ memberDir, sessionId, runId }).projection;
  assert.equal(projection.actions[journalCall.actionId].status, 'succeeded');
  const observations = Object.values(projection.observations);
  assert.equal(observations.length, 1);
  assert.equal(observations[0].payload.text, 'external-effect-result-完整结果');
  const toolHistory = loadHistory(memberDir, sessionId).filter((m) => m.role === 'tool' && m.tool_call_id === 'call_mid');
  assert.equal(toolHistory.length, 1);
  assert.equal(toolHistory[0].content, 'external-effect-result-完整结果');
  assert.equal(toolCalls, 1, '恢复后不得重新派发已产生副作用的工具');
  const typesAfterRecovery = inspectRunEventLog({ memberDir, sessionId, runId }).events.map((e) => e.type);
  assert.ok(typesAfterRecovery.includes('observation/recorded'));
  assert.ok(typesAfterRecovery.includes('action/result_persisted'));
  assert.ok(typesAfterRecovery.includes('recovery/applied'));
});

async function seedDispatchedUnknownRun(memberDir, sessionId, owner) {
  const admitted = await admitRun({ memberDir, memberId: MEMBER, sessionId, text: '未知副作用', requestId: uniqueId('req-unknown'), owner });
  const runId = admitted.runId;
  const persistence = createRunPersistence({
    memberDir, memberId: MEMBER, sessionId, runId, turnId: admitted.run.turnId,
    projection: admitted.projection, owner: admitted.owner,
  });
  const at = new Date().toISOString();
  let run = transitionRun(admitted.run, 'running', { at });
  await persistence.recordRun(run, 'run/started');
  let step = createStep({ runId, sequence: 1, kind: 'action_execution' }, { now: at });
  await persistence.recordStep(step, 'step/created');
  step = transitionStep(step, 'running', { at });
  await persistence.recordStep(step, 'step/started');
  let action = createAction({ runId, stepId: step.stepId, kind: 'tool_call', name: 'write', providerCallId: 'call_unknown', input: { path: 'x' }, status: 'proposed', createdAt: at }, { now: at });
  await persistence.recordAction(action, 'action/proposed');
  action = transitionAction(action, 'authorized', { at });
  action = transitionAction(action, 'dispatching', { at });
  await persistence.recordAction(action, 'action/dispatch_started');
  action = transitionAction(action, 'dispatched', { at });
  await persistence.recordAction(action, 'action/dispatched');
  const journal = createToolJournal({ memberDir, memberId: MEMBER, sessionId, turnId: admitted.run.turnId });
  journal.setCall('call_unknown', {
    turnId: admitted.run.turnId, runId, stepId: step.stepId, callId: 'call_unknown', providerCallId: 'call_unknown',
    actionId: action.actionId, tool: 'write', state: 'dispatched', status: 'error', startedAt: at,
  });
  journal.finish('failed');
  return { admitted, runId, actionId: action.actionId, persistence };
}

test('已派发未知副作用经 Owner 接管后：旧 Owner 恢复/写入被拒，新 Owner 恢复保持 outcome_unknown 阻断不重派发', async () => {
  const memberDir = await tempMember('unknown');
  const sessionId = uniqueId('s-unknown');
  const ownerA = ownerFor('unknownA', { generationId: 1 });
  const seeded = await seedDispatchedUnknownRun(memberDir, sessionId, ownerA);
  const runId = seeded.runId;
  assert.equal((await releaseRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 1 } })).released, true);
  const ownerB = ownerFor('unknownB', { generationId: 2 });
  const takeover = await claimRunOwnership({ memberDir, sessionId, runId, owner: ownerB });
  assert.equal(takeover.owner.epoch, 2);
  const bytesBefore = logBytesOf(memberDir, sessionId, runId);
  // 旧 Owner token：recoverRun 与持久化写入都被 Fence 拒绝且不改变日志。
  const staleRecovery = await recoverRun({ memberDir, sessionId, runId, owner: { ...ownerA, epoch: 1 } });
  assert.equal(staleRecovery.ok, false);
  assert.equal(staleRecovery.outcome, 'blocked');
  assert.equal(staleRecovery.code, 'OWNER_FENCE_STALE');
  assert.equal(logBytesOf(memberDir, sessionId, runId), bytesBefore, '旧 Owner 恢复不得写恢复/未知事件');
  const projBefore = readOrRebuildRunProjection({ memberDir, sessionId, runId }).projection;
  const stalePersistence = createRunPersistence({
    memberDir, memberId: MEMBER, sessionId, runId, turnId: seeded.admitted.run.turnId,
    projection: projBefore, owner: { ...ownerA, epoch: 1 },
  });
  await assert.rejects(
    () => stalePersistence.append('run/failed', { run: transitionRun(projBefore.run, 'failed', { at: new Date().toISOString(), error: 'stale' }) }),
    (error) => error?.code === 'OWNER_FENCE_STALE',
  );
  assert.equal(logBytesOf(memberDir, sessionId, runId), bytesBefore);

  // 新 Owner 恢复：保留 outcome_unknown / waiting outcome_reconciliation，不自动重派发。
  const rec = await recoverRun({ memberDir, sessionId, runId, owner: { ...ownerB, epoch: 2 } });
  assert.equal(rec.ok, true, JSON.stringify(rec));
  assert.equal(rec.outcome, 'blocked');
  assert.equal(rec.reason, 'outcome_reconciliation');
  assert.equal(rec.code, 'TOOL_OUTCOME_UNKNOWN');
  const projection = readOrRebuildRunProjection({ memberDir, sessionId, runId }).projection;
  assert.equal(projection.status, 'waiting');
  assert.equal(projection.waitingReason, 'outcome_reconciliation');
  assert.equal(projection.actions[seeded.actionId].status, 'outcome_unknown');
  const observations = Object.values(projection.observations);
  assert.equal(observations.length, 1);
  assert.equal(observations[0].kind, 'unknown_outcome');
  assert.equal(loadHistory(memberDir, sessionId).filter((m) => m.role === 'tool').length, 0, '未知副作用不得伪造工具结果历史');
  const events = inspectRunEventLog({ memberDir, sessionId, runId }).events;
  assert.equal(events.filter((e) => e.type === 'action/outcome_unknown').length, 1);
  assert.ok(events.some((e) => e.type === 'run/waiting' && e.payload?.run?.waitingReason === 'outcome_reconciliation'));
  assert.equal(events.some((e) => e.type === 'action/result_persisted'), false);
  // 即使调用 resumeRun 也不得自动恢复（保持阻断）。
  const resumed = await resumeRun({ memberDir, sessionId, runId, member: { id: MEMBER, profile: { permissionLevel: 'user' } }, owner: { ...ownerB, epoch: 2 } });
  assert.equal(resumed.resumed, false);
  assert.equal(resumed.outcome, 'blocked');
  // 新 Owner 仍持有所有权，使用正确 epoch 可正常终态释放。
  const rel = await releaseRunOwnership({ memberDir, sessionId, runId, owner: { ...ownerB, epoch: 2 } });
  assert.equal(rel.released, true);
  assert.equal(rel.owner.releasedEpoch, 2);
});

test('正常 HostService 运行：Owner epoch 初始为 1，Run 完成并终态释放（校验 ownerId+epoch）', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-p5-fenc-host-'));
  dirs.push(home);
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  const memberId = 'm-fence-host';
  const memberDir = path.join(home, 'members', memberId);
  await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const sessionId = 's-host-fence';
  await fsp.writeFile(path.join(memberDir, 'member.json'), JSON.stringify({
    id: memberId, name: 'Fence Host 委员', profile: { permissionLevel: 'user' },
    sessions: [{ id: sessionId, title: sessionId }],
  }), 'utf8');
  const server = await modelServer(async () => ({ chunks: textChunks('Host 正常完成') }));
  const baseOwner = createHostOwner({ memberId, generationId: 1, hostId: 'host-fence-normal' });
  const finals = new Map();
  const service = createHostService({
    memberDir, root: home,
    emitLine: (event) => { if (event.type === 'final') finals.set(String(event.id), event); },
    ensureModel: async () => llmFor(server.baseUrl),
    owner: baseOwner,
    maxConcurrentSessions: 1,
    autoBootstrap: true,
    bootstrapIntervalMs: 0,
    readJson: (file, fallback = null) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } },
    onDiagnostic: () => {},
  });
  services.push(service);
  service.handleRequest({ id: 'req-host-fence', sessionId, text: '你好' });
  assert.ok(await waitFor(() => finals.has('req-host-fence'), 10000), 'Host 请求应完成');
  assert.equal(finals.get('req-host-fence').text, 'Host 正常完成');
  const runInfo = listRunLogFiles(memberDir).find((item) => item.sessionId === sessionId);
  assert.ok(runInfo);
  const runId = runInfo.runId;
  const log = inspectRunEventLog({ memberDir, sessionId, runId });
  const created = log.events.find((e) => e.type === 'run/created');
  assert.equal(created.payload.owner.ownerId, baseOwner.ownerId);
  assert.equal(created.payload.owner.epoch, 1, 'HostService 准入的新 Owner 初始 epoch 为 1');
  assert.equal(log.events.some((e) => e.type === 'run/completed'), true);
  // final 事件在 coordinator 内部 emit，owner 释放在 coordinator 返回后的 finally；
  // 全量并发下两者存在窗口，等待 owner 真正释放（断言值不变，只修正等待时机）。
  assert.ok(await waitFor(() => inspectRunOwnership({ memberDir, sessionId, runId }).state === 'released', 10000), 'Run 完成后 owner 应释放');
  const ownership = inspectRunOwnership({ memberDir, sessionId, runId });
  assert.equal(ownership.state, 'released');
  assert.equal(ownership.owner.ownerId, baseOwner.ownerId);
  assert.equal(ownership.owner.epoch, 1);
  assert.equal(ownership.owner.releasedEpoch, 1);
  assert.ok(ownership.owner.releasedAt);
  await service.close();
});
