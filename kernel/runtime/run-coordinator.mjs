// Run Coordinator：单次 Turn 的主执行路径。
// 负责 Run/Step/Action/Observation 生命周期编排、Agent Loop 调用、Action Executor 调度、
// Observation 回填模型上下文、Steering/Context/Budget 门禁与 Run 终态收尾。
// 不直接实现模型协议、工具实现或 Prompt 内容；这些分别交给 Agent Loop、Action Executor、Prompt Composer。
import crypto from 'node:crypto';
import { loadModel, AUX_MODEL } from '../model.mjs';
import { createRuntime } from '../mcp/manager.mjs';
import { isParallelReadOnly, isPlanAllowed, isToolAllowedForMember } from '../mcp/policy.mjs';
import { permissionLevelOf } from '../permissions.mjs';
import { composeSystemPrompt } from '../prompt/composer.mjs';
import { sessionExecutionContext } from '../execution-context.mjs';
import { appendHistoryLocked, appendEvent, loadHistory } from '../session.mjs';
import { loadActiveLine } from '../conversation.mjs';
import { defaultHookRegistry } from '../hooks.mjs';
import { queueFileOf, takeQueue, appendQueueMany } from '../queue.mjs';
import { createToolJournal, resultDigest, UNSAFE_RECOVERY_STATES } from '../tool-journal.mjs';
import {
  prepareActiveContext, buildContextBreakdown, estimateMessagesTokens,
  buildContextPlan, partsFromPromptSections, evaluateRequestBudget,
} from '../context/index.mjs';
import {
  createRun, transitionRun, createStep, transitionStep,
} from '../domain/index.mjs';
import { createRunContext, bindRunContextRuntime } from './run-context.mjs';
import { createLegacyEventAdapter } from './legacy-event-adapter.mjs';
import { recoverToolJournals } from './tool-recovery.mjs';
import { runModelGeneration } from './agent-loop.mjs';
import { createActionExecutor } from './action-executor.mjs';
import { withVision } from './attachments.mjs';
import { messagesForWire, scrubToolInput, callFingerprint } from './message-utils.mjs';
import { noteToolMessage, journalToolMessage } from './tool-result.mjs';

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

/**
 * 执行一个 Turn 的主 Run。返回详细结果 { answer, run, steps, actions, observations, context }；
 * `kernel/agent.mjs` 的 runTurn() 是对 `.answer` 的兼容包装。
 */
