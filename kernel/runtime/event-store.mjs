// Run Event Store（Phase 3.1）：每个 Run 独立 JSONL 事件日志（唯一事实来源）。
// - 使用 Phase 1 Domain Event 合同与 schemaVersion=1。
// - 严格序号 + eventId 幂等/冲突检测 + 单行追加后 fsync。
// - 区分缺失/中间损坏/不完整尾部；不静默跳过损坏事件，不覆盖损坏文件。
// - 写入串行化使用现有文件锁（withFileLock），与 Host 其他写者并发安全。
import fs from 'node:fs';
import path from 'node:path';
import {
  DOMAIN_EVENT_SCHEMA_VERSION, validateDomainEvent, createDomainEvent,
} from '../domain/events.mjs';
import { assertSessionId, assertDomainId, newId, newEventId } from '../domain/ids.mjs';
import { withFileLock } from '../lockfile.mjs';

export const RUN_EVENT_LOG_SCHEMA_VERSION = DOMAIN_EVENT_SCHEMA_VERSION;
export const RUN_EVENT_LOG_FILE = 'events.jsonl';

function assertRunId(runId) {
  assertDomainId('run', runId);
  return runId;
}

export function runDir(memberDir, sessionId, runId) {
  assertSessionId(sessionId);
  assertRunId(runId);
  return path.join(memberDir, 'runs', sessionId, runId);
}
export function runEventLogFile(memberDir, sessionId, runId) {
  return path.join(runDir(memberDir, sessionId, runId), RUN_EVENT_LOG_FILE);
}
export function eventsLockFile(memberDir, sessionId, runId) {
  return path.join(runDir(memberDir, sessionId, runId), `${RUN_EVENT_LOG_FILE}.lock`);
}

