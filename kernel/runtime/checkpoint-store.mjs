// Checkpoint Store（Phase 3.3）：安全执行边界的完整上下文快照。
// 文件：runs/<sessionId>/<runId>/checkpoints/<checkpointId>.json（普通 JSON，不截断消息/结果）。
// 写入：临时文件 → 完整写入 → fsync → 原子 rename；快照 sha256 校验；未完成临时文件与孤立快照不视为有效恢复点。
// 秘密信息（API Key/token/password/cookie 等）不进入快照；消息/工具结果只做秘密脱敏，不静默截断。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { redactSensitiveText } from '../execution-context.mjs';
import {
  createCheckpoint, validateCheckpoint, validateRun, validateStep, validateAction, validateObservation,
} from '../domain/entities.mjs';
import { newCheckpointId, assertDomainId, assertSessionId } from '../domain/ids.mjs';
import { atomicWriteFileSync } from './fs-atomic.mjs';
import { runDir, inspectRunEventLog } from './event-store.mjs';

export const CHECKPOINT_SNAPSHOT_VERSION = 1;
function isSecretKey(key) {
  const normalized = String(key ?? '').replace(/[-_]/g, '').toLowerCase();
  if (!normalized) return false;
  if (['apikey', 'accesskey', 'secret', 'token', 'password', 'passwd', 'cookie', 'credential', 'credentials', 'authorization', 'privatekey', 'auth'].includes(normalized)) return true;
  if (normalized.endsWith('token') || normalized.endsWith('apikey') || normalized.endsWith('secret') || normalized.endsWith('password') || normalized.endsWith('privatekey')) return true;
  return /secret|password|passwd|cookie|credential|authorization|privatekey/.test(normalized);
}

export function runCheckpointsDir(memberDir, sessionId, runId) {
  return path.join(runDir(memberDir, sessionId, runId), 'checkpoints');
}
export function checkpointSnapshotFile(memberDir, sessionId, runId, checkpointId) {
  assertDomainId('checkpoint', checkpointId);
  return path.join(runCheckpointsDir(memberDir, sessionId, runId), `${checkpointId}.json`);
}
export function checkpointStorageRef(checkpointId) {
  return `checkpoints/${assertDomainId('checkpoint', checkpointId)}.json`;
}

function redactValue(value, depth = 0, seen = new Set()) {
  if (depth > 30) return '[depth-limit]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1, seen));
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (isSecretKey(key)) {
        out[key] = item === undefined || item === null ? item : '[redacted]';
      } else {
        out[key] = redactValue(item, depth + 1, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) if (value[key] !== undefined) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}
function sha256Of(value) {
  return crypto.createHash('sha256').update(JSON.stringify(canonical(value)), 'utf8').digest('hex');
}
function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }

/** 清理/脱敏快照：消息与工具结果全文保留（只脱敏秘密形态与敏感键），绝不为体积静默截断。 */
export function sanitizeCheckpointSnapshot(snapshot = {}) {
  const sanitized = redactValue(snapshot);
  return {
    ...sanitized,
    messages: Array.isArray(sanitized.messages) ? sanitized.messages : [],
    steps: Array.isArray(sanitized.steps) ? sanitized.steps : [],
    actions: Array.isArray(sanitized.actions) ? sanitized.actions : [],
    observations: Array.isArray(sanitized.observations) ? sanitized.observations : [],
    toolJournalRefs: Array.isArray(sanitized.toolJournalRefs) ? sanitized.toolJournalRefs : [],
    interruptions: Array.isArray(sanitized.interruptions) ? sanitized.interruptions : [],
    approvals: Array.isArray(sanitized.approvals) ? sanitized.approvals : [],
    resumeRequests: Array.isArray(sanitized.resumeRequests) ? sanitized.resumeRequests : [],
    childRequests: Array.isArray(sanitized.childRequests) ? sanitized.childRequests : [],
    childResults: Array.isArray(sanitized.childResults) ? sanitized.childResults : [],
  };
}

