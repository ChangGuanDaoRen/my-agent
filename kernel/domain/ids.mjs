// 领域 ID 规范：新对象用「类型前缀 + UUID」；旧 Session/Turn/Message/Line/Call 等沿用各自识别规则。
// 本模块只依赖 node:crypto 和纯错误模块，不读写文件。
import crypto from 'node:crypto';
import { DomainError } from './errors.mjs';

/** 新领域对象 ID 的类型 → 前缀。event 是兼容事件 ID 的类型（旧 evt- 继续识别）。 */
export const ID_PREFIXES = Object.freeze({
  run: 'run',
  task: 'task',
  step: 'step',
  action: 'action',
  observation: 'obs',
  checkpoint: 'checkpoint',
  artifact: 'artifact',
  interruption: 'interruption',
  approval: 'approval',
  resume: 'resume',
  childreq: 'childreq',
  event: 'evt',
});

/** 本阶段建立的新领域对象 ID 类型（event 另属事件合同）。 */
export const DOMAIN_OBJECT_ID_TYPES = Object.freeze(['run', 'task', 'step', 'action', 'observation', 'checkpoint', 'artifact', 'interruption', 'approval', 'resume', 'childreq']);
export const DOMAIN_ID_TYPES = DOMAIN_OBJECT_ID_TYPES;

const PREFIX_RE = /^[a-z]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9._-]{1,160}$/;
const LEGACY_SESSION_RE = /^[A-Za-z0-9._-]{1,128}$/;
const LEGACY_RUN_RE = /^run-\d+-\d+$/;
const LEGACY_STEP_RE = /^step-[1-9]\d*$/;
const LEGACY_EVENT_RE = /^evt-[A-Za-z0-9._-]+-[A-Za-z0-9._-]+$/;
const MESSAGE_ID_RE = /^m-[1-9]\d*$/;
const LINE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const LEGACY_GOAL_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const PROVIDER_CALL_ID_RE = /^[^\u0000-\u001f\u007f]{1,200}$/;

function fail(code, message, details) {
  throw new DomainError(code, message, details);
}

function assertTypeString(type) {
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(ID_PREFIXES, type)) {
    fail('DOMAIN_UNKNOWN_ID_TYPE', `未知领域 ID 类型：${String(type)}`, { type });
  }
}

/** 路径安全基础检查：旧格式 ID 允许字母数字 . _ -，但拒绝 . / .. / 穿越片段与任意控制字符。 */
export function isPathSafeId(value) {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > 160) return false;
  if (!SAFE_PATH_SEGMENT_RE.test(value)) return false;
  if (value === '.' || value === '..' || value.includes('..')) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  return true;
}

export function assertPathSafeId(value, label = 'ID') {
  if (!isPathSafeId(value)) fail('DOMAIN_INVALID_PATH_ID', `${label} 不是安全路径 ID：${String(value).slice(0, 80)}`, { value, label });
  return value;
}

function validUuid(value) {
  if (typeof value !== 'string' || !UUID_RE.test(value)) return false;
  if (value.length > 64) return false;
  return true;
}

/** 生成新对象 ID：`<prefix>-<uuid>`。允许注入 generateUuid 便于确定性测试。 */
export function newId(type, options = {}) {
  assertTypeString(type);
  const prefix = ID_PREFIXES[type];
  if (!PREFIX_RE.test(prefix)) fail('DOMAIN_BAD_ID_PREFIX', `前缀不合法：${prefix}`);
  const generator = typeof options.generateUuid === 'function' ? options.generateUuid : crypto.randomUUID;
  let uuid;
  try {
    uuid = generator();
  } catch (error) {
    fail('DOMAIN_ID_GENERATOR_FAILED', `ID 生成失败：${error?.message ?? error}`, { type });
  }
  if (!validUuid(uuid)) fail('DOMAIN_ID_GENERATOR_INVALID', `ID 生成器返回的不是 UUID：${String(uuid).slice(0, 80)}`, { type });
  return `${prefix}-${String(uuid).toLowerCase()}`;
}

