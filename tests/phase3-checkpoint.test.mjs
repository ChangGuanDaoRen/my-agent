// Phase 3.3：Checkpoint Store 原子写、完整性校验、版本/eventSequence 校验、完整上下文与秘密脱敏、孤立快照。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createRun, transitionRun, createCheckpoint, transitionStep, createStep, createAction, createObservation,
  newRunId, newStepId, newActionId, newObservationId, newCheckpointId,
} from '../kernel/domain/index.mjs';
import {
  CHECKPOINT_SNAPSHOT_VERSION, writeCheckpointSnapshot, readCheckpointSnapshot, buildCheckpointSnapshot,
  createCheckpointForRun, loadLatestCheckpoint, listCheckpointFiles, checkpointSnapshotFile,
  checkpointStorageRef, sanitizeCheckpointSnapshot,
} from '../kernel/runtime/checkpoint-store.mjs';
import { createRunPersistence } from '../kernel/runtime/run-persistence.mjs';
import { readOrRebuildRunProjection } from '../kernel/runtime/run-projection.mjs';
import { inspectRunEventLog } from '../kernel/runtime/event-store.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); });
async function tempHome() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-phase3-cp-'));
  dirs.push(dir);
  return dir;
}
const MEMBER = 'm-phase3-cp';
const SESSION = 's-phase3-cp';
const T = (n) => `2026-12-19T10:00:${String(n).padStart(2, '0')}.000Z`;

async function projectionFixture() {
  const home = await tempHome();
  const runId = newRunId();
  const run0 = createRun({ runId, memberId: MEMBER, sessionId: SESSION, turnId: 'turn-cp-1', status: 'created', createdAt: T(1) });
  const persistence = createRunPersistence({ memberDir: home, memberId: MEMBER, sessionId: SESSION, runId, turnId: 'turn-cp-1' });
  await persistence.append('run/created', { run: run0 }, { turnId: 'turn-cp-1' });
  const run1 = transitionRun(run0, 'running', { at: T(2) });
  await persistence.recordRun(run1, 'run/started');
  const modelStep0 = createStep({ stepId: newStepId(), runId, sequence: 1, kind: 'model_generation', status: 'pending' }, { now: T(2) });
  const modelStep1 = transitionStep(modelStep0, 'running', { at: T(2) });
  await persistence.recordStep(modelStep0, 'step/created');
  await persistence.recordStep(modelStep1, 'step/started');
  return { home, runId, run0, run1, persistence, modelStep0, modelStep1 };
}

