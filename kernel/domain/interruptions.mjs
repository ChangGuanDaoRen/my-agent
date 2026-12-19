// Phase 5 领域合同：Interruption / Approval / ResumeRequest / ChildRunRequest / ChildResult。
// 纯函数、只依赖 Node 内置与领域校验；不读写文件、不派发工具、不调用模型。
import { DomainError } from './errors.mjs';
import {
  assertDomainId, assertSessionId, assertMemberId, assertEventId,
  newInterruptionId, newApprovalId, newResumeRequestId, newChildRequestId,
} from './ids.mjs';
import { isPlainJsonObject, isIsoTimestamp } from './entities.mjs';

export const PHASE5_DOMAIN_SCHEMA_VERSION = 1;

export const INTERRUPTION_STATUSES = Object.freeze(['pending', 'resolved', 'cancelled']);
export const INTERRUPTION_KINDS = Object.freeze(['user_input', 'approval', 'external_action', 'child_run', 'outcome_reconciliation']);
export const INTERRUPTION_TRANSITIONS = Object.freeze({
  pending: Object.freeze(['resolved', 'cancelled']),
  resolved: Object.freeze([]),
  cancelled: Object.freeze([]),
});
export const WAITING_REASON_BY_INTERRUPTION = Object.freeze({
  user_input: 'user_input',
  approval: 'approval',
  external_action: 'external_action',
  child_run: 'child_run',
  outcome_reconciliation: 'outcome_reconciliation',
});

export const APPROVAL_STATUSES = Object.freeze(['pending', 'approved', 'denied', 'cancelled', 'invalidated']);
export const APPROVAL_TRANSITIONS = Object.freeze({
  pending: Object.freeze(['approved', 'denied', 'cancelled', 'invalidated']),
  approved: Object.freeze(['cancelled', 'invalidated']),
  denied: Object.freeze([]),
  cancelled: Object.freeze([]),
  invalidated: Object.freeze([]),
});
export const APPROVAL_DECISIONS = Object.freeze(['approved', 'denied', 'cancelled', 'invalidated']);

export const RESUME_REQUEST_STATUSES = Object.freeze(['pending', 'applied', 'rejected']);
export const RESUME_TRANSITIONS = Object.freeze({
  pending: Object.freeze(['applied', 'rejected']),
  applied: Object.freeze([]),
  rejected: Object.freeze([]),
});

export const CHILD_REQUEST_STATUSES = Object.freeze(['requested', 'scheduled', 'completed', 'failed', 'cancelled']);
export const CHILD_RESULT_STATUSES = Object.freeze(['completed', 'failed', 'cancelled', 'waiting', 'outcome_unknown']);

