// 领域状态机：Run / Step / Action / Task 与旧 Turn Journal 状态的唯一权威定义。
// 所有转换都是纯函数：不修改输入对象，非法状态/转换返回可识别错误，不把未知状态静默归一化。
import { DomainError } from './errors.mjs';

function freezeList(list) { return Object.freeze([...list]); }
function freezeMap(map) {
  const out = {};
  for (const [key, value] of Object.entries(map)) out[key] = freezeList(value);
  return Object.freeze(out);
}

export const RUN_STATES = freezeList(['created', 'queued', 'running', 'waiting', 'interrupted', 'cancelling', 'completed', 'failed', 'cancelled']);
export const RUN_KINDS = freezeList(['primary', 'child', 'recovery']);
export const SESSION_MODES = freezeList(['normal', 'research_plan']);
export const RESEARCH_STAGES = freezeList(['research', 'planning']);
export const OBSERVATION_KINDS = freezeList(['action_result', 'execution_error', 'user_input', 'approval_decision', 'external_event', 'unknown_outcome', 'child_result']);
export const RUN_WAITING_REASONS = freezeList(['user_input', 'approval', 'external_action', 'child_run', 'outcome_reconciliation']);
export const RUN_TERMINAL_STATES = freezeList(['completed', 'failed', 'cancelled']);
export const RUN_TRANSITIONS = freezeMap({
  created: ['queued', 'running', 'cancelled', 'failed'],
  queued: ['running', 'cancelled', 'failed', 'interrupted'],
  running: ['waiting', 'cancelling', 'completed', 'failed', 'interrupted'],
  waiting: ['running', 'cancelling', 'failed', 'interrupted'],
  interrupted: ['queued', 'running', 'cancelled'],
  cancelling: ['cancelled', 'failed', 'interrupted'],
  completed: [],
  failed: [],
  cancelled: [],
});

export const STEP_STATES = freezeList(['pending', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'skipped']);
export const STEP_KINDS = freezeList(['model_generation', 'action_execution', 'waiting', 'aggregation']);
export const STEP_TERMINAL_STATES = freezeList(['completed', 'failed', 'cancelled', 'skipped']);
export const STEP_TRANSITIONS = freezeMap({
  pending: ['running', 'waiting', 'skipped', 'cancelled'],
  running: ['waiting', 'completed', 'failed', 'cancelled'],
  waiting: ['running', 'completed', 'failed', 'cancelled', 'skipped'],
  completed: [],
  failed: [],
  cancelled: [],
  skipped: [],
});

export const ACTION_STATES = freezeList([
  'proposed', 'awaiting_approval', 'authorized', 'dispatching', 'dispatched',
  'succeeded', 'failed_confirmed', 'not_dispatched', 'outcome_unknown', 'cancelled',
]);
export const ACTION_KINDS = freezeList(['tool_call', 'external_action']);
export const ACTION_TERMINAL_STATES = freezeList(['succeeded', 'failed_confirmed', 'not_dispatched', 'cancelled']);
export const ACTION_FROZEN_STATES = freezeList(['outcome_unknown']);
export const ACTION_TRANSITIONS = freezeMap({
  proposed: ['awaiting_approval', 'authorized', 'cancelled', 'not_dispatched'],
  awaiting_approval: ['authorized', 'cancelled', 'not_dispatched'],
  authorized: ['dispatching', 'cancelled', 'not_dispatched'],
  dispatching: ['dispatched', 'failed_confirmed', 'outcome_unknown'],
  dispatched: ['succeeded', 'failed_confirmed', 'outcome_unknown'],
  outcome_unknown: ['succeeded', 'failed_confirmed', 'not_dispatched', 'cancelled'],
  succeeded: [],
  failed_confirmed: [],
  not_dispatched: [],
  cancelled: [],
});

export const TASK_STATES = freezeList(['planned', 'active', 'blocked', 'completed', 'failed', 'cancelled', 'archived']);
export const TASK_TERMINAL_STATES = freezeList(['completed', 'failed', 'cancelled', 'archived']);
export const TASK_ARCHIVABLE_STATES = freezeList(['planned', 'active', 'blocked', 'completed', 'failed', 'cancelled']);
export const TASK_TRANSITIONS = freezeMap({
  planned: ['active', 'cancelled', 'archived'],
  active: ['blocked', 'completed', 'failed', 'cancelled'],
  blocked: ['active', 'failed', 'cancelled'],
  completed: ['archived'],
  failed: ['archived'],
  cancelled: ['archived'],
  archived: [],
});

/** 旧 Turn Journal 状态保持自身枚举；它不是 Run 状态。 */
export const TURN_STATUSES = freezeList(['running', 'completed', 'failed', 'cancelled', 'interrupted']);

