// Phase 1 核心领域对象：纯合同工厂与校验器，不读写存储、不调用模型/MCP/工具/进程。
// 普通对象均保持 JSON 可序列化；未识别的顶层扩展字段与 metadata 键在 create/validate 后保留。
import { DomainError } from './errors.mjs';
import {
  assertSessionId, assertTurnId, assertMemberId, assertDomainId, assertProviderCallId,
  isLegacyGoalObjectId, newId,
} from './ids.mjs';
import {
  RUN_STATES, RUN_KINDS, STEP_STATES, STEP_KINDS, ACTION_STATES, ACTION_KINDS, TASK_STATES,
  OBSERVATION_KINDS, TURN_STATUSES, SESSION_MODES, RESEARCH_STAGES,
  validateRunWaitingReason,
} from './states.mjs';
import { PERMISSION_LEVELS } from '../permissions.mjs';

function stripTopUndefined(input) {
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function generatedId(input, key, type, options = {}) {
  const supplied = input[key] ?? options[key] ?? options.id ?? (typeof options.newId === 'function' ? options.newId(type) : undefined);
  if (supplied !== undefined && supplied !== null) return assertDomainId(type, supplied);
  return newId(type, { generateUuid: options.generateUuid });
}

export const AGENT_ROLES = Object.freeze(['central']);
export const RUN_KIND_VALUES = RUN_KINDS;
export const STEP_KIND_VALUES = STEP_KINDS;
export const ACTION_KIND_VALUES = ACTION_KINDS;
export const OBSERVATION_KIND_VALUES = OBSERVATION_KINDS;

function fail(code, message, details) {
  throw new DomainError(code, message, details);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isPlainJsonObject(value) {
  return isPlainObject(value);
}

/** 深度校验值可由 JSON 无损表达（拒绝函数、BigInt、Date、Map、循环引用、NaN/Infinity）。 */
export function assertJsonSerializable(value, path = '$', seen = new Set()) {
  if (value === null) return true;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return true;
  if (type === 'number') {
    if (!Number.isFinite(value)) fail('DOMAIN_JSON_UNSERIALIZABLE', `${path} 不是有限数字`, { path });
    return true;
  }
  if (type !== 'object') fail('DOMAIN_JSON_UNSERIALIZABLE', `${path} 不是 JSON 值（${type}）`, { path, valueType: type });
  if (seen.has(value)) fail('DOMAIN_JSON_UNSERIALIZABLE', `${path} 存在循环引用`, { path });
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      value.forEach((item, index) => assertJsonSerializable(item, `${path}[${index}]`, seen));
      return true;
    }
    if (!isPlainObject(value)) fail('DOMAIN_JSON_UNSERIALIZABLE', `${path} 不是普通对象`, { path });
    for (const [key, item] of Object.entries(value)) {
      // JS 对象里的 undefined 等价于未提供可选字段；JSON 序列化时会省略，不把它当成非法数据。
      if (item === undefined) continue;
      assertJsonSerializable(item, `${path}.${key}`, seen);
    }
    return true;
  } finally {
    seen.delete(value);
  }
}

function cloneJson(value) {
  assertJsonSerializable(value);
  return JSON.parse(JSON.stringify(value));
}

function assertPlain(value, entity) {
  if (!isPlainObject(value)) fail('DOMAIN_ENTITY_INVALID', `${entity} 必须是普通对象`, { entity });
  assertJsonSerializable(value, entity);
  return value;
}

function required(input, field, entity) {
  if (!Object.prototype.hasOwnProperty.call(input, field) || input[field] === undefined || input[field] === null || input[field] === '') {
    fail('DOMAIN_REQUIRED_FIELD', `${entity}.${field} 必填`, { entity, field });
  }
  return input[field];
}

function optionalString(value, entity, field, { nonEmpty = false, max = 4000 } = {}) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') fail('DOMAIN_FIELD_TYPE', `${entity}.${field} 必须是字符串`, { entity, field });
  if (nonEmpty && value.trim() === '') fail('DOMAIN_FIELD_VALUE', `${entity}.${field} 不能为空`, { entity, field });
  if (value.length > max) fail('DOMAIN_FIELD_VALUE', `${entity}.${field} 超过长度上限 ${max}`, { entity, field });
  return value;
}

function optionalBoolean(value, entity, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'boolean') fail('DOMAIN_FIELD_TYPE', `${entity}.${field} 必须是布尔值`, { entity, field });
  return value;
}