function fail(code, message, details) { throw new DomainError(code, message, details); }
function isPlain(value) { return isPlainJsonObject(value); }
function cloneJson(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
function required(raw, field, entity) {
  if (!Object.prototype.hasOwnProperty.call(raw, field) || raw[field] === undefined || raw[field] === null || raw[field] === '') {
    fail('DOMAIN_REQUIRED_FIELD', `${entity}.${field} 必填`, { entity, field });
  }
  return raw[field];
}
function str(value, entity, field, { max = 2000, nonEmpty = false, required: isReq = false } = {}) {
  if (value === undefined || value === null) {
    if (isReq) fail('DOMAIN_REQUIRED_FIELD', `${entity}.${field} 必填`, { entity, field });
    return null;
  }
  if (typeof value !== 'string') fail('DOMAIN_FIELD_TYPE', `${entity}.${field} 必须是字符串`, { entity, field });
  if (nonEmpty && value.trim() === '') fail('DOMAIN_FIELD_VALUE', `${entity}.${field} 不能为空`, { entity, field });
  if (value.length > max) fail('DOMAIN_FIELD_VALUE', `${entity}.${field} 超过长度上限 ${max}`, { entity, field });
  return value;
}
function ts(value, entity, field, { required: isReq = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (isReq) fail('DOMAIN_REQUIRED_FIELD', `${entity}.${field} 必填`, { entity, field });
    return null;
  }
  if (!isIsoTimestamp(value)) fail('DOMAIN_INVALID_TIMESTAMP', `${entity}.${field} 不是 ISO 时间：${String(value).slice(0, 80)}`, { entity, field });
  return value;
}
function jsonObj(value, entity, field, { fallback = null } = {}) {
  if (value === undefined || value === null) return fallback;
  if (!isPlain(value)) fail('DOMAIN_FIELD_TYPE', `${entity}.${field} 必须是普通对象`, { entity, field });
  return cloneJson(value);
}
function jsonValue(value, entity, field, { fallback = null } = {}) {
  if (value === undefined) return fallback;
  const text = JSON.stringify(value);
  if (text === undefined) fail('DOMAIN_JSON_UNSERIALIZABLE', `${entity}.${field} 不可 JSON 序列化`, { entity, field });
  return JSON.parse(text);
}
function oneOf(value, allowed, entity, field) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    fail('DOMAIN_FIELD_VALUE', `${entity}.${field} 不合法：${String(value)}`, { entity, field, value });
  }
  return value;
}
function schema(raw) {
  const value = raw.schemaVersion === undefined ? PHASE5_DOMAIN_SCHEMA_VERSION : raw.schemaVersion;
  if (value !== PHASE5_DOMAIN_SCHEMA_VERSION) fail('DOMAIN_UNSUPPORTED_SCHEMA_VERSION', `不支持的 schemaVersion：${String(value)}`, { schemaVersion: value });
  return value;
}
function copyExtras(out, raw, known, entity) {
  for (const [key, value] of Object.entries(raw)) {
    if (known.has(key) || value === undefined) continue;
    if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
      fail('DOMAIN_JSON_UNSERIALIZABLE', `${entity}.${key} 不可 JSON 序列化`, { entity, field: key });
    }
    const text = JSON.stringify(value);
    if (text === undefined) fail('DOMAIN_JSON_UNSERIALIZABLE', `${entity}.${key} 不可 JSON 序列化`, { entity, field: key });
    out[key] = JSON.parse(text);
  }
  return out;
}

// ---------------- Interruption ----------------

const INTERRUPTION_KEYS = new Set([
  'interruptionId', 'runId', 'stepId', 'kind', 'status', 'reason', 'requestedBy',
  'createdAt', 'resolvedAt', 'expiresAt', 'payload', 'resolution', 'schemaVersion',
]);

function normalizeInterruption(raw) {
  if (!isPlain(raw)) fail('DOMAIN_ENTITY_INVALID', 'Interruption 必须是普通对象', { entity: 'Interruption' });
  const status = oneOf(required(raw, 'status', 'Interruption'), INTERRUPTION_STATUSES, 'Interruption', 'status');
  const stepId = raw.stepId === undefined || raw.stepId === null ? null : assertDomainId('step', raw.stepId);
  const created = ts(required(raw, 'createdAt', 'Interruption'), 'Interruption', 'createdAt', { required: true });
  const resolvedAt = ts(raw.resolvedAt, 'Interruption', 'resolvedAt');
  const expiresAt = ts(raw.expiresAt, 'Interruption', 'expiresAt');
  const resolution = jsonObj(raw.resolution, 'Interruption', 'resolution');
  if (status === 'pending') {
    if (resolvedAt !== null) fail('DOMAIN_FIELD_VALUE', 'pending Interruption 不能有 resolvedAt', { entity: 'Interruption', field: 'resolvedAt' });
    if (resolution !== null) fail('DOMAIN_FIELD_VALUE', 'pending Interruption 不能有 resolution', { entity: 'Interruption', field: 'resolution' });
  } else {
    if (resolvedAt === null) fail('DOMAIN_REQUIRED_FIELD', `${status} Interruption 必须提供 resolvedAt`, { entity: 'Interruption', field: 'resolvedAt' });
    if (status === 'resolved' && resolution === null) fail('DOMAIN_REQUIRED_FIELD', 'resolved Interruption 必须提供 resolution', { entity: 'Interruption', field: 'resolution' });
  }
  const out = {
    interruptionId: assertDomainId('interruption', required(raw, 'interruptionId', 'Interruption')),
    runId: assertDomainId('run', required(raw, 'runId', 'Interruption')),
    stepId,
    kind: oneOf(required(raw, 'kind', 'Interruption'), INTERRUPTION_KINDS, 'Interruption', 'kind'),
    status,
    reason: str(required(raw, 'reason', 'Interruption'), 'Interruption', 'reason', { max: 4000, nonEmpty: true }),
    requestedBy: str(raw.requestedBy ?? 'runtime', 'Interruption', 'requestedBy', { max: 200, nonEmpty: true }),
    createdAt: created,
    resolvedAt,
    expiresAt,
    payload: jsonObj(raw.payload, 'Interruption', 'payload', { fallback: {} }),
    resolution,
    schemaVersion: schema(raw),
  };
  return copyExtras(out, raw, INTERRUPTION_KEYS, 'Interruption');
}