export async function runCoordinator(options = {}) {
  const {
    member = {}, memberDir = '', sessionId, text, attachments, emit, signal, llm, runtime, mode, researchStage,
    taskId = null, onObservation = null,
  } = options;
  const memberId = typeof member?.id === 'string' && member.id ? member.id : 'unknown';
  const startedAt = Date.now();
  const createdAt = new Date(startedAt).toISOString();
  const turnId = `turn-${startedAt.toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const requestedPlan = mode === 'plan' || mode === 'research_plan';
  const planMode = requestedPlan;
  const planStage = researchStage === 'planning' ? 'planning' : 'research';
  const permissionLevel = permissionLevelOf(member);
  const executionContext = member.executionContext ?? sessionExecutionContext(member, sessionId);
  const turnMember = executionContext ? { ...member, executionContext } : member;
  const rawEmit = typeof emit === 'function' ? emit : () => {};

  // 每次 Turn 创建一个 Primary Run + 独立的 invocation-scoped RunContext。
  let run = createRun({
    memberId, sessionId, turnId, kind: 'primary', status: 'created', createdAt,
    ...(taskId ? { taskId } : {}),
  }, { now: createdAt });
  run = transitionRun(run, 'running', { at: nowIso() });
  const adapter = createLegacyEventAdapter({ emit: rawEmit, runId: run.runId, turnId, sessionId, memberId });
  const context = createRunContext({
    memberId, sessionId, turnId, runId: run.runId, taskId: taskId ?? null,
    permissionLevel, sessionMode: planMode ? 'research_plan' : 'normal',
    researchStage: planMode ? planStage : null,
    executionContext: turnMember.executionContext ?? null,
    runtime: null, model: llm, signal: signal ?? null, emit: adapter.emit,
    startedAt: createdAt, member: turnMember, memberDir,
  });

  const turnUsage = newUsageTotal();
  const queuePath = queueFileOf(memberDir, sessionId);
  adapter.emit({ type: 'status', phase: 'turn_start', turnId, turn: 1, at: startedAt, runId: run.runId, mode: planMode ? 'research_plan' : 'normal', ...(planMode ? { stage: planStage } : {}) });
  appendEvent(memberDir, sessionId, { type: 'turn/start', turnId, turn: 1, runId: run.runId, mode: planMode ? 'research_plan' : 'normal', ...(planMode ? { stage: planStage } : {}) });

  const ownRuntime = runtime === undefined;
  const active = runtime ?? await createRuntime({ member: turnMember, memberDir, emit: adapter.emit, getSessionId: context.getSessionId });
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
  const tools = active.tools;
  const roleAllowed = tools.filter((tool) => isToolAllowedForMember(tool, turnMember));
  const availableTools = planMode ? roleAllowed.filter((tool) => isPlanAllowed(tool, { stage: planStage })) : roleAllowed;

  let activeLine = loadActiveLine(memberDir, sessionId);
  const lineId = activeLine.lineId;
  // 恢复屏障必须先于任何模型请求：已派发未确认结果不允许自动重试/继续。
  const recoveredJournals = await recoverToolJournals({ memberDir, sessionId, lineId, excludeTurnId: turnId });
  if (recoveredJournals.recovered.length > 0) activeLine = loadActiveLine(memberDir, sessionId);
  const toolJournal = createToolJournal({ memberDir, memberId, sessionId, turnId });
  await defaultHookRegistry.run('turn.started', { memberId, sessionId, lineId, mode: planMode ? 'research_plan' : 'normal' });

  const summaryLlm = (() => { try { return loadModel({ model: { ...AUX_MODEL } }); } catch { return null; } })();
  const historyTask = prepareActiveContext({
    memberDir, sessionId, llm, summaryLlm, emit: adapter.emit, signal, branchId: lineId, activeMessages: activeLine.messages,
    onUsage: (usage) => addUsage(turnUsage, usage),
  });
  const [contextResult, composed] = await Promise.all([
    historyTask,
    composeSystemPrompt({ member: turnMember, memberDir, sessionId, runtime: active, text, emit: adapter.emit, planMode, researchStage: planStage }),
  ]);
  const history = contextResult.messages;
  if (contextResult.info?.compacted) {
    await defaultHookRegistry.run('context.compacted', { sessionId, blockId: contextResult.info.blockId ?? null, lineId });
  }
  const contextEstimate = {
    activeTokens: contextResult.info?.activeTokens ?? null,
    activeMessages: history.length,
    source: 'estimate',
    compacted: Boolean(contextResult.info?.compacted),
    compactReason: contextResult.info?.reason ?? '',
    blockId: contextResult.info?.blockId ?? null,
    branchId: contextResult.info?.branchId ?? lineId,
    lineId,
    compressedTokens: contextResult.info?.compressedTokens ?? null,
    recentTokens: contextResult.info?.recentTokens ?? null,
  };
  let system = composed.text;
  try {
    const toolSchemaHashes = {};
    for (const tool of availableTools) {
      const schema = JSON.stringify(tool.parameters ?? {});
      toolSchemaHashes[tool.name] = crypto.createHash('sha1').update(schema).digest('hex').slice(0, 12);
    }
    appendEvent(memberDir, sessionId, {
      type: 'prompt/structure',
      turnId,
      runId: run.runId,
      composerVersion: composed.meta.version ?? null,
      permissionLevel: permissionLevelOf(turnMember),
      researchPlan: composed.meta.researchPlan ?? null,
      toolSchemaHashes,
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
  if (planMode) adapter.emit({ type: 'status', phase: 'plan_mode', mode: 'research_plan', stage: planStage, runId: run.runId, blockedTools: tools.length - availableTools.length });
  else if (roleAllowed.length < tools.length) adapter.emit({ type: 'status', phase: 'permission_policy', permissionLevel: permissionLevelOf(turnMember), runId: run.runId, blockedTools: tools.length - roleAllowed.length });

  const messages = [
    ...(typeof system === 'string' && system.trim() !== '' ? [{ role: 'system', content: system }] : []),
    ...history,
    { role: 'user', content: text },
  ];
  const turnStart = messages.length - 1;
  const vision = withVision(text, llm.model, attachments, Array.isArray(llm.input) ? llm.input.includes('image') : null);
  if (vision) messages[turnStart] = { role: 'user', content: vision.parts ?? vision.text };
  else if (Array.isArray(attachments) && attachments.length > 0) messages[turnStart] = { role: 'user', content: '（用户附了附件，但没有可以读取的内容）' };
  await appendHistoryLocked(memberDir, sessionId, [messages[turnStart]], { lineId });

  const hiddenTools = new Set();
  if (composed.meta?.memoryPrefetched) hiddenTools.add('mcp__memory__memory_context');
  const chatTools = availableTools.filter((tool) => !hiddenTools.has(tool.name));

  let budgetBreakdown = null;
  try {
    budgetBreakdown = buildContextBreakdown({
      llm,
      systemChars: typeof system === 'string' ? system.length : 0,
      historyTokens: estimateMessagesTokens(history),
      inputChars: text.length,
      attachmentChars: (Array.isArray(attachments) ? attachments : []).reduce((sum, item) => sum + (Number.isFinite(Number(item?.size)) ? Number(item.size) : 0), 0),
      tools: chatTools,
    });
  } catch { /* 预算拆分失败不影响本轮 */ }
  let contextPlan = null;
  try {
    const parts = partsFromPromptSections(composed.meta?.sections ?? []);
    parts.recent_history = contextResult.info?.recentTokens ?? estimateMessagesTokens(history);
    parts.compressed_history = contextResult.info?.compressedTokens ?? 0;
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

  let answer = '';
  let lastUsage = null;
  let step = 0;
  let turnError = null;
  let lastRequestBudget = null;
  let firstTokenAt = null;
  let completed = false;
  let signatureCount = new Map();
  let lastToolName = '';
  let consecutiveSameTool = 0;
  let currentModelStep = null;
  let stepSequence = 0;
  const steps = [];
  const actionRecords = [];
  const observations = [];
  let pendingRecords = new Map();

  const collectObservation = (observation) => {
    if (!observation || typeof observation !== 'object') return;
    if (!observations.some((item) => item.observationId === observation.observationId)) {
      observations.push(observation);
      try { onObservation?.(observation); } catch { /* 观察回调失败不影响主流程 */ }
    }
  };

  const createRunStep = (kind) => {
    stepSequence += 1;
    const created = createStep({ runId: run.runId, sequence: stepSequence, kind, status: 'pending' }, { now: nowIso() });
    const index = steps.length;
    steps.push(created);
    return { step: created, index };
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
      await appendHistoryLocked(memberDir, sessionId, [message], { lineId });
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

  // Action Executor 通过该回调把 Observation 交给 Coordinator 回填模型上下文/历史。
  const onObservationReady = async ({ toolMessage }) => {
    messages.push(toolMessage);
    await appendHistoryLocked(memberDir, sessionId, [toolMessage], { lineId });
  };
  const actionExecutor = createActionExecutor({
    member: turnMember, memberDir, sessionId, turnId, runId: run.runId, llm, runtime: active,
    toolJournal, events: adapter, allowedTools: chatTools, allTools: tools,
    planMode, planStage, signal, hooks: defaultHookRegistry, onObservationReady,
  });

  try {
    const maxSteps = Number.isInteger(llm.maxSteps) && llm.maxSteps > 0 ? llm.maxSteps : DEFAULT_MAX_STEPS;
    for (step = 1; ; step += 1) {
      if (step > maxSteps) {
        adapter.emit({ type: 'status', phase: 'step_limit', maxSteps, runId: run.runId, turnId });
        throw new Error(`STEP_LIMIT:跑满 ${maxSteps} 步还没交回正文；把任务拆小，或直接汇报当前进展`);
      }
      if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' });
      await drainSteering();

      const modelStepCreated = createRunStep('model_generation');
      let modelStep = transitionStep(modelStepCreated.step, 'running', { at: nowIso() });
      replaceStep(modelStepCreated.index, modelStep);
      currentModelStep = { step: modelStep, index: modelStepCreated.index };
      adapter.emit({ type: 'status', phase: 'step_start', turn: 1, step, turnId, runId: run.runId, stepId: modelStep.stepId });
      const stepStartedAt = Date.now();

      await defaultHookRegistry.run('beforeModelCall', { step, model: llm.model, messageCount: messages.length, toolCount: chatTools.length });
      await enforceRequestBudget({ stepId: modelStep.stepId, legacyStep: step });

      const result = await runModelGeneration({
        run, step: modelStep, stepNumber: step, messages, tools: chatTools, llm, signal,
        emit: adapter.emit, turnId, startedAt,
      });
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

      if (result.actionRequests.length === 0) {
        if (result.text !== '') {
          answer = result.text;
          messages.push(result.assistantMessage);
          await appendHistoryLocked(memberDir, sessionId, [result.assistantMessage], { lineId });
        }
        const steersApplied = await drainSteering();
        if (steersApplied > 0) {
          answer = '';
          step = 0;
          continue;
        }
        const followups = await takeQueue(queuePath, 'followup').catch(() => []);
        if (followups.length > 0) {
          const [next, ...rest] = followups;
          if (rest.length > 0) await appendQueueMany(queuePath, rest);
          const visionFollow = withVision(next.text, llm.model, next.attachments, Array.isArray(llm.input) ? llm.input.includes('image') : null);
          const message = { role: 'user', content: visionFollow?.parts ?? visionFollow?.text ?? next.text };
          messages.push(message);
          await appendHistoryLocked(memberDir, sessionId, [message], { lineId });
          adapter.emit({ type: 'followup_started', id: next.id, text: next.text, runId: run.runId });
          appendEvent(memberDir, sessionId, { type: 'followup/start', id: next.id, runId: run.runId });
          answer = '';
          step = 0;
          continue;
        }
        completed = true;
        break;
      }

      // 多工具调用：先把 assistant(tool_calls) 落历史，再逐个建 Action Execution Step + Action。
      messages.push(result.assistantMessage);
      await appendHistoryLocked(memberDir, sessionId, [result.assistantMessage], { lineId });
      pendingRecords = new Map();
      const records = [];
      for (const request of result.actionRequests) {
        const actionStepCreated = createRunStep('action_execution');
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
        };
        records.push(record);
        actionRecords.push(record);
        pendingRecords.set(request.providerCallId, record);
      }

      if (!signatureCount) signatureCount = new Map();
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

      const finishRecord = async (outcome) => {
        const record = outcome.record;
        const result = await actionExecutor.finalize(outcome);
        collectObservation(result.observation);
        record.step = actionExecutor.finalizeStep(record);
        record.action = record.action;
        replaceStep(record.stepIndex, record.step);
        pendingRecords.delete(record.providerCallId);
        return result;
      };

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
    }
  } catch (error) {
    // 补齐未回填的 tool_call，保持 assistant(tool_calls) 与 tool 结果成对。
    // 未派发 → not_dispatched；已派发未确认 → outcome_unknown（绝不写成「没有执行」）。
    let existingHistory = new Set();
    try {
      existingHistory = new Set(loadHistory(memberDir, sessionId).filter((m) => m?.role === 'tool' && m.tool_call_id).map((m) => String(m.tool_call_id)));
    } catch { existingHistory = new Set(); }
    for (const record of pendingRecords.values()) {
      const callId = record.providerCallId;
      const meta = { tool: record.toolName, runId: run.runId, stepId: record.step.stepId, modelStepId: record.modelStepId };
      let entry = null;
      try { entry = toolJournal.getCall(callId); } catch { entry = null; }
      const state = entry?.state ?? 'prepared';
      const unsafe = UNSAFE_RECOVERY_STATES.has(state);
      const note = unsafe
        ? `工具已派发但结果未知（状态：${state}）：本轮只停止等待，不能确认操作没有发生；不要自动重试，请先人工核实结果`
        : (state === 'result_received' ? '工具结果已收到但历史落盘未完成：已保留恢复日志，不要自动重试' : (state === 'failed_confirmed' ? '工具执行失败（已确认未派发/未产生未决副作用）' : '本轮中止：工具没有派发（未执行，无副作用）'));
      const stored = entry?.resultMessage && typeof entry.resultMessage.content !== 'undefined'
        ? { role: 'tool', tool_call_id: callId, content: entry.resultMessage.content }
        : noteToolMessage(callId, note);
      const toolMessage = { role: 'tool', tool_call_id: callId, content: stored.content };
      let historyPersisted = existingHistory.has(callId);
      if (!historyPersisted) {
        messages.push(toolMessage);
        try {
          await appendHistoryLocked(memberDir, sessionId, [toolMessage], { lineId });
          historyPersisted = true;
          existingHistory.add(callId);
        } catch { historyPersisted = false; }
      }
      // Action 状态与 Observation：已派发未知/历史落盘失败/未派发分别处理。
      let actionStatus = record.action?.status;
      try {
        if (['proposed', 'awaiting_approval', 'authorized'].includes(actionStatus)) {
          actionExecutor.transitionAction(record, 'not_dispatched', { at: nowIso() });
          actionStatus = record.action?.status;
        } else if (['dispatching', 'dispatched'].includes(actionStatus)) {
          if (unsafe) actionExecutor.transitionAction(record, 'outcome_unknown', { at: nowIso() });
          else if (state !== 'result_received') actionExecutor.transitionAction(record, 'not_dispatched', { at: nowIso() });
          actionStatus = record.action?.status;
        }
      } catch { /* 状态收尾冲突不覆盖主异常；Observation/Journal 仍保留 outcome_unknown 安全语义 */ }
      const observation = record.observation ?? actionExecutor.createFailureObservation(record, { unsafe, state, note, error: turnError ?? '' });
      record.observation = observation;
      try {
        if (!entry) {
          toolJournal.setCall(callId, {
            turnId, runId: run.runId, stepId: record.step.stepId, modelStepId: record.modelStepId ?? null,
            callId, providerCallId: callId, actionId: record.action.actionId, tool: record.toolName,
            state: historyPersisted ? (unsafe ? 'outcome_unknown' : 'not_dispatched') : 'prepared',
            resultMessage: journalToolMessage({ content: stored.content }), historyPersisted,
            finishedAt: nowIso(), observationId: observation.observationId, actionState: actionStatus,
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
            providerCallId: callId, observationId: observation.observationId, actionState: actionStatus,
          });
        } else if (state === 'prepared') {
          toolJournal.setCall(callId, {
            ...entry, state: historyPersisted ? 'not_dispatched' : 'prepared',
            resultMessage: journalToolMessage({ content: stored.content }), historyPersisted,
            finishedAt: nowIso(), actionId: record.action.actionId, providerCallId: callId,
            observationId: observation.observationId, actionState: actionStatus,
          });
        } else {
          toolJournal.setCall(callId, {
            ...entry, resultMessage: entry.resultMessage ?? journalToolMessage({ content: stored.content }),
            historyPersisted, actionId: record.action.actionId, providerCallId: callId,
            observationId: observation.observationId, actionState: actionStatus,
          });
        }
      } catch { /* 日志写失败保留原日志；恢复屏障仍能识别未决状态 */ }
      collectObservation(observation);
      try {
        record.step = actionExecutor.finalizeStep(record);
        replaceStep(record.stepIndex, record.step);
      } catch { /* 状态收尾失败不覆盖主异常 */ }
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
    // 收尾当前 model step / Run 状态；不影响原始错误抛出。
    try {
      if (currentModelStep) {
        const target = signal?.aborted || error?.name === 'AbortError' ? 'cancelled' : 'failed';
        const next = transitionStep(currentModelStep.step, target, { at: nowIso() });
        replaceStep(currentModelStep.index, next);
        currentModelStep = null;
      }
    } catch { /* ignore */ }
    try {
      if (!domainIsTerminal(run.status)) {
        if (signal?.aborted || error?.name === 'AbortError') {
          run = transitionRun(run, 'cancelling', { at: nowIso() });
          run = transitionRun(run, 'cancelled', { at: nowIso() });
        } else {
          run = transitionRun(run, 'failed', { at: nowIso(), error: String(error?.message ?? error) });
        }
      }
    } catch { /* 状态收尾失败不掩盖原始错误 */ }
    turnError = String(error?.message ?? error);
    await defaultHookRegistry.run('turn.failed', { sessionId, lineId, error: turnError });
    throw error;
  } finally {
    if (ownRuntime) { try { active.close(); } catch { /* ignore */ } }
    try { toolJournal.finish(turnError ? 'failed' : (signal?.aborted ? 'cancelled' : 'completed')); } catch { /* 日志失败不覆盖主异常 */ }
    appendEvent(memberDir, sessionId, {
      type: 'turn/end',
      turnId,
      runId: run.runId,
      reason: turnError ? 'error' : 'completed',
      error: turnError ?? undefined,
      durationMs: Date.now() - startedAt,
      firstTokenMs: firstTokenAt ? firstTokenAt - startedAt : null,
      mcpMs: active.stats?.mcpMs ?? null,
      usage: lastUsage ?? null,
      turnUsage: { ...turnUsage },
      answerChars: answer.length,
      model: llm.model,
      provider: member?.model?.provider ?? null,
      contextWindow: Number(llm.contextWindow) > 0 ? Number(llm.contextWindow) : null,
      role: llm.role ?? null,
    });
  }

  // 成功终态：Run completed。
  run = transitionRun(run, 'completed', { at: nowIso() });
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
    mcpMs: active.stats?.mcpMs ?? null, context: contextInfo,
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
}

function domainIsTerminal(status) {
  return ['completed', 'failed', 'cancelled'].includes(status);
}

// 兼容别名：需要详细对象的调用方使用 runCoordinator；旧调用方使用 agent.runTurn()。
export const executeRun = runCoordinator;
