// Legacy Event Adapter：把 Runtime 事件适配到现有面板/历史消费者，保持 NDJSON / SSE 协议兼容。
// 不是 Event Store：不落盘、不持久化领域事件；只做字段适配与保守的兼容默认值。
import { DomainError } from '../domain/errors.mjs';

const TOOL_EVENT_TYPES = new Set(['tool_pending', 'tool_call', 'tool_result']);

function fail(code, message, details) { throw new DomainError(code, message, details); }

/**
 * 纯映射：Runtime event -> 旧协议事件。
 * 保留旧消费者字段（callId/status/step 等）并附带新领域字段（actionId/observationId/providerCallId）。
 * callId 只来自 providerCallId 或已有旧 callId；绝不从 actionId 回填。
 */
export function runtimeEventToLegacy(event = {}, defaults = {}) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    fail('DOMAIN_ENTITY_INVALID', 'Runtime event 必须是普通对象', { entity: 'RuntimeEvent' });
  }
  const out = { ...event };
  if (defaults.turnId && out.turnId === undefined) out.turnId = defaults.turnId;
  if (defaults.runId && out.runId === undefined) out.runId = defaults.runId;
  if (defaults.sessionId && out.sessionId === undefined) out.sessionId = defaults.sessionId;
  // 兼容旧事件：旧 callId 就是 provider/tool 调用 ID；新事件显式传 providerCallId。
  // actionId 与 callId 是两套语义：如果旧 callId 位置被错误填了 actionId，先拒绝它，不能当 providerCallId。
  if (typeof out.callId === 'string' && out.callId !== ''
    && (typeof out.actionId !== 'string' || out.callId !== out.actionId)) {
    if (out.providerCallId === undefined) out.providerCallId = out.callId;
  }
  const validProvider = typeof out.providerCallId === 'string' && out.providerCallId !== ''
    && (typeof out.actionId !== 'string' || out.providerCallId !== out.actionId);
  if (validProvider) {
    out.callId = out.providerCallId;
  } else if (out.actionId !== undefined && out.actionId !== null) {
    // 永远不允许旧 callId 变成 actionId 的镜像。
    out.callId = null;
  }
  if (TOOL_EVENT_TYPES.has(out.type) && out.callId === undefined) {
    // 没有 providerCallId 时也不能拿 actionId 冒充旧 callId。
    out.callId = validProvider ? out.providerCallId : null;
  }
  return out;
}

/** 给现有 emit 套上兼容适配器；只转发适配后的普通对象事件。 */
export function createLegacyEventAdapter({ emit, runId = null, turnId = null, sessionId = null, memberId = null } = {}) {
  if (typeof emit !== 'function') fail('DOMAIN_REQUIRED_FIELD', 'LegacyEventAdapter.emit 必填', { field: 'emit' });
  const defaults = {
    ...(memberId ? { memberId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(turnId ? { turnId } : {}),
    ...(runId ? { runId } : {}),
  };
  const adapter = {
    defaults,
    map(event) { return runtimeEventToLegacy(event, defaults); },
    emit(event) {
      const mapped = runtimeEventToLegacy(event, defaults);
      emit(mapped);
      return mapped;
    },
    emitStatus(phase, extra = {}) {
      const event = { type: 'status', phase, ...(extra && typeof extra === 'object' ? extra : {}) };
      adapter.emit(event);
      return event;
    },
  };
  return adapter;
}

export function legacyEventFields(event = {}) {
  const mapped = runtimeEventToLegacy(event);
  return {
    type: mapped.type,
    callId: mapped.callId ?? null,
    providerCallId: mapped.providerCallId ?? null,
    actionId: mapped.actionId ?? null,
    observationId: mapped.observationId ?? null,
    runId: mapped.runId ?? null,
    stepId: mapped.stepId ?? null,
    turnId: mapped.turnId ?? null,
    step: mapped.step ?? null,
  };
}