function positiveInt(value, entity, field, { allowNull = false } = {}) {
  if (value === undefined || value === null) {
    if (allowNull) return null;
    fail('DOMAIN_REQUIRED_FIELD', `${entity}.${field} 必填`, { entity, field });
  }
  if (!Number.isInteger(value) || value < 1) fail('DOMAIN_FIELD_VALUE', `${entity}.${field} 必须是正整数`, { entity, field, value });
  return value;
}

function nonNegativeInt(value, entity, field, { allowNull = false } = {}) {
  if (value === undefined || value === null) {
    if (allowNull) return null;
    fail('DOMAIN_REQUIRED_FIELD', `${entity}.${field} 必填`, { entity, field });
  }
  if (!Number.isInteger(value) || value < 0) fail('DOMAIN_FIELD_VALUE', `${entity}.${field} 必须是非负整数`, { entity, field, value });
  return value;
}

const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
export function isIsoTimestamp(value) {
  return typeof value === 'string' && ISO_TIME_RE.test(value) && Number.isFinite(Date.parse(value));
}
function timestamp(value, entity, field, { required: isReq = false, allowNull = true } = {}) {
  if (value === undefined || value === null) {
    if (isReq) fail('DOMAIN_REQUIRED_FIELD', `${entity}.${field} 必填`, { entity, field });
    if (allowNull) return null;
    fail('DOMAIN_FIELD_TYPE', `${entity}.${field} 必须是 ISO 时间`, { entity, field });
  }
  if (!isIsoTimestamp(value)) fail('DOMAIN_INVALID_TIMESTAMP', `${entity}.${field} 不是 ISO 时间：${String(value).slice(0, 80)}`, { entity, field });
  return value;
}

function resolveNow(options = {}) {
  const value = typeof options.now === 'function' ? options.now() : options.now;
  if (value === undefined || value === null) return new Date().toISOString();
  if (!isIsoTimestamp(value)) fail('DOMAIN_INVALID_TIMESTAMP', `注入的当前时间不是 ISO 时间：${String(value)}`);
  return value;
}

function validateMetadata(value, entity) {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) fail('DOMAIN_FIELD_TYPE', `${entity}.metadata 必须是普通对象`, { entity, field: 'metadata' });
  assertJsonSerializable(value, `${entity}.metadata`);
  return cloneJson(value);
}

function copyExtras(out, input, knownKeys, entity) {
  for (const [key, value] of Object.entries(input)) {
    if (knownKeys.has(key) || value === undefined) continue;
    assertJsonSerializable(value, `${entity}.${key}`);
    out[key] = cloneJson(value);
  }
  return out;
}

function assertForbidden(input, entity, forbidden) {
  for (const key of forbidden) {
    if (Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined) {
      fail('DOMAIN_FIELD_FORBIDDEN', `${entity} 不允许包含字段 ${key}（概念应分离或放入 metadata）`, { entity, field: key });
    }
  }
}

function pickStatus(raw, entity, allowed) {
  const status = required(raw, 'status', entity);
  if (typeof status !== 'string' || !allowed.includes(status)) {
    fail('DOMAIN_INVALID_STATE', `${entity}.status 不是合法状态：${String(status)}`, { entity, field: 'status', value: status });
  }
  return status;
}

// ---------------- AgentProfile ----------------

const PROFILE_KEYS = new Set(['memberId', 'profileRevision', 'permissionLevel', 'role', 'displayName', 'createdAt', 'updatedAt', 'metadata']);

function normalizeProfile(raw) {
  assertPlain(raw, 'AgentProfile');
  assertForbidden(raw, 'AgentProfile', ['workspace', 'workspaces', 'workspaceId', 'researchMode', 'researchPlanning', 'sessionMode', 'mode', 'stage', 'researchStage']);
  const memberId = assertMemberId(required(raw, 'memberId', 'AgentProfile'));
  const profileRevision = positiveInt(required(raw, 'profileRevision', 'AgentProfile'), 'AgentProfile', 'profileRevision');
  const permissionLevel = required(raw, 'permissionLevel', 'AgentProfile');
  if (!PERMISSION_LEVELS.includes(permissionLevel)) {
    fail('DOMAIN_FIELD_VALUE', `AgentProfile.permissionLevel 不合法：${String(permissionLevel)}`, { entity: 'AgentProfile', field: 'permissionLevel', value: permissionLevel });
  }
  const role = raw.role === undefined ? 'central' : raw.role;
  if (role !== 'central') fail('DOMAIN_FIELD_VALUE', `AgentProfile.role 固定为 central：${String(role)}`, { entity: 'AgentProfile', field: 'role', value: role });
  const out = {
    memberId,
    profileRevision,
    permissionLevel,
    role: 'central',
    displayName: optionalString(raw.displayName, 'AgentProfile', 'displayName', { max: 200 }),
  };
  const createdAt = timestamp(raw.createdAt, 'AgentProfile', 'createdAt');
  const updatedAt = timestamp(raw.updatedAt, 'AgentProfile', 'updatedAt');
  if (createdAt !== null || raw.createdAt !== undefined) out.createdAt = createdAt;
  if (updatedAt !== null || raw.updatedAt !== undefined) out.updatedAt = updatedAt;
  if (raw.metadata !== undefined) out.metadata = validateMetadata(raw.metadata, 'AgentProfile');
  return copyExtras(out, raw, PROFILE_KEYS, 'AgentProfile');
}

