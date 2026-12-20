// Run Coordinator：单次 Turn 的主执行路径（Phase 3：Durable Run Runtime）。
// 负责 Run/Step/Action/Observation 生命周期编排、Run Event Log/Projection/Checkpoint 持久化、
// Agent Loop 调用、Action Executor 调度、Observation 回填模型上下文、Steering/Context/Budget 门禁与 Run 终态收尾。
// 不直接实现模型协议、工具实现或 Prompt 内容；持久化细节在 event-store/projection/checkpoint-store/run-persistence。
import crypto from 'node:crypto';
import path from 'node:path';
import { loadModel, AUX_MODEL } from '../model.mjs';
import { createRuntime } from '../mcp/manager.mjs';
import { isParallelReadOnly, isPlanAllowed, isToolAllowedForMember } from '../mcp/policy.mjs';
import { permissionLevelOf } from '../permissions.mjs';
import { composeSystemPrompt } from '../prompt/composer.mjs';
import { sessionExecutionContext } from '../execution-context.mjs';
import { appendHistoryIdempotentLocked, appendEvent, loadHistory, historyCounts, hasToolResult } from '../session.mjs';
import { loadActiveLine } from '../conversation.mjs';
import { defaultHookRegistry } from '../hooks.mjs';
import { queueFileOf, takeQueue, appendQueueMany } from '../queue.mjs';
import { createToolJournal, UNSAFE_RECOVERY_STATES } from '../tool-journal.mjs';
import {
  prepareActiveContext, buildContextBreakdown, estimateMessagesTokens,
  buildContextPlan, partsFromPromptSections, evaluateRequestBudget, selectionBudgetFor,
  loadConfiguredContextSources, createContextSourceRegistry,
} from '../context/index.mjs';
import {
  createContextItem, projectContext, collectFromSources,
} from '../context/engine/index.mjs';
import {
  createRun, transitionRun, createStep, transitionStep, createObservation,
} from '../domain/index.mjs';
import { createRunContext, bindRunContextRuntime } from './run-context.mjs';
import { createLegacyEventAdapter } from './legacy-event-adapter.mjs';
import { recoverToolJournals } from './tool-recovery.mjs';
import { runModelGeneration } from './agent-loop.mjs';
import { createActionExecutor } from './action-executor.mjs';
import { withVision } from './attachments.mjs';
import { messagesForWire, scrubToolInput, callFingerprint } from './message-utils.mjs';
import { noteToolMessage, journalToolMessage } from './tool-result.mjs';
import { createRunPersistence } from './run-persistence.mjs';
import { verifyRunOwnershipFence } from './run-owner.mjs';
import { createCheckpointForRun } from './checkpoint-store.mjs';
import { createInterruptionWait } from './interruption-runtime.mjs';
import { createApprovalRequest, invalidateApproval, latestApprovalForAction } from './approval-manager.mjs';
import { approvalMatchesAction, evaluateActionPolicy } from './action-policy.mjs';

// 保持用户要求：不设全局步数/重复/连续上限（保留常量名便于查阅）。
export const DEFAULT_MAX_STEPS = Infinity;
export const TOOL_REPEAT_LIMIT = Infinity;
export const TOOL_CONSECUTIVE_LIMIT = Infinity;

function newUsageTotal() {
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cached_tokens: 0, reasoning_tokens: 0, steps: 0, known: { cached: false, reasoning: false } };
}

function addUsage(total, usage) {
  if (!usage || typeof usage !== 'object') return;
  if (!total.known) total.known = { cached: false, reasoning: false };
  const given = (value) => value !== undefined && value !== null && Number.isFinite(Number(value));
  const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  total.prompt_tokens += num(usage.prompt_tokens);
  total.completion_tokens += num(usage.completion_tokens);
  total.total_tokens += num(usage.total_tokens);
  const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens;
  if (given(cached)) { total.cached_tokens += num(cached); total.known.cached = true; }
  const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens;
  if (given(reasoning)) { total.reasoning_tokens += num(reasoning); total.known.reasoning = true; }
  total.steps += 1;
}

function nowIso() { return new Date().toISOString(); }

function domainIsTerminal(status) {
  return ['completed', 'failed', 'cancelled'].includes(status);
}

/**
 * 执行一个 Turn 的主 Run。返回详细结果 { answer, run, steps, actions, observations, context }；
 * `kernel/agent.mjs` 的 runTurn() 是对 `.answer` 的兼容包装。
 */
