// 旧持久化格式的纯兼容解析/映射（Phase 1）：只把旧结构读成领域视图，不写盘、不迁移、不双写。
// 关键边界：Session 历史不是 Conversation Line；Turn Journal 不是 Run；Tool Journal callId 不是 Action ID；
// Context State 不是 Checkpoint；Goal/Strategy/Plan 不会自动变成 Task。
import { DomainError } from './errors.mjs';
import {
  assertTurnId, assertMemberId, assertSessionId, assertLineId,
  isLegacyGoalObjectId, assertLegacyGoalObjectId, isLineId,
} from './ids.mjs';
import { assertJsonSerializable, isPlainJsonObject, isIsoTimestamp } from './entities.mjs';
import { TURN_STATUSES, ACTION_STATES, RUN_STATES, STEP_STATES, TASK_STATES } from './states.mjs';

export const LEGACY_DATA_MAP = Object.freeze({
  'kernel/<sid>.jsonl': 'Session Canonical History（原始消息与旧事件行，只追加）',
  'sessions/<sid>.conversation.json': 'Conversation State / Conversation Line Projection（不是 Session）',
  'sessions/<sid>.controls.jsonl': 'Conversation 控制审计事件',
  'turns/<sid>/<turnId>.json': 'Turn（Turn Journal 日志视图；不是 Run）',
  'turns/<sid>/tools/<turnId>.json': 'Tool Journal（旧工具调用记录；callId 只映射到 providerCallId）',
  'events/<sid>.jsonl': 'Legacy Event Envelope v1（可映射为 Domain Event，不重写旧文件）',
  'kernel/context/<sid>.json': 'Context State（压缩块/保护/版本；不是 Checkpoint）',
  'goals/*.json': 'Goal / Strategy / Plan（Task 的可选关联对象；不自动创建 Task）',
  'events/<sid>.jsonl (trace)': 'Trace 诊断视图（不是 Event Log / Checkpoint）',
});

function fail(code, message, details) { throw new DomainError(code, message, details); }

function plain(raw, label) {
  if (!isPlainJsonObject(raw)) fail('DOMAIN_ENTITY_INVALID', `${label} 必须是普通对象`, { entity: label });
  assertJsonSerializable(raw, label);
  return raw;
}

function clone(value) {
  assertJsonSerializable(value);
  return JSON.parse(JSON.stringify(value));
}

function optionalIso(raw, field, label) {
  if (raw[field] === undefined || raw[field] === null || raw[field] === '') return null;
  if (!isIsoTimestamp(raw[field])) fail('DOMAIN_INVALID_TIMESTAMP', `${label}.${field} 不是 ISO 时间`, { entity: label, field });
  return raw[field];
}

// ---------------- Tool Journal ----------------

export const LEGACY_TOOL_STATE_TO_ACTION = Object.freeze({
  prepared: 'authorized',
  dispatching: 'dispatching',
  dispatched: 'dispatched',
  result_received: 'dispatched',
  result_persisted: 'succeeded',
  not_dispatched: 'not_dispatched',
  failed_confirmed: 'failed_confirmed',
  cancel_requested: 'outcome_unknown',
  outcome_unknown: 'outcome_unknown',
});

/** 旧 Tool Journal 状态 → Action 状态；绝不静默把未知状态归一化为默认状态。 */
export function mapLegacyToolState(state, { status = '' } = {}) {
  if (typeof state !== 'string' || !Object.prototype.hasOwnProperty.call(LEGACY_TOOL_STATE_TO_ACTION, state)) {
    fail('DOMAIN_UNKNOWN_LEGACY_STATE', `未知 Tool Journal 状态：${String(state)}`, { state });
  }
  let mapped = LEGACY_TOOL_STATE_TO_ACTION[state];
  if (state === 'result_persisted' && (status === 'error' || status === 'failed')) mapped = 'failed_confirmed';
  if (!ACTION_STATES.includes(mapped)) fail('DOMAIN_INVALID_STATE', `映射后的 Action 状态不合法：${mapped}`, { state, mapped });
  return mapped;
}

/**
 * 解析旧工具日志文件结构；callId 保留为 providerCallId，不生成/替代 actionId。
 * 返回视图不影响磁盘旧文件；未识别字段全部保留在 journal / call 中。
 */