export function createInterruption(input = {}, options = {}) {
  if (!isPlain(input)) fail('DOMAIN_ENTITY_INVALID', 'Interruption 必须是普通对象', { entity: 'Interruption' });
  const now = options.now ?? new Date().toISOString();
  const out = {
    ...input,
    interruptionId: input.interruptionId ?? (typeof options.id === 'function' ? options.id('interruption') : newInterruptionId()),
    status: input.status ?? 'pending',
    requestedBy: input.requestedBy ?? 'runtime',
    payload: input.payload ?? {},
    resolution: input.resolution ?? null,
    resolvedAt: input.resolvedAt ?? null,
    expiresAt: input.expiresAt ?? null,
    schemaVersion: input.schemaVersion ?? PHASE5_DOMAIN_SCHEMA_VERSION,
    createdAt: input.createdAt ?? now,
  };
  if (out.status === 'pending') { out.resolvedAt = null; out.resolution = null; }
  return validateInterruption(out);
}
export function validateInterruption(raw) { return normalizeInterruption(raw); }

export function canTransitionInterruption(from, to) {
  const source = typeof from === 'string' ? from : from?.status;
  return Boolean(INTERRUPTION_TRANSITIONS[source]?.includes(to));
}
export function transitionInterruption(entity, to, options = {}) {
  const current = validateInterruption(entity);
  if (!INTERRUPTION_STATUSES.includes(to)) fail('DOMAIN_INVALID_STATE', `Interruption 状态未知：${String(to)}`, { entity: 'Interruption', to });
  const allowed = INTERRUPTION_TRANSITIONS[current.status] ?? [];
  if (!allowed.includes(to)) fail('INTERRUPTION_ILLEGAL_TRANSITION', `Interruption 不能从 ${current.status} 转为 ${to}`, { from: current.status, to });
  const at = options.at ?? new Date().toISOString();
  if (!isIsoTimestamp(at)) fail('DOMAIN_INVALID_TIMESTAMP', 'transition at 不是 ISO 时间', { at });
  if (to === 'resolved') {
    const resolution = jsonObj(options.resolution, 'Interruption', 'resolution', { fallback: null });
    if (resolution === null) fail('DOMAIN_REQUIRED_FIELD', 'resolved 必须提供 resolution', { entity: 'Interruption', field: 'resolution' });
    return validateInterruption({ ...current, status: to, resolvedAt: at, resolution });
  }
  const resolution = options.resolution === undefined ? { cancelled: true, reason: String(options.reason ?? 'cancelled') } : options.resolution;
  return validateInterruption({ ...current, status: to, resolvedAt: at, resolution: jsonObj(resolution, 'Interruption', 'resolution', { fallback: {} }) });
}

export function waitingReasonForInterruption(kind) {
  const mapped = WAITING_REASON_BY_INTERRUPTION[kind];
  if (!mapped) fail('DOMAIN_FIELD_VALUE', `未知 Interruption kind：${String(kind)}`, { kind });
  return mapped;
}

// ---------------- Approval ----------------

const APPROVAL_KEYS = new Set([
  'approvalId', 'runId', 'stepId', 'actionId', 'requestedBy', 'permissionSnapshot',
  'policyVersion', 'actionFingerprint', 'status', 'decision', 'decidedBy', 'createdAt',
  'decidedAt', 'reason', 'note', 'schemaVersion',
]);

