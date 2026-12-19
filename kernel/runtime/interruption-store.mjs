// Phase 5 等待对象文件存储：Interruption / Approval / ResumeRequest / ChildRunRequest 的 Run 目录原子文件。
// 事件日志是 Run 状态与对象事件的权威；这些文件是可恢复的实体记录（先于等待状态写入），读取必须校验。
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from './fs-atomic.mjs';
import { runDir } from './event-store.mjs';
import { assertDomainId, assertSessionId, assertMemberId } from '../domain/ids.mjs';
import {
  validateInterruption, validateApproval, validateResumeRequest, validateChildRunRequest, validateChildResult,
} from '../domain/interruptions.mjs';

export const INTERRUPTION_STORE_VERSION = 1;

export function interruptionsDir(memberDir, sessionId, runId) { return path.join(runDir(memberDir, sessionId, runId), 'interruptions'); }
export function approvalsDir(memberDir, sessionId, runId) { return path.join(runDir(memberDir, sessionId, runId), 'approvals'); }
export function resumesDir(memberDir, sessionId, runId) { return path.join(runDir(memberDir, sessionId, runId), 'resumes'); }
export function childrenDir(memberDir, sessionId, runId) { return path.join(runDir(memberDir, sessionId, runId), 'children'); }
export function interruptionFile(memberDir, sessionId, runId, interruptionId) {
  assertDomainId('interruption', interruptionId);
  return path.join(interruptionsDir(memberDir, sessionId, runId), `${interruptionId}.json`);
}
export function approvalFile(memberDir, sessionId, runId, approvalId) {
  assertDomainId('approval', approvalId);
  return path.join(approvalsDir(memberDir, sessionId, runId), `${approvalId}.json`);
}
export function resumeRequestFile(memberDir, sessionId, runId, resumeRequestId) {
  assertDomainId('resume', resumeRequestId);
  return path.join(resumesDir(memberDir, sessionId, runId), `${resumeRequestId}.json`);
}
export function childRequestFile(memberDir, sessionId, runId, requestId) {
  assertDomainId('childreq', requestId);
  return path.join(childrenDir(memberDir, sessionId, runId), `${requestId}.json`);
}
export function childResultFile(memberDir, sessionId, runId) {
  return path.join(runDir(memberDir, sessionId, runId), 'child-result.json');
}

function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }

export function writeJsonAtomic(file, value, label = 'PHASE5_STORE_WRITE') {
  atomicWriteFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { label });
  return file;
}
export function writeInterruptionFile({ memberDir, sessionId, runId, interruption }) {
  const entity = validateInterruption(interruption);
  if (entity.runId !== runId) throw Object.assign(new Error(`INTERRUPTION_RUN_MISMATCH:${entity.runId}`), { code: 'INTERRUPTION_RUN_MISMATCH' });
  return writeJsonAtomic(interruptionFile(memberDir, sessionId, runId, entity.interruptionId), entity, 'INTERRUPTION_WRITE');
}
export function readInterruptionFile({ memberDir, sessionId, runId, interruptionId, file: explicit = null } = {}) {
  const file = explicit ?? interruptionFile(memberDir, sessionId, runId, interruptionId);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, exists: false, code: 'INTERRUPTION_FILE_MISSING', file };
    return { ok: false, exists: true, code: 'INTERRUPTION_FILE_READ_ERROR', error: String(error?.message ?? error), file };
  }
  let raw;
  try { raw = JSON.parse(text); } catch (error) {
    return { ok: false, exists: true, code: 'INTERRUPTION_FILE_CORRUPT', error: String(error?.message ?? error), file };
  }
  try {
    const interruption = validateInterruption(raw);
    if (interruption.runId !== runId) return { ok: false, exists: true, code: 'INTERRUPTION_FILE_RUN_MISMATCH', file };
    return { ok: true, exists: true, file, interruption };
  } catch (error) {
    return { ok: false, exists: true, code: error?.code ?? 'INTERRUPTION_FILE_INVALID', error: String(error?.message ?? error), file };
  }
}

export function writeApprovalFile({ memberDir, sessionId, runId, approval }) {
  const entity = validateApproval(approval);
  if (entity.runId !== runId) throw Object.assign(new Error(`APPROVAL_RUN_MISMATCH:${entity.runId}`), { code: 'APPROVAL_RUN_MISMATCH' });
  return writeJsonAtomic(approvalFile(memberDir, sessionId, runId, entity.approvalId), entity, 'APPROVAL_WRITE');
}
export function readApprovalFile({ memberDir, sessionId, runId, approvalId, file: explicit = null } = {}) {
  const file = explicit ?? approvalFile(memberDir, sessionId, runId, approvalId);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, exists: false, code: 'APPROVAL_FILE_MISSING', file };
    return { ok: false, exists: true, code: 'APPROVAL_FILE_READ_ERROR', error: String(error?.message ?? error), file };
  }
  let raw;
  try { raw = JSON.parse(text); } catch (error) {
    return { ok: false, exists: true, code: 'APPROVAL_FILE_CORRUPT', error: String(error?.message ?? error), file };
  }
  try {
    const approval = validateApproval(raw);
    if (approval.runId !== runId) return { ok: false, exists: true, code: 'APPROVAL_FILE_RUN_MISMATCH', file };
    return { ok: true, exists: true, file, approval };
  } catch (error) {
    return { ok: false, exists: true, code: error?.code ?? 'APPROVAL_FILE_INVALID', error: String(error?.message ?? error), file };
  }
}

