// RunContext：一次 Run 调用生命周期内的显式上下文（invocation-scoped）。
// 不保存当前消息、循环计数或队列业务状态；不读取可变全局 Session/Turn。
import { DomainError } from '../domain/errors.mjs';
import { assertMemberId, assertSessionId, assertTurnId, assertDomainId } from '../domain/ids.mjs';
import { isIsoTimestamp } from '../domain/entities.mjs';
import { SESSION_MODES, RESEARCH_STAGES } from '../domain/states.mjs';
import { PERMISSION_LEVELS } from '../permissions.mjs';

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
  const createdAt = recentIso(input.startedAt, options.now);
  const context = {
    memberId,
    sessionId,
    turnId,
    runId,
    taskId,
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