export function parseLegacyToolJournal(raw) {
  const data = plain(raw, 'LegacyToolJournal');
  const callsRaw = data.calls;
  if (!callsRaw || typeof callsRaw !== 'object' || Array.isArray(callsRaw)) {
    fail('DOMAIN_FIELD_TYPE', 'LegacyToolJournal.calls 必须是对象', { entity: 'LegacyToolJournal', field: 'calls' });
  }
  const calls = [];
  for (const [key, entry] of Object.entries(callsRaw)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail('DOMAIN_FIELD_TYPE', 'LegacyToolJournal.calls 条目必须是对象', { entity: 'LegacyToolJournal', field: key });
    }
    const callId = typeof entry.callId === 'string' && entry.callId !== '' ? entry.callId : key;
    if (typeof callId !== 'string' || callId === '') fail('DOMAIN_INVALID_ID', 'Tool Journal callId 不能为空', { field: 'callId' });
    const legacyState = entry.state;
    // 新 Tool Journal 可同时保存 actionId/actionState（例如预派发拒绝：Action not_dispatched，旧日志 failed_confirmed）。
    // 旧日志没有这些字段时仍走显式状态映射；有合法 actionState 时优先保留执行层的精确 Action 状态。
    const hasStoredActionState = typeof entry.actionState === 'string' && ACTION_STATES.includes(entry.actionState);
    const actionState = hasStoredActionState ? entry.actionState : mapLegacyToolState(legacyState, { status: entry.status });
    const copy = clone(entry);
    calls.push({
      ...copy,
      callId,
      providerCallId: callId,
      legacyState,
      actionState,
    });
  }
  return {
    format: 'tool-journal-v1',
    turnId: data.turnId ?? null,
    memberId: data.memberId ?? null,
    sessionId: data.sessionId ?? null,
    status: data.status ?? null,
    calls,
    journal: clone(data),
  };
}

// ---------------- Turn Journal ----------------

/** 解析旧 Turn Journal；状态只保留 Turn 语义，原文件字段和未知扩展不丢弃。 */
export function parseLegacyTurnJournal(raw) {
  const data = plain(raw, 'LegacyTurnJournal');
  if (typeof data.turnId !== 'string' || data.turnId === '') {
    fail('DOMAIN_REQUIRED_FIELD', 'LegacyTurnJournal.turnId 必填', { entity: 'LegacyTurnJournal', field: 'turnId' });
  }
  assertTurnId(data.turnId);
  if (data.memberId !== undefined && data.memberId !== null) assertMemberId(data.memberId);
  if (data.sessionId !== undefined && data.sessionId !== null) assertSessionId(data.sessionId);
  if (typeof data.status !== 'string' || !TURN_STATUSES.includes(data.status)) {
    fail('TURN_UNKNOWN_STATE', `LegacyTurnJournal.status 未知：${String(data.status)}`, { entity: 'LegacyTurnJournal', field: 'status', value: data.status });
  }
  const pendingCalls = Array.isArray(data.pendingCalls) ? clone(data.pendingCalls) : [];
  const completedCalls = Array.isArray(data.completedCalls) ? clone(data.completedCalls) : [];
  const interruptedCalls = Array.isArray(data.interruptedCalls) ? clone(data.interruptedCalls) : [];
  return {
    format: 'turn-journal-v1',
    journal: clone(data),
    turnId: data.turnId,
    memberId: data.memberId ?? null,
    sessionId: data.sessionId ?? null,
    status: data.status,
    phase: data.phase ?? null,
    startedAt: optionalIso(data, 'startedAt', 'LegacyTurnJournal'),
    finishedAt: optionalIso(data, 'finishedAt', 'LegacyTurnJournal'),
    pendingCalls,
    completedCalls,
    interruptedCalls,
    usage: data.usage ? clone(data.usage) : null,
    // 兼容视图：Turn 不是 Run；这里只提供 Turn 基本属性，完整日志仍在 journal。
    turn: {
      turnId: data.turnId,
      memberId: data.memberId ?? null,
      sessionId: data.sessionId ?? null,
      startedAt: data.startedAt ?? null,
      finishedAt: data.finishedAt ?? null,
      status: data.status,
      mode: data.mode ?? 'normal',
    },
  };
}