function normalizeApproval(raw) {
  if (!isPlain(raw)) fail('DOMAIN_ENTITY_INVALID', 'Approval 必须是普通对象', { entity: 'Approval' });
  const status = oneOf(required(raw, 'status', 'Approval'), APPROVAL_STATUSES, 'Approval', 'status');
  const decision = raw.decision === undefined || raw.decision === null || raw.decision === '' ? null : oneOf(raw.decision, APPROVAL_DECISIONS, 'Approval', 'decision');
  const decidedAt = ts(raw.decidedAt, 'Approval', 'decidedAt');
  if (status === 'pending') {
    if (decision !== null) fail('DOMAIN_FIELD_VALUE', 'pending Approval 不能有 decision', { entity: 'Approval', field: 'decision' });
    if (decidedAt !== null) fail('DOMAIN_FIELD_VALUE', 'pending Approval 不能有 decidedAt', { entity: 'Approval', field: 'decidedAt' });
  } else {
    if (decision !== status) fail('DOMAIN_FIELD_VALUE', 'Approval.decision 必须与终态一致', { entity: 'Approval', field: 'decision', status, decision });
    if (decidedAt === null) fail('DOMAIN_REQUIRED_FIELD', `${status} Approval 必须提供 decidedAt`, { entity: 'Approval', field: 'decidedAt' });
  }
  const out = {
    approvalId: assertDomainId('approval', required(raw, 'approvalId', 'Approval')),
    runId: assertDomainId('run', required(raw, 'runId', 'Approval')),
    stepId: assertDomainId('step', required(raw, 'stepId', 'Approval')),
    actionId: assertDomainId('action', required(raw, 'actionId', 'Approval')),
    requestedBy: str(raw.requestedBy ?? 'runtime', 'Approval', 'requestedBy', { max: 200, nonEmpty: true }),
    permissionSnapshot: jsonObj(required(raw, 'permissionSnapshot', 'Approval'), 'Approval', 'permissionSnapshot'),
    policyVersion: str(required(raw, 'policyVersion', 'Approval'), 'Approval', 'policyVersion', { max: 200, nonEmpty: true }),
    actionFingerprint: (() => {
      const fp = str(required(raw, 'actionFingerprint', 'Approval'), 'Approval', 'actionFingerprint', { max: 128, nonEmpty: true });
      if (!/^[0-9a-f]{64}$/i.test(fp)) fail('DOMAIN_FIELD_VALUE', 'Approval.actionFingerprint 必须是 64 位十六进制 sha256', { entity: 'Approval', field: 'actionFingerprint' });
      return fp.toLowerCase();
    })(),
    status,
    decision,
    decidedBy: str(raw.decidedBy, 'Approval', 'decidedBy', { max: 200 }),
    createdAt: ts(required(raw, 'createdAt', 'Approval'), 'Approval', 'createdAt', { required: true }),
    decidedAt,
    reason: str(raw.reason, 'Approval', 'reason', { max: 4000 }),
    note: str(raw.note, 'Approval', 'note', { max: 4000 }),
    schemaVersion: schema(raw),
  };
  return copyExtras(out, raw, APPROVAL_KEYS, 'Approval');
}

export function createApproval(input = {}, options = {}) {
  if (!isPlain(input)) fail('DOMAIN_ENTITY_INVALID', 'Approval 必须是普通对象', { entity: 'Approval' });
  const now = options.now ?? new Date().toISOString();
  const out = {
    ...input,
    approvalId: input.approvalId ?? (typeof options.id === 'function' ? options.id('approval') : newApprovalId()),
    status: input.status ?? 'pending',
    requestedBy: input.requestedBy ?? 'runtime',
    decision: input.decision ?? null,
    decidedBy: input.decidedBy ?? null,
    decidedAt: input.decidedAt ?? null,
    schemaVersion: input.schemaVersion ?? PHASE5_DOMAIN_SCHEMA_VERSION,
    createdAt: input.createdAt ?? now,
  };
  if (out.status === 'pending') { out.decision = null; out.decidedBy = null; out.decidedAt = null; }
  return validateApproval(out);
}
export function validateApproval(raw) { return normalizeApproval(raw); }

export function canTransitionApproval(from, to) {
  const source = typeof from === 'string' ? from : from?.status;
  return Boolean(APPROVAL_TRANSITIONS[source]?.includes(to));
}
export function transitionApproval(entity, to, options = {}) {
  const current = validateApproval(entity);
  if (!APPROVAL_STATUSES.includes(to)) fail('DOMAIN_INVALID_STATE', `Approval 状态未知：${String(to)}`, { entity: 'Approval', to });
  if (current.status === to && options.idempotent === true) return current;
  const allowed = APPROVAL_TRANSITIONS[current.status] ?? [];
  if (!allowed.includes(to)) fail('APPROVAL_ILLEGAL_TRANSITION', `Approval 不能从 ${current.status} 转为 ${to}`, { from: current.status, to });
  const at = options.at ?? new Date().toISOString();
  if (!isIsoTimestamp(at)) fail('DOMAIN_INVALID_TIMESTAMP', 'transition at 不是 ISO 时间', { at });
  const decidedBy = str(options.decidedBy ?? (to === 'invalidated' || to === 'cancelled' ? 'system' : null), 'Approval', 'decidedBy', { max: 200, nonEmpty: true });
  if (['approved', 'denied'].includes(to) && !decidedBy) fail('DOMAIN_REQUIRED_FIELD', `${to} Approval 必须提供 decidedBy`, { entity: 'Approval', field: 'decidedBy' });
  const next = {
    ...current, status: to, decision: to, decidedBy, decidedAt: at,
    ...(options.reason !== undefined ? { reason: str(options.reason, 'Approval', 'reason', { max: 4000 }) } : {}),
    ...(options.note !== undefined ? { note: str(options.note, 'Approval', 'note', { max: 4000 }) } : {}),
  };
  return validateApproval(next);
}

