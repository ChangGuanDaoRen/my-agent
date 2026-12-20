// RunContext / Invocation Context：一次 Run 与一次请求调用生命周期内的显式上下文（invocation-scoped）。
// 不保存当前消息、循环计数或队列业务状态；不读取可变全局 Session/Turn/emitter。
// AsyncLocalStorage 只承载「当前异步调用链」的显式 invocation 上下文，供共享 Runtime 的动态 getter /
// 事件路由使用；不同 Session 并发时各自独立，不是全局变量。
import { AsyncLocalStorage } from 'node:async_hooks';
import { DomainError } from '../domain/errors.mjs';
import { assertMemberId, assertSessionId, assertTurnId, assertDomainId } from '../domain/ids.mjs';
import { isIsoTimestamp } from '../domain/entities.mjs';
import { SESSION_MODES, RESEARCH_STAGES } from '../domain/states.mjs';
import { PERMISSION_LEVELS } from '../permissions.mjs';

const invocationStorage = new AsyncLocalStorage();

function fail(code, message, details) { throw new DomainError(code, message, details); }

function recentIso(value, now) {
  const at = value ?? (typeof now === 'function' ? now() : now) ?? new Date().toISOString();
  if (!isIsoTimestamp(at)) fail('DOMAIN_INVALID_TIMESTAMP', `RunContext.startedAt 不是 ISO 时间：${String(at)}`);
  return at;
}

/** 建立一次 Run 的独立上下文；Session/Turn/Run/权限档位均来自显式参数。 */
export function createRunContext(input = {}, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('DOMAIN_ENTITY_INVALID', 'RunContext 必须是普通对象', { entity: 'RunContext' });
  }
  const memberId = assertMemberId(input.memberId);
  const sessionId = assertSessionId(input.sessionId);
  const turnId = assertTurnId(input.turnId);
  const runId = assertDomainId('run', input.runId);
  const taskId = input.taskId === undefined || input.taskId === null || input.taskId === '' ? null : assertDomainId('task', input.taskId);
  const requestId = input.requestId === undefined || input.requestId === null || input.requestId === '' ? null : String(input.requestId);
  const permissionLevel = input.permissionLevel;
  if (!PERMISSION_LEVELS.includes(permissionLevel)) {
    fail('DOMAIN_FIELD_VALUE', `RunContext.permissionLevel 不合法：${String(permissionLevel)}`, { field: 'permissionLevel' });
  }
  const sessionMode = input.sessionMode === undefined || input.sessionMode === null || input.sessionMode === '' ? 'normal' : input.sessionMode;
  if (!SESSION_MODES.includes(sessionMode)) {
    fail('DOMAIN_FIELD_VALUE', `RunContext.sessionMode 不合法：${String(sessionMode)}`, { field: 'sessionMode' });
  }
  const researchStage = input.researchStage === undefined || input.researchStage === null || input.researchStage === '' ? null : input.researchStage;
  if (researchStage !== null && !RESEARCH_STAGES.includes(researchStage)) {
    fail('DOMAIN_FIELD_VALUE', `RunContext.researchStage 不合法：${String(researchStage)}`, { field: 'researchStage' });
  }
  if (researchStage !== null && sessionMode !== 'research_plan') {
    fail('DOMAIN_FIELD_VALUE', 'RunContext.researchStage 只能属于 research_plan 会话模式', { field: 'researchStage' });
  }
  const model = input.model ?? input.llm;
  if (!model || typeof model !== 'object' || Array.isArray(model)) {
    fail('DOMAIN_REQUIRED_FIELD', 'RunContext.model 必填', { entity: 'RunContext', field: 'model' });
  }
  const emit = input.emit;
  if (typeof emit !== 'function') fail('DOMAIN_REQUIRED_FIELD', 'RunContext.emit 必须是函数', { entity: 'RunContext', field: 'emit' });
  const signal = input.signal ?? null;
  if (signal !== null && (typeof signal !== 'object' || typeof signal.aborted !== 'boolean')) {
    fail('DOMAIN_FIELD_TYPE', 'RunContext.signal 必须是 AbortSignal 或 null', { field: 'signal' });
  }
  const ownerEpoch = input.ownerEpoch === undefined || input.ownerEpoch === null ? null : input.ownerEpoch;
  if (ownerEpoch !== null && (!Number.isInteger(ownerEpoch) || ownerEpoch <= 0)) {
    fail('DOMAIN_FIELD_VALUE', `RunContext.ownerEpoch 不合法：${String(ownerEpoch)}`, { field: 'ownerEpoch' });
  }
  const ownerId = typeof input.ownerId === 'string' && input.ownerId.trim() !== '' ? input.ownerId : null;
  const createdAt = recentIso(input.startedAt, options.now);
  const context = {
    memberId,
    sessionId,
    turnId,
    runId,
    taskId,
    requestId,
    ownerId,
    ownerEpoch,
    permissionLevel,
    sessionMode,
    researchStage,
    executionContext: input.executionContext ?? null,
    runtime: input.runtime ?? null,
    model,
    signal,
    emit,
    startedAt: createdAt,
    member: input.member ?? null,
    memberDir: input.memberDir ?? '',
    // 捕获本次调用的 Session ID，绝不从全局变量读取。
    getSessionId: () => context.sessionId,
  };
  return context;
}