export const generateId = newId;
export const newRunId = (options) => newId('run', options);
export const newTaskId = (options) => newId('task', options);
export const newStepId = (options) => newId('step', options);
export const newActionId = (options) => newId('action', options);
export const newObservationId = (options) => newId('observation', options);
export const newCheckpointId = (options) => newId('checkpoint', options);
export const newArtifactId = (options) => newId('artifact', options);
export const newInterruptionId = (options) => newId('interruption', options);
export const newApprovalId = (options) => newId('approval', options);
export const newResumeRequestId = (options) => newId('resume', options);
export const newChildRequestId = (options) => newId('childreq', options);
export const newEventId = (options) => newId('event', options);

/** 严格的新格式检查：只接受 `<prefix>-<uuid>`（不会把旧 ID 或 callId 当成新 Action）。 */
export function isCanonicalDomainId(type, value) {
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(ID_PREFIXES, type)) return false;
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > 160 || /[\u0000-\u001f\u007f]/.test(value)) return false;
  const prefix = ID_PREFIXES[type];
  if (!value.startsWith(`${prefix}-`)) return false;
  return validUuid(value.slice(prefix.length + 1));
}

export function isCanonicalId(type, value) {
  return isCanonicalDomainId(type, value);
}

export function assertCanonicalId(type, value, label = type) {
  assertTypeString(type);
  if (!isCanonicalDomainId(type, value)) {
    fail('DOMAIN_INVALID_ID', `${label} 不是 ${type} 新格式 ID：${String(value)}`, { type, value });
  }
  return value;
}

// ---------------- 旧格式识别（不迁移、不要求重写旧文件） ----------------

export function isLegacySessionId(value) {
  if (typeof value !== 'string' || !LEGACY_SESSION_RE.test(value)) return false;
  if (value === '.' || value === '..' || value.includes('..')) return false;
  return true;
}
export const isSessionId = isLegacySessionId;
export function assertSessionId(value) {
  if (!isLegacySessionId(value)) fail('DOMAIN_INVALID_ID', `Session ID 不合法：${String(value)}`, { type: 'session', value });
  return value;
}

export function isLegacyTurnId(value) {
  return isPathSafeId(value);
}
export const isTurnId = isLegacyTurnId;
export function assertTurnId(value) {
  if (!isLegacyTurnId(value)) fail('DOMAIN_INVALID_ID', `Turn ID 不合法：${String(value)}`, { type: 'turn', value });
  return value;
}

export function isMemberId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return false;
  if (!/^[A-Za-z0-9._-]+$/.test(value)) return false;
  return value !== '.' && value !== '..' && !value.includes('..');
}
export function assertMemberId(value) {
  if (!isMemberId(value)) fail('DOMAIN_INVALID_ID', `Member ID 不合法：${String(value)}`, { type: 'member', value });
  return value;
}

export function isLegacyRunId(value) {
  return typeof value === 'string' && LEGACY_RUN_RE.test(value);
}
export function isRunId(value) {
  return isCanonicalDomainId('run', value) || isLegacyRunId(value);
}

export function isLegacyStepId(value) {
  return typeof value === 'string' && LEGACY_STEP_RE.test(value);
}
export function isStepId(value) {
  return isCanonicalDomainId('step', value) || isLegacyStepId(value);
}

export function isTaskId(value) { return isCanonicalDomainId('task', value); }
export function isActionId(value) { return isCanonicalDomainId('action', value); }
export function isObservationId(value) { return isCanonicalDomainId('observation', value); }
export function isCheckpointId(value) { return isCanonicalDomainId('checkpoint', value); }
export function isArtifactId(value) { return isCanonicalDomainId('artifact', value); }
export function isInterruptionId(value) { return isCanonicalDomainId('interruption', value); }
export function isApprovalId(value) { return isCanonicalDomainId('approval', value); }
export function isResumeRequestId(value) { return isCanonicalDomainId('resume', value); }
export function isChildRequestId(value) { return isCanonicalDomainId('childreq', value); }

/** 事件 ID：新 evt-uuid 与旧 evt-... 均可识别；不属于 Core 对象 ID。 */
export function isEventId(value) {
  if (typeof value !== 'string') return false;
  if (isCanonicalDomainId('event', value)) return true;
  return value.length <= 160 && isPathSafeId(value) && LEGACY_EVENT_RE.test(value) && value.length > 4;
}

