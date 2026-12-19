// 领域事件合同（Phase 1）：定义未来 Domain Event 规范字段，并提供与 Legacy Event Envelope v1 的纯映射。
// 本模块不改动 server/turn-events.mjs 的现有写入/回放流程，也不把旧 v1 事件文件改写。
import { DomainError } from './errors.mjs';
import {
  assertEventId, assertMemberId, assertSessionId, assertTurnId, assertDomainId,
  assertProviderCallId, newEventId, isEventId,
} from './ids.mjs';
import { assertJsonSerializable, isPlainJsonObject, isIsoTimestamp } from './entities.mjs';

export const LEGACY_EVENT_ENVELOPE_VERSION = 1;
export const DOMAIN_EVENT_SCHEMA_VERSION = 1;
export const EVENT_SCHEMA_VERSION = DOMAIN_EVENT_SCHEMA_VERSION;

export const LEGACY_TO_DOMAIN_EVENT_FIELDS = Object.freeze({
  v: '(legacy wire envelope version; not domain schemaVersion)',
  eventId: 'eventId',
  seq: 'sequence',
  memberId: 'memberId',
  sessionId: 'sessionId',
  turnId: 'turnId',
  runId: 'runId',
  stepId: 'stepId',
  callId: 'providerCallId',
  timestamp: 'occurredAt',
  type: 'type',
  status: 'payload.status',
  usage: 'payload.usage',
});

const LEGACY_CARRIER_KEYS = new Set([
  'v', 'eventId', 'seq', 'memberId', 'sessionId', 'turnId', 'runId', 'stepId',
  'timestamp', 'type', 'callId',
]);
const DOMAIN_OPTIONAL_ID_KEYS = Object.freeze({
  taskId: 'task',
  runId: 'run',
  stepId: 'step',
  actionId: 'action',
  observationId: 'observation',
});

function fail(code, message, details) { throw new DomainError(code, message, details); }

function cloneJson(value) {
  assertJsonSerializable(value);
  return JSON.parse(JSON.stringify(value));
}

function stripTopUndefined(input) {
  const out = {};
  for (const [key, value] of Object.entries(input)) if (value !== undefined) out[key] = value;
  return out;
}

function assertPlain(value, label) {
  if (!isPlainJsonObject(value)) fail('DOMAIN_ENTITY_INVALID', `${label} 必须是普通对象`, { entity: label });
  assertJsonSerializable(value, label);
  return value;
}

function resolveNow(options = {}) {
  const value = typeof options.now === 'function' ? options.now() : options.now;
  if (value === undefined || value === null) return new Date().toISOString();
  if (!isIsoTimestamp(value)) fail('DOMAIN_INVALID_TIMESTAMP', `注入的当前时间不是 ISO 时间：${String(value)}`);
  return value;
}

function assertPositiveInteger(value, field, label = 'DomainEvent') {
  if (!Number.isInteger(value) || value < 1) fail('DOMAIN_FIELD_VALUE', `${label}.${field} 必须是正整数`, { entity: label, field, value });
  return value;
}

function assertNonEmptyString(value, field, label = 'DomainEvent', max = 2000) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    fail('DOMAIN_FIELD_TYPE', `${label}.${field} 必须是非空字符串`, { entity: label, field });
  }
  return value;
}

function optionalRefString(value, field, label = 'DomainEvent') {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 200) fail('DOMAIN_FIELD_TYPE', `${label}.${field} 必须是字符串`, { entity: label, field });
  return value;
}

function assertPayload(payload, label = 'DomainEvent') {
  if (!isPlainJsonObject(payload)) fail('DOMAIN_FIELD_TYPE', `${label}.payload 必须是普通对象`, { entity: label, field: 'payload' });
  assertJsonSerializable(payload, `${label}.payload`);
  return cloneJson(payload);
}

const DOMAIN_EVENT_KEYS = new Set([
  'eventId', 'schemaVersion', 'sequence', 'occurredAt', 'type', 'memberId', 'sessionId',
  'turnId', 'taskId', 'runId', 'stepId', 'actionId', 'observationId', 'providerCallId',
  'correlationId', 'causationId', 'payload',
]);