function sanitizeModel(model = {}) {
  const out = {};
  for (const key of ['model', 'provider', 'baseUrl', 'contextWindow', 'maxTokens', 'temperature', 'reasoningEffort', 'thinkingType', 'thinking']) {
    if (model && model[key] !== undefined) out[key] = model[key];
  }
  return redactValue(out);
}

/**
 * 构造完整恢复上下文（快照语义内容；不包含 API Key）。
 * 调用方提供实时的 messages/steps/actions/observations/游标等；本函数负责结构规范化与秘密脱敏。
 */
export function buildCheckpointSnapshot({
  run, memberId, sessionId, turnId, taskId = null, reason = '', lineId = 'main',
  steps = [], actions = [], observations = [], nextStepSequence = null,
  messages = [], historyCursor = null, promptFingerprints = null,
  toolJournalRefs = [], executionParams = null, model = null,
  task = taskId, resumeInfo = null, sessionMode = 'normal', researchStage = null,
  permissionLevel = null, interruptions = [], approvals = [], resumeRequests = [],
  childRequests = [], childResults = [], extra = {},
} = {}) {
  const maxSeq = steps.reduce((max, step) => Math.max(max, Number(step?.sequence) || 0), 0);
  const raw = {
    run: clone(run),
    memberId: memberId ?? run?.memberId ?? null,
    sessionId: sessionId ?? run?.sessionId ?? null,
    turnId: turnId ?? run?.turnId ?? null,
    taskId: taskId ?? run?.taskId ?? null,
    task: clone(task),
    reason: String(reason ?? ''),
    lineId: lineId ?? 'main',
    activeLineId: lineId ?? 'main',
    steps: clone(steps),
    actions: clone(actions),
    observations: clone(observations),
    nextStepSequence: Number.isInteger(nextStepSequence) ? nextStepSequence : maxSeq + 1,
    messages: clone(messages),
    historyCursor: clone(historyCursor ?? {}),
    promptFingerprints: clone(promptFingerprints ?? {}),
    toolJournalRefs: clone(toolJournalRefs),
    executionParams: clone(executionParams ?? {}),
    sessionMode,
    researchStage,
    permissionLevel,
    model: sanitizeModel(model ?? {}),
    resumeInfo: clone(resumeInfo),
    interruptions: clone(interruptions ?? []),
    approvals: clone(approvals ?? []),
    resumeRequests: clone(resumeRequests ?? []),
    childRequests: clone(childRequests ?? []),
    childResults: clone(childResults ?? []),
    ...clone(extra),
  };
  return sanitizeCheckpointSnapshot(raw);
}

/** 原子写快照文件；失败抛 CHECKPOINT_WRITE_FAILED 且不留半成品文件。 */
export function writeCheckpointSnapshot({ memberDir, sessionId, runId, checkpoint, snapshot, io = fs } = {}) {
  const cp = validateCheckpoint(checkpoint);
  if (cp.runId !== runId) throw Object.assign(new Error(`CHECKPOINT_RUN_MISMATCH:${cp.runId}`), { code: 'CHECKPOINT_RUN_MISMATCH' });
  if (cp.eventSequence === null || cp.eventSequence === undefined || !Number.isInteger(cp.eventSequence) || cp.eventSequence < 0) {
    throw Object.assign(new Error('CHECKPOINT_EVENT_SEQUENCE_REQUIRED:eventSequence 必须是非负整数'), { code: 'CHECKPOINT_EVENT_SEQUENCE_REQUIRED' });
  }
  const cleanSnapshot = sanitizeCheckpointSnapshot(snapshot);
  cleanSnapshot.checkpointId = cp.checkpointId;
  cleanSnapshot.eventSequence = cp.eventSequence;
  const sha256 = sha256Of(cleanSnapshot);
  const envelope = {
    v: CHECKPOINT_SNAPSHOT_VERSION,
    kind: 'run-checkpoint',
    checkpointId: cp.checkpointId,
    runId,
    memberId: cp.metadata?.memberId ?? cleanSnapshot.memberId ?? null,
    sessionId,
    turnId: cleanSnapshot.turnId ?? null,
    snapshotVersion: cp.snapshotVersion,
    checkpointSequence: cp.sequence,
    eventSequence: cp.eventSequence,
    createdAt: cp.createdAt,
    sha256,
    snapshot: cleanSnapshot,
  };
  const file = checkpointSnapshotFile(memberDir, sessionId, runId, cp.checkpointId);
  const text = `${JSON.stringify(envelope)}\n`;
  const bytes = Buffer.byteLength(text, 'utf8');
  atomicWriteFileSync(file, text, { io, label: 'CHECKPOINT_WRITE' });
  return { file, storageRef: checkpointStorageRef(cp.checkpointId), sha256, bytes, envelope };
}