test('Checkpoint：完整上下文原子保存/读取、校验和、事件序号关联与秘密脱敏（不截断消息）', async () => {
  const { home, runId, run0, persistence, modelStep1 } = await projectionFixture();
  const longText = `长工具结果-${'x'.repeat(30000)}-结束`;
  const snapshotData = {
    lineId: 'main',
    nextStepSequence: 2,
    messages: [
      { role: 'system', content: 'system prompt 正常内容' },
      { role: 'user', content: '用户消息' },
      { role: 'assistant', content: '调用工具', tool_calls: [{ id: 'call_cp', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }] },
      { role: 'tool', tool_call_id: 'call_cp', content: longText },
      { role: 'user', content: 'apiKey=sk-abcdefghijklmnop 与 password=my-password-123 都是测试秘密' },
    ],
    historyCursor: { sessionMessageCount: 2, messageCount: 5, lineId: 'main' },
    promptFingerprints: { promptFingerprint: 'fp-1', toolSchemaHashes: { read: 'abc123' } },
    toolJournalRefs: [{ turnId: 'turn-cp-1', file: 'turns/s-phase3-cp/tools/turn-cp-1.json', callIds: ['call_cp'] }],
    executionParams: { lineId: 'main', permissionLevel: 'user', sessionMode: 'normal', env: { API_KEY: 'env-secret-value', PATH: 'C:/bin' } },
    model: { model: 'fake-model', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-model-api-key-secret', contextWindow: 128000 },
    resumeInfo: { kind: 'model_loop' },
  };
  const cpResult = await createCheckpointForRun({ memberDir: home, sessionId: SESSION, runId, persistence, snapshotData, reason: 'test' });
  const { checkpoint, file, sha256 } = cpResult;
  assert.equal(checkpoint.eventSequence, 4);
  assert.equal(checkpoint.snapshotVersion, CHECKPOINT_SNAPSHOT_VERSION);
  assert.equal(checkpoint.storageRef, checkpointStorageRef(checkpoint.checkpointId));
  assert.equal(fs.existsSync(file), true);
  assert.equal(cpResult.snapshot.messages[3].content, longText, '长工具结果完整进入快照，不静默截断');
  assert.equal(cpResult.snapshot.messages[1].content, '用户消息');
  assert.equal(cpResult.snapshot.promptFingerprints.promptFingerprint, 'fp-1');
  assert.equal(cpResult.snapshot.toolJournalRefs[0].callIds[0], 'call_cp');
  assert.equal(cpResult.snapshot.nextStepSequence, 2);
  const raw = fs.readFileSync(file, 'utf8');
  for (const secret of ['sk-model-api-key-secret', 'sk-abcdefghijklmnop', 'my-password-123', 'env-secret-value']) {
    assert.equal(raw.includes(secret), false, `快照不能包含秘密：${secret}`);
  }
  assert.equal(raw.includes('[redacted]'), true);
  assert.equal(raw.includes(longText), true, '脱敏不改写非秘密长文本');
  const report = readCheckpointSnapshot({ memberDir: home, sessionId: SESSION, runId, checkpointId: checkpoint.checkpointId });
  assert.equal(report.ok, true);
  assert.equal(report.snapshot.messages[3].content, longText);
  assert.equal(report.envelope.sha256, sha256);
  const log = inspectRunEventLog({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(log.ok, true);
  assert.equal(log.events.at(-1).type, 'checkpoint/created');
  assert.equal(log.events.at(-1).payload.checkpoint.checkpointId, checkpoint.checkpointId);
  const projection = readOrRebuildRunProjection({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(projection.projection.lastCheckpoint.checkpointId, checkpoint.checkpointId);
  assert.equal(projection.projection.lastCheckpoint.eventSequence, 4);
  const latest = loadLatestCheckpoint({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(latest.ok, true);
  assert.equal(latest.checkpoint.checkpointId, checkpoint.checkpointId);
  assert.equal(latest.snapshot.eventSequence, 4);
  // 非法 eventSequence：超过快照前事件序号必须在写入事件前被拒绝，不产生坏事件
  const badCheckpoint = createCheckpoint({ checkpointId: newCheckpointId(), runId, sequence: 2, snapshotVersion: 1, eventSequence: persistence.projection.lastEventSequence + 1, createdAt: T(9), storageRef: checkpointStorageRef(newCheckpointId()) });
  await assert.rejects(() => persistence.recordCheckpoint(badCheckpoint), (e) => e.code === 'RUN_PROJECTION_CHECKPOINT_EVENT_SEQUENCE');
  assert.equal(inspectRunEventLog({ memberDir: home, sessionId: SESSION, runId }).events.filter((e) => e.type === 'checkpoint/created').length, 1);
});

test('Checkpoint：不完整/损坏/校验失败/版本不兼容快照拒绝；rename 失败原子保留旧文件且清理 tmp', async () => {
  const home = await tempHome();
  const { runId, run0 } = await (async () => {
    const runId = newRunId();
    const run0 = createRun({ runId, memberId: MEMBER, sessionId: SESSION, turnId: 'turn-cp-2', status: 'created', createdAt: T(1) });
    return { runId, run0 };
  })();
  const checkpoint = createCheckpoint({ checkpointId: newCheckpointId(), runId, sequence: 1, snapshotVersion: 1, eventSequence: 0, createdAt: T(1), storageRef: checkpointStorageRef(newCheckpointId()) });
  const snapshot = buildCheckpointSnapshot({ run: run0, memberId: MEMBER, sessionId: SESSION, turnId: 'turn-cp-2', lineId: 'main', messages: [{ role: 'user', content: '完整内容' }] });
  const written = writeCheckpointSnapshot({ memberDir: home, sessionId: SESSION, runId, checkpoint, snapshot });
  assert.equal(fs.existsSync(written.file), true);
  const original = fs.readFileSync(written.file, 'utf8');
  // rename 失败：旧文件保留，tmp 清理
  const badIo = { ...fs, renameSync() { throw new Error('rename denied'); } };
  const cp2 = createCheckpoint({ checkpointId: newCheckpointId(), runId, sequence: 2, snapshotVersion: 1, eventSequence: 1, createdAt: T(2), storageRef: checkpointStorageRef(newCheckpointId()) });
  assert.throws(() => writeCheckpointSnapshot({ memberDir: home, sessionId: SESSION, runId, checkpoint: cp2, snapshot, io: badIo }), (e) => e.code === 'CHECKPOINT_WRITE_FAILED');
  assert.equal(fs.readFileSync(written.file, 'utf8'), original);
  assert.equal(fs.readdirSync(path.dirname(written.file)).some((name) => name.endsWith('.tmp')), false, '未完成临时文件不能留下被误识别');
  // 不完整/截断文件
  const file = checkpointSnapshotFile(home, SESSION, runId, checkpoint.checkpointId);
  fs.writeFileSync(file, original.slice(0, Math.floor(original.length / 2)), 'utf8');
  const corrupt = readCheckpointSnapshot({ memberDir: home, sessionId: SESSION, runId, checkpointId: checkpoint.checkpointId });
  assert.equal(corrupt.ok, false);
  assert.ok(['CORRUPT', 'CHECKPOINT_INVALID'].includes(corrupt.code));
  // 校验和篡改
  const tampered = JSON.parse(original);
  tampered.snapshot.messages[0].content = '被篡改';
  fs.writeFileSync(file, JSON.stringify(tampered), 'utf8');
  const checksum = readCheckpointSnapshot({ memberDir: home, sessionId: SESSION, runId, checkpointId: checkpoint.checkpointId });
  assert.equal(checksum.ok, false);
  assert.equal(checksum.code, 'CHECKPOINT_CHECKSUM_MISMATCH');
  // 版本不兼容
  const future = JSON.parse(original);
  future.v = 999;
  future.snapshotVersion = 999;
  fs.writeFileSync(file, JSON.stringify(future), 'utf8');
  const incompatible = readCheckpointSnapshot({ memberDir: home, sessionId: SESSION, runId, checkpointId: checkpoint.checkpointId });
  assert.equal(incompatible.ok, false);
  assert.equal(incompatible.code, 'CHECKPOINT_VERSION_UNSUPPORTED');
  // .tmp 文件不被 listCheckpointFiles 当成有效 checkpoint
  fs.writeFileSync(path.join(path.dirname(file), 'checkpoint-temp.tmp'), 'partial', 'utf8');
  const listed = listCheckpointFiles({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(listed.some((item) => item.file.endsWith('.tmp')), false);
});

test('Checkpoint：孤立快照（事件前崩溃）不采用；最新有效快照优先；版本/校验失败列入诊断', async () => {
  const { home, runId, persistence, snapshotData: _unused } = await projectionFixture();
  const data = { lineId: 'main', nextStepSequence: 2, messages: [{ role: 'user', content: '恢复上下文' }], historyCursor: { sessionMessageCount: 1 } };
  const cp1 = await createCheckpointForRun({ memberDir: home, sessionId: SESSION, runId, persistence, snapshotData: data, reason: 'first' });
  // 孤立快照：写文件但不追加 checkpoint/created
  const orphanId = newCheckpointId();
  const orphan = createCheckpoint({ checkpointId: orphanId, runId, sequence: 2, snapshotVersion: 1, eventSequence: persistence.projection.lastEventSequence, createdAt: T(5), storageRef: checkpointStorageRef(orphanId) });
  writeCheckpointSnapshot({ memberDir: home, sessionId: SESSION, runId, checkpoint: orphan, snapshot: { ...data, isolated: true } });
  const beforeLatest = loadLatestCheckpoint({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(beforeLatest.ok, true);
  assert.equal(beforeLatest.checkpoint.checkpointId, cp1.checkpoint.checkpointId, '孤立快照绝不能成为恢复点');
  assert.equal(beforeLatest.diagnostics.some((item) => item.code === 'CHECKPOINT_ORPHAN' && item.checkpointId === orphanId), true);
  // 第二个有效快照（更高 eventSequence）
  const cp2 = await createCheckpointForRun({ memberDir: home, sessionId: SESSION, runId, persistence, snapshotData: { ...data, messages: [{ role: 'user', content: '更新恢复上下文' }] }, reason: 'second' });
  const latest = loadLatestCheckpoint({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(latest.ok, true);
  assert.equal(latest.checkpoint.checkpointId, cp2.checkpoint.checkpointId);
  assert.equal(latest.snapshot.messages[0].content, '更新恢复上下文');
  assert.equal(latest.snapshot.eventSequence, cp2.checkpoint.eventSequence);
  // 破坏最新快照 → 诊断记录，仍可回退到上一个有效快照
  fs.writeFileSync(cp2.file, '{"partial":', 'utf8');
  const fallback = loadLatestCheckpoint({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.checkpoint.checkpointId, cp1.checkpoint.checkpointId);
  assert.equal(fallback.diagnostics.some((item) => item.checkpointId === cp2.checkpoint.checkpointId), true);
  // 快照 eventSequence 与引用不一致拒绝
  const cp3 = await createCheckpointForRun({ memberDir: home, sessionId: SESSION, runId, persistence, snapshotData: data, reason: 'third' });
  const env = JSON.parse(fs.readFileSync(cp3.file, 'utf8'));
  env.eventSequence = 0;
  // 快照内部 eventSequence 与 checkpoint 引用 eventSequence 不一致 → 不匹配
  fs.writeFileSync(cp3.file, JSON.stringify(env), 'utf8');
  const mismatch = loadLatestCheckpoint({ memberDir: home, sessionId: SESSION, runId });
  assert.equal(mismatch.diagnostics.some((item) => item.checkpointId === cp3.checkpoint.checkpointId && /EVENT_SEQUENCE/.test(item.code)), true);
  // sanitize 函数自身：消息数组不丢、敏感键脱敏
  const clean = sanitizeCheckpointSnapshot({ messages: [{ role: 'user', content: 'Bearer abcdefghijklmnop' }], password: 'no', toolJournalRefs: [] });
  assert.equal(clean.messages.length, 1);
  assert.equal(clean.password, '[redacted]');
  assert.equal(JSON.stringify(clean).includes('abcdefghijklmnop'), false);
});