/** 纯结构校验报告：不抛错，给恢复/诊断分类用。 */
export function inspectRunEventLog({ memberDir, sessionId, runId, file: explicitFile = null } = {}) {
  const file = explicitFile ?? runEventLogFile(memberDir, sessionId, runId);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: true, exists: false, file, events: [], lastSequence: 0, lastEventId: null, tailCorrupt: false, tailPartial: false };
    }
    return { ok: false, exists: true, code: 'EVENT_LOG_READ_ERROR', error: String(error?.message ?? error), file, events: [] };
  }
  if (text.length === 0) {
    return { ok: true, exists: true, file, events: [], lastSequence: 0, lastEventId: null, tailCorrupt: false, tailPartial: false, empty: true };
  }
  const rawLines = text.split('\n');
  const endsWithNewline = text.endsWith('\n');
  const lineEntries = [];
  let byteOffset = 0;
  for (let index = 0; index < rawLines.length; index += 1) {
    const raw = rawLines[index];
    const isLast = index === rawLines.length - 1;
    const lineBytes = Buffer.byteLength(raw, 'utf8') + (isLast ? 0 : 1);
    if (!(isLast && raw === '')) lineEntries.push({ line: index + 1, raw, start: byteOffset, end: byteOffset + Buffer.byteLength(raw, 'utf8'), isLast, hasNewline: !isLast || endsWithNewline });
    byteOffset += lineBytes;
  }
  // 末尾空行（正常以换行结尾）不算事件。
  if (!endsWithNewline && lineEntries.length === 0) {
    return { ok: false, exists: true, code: 'EVENT_LOG_CORRUPT_TAIL', file, events: [], tailCorrupt: true, tailPartial: true, droppedBytes: Buffer.byteLength(text, 'utf8'), detail: '文件没有完整事件行' };
  }
  if (!endsWithNewline && lineEntries.length > 0) lineEntries[lineEntries.length - 1].hasNewline = false;
  const events = [];
  const seenIds = new Set();
  let expectedSequence = 1;
  for (let i = 0; i < lineEntries.length; i += 1) {
    const entry = lineEntries[i];
    const isLastEntry = i === lineEntries.length - 1;
    const incompletePhysicalLine = isLastEntry && !endsWithNewline;
    if (incompletePhysicalLine) {
      // 尾部没有换行：无论 JSON 是否可解析，都按未提交尾部处理，由显式 recovery 修复并备份。
      return {
        ok: false, exists: true, code: 'EVENT_LOG_CORRUPT_TAIL', file, events,
        lastSequence: events.length ? events[events.length - 1].sequence : 0,
        lastEventId: events.length ? events[events.length - 1].eventId : null,
        tailCorrupt: true, tailPartial: true, line: entry.line,
        droppedBytes: Buffer.byteLength(text, 'utf8') - entry.start,
        detail: '末尾事件行没有换行终止符（进程可能在写入中途退出）',
      };
    }
    let parsed;
    try {
      parsed = JSON.parse(entry.raw);
    } catch (error) {
      if (isLastEntry) {
        return {
          ok: false, exists: true, code: 'EVENT_LOG_CORRUPT_TAIL', file, events,
          lastSequence: events.length ? events[events.length - 1].sequence : 0,
          lastEventId: events.length ? events[events.length - 1].eventId : null,
          tailCorrupt: true, line: entry.line,
          droppedBytes: Buffer.byteLength(text, 'utf8') - entry.start,
          detail: `末尾事件行 JSON 损坏：${error?.message ?? error}`,
        };
      }
      return {
        ok: false, exists: true, code: 'EVENT_LOG_CORRUPT', file, events,
        corruptLine: entry.line, middleCorrupt: true,
        detail: `事件日志中间第 ${entry.line} 行 JSON 损坏：${error?.message ?? error}`,
      };
    }
    let event;
    try {
      event = validateDomainEvent(parsed);
    } catch (error) {
      const code = error?.code ?? 'EVENT_LOG_INVALID';
      const out = { ok: false, exists: true, code, error: String(error?.message ?? error), file, events };
      if (isLastEntry && (code === 'DOMAIN_EVENT_UNSUPPORTED_SCHEMA_VERSION' || code === 'DOMAIN_REQUIRED_FIELD')) out.tailCorrupt = false;
      else if (!isLastEntry) out.middleCorrupt = true;
      out.line = entry.line;
      return out;
    }
    if (event.sequence !== expectedSequence) {
      return {
        ok: false, exists: true, code: event.sequence < expectedSequence ? 'EVENT_SEQUENCE_DUPLICATE' : 'EVENT_SEQUENCE_GAP',
        file, events, line: entry.line, corruptLine: entry.line, middleCorrupt: !isLastEntry,
        detail: `事件序号不连续：期望 ${expectedSequence}，实际 ${event.sequence}`,
      };
    }
    if (seenIds.has(event.eventId)) {
      return { ok: false, exists: true, code: 'EVENT_ID_DUPLICATE', file, events, line: entry.line, corruptLine: entry.line, detail: `重复 eventId：${event.eventId}` };
    }
    seenIds.add(event.eventId);
    events.push(event);
    expectedSequence += 1;
  }
  return {
    ok: true, exists: true, file, events,
    lastSequence: events.length ? events[events.length - 1].sequence : 0,
    lastEventId: events.length ? events[events.length - 1].eventId : null,
    tailCorrupt: false, tailPartial: false,
  };
}

/** 严格读取：除不存在外，任何损坏/版本不兼容都抛出明确错误。 */
export function readRunEventLog({ memberDir, sessionId, runId, allowMissing = true } = {}) {
  const report = inspectRunEventLog({ memberDir, sessionId, runId });
  if (!report.ok) {
    const error = new Error(`${report.code}:${report.detail ?? report.error ?? report.file}`);
    error.code = report.code;
    error.report = report;
    throw error;
  }
  if (!report.exists && !allowMissing) {
    const error = new Error(`EVENT_LOG_MISSING:${runId}`);
    error.code = 'EVENT_LOG_MISSING';
    throw error;
  }
  return report.events;
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalJson(value[key]);
    }
    return out;
  }
  return value;
}
export function sameCanonicalJson(a, b) { return JSON.stringify(canonicalJson(a)) === JSON.stringify(canonicalJson(b)); }
const canonical = canonicalJson;
const sameJson = sameCanonicalJson;