export function writeResumeRequestFile({ memberDir, sessionId, runId, resumeRequest }) {
  const entity = validateResumeRequest(resumeRequest);
  if (entity.runId !== runId) throw Object.assign(new Error(`RESUME_RUN_MISMATCH:${entity.runId}`), { code: 'RESUME_RUN_MISMATCH' });
  return writeJsonAtomic(resumeRequestFile(memberDir, sessionId, runId, entity.resumeRequestId), entity, 'RESUME_REQUEST_WRITE');
}
export function readResumeRequestFile({ memberDir, sessionId, runId, resumeRequestId, file: explicit = null } = {}) {
  const file = explicit ?? resumeRequestFile(memberDir, sessionId, runId, resumeRequestId);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, exists: false, code: 'RESUME_FILE_MISSING', file };
    return { ok: false, exists: true, code: 'RESUME_FILE_READ_ERROR', error: String(error?.message ?? error), file };
  }
  let raw;
  try { raw = JSON.parse(text); } catch (error) {
    return { ok: false, exists: true, code: 'RESUME_FILE_CORRUPT', error: String(error?.message ?? error), file };
  }
  try {
    const resumeRequest = validateResumeRequest(raw);
    if (resumeRequest.runId !== runId) return { ok: false, exists: true, code: 'RESUME_FILE_RUN_MISMATCH', file };
    return { ok: true, exists: true, file, resumeRequest };
  } catch (error) {
    return { ok: false, exists: true, code: error?.code ?? 'RESUME_FILE_INVALID', error: String(error?.message ?? error), file };
  }
}

export function writeChildRequestFile({ memberDir, sessionId, runId, childRequest }) {
  const entity = validateChildRunRequest(childRequest);
  if (entity.parentRunId !== runId) throw Object.assign(new Error(`CHILD_REQUEST_PARENT_MISMATCH:${entity.parentRunId}`), { code: 'CHILD_REQUEST_PARENT_MISMATCH' });
  return writeJsonAtomic(childRequestFile(memberDir, sessionId, runId, entity.requestId), entity, 'CHILD_REQUEST_WRITE');
}
export function readChildRequestFile({ memberDir, sessionId, runId, requestId, file: explicit = null } = {}) {
  const file = explicit ?? childRequestFile(memberDir, sessionId, runId, requestId);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, exists: false, code: 'CHILD_REQUEST_FILE_MISSING', file };
    return { ok: false, exists: true, code: 'CHILD_REQUEST_READ_ERROR', error: String(error?.message ?? error), file };
  }
  let raw;
  try { raw = JSON.parse(text); } catch (error) { return { ok: false, exists: true, code: 'CHILD_REQUEST_CORRUPT', error: String(error?.message ?? error), file }; }
  try {
    const childRequest = validateChildRunRequest(raw);
    if (childRequest.parentRunId !== runId) return { ok: false, exists: true, code: 'CHILD_REQUEST_PARENT_MISMATCH', file };
    return { ok: true, exists: true, file, childRequest };
  } catch (error) { return { ok: false, exists: true, code: error?.code ?? 'CHILD_REQUEST_INVALID', error: String(error?.message ?? error), file }; }
}
export function writeChildResultFile({ memberDir, sessionId, childRunId, result }) {
  const entity = validateChildResult(result);
  if (entity.childRunId !== childRunId) throw Object.assign(new Error(`CHILD_RESULT_RUN_MISMATCH:${entity.childRunId}`), { code: 'CHILD_RESULT_RUN_MISMATCH' });
  return writeJsonAtomic(childResultFile(memberDir, sessionId, childRunId), entity, 'CHILD_RESULT_WRITE');
}
export function readChildResultFile({ memberDir, sessionId, childRunId } = {}) {
  const file = childResultFile(memberDir, sessionId, childRunId);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, exists: false, code: 'CHILD_RESULT_MISSING', file };
    return { ok: false, exists: true, code: 'CHILD_RESULT_READ_ERROR', error: String(error?.message ?? error), file };
  }
  let raw;
  try { raw = JSON.parse(text); } catch (error) { return { ok: false, exists: true, code: 'CHILD_RESULT_CORRUPT', error: String(error?.message ?? error), file }; }
  try {
    const result = validateChildResult(raw);
    if (result.childRunId !== childRunId) return { ok: false, exists: true, code: 'CHILD_RESULT_RUN_MISMATCH', file };
    return { ok: true, exists: true, file, result };
  } catch (error) { return { ok: false, exists: true, code: error?.code ?? 'CHILD_RESULT_INVALID', error: String(error?.message ?? error), file }; }
}

export function listJsonFiles(dir) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort(); } catch { return []; }
  return names.map((name) => path.join(dir, name));
}
export { clone };