function inspectEnvelope(envelope, { runId, checkpointId }) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { ok: false, code: 'CHECKPOINT_INVALID', detail: '快照不是对象' };
  }
  if (envelope.kind !== 'run-checkpoint') return { ok: false, code: 'CHECKPOINT_INVALID', detail: 'kind 非 run-checkpoint' };
  if (envelope.v !== CHECKPOINT_SNAPSHOT_VERSION || envelope.snapshotVersion !== CHECKPOINT_SNAPSHOT_VERSION) {
    return { ok: false, code: 'CHECKPOINT_VERSION_UNSUPPORTED', detail: `不支持的快照版本 v=${String(envelope.v)} snapshotVersion=${String(envelope.snapshotVersion)}` };
  }
  if (envelope.checkpointId !== checkpointId) return { ok: false, code: 'CHECKPOINT_ID_MISMATCH', detail: 'checkpointId 不匹配' };
  if (envelope.runId !== runId) return { ok: false, code: 'CHECKPOINT_RUN_MISMATCH', detail: 'runId 不匹配' };
  if (!Number.isInteger(envelope.eventSequence) || envelope.eventSequence < 0) {
    return { ok: false, code: 'CHECKPOINT_INVALID', detail: 'eventSequence 缺失/非法' };
  }
  if (!envelope.snapshot || typeof envelope.snapshot !== 'object' || Array.isArray(envelope.snapshot)) {
    return { ok: false, code: 'CHECKPOINT_INVALID', detail: 'snapshot 缺失' };
  }
  if (typeof envelope.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(envelope.sha256)) {
    return { ok: false, code: 'CHECKPOINT_CHECKSUM_MISSING', detail: 'sha256 缺失' };
  }
  const actual = sha256Of(envelope.snapshot);
  if (actual !== envelope.sha256.toLowerCase()) {
    return { ok: false, code: 'CHECKPOINT_CHECKSUM_MISMATCH', detail: '快照完整性校验失败（可能损坏/截断）' };
  }
  try {
    validateRun(envelope.snapshot.run);
    for (const step of envelope.snapshot.steps ?? []) validateStep(step);
    for (const action of envelope.snapshot.actions ?? []) validateAction(action);
    for (const observation of envelope.snapshot.observations ?? []) validateObservation(observation);
  } catch (error) {
    return { ok: false, code: 'CHECKPOINT_INVALID', detail: String(error?.message ?? error) };
  }
  return { ok: true, code: 'OK' };
}

/** 读取并校验单个 Checkpoint 快照（从不完整临时文件/损坏文件中恢复）。 */
export function readCheckpointSnapshot({ memberDir, sessionId, runId, checkpointId, file = null } = {}) {
  const target = file ?? checkpointSnapshotFile(memberDir, sessionId, runId, checkpointId);
  let text;
  try {
    text = fs.readFileSync(target, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, exists: false, code: 'MISSING', file: target };
    return { ok: false, exists: true, code: 'READ_ERROR', error: String(error?.message ?? error), file: target };
  }
  let envelope;
  try { envelope = JSON.parse(text); } catch (error) {
    return { ok: false, exists: true, code: 'CORRUPT', error: String(error?.message ?? error), file: target };
  }
  const check = inspectEnvelope(envelope, { runId, checkpointId: checkpointId ?? envelope.checkpointId });
  if (!check.ok) return { ok: false, exists: true, ...check, file: target, envelope };
  return { ok: true, exists: true, code: 'OK', file: target, envelope, snapshot: envelope.snapshot, iso: envelope };
}