// ---------------- Resume Request ----------------

const RESUME_KEYS = new Set([
  'resumeRequestId', 'runId', 'interruptionId', 'source', 'resolution', 'idempotencyKey',
  'createdAt', 'status', 'requestedBy', 'appliedAt', 'rejectedAt', 'error', 'schemaVersion',
]);

function normalizeResumeRequest(raw) {
  if (!isPlain(raw)) fail('DOMAIN_ENTITY_INVALID', 'ResumeRequest 必须是普通对象', { entity: 'ResumeRequest' });
  const status = oneOf(raw.status ?? 'pending', RESUME_REQUEST_STATUSES, 'ResumeRequest', 'status');
  const appliedAt = ts(raw.appliedAt, 'ResumeRequest', 'appliedAt');
  const rejectedAt = ts(raw.rejectedAt, 'ResumeRequest', 'rejectedAt');
  if (status === 'applied' && appliedAt === null) fail('DOMAIN_REQUIRED_FIELD', 'applied ResumeRequest 必须提供 appliedAt', { entity: 'ResumeRequest', field: 'appliedAt' });
  if (status === 'rejected' && rejectedAt === null) fail('DOMAIN_REQUIRED_FIELD', 'rejected ResumeRequest 必须提供 rejectedAt', { entity: 'ResumeRequest', field: 'rejectedAt' });
  const out = {
    resumeRequestId: assertDomainId('resume', required(raw, 'resumeRequestId', 'ResumeRequest')),
    runId: assertDomainId('run', required(raw, 'runId', 'ResumeRequest')),
    interruptionId: assertDomainId('interruption', required(raw, 'interruptionId', 'ResumeRequest')),
    source: str(required(raw, 'source', 'ResumeRequest'), 'ResumeRequest', 'source', { max: 200, nonEmpty: true }),
    resolution: jsonObj(required(raw, 'resolution', 'ResumeRequest'), 'ResumeRequest', 'resolution'),
    idempotencyKey: str(required(raw, 'idempotencyKey', 'ResumeRequest'), 'ResumeRequest', 'idempotencyKey', { max: 200, nonEmpty: true }),
    createdAt: ts(required(raw, 'createdAt', 'ResumeRequest'), 'ResumeRequest', 'createdAt', { required: true }),
    status,
    requestedBy: str(raw.requestedBy ?? 'runtime', 'ResumeRequest', 'requestedBy', { max: 200, nonEmpty: true }),
    appliedAt,
    rejectedAt,
    error: str(raw.error, 'ResumeRequest', 'error', { max: 4000 }),
    schemaVersion: schema(raw),
  };
  return copyExtras(out, raw, RESUME_KEYS, 'ResumeRequest');
}

export function createResumeRequest(input = {}, options = {}) {
  if (!isPlain(input)) fail('DOMAIN_ENTITY_INVALID', 'ResumeRequest 必须是普通对象', { entity: 'ResumeRequest' });
  const now = options.now ?? new Date().toISOString();
  const out = {
    ...input,
    resumeRequestId: input.resumeRequestId ?? (typeof options.id === 'function' ? options.id('resume') : newResumeRequestId()),
    status: input.status ?? 'pending',
    requestedBy: input.requestedBy ?? 'runtime',
    schemaVersion: input.schemaVersion ?? PHASE5_DOMAIN_SCHEMA_VERSION,
    createdAt: input.createdAt ?? now,
  };
  return validateResumeRequest(out);
}
export function validateResumeRequest(raw) { return normalizeResumeRequest(raw); }