export const STATE_MACHINES = Object.freeze({
  run: Object.freeze({ states: RUN_STATES, transitions: RUN_TRANSITIONS, terminal: RUN_TERMINAL_STATES }),
  step: Object.freeze({ states: STEP_STATES, transitions: STEP_TRANSITIONS, terminal: STEP_TERMINAL_STATES }),
  action: Object.freeze({ states: ACTION_STATES, transitions: ACTION_TRANSITIONS, terminal: ACTION_TERMINAL_STATES }),
  task: Object.freeze({ states: TASK_STATES, transitions: TASK_TRANSITIONS, terminal: TASK_TERMINAL_STATES }),
});

function fail(code, message, details) {
  throw new DomainError(code, message, details);
}

function machineOf(kind) {
  const machine = STATE_MACHINES[kind];
  if (!machine) fail('DOMAIN_UNKNOWN_STATE_KIND', `未知状态机：${String(kind)}`, { kind });
  return machine;
}

export function isKnownState(kind, state) {
  const machine = STATE_MACHINES[kind];
  return Boolean(machine && typeof state === 'string' && machine.states.includes(state));
}

export function assertKnownState(kind, state) {
  const machine = machineOf(kind);
  if (typeof state !== 'string' || !machine.states.includes(state)) {
    fail(`${kind.toUpperCase()}_UNKNOWN_STATE`, `${kind} 状态未知：${String(state)}`, { kind, state });
  }
  return state;
}

export function isTerminalState(kind, state) {
  const machine = machineOf(kind);
  return machine.terminal.includes(state);
}

export function isWaitingReason(value) {
  return typeof value === 'string' && RUN_WAITING_REASONS.includes(value);
}

export function assertWaitingReason(value) {
  if (!isWaitingReason(value)) fail('RUN_WAITING_REASON_INVALID', `waitingReason 不合法：${String(value)}`, { waitingReason: value });
  return value;
}

/** waitingReason 必须且只能与 Run 的 waiting 状态同时出现。 */
export function validateRunWaitingReason(status, waitingReason) {
  assertKnownState('run', status);
  const present = waitingReason !== undefined && waitingReason !== null && waitingReason !== '';
  if (status === 'waiting') {
    if (!present) fail('RUN_WAITING_REASON_REQUIRED', 'Run 为 waiting 时必须提供 waitingReason', { status });
    assertWaitingReason(waitingReason);
  } else if (present) {
    fail('RUN_WAITING_REASON_MISMATCH', `Run 状态为 ${status} 时不能有 waitingReason`, { status, waitingReason });
  }
  return true;
}

function rawStatus(input) {
  return typeof input === 'string' ? input : input?.status;
}

function transitionDetail(kind, from, to, options = {}) {
  const machine = machineOf(kind);
  assertKnownState(kind, from);
  assertKnownState(kind, to);
  if (from === to) return { ok: false, code: `${kind.toUpperCase()}_ILLEGAL_TRANSITION`, reason: 'same_state' };
  if (kind === 'action' && from === 'outcome_unknown' && ['dispatched', 'dispatching', 'authorized', 'awaiting_approval', 'proposed'].includes(to)) {
    return { ok: false, code: 'ACTION_OUTCOME_UNKNOWN_NO_REDISPATCH', reason: 'no_redispatch' };
  }
  const allowed = machine.transitions[from] ?? [];
  if (!allowed.includes(to)) return { ok: false, code: `${kind.toUpperCase()}_ILLEGAL_TRANSITION`, reason: 'not_allowed' };
  if (kind === 'run') {
    if (to === 'waiting') {
      const reason = options.waitingReason ?? (options.statusObject?.waitingReason ?? null);
      if (!reason) return { ok: false, code: 'RUN_WAITING_REASON_REQUIRED', reason: 'waiting_reason_required' };
      if (!isWaitingReason(reason)) return { ok: false, code: 'RUN_WAITING_REASON_INVALID', reason: 'waiting_reason_invalid' };
    } else if (options.waitingReason !== undefined && options.waitingReason !== null && options.waitingReason !== '') {
      return { ok: false, code: 'RUN_WAITING_REASON_MISMATCH', reason: 'unexpected_waiting_reason' };
    }
    if (from === 'interrupted' && options.resume !== true) {
      return { ok: false, code: 'RUN_RESUME_REQUIRES_EXPLICIT', reason: 'resume_required' };
    }
  }
  if (kind === 'action' && from === 'outcome_unknown') {
    if (options.verified !== true) {
      return { ok: false, code: 'ACTION_OUTCOME_UNKNOWN_REQUIRES_VERIFICATION', reason: 'verification_required' };
    }
    // 即使人工核实，也绝不回到 dispatched/authorized 等会重新派发的状态。
    if (['dispatching', 'dispatched', 'authorized', 'awaiting_approval', 'proposed'].includes(to)) {
      return { ok: false, code: 'ACTION_OUTCOME_UNKNOWN_NO_REDISPATCH', reason: 'no_redispatch' };
    }
  }
  return { ok: true, code: null, reason: null };
}