export async function runCoordinator(options = {}) {
  const {
    member = {}, memberDir = '', sessionId, text, attachments, emit, signal, llm, runtime, mode, researchStage,
    taskId = null, onObservation = null, resumeState = null, admittedRun = null, requestId = null,
    childRunManager = null, allowedCapabilities = null, owner = null,
  } = options;
  const resumeMode = Boolean(resumeState);
  const fencedOwner = owner && typeof owner === 'object' && typeof owner.ownerId === 'string' && owner.ownerId
    ? owner
    : (admittedRun?.owner && typeof admittedRun.owner === 'object' && admittedRun.owner.ownerId ? admittedRun.owner : null);
  const OWNER_FENCE_ERROR_CODES = new Set([
    'OWNER_FENCE_REQUIRED', 'OWNER_FENCE_INVALID', 'OWNER_EPOCH_REQUIRED',
    'OWNER_FENCE_MISSING', 'OWNER_FENCE_STALE', 'OWNER_EPOCH_STALE', 'OWNER_FENCE_RELEASED',
  ]);
  const isOwnerFenceError = (error) => OWNER_FENCE_ERROR_CODES.has(error?.code);
  const memberId = typeof member?.id === 'string' && member.id ? member.id : 'unknown';
  const startedAt = Date.now();
  const createdAt = new Date(startedAt).toISOString();
  const requestedPlan = mode === 'plan' || mode === 'research_plan';
  const planMode = requestedPlan;
  const planStage = researchStage === 'planning' ? 'planning' : 'research';
  const permissionLevel = permissionLevelOf(member);
  const executionContext = member.executionContext ?? sessionExecutionContext(member, sessionId);
  const turnMember = executionContext ? { ...member, executionContext } : member;
  const rawEmit = typeof emit === 'function' ? emit : () => {};
  const ownRuntime = runtime === undefined;
  let turnId;
  let run;
  let persistence;
  let effectiveTaskId = taskId ?? null;
  let waitingResume = false;
  if (resumeMode) {
    const rs = resumeState;
    if (!rs?.run || !rs?.projection) throw Object.assign(new Error('RESUME_STATE_INVALID:缺少 run/projection'), { code: 'RESUME_STATE_INVALID' });
    run = rs.run;
    if (run.memberId !== memberId || run.sessionId !== sessionId) {
      throw Object.assign(new Error(`RESUME_IDENTITY_MISMATCH:${run.memberId}/${run.sessionId}`), { code: 'RESUME_IDENTITY_MISMATCH' });
    }
    waitingResume = rs.waitingResume === true || run.status === 'waiting';
    if (waitingResume) {
      if (run.status !== 'waiting') {
        throw Object.assign(new Error(`RUN_NOT_WAITING:${run.status}`), { code: 'RUN_NOT_WAITING', status: run.status });
      }
    } else if (run.status !== 'interrupted') {
      throw Object.assign(new Error(`RUN_NOT_RESUMABLE:${run.status}`), { code: 'RUN_NOT_RESUMABLE' });
    }
    turnId = run.turnId;
    effectiveTaskId = run.taskId ?? null;
    persistence = createRunPersistence({
      memberDir, memberId, sessionId, runId: run.runId, turnId, taskId: effectiveTaskId, projection: rs.projection,
      ...(fencedOwner ? { owner: fencedOwner } : {}),
    });
    run = transitionRun(run, 'running', { at: nowIso(), resume: true });
    await persistence.recordRun(run, 'run/resumed');
  } else if (admittedRun) {
    if (!admittedRun.run || !admittedRun.projection) {
      throw Object.assign(new Error('ADMITTED_RUN_INVALID:缺少 run/projection'), { code: 'ADMITTED_RUN_INVALID' });
    }
    run = admittedRun.run;
    if (run.memberId !== memberId || run.sessionId !== sessionId) {
      throw Object.assign(new Error(`ADMITTED_RUN_IDENTITY_MISMATCH:${run.memberId}/${run.sessionId}`), { code: 'ADMITTED_RUN_IDENTITY_MISMATCH' });
    }
    if (run.status !== 'queued') {
      throw Object.assign(new Error(`ADMITTED_RUN_NOT_QUEUED:${run.status}`), { code: 'ADMITTED_RUN_NOT_QUEUED', status: run.status });
    }
    turnId = run.turnId;
    effectiveTaskId = run.taskId ?? null;
    persistence = createRunPersistence({
      memberDir, memberId, sessionId, runId: run.runId, turnId, taskId: effectiveTaskId, projection: admittedRun.projection,
      ...(fencedOwner ? { owner: fencedOwner } : {}),
    });
    // 请求准入时已经写过 run/created + run/queued；调度启动时只做 queued→running，不创建第二个 Run。
    run = transitionRun(run, 'running', { at: nowIso() });
    await persistence.recordRun(run, 'run/started');
  } else {
    turnId = `turn-${startedAt.toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    run = createRun({
      memberId, sessionId, turnId, kind: 'primary', status: 'created', createdAt,
      ...(taskId ? { taskId } : {}),
    }, { now: createdAt });
    persistence = createRunPersistence({
      memberDir, memberId, sessionId, runId: run.runId, turnId, taskId: taskId ?? null,
      ...(fencedOwner ? { owner: fencedOwner } : {}),
    });
    await persistence.append('run/created', {
      run,
      request: {
        text: typeof text === 'string' ? text : '',
        mode: planMode ? 'research_plan' : 'normal',
        researchStage: planMode ? planStage : null,
        attachmentCount: Array.isArray(attachments) ? attachments.length : 0,
      },
    }, { turnId });
    run = transitionRun(run, 'running', { at: nowIso() });
    await persistence.recordRun(run, 'run/started');
  }
  // Tool Journal 文件使用独立 turn 键：resume 不覆盖旧 turn 的派发证据。
  const journalTurnId = resumeMode ? `${turnId}-r${startedAt.toString(36)}-${crypto.randomBytes(2).toString('hex')}` : turnId;

  const assertOwnerCurrent = () => {
    if (!fencedOwner) return;
    const report = verifyRunOwnershipFence({ memberDir, sessionId, runId: run.runId, owner: fencedOwner });
    if (!report.ok) {
      throw Object.assign(new Error(`${report.code}:${report.error ?? report.code}`), { code: report.code, fence: report });
    }
  };
  // Owner 已失效时直接拒绝，不进入任何共享历史/事件写入路径。
  assertOwnerCurrent();

  const adapter = createLegacyEventAdapter({ emit: rawEmit, runId: run.runId, turnId, sessionId, memberId });
  const turnUsage = newUsageTotal();
  const queuePath = queueFileOf(memberDir, sessionId);

  // 跨 setup/loop/catch 共享的可选状态；只有成功/失败收尾后由 finally 统一清理。
  let context = null;
  let active = runtime ?? null;
  let toolJournal = null;
  let lineId = 'main';
  let activeLine = null;
  let composed = null;
  let contextEstimate = null;
  let budgetBreakdown = null;
  let contextPlan = null;
  let contextProjection = null;
  let lastRequestBudget = null;
  let promptFingerprints = null;
  let messages = [];
  let system = '';
  let contextHistory = [];
  let chatTools = [];
  let availableTools = [];
  const allTools = [];
  let answer = '';
  let lastUsage = null;
  let firstTokenAt = null;
  let turnError = null;
  let waitingReason = null;
  let stepSequence = 0;
  let currentModelStep = null;
  let pendingRecords = new Map();
  let step = 0;
  let toolJournalFinished = false;
  let legacyTurnEnded = false;
  let ownerFencedOut = false;
  let cleanedUp = false;
  let loopHandled = false;
  let unresolvedPending = false;
  let signatureCount = new Map();
  let lastToolName = '';
  let consecutiveSameTool = 0;
  const steps = [];
  const actionRecords = [];
  const pendingResumeActions = [];
  const observations = [];
  const persistedStepEvents = new Set();
  const recordedObservations = new Set();

  const persistStepEvent = async (stepEntity, type) => {
    if (!stepEntity || !persistence) return;
    const key = `${type}:${stepEntity.stepId}:${stepEntity.status}`;
    if (persistedStepEvents.has(key)) return;
    await persistence.recordStep(stepEntity, type);
    persistedStepEvents.add(key);
  };
  const persistStepTerminal = async (stepEntity) => {
    if (!stepEntity) return;
    const map = { completed: 'step/completed', failed: 'step/failed', cancelled: 'step/cancelled', skipped: 'step/skipped' };
    const type = map[stepEntity.status];
    if (type) await persistStepEvent(stepEntity, type);
  };
  const persistActionEvent = async (type, record, extra = {}) => {
    if (!record?.action || !persistence) return;
    const key = `${type}:${record.action.actionId}:${record.action.status}`;
    record.persistedActionEvents ??= new Set();
    if (record.persistedActionEvents.has(key)) return;
    await persistence.recordAction(record.action, type, extra);
    record.persistedActionEvents.add(key);
  };
  const persistObservationEvent = async (observation, record = null) => {
    if (!observation || !persistence) return;
    if (record?.observationRecorded || recordedObservations.has(observation.observationId)) return;
    await persistence.recordObservation(observation);
    recordedObservations.add(observation.observationId);
    if (record) record.observationRecorded = true;
  };
  const maybeCheckpoint = async (reason, opts = {}) => {
    if (!persistence || !persistence.projection?.run || messages.length === 0) return null;
    try {
      const cp = await createCheckpointForRun({
        memberDir, sessionId, runId: run.runId, persistence, reason,
        snapshotData: {
          lineId,
          nextStepSequence: stepSequence + 1,
          messages,
          historyCursor: {
            sessionMessageCount: historyCounts(memberDir, sessionId),
            messageCount: messages.length,
            lineId,
          },
          promptFingerprints: promptFingerprints ?? {},
          toolJournalRefs: toolJournal ? [{
            turnId: journalTurnId,
            file: path.relative(memberDir, toolJournal.file),
            callIds: Object.keys(toolJournal.data?.calls ?? {}),
          }] : [],
          executionParams: {
            lineId,
            taskId: effectiveTaskId,
            sessionMode: planMode ? 'research_plan' : 'normal',
            researchStage: planMode ? planStage : null,
            permissionLevel,
          },
          model: llm,
          sessionMode: planMode ? 'research_plan' : 'normal',
          researchStage: planMode ? planStage : null,
          permissionLevel,
          resumeInfo: opts.resumeInfo ?? null,
          extra: opts.extra ?? {},
        },
      });
      adapter.emit({
        type: 'status', phase: 'checkpoint_created', runId: run.runId, turnId,
        checkpointId: cp.checkpoint.checkpointId, eventSequence: cp.checkpoint.eventSequence, reason,
      });
      return cp;
    } catch (error) {
      // Checkpoint 是恢复加速点，不是 Run 成功前提；失败必须显式诊断，不静默。
      adapter.emit({
        type: 'status', phase: 'checkpoint_failed', runId: run.runId, turnId, reason,
        error: String(error?.message ?? error).slice(0, 260),
        ...(error?.orphanSnapshot ? { orphanSnapshot: error.orphanSnapshot } : {}),
      });
      return null;
    }
  };

  try {
    adapter.emit({ type: 'status', phase: 'turn_start', turnId, turn: 1, at: startedAt, runId: run.runId, mode: planMode ? 'research_plan' : 'normal', ...(planMode ? { stage: planStage } : {}) });
    appendEvent(memberDir, sessionId, { type: 'turn/start', turnId, turn: 1, runId: run.runId, mode: planMode ? 'research_plan' : 'normal', ...(planMode ? { stage: planStage } : {}) });

    context = createRunContext({
      memberId, sessionId, turnId, runId: run.runId, taskId: effectiveTaskId, requestId,
      ownerId: fencedOwner?.ownerId ?? null, ownerEpoch: fencedOwner?.epoch ?? null,
      permissionLevel, sessionMode: planMode ? 'research_plan' : 'normal',
      researchStage: planMode ? planStage : null,
      executionContext: turnMember.executionContext ?? null,
      runtime: null, model: llm, signal: signal ?? null, emit: adapter.emit,
      startedAt: createdAt, member: turnMember, memberDir,
    });

    active = runtime ?? await createRuntime({ member: turnMember, memberDir, emit: adapter.emit, getSessionId: context.getSessionId });
    bindRunContextRuntime(context, active);
    context.member = turnMember;
    if (typeof active.refreshTools === 'function') {
      try {
        const changes = await active.refreshTools();
        if (changes.added?.length || changes.updated?.length || changes.removed?.length) {
          adapter.emit({ type: 'status', phase: 'mcp_tools_refreshed', runId: run.runId, turnId, added: changes.added.length, updated: changes.updated.length, removed: changes.removed.length });
        }
      } catch (error) {
        adapter.emit({ type: 'status', phase: 'mcp_tools_refresh_failed', runId: run.runId, turnId, error: String(error?.message ?? error).slice(0, 200) });
      }
    }
    const tools = Array.isArray(active.tools) ? [...active.tools] : [];
    // Phase 5.4：只有显式传入 ChildRunManager 且非 Child Run 时才向模型暴露 child_run 委派工具。
    if (childRunManager && run.kind !== 'child' && !tools.some((tool) => tool?.name === 'child_run')) {
      tools.push({
        name: 'child_run',
        description: '明确委派一个独立 Child Run（可选能力，不默认使用）。父 Run 会进入 waiting/child_run 并释放槽位，子 Run 完成后结果作为 Observation 回到父 Run。',
        parameters: {
          type: 'object', required: ['objective'],
          properties: {
            objective: { type: 'string', description: '独立、可验收的子任务目标' },
            input: { type: 'object', description: '显式传入子任务的输入数据（不会复制父 Session 历史）' },
            contextRefs: { type: 'array', items: { type: 'string' }, description: '允许引用的持久化上下文/Artifact 引用' },
            expectedOutput: { type: 'object', description: '期望输出格式' },
            allowedCapabilities: { type: 'array', items: { type: 'string' }, description: '子 Run 允许使用的工具能力白名单' },
          },
        },
        execute: async () => { throw new Error('CHILD_RUN_HANDLED_BY_RUNTIME'); },
      });
    }
    allTools.push(...tools);
    const roleAllowed = tools.filter((tool) => isToolAllowedForMember(tool, turnMember));
    availableTools = planMode ? roleAllowed.filter((tool) => isPlanAllowed(tool, { stage: planStage })) : roleAllowed;
    // Child Run 能力白名单只收窄当前权限/模式，不提升权限；空数组表示无工具能力（只能直接回答/继续文本）。
    if (run.kind === 'child' && Array.isArray(allowedCapabilities)) {
      const allowSet = new Set(allowedCapabilities.map(String));
      availableTools = availableTools.filter((tool) => allowSet.has(String(tool?.name ?? '')));
    }

    activeLine = loadActiveLine(memberDir, sessionId);
    lineId = resumeMode && resumeState.lineId ? resumeState.lineId : activeLine.lineId;
    // 恢复屏障必须先于任何模型请求：已派发未确认结果不允许自动重试/继续。
    const recoveredJournals = await recoverToolJournals({ memberDir, sessionId, lineId, excludeTurnId: journalTurnId });
    if (recoveredJournals.recovered.length > 0) activeLine = loadActiveLine(memberDir, sessionId);
    toolJournal = createToolJournal({ memberDir, memberId, sessionId, turnId: journalTurnId });
    if (!resumeMode) await defaultHookRegistry.run('turn.started', { memberId, sessionId, lineId, mode: planMode ? 'research_plan' : 'normal' });

    const summaryLlm = (() => { try { return loadModel({ model: { ...AUX_MODEL } }); } catch { return null; } })();
    const currentToolSchemaHashes = {};
    for (const tool of availableTools) {
      const schema = JSON.stringify(tool.parameters ?? {});
      currentToolSchemaHashes[tool.name] = crypto.createHash('sha1').update(schema).digest('hex').slice(0, 12);
    }
    if (planMode) adapter.emit({ type: 'status', phase: 'plan_mode', mode: 'research_plan', stage: planStage, runId: run.runId, blockedTools: tools.length - availableTools.length });
    else if (roleAllowed.length < tools.length) adapter.emit({ type: 'status', phase: 'permission_policy', permissionLevel: permissionLevelOf(turnMember), runId: run.runId, blockedTools: tools.length - roleAllowed.length });

    if (resumeMode) {
      const rs = resumeState;
      const snap = rs.snapshot ?? null;
      const storedFingerprints = rs.promptFingerprints ?? snap?.promptFingerprints ?? null;
      if (storedFingerprints?.toolSchemaHashes && typeof storedFingerprints.toolSchemaHashes === 'object') {
        const stored = storedFingerprints.toolSchemaHashes;
        // 同一工具定义变化才是真不匹配；Phase 5 child_run 是「可选委派能力」，崩溃前后 Host 是否注入它
        // 只代表当前 Runtime 是否提供该能力，不当成既有工具的 schema 漂移。缺能力时该工具在恢复后不会被模型继续调用。
        const keys = new Set([...Object.keys(stored), ...Object.keys(currentToolSchemaHashes)]);
        for (const key of keys) {
          if (key === 'child_run' && (stored[key] === undefined || currentToolSchemaHashes[key] === undefined)) continue;
          if (stored[key] !== currentToolSchemaHashes[key]) {
            throw Object.assign(new Error(`RESUME_TOOL_SCHEMA_MISMATCH:${key}`), { code: 'RESUME_TOOL_SCHEMA_MISMATCH', tool: key });
          }
        }
      }
      promptFingerprints = storedFingerprints ? { ...storedFingerprints } : { toolSchemaHashes: currentToolSchemaHashes };
      if (Array.isArray(rs.messages) && rs.messages.length > 0) {
        // 使用 Checkpoint 中保存的完整模型上下文（不假设重装 Prompt 与崩溃前相同）；补入游标之后已落盘的消息。
        messages = rs.messages.map((message) => JSON.parse(JSON.stringify(message)));
        system = messages[0]?.role === 'system' && typeof messages[0].content === 'string' ? messages[0].content : '';
        contextHistory = messages.slice(system ? 1 : 0);
        const cursor = Number.isInteger(rs.historyCursor?.sessionMessageCount) ? rs.historyCursor.sessionMessageCount : null;
        if (cursor !== null) {
          const canonical = loadHistory(memberDir, sessionId);
          if (canonical.length > cursor) {
            for (const message of canonical.slice(cursor)) messages.push(JSON.parse(JSON.stringify(message)));
          }
        }
        contextEstimate = {
          activeTokens: null, activeMessages: messages.length, source: 'checkpoint_restore',
          compacted: false, compactReason: '', blockId: null, branchId: lineId, lineId,
          compressedTokens: null, recentTokens: null, restoredFromCheckpoint: rs.checkpoint?.checkpointId ?? null,
        };
      } else {
        // 无有效 Checkpoint（例如初始化阶段崩溃）：从 Session History + 原始请求重建，明确标记为重新组装而非确定性重放。
        const historyTask = prepareActiveContext({
          memberDir, sessionId, llm, summaryLlm, emit: adapter.emit, signal, branchId: lineId, activeMessages: activeLine.messages,
          onUsage: (usage) => addUsage(turnUsage, usage),
        });
        const [contextResult, composedResult] = await Promise.all([
          historyTask,
          composeSystemPrompt({ member: turnMember, memberDir, sessionId, runtime: active, text, emit: adapter.emit, planMode, researchStage: planStage }),
        ]);
        composed = composedResult;
        system = composed.text;
        contextHistory = contextResult.messages;
        contextEstimate = {
          activeTokens: contextResult.info?.activeTokens ?? null, activeMessages: contextHistory.length, source: 'reassembled_after_crash',
          compacted: Boolean(contextResult.info?.compacted), compactReason: contextResult.info?.reason ?? '',
          blockId: contextResult.info?.blockId ?? null, branchId: lineId, lineId,
          compressedTokens: contextResult.info?.compressedTokens ?? null, recentTokens: contextResult.info?.recentTokens ?? null,
        };
        promptFingerprints = {
          promptFingerprint: composed.meta.fingerprint ?? null,
          composerVersion: composed.meta.version ?? null,
          systemChars: system.length,
          systemSha256: crypto.createHash('sha256').update(String(system), 'utf8').digest('hex'),
          toolSchemaHashes: currentToolSchemaHashes,
        };
        messages = [
          ...(typeof system === 'string' && system.trim() !== '' ? [{ role: 'system', content: system }] : []),
          ...contextHistory,
        ];
        const requestText = typeof text === 'string' ? text : '';
        if (requestText !== '') {
          const last = activeLine.messages[activeLine.messages.length - 1];
          const alreadyInHistory = waitingResume && contextHistory.some((m) => m?.role === 'user' && JSON.stringify(m.content ?? '').includes(requestText));
          const already = alreadyInHistory || (last?.role === 'user' && JSON.stringify(last.content) === JSON.stringify(requestText));
          if (!already) {
            const vision = withVision(requestText, llm.model, attachments, Array.isArray(llm.input) ? llm.input.includes('image') : null);
            const userMessage = { role: 'user', content: vision?.parts ?? vision?.text ?? requestText };
            messages.push(userMessage);
            await appendHistoryIdempotentLocked(memberDir, sessionId, [userMessage], { lineId });
          }
        }
      }
      // 恢复已持久化的 Step/Action/Observation 领域对象；已恢复的 Action 均为终态（无未决副作用才会走到这里）。
      const restoredSteps = Object.values(rs.projection.steps ?? {}).sort((a, b) => a.sequence - b.sequence);
      steps.push(...restoredSteps);
      stepSequence = restoredSteps.reduce((max, item) => Math.max(max, item.sequence), 0);
      const restoredStepById = new Map(restoredSteps.map((item, index) => [item.stepId, { item, index }]));
      for (const actionId of rs.projection.actionOrder ?? Object.keys(rs.projection.actions ?? {})) {
        const action = rs.projection.actions?.[actionId];
        if (!action) continue;
        const terminalAction = ['succeeded', 'failed_confirmed', 'not_dispatched', 'cancelled'].includes(action.status);
        const resumablePending = waitingResume && ['awaiting_approval', 'proposed'].includes(action.status);
        if (!terminalAction && !resumablePending) {
          throw Object.assign(new Error(`RESUME_PENDING_ACTION:${actionId}:${action.status}`), { code: 'RESUME_PENDING_ACTION', actionId, status: action.status });
        }
        const stepInfo = restoredStepById.get(action.stepId) ?? { item: null, index: -1 };
        const observation = rs.projection.observationOrder?.map((id) => rs.projection.observations[id]).find((item) => item?.actionId === actionId) ?? null;
        const approval = resumablePending
          ? (latestApprovalForAction({ state: { projection: rs.projection }, actionId }) ?? null)
          : null;
        const record = {
          request: { providerCallId: action.providerCallId, tool: action.name, args: action.input ?? {}, argumentsText: JSON.stringify(action.input ?? {}), argsError: null },
          providerCallId: action.providerCallId,
          toolName: action.name,
          args: action.input ?? {},
          argsError: null,
          action,
          step: stepInfo.item,
          stepIndex: stepInfo.index,
          modelStepId: action.metadata?.modelStepId ?? null,
          observation,
          ...(approval ? { approval, approvalId: approval.approvalId } : {}),
          finalized: terminalAction,
          persistedActionEvents: new Set(['action/proposed']),
        };
        actionRecords.push(record);
        if (resumablePending) pendingResumeActions.push(record);
      }
      for (const observationId of rs.projection.observationOrder ?? Object.keys(rs.projection.observations ?? {})) {
        const observation = rs.projection.observations?.[observationId];
        if (observation) { observations.push(observation); recordedObservations.add(observationId); }
      }
      for (const stepId of Object.keys(rs.projection.steps ?? {})) {
        const item = rs.projection.steps[stepId];
        for (const type of ['step/created', 'step/started', 'step/completed', 'step/failed', 'step/cancelled', 'step/skipped']) persistedStepEvents.add(`${type}:${item.stepId}:${item.status}`);
      }
    } else {
      const historyTask = prepareActiveContext({
        memberDir, sessionId, llm, summaryLlm, emit: adapter.emit, signal, branchId: lineId, activeMessages: activeLine.messages,
        onUsage: (usage) => addUsage(turnUsage, usage),
      });
      const [contextResult, composedResult] = await Promise.all([
        historyTask,
        composeSystemPrompt({ member: turnMember, memberDir, sessionId, runtime: active, text, emit: adapter.emit, planMode, researchStage: planStage }),
      ]);
      composed = composedResult;
      contextHistory = contextResult.messages;
      if (contextResult.info?.compacted) {
        await defaultHookRegistry.run('context.compacted', { sessionId, blockId: contextResult.info.blockId ?? null, lineId });
      }
      contextEstimate = {
        activeTokens: contextResult.info?.activeTokens ?? null,
        activeMessages: contextHistory.length,
        source: 'estimate',
        compacted: Boolean(contextResult.info?.compacted),
        compactReason: contextResult.info?.reason ?? '',
        blockId: contextResult.info?.blockId ?? null,
        branchId: contextResult.info?.branchId ?? lineId,
        lineId,
        compressedTokens: contextResult.info?.compressedTokens ?? null,
        recentTokens: contextResult.info?.recentTokens ?? null,
      };
      system = composed.text;
      promptFingerprints = {
        promptFingerprint: composed.meta.fingerprint ?? null,
        composerVersion: composed.meta.version ?? null,
        systemChars: system.length,
        systemSha256: crypto.createHash('sha256').update(String(system), 'utf8').digest('hex'),
        toolSchemaHashes: currentToolSchemaHashes,
      };
      try {
        appendEvent(memberDir, sessionId, {
          type: 'prompt/structure',
          turnId,
          runId: run.runId,
          composerVersion: composed.meta.version ?? null,
          permissionLevel: permissionLevelOf(turnMember),
          researchPlan: composed.meta.researchPlan ?? null,
          toolSchemaHashes: currentToolSchemaHashes,
          sections: composed.meta.sections ?? [],
          totalChars: composed.meta.totalChars ?? system.length,
          totalTokens: composed.meta.totalTokens ?? null,
          tokenSource: composed.meta.tokenSource ?? 'estimate',
          fingerprint: composed.meta.fingerprint ?? null,
          rulesFiles: composed.meta.rulesFiles ?? [],
          rulesErrors: (composed.meta.rulesErrors ?? []).map((item) => ({ scope: item.scope, code: item.code })),
          skills: composed.meta.skills ?? [],
          mcpServices: composed.meta.mcpServices ?? [],
          memoryPrefetched: Boolean(composed.meta.memoryPrefetched),
          handoffLoaded: Boolean(composed.meta.handoffLoaded),
          goals: (composed.meta.goals ?? []).length,
        });
      } catch { /* 诊断记录失败不影响本轮 */ }
      messages = [
        ...(typeof system === 'string' && system.trim() !== '' ? [{ role: 'system', content: system }] : []),
        ...contextHistory,
        { role: 'user', content: text },
      ];
      const turnStart = messages.length - 1;
      const vision = withVision(text, llm.model, attachments, Array.isArray(llm.input) ? llm.input.includes('image') : null);
      if (vision) messages[turnStart] = { role: 'user', content: vision.parts ?? vision.text };
      else if (Array.isArray(attachments) && attachments.length > 0) messages[turnStart] = { role: 'user', content: '（用户附了附件，但没有可以读取的内容）' };
      await appendHistoryIdempotentLocked(memberDir, sessionId, [messages[turnStart]], { lineId });
    }

    const hiddenTools = new Set();
    if (composed?.meta?.memoryPrefetched) hiddenTools.add('mcp__memory__memory_context');
    chatTools = availableTools.filter((tool) => !hiddenTools.has(tool.name));

    try {
      budgetBreakdown = buildContextBreakdown({
        llm,
        systemChars: typeof system === 'string' ? system.length : 0,
        historyTokens: estimateMessagesTokens(contextHistory),
        inputChars: typeof text === 'string' ? text.length : 0,
        attachmentChars: (Array.isArray(attachments) ? attachments : []).reduce((sum, item) => sum + (Number.isFinite(Number(item?.size)) ? Number(item.size) : 0), 0),
        tools: chatTools,
      });
    } catch { /* 预算拆分失败不影响本轮 */ }
    try {
      const parts = partsFromPromptSections(composed?.meta?.sections ?? []);
      parts.recent_history = contextEstimate?.recentTokens ?? estimateMessagesTokens(contextHistory);
      parts.compressed_history = contextEstimate?.compressedTokens ?? 0;
      parts.tool_schema = (parts.tool_schema ?? 0) + (budgetBreakdown?.sections?.tools?.tokens ?? 0);
      parts.attachments = (parts.attachments ?? 0) + (budgetBreakdown?.sections?.attachments?.tokens ?? 0);
      parts.task = (parts.task ?? 0) + (budgetBreakdown?.sections?.input?.tokens ?? 0);
      contextPlan = buildContextPlan({
        llm, parts,
        extra: {
          sources: {
            persona: 'member/persona.md + memory/core.md',
            rules: 'agent-rules + 项目 AGENTS.md',
            recent_history: 'kernel/<sid>.jsonl（活动投影）',
            compressed_history: 'Context Manager 压缩块',
            memory: 'memory MCP 预取（参考资料）',
            skills: 'agent-skills 索引（按需 skill_load）',
            tool_schema: 'MCP 工具 Schema + 服务自述',
            attachments: 'data/uploads',
          },
        },
      });
      if (contextPlan.overWindow) {
        adapter.emit({ type: 'status', phase: 'context_over_budget', runId: run.runId, window: contextPlan.window, totalUsed: contextPlan.totalUsed, suggestions: contextPlan.suggestions, source: 'estimate' });
      }
    } catch { /* 分区计划失败不影响本轮 */ }

    // Phase 6.2：Context Engine —— 从已配置 Source Registry 收集外部上下文，做 Scope/Trust 过滤与投影。
    // 不碰 Canonical History / Pin / Prompt Composer；最终预算门禁仍由 enforceRequestBudget 负责。
    // 无 context-sources.json 时 Source 列表为空，本轮行为与接入前一致。
    try {
      const sourcesResult = loadConfiguredContextSources(memberDir);
      const registry = createContextSourceRegistry({ sources: sourcesResult.sources });
      const invocation = { agentId: memberId, sessionId, taskId: effectiveTaskId, runId: run.runId, stepId: null };
      const collected = await collectFromSources(registry, typeof text === 'string' ? text : '', { signal, limit: 5, invocation });
      const rawContextItems = [...collected.items];
      // 当前 Run 的任务元数据作为 task item，显式绑定 taskId 与 scopeRef（fail-closed）。
      if (effectiveTaskId) {
        rawContextItems.push(createContextItem({
          kind: 'task', source: 'task', content: `当前任务 ID：${effectiveTaskId}。按已批准的计划推进，不要擅自扩大范围。`, scope: 'task',
          scopeRef: { taskId: effectiveTaskId },
          metadata: { taskId: effectiveTaskId, sessionId },
        }));
      }
      // D1：两段预算口径统一（selectionBudgetFor 与最终门禁 evaluateRequestBudget 同一把尺）：
      // 选择层上限 = min(窗口 25%, 最终门禁估算的剩余额度)；不得把请求推向超限，超限仍由 enforceRequestBudget 阻断/压缩。
      const selectionBudget = selectionBudgetFor({ llm, messages: messagesForWire(messages, llm), tools: chatTools });
      const ctxBudget = { maxTokens: selectionBudget.maxTokens, reserved: 0 };
      const projected = projectContext({
        rawItems: rawContextItems,
        access: { agentId: memberId, sessionId, taskId: effectiveTaskId, runId: run.runId, stepId: null, childOfRunId: run.kind === 'child' ? run.parentRunId ?? null : null },
        sources: collected.refs,
        config: { model: llm.model, provider: member?.model?.provider ?? null, contextWindow: llm.contextWindow, maxTokens: llm.maxTokens },
        budget: ctxBudget,
        runId: run.runId, stepId: null, requestId,
      });
      contextProjection = projected.projection;
      // 外部参考资料以 reference 形式插在 system 消息之后；不进 Canonical History。
      if (projected.messages.length > 0) {
        const sysCount = messages.length > 0 && messages[0]?.role === 'system' ? 1 : 0;
        const sanitized = projected.messages.map((m) => ({ role: m.role, content: m.content, _contextItemId: m._contextItemId }));
        messages.splice(sysCount, 0, ...sanitized);
      }
      appendEvent(memberDir, sessionId, {
        type: 'context/projection', turnId, runId: run.runId,
        projectionId: contextProjection.projectionId, fingerprint: contextProjection.fingerprint,
        selectedCount: contextProjection.itemRefs.length,
        omittedCount: contextProjection.omittedItems.length,
        estimatedTokens: contextProjection.estimatedTokens,
        // D1：选择层预算额度与依据（window_ratio / remaining / no_window_fallback），供审计口径。
        selectionMaxTokens: ctxBudget.maxTokens,
        selectionBudgetBasis: selectionBudget.basis,
        sourceErrors: collected.errors.length,
        version: contextProjection.version,
      });
      adapter.emit({ type: 'context_projection', runId: run.runId, projectionId: contextProjection.projectionId, selected: contextProjection.itemRefs.length, omitted: contextProjection.omittedItems.length });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      adapter.emit({ type: 'status', phase: 'context_engine_error', runId: run.runId, error: String(error?.message ?? error).slice(0, 300) });
    }

    const collectObservation = (observation) => {
      if (!observation || typeof observation !== 'object') return;
      if (!observations.some((item) => item.observationId === observation.observationId)) {
        observations.push(observation);
        try { onObservation?.(observation); } catch { /* 观察回调失败不影响主流程 */ }
      }
    };
    const createRunStep = async (kind) => {
      stepSequence += 1;
      const created = createStep({ runId: run.runId, sequence: stepSequence, kind, status: 'pending' }, { now: nowIso() });
      steps.push(created);
      await persistStepEvent(created, 'step/created');
      return { step: created, index: steps.length - 1 };
    };
    const replaceStep = (index, next) => {
      if (index >= 0 && index < steps.length) steps[index] = next;
    };

    const drainSteering = async () => {
      let items = [];
      try { items = await takeQueue(queuePath, 'steer'); } catch { return 0; }
      if (items.length === 0) return 0;
      for (const item of items) {
        const label = `（运行中追加的指令）${item.text}`;
        const visionSteer = withVision(label, llm.model, item.attachments, Array.isArray(llm.input) ? llm.input.includes('image') : null);
        const message = { role: 'user', content: visionSteer?.parts ?? visionSteer?.text ?? label };
        messages.push(message);
        await appendHistoryIdempotentLocked(memberDir, sessionId, [message], { lineId });
      }
      adapter.emit({ type: 'steer_applied', runId: run.runId, count: items.length, ids: items.map((item) => item.id), text: items.map((item) => item.text).join(String.fromCharCode(10)) });
      appendEvent(memberDir, sessionId, { type: 'steer/applied', runId: run.runId, count: items.length, ids: items.map((item) => item.id) });
      return items.length;
    };

    const enforceRequestBudget = async ({ stepId, legacyStep } = {}) => {
      let evaluated = evaluateRequestBudget({ llm, messages: messagesForWire(messages, llm), tools: chatTools });
      lastRequestBudget = evaluated;
      if (evaluated.ok) return evaluated;
      adapter.emit({
        type: 'status', phase: 'context_over_budget', turnId, runId: run.runId, stepId,
        window: evaluated.window, totalUsed: evaluated.total, overBy: evaluated.overBy, source: evaluated.source,
      });
      try {
        const compacted = await prepareActiveContext({
          memberDir, sessionId, llm, summaryLlm, emit: adapter.emit, signal, branchId: lineId, force: true,
          onUsage: (usage) => addUsage(turnUsage, usage),
        });
        if (compacted.info?.compacted) {
          messages.splice(0, messages.length, ...(typeof system === 'string' && system.trim() !== '' ? [{ role: 'system', content: system }] : []), ...compacted.messages);
          contextEstimate.compacted = true;
          contextEstimate.blockId = compacted.info.blockId ?? null;
          contextEstimate.compressedTokens = compacted.info.compressedTokens ?? null;
          contextEstimate.recentTokens = compacted.info.recentTokens ?? null;
          contextEstimate.activeMessages = messages.length;
        }
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        adapter.emit({ type: 'status', phase: 'compact_failed', reason: 'budget_enforcement', error: String(error?.message ?? error).slice(0, 300), turnId, runId: run.runId, stepId });
      }
      evaluated = evaluateRequestBudget({ llm, messages: messagesForWire(messages, llm), tools: chatTools });
      lastRequestBudget = evaluated;
      if (!evaluated.ok) {
        appendEvent(memberDir, sessionId, { type: 'context/budget_blocked', turnId, runId: run.runId, stepId, ...evaluated });
        adapter.emit({ type: 'status', phase: 'context_budget_blocked', turnId, runId: run.runId, stepId, window: evaluated.window, totalUsed: evaluated.total, overBy: evaluated.overBy, source: evaluated.source });
        throw Object.assign(new Error(`CONTEXT_BUDGET_EXCEEDED:估算输入 ${evaluated.total} tokens 超过窗口 ${evaluated.window}（消息 ${evaluated.messageTokens} + 工具 ${evaluated.toolTokens} + 输出预留 ${evaluated.outputReserve} + 安全余量 ${evaluated.safetyMargin}）；已尝试压缩仍无法容纳`), {
          code: 'CONTEXT_BUDGET_EXCEEDED', budget: evaluated,
        });
      }
      return evaluated;
    };

    // Action Executor 通过该回调把 Observation 交给 Coordinator 回填模型上下文/历史（幂等追加）。
    const onObservationReady = async ({ toolMessage }) => {
      messages.push(toolMessage);
      await appendHistoryIdempotentLocked(memberDir, sessionId, [toolMessage], { lineId });
    };
    const actionExecutor = createActionExecutor({
      member: turnMember, memberDir, sessionId, turnId, journalTurnId, runId: run.runId, llm, runtime: active,
      toolJournal, events: adapter, allowedTools: chatTools, allTools: tools,
      planMode, planStage, signal, hooks: defaultHookRegistry, onObservationReady,
      onActionEvent: async (type, record) => { await persistActionEvent(type, record); },
      onStepEvent: async (type, record) => { await persistStepEvent(record.step, type); },
      onObservationRecorded: async ({ observation, record }) => { await persistObservationEvent(observation, record); },
      onActionResultPersisted: async ({ record }) => { await persistActionEvent('action/result_persisted', record); },
      onApprovalRequired: async ({ record, tool, evaluation }) => {
        const result = await createApprovalRequest({
          memberDir, sessionId, runId: run.runId, action: record.action, member: turnMember, tool,
          policy: evaluation, planMode, planStage, requestedBy: 'policy', persistence, now: nowIso(),
        });
        record.approval = result.approval;
        record.approvalId = result.approval.approvalId;
        return result.approval;
      },
      authorizeDispatch: fencedOwner
        ? async () => verifyRunOwnershipFence({ memberDir, sessionId, runId: run.runId, owner: fencedOwner })
        : null,
      onApprovalInvalidated: async ({ record, approval, reason }) => {
        if (!approval?.approvalId) return;
        try {
          const result = await invalidateApproval({ memberDir, sessionId, runId: run.runId, approvalId: approval.approvalId, reason: reason ?? 'invalidated', persistence });
          record.approval = result.approval;
        } catch { /* 审批失效事件失败不掩盖当前拒绝 */ }
      },
    });

    const finishActionRecord = async (outcome) => {
      const record = outcome.record;
      const result = await actionExecutor.finalize(outcome);
      collectObservation(result.observation);
      record.step = actionExecutor.finalizeStep(record);
      replaceStep(record.stepIndex, record.step);
      await persistStepTerminal(record.step);
      pendingRecords.delete(record.providerCallId);
      return result;
    };

    const appendToolMessageIdempotent = async (callId, note) => {
      const toolMessage = { role: 'tool', tool_call_id: callId, content: note };
      const inMessages = messages.some((m) => m?.role === 'tool' && String(m.tool_call_id) === String(callId));
      if (!inMessages && !hasToolResult(memberDir, sessionId, callId)) {
        messages.push(toolMessage);
        await appendHistoryIdempotentLocked(memberDir, sessionId, [toolMessage], { lineId });
      } else if (!inMessages) {
        messages.push(toolMessage);
      }
      return toolMessage;
    };

    const handleApprovalNonDispatch = async (record, { decision, approval, code = '', reason = '', note = '' } = {}) => {
      const callId = record.providerCallId;
      const finalNote = note || (decision === 'denied'
        ? `审批被拒绝：工具未派发（未执行，无副作用）：${record.toolName}`
        : `审批已失效：工具未派发（未执行，无副作用）：${code || 'APPROVAL_INVALID'}${reason ? `:${reason}` : ''}`);
      actionExecutor.transitionAction(record, 'not_dispatched', { at: nowIso() });
      await persistActionEvent('action/not_dispatched', record);
      record.step = actionExecutor.finalizeStep(record);
      replaceStep(record.stepIndex, record.step);
      await persistStepTerminal(record.step);
      const observation = createObservation({
        runId: run.runId, actionId: record.action.actionId, stepId: record.step?.stepId ?? null,
        kind: 'approval_decision',
        payload: {
          status: decision === 'denied' ? 'denied' : 'invalidated', decision: decision === 'denied' ? 'denied' : 'invalidated',
          approvalId: approval?.approvalId ?? record.approval?.approvalId ?? null,
          actionId: record.action.actionId, tool: record.toolName, text: finalNote,
          dispatched: false, historyPersisted: true, ...(code ? { code } : {}), ...(reason ? { reason } : {}),
        },
        summary: finalNote.slice(0, 200), createdAt: nowIso(),
        metadata: { providerCallId: callId, modelStepId: record.modelStepId ?? null, approvalId: approval?.approvalId ?? null },
      });
      record.observation = observation;
      await appendToolMessageIdempotent(callId, finalNote);
      await persistObservationEvent(observation, record);
      await persistActionEvent('action/result_persisted', record);
      if (toolJournal) {
        try {
          toolJournal.setCall(callId, {
            turnId: journalTurnId, runId: run.runId, stepId: record.step?.stepId ?? null,
            modelStepId: record.modelStepId ?? null, callId, providerCallId: callId,
            actionId: record.action.actionId, tool: record.toolName,
            state: 'not_dispatched', status: 'error', finishedAt: nowIso(),
            actionState: record.action.status, approvalId: approval?.approvalId ?? null,
            resultMessage: journalToolMessage({ content: finalNote }), historyPersisted: true,
            observationId: observation.observationId, observation,
          });
        } catch { /* 日志写失败保留 Observation 事实 */ }
      }
      collectObservation(observation);
      adapter.emit({
        type: 'approval_resolved', decision: decision === 'denied' ? 'denied' : 'invalidated',
        approvalId: approval?.approvalId ?? null, actionId: record.action.actionId,
        tool: record.toolName, dispatched: false, text: finalNote,
        runId: run.runId, turnId, stepId: record.step?.stepId ?? null, observationId: observation.observationId,
      });
      adapter.emit({
        type: 'tool_result', providerCallId: callId, actionId: record.action.actionId,
        observationId: observation.observationId, status: 'error', result: finalNote, outcome: 'not_dispatched',
        turnId, runId: run.runId, stepId: record.step?.stepId ?? null, modelStepId: record.modelStepId ?? null,
      });
    };

    try {
      // 初始安全边界：用户消息已持久化，尚未创建模型生成 Step。
      await maybeCheckpoint('before_model', { resumeInfo: { kind: 'model_loop' } });

      if (waitingResume && pendingResumeActions.length > 0) {
        for (const record of pendingResumeActions) {
          const approval = record.approval ?? latestApprovalForAction({ state: { projection: resumeState.projection }, actionId: record.action.actionId });
          const resolutionDecision = resumeState?.resolution?.decision ?? null;
          if (approval && (approval.status === 'denied' || resolutionDecision === 'denied')) {
            await handleApprovalNonDispatch(record, { decision: 'denied', approval });
            continue;
          }
          if (approval) {
            const check = approvalMatchesAction(approval, record.action);
            if (!check.ok) {
              if (['approved', 'pending'].includes(approval.status)) {
                try {
                  const inv = await invalidateApproval({ memberDir, sessionId, runId: run.runId, approvalId: approval.approvalId, reason: check.reason ?? check.code, persistence });
                  record.approval = inv.approval;
                } catch { /* 失效记录失败仍绝不派发 */ }
              }
              await handleApprovalNonDispatch(record, { decision: 'invalidated', approval, code: check.code, reason: check.reason });
              continue;
            }
            // 恢复/派发前重新执行当前权限、会话模式与工具策略；历史审批不能绕过当前策略。
            const currentTool = tools.find((item) => item?.name === record.toolName) ?? null;
            const currentPolicy = evaluateActionPolicy({
              member: turnMember, tool: currentTool, toolName: record.toolName,
              allowedTools: chatTools, allTools: tools, planMode, planStage,
            });
            if (currentPolicy.effect === 'deny') {
              if (['approved', 'pending'].includes(approval.status)) {
                try {
                  const inv = await invalidateApproval({ memberDir, sessionId, runId: run.runId, approvalId: approval.approvalId, reason: currentPolicy.reason, persistence });
                  record.approval = inv.approval;
                } catch { /* ignore */ }
              }
              await handleApprovalNonDispatch(record, { decision: 'invalidated', approval, code: currentPolicy.code ?? 'TOOL_POLICY_DENIED', reason: currentPolicy.reason });
              continue;
            }
          }
          const outcome = await actionExecutor.dispatch(record, { approval: approval?.status === 'approved' ? approval : undefined });
          await finishActionRecord(outcome);
        }
        await maybeCheckpoint('after_actions', { resumeInfo: { kind: 'model_loop' } });
      }

      if (waitingResume && resumeState?.interruption?.kind === 'child_run') {
        const interruption = resumeState.interruption;
        const requestIds = Array.isArray(interruption.payload?.childRequestIds) ? interruption.payload.childRequestIds : [];
        const projection = resumeState.projection;
        for (const requestId of requestIds) {
          const childReq = projection.childRequests?.[requestId] ?? null;
          if (!childReq) throw Object.assign(new Error(`CHILD_REQUEST_MISSING:${requestId}`), { code: 'CHILD_REQUEST_MISSING' });
          const childRunId = childReq.childRunId ?? null;
          const result = (childRunId && projection.childResults?.[childRunId]) || Object.values(projection.childResults ?? {}).find((item) => item.requestId === requestId) || null;
          if (!result) throw Object.assign(new Error(`CHILD_RESULT_MISSING:${requestId}`), { code: 'CHILD_RESULT_MISSING' });
          const providerCallId = childReq.metadata?.providerCallId ?? childReq.providerCallId ?? null;
          const note = JSON.stringify({
            childRunId: result.childRunId, requestId, status: result.status, summary: result.summary,
            output: result.output, artifactRefs: result.artifactRefs, error: result.error,
          });
          if (providerCallId) await appendToolMessageIdempotent(providerCallId, note);
          const observation = createObservation({
            runId: run.runId, actionId: null, stepId: childReq.parentStepId ?? null,
            kind: 'child_result',
            payload: {
              status: result.status === 'completed' ? 'completed' : 'error',
              childRunId: result.childRunId, childRequestId: requestId, resultStatus: result.status,
              summary: result.summary, output: result.output, artifactRefs: result.artifactRefs,
              error: result.error, text: note, historyPersisted: true, dispatched: true,
            },
            summary: String(result.summary ?? '').slice(0, 200), createdAt: nowIso(),
            metadata: { providerCallId, modelStepId: childReq.metadata?.modelStepId ?? null, childRunId: result.childRunId },
          });
          await persistObservationEvent(observation, null);
          collectObservation(observation);
          adapter.emit({
            type: 'child_result', childRunId: result.childRunId, childRequestId: requestId,
            status: result.status, summary: result.summary, runId: run.runId, turnId, observationId: observation.observationId,
          });
        }
        const waitStep = interruption.stepId ? steps.find((item) => item.stepId === interruption.stepId) : null;
        if (waitStep && waitStep.status === 'waiting') {
          const completed = transitionStep(waitStep, 'completed', { at: nowIso() });
          const idx = steps.findIndex((item) => item.stepId === waitStep.stepId);
          if (idx >= 0) steps[idx] = completed;
          await persistStepEvent(completed, 'step/completed');
        }
      }

      if (waitingResume && resumeState?.interruption && !['approval', 'child_run'].includes(resumeState.interruption.kind)) {
        const resolution = resumeState.resolution ?? resumeState.resumeRequest?.resolution ?? {};
        const rawValue = resolution.answer ?? resolution.text ?? resolution.content ?? resolution.input ?? resolution;
        const valueText = typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue);
        const content = `（等待${resumeState.interruption.kind}已解决）${valueText}`;
        const history = loadHistory(memberDir, sessionId);
        const exists = history.some((m) => m?.role === 'user' && JSON.stringify(m.content ?? '').includes(content));
        if (!exists) {
          const msg = { role: 'user', content };
          messages.push(msg);
          await appendHistoryIdempotentLocked(memberDir, sessionId, [msg], { lineId });
        } else if (!messages.some((m) => m?.role === 'user' && JSON.stringify(m.content ?? '').includes(content))) {
          messages.push({ role: 'user', content });
        }
      }

      const maxSteps = Number.isInteger(llm.maxSteps) && llm.maxSteps > 0 ? llm.maxSteps : DEFAULT_MAX_STEPS;
      for (step = 1; ; step += 1) {
        if (step > maxSteps) {
          adapter.emit({ type: 'status', phase: 'step_limit', maxSteps, runId: run.runId, turnId });
          throw new Error(`STEP_LIMIT:跑满 ${maxSteps} 步还没交回正文；把任务拆小，或直接汇报当前进展`);
        }
        if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' });
        assertOwnerCurrent();
        await drainSteering();

        const modelStepCreated = await createRunStep('model_generation');
        let modelStep = transitionStep(modelStepCreated.step, 'running', { at: nowIso() });
        replaceStep(modelStepCreated.index, modelStep);
        await persistStepEvent(modelStep, 'step/started');
        currentModelStep = { step: modelStep, index: modelStepCreated.index };
        adapter.emit({ type: 'status', phase: 'step_start', turn: 1, step, turnId, runId: run.runId, stepId: modelStep.stepId });
        const stepStartedAt = Date.now();

        await defaultHookRegistry.run('beforeModelCall', { step, model: llm.model, messageCount: messages.length, toolCount: chatTools.length });
        await enforceRequestBudget({ stepId: modelStep.stepId, legacyStep: step });

        const result = await runModelGeneration({
          run, step: modelStep, stepNumber: step, messages, tools: chatTools, llm, signal,
          emit: adapter.emit, turnId, startedAt,
        });
        // Phase 6.2/6.3：把 Context Projection 与 Model requestId 关联到本步，供 Trace 重建。
        try {
          appendEvent(memberDir, sessionId, {
            type: 'model/generation', turnId, runId: run.runId, stepId: modelStep.stepId, step,
            modelRequestId: result.modelRequestId ?? null,
            projectionId: contextProjection?.projectionId ?? null,
            model: llm.model, provider: member?.model?.provider ?? null,
            finishReason: result.finishReason, usage: result.usage ?? null,
          });
        } catch { /* 诊断事件失败不影响本轮 */ }
        assertOwnerCurrent();
        if (result.firstTokenAt && !firstTokenAt) firstTokenAt = result.firstTokenAt;
        if (result.usage) {
          lastUsage = result.usage;
          addUsage(turnUsage, result.usage);
        }
        adapter.emit({ type: 'status', phase: 'step_end', turn: 1, step, turnId, runId: run.runId, stepId: modelStep.stepId, usage: lastUsage ?? undefined });
        await defaultHookRegistry.run('afterModelResponse', { step, textChars: result.text.length, hasToolCalls: result.actionRequests.length > 0, usage: lastUsage ?? null });
        appendEvent(memberDir, sessionId, { type: 'step/end', step, turnId, runId: run.runId, stepId: modelStep.stepId, usage: lastUsage ?? null, ms: Date.now() - stepStartedAt });
        if (result.text !== '') appendEvent(memberDir, sessionId, { type: 'step/text', step, turnId, runId: run.runId, stepId: modelStep.stepId, text: result.text });
        modelStep = transitionStep(modelStep, 'completed', { at: nowIso() });
        replaceStep(modelStepCreated.index, modelStep);
        currentModelStep = null;
        await persistStepEvent(modelStep, 'step/completed');
        await persistence.recordGeneration(modelStep, {
          model: llm.model, provider: member?.model?.provider ?? null, finishReason: result.finishReason,
          usage: lastUsage, textChars: result.text.length, hasToolCalls: result.actionRequests.length > 0,
        });

        if (result.actionRequests.length === 0) {
          if (result.text !== '') {
            answer = result.text;
            messages.push(result.assistantMessage);
            await appendHistoryIdempotentLocked(memberDir, sessionId, [result.assistantMessage], { lineId });
          }
          const steersApplied = await drainSteering();
          if (steersApplied > 0) {
            answer = '';
            step = 0;
            await maybeCheckpoint('after_model', { resumeInfo: { kind: 'model_loop' } });
            continue;
          }
          const followups = await takeQueue(queuePath, 'followup').catch(() => []);
          if (followups.length > 0) {
            const [next, ...rest] = followups;
            if (rest.length > 0) await appendQueueMany(queuePath, rest);
            const visionFollow = withVision(next.text, llm.model, next.attachments, Array.isArray(llm.input) ? llm.input.includes('image') : null);
            const message = { role: 'user', content: visionFollow?.parts ?? visionFollow?.text ?? next.text };
            messages.push(message);
            await appendHistoryIdempotentLocked(memberDir, sessionId, [message], { lineId });
            adapter.emit({ type: 'followup_started', id: next.id, text: next.text, runId: run.runId });
            appendEvent(memberDir, sessionId, { type: 'followup/start', id: next.id, runId: run.runId });
            answer = '';
            step = 0;
            await maybeCheckpoint('after_model', { resumeInfo: { kind: 'model_loop' } });
            continue;
          }
          // 最终回答已落历史；在 Run 完成事件之前保存完成前检查点，供崩溃恢复直接完成。
          await maybeCheckpoint('before_completion', { resumeInfo: { kind: 'before_completion', answer } });
          break;
        }

        // 多工具调用：先把 assistant(tool_calls) 落历史，再逐个建 Action Execution Step + Action。
        messages.push(result.assistantMessage);
        await appendHistoryIdempotentLocked(memberDir, sessionId, [result.assistantMessage], { lineId });
        pendingRecords = new Map();
        const records = [];
        const childDelegations = [];
        for (const request of result.actionRequests) {
          if (request.tool === 'child_run' && childRunManager && run.kind !== 'child') {
            childDelegations.push(request);
            continue;
          }
          const actionStepCreated = await createRunStep('action_execution');
          const actionStep = actionStepCreated.step;
          const createdAction = actionExecutor.createActionForRequest({
            request, stepId: actionStep.stepId, modelStepId: modelStep.stepId,
          });
          const record = {
            request,
            providerCallId: request.providerCallId,
            toolName: request.tool,
            args: request.argsError ? {} : (request.args ?? {}),
            argsError: request.argsError,
            action: createdAction,
            step: actionStep,
            stepIndex: actionStepCreated.index,
            modelStepId: modelStep.stepId,
            observation: null,
            finalized: false,
            persistedActionEvents: new Set(),
          };
          records.push(record);
          actionRecords.push(record);
          pendingRecords.set(request.providerCallId, record);
          await persistActionEvent('action/proposed', record);
        }

        for (const request of result.actionRequests) {
          const signature = callFingerprint(request.tool, request.argumentsText);
          const seen = (signatureCount.get(signature) ?? 0) + 1;
          signatureCount.set(signature, seen);
          if (seen > TOOL_REPEAT_LIMIT) {
            throw new Error(`TOOL_REPEAT:${request.tool} 已经用同样的参数连调 ${seen} 次，停下来换个做法（或直接回答）`);
          }
          consecutiveSameTool = request.tool === lastToolName ? consecutiveSameTool + 1 : 1;
          lastToolName = request.tool;
          if (consecutiveSameTool > TOOL_CONSECUTIVE_LIMIT) {
            throw new Error(`TOOL_CONSECUTIVE:${request.tool} 已经连续调用 ${consecutiveSameTool} 次，停下来先汇报进展或换个做法`);
          }
        }
        for (const record of records) {
          const safeArgs = scrubToolInput(record.args);
          adapter.emit({
            type: 'tool_call', providerCallId: record.providerCallId, actionId: record.action.actionId,
            tool: record.toolName, input: safeArgs, at: Date.now(), turnId, runId: run.runId,
            stepId: record.step.stepId, modelStepId: record.modelStepId,
          });
          appendEvent(memberDir, sessionId, {
            type: 'tool/call', callId: record.providerCallId, providerCallId: record.providerCallId,
            actionId: record.action.actionId, tool: record.toolName, turnId, runId: run.runId,
            stepId: record.step.stepId, modelStepId: record.modelStepId,
            input: JSON.stringify(safeArgs).slice(0, 600),
          });
        }
        for (const request of childDelegations) {
          const safeArgs = scrubToolInput(request.argsError ? {} : (request.args ?? {}));
          adapter.emit({
            type: 'tool_call', providerCallId: request.providerCallId, tool: 'child_run',
            input: safeArgs, at: Date.now(), turnId, runId: run.runId,
          });
          appendEvent(memberDir, sessionId, {
            type: 'tool/call', callId: request.providerCallId, providerCallId: request.providerCallId,
            tool: 'child_run', turnId, runId: run.runId, input: JSON.stringify(safeArgs).slice(0, 600),
          });
        }
        await maybeCheckpoint('before_actions', { resumeInfo: { kind: 'action_batch' } });

        const finishRecord = finishActionRecord;

        if (records.length > 1 && records.every((record) => isParallelReadOnly(record.toolName))) {
          const outcomes = await Promise.allSettled(records.map((record) => actionExecutor.dispatch(record)));
          let firstError = null;
          for (const settled of outcomes) {
            if (settled.status === 'fulfilled') await finishRecord(settled.value);
            else if (firstError === null) firstError = settled.reason;
          }
          if (firstError !== null) throw firstError;
        } else {
          for (const record of records) {
            const outcome = await actionExecutor.dispatch(record);
            await finishRecord(outcome);
          }
        }
        await maybeCheckpoint('after_actions', { resumeInfo: { kind: 'model_loop' } });

        if (childDelegations.length > 0) {
          // 显式 Child Run 委派：先持久化 ChildRunRequest/子 Run，再让父 Run 进入 waiting/child_run。
          const waitStepCreated = await createRunStep('waiting');
          const waitStep = waitStepCreated.step;
          const delegated = [];
          for (const request of childDelegations) {
            if (request.argsError) {
              const note = `CHILD_RUN_REQUEST_INVALID:参数解析失败：${request.argsError}`;
              await appendToolMessageIdempotent(request.providerCallId, note);
              adapter.emit({ type: 'tool_result', providerCallId: request.providerCallId, status: 'error', result: note, outcome: 'not_dispatched', turnId, runId: run.runId, stepId: waitStep.stepId });
              continue;
            }
            const args = request.args && typeof request.args === 'object' && !Array.isArray(request.args) ? request.args : {};
            try {
              const made = await childRunManager.requestChildRun({
                parentSessionId: sessionId, parentRunId: run.runId, parentStepId: waitStep.stepId,
                objective: args.objective, input: args.input ?? {}, contextRefs: args.contextRefs ?? [],
                expectedOutput: args.expectedOutput ?? null, allowedCapabilities: args.allowedCapabilities ?? [],
                providerCallId: request.providerCallId ?? null, modelStepId: modelStep.stepId ?? null,
                memberId, persistence, schedule: false, now: nowIso(),
              });
              persistence = made.persistence ?? persistence;
              delegated.push({ request: made.childRequest, providerCallId: request.providerCallId });
              adapter.emit({
                type: 'child_requested', childRequest: made.childRequest, childRunId: made.childRunId,
                providerCallId: request.providerCallId, runId: run.runId, turnId, stepId: waitStep.stepId,
              });
            } catch (error) {
              const note = `CHILD_RUN_REQUEST_REJECTED:${error?.code ?? 'CHILD_REQUEST_FAILED'}:${String(error?.message ?? error)}`;
              await appendToolMessageIdempotent(request.providerCallId, note);
              adapter.emit({ type: 'tool_result', providerCallId: request.providerCallId, status: 'error', result: note, outcome: 'not_dispatched', turnId, runId: run.runId, stepId: waitStep.stepId });
            }
          }
          if (delegated.length > 0) {
            const requestIds = delegated.map((item) => item.request.requestId).filter((id) => id);
            const waited = await createInterruptionWait({
              memberDir, sessionId, runId: run.runId, memberId, stepId: waitStep.stepId,
              ...(fencedOwner ? { owner: fencedOwner } : {}),
              kind: 'child_run', reason: `等待 ${delegated.length} 个 Child Run`, requestedBy: 'model',
              payload: {
                childRequestIds: requestIds,
                providerCallIds: delegated.map((item) => item.providerCallId).filter(Boolean),
              },
              now: nowIso(),
            });
            persistence = waited.persistence;
            run = waited.run;
            waitingReason = 'child_run';
            await maybeCheckpoint('waiting', {
              resumeInfo: {
                kind: 'interruption', interruptionKind: 'child_run',
                interruptionId: waited.interruption.interruptionId,
                childRequestIds: requestIds,
              },
            });
            if (toolJournal && !toolJournalFinished) { toolJournalFinished = true; try { toolJournal.finish('waiting'); } catch { /* ignore */ } }
            adapter.emit({
              type: 'status', phase: 'interruption_waiting', waitingReason: 'child_run',
              interruptionId: waited.interruption.interruptionId, runId: run.runId, turnId,
              stepId: waitStep.stepId, childRequestIds: requestIds,
            });
            // 父 Run 等待与 Checkpoint 已落盘，再调度子 Run（独立子 Session Actor + 同一 Scheduler 容量）。
            try { await childRunManager.scheduleChildRequests(requestIds, { parentSessionId: sessionId, parentRunId: run.runId }); }
            catch (error) { adapter.emit({ type: 'status', phase: 'child_schedule_failed', error: String(error?.message ?? error).slice(0, 200), runId: run.runId }); }
            return {
              ok: true, waiting: true, waitingReason: 'child_run', answer: '',
              run, interruption: waited.interruption, childRequests: delegated.map((item) => item.request),
              steps, actions: actionRecords.map((record) => record.action), observations,
              runContext: context, context: null,
            };
          }
          // 所有委派请求都被 runtime 拒绝：继续普通模型循环（错误已作为 tool message 回填）。
        }
      }
    } catch (error) {
      if (error?.code === 'ACTION_AWAITING_APPROVAL' && error.approval && error.record) {
        loopHandled = true;
        // Phase 5.2：策略 require_approval → Action awaiting_approval（已由 ActionExecutor 落盘）
        // → Approval 已持久化 → Interruption 文件/事件 → Run waiting → Checkpoint。
        const approval = error.approval;
        const waitRecord = error.record;
        const waited = await createInterruptionWait({
          memberDir, sessionId, runId: run.runId, memberId, stepId: waitRecord.step.stepId,
          ...(fencedOwner ? { owner: fencedOwner } : {}),
          kind: 'approval', reason: `等待审批：${waitRecord.toolName}`,
          requestedBy: 'policy',
          payload: {
            approvalId: approval.approvalId, actionId: waitRecord.action.actionId,
            tool: waitRecord.toolName, actionFingerprint: approval.actionFingerprint,
            policyVersion: approval.policyVersion,
          },
          now: nowIso(),
        });
        persistence = waited.persistence;
        run = waited.run;
        waitingReason = 'approval';
        await maybeCheckpoint('waiting', {
          resumeInfo: {
            kind: 'interruption', interruptionKind: 'approval',
            interruptionId: waited.interruption.interruptionId,
            approvalId: approval.approvalId, actionId: waitRecord.action.actionId,
            actionStepId: waitRecord.step.stepId,
          },
        });
        if (toolJournal && !toolJournalFinished) { toolJournalFinished = true; try { toolJournal.finish('waiting'); } catch { /* ignore */ } }
        adapter.emit({
          type: 'status', phase: 'interruption_waiting', waitingReason: 'approval',
          interruptionId: waited.interruption.interruptionId, approvalId: approval.approvalId,
          runId: run.runId, turnId, stepId: waitRecord.step.stepId, actionId: waitRecord.action.actionId,
        });
        adapter.emit({
          type: 'approval_requested', approval, interruption: waited.interruption,
          waitingReason: 'approval', runId: run.runId, turnId, sessionId,
          stepId: waitRecord.step.stepId, actionId: waitRecord.action.actionId,
        });
        appendEvent(memberDir, sessionId, {
          type: 'approval/requested', approvalId: approval.approvalId, interruptionId: waited.interruption.interruptionId,
          actionId: waitRecord.action.actionId, tool: waitRecord.toolName, turnId, runId: run.runId,
        });
        return {
          ok: true, waiting: true, waitingReason: 'approval', answer: '',
          run, interruption: waited.interruption, approval,
          steps, actions: actionRecords.map((record) => record.action), observations,
          runContext: context, context: null,
        };
      }
      loopHandled = true;
      turnError = String(error?.message ?? error);
      if (isOwnerFenceError(error)) {
        // 旧 Owner 被接管后只允许退出：不再写共享 Session 历史、旧诊断事件或伪造未派发结果。
        ownerFencedOut = true;
        pendingRecords.clear();
        throw error;
      }
      // 补齐未回填的 tool_call，保持 assistant(tool_calls) 与 tool 结果成对。
      // 未派发 → not_dispatched；已派发未确认 → outcome_unknown（绝不写成「没有执行」）。
      unresolvedPending = false;
      let existingHistory = new Set();
      try {
        existingHistory = new Set(loadHistory(memberDir, sessionId).filter((m) => m?.role === 'tool' && m.tool_call_id).map((m) => String(m.tool_call_id)));
      } catch { existingHistory = new Set(); }
      for (const record of pendingRecords.values()) {
        const callId = record.providerCallId;
        const meta = { tool: record.toolName, runId: run.runId, stepId: record.step.stepId, modelStepId: record.modelStepId };
        let entry = null;
        try { entry = toolJournal?.getCall(callId) ?? null; } catch { entry = null; }
        const state = entry?.state ?? 'prepared';
        let unsafe = UNSAFE_RECOVERY_STATES.has(state);
        // Action 状态先收尾：已派发未知/未确认→outcome_unknown；预派发拒绝→not_dispatched。
        let actionStatus = record.action?.status;
        try {
          if (['proposed', 'awaiting_approval', 'authorized'].includes(actionStatus)) {
            actionExecutor.transitionAction(record, 'not_dispatched', { at: nowIso() });
            actionStatus = record.action?.status;
          } else if (actionStatus === 'dispatching') {
            // 已进入 dispatching 但工具未确认：保守按未知处理，绝不回到可重派状态。
            actionExecutor.transitionAction(record, 'outcome_unknown', { at: nowIso() });
            actionStatus = record.action?.status;
          } else if (actionStatus === 'dispatched') {
            if (unsafe) actionExecutor.transitionAction(record, 'outcome_unknown', { at: nowIso() });
            actionStatus = record.action?.status;
          }
        } catch { /* 状态收尾冲突不覆盖主异常；Observation/Journal 仍保留 outcome_unknown 安全语义 */ }
        if (record.action?.status === 'outcome_unknown') unsafe = true;
        const note = unsafe
          ? `工具已派发但结果未知或无法确认（状态：${state}）：本轮只停止等待，不能确认操作没有发生；不要自动重试，请先人工核实结果`
          : (state === 'result_received' ? '工具结果已收到但历史落盘未完成：已保留恢复日志，不要自动重试' : (state === 'failed_confirmed' ? '工具执行失败（已确认未派发/未产生未决副作用）' : '本轮中止：工具没有派发（未执行，无副作用）'));
        const stored = entry?.resultMessage && typeof entry.resultMessage.content !== 'undefined'
          ? { role: 'tool', tool_call_id: callId, content: entry.resultMessage.content }
          : (record.observation?.payload?.text ? noteToolMessage(callId, record.observation.payload.text) : noteToolMessage(callId, note));
        const toolMessage = { role: 'tool', tool_call_id: callId, content: stored.content };
        let historyPersisted = existingHistory.has(callId);
        if (!historyPersisted) {
          messages.push(toolMessage);
          try {
            const appended = await appendHistoryIdempotentLocked(memberDir, sessionId, [toolMessage], { lineId });
            historyPersisted = appended.appended > 0 || appended.skipped > 0;
            existingHistory.add(callId);
          } catch { historyPersisted = false; }
        }
        const observation = record.observation ?? actionExecutor.createFailureObservation(record, { unsafe, state, note, error: turnError ?? '' });
        record.observation = observation;
        try {
          if (!entry) {
            toolJournal.setCall(callId, {
              turnId: journalTurnId, runId: run.runId, stepId: record.step.stepId, modelStepId: record.modelStepId ?? null,
              callId, providerCallId: callId, actionId: record.action.actionId, tool: record.toolName,
              state: historyPersisted ? (unsafe ? 'outcome_unknown' : 'not_dispatched') : 'prepared',
              resultMessage: journalToolMessage({ content: stored.content }), historyPersisted,
              finishedAt: nowIso(), observationId: observation.observationId, actionState: actionStatus,
              observation,
            });
          } else if (state === 'result_received') {
            if (historyPersisted) {
              toolJournal.setCall(callId, {
                ...entry, state: 'result_persisted', historyPersisted: true, persistedAt: nowIso(),
                actionId: record.action.actionId, providerCallId: callId, observationId: observation.observationId, actionState: actionStatus,
              });
            } else {
              toolJournal.setCall(callId, {
                ...entry, state: 'result_received', historyPersisted: false,
                actionId: record.action.actionId, providerCallId: callId, observationId: observation.observationId, actionState: actionStatus,
              });
            }
          } else if (unsafe) {
            toolJournal.setCall(callId, {
              ...entry, state: 'outcome_unknown', resultMessage: journalToolMessage({ content: stored.content }),
              historyPersisted, finishedAt: nowIso(), actionId: record.action.actionId,
              providerCallId: callId, observationId: observation.observationId, actionState: actionStatus, observation,
            });
          } else if (state === 'prepared') {
            toolJournal.setCall(callId, {
              ...entry, state: historyPersisted ? 'not_dispatched' : 'prepared',
              resultMessage: journalToolMessage({ content: stored.content }), historyPersisted,
              finishedAt: nowIso(), actionId: record.action.actionId, providerCallId: callId,
              observationId: observation.observationId, actionState: actionStatus, observation,
            });
          } else {
            toolJournal.setCall(callId, {
              ...entry, resultMessage: entry.resultMessage ?? journalToolMessage({ content: stored.content }),
              historyPersisted, actionId: record.action.actionId, providerCallId: callId,
              observationId: observation.observationId, actionState: actionStatus, observation,
            });
          }
        } catch { /* 日志写失败保留原日志；恢复屏障仍能识别未决状态 */ }
        collectObservation(observation);
        try { await persistObservationEvent(observation, record); } catch { /* 记录失败不覆盖主异常 */ }
        try {
          if (record.action?.status === 'outcome_unknown') await persistActionEvent('action/outcome_unknown', record);
          else if (['succeeded', 'failed_confirmed', 'not_dispatched', 'cancelled'].includes(record.action?.status)) {
            await persistActionEvent('action/result_persisted', record);
          }
        } catch { /* 记录失败保留原异常 */ }
        try {
          record.step = actionExecutor.finalizeStep(record);
          replaceStep(record.stepIndex, record.step);
          await persistStepTerminal(record.step);
        } catch { /* 状态收尾失败不覆盖主异常 */ }
        if (unsafe || record.action?.status === 'outcome_unknown' || (state === 'result_received' && !historyPersisted)) unresolvedPending = true;
        const outcome = unsafe ? 'unknown' : (state === 'result_received' ? 'result_received' : 'not_dispatched');
        const emitNote = unsafe ? note : (state === 'result_received' ? '工具结果已收到但历史未落盘：恢复日志已保留，不要自动重试' : note);
        adapter.emit({
          type: 'tool_result', providerCallId: callId, actionId: record.action.actionId,
          observationId: observation.observationId, status: 'error', result: emitNote, at: Date.now(),
          turnId, runId: meta.runId, stepId: meta.stepId, modelStepId: meta.modelStepId, outcome,
        });
        appendEvent(memberDir, sessionId, {
          type: 'tool/result', callId, providerCallId: callId, actionId: record.action.actionId,
          observationId: observation.observationId, tool: record.toolName, status: 'error',
          turnId, runId: meta.runId, stepId: meta.stepId, modelStepId: meta.modelStepId,
          skipped: outcome !== 'not_dispatched' && !unsafe, outcome,
        });
      }
      pendingRecords.clear();
      // 收尾当前 model step。
      try {
        if (currentModelStep) {
          const target = signal?.aborted || error?.name === 'AbortError' ? 'cancelled' : 'failed';
          const next = transitionStep(currentModelStep.step, target, { at: nowIso() });
          replaceStep(currentModelStep.index, next);
          await persistStepEvent(next, target === 'cancelled' ? 'step/cancelled' : 'step/failed');
          currentModelStep = null;
        }
      } catch { /* ignore */ }
      // Run 状态收尾：存在未决工具副作用/结果时进入 waiting outcome_reconciliation，绝不伪装终态。
      try {
        if (!domainIsTerminal(run.status)) {
          if (unresolvedPending || error?.code === 'TOOL_OUTCOME_UNKNOWN') {
            if (run.status === 'running') {
              run = transitionRun(run, 'waiting', { at: nowIso(), waitingReason: 'outcome_reconciliation' });
              await persistence.recordRun(run, 'run/waiting');
            }
          } else if (signal?.aborted || error?.name === 'AbortError') {
            run = transitionRun(run, 'cancelling', { at: nowIso() });
            await persistence.recordRun(run, 'run/cancelling');
            run = transitionRun(run, 'cancelled', { at: nowIso() });
            await persistence.recordRun(run, 'run/cancelled');
          } else {
            run = transitionRun(run, 'failed', { at: nowIso(), error: turnError });
            await persistence.recordRun(run, 'run/failed');
          }
        }
      } catch (persistError) {
        turnError = `${turnError}; RUN_STATE_PERSIST_FAILED:${persistError?.message ?? persistError}`;
      }
      await defaultHookRegistry.run('turn.failed', { sessionId, lineId, error: turnError });
      throw error;
    }

    // 成功终态：先把 Run completed 持久化，再发 final / 返回；失败则进入外层异常收尾。
    run = transitionRun(run, 'completed', { at: nowIso() });
    await persistence.recordRun(run, 'run/completed');
    const contextInfo = {
      ...contextEstimate,
      promptTokens: lastUsage?.prompt_tokens ?? null,
      contextWindow: Number(llm.contextWindow) > 0 ? Number(llm.contextWindow) : null,
      usageSource: lastUsage?.prompt_tokens !== undefined ? 'usage' : null,
      source: lastUsage?.prompt_tokens !== undefined ? 'usage' : 'estimate',
      budget: budgetBreakdown ? {
        sections: budgetBreakdown.sections,
        estimatedInput: budgetBreakdown.estimatedInput,
        estimatedWindowRatio: budgetBreakdown.estimatedWindowRatio,
        source: budgetBreakdown.source,
      } : null,
      sections: contextPlan ? contextPlan.sections : null,
      overBudget: lastRequestBudget ? lastRequestBudget.total > (lastRequestBudget.window ?? Infinity) : (contextPlan ? contextPlan.overWindow : null),
      requestBudget: lastRequestBudget,
      budgetSuggestions: contextPlan ? contextPlan.suggestions : null,
    };
    await defaultHookRegistry.run('turn.completed', { sessionId, lineId, answerChars: answer.length, usage: lastUsage ?? null, durationMs: Date.now() - startedAt });
    adapter.emit({
      type: 'final', sessionId, turnId, runId: run.runId, reason: { kind: 'completed' }, model: llm.model,
      provider: member?.model?.provider ?? null, contextWindow: Number(llm.contextWindow) > 0 ? Number(llm.contextWindow) : null,
      role: llm.role ?? null, permissionLevel: permissionLevelOf(turnMember),
      researchPlan: planMode ? planStage : null, text: answer, usage: lastUsage ?? undefined,
      turnUsage: { ...turnUsage }, durationMs: Date.now() - startedAt, firstTokenMs: firstTokenAt ? firstTokenAt - startedAt : null,
      mcpMs: active?.stats?.mcpMs ?? null, context: contextInfo,
    });
    return {
      answer,
      run,
      steps,
      actions: actionRecords.map((record) => record.action),
      observations,
      runContext: context,
      context: contextInfo,
    };
  } catch (error) {
    if (!loopHandled) {
      // 初始化/上下文/Prompt/用户消息落盘等模型循环之前的失败也要收尾 Run/日志/事件。
      turnError = String(error?.message ?? error);
      if (isOwnerFenceError(error)) {
        ownerFencedOut = true;
        throw error;
      }
      try {
        if (!domainIsTerminal(run.status)) {
          if (signal?.aborted || error?.name === 'AbortError') {
            run = transitionRun(run, 'cancelling', { at: nowIso() });
            await persistence.recordRun(run, 'run/cancelling');
            run = transitionRun(run, 'cancelled', { at: nowIso() });
            await persistence.recordRun(run, 'run/cancelled');
          } else {
            run = transitionRun(run, 'failed', { at: nowIso(), error: turnError });
            await persistence.recordRun(run, 'run/failed');
          }
        }
      } catch (persistError) {
        turnError = `${turnError}; RUN_STATE_PERSIST_FAILED:${persistError?.message ?? persistError}`;
      }
      await defaultHookRegistry.run('turn.failed', { sessionId, lineId, error: turnError });
    }
    throw error;
  } finally {
    if (!cleanedUp) {
      cleanedUp = true;
      if (ownRuntime && active) { try { active.close(); } catch { /* ignore */ } }
      if (toolJournal && !toolJournalFinished) {
        toolJournalFinished = true;
        try { toolJournal.finish(waitingReason ? 'waiting' : (turnError ? 'failed' : (signal?.aborted ? 'cancelled' : 'completed'))); } catch { /* 日志失败不覆盖主异常 */ }
      }
      if (!legacyTurnEnded && !ownerFencedOut) {
        legacyTurnEnded = true;
        appendEvent(memberDir, sessionId, {
          type: 'turn/end',
          turnId,
          runId: run.runId,
          reason: waitingReason ? 'waiting' : (turnError ? 'error' : 'completed'),
          ...(waitingReason ? { waitingReason, waiting: true } : {}),
          error: turnError ?? undefined,
          durationMs: Date.now() - startedAt,
          firstTokenMs: firstTokenAt ? firstTokenAt - startedAt : null,
          mcpMs: active?.stats?.mcpMs ?? null,
          usage: lastUsage ?? null,
          turnUsage: { ...turnUsage },
          answerChars: answer.length,
          model: llm.model,
          provider: member?.model?.provider ?? null,
          contextWindow: Number(llm.contextWindow) > 0 ? Number(llm.contextWindow) : null,
          role: llm.role ?? null,
        });
      }
    }
  }
}

// 兼容别名：需要详细对象的调用方使用 runCoordinator；旧调用方使用 agent.runTurn()。
export const executeRun = runCoordinator;