export function createAgentProfile(input = {}, options = {}) {
  if (!isPlainObject(input)) fail('DOMAIN_ENTITY_INVALID', 'AgentProfile 必须是普通对象', { entity: 'AgentProfile' });
  const clean = stripTopUndefined(input);
  const now = resolveNow(options);
  return validateAgentProfile({
    ...clean,
    profileRevision: clean.profileRevision ?? 1,
    permissionLevel: clean.permissionLevel ?? 'restricted',
    role: clean.role ?? 'central',
    createdAt: clean.createdAt ?? now,
    updatedAt: clean.updatedAt ?? now,
  });
}
export function validateAgentProfile(raw) { return normalizeProfile(raw); }
export const validateProfile = validateAgentProfile;

// ---------------- Session ----------------

const SESSION_KEYS = new Set(['sessionId', 'memberId', 'createdAt', 'updatedAt', 'title', 'metadata']);

function normalizeSession(raw) {
  assertPlain(raw, 'Session');
  assertForbidden(raw, 'Session', ['lines', 'lineId', 'activeLineId', 'parentLineId', 'forkMessageId', 'baseRefs', 'startIndex']);
  const sessionId = assertSessionId(required(raw, 'sessionId', 'Session'));
  const memberId = assertMemberId(required(raw, 'memberId', 'Session'));
  const createdAt = timestamp(required(raw, 'createdAt', 'Session'), 'Session', 'createdAt');
  const out = { sessionId, memberId, createdAt };
  if (raw.updatedAt !== undefined) out.updatedAt = timestamp(raw.updatedAt, 'Session', 'updatedAt', { allowNull: false });
  const title = optionalString(raw.title, 'Session', 'title', { max: 500 });
  if (title !== null || raw.title !== undefined) out.title = title;
  if (raw.metadata !== undefined) out.metadata = validateMetadata(raw.metadata, 'Session');
  return copyExtras(out, raw, SESSION_KEYS, 'Session');
}

export function createSession(input = {}, options = {}) {
  if (!isPlainObject(input)) fail('DOMAIN_ENTITY_INVALID', 'Session 必须是普通对象', { entity: 'Session' });
  const clean = stripTopUndefined(input);
  const now = resolveNow(options);
  return validateSession({ ...clean, createdAt: clean.createdAt ?? now });
}
export function validateSession(raw) { return normalizeSession(raw); }

// ---------------- Turn ----------------

const TURN_KEYS = new Set(['turnId', 'memberId', 'sessionId', 'startedAt', 'finishedAt', 'status', 'mode', 'researchStage', 'metadata']);

function normalizeTurn(raw) {
  assertPlain(raw, 'Turn');
  const turnId = assertTurnId(required(raw, 'turnId', 'Turn'));
  const memberId = assertMemberId(required(raw, 'memberId', 'Turn'));
  const sessionId = assertSessionId(required(raw, 'sessionId', 'Turn'));
  const startedAt = timestamp(required(raw, 'startedAt', 'Turn'), 'Turn', 'startedAt');
  const finishedAt = timestamp(raw.finishedAt, 'Turn', 'finishedAt');
  const status = pickStatus(raw, 'Turn', TURN_STATUSES);
  const modeInput = raw.mode;
  const mode = modeInput === undefined || modeInput === null || modeInput === '' ? 'normal' : modeInput;
  if (!SESSION_MODES.includes(mode)) fail('DOMAIN_FIELD_VALUE', `Turn.mode 不合法：${String(mode)}`, { entity: 'Turn', field: 'mode', value: modeInput });
  const stageInput = raw.researchStage;
  const researchStage = stageInput === undefined || stageInput === null || stageInput === '' ? null : stageInput;
  if (researchStage !== null) {
    if (!RESEARCH_STAGES.includes(researchStage)) fail('DOMAIN_FIELD_VALUE', `Turn.researchStage 不合法：${String(researchStage)}`, { entity: 'Turn', field: 'researchStage', value: stageInput });
    if (mode !== 'research_plan') fail('DOMAIN_FIELD_VALUE', 'Turn.researchStage 只能属于 research_plan 会话模式', { entity: 'Turn', field: 'researchStage' });
  }
  const out = { turnId, memberId, sessionId, startedAt, finishedAt, status, mode, researchStage };
  if (raw.metadata !== undefined) out.metadata = validateMetadata(raw.metadata, 'Turn');
  return copyExtras(out, raw, TURN_KEYS, 'Turn');
}