function detailOrFail(kind, from, to, options) {
  const detail = transitionDetail(kind, from, to, options);
  if (!detail.ok) {
    fail(detail.code, `${kind} 不能从 ${String(from)} 转到 ${String(to)}（${detail.reason}）`, {
      kind, from, to, reason: detail.reason, ...(options?.waitingReason ? { waitingReason: options.waitingReason } : {}),
    });
  }
  return true;
}

export function canTransition(kind, from, to, options = {}) {
  if (!STATE_MACHINES[kind]) return false;
  const source = rawStatus(from);
  if (!isKnownState(kind, source) || !isKnownState(kind, to)) return false;
  const opts = options && typeof options === 'object' ? { ...options, statusObject: typeof from === 'object' ? from : null } : {};
  return transitionDetail(kind, source, to, opts).ok;
}

export function canTransitionRun(from, to, options = {}) { return canTransition('run', from, to, options); }
export function canTransitionStep(from, to, options = {}) { return canTransition('step', from, to, options); }
export function canTransitionAction(from, to, options = {}) { return canTransition('action', from, to, options); }
export function canTransitionTask(from, to, options = {}) { return canTransition('task', from, to, options); }

export function assertTransition(kind, from, to, options = {}) {
  const opts = options && typeof options === 'object' ? { ...options, statusObject: typeof from === 'object' ? from : null } : {};
  return detailOrFail(kind, rawStatus(from), to, opts);
}
export function assertRunTransition(from, to, options = {}) { return assertTransition('run', from, to, options); }
export function assertStepTransition(from, to, options = {}) { return assertTransition('step', from, to, options); }
export function assertActionTransition(from, to, options = {}) { return assertTransition('action', from, to, options); }
export function assertTaskTransition(from, to, options = {}) { return assertTransition('task', from, to, options); }

function assertPlainObject(value, kind) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('DOMAIN_ENTITY_INVALID', `${kind} 必须是对象`, { kind });
  }
}

function atOf(options) {
  const at = options?.at;
  if (at === undefined || at === null) return new Date().toISOString();
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) {
    fail('DOMAIN_INVALID_TIMESTAMP', `转换时间不是 ISO 时间：${String(at)}`, { at });
  }
  return at;
}

function applyTransition(kind, entity, to, options = {}) {
  assertPlainObject(entity, kind);
  const from = entity.status;
  const opts = options && typeof options === 'object' ? options : {};
  detailOrFail(kind, from, to, { ...opts, statusObject: entity });
  const at = atOf(opts);
  const next = { ...entity, status: to };
  if (kind === 'run') {
    if (to === 'running' && !next.startedAt) next.startedAt = at;
    if (to === 'waiting') next.waitingReason = opts.waitingReason;
    else if (from === 'waiting' || 'waitingReason' in next) next.waitingReason = null;
    if (opts.error !== undefined) next.error = opts.error;
    if (RUN_TERMINAL_STATES.includes(to)) next.finishedAt = next.finishedAt ?? at;
    if (from === 'interrupted' && (to === 'queued' || to === 'running')) next.finishedAt = null;
  } else if (kind === 'step') {
    if (to === 'running' && !next.startedAt) next.startedAt = at;
    if (STEP_TERMINAL_STATES.includes(to)) next.finishedAt = next.finishedAt ?? at;
  } else if (kind === 'action') {
    if ((to === 'dispatching' || to === 'dispatched' || to === 'succeeded' || to === 'failed_confirmed' || to === 'outcome_unknown') && !next.startedAt) next.startedAt = at;
    if (to === 'dispatching' && !next.createdAt) next.createdAt = at;
    if (to === 'dispatched') next.dispatchedAt = next.dispatchedAt ?? at;
    if (ACTION_TERMINAL_STATES.includes(to)) next.finishedAt = next.finishedAt ?? at;
  } else if (kind === 'task') {
    next.updatedAt = at;
  }
  return next;
}

export function transition(kind, entity, to, options = {}) { return applyTransition(kind, entity, to, options); }
export function transitionRun(entity, to, options = {}) { return applyTransition('run', entity, to, options); }
export function transitionStep(entity, to, options = {}) { return applyTransition('step', entity, to, options); }
export function transitionAction(entity, to, options = {}) { return applyTransition('action', entity, to, options); }
export function transitionTask(entity, to, options = {}) { return applyTransition('task', entity, to, options); }

/** 状态转换图（文档/测试可读的纯数据；不返回可变内部数组）。 */
export function transitionTable(kind) {
  const machine = machineOf(kind);
  const out = {};
  for (const state of machine.states) out[state] = [...(machine.transitions[state] ?? [])];
  return out;
}

export function statesFor(kind) { return [...machineOf(kind).states]; }
export function terminalStatesFor(kind) { return [...machineOf(kind).terminal]; }