// ---------------- Conversation State / Line ----------------

/** 读取旧 Conversation State 与 Conversation Line 视图；不把它映射成 Session 对象。 */
export function parseLegacyConversationState(raw, fallbackSessionId = null) {
  const data = plain(raw, 'LegacyConversationState');
  const linesRaw = data.lines && typeof data.lines === 'object' && !Array.isArray(data.lines) ? data.lines : {};
  const lines = {};
  for (const [id, line] of Object.entries(linesRaw)) {
    if (!line || typeof line !== 'object' || Array.isArray(line)) {
      fail('DOMAIN_FIELD_TYPE', `Conversation Line ${id} 必须是对象`, { entity: 'ConversationLine', field: id });
    }
    if (!isLineId(id)) fail('DOMAIN_INVALID_ID', `Conversation Line id 不合法：${id}`, { entity: 'ConversationLine', field: 'id', value: id });
    if (line.id !== undefined && line.id !== id) fail('DOMAIN_FIELD_VALUE', `Conversation Line ${id} 的 id 字段不一致`, { entity: 'ConversationLine', field: 'id' });
    if (line.baseRefs !== undefined && (!Array.isArray(line.baseRefs) || line.baseRefs.some((n) => !Number.isInteger(n) || n < 0))) {
      fail('DOMAIN_FIELD_TYPE', `Conversation Line ${id}.baseRefs 必须是非负整数数组`, { entity: 'ConversationLine', field: 'baseRefs' });
    }
    if (line.startIndex !== undefined && (!Number.isInteger(line.startIndex) || line.startIndex < 0)) {
      fail('DOMAIN_FIELD_TYPE', `Conversation Line ${id}.startIndex 必须是非负整数`, { entity: 'ConversationLine', field: 'startIndex' });
    }
    if (line.parentLineId !== undefined && line.parentLineId !== null && !isLineId(line.parentLineId)) {
      fail('DOMAIN_INVALID_ID', `Conversation Line ${id}.parentLineId 不合法`, { entity: 'ConversationLine', field: 'parentLineId' });
    }
    lines[id] = clone({ id, ...line });
  }
  if (Object.keys(lines).length === 0) {
    fail('DOMAIN_REQUIRED_FIELD', 'LegacyConversationState 至少需要一条 Conversation Line', { entity: 'LegacyConversationState' });
  }
  const activeLineId = typeof data.activeLineId === 'string' && lines[data.activeLineId]
    ? data.activeLineId
    : (lines.main ? 'main' : Object.keys(lines)[0] ?? null);
  const sessionId = data.sessionId ?? fallbackSessionId;
  return {
    format: 'conversation-state',
    version: data.v ?? 1,
    sessionId,
    activeLineId,
    lines,
    state: clone(data),
    // 显式标记概念边界：Conversation State 属于 Session 内部的分支投影，不是 Session 身份。
    isSession: false,
    isConversationLineProjection: true,
  };
}

/** 单条 Conversation Line 的兼容读取（不修改原数据）。 */
export function parseLegacyConversationLine(rawLine) {
  const line = plain(rawLine, 'ConversationLine');
  if (typeof line.id !== 'string') fail('DOMAIN_REQUIRED_FIELD', 'ConversationLine.id 必填', { entity: 'ConversationLine', field: 'id' });
  assertLineId(line.id);
  return {
    format: 'conversation-line',
    id: line.id,
    parentLineId: line.parentLineId ?? null,
    forkMessageId: line.forkMessageId ?? null,
    forkIndex: Number.isInteger(line.forkIndex) ? line.forkIndex : null,
    title: typeof line.title === 'string' ? line.title : '',
    createdAt: line.createdAt ?? null,
    status: line.status === 'deleted' ? 'deleted' : 'active',
    baseRefs: Array.isArray(line.baseRefs) ? [...line.baseRefs] : [],
    startIndex: Number.isInteger(line.startIndex) ? line.startIndex : 0,
    line: clone(line),
  };
}

// ---------------- Context State ----------------