export function createTurn(input = {}, options = {}) {
  if (!isPlainObject(input)) fail('DOMAIN_ENTITY_INVALID', 'Turn 必须是普通对象', { entity: 'Turn' });
  const clean = stripTopUndefined(input);
  const now = resolveNow(options);
  return validateTurn({ status: 'running', mode: 'normal', ...clean, startedAt: clean.startedAt ?? now });
}
export function validateTurn(raw) { return normalizeTurn(raw); }

// ---------------- Task ----------------

const TASK_KEYS = new Set(['taskId', 'memberId', 'sessionId', 'title', 'status', 'goalId', 'goalRevision', 'strategyId', 'planId', 'planRevision', 'createdAt', 'updatedAt', 'metadata']);

function optionalGoalId(value, field) {
  if (value === undefined || value === null) return null;
  if (!isLegacyGoalObjectId(value)) fail('DOMAIN_INVALID_ID', `Task.${field} 不合法：${String(value)}`, { entity: 'Task', field, value });
  return value;
}

function normalizeTask(raw) {
  assertPlain(raw, 'Task');
  const out = {
    taskId: assertDomainId('task', required(raw, 'taskId', 'Task')),
    memberId: assertMemberId(required(raw, 'memberId', 'Task')),
    sessionId: raw.sessionId === undefined || raw.sessionId === null ? null : assertSessionId(raw.sessionId),
    title: optionalString(raw.title, 'Task', 'title', { max: 500 }),
    status: pickStatus(raw, 'Task', TASK_STATES),
    goalId: optionalGoalId(raw.goalId, 'goalId'),
    goalRevision: raw.goalRevision === undefined || raw.goalRevision === null ? null : positiveInt(raw.goalRevision, 'Task', 'goalRevision'),
    strategyId: optionalGoalId(raw.strategyId, 'strategyId'),
    planId: optionalGoalId(raw.planId, 'planId'),
    planRevision: raw.planRevision === undefined || raw.planRevision === null ? null : positiveInt(raw.planRevision, 'Task', 'planRevision'),
    createdAt: timestamp(required(raw, 'createdAt', 'Task'), 'Task', 'createdAt'),
    updatedAt: timestamp(raw.updatedAt, 'Task', 'updatedAt'),
  };
  if (raw.title === undefined) delete out.title;
  if (raw.updatedAt === undefined) delete out.updatedAt;
  if (raw.metadata !== undefined) out.metadata = validateMetadata(raw.metadata, 'Task');
  return copyExtras(out, raw, TASK_KEYS, 'Task');
}

export function createTask(input = {}, options = {}) {
  if (!isPlainObject(input)) fail('DOMAIN_ENTITY_INVALID', 'Task 必须是普通对象', { entity: 'Task' });
  const clean = stripTopUndefined(input);
  const now = resolveNow(options);
  return validateTask({ status: 'planned', ...clean, taskId: generatedId(clean, 'taskId', 'task', options), createdAt: clean.createdAt ?? now });
}
export function validateTask(raw) { return normalizeTask(raw); }

// ---------------- Run ----------------

const RUN_KEYS = new Set(['runId', 'memberId', 'sessionId', 'turnId', 'taskId', 'parentRunId', 'parentStepId', 'childRequestId', 'kind', 'status', 'waitingReason', 'createdAt', 'startedAt', 'finishedAt', 'attempt', 'retryOfRunId', 'error', 'metadata']);

function normalizeError(value, entity, field) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  if (!isPlainObject(value)) fail('DOMAIN_FIELD_TYPE', `${entity}.${field} 必须是字符串或对象`, { entity, field });
  assertJsonSerializable(value, `${entity}.${field}`);
  return cloneJson(value);
}