function normalizeDomainEvent(raw) {
  assertPlain(raw, 'DomainEvent');
  const required = (field) => {
    if (!Object.prototype.hasOwnProperty.call(raw, field) || raw[field] === undefined || raw[field] === null) {
      fail('DOMAIN_REQUIRED_FIELD', `DomainEvent.${field} 必填`, { entity: 'DomainEvent', field });
    }
    return raw[field];
  };
  const eventId = assertEventId(required('eventId'));
  const schemaVersion = required('schemaVersion');
  if (schemaVersion !== DOMAIN_EVENT_SCHEMA_VERSION) {
    fail('DOMAIN_EVENT_UNSUPPORTED_SCHEMA_VERSION', `不支持的 DomainEvent.schemaVersion：${String(schemaVersion)}`, { schemaVersion });
  }
  const sequence = assertPositiveInteger(required('sequence'), 'sequence');
  const occurredAt = required('occurredAt');
  if (!isIsoTimestamp(occurredAt)) fail('DOMAIN_INVALID_TIMESTAMP', `DomainEvent.occurredAt 不是 ISO 时间：${String(occurredAt)}`, { field: 'occurredAt' });
  const type = assertNonEmptyString(required('type'), 'type', 'DomainEvent', 200);
  const memberId = assertMemberId(required('memberId'));
  const sessionId = assertSessionId(required('sessionId'));
  const out = {
    eventId,
    schemaVersion,
    sequence,
    occurredAt,
    type,
    memberId,
    sessionId,
    payload: assertPayload(required('payload')),
  };
  if (raw.turnId !== undefined && raw.turnId !== null && raw.turnId !== '') out.turnId = assertTurnId(raw.turnId);
  for (const [field, entityType] of Object.entries(DOMAIN_OPTIONAL_ID_KEYS)) {
    if (raw[field] !== undefined && raw[field] !== null && raw[field] !== '') out[field] = assertDomainId(entityType, raw[field]);
  }
  if (raw.providerCallId !== undefined && raw.providerCallId !== null && raw.providerCallId !== '') out.providerCallId = assertProviderCallId(raw.providerCallId);
  for (const field of ['correlationId', 'causationId']) {
    const value = optionalRefString(raw[field], field);
    if (value !== undefined) out[field] = value;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (DOMAIN_EVENT_KEYS.has(key) || value === undefined) continue;
    assertJsonSerializable(value, `DomainEvent.${key}`);
    out[key] = cloneJson(value);
  }
  return out;
}

export function validateDomainEvent(raw) { return normalizeDomainEvent(raw); }

export function createDomainEvent(input = {}, options = {}) {
  if (!isPlainJsonObject(input)) fail('DOMAIN_ENTITY_INVALID', 'DomainEvent 必须是普通对象', { entity: 'DomainEvent' });
  const clean = stripTopUndefined(input);
  const eventId = clean.eventId ?? options.eventId ?? (typeof options.newEventId === 'function' ? options.newEventId() : undefined) ?? newEventId({ generateUuid: options.generateUuid });
  const occurredAt = clean.occurredAt ?? resolveNow(options);
  const payload = clean.payload === undefined ? {} : clean.payload;
  return validateDomainEvent({
    ...clean,
    eventId,
    schemaVersion: clean.schemaVersion ?? DOMAIN_EVENT_SCHEMA_VERSION,
    occurredAt,
    payload,
  });
}

/** 校验并保留 Legacy Event Envelope v1；未知字段保留，不要求重写旧文件。 */
export function validateLegacyEventEnvelope(raw) {
  assertPlain(raw, 'LegacyEventEnvelope');
  if (raw.v !== LEGACY_EVENT_ENVELOPE_VERSION) {
    fail('EVENT_UNSUPPORTED_ENVELOPE_VERSION', `不支持的旧事件信封版本 v=${String(raw.v)}（只支持 v=1）`, { v: raw.v });
  }
  const required = (field) => {
    if (!Object.prototype.hasOwnProperty.call(raw, field) || raw[field] === undefined || raw[field] === null || raw[field] === '') {
      fail('DOMAIN_REQUIRED_FIELD', `LegacyEventEnvelope.${field} 必填`, { entity: 'LegacyEventEnvelope', field });
    }
    return raw[field];
  };
  if (typeof required('eventId') !== 'string' || !isEventId(raw.eventId)) fail('DOMAIN_INVALID_ID', `LegacyEventEnvelope.eventId 不合法：${String(raw.eventId)}`, { field: 'eventId' });
  if (!Number.isInteger(required('seq')) || raw.seq < 1) fail('DOMAIN_FIELD_VALUE', 'LegacyEventEnvelope.seq 必须是正整数', { field: 'seq' });
  assertMemberId(required('memberId'));
  assertSessionId(required('sessionId'));
  assertNonEmptyString(required('type'), 'type', 'LegacyEventEnvelope', 200);
  if (!isIsoTimestamp(required('timestamp'))) fail('DOMAIN_INVALID_TIMESTAMP', 'LegacyEventEnvelope.timestamp 不是 ISO 时间', { field: 'timestamp' });
  return cloneJson(raw);
}