/** 解析旧 Context State（压缩块/保护/版本）；它不是 Checkpoint，不能直接当成恢复快照。 */
export function parseLegacyContextState(raw, fallbackSessionId = null) {
  const data = plain(raw, 'LegacyContextState');
  const blocksRaw = data.blocks === undefined ? [] : data.blocks;
  if (!Array.isArray(blocksRaw)) fail('DOMAIN_FIELD_TYPE', 'LegacyContextState.blocks 必须是数组', { entity: 'LegacyContextState', field: 'blocks' });
  const blocks = blocksRaw.map((block, index) => {
    if (!block || typeof block !== 'object' || Array.isArray(block) || typeof block.blockId !== 'string' || block.blockId === '') {
      fail('DOMAIN_FIELD_TYPE', `LegacyContextState.blocks[${index}].blockId 必填`, { entity: 'LegacyContextState', field: `blocks[${index}]` });
    }
    return { ...clone(block), branchId: block.branchId ?? 'main' };
  });
  if (data.pins !== undefined && !Array.isArray(data.pins)) fail('DOMAIN_FIELD_TYPE', 'LegacyContextState.pins 必须是数组', { entity: 'LegacyContextState', field: 'pins' });
  if (data.versions !== undefined && !Array.isArray(data.versions)) fail('DOMAIN_FIELD_TYPE', 'LegacyContextState.versions 必须是数组', { entity: 'LegacyContextState', field: 'versions' });
  if (data.branches !== undefined && (!data.branches || typeof data.branches !== 'object' || Array.isArray(data.branches))) {
    fail('DOMAIN_FIELD_TYPE', 'LegacyContextState.branches 必须是对象', { entity: 'LegacyContextState', field: 'branches' });
  }
  return {
    format: 'context-state',
    version: data.v ?? null,
    sessionId: data.sessionId ?? fallbackSessionId,
    branchId: data.branchId ?? 'main',
    branches: data.branches ? clone(data.branches) : { main: { id: 'main' } },
    blocks,
    pins: Array.isArray(data.pins) ? clone(data.pins) : [],
    versions: Array.isArray(data.versions) ? clone(data.versions) : [],
    activeVersion: Number.isInteger(data.activeVersion) ? data.activeVersion : 0,
    state: clone(data),
    isCheckpoint: false,
  };
}

// ---------------- Goal / Strategy / Plan → Task 引用 ----------------

/**
 * 从旧 Goal 数据提取可放进 Task 的引用字段；不会创建 Task，也不代表 Goal 自动成为 Task。
 * 普通问答没有 Task；只有明确创建 Task 时才由调用方选择是否引用这些 ID/revision。
 */
export function legacyGoalRefs(goal, { planId = null } = {}) {
  const data = plain(goal, 'LegacyGoal');
  const goalId = assertLegacyGoalObjectId(data.id, 'goalId');
  const goalRevision = Number.isInteger(data.revision) && data.revision > 0 ? data.revision : 1;
  const plans = Array.isArray(data.plans) ? data.plans : [];
  const plan = planId
    ? plans.find((item) => item && item.id === planId)
    : (plans.find((item) => item && item.approved === true) ?? (plans.length ? plans[plans.length - 1] : null));
  const strategyId = typeof data.selectedStrategyId === 'string' && isLegacyGoalObjectId(data.selectedStrategyId)
    ? data.selectedStrategyId
    : null;
  const planRefId = plan && typeof plan.id === 'string' && isLegacyGoalObjectId(plan.id) ? plan.id : null;
  const planRevision = plan && Number.isInteger(plan.revision) && plan.revision > 0 ? plan.revision : null;
  return { goalId, goalRevision, strategyId, planId: planRefId, planRevision };
}

export function assertConsistentLegacyMappings() {
  // 供测试/启动前自检：状态映射只落入 Action 合法状态，不静默归一化未知值。
  for (const value of Object.values(LEGACY_TOOL_STATE_TO_ACTION)) {
    if (!ACTION_STATES.includes(value)) fail('DOMAIN_INVALID_STATE', `映射表包含非法 Action 状态：${value}`);
  }
  for (const state of TURN_STATUSES) {
    if (typeof state !== 'string') fail('DOMAIN_INVALID_STATE', 'Turn 状态表包含非字符串');
  }
  for (const list of [RUN_STATES, STEP_STATES, TASK_STATES]) {
    if (!Array.isArray(list) || list.length === 0) fail('DOMAIN_INVALID_STATE', '状态表为空');
  }
  return true;
}