function normalizeRun(raw) {
  assertPlain(raw, 'Run');
  const runId = assertDomainId('run', required(raw, 'runId', 'Run'));
  const memberId = assertMemberId(required(raw, 'memberId', 'Run'));
  const sessionId = assertSessionId(required(raw, 'sessionId', 'Run'));
  const turnId = assertTurnId(required(raw, 'turnId', 'Run'));
  const taskId = raw.taskId === undefined || raw.taskId === null ? null : assertDomainId('task', raw.taskId);
  const parentRunId = raw.parentRunId === undefined || raw.parentRunId === null ? null : assertDomainId('run', raw.parentRunId);
  const parentStepId = raw.parentStepId === undefined || raw.parentStepId === null ? null : assertDomainId('step', raw.parentStepId);
  const childRequestId = raw.childRequestId === undefined || raw.childRequestId === null ? null : assertDomainId('childreq', raw.childRequestId);
  const kind = raw.kind === undefined ? 'primary' : raw.kind;
  if (!RUN_KINDS.includes(kind)) fail('DOMAIN_FIELD_VALUE', `Run.kind 不合法：${String(kind)}`, { entity: 'Run', field: 'kind', value: kind });
  if (kind === 'child' && !parentRunId) fail('DOMAIN_FIELD_VALUE', 'Run.kind=child 时必须提供 parentRunId', { entity: 'Run', field: 'parentRunId' });
  if (parentRunId && parentRunId === runId) fail('DOMAIN_FIELD_VALUE', 'Run.parentRunId 不能指向自身', { entity: 'Run', field: 'parentRunId' });
  const status = pickStatus(raw, 'Run', RUN_STATES);
  const waitingReason = raw.waitingReason === undefined || raw.waitingReason === null || raw.waitingReason === '' ? null : raw.waitingReason;
  validateRunWaitingReason(status, waitingReason);
  const retryOfRunId = raw.retryOfRunId === undefined || raw.retryOfRunId === null ? null : assertDomainId('run', raw.retryOfRunId);
  if (retryOfRunId && retryOfRunId === runId) fail('DOMAIN_FIELD_VALUE', 'Run.retryOfRunId 不能指向自身', { entity: 'Run', field: 'retryOfRunId' });
  if (parentStepId && !parentRunId) fail('DOMAIN_FIELD_VALUE', 'Run.parentStepId 必须同时提供 parentRunId', { entity: 'Run', field: 'parentStepId' });
  const out = {
    runId,
    memberId,
    sessionId,
    turnId,
    taskId,
    parentRunId,
    kind,
    status,
    waitingReason,
    createdAt: timestamp(required(raw, 'createdAt', 'Run'), 'Run', 'createdAt'),
    startedAt: timestamp(raw.startedAt, 'Run', 'startedAt'),
    finishedAt: timestamp(raw.finishedAt, 'Run', 'finishedAt'),
    attempt: raw.attempt === undefined ? 1 : positiveInt(raw.attempt, 'Run', 'attempt'),
    retryOfRunId,
    error: normalizeError(raw.error, 'Run', 'error'),
  };
  if (raw.parentStepId !== undefined) out.parentStepId = parentStepId;
  if (raw.childRequestId !== undefined) out.childRequestId = childRequestId;
  if (raw.metadata !== undefined) out.metadata = validateMetadata(raw.metadata, 'Run');
  return copyExtras(out, raw, RUN_KEYS, 'Run');
}

export function createRun(input = {}, options = {}) {
  if (!isPlainObject(input)) fail('DOMAIN_ENTITY_INVALID', 'Run 必须是普通对象', { entity: 'Run' });
  const clean = stripTopUndefined(input);
  const now = resolveNow(options);
  return validateRun({
    ...clean,
    runId: generatedId(clean, 'runId', 'run', options),
    kind: clean.kind ?? 'primary',
    status: clean.status ?? 'created',
    attempt: clean.attempt ?? (clean.retryOfRunId ? 2 : 1),
    createdAt: clean.createdAt ?? now,
  });
}
export function validateRun(raw) { return normalizeRun(raw); }

// ---------------- Step ----------------

const STEP_KEYS = new Set(['stepId', 'runId', 'sequence', 'kind', 'status', 'startedAt', 'finishedAt', 'parentStepId', 'metadata']);