/** 把当前 Run 新建/注入的 runtime 绑定到上下文（仅构造阶段调用）。 */
export function bindRunContextRuntime(context, runtime) {
  assertRunContext(context, { allowNullRuntime: true });
  if (!runtime || typeof runtime !== 'object') fail('DOMAIN_REQUIRED_FIELD', 'RunContext.runtime 必须是对象', { field: 'runtime' });
  context.runtime = runtime;
  return context;
}

export function assertRunContext(context, { allowNullRuntime = false } = {}) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) {
    fail('DOMAIN_ENTITY_INVALID', 'RunContext 必须是普通对象', { entity: 'RunContext' });
  }
  assertMemberId(context.memberId);
  assertSessionId(context.sessionId);
  assertTurnId(context.turnId);
  assertDomainId('run', context.runId);
  if (context.taskId !== null && context.taskId !== undefined) assertDomainId('task', context.taskId);
  if (context.ownerEpoch !== null && context.ownerEpoch !== undefined && (!Number.isInteger(context.ownerEpoch) || context.ownerEpoch <= 0)) {
    fail('DOMAIN_FIELD_VALUE', 'RunContext.ownerEpoch 不合法', { field: 'ownerEpoch' });
  }
  if (!PERMISSION_LEVELS.includes(context.permissionLevel)) fail('DOMAIN_FIELD_VALUE', 'RunContext.permissionLevel 不合法');
  if (!SESSION_MODES.includes(context.sessionMode)) fail('DOMAIN_FIELD_VALUE', 'RunContext.sessionMode 不合法');
  if (context.researchStage !== null && context.researchStage !== undefined) {
    if (!RESEARCH_STAGES.includes(context.researchStage)) fail('DOMAIN_FIELD_VALUE', 'RunContext.researchStage 不合法');
    if (context.sessionMode !== 'research_plan') fail('DOMAIN_FIELD_VALUE', 'RunContext.researchStage 只能属于 research_plan 会话模式');
  }
  if (!allowNullRuntime && (!context.runtime || typeof context.runtime !== 'object')) {
    fail('DOMAIN_REQUIRED_FIELD', 'RunContext.runtime 必填', { field: 'runtime' });
  }
  if (!context.model || typeof context.model !== 'object') fail('DOMAIN_REQUIRED_FIELD', 'RunContext.model 必填', { field: 'model' });
  if (typeof context.emit !== 'function') fail('DOMAIN_REQUIRED_FIELD', 'RunContext.emit 必须是函数', { field: 'emit' });
  if (typeof context.getSessionId !== 'function' || context.getSessionId() !== context.sessionId) {
    fail('DOMAIN_FIELD_VALUE', 'RunContext.getSessionId 必须捕获本上下文 Session ID', { field: 'getSessionId' });
  }
  return context;
}