/**
 * 写入快照 + 追加 checkpoint/created 事件。快照先写、事件后写；
 * 若事件失败则快照保持孤立文件（恢复时不会被采用）。
 */
export async function createCheckpointForRun({
  memberDir, sessionId, runId, persistence, snapshotData, reason = '', createdAt = null, io = fs, extraMetadata = {},
} = {}) {
  if (!persistence) throw new Error('CHECKPOINT_PERSISTENCE_REQUIRED');
  if (typeof persistence.mutate !== 'function') throw new Error('CHECKPOINT_PERSISTENCE_REQUIRED');
  // P0-1：快照与事件序号必须在 Run 事件事务内基于最新 Projection 生成，避免旧 Persistence 实例写入过期快照/序号。
  return persistence.mutate(async (mutation) => {
    const projection = mutation.projection;
    if (!projection?.run) throw new Error('CHECKPOINT_RUN_MISSING');
    const checkpointId = newCheckpointId();
    const at = createdAt ?? new Date().toISOString();
    const eventSequence = projection.lastEventSequence;
    const sequence = (projection.checkpoints?.length ?? 0) + 1;
    const snapshot = buildCheckpointSnapshot({
      ...(snapshotData ?? {}),
      // Projection 是权威状态视图，优先于调用方可能传入的旧视图。
      run: projection.run,
      steps: Object.values(projection.steps ?? {}).sort((a, b) => a.sequence - b.sequence),
      actions: Object.values(projection.actions ?? {}).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.actionId.localeCompare(b.actionId)),
      observations: Object.values(projection.observations ?? {}),
      interruptions: projection.interruptionOrder.map((id) => projection.interruptions[id]).filter(Boolean),
      approvals: projection.approvalOrder.map((id) => projection.approvals[id]).filter(Boolean),
      resumeRequests: projection.resumeRequestOrder.map((id) => projection.resumeRequests[id]).filter(Boolean),
      childRequests: projection.childRequestOrder.map((id) => projection.childRequests[id]).filter(Boolean),
      childResults: projection.childResultOrder.map((id) => projection.childResults[id]).filter(Boolean),
      reason: reason || snapshotData?.reason || '',
    });
    const baseCheckpoint = createCheckpoint({
      checkpointId, runId, sequence, snapshotVersion: CHECKPOINT_SNAPSHOT_VERSION,
      eventSequence, createdAt: at, storageRef: checkpointStorageRef(checkpointId),
      metadata: { reason: reason || '', memberId: projection.memberId, ...extraMetadata },
    }, { now: at });
    const written = writeCheckpointSnapshot({ memberDir, sessionId, runId, checkpoint: baseCheckpoint, snapshot, io });
    const checkpoint = createCheckpoint({
      ...baseCheckpoint,
      metadata: { ...(baseCheckpoint.metadata ?? {}), sha256: written.sha256, bytes: written.bytes },
    });
    try {
      const committed = mutation.append({ type: 'checkpoint/created', payload: { checkpoint, reason: reason || '' } });
      return { checkpoint, snapshot, file: written.file, storageRef: written.storageRef, sha256: written.sha256, bytes: written.bytes, event: committed.event };
    } catch (error) {
      const wrapped = new Error(`CHECKPOINT_EVENT_FAILED:${error?.message ?? error}`);
      wrapped.code = 'CHECKPOINT_EVENT_FAILED';
      wrapped.cause = error;
      wrapped.orphanSnapshot = written.storageRef;
      throw wrapped;
    }
  });
}