function normalizeStep(raw) {
  assertPlain(raw, 'Step');
  const stepId = assertDomainId('step', required(raw, 'stepId', 'Step'));
  const runId = assertDomainId('run', required(raw, 'runId', 'Step'));
  const sequence = positiveInt(required(raw, 'sequence', 'Step'), 'Step', 'sequence');
  const kind = required(raw, 'kind', 'Step');
  if (!STEP_KINDS.includes(kind)) fail('DOMAIN_FIELD_VALUE', `Step.kind 不合法：${String(kind)}`, { entity: 'Step', field: 'kind', value: kind });
  const status = pickStatus(raw, 'Step', STEP_STATES);
  const parentStepId = raw.parentStepId === undefined || raw.parentStepId === null ? null : assertDomainId('step', raw.parentStepId);
  if (parentStepId && parentStepId === stepId) fail('DOMAIN_FIELD_VALUE', 'Step.parentStepId 不能指向自身', { entity: 'Step', field: 'parentStepId' });
  const out = {
    stepId,
    runId,
    sequence,
    kind,
    status,
    startedAt: timestamp(raw.startedAt, 'Step', 'startedAt'),
    finishedAt: timestamp(raw.finishedAt, 'Step', 'finishedAt'),
    parentStepId,
  };
  if (raw.metadata !== undefined) out.metadata = validateMetadata(raw.metadata, 'Step');
  return copyExtras(out, raw, STEP_KEYS, 'Step');
}

export function createStep(input = {}, options = {}) {
  if (!isPlainObject(input)) fail('DOMAIN_ENTITY_INVALID', 'Step 必须是普通对象', { entity: 'Step' });
  const clean = stripTopUndefined(input);
  return validateStep({
    status: 'pending', kind: 'model_generation', sequence: 1, ...clean,
    stepId: generatedId(clean, 'stepId', 'step', options),
  });
}
export function validateStep(raw) { return normalizeStep(raw); }

// ---------------- Action ----------------

const ACTION_KEYS = new Set(['actionId', 'runId', 'stepId', 'kind', 'name', 'input', 'inputRef', 'status', 'providerCallId', 'idempotencyKey', 'createdAt', 'startedAt', 'dispatchedAt', 'finishedAt', 'metadata']);

function normalizeAction(raw) {
  assertPlain(raw, 'Action');
  const actionId = assertDomainId('action', required(raw, 'actionId', 'Action'));
  const runId = assertDomainId('run', required(raw, 'runId', 'Action'));
  const stepId = assertDomainId('step', required(raw, 'stepId', 'Action'));
  const kind = raw.kind === undefined ? 'tool_call' : raw.kind;
  if (!ACTION_KINDS.includes(kind)) fail('DOMAIN_FIELD_VALUE', `Action.kind 不合法：${String(kind)}`, { entity: 'Action', field: 'kind', value: kind });
  const name = optionalString(required(raw, 'name', 'Action'), 'Action', 'name', { nonEmpty: true, max: 200 });
  const status = pickStatus(raw, 'Action', ACTION_STATES);
  const providerCallId = raw.providerCallId === undefined || raw.providerCallId === null ? null : assertProviderCallId(raw.providerCallId);
  if (providerCallId && providerCallId === actionId) {
    fail('DOMAIN_FIELD_VALUE', 'Action.providerCallId 不能与 actionId 混用为同一值', { entity: 'Action', field: 'providerCallId' });
  }
  if (raw.input !== undefined) assertJsonSerializable(raw.input, 'Action.input');
  const out = {
    actionId,
    runId,
    stepId,
    kind,
    name,
    input: raw.input === undefined ? null : cloneJson(raw.input),
    inputRef: optionalString(raw.inputRef, 'Action', 'inputRef', { max: 4000 }),
    status,
    providerCallId,
    idempotencyKey: optionalString(raw.idempotencyKey, 'Action', 'idempotencyKey', { nonEmpty: true, max: 200 }),
    createdAt: timestamp(required(raw, 'createdAt', 'Action'), 'Action', 'createdAt'),
    startedAt: timestamp(raw.startedAt, 'Action', 'startedAt'),
    dispatchedAt: timestamp(raw.dispatchedAt, 'Action', 'dispatchedAt'),
    finishedAt: timestamp(raw.finishedAt, 'Action', 'finishedAt'),
  };
  if (raw.metadata !== undefined) out.metadata = validateMetadata(raw.metadata, 'Action');
  return copyExtras(out, raw, ACTION_KEYS, 'Action');
}