export function transitionResumeRequest(entity, to, options = {}) {
  const current = validateResumeRequest(entity);
  if (!RESUME_REQUEST_STATUSES.includes(to)) fail('DOMAIN_INVALID_STATE', `ResumeRequest 状态未知：${String(to)}`, { entity: 'ResumeRequest', to });
  if (current.status === to && options.idempotent === true) return current;
  const allowed = RESUME_TRANSITIONS[current.status] ?? [];
  if (!allowed.includes(to)) fail('RESUME_ILLEGAL_TRANSITION', `ResumeRequest 不能从 ${current.status} 转为 ${to}`, { from: current.status, to });
  const at = options.at ?? new Date().toISOString();
  if (!isIsoTimestamp(at)) fail('DOMAIN_INVALID_TIMESTAMP', 'transition at 不是 ISO 时间', { at });
  if (to === 'applied') return validateResumeRequest({ ...current, status: to, appliedAt: at });
  return validateResumeRequest({ ...current, status: to, rejectedAt: at, error: str(options.error ?? 'resume rejected', 'ResumeRequest', 'error', { max: 4000, nonEmpty: true }) });
}

// ---------------- ChildRunRequest / ChildResult ----------------

const CHILD_REQUEST_KEYS = new Set([
  'requestId', 'parentRunId', 'parentStepId', 'objective', 'input', 'contextRefs',
  'expectedOutput', 'allowedCapabilities', 'createdAt', 'schemaVersion',
  'parentSessionId', 'memberId', 'childSessionId', 'childRunId', 'status', 'updatedAt', 'metadata',
]);

function stringList(value, entity, field) {
  if (!Array.isArray(value)) fail('DOMAIN_FIELD_TYPE', `${entity}.${field} 必须是数组`, { entity, field });
  const out = value.map((item, index) => {
    if (typeof item !== 'string') fail('DOMAIN_FIELD_TYPE', `${entity}.${field}[${index}] 必须是字符串`, { entity, field });
    return item;
  });
  return out;
}
function normalizeChildRunRequest(raw) {
  if (!isPlain(raw)) fail('DOMAIN_ENTITY_INVALID', 'ChildRunRequest 必须是普通对象', { entity: 'ChildRunRequest' });
  const status = oneOf(raw.status ?? 'requested', CHILD_REQUEST_STATUSES, 'ChildRunRequest', 'status');
  const out = {
    requestId: assertDomainId('childreq', required(raw, 'requestId', 'ChildRunRequest')),
    parentRunId: assertDomainId('run', required(raw, 'parentRunId', 'ChildRunRequest')),
    parentStepId: assertDomainId('step', required(raw, 'parentStepId', 'ChildRunRequest')),
    objective: str(required(raw, 'objective', 'ChildRunRequest'), 'ChildRunRequest', 'objective', { max: 8000, nonEmpty: true }),
    input: jsonValue(raw.input === undefined ? {} : raw.input, 'ChildRunRequest', 'input'),
    contextRefs: raw.contextRefs === undefined ? [] : stringList(raw.contextRefs, 'ChildRunRequest', 'contextRefs'),
    expectedOutput: jsonValue(raw.expectedOutput === undefined ? null : raw.expectedOutput, 'ChildRunRequest', 'expectedOutput'),
    allowedCapabilities: raw.allowedCapabilities === undefined ? [] : stringList(raw.allowedCapabilities, 'ChildRunRequest', 'allowedCapabilities'),
    createdAt: ts(required(raw, 'createdAt', 'ChildRunRequest'), 'ChildRunRequest', 'createdAt', { required: true }),
    schemaVersion: schema(raw),
    status,
    updatedAt: ts(raw.updatedAt, 'ChildRunRequest', 'updatedAt'),
  };
  if (raw.parentSessionId !== undefined && raw.parentSessionId !== null) out.parentSessionId = assertSessionId(raw.parentSessionId);
  if (raw.memberId !== undefined && raw.memberId !== null) out.memberId = assertMemberId(raw.memberId);
  if (raw.childSessionId !== undefined && raw.childSessionId !== null) out.childSessionId = assertSessionId(raw.childSessionId);
  if (raw.childRunId !== undefined && raw.childRunId !== null) out.childRunId = assertDomainId('run', raw.childRunId);
  if (raw.metadata !== undefined) out.metadata = jsonObj(raw.metadata, 'ChildRunRequest', 'metadata', { fallback: {} });
  return copyExtras(out, raw, CHILD_REQUEST_KEYS, 'ChildRunRequest');
}