export function appendLineDurable(file, line, io = fs) {
  io.mkdirSync(path.dirname(file), { recursive: true });
  const fd = io.openSync(file, 'a');
  try {
    const buffer = Buffer.from(line, 'utf8');
    let offset = 0;
    while (offset < buffer.length) {
      const written = io.writeSync(fd, buffer, offset, buffer.length - offset);
      if (!Number.isInteger(written) || written <= 0) throw new Error('write returned 0 bytes');
      offset += written;
    }
    io.fsyncSync(fd);
  } finally {
    try { io.closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * 追加一条 Run 领域事件（异步，文件锁内完成读取校验 + 追加 + fsync）。
 * event 可省略 eventId/sequence/memberId/sessionId/runId/schemaVersion/occurredAt，由存储补齐。
 * 相同 eventId 且内容一致 → 幂等返回已有事件；内容冲突 → EVENT_ID_CONFLICT。
 */
export async function appendRunEvent({
  memberDir, memberId = null, sessionId, runId, event = {}, io = fs,
  lockTimeoutMs = 5000, staleMs = 20000, lock = true,
} = {}) {
  assertSessionId(sessionId);
  assertRunId(runId);
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    const error = new Error('RUN_EVENT_INVALID:event 必须是普通对象');
    error.code = 'RUN_EVENT_INVALID';
    throw error;
  }
  const file = runEventLogFile(memberDir, sessionId, runId);
  const lockFile = eventsLockFile(memberDir, sessionId, runId);
  const run = async () => {
    let existing = [];
    const report = inspectRunEventLog({ memberDir, sessionId, runId });
    if (!report.ok) {
      const error = new Error(`${report.code}:${report.detail ?? report.error ?? file}`);
      error.code = report.code;
      error.report = report;
      throw error;
    }
    existing = report.events;
    const last = existing.length ? existing[existing.length - 1] : null;
    const base = {
      ...event,
      schemaVersion: event.schemaVersion ?? RUN_EVENT_LOG_SCHEMA_VERSION,
      memberId: event.memberId ?? memberId,
      sessionId: event.sessionId ?? sessionId,
      runId: event.runId ?? runId,
    };
    if (!base.memberId) {
      const error = new Error('RUN_EVENT_MEMBER_REQUIRED:memberId 必填');
      error.code = 'RUN_EVENT_MEMBER_REQUIRED';
      throw error;
    }
    if (base.runId !== runId) {
      const error = new Error(`RUN_EVENT_RUN_MISMATCH:${base.runId} != ${runId}`);
      error.code = 'RUN_EVENT_RUN_MISMATCH';
      throw error;
    }
    if (base.sessionId !== sessionId) {
      const error = new Error(`RUN_EVENT_SESSION_MISMATCH:${base.sessionId} != ${sessionId}`);
      error.code = 'RUN_EVENT_SESSION_MISMATCH';
      throw error;
    }
    if (base.schemaVersion !== RUN_EVENT_LOG_SCHEMA_VERSION) {
      const error = new Error(`DOMAIN_EVENT_UNSUPPORTED_SCHEMA_VERSION:${base.schemaVersion}`);
      error.code = 'DOMAIN_EVENT_UNSUPPORTED_SCHEMA_VERSION';
      throw error;
    }
    const eventId = base.eventId ?? newEventId();
    const prior = existing.find((item) => item.eventId === eventId);
    if (prior) {
      const candidateInput = {
        ...base, eventId,
        sequence: base.sequence ?? prior.sequence,
        occurredAt: base.occurredAt ?? prior.occurredAt,
      };
      let candidate;
      try { candidate = validateDomainEvent(candidateInput); } catch (error) {
        const conflict = new Error(`EVENT_ID_CONFLICT:${eventId} 已存在且新内容非法：${error?.message ?? error}`);
        conflict.code = 'EVENT_ID_CONFLICT';
        conflict.cause = error;
        throw conflict;
      }
      if (!sameJson(candidate, prior)) {
        const conflict = new Error(`EVENT_ID_CONFLICT:${eventId} 已存在但内容不同`);
        conflict.code = 'EVENT_ID_CONFLICT';
        throw conflict;
      }
      return { ok: true, duplicate: true, event: prior, sequence: prior.sequence, file };
    }
    const nextSequence = last ? last.sequence + 1 : 1;
    if (base.sequence !== undefined && base.sequence !== null && base.sequence !== nextSequence) {
      const error = new Error(`EVENT_SEQUENCE_OUT_OF_ORDER:期望 ${nextSequence}，收到 ${base.sequence}`);
      error.code = 'EVENT_SEQUENCE_OUT_OF_ORDER';
      throw error;
    }
    const created = createDomainEvent({
      ...base, eventId, sequence: nextSequence,
      schemaVersion: RUN_EVENT_LOG_SCHEMA_VERSION,
      occurredAt: base.occurredAt ?? new Date().toISOString(),
      payload: base.payload === undefined ? {} : base.payload,
    }, { eventId, now: base.occurredAt ?? new Date().toISOString() });
    const line = `${JSON.stringify(created)}\n`;
    appendLineDurable(file, line, io);
    return { ok: true, duplicate: false, event: created, sequence: created.sequence, file };
  };
  if (!lock) return run();
  return withFileLock(lockFile, run, {
    timeoutMs: lockTimeoutMs, staleMs,
    onLocked: () => Object.assign(new Error(`RUN_EVENT_LOG_LOCKED:${runId}`), { code: 'RUN_EVENT_LOG_LOCKED' }),
  });
}

/** 显式修复不完整尾部：先备份被截断字节，再截到最后一行完整换行处；中间损坏拒绝。 */
export function repairRunEventLogTail({ memberDir, sessionId, runId, backupDir = null } = {}) {
  const file = runEventLogFile(memberDir, sessionId, runId);
  const report = inspectRunEventLog({ memberDir, sessionId, runId });
  if (report.ok) return { repaired: false, report };
  if (report.code !== 'EVENT_LOG_CORRUPT_TAIL') {
    const error = new Error(`${report.code}:${report.detail ?? '不能自动修复事件日志中间损坏'}`);
    error.code = report.code;
    error.report = report;
    throw error;
  }
  const raw = fs.readFileSync(file);
  const text = raw.toString('utf8');
  const lastNewline = text.lastIndexOf('\n');
  const keepBytes = lastNewline >= 0 ? Buffer.byteLength(text.slice(0, lastNewline + 1), 'utf8') : 0;
  const dropped = raw.subarray(keepBytes);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.join(backupDir ?? path.dirname(file), `${path.basename(file)}.corrupt-tail-${stamp}.bak`);
  fs.mkdirSync(path.dirname(backupFile), { recursive: true });
  const backupFd = fs.openSync(backupFile, 'w');
  try {
    if (dropped.length > 0) fs.writeSync(backupFd, dropped, 0, dropped.length);
    fs.fsyncSync(backupFd);
  } finally { fs.closeSync(backupFd); }
  const fd = fs.openSync(file, 'r+');
  try {
    fs.ftruncateSync(fd, keepBytes);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  const keptReport = inspectRunEventLog({ memberDir, sessionId, runId });
  if (!keptReport.ok) {
    const error = new Error(`EVENT_LOG_REPAIR_FAILED:${keptReport.code}`);
    error.code = 'EVENT_LOG_REPAIR_FAILED';
    error.report = keptReport;
    throw error;
  }
  return { repaired: true, backupFile, droppedBytes: dropped.length, report: keptReport, file };
}

/** 列出某成员目录下所有 Run 的事件日志位置（不读取日志内容）。 */
export function listRunLogFiles(memberDir) {
  const base = path.join(memberDir, 'runs');
  let sessions = [];
  try { sessions = fs.readdirSync(base, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); } catch { return []; }
  const out = [];
  for (const sessionId of sessions.sort()) {
    const sessionDir = path.join(base, sessionId);
    let runs = [];
    try { runs = fs.readdirSync(sessionDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); } catch { continue; }
    for (const runId of runs.sort()) {
      const file = path.join(sessionDir, runId, RUN_EVENT_LOG_FILE);
      try { if (fs.statSync(file).isFile()) out.push({ memberDir, sessionId, runId, file }); } catch { /* no log */ }
    }
  }
  return out;
}

/** 事件日志存储句柄（面向 Coordinator/测试的便捷封装）。 */
export function createRunEventStore({ memberDir, memberId, sessionId, runId, io = fs } = {}) {
  assertSessionId(sessionId);
  assertRunId(runId);
  const append = (event = {}) => appendRunEvent({ memberDir, memberId, sessionId, runId, event, io });
  const inspect = () => inspectRunEventLog({ memberDir, sessionId, runId });
  const read = () => readRunEventLog({ memberDir, sessionId, runId });
  const repairTail = () => repairRunEventLogTail({ memberDir, sessionId, runId });
  return {
    memberDir, memberId, sessionId, runId, file: runEventLogFile(memberDir, sessionId, runId),
    append, inspect, read, repairTail,
  };
}

export const RUN_EVENT_STORE_VERSION = RUN_EVENT_LOG_SCHEMA_VERSION;
export const RUN_EVENT_ID_GENERATOR = newId;