export function createAction(input = {}, options = {}) {
  if (!isPlainObject(input)) fail('DOMAIN_ENTITY_INVALID', 'Action 必须是普通对象', { entity: 'Action' });
  const clean = stripTopUndefined(input);
  const now = resolveNow(options);
  return validateAction({
    kind: 'tool_call', status: 'proposed', ...clean,
    actionId: generatedId(clean, 'actionId', 'action', options),
    createdAt: clean.createdAt ?? now,
  });
}
export function validateAction(raw) { return normalizeAction(raw); }

// ---------------- Observation ----------------

const OBSERVATION_KEYS = new Set(['observationId', 'runId', 'actionId', 'stepId', 'kind', 'payload', 'summary', 'createdAt', 'metadata']);

function normalizeObservation(raw) {
  assertPlain(raw, 'Observation');
  const observationId = assertDomainId('observation', required(raw, 'observationId', 'Observation'));
  const runId = assertDomainId('run', required(raw, 'runId', 'Observation'));
  const actionId = raw.actionId === undefined || raw.actionId === null ? null : assertDomainId('action', raw.actionId);
  const stepId = raw.stepId === undefined || raw.stepId === null ? null : assertDomainId('step', raw.stepId);
  const kind = required(raw, 'kind', 'Observation');
  if (!OBSERVATION_KINDS.includes(kind)) fail('DOMAIN_FIELD_VALUE', `Observation.kind 不合法：${String(kind)}`, { entity: 'Observation', field: 'kind', value: kind });
  if (raw.payload !== undefined) assertJsonSerializable(raw.payload, 'Observation.payload');
  const out = {
    observationId,
    runId,
    actionId,
    stepId,
    kind,
    payload: raw.payload === undefined ? null : cloneJson(raw.payload),
    summary: optionalString(raw.summary, 'Observation', 'summary', { max: 2000 }),
    createdAt: timestamp(required(raw, 'createdAt', 'Observation'), 'Observation', 'createdAt'),
  };
  if (raw.metadata !== undefined) out.metadata = validateMetadata(raw.metadata, 'Observation');
  return copyExtras(out, raw, OBSERVATION_KEYS, 'Observation');
}

export function createObservation(input = {}, options = {}) {
  if (!isPlainObject(input)) fail('DOMAIN_ENTITY_INVALID', 'Observation 必须是普通对象', { entity: 'Observation' });
  const clean = stripTopUndefined(input);
  const now = resolveNow(options);
  return validateObservation({
    ...clean,
    observationId: generatedId(clean, 'observationId', 'observation', options),
    createdAt: clean.createdAt ?? now,
  });
}
export function validateObservation(raw) { return normalizeObservation(raw); }

// ---------------- Checkpoint ----------------

const CHECKPOINT_KEYS = new Set(['checkpointId', 'runId', 'sequence', 'createdAt', 'snapshotVersion', 'eventSequence', 'storageRef', 'metadata']);

function normalizeCheckpoint(raw) {
  assertPlain(raw, 'Checkpoint');
  const checkpointId = assertDomainId('checkpoint', required(raw, 'checkpointId', 'Checkpoint'));
  const runId = assertDomainId('run', required(raw, 'runId', 'Checkpoint'));
  const sequence = positiveInt(required(raw, 'sequence', 'Checkpoint'), 'Checkpoint', 'sequence');
  const snapshotVersion = positiveInt(required(raw, 'snapshotVersion', 'Checkpoint'), 'Checkpoint', 'snapshotVersion');
  const eventSequence = raw.eventSequence === undefined || raw.eventSequence === null ? null : nonNegativeInt(raw.eventSequence, 'Checkpoint', 'eventSequence');
  const out = {
    checkpointId,
    runId,
    sequence,
    createdAt: timestamp(required(raw, 'createdAt', 'Checkpoint'), 'Checkpoint', 'createdAt'),
    snapshotVersion,
    eventSequence,
    storageRef: optionalString(raw.storageRef, 'Checkpoint', 'storageRef', { max: 4000 }),
  };
  if (raw.metadata !== undefined) out.metadata = validateMetadata(raw.metadata, 'Checkpoint');
  return copyExtras(out, raw, CHECKPOINT_KEYS, 'Checkpoint');
}

export function createCheckpoint(input = {}, options = {}) {
  if (!isPlainObject(input)) fail('DOMAIN_ENTITY_INVALID', 'Checkpoint 必须是普通对象', { entity: 'Checkpoint' });
  const clean = stripTopUndefined(input);
  const now = resolveNow(options);
  return validateCheckpoint({
    snapshotVersion: 1, ...clean,
    checkpointId: generatedId(clean, 'checkpointId', 'checkpoint', options),
    createdAt: clean.createdAt ?? now,
  });
}
export function validateCheckpoint(raw) { return normalizeCheckpoint(raw); }