function pickOptional(raw, field) {
  return raw[field] === undefined || raw[field] === null || raw[field] === '' ? undefined : raw[field];
}

/** Legacy Event Envelope v1 → Domain Event 规范对象（纯内存映射，不写旧文件）。 */
export function fromLegacyEventEnvelope(raw, options = {}) {
  const legacy = validateLegacyEventEnvelope(raw);
  const payload = {};
  for (const [key, value] of Object.entries(legacy)) {
    if (LEGACY_CARRIER_KEYS.has(key)) continue;
    if (value === undefined) continue;
    // taskId/actionId/observationId/correlationId/causationId/providerCallId 是扩展关联字段，提升到领域信封。
    if (['taskId', 'actionId', 'observationId', 'correlationId', 'causationId', 'providerCallId'].includes(key)) continue;
    payload[key] = cloneJson(value);
  }
  const mapped = {
    eventId: legacy.eventId,
    schemaVersion: DOMAIN_EVENT_SCHEMA_VERSION,
    sequence: legacy.seq,
    occurredAt: legacy.timestamp,
    type: legacy.type,
    memberId: legacy.memberId,
    sessionId: legacy.sessionId,
    payload,
  };
  for (const field of ['turnId', 'taskId', 'runId', 'stepId', 'actionId', 'observationId', 'providerCallId', 'correlationId', 'causationId']) {
    const value = pickOptional(legacy, field);
    if (value !== undefined) mapped[field] = value;
  }
  // 关键兼容映射：旧 callId 只能进入 providerCallId，绝不能变成 actionId。
  const callId = pickOptional(legacy, 'callId');
  if (callId !== undefined && mapped.providerCallId === undefined) mapped.providerCallId = callId;
  return validateDomainEvent(mapped);
}

/** Domain Event → Legacy Event Envelope v1 视图（用于旧消费者/回放兼容；仍不外写旧文件格式）。 */
export function toLegacyEventEnvelope(event) {
  const domain = validateDomainEvent(event);
  const out = cloneJson(domain.payload);
  for (const key of ['v', 'eventId', 'seq', 'memberId', 'sessionId', 'turnId', 'runId', 'stepId', 'callId', 'timestamp', 'type']) {
    delete out[key];
  }
  out.v = LEGACY_EVENT_ENVELOPE_VERSION;
  out.eventId = domain.eventId;
  out.seq = domain.sequence;
  out.memberId = domain.memberId;
  out.sessionId = domain.sessionId;
  out.turnId = domain.turnId ?? null;
  out.runId = domain.runId ?? null;
  out.stepId = domain.stepId ?? null;
  out.timestamp = domain.occurredAt;
  out.type = domain.type;
  // callId 只从 providerCallId 映射；actionId 不会填入 callId。
  out.callId = domain.providerCallId ?? null;
  out.status = out.status ?? null;
  out.usage = out.usage ?? null;
  if (domain.taskId !== undefined) out.taskId = domain.taskId;
  if (domain.actionId !== undefined) out.actionId = domain.actionId;
  if (domain.observationId !== undefined) out.observationId = domain.observationId;
  if (domain.correlationId !== undefined) out.correlationId = domain.correlationId;
  if (domain.causationId !== undefined) out.causationId = domain.causationId;
  if (domain.providerCallId !== undefined) out.providerCallId = domain.providerCallId;
  return validateLegacyEventEnvelope(out);
}

export function legacyEventToDomain(raw, options) { return fromLegacyEventEnvelope(raw, options); }
export function domainEventToLegacy(event) { return toLegacyEventEnvelope(event); }