export function createChildRunRequest(input = {}, options = {}) {
  if (!isPlain(input)) fail('DOMAIN_ENTITY_INVALID', 'ChildRunRequest 必须是普通对象', { entity: 'ChildRunRequest' });
  const now = options.now ?? new Date().toISOString();
  const out = {
    ...input,
    requestId: input.requestId ?? (typeof options.id === 'function' ? options.id('childreq') : newChildRequestId()),
    status: input.status ?? 'requested',
    schemaVersion: input.schemaVersion ?? PHASE5_DOMAIN_SCHEMA_VERSION,
    createdAt: input.createdAt ?? now,
  };
  return validateChildRunRequest(out);
}
export function validateChildRunRequest(raw) { return normalizeChildRunRequest(raw); }
export function transitionChildRunRequest(entity, to, options = {}) {
  const current = validateChildRunRequest(entity);
  if (!CHILD_REQUEST_STATUSES.includes(to)) fail('DOMAIN_INVALID_STATE', `ChildRunRequest 状态未知：${String(to)}`, { entity: 'ChildRunRequest', to });
  if (current.status !== to) {
    const allowed = { requested: ['scheduled', 'cancelled', 'failed'], scheduled: ['completed', 'failed', 'cancelled'], completed: [], failed: [], cancelled: [] };
    if (!(allowed[current.status] ?? []).includes(to)) fail('CHILD_REQUEST_ILLEGAL_TRANSITION', `ChildRunRequest 不能从 ${current.status} 转为 ${to}`, { from: current.status, to });
  }
  return validateChildRunRequest({ ...current, status: to, updatedAt: options.at ?? new Date().toISOString() });
}

const CHILD_RESULT_KEYS = new Set([
  'childRunId', 'parentRunId', 'status', 'summary', 'output', 'artifactRefs', 'error',
  'completedAt', 'schemaVersion', 'requestId', 'childRequestId', 'parentStepId',
]);

function normalizeChildResult(raw) {
  if (!isPlain(raw)) fail('DOMAIN_ENTITY_INVALID', 'ChildResult 必须是普通对象', { entity: 'ChildResult' });
  const out = {
    childRunId: assertDomainId('run', required(raw, 'childRunId', 'ChildResult')),
    parentRunId: assertDomainId('run', required(raw, 'parentRunId', 'ChildResult')),
    status: oneOf(required(raw, 'status', 'ChildResult'), CHILD_RESULT_STATUSES, 'ChildResult', 'status'),
    summary: str(raw.summary ?? '', 'ChildResult', 'summary', { max: 8000 }),
    output: jsonValue(raw.output === undefined ? null : raw.output, 'ChildResult', 'output'),
    artifactRefs: raw.artifactRefs === undefined ? [] : stringList(raw.artifactRefs, 'ChildResult', 'artifactRefs'),
    error: raw.error === undefined || raw.error === null ? null : jsonValue(raw.error, 'ChildResult', 'error'),
    completedAt: ts(raw.completedAt, 'ChildResult', 'completedAt', { required: true }),
    schemaVersion: schema(raw),
  };
  for (const field of ['requestId', 'childRequestId']) {
    if (raw[field] !== undefined && raw[field] !== null && raw[field] !== '') out[field] = assertDomainId('childreq', raw[field]);
  }
  if (raw.parentStepId !== undefined && raw.parentStepId !== null && raw.parentStepId !== '') out.parentStepId = assertDomainId('step', raw.parentStepId);
  return copyExtras(out, raw, CHILD_RESULT_KEYS, 'ChildResult');
}
export function createChildResult(input = {}, options = {}) {
  const now = options.now ?? new Date().toISOString();
  return validateChildResult({ ...input, completedAt: input.completedAt ?? now, schemaVersion: input.schemaVersion ?? PHASE5_DOMAIN_SCHEMA_VERSION });
}
export function validateChildResult(raw) { return normalizeChildResult(raw); }

export function isTerminalInterruptionStatus(status) { return INTERRUPTION_STATUSES.includes(status) && status !== 'pending'; }
export function isTerminalApprovalStatus(status) { return APPROVAL_STATUSES.includes(status) && status !== 'pending' && status !== 'approved'; }