export function assertEventId(value) {
  if (!isEventId(value)) fail('DOMAIN_INVALID_ID', `Event ID 不合法：${String(value)}`, { type: 'event', value });
  return value;
}

/** 旧模型协议/工具调用 ID：允许任意非控制字符（最多 200 字符），但绝不等价于 actionId。 */
export function isProviderCallId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && PROVIDER_CALL_ID_RE.test(value);
}
export function assertProviderCallId(value) {
  if (!isProviderCallId(value)) fail('DOMAIN_INVALID_ID', `providerCallId 不合法：${String(value).slice(0, 80)}`, { type: 'providerCallId', value });
  return value;
}

/** 会话内消息稳定 ID（原 JSONL 的 _mid）：m-<正整数>，不是全局 ID。 */
export function isMessageId(value) {
  return typeof value === 'string' && value.length <= 40 && MESSAGE_ID_RE.test(value);
}
export function assertMessageId(value) {
  if (!isMessageId(value)) fail('DOMAIN_INVALID_ID', `Message ID 不合法：${String(value)}`, { type: 'message', value });
  return value;
}

/** Conversation Line ID：main 或旧 b-.../合法小写段；仅 Session 内唯一。 */
export function isLineId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return false;
  if (value === 'main') return true;
  return LINE_ID_RE.test(value) && !value.includes('..');
}
export function assertLineId(value) {
  if (!isLineId(value)) fail('DOMAIN_INVALID_ID', `Line ID 不合法：${String(value)}`, { type: 'line', value });
  return value;
}

/** Goal/Strategy/Plan 旧持久化 ID：保持既有 3~80 安全字符规则。 */
export function isLegacyGoalObjectId(value) {
  return typeof value === 'string' && LEGACY_GOAL_ID_RE.test(value) && !value.includes('..');
}
export function assertLegacyGoalObjectId(value, label = 'goalId') {
  if (!isLegacyGoalObjectId(value)) fail('DOMAIN_INVALID_ID', `${label} 不合法：${String(value)}`, { type: label, value });
  return value;
}

export const ID_VALIDATORS = Object.freeze({
  run: isRunId,
  task: isTaskId,
  step: isStepId,
  action: isActionId,
  observation: isObservationId,
  checkpoint: isCheckpointId,
  artifact: isArtifactId,
  interruption: isInterruptionId,
  approval: isApprovalId,
  resume: isResumeRequestId,
  childreq: isChildRequestId,
  event: isEventId,
  session: isSessionId,
  turn: isTurnId,
  member: isMemberId,
  message: isMessageId,
  line: isLineId,
  providerCallId: isProviderCallId,
});

export function isValidId(kind, value) {
  const validator = ID_VALIDATORS[kind];
  return typeof validator === 'function' ? Boolean(validator(value)) : false;
}
export const validateId = isValidId;

export function assertValidId(kind, value) {
  if (!Object.prototype.hasOwnProperty.call(ID_VALIDATORS, kind)) fail('DOMAIN_UNKNOWN_ID_TYPE', `未知 ID 类别：${String(kind)}`, { kind });
  if (!ID_VALIDATORS[kind](value)) fail('DOMAIN_INVALID_ID', `${kind} ID 不合法：${String(value)}`, { kind, value });
  return value;
}

/** 是否是可接受的领域 ID（新 UUID 或已声明的旧兼容格式）；不误判 callId 为 Action ID。 */
export function isDomainId(type, value) {
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(ID_PREFIXES, type)) return false;
  if (isCanonicalDomainId(type, value)) return true;
  return (type === 'run' && isLegacyRunId(value)) || (type === 'step' && isLegacyStepId(value));
}
export const isValidDomainId = isDomainId;

/** 所有允许旧 ID 的领域类型校验器。 */
export function assertDomainId(type, value) {
  assertTypeString(type);
  if (!isCanonicalDomainId(type, value) && !(type === 'run' && isLegacyRunId(value)) && !(type === 'step' && isLegacyStepId(value))) {
    fail('DOMAIN_INVALID_ID', `${type} ID 不合法：${String(value)}`, { type, value });
  }
  return value;
}