/** 用显式 Session ID 获取捕获 getter 的 factory（供 runtime 创建/测试复用）。 */
export function capturedSessionGetter(sessionId) {
  const captured = assertSessionId(sessionId);
  return () => captured;
}

/**
 * Invocation Context：一次请求/排队项/恢复任务的异步调用作用域。
 * 比 RunContext 轻，供 Runtime Pool / MCP 事件路由在 Coordinator 构造 RunContext 前使用；
 * 字段与 RunContext 一致时可直接作为运行作用域，不重复维护第二套 Session 状态。
 */
export function createInvocationContext(input = {}, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('DOMAIN_ENTITY_INVALID', 'InvocationContext 必须是普通对象', { entity: 'InvocationContext' });
  }
  const sessionId = assertSessionId(input.sessionId);
  const memberId = input.memberId ? assertMemberId(input.memberId) : null;
  const turnId = input.turnId ? assertTurnId(input.turnId) : null;
  const runId = input.runId ? assertDomainId('run', input.runId) : null;
  const requestId = input.requestId === undefined || input.requestId === null || input.requestId === '' ? null : String(input.requestId);
  const emit = typeof input.emit === 'function' ? input.emit : () => {};
  const signal = input.signal ?? null;
  if (signal !== null && (typeof signal !== 'object' || typeof signal.aborted !== 'boolean')) {
    fail('DOMAIN_FIELD_TYPE', 'InvocationContext.signal 必须是 AbortSignal 或 null', { field: 'signal' });
  }
  const ownerEpoch = input.ownerEpoch === undefined || input.ownerEpoch === null ? null : input.ownerEpoch;
  if (ownerEpoch !== null && (!Number.isInteger(ownerEpoch) || ownerEpoch <= 0)) {
    fail('DOMAIN_FIELD_VALUE', `InvocationContext.ownerEpoch 不合法：${String(ownerEpoch)}`, { field: 'ownerEpoch' });
  }
  return {
    memberId,
    sessionId,
    turnId,
    runId,
    requestId,
    ownerId: typeof input.ownerId === 'string' && input.ownerId.trim() !== '' ? input.ownerId : null,
    ownerEpoch,
    permissionLevel: input.permissionLevel ?? null,
    sessionMode: input.sessionMode ?? null,
    researchStage: input.researchStage ?? null,
    executionContext: input.executionContext ?? null,
    runtime: input.runtime ?? null,
    model: input.model ?? null,
    signal,
    emit,
    member: input.member ?? null,
    memberDir: input.memberDir ?? '',
    startedAt: recentIso(input.startedAt, options.now),
    getSessionId: () => sessionId,
  };
}

/** 在独立的异步调用作用域内运行 fn；并发调用互不覆盖，退出后自动恢复上层作用域。 */
export function runWithInvocationContext(context, fn) {
  if (!context) return fn();
  if (typeof fn !== 'function') fail('DOMAIN_FIELD_TYPE', 'runWithInvocationContext 需要函数');
  return invocationStorage.run(context, fn);
}
export const runInInvocationContext = runWithInvocationContext;

/** 当前异步调用链的 Invocation Context；不在调用内返回 null（绝不回退到全局 current）。 */
export function currentInvocationContext() {
  return invocationStorage.getStore() ?? null;
}
export const currentInvocation = currentInvocationContext;

/** 当前调用链的 Session ID；没有调用上下文时返回 fallback（通常为空串），不读取可变全局。 */
export function currentInvocationSessionId(fallback = '') {
  const context = currentInvocationContext();
  return context?.sessionId ?? fallback;
}