// ---------------- Artifact ----------------

const ARTIFACT_KEYS = new Set(['artifactId', 'taskId', 'runId', 'stepId', 'kind', 'mediaType', 'storageRef', 'bytes', 'sha256', 'createdAt', 'metadata']);
const SHA256_RE = /^[0-9a-f]{64}$/i;

function normalizeArtifact(raw) {
  assertPlain(raw, 'Artifact');
  const artifactId = assertDomainId('artifact', required(raw, 'artifactId', 'Artifact'));
  const taskId = raw.taskId === undefined || raw.taskId === null ? null : assertDomainId('task', raw.taskId);
  const runId = raw.runId === undefined || raw.runId === null ? null : assertDomainId('run', raw.runId);
  const stepId = raw.stepId === undefined || raw.stepId === null ? null : assertDomainId('step', raw.stepId);
  if (stepId && !runId) fail('DOMAIN_REQUIRED_FIELD', 'Artifact 指定 stepId 时必须同时指定 runId', { entity: 'Artifact', field: 'runId' });
  const kind = optionalString(required(raw, 'kind', 'Artifact'), 'Artifact', 'kind', { nonEmpty: true, max: 100 });
  const mediaType = optionalString(required(raw, 'mediaType', 'Artifact'), 'Artifact', 'mediaType', { nonEmpty: true, max: 200 });
  const storageRef = optionalString(required(raw, 'storageRef', 'Artifact'), 'Artifact', 'storageRef', { nonEmpty: true, max: 4000 });
  let sha256 = null;
  if (raw.sha256 !== undefined && raw.sha256 !== null && raw.sha256 !== '') {
    if (typeof raw.sha256 !== 'string' || !SHA256_RE.test(raw.sha256)) fail('DOMAIN_FIELD_VALUE', 'Artifact.sha256 必须是 64 位十六进制', { entity: 'Artifact', field: 'sha256' });
    sha256 = raw.sha256.toLowerCase();
  }
  const bytes = raw.bytes === undefined || raw.bytes === null ? null : nonNegativeInt(raw.bytes, 'Artifact', 'bytes');
  const createdAt = timestamp(required(raw, 'createdAt', 'Artifact'), 'Artifact', 'createdAt');
  const out = { artifactId, taskId, runId, stepId, kind, mediaType, storageRef, bytes, sha256, createdAt };
  if (raw.metadata !== undefined) out.metadata = validateMetadata(raw.metadata, 'Artifact');
  return copyExtras(out, raw, ARTIFACT_KEYS, 'Artifact');
}

export function createArtifact(input = {}, options = {}) {
  if (!isPlainObject(input)) fail('DOMAIN_ENTITY_INVALID', 'Artifact 必须是普通对象', { entity: 'Artifact' });
  const clean = stripTopUndefined(input);
  const now = resolveNow(options);
  return validateArtifact({
    ...clean,
    artifactId: generatedId(clean, 'artifactId', 'artifact', options),
    createdAt: clean.createdAt ?? now,
  });
}
export function validateArtifact(raw) { return normalizeArtifact(raw); }

// ---------------- 通用分发 ----------------

export const ENTITY_VALIDATORS = Object.freeze({
  agentProfile: validateAgentProfile,
  session: validateSession,
  turn: validateTurn,
  task: validateTask,
  run: validateRun,
  step: validateStep,
  action: validateAction,
  observation: validateObservation,
  checkpoint: validateCheckpoint,
  artifact: validateArtifact,
});

export const ENTITY_FACTORIES = Object.freeze({
  agentProfile: createAgentProfile,
  session: createSession,
  turn: createTurn,
  task: createTask,
  run: createRun,
  step: createStep,
  action: createAction,
  observation: createObservation,
  checkpoint: createCheckpoint,
  artifact: createArtifact,
});

export function validateEntity(kind, raw) {
  const validator = ENTITY_VALIDATORS[kind];
  if (typeof validator !== 'function') fail('DOMAIN_UNKNOWN_ENTITY', `未知领域对象类型：${String(kind)}`, { kind });
  return validator(raw);
}

export function createEntity(kind, input = {}, options = {}) {
  const factory = ENTITY_FACTORIES[kind];
  if (typeof factory !== 'function') fail('DOMAIN_UNKNOWN_ENTITY', `未知领域对象类型：${String(kind)}`, { kind });
  return factory(input, options);
}