/** 列出 checkpoints 目录中所有 .json 文件状态；临时文件不识别。 */
export function listCheckpointFiles({ memberDir, sessionId, runId } = {}) {
  const dir = runCheckpointsDir(memberDir, sessionId, runId);
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.json') && name.startsWith('checkpoint-')).sort(); } catch { return []; }
  return names.map((name) => {
    const checkpointId = name.replace(/\.json$/, '');
    return readCheckpointSnapshot({ memberDir, sessionId, runId, checkpointId });
  });
}

/**
 * 从 Event Log 的 checkpoint/created 引用中选出最新有效 Checkpoint。
 * 未被事件引用、临时文件、校验失败/版本不兼容的快照全部列入 diagnostics，绝不采用。
 */
export function loadLatestCheckpoint({ memberDir, sessionId, runId, events = null } = {}) {
  let log = null;
  if (!events) {
    log = inspectRunEventLog({ memberDir, sessionId, runId });
    if (!log.ok) {
      return { ok: false, code: log.code, log, diagnostics: [], checkpoint: null, snapshot: null };
    }
    events = log.events;
  }
  const referenced = new Map();
  for (const event of events) {
    if (event.type !== 'checkpoint/created') continue;
    const cpRaw = event.payload?.checkpoint;
    if (!cpRaw?.checkpointId) continue;
    try { referenced.set(cpRaw.checkpointId, { checkpoint: validateCheckpoint(cpRaw), eventSequence: event.sequence }); } catch { /* 诊断由恢复处理 */ }
  }
  const diagnostics = [];
  const valid = [];
  for (const [checkpointId, ref] of referenced.entries()) {
    const report = readCheckpointSnapshot({ memberDir, sessionId, runId, checkpointId });
    if (!report.ok) {
      diagnostics.push({ checkpointId, code: report.code, detail: report.error ?? report.detail ?? '', referencedByEventSequence: ref.eventSequence });
      continue;
    }
    const envelopeEventSequence = report.envelope.eventSequence;
    const snapshotEventSequence = report.snapshot.eventSequence;
    if (envelopeEventSequence !== ref.checkpoint.eventSequence || snapshotEventSequence !== ref.checkpoint.eventSequence) {
      diagnostics.push({ checkpointId, code: 'CHECKPOINT_EVENT_SEQUENCE_MISMATCH', detail: `envelope=${envelopeEventSequence} snapshot=${snapshotEventSequence} event=${ref.checkpoint.eventSequence}`, referencedByEventSequence: ref.eventSequence });
      continue;
    }
    valid.push({ checkpoint: ref.checkpoint, snapshot: report.snapshot, envelope: report.envelope, file: report.file, storageRef: ref.checkpoint.storageRef, referencedByEventSequence: ref.eventSequence });
  }
  let files = [];
  try { files = fs.readdirSync(runCheckpointsDir(memberDir, sessionId, runId)).filter((name) => name.endsWith('.json') && name.startsWith('checkpoint-')); } catch { files = []; }
  const orphans = files.map((name) => name.replace(/\.json$/, '')).filter((id) => !referenced.has(id));
  for (const id of orphans) diagnostics.push({ checkpointId: id, code: 'CHECKPOINT_ORPHAN', detail: '未被 checkpoint/created 事件引用（可能是事件写入前崩溃的孤立快照）' });
  if (valid.length === 0) {
    return { ok: false, code: diagnostics[0]?.code ?? 'CHECKPOINT_NONE', checkpoint: null, snapshot: null, diagnostics, orphanCheckpoints: orphans, referencedCount: referenced.size };
  }
  valid.sort((a, b) => a.checkpoint.eventSequence - b.checkpoint.eventSequence || a.referencedByEventSequence - b.referencedByEventSequence);
  const latest = valid[valid.length - 1];
  return { ok: true, code: 'OK', ...latest, diagnostics, orphanCheckpoints: orphans, referencedCount: referenced.size };
}
