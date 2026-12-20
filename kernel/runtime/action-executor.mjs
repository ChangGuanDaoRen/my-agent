// Action Executor：把 Agent Loop 的 Action Request 变成真实工具执行。
// 负责 Action 创建后的权限策略校验、Tool Journal 副作用生命周期、Observation 标准化与取消/未知结果处理。
// 不请求模型、不推进下一轮 Agent Loop、不修改权限档位，也不对 outcome_unknown 自动重新派发。
import { createAction, createObservation, transitionAction, transitionStep } from '../domain/index.mjs';
import { isToolAllowedForMember, isPlanAllowed, isParallelReadOnly } from '../mcp/policy.mjs';
import { defaultHookRegistry } from '../hooks.mjs';
import { resultDigest } from '../tool-journal.mjs';
import { redactSensitiveText } from '../execution-context.mjs';
import { evaluateActionPolicy, approvalMatchesAction, actionFingerprintOf } from './action-policy.mjs';
import { appendEvent } from '../session.mjs';
import { scrubToolInput } from './message-utils.mjs';
import {
  governToolResultText, persistToolImages, buildToolMessageContent,
  journalToolMessage,
} from './tool-result.mjs';

function nowIso() { return new Date().toISOString(); }

/** 独立工厂：从 Action Request 创建领域 Action（生成新 Action ID，保留 providerCallId，绑定 Run/Step）。 */
export function createActionForRequest({ request, runId: actionRunId, turnId = null, stepId, modelStepId = null, createdAt = nowIso() } = {}) {
  if (!request || typeof request !== 'object') throw new Error('ACTION_REQUEST_INVALID');
  if (!actionRunId) throw new Error('ACTION_REQUEST_NO_RUN');
  if (!stepId) throw new Error('ACTION_REQUEST_NO_STEP');
  const toolName = typeof request.tool === 'string' && request.tool.trim() !== '' ? request.tool : 'unknown_tool';
  return createAction({
    runId: actionRunId,
    stepId,
    kind: 'tool_call',
    name: toolName,
    providerCallId: request.providerCallId,
    input: request.argsError ? null : (request.args ?? null),
    status: 'proposed',
    createdAt,
    metadata: { modelStepId, ...(turnId ? { turnId } : {}) },
  });
}

function safeTransitionAction(record, target, options = {}) {
  if (!record?.action) return record?.action;
  if (record.action.status === target) return record.action;
  record.action = transitionAction(record.action, target, { at: options.at ?? nowIso(), ...(options.verified ? { verified: true } : {}) });
  return record.action;
}

function safeTransitionStep(record, target, at = nowIso()) {
  if (!record?.step) return record?.step;
  if (record.step.status === target) return record.step;
  try {
    record.step = transitionStep(record.step, target, { at });
  } catch {
    // Step 状态机不允许的收尾路径（例如已终态）不覆盖原始执行异常；保留当前状态供诊断。
  }
  return record.step;
}

/**
 * 外部副作用确定性分类：
 * - 只读合同工具（Host 只读白名单或显式 readOnlyContract/sideEffect:'none'）抛普通错误按 failed_confirmed；
 * - 可能产生副作用的工具在派发后普通异常默认 outcome_unknown，除非错误对象带明确无副作用证据；
 * - AbortError 始终由调用方按 outcome_unknown 处理。
 */
export function toolHasReadOnlyContract(tool = {}, toolName = '') {
  const name = String(tool?.name ?? toolName ?? '');
  if (tool?.readOnlyContract === true || tool?.sideEffect === 'none' || tool?.sideEffectFree === true) return true;
  return isParallelReadOnly(name);
}

export function classifyPostDispatchError({ record = {}, tool = null, toolName = null, error = null } = {}) {
  const name = String(tool?.name ?? toolName ?? record.toolName ?? '');
  if (error?.name === 'AbortError') return { outcome: 'outcome_unknown', reason: 'aborted' };
  if (error?.sideEffectProvenNone === true || error?.noSideEffect === true || error?.sideEffect === 'none') {
    return { outcome: 'failed_confirmed', reason: 'explicit_no_side_effect_evidence' };
  }
  const readOnly = toolHasReadOnlyContract(tool ?? {}, name);
  if (readOnly) return { outcome: 'failed_confirmed', reason: 'read_only_contract' };
  return { outcome: 'outcome_unknown', reason: 'post_dispatch_error_unconfirmed' };
}

export function createActionExecutor({
  member = {}, memberDir = '', sessionId = '', turnId = '', journalTurnId = null, runId = '',
  llm = {}, runtime = null, toolJournal, events, allowedTools = null, allTools = null,
  planMode = false, planStage = 'research', signal = null,
  hooks = defaultHookRegistry, onObservationReady,
  onActionEvent = null, onObservationRecorded = null, onStepEvent = null, onActionResultPersisted = null,
  onApprovalRequired = null, onApprovalInvalidated = null, authorizeDispatch = null,
} = {}) {
  const journalOwnerTurnId = journalTurnId ?? turnId;
  if (!toolJournal) throw new Error('ACTION_EXECUTOR_NO_JOURNAL');
  if (!events || typeof events.emit !== 'function') throw new Error('ACTION_EXECUTOR_NO_EVENTS');
  const allowed = Array.isArray(allowedTools) ? allowedTools : (Array.isArray(runtime?.tools) ? runtime.tools : []);
  const all = Array.isArray(allTools) ? allTools : allowed;
  const emit = (event) => events.emit(event);

  function createFailureObservation(record, { unsafe = false, state = 'prepared', note = '', error = '' } = {}) {
    if (record.observation) return record.observation;
    const payload = {
      status: 'error',
      outcome: unsafe ? 'unknown' : (state === 'result_received' ? 'result_received' : 'not_dispatched'),
      state,
      tool: record.toolName,
      text: String(note ?? ''),
      ...(error ? { error: String(error) } : {}),
      historyPersisted: false,
    };
    const observation = createObservation({
      runId,
      actionId: record.action?.actionId,
      stepId: record.step?.stepId,
      kind: unsafe ? 'unknown_outcome' : 'execution_error',
      payload,
      summary: String(note ?? '').slice(0, 200),
      createdAt: nowIso(),
      metadata: { providerCallId: record.providerCallId ?? String(record.request?.providerCallId ?? ''), modelStepId: record.modelStepId ?? null },
    });
    record.observation = observation;
    return observation;
  }

  /** 生成 Action ID（规范 UUID）并保留模型 providerCallId，绑定当前 Run 与 Action Execution Step。 */
  function createActionRecord(payload) {
    return createActionForRequest({ ...payload, runId: payload?.runId ?? runId, turnId: payload?.turnId ?? turnId });
  }

  async function dispatch(record, dispatchOptions = {}) {
    if (!record || typeof record !== 'object') throw new Error('ACTION_RECORD_INVALID');
    const callId = record.providerCallId;
    const toolStartedAt = Date.now();
    const startedIso = new Date(toolStartedAt).toISOString();
    const baseJournal = {
      turnId: journalOwnerTurnId,
      runId,
      stepId: record.step.stepId,
      modelStepId: record.modelStepId ?? null,
      callId,
      providerCallId: callId,
      actionId: record.action.actionId,
      tool: record.toolName,
      startedAt: startedIso,
      argsDigest: resultDigest(JSON.stringify(scrubToolInput(record.args ?? {}))),
    };
    const msOf = () => Date.now() - toolStartedAt;
    // Tool Journal 先落 prepared 记录 Action/工具身份；尚未写 dispatching，不作为已派发证据。
    toolJournal.setCall(callId, {
      ...baseJournal,
      state: 'prepared',
      status: 'prepared',
      actionState: record.action.status,
    });

    const preDispatchFailure = (message) => {
      safeTransitionAction(record, 'not_dispatched', { at: nowIso() });
      safeTransitionStep(record, 'skipped', nowIso());
      toolJournal.setCall(callId, {
        ...baseJournal,
        state: 'failed_confirmed',
        status: 'error',
        finishedAt: nowIso(),
        actionState: record.action.status,
      });
      return {
        record,
        status: 'error',
        resultText: String(message ?? ''),
        resultImages: [],
        ms: msOf(),
        dispatched: false,
        actionState: record.action.status,
        modelStepId: record.modelStepId ?? null,
      };
    };

    // 1) 参数解析失败/无工具/权限拒绝：不派发，记 failed_confirmed（旧 Tool Journal 语义）与 Action not_dispatched。
    if (record.argsError) return preDispatchFailure(record.argsError);
    const tool = allowed.find((item) => item && item.name === record.toolName) ?? null;
    if (!tool) {
      const exists = all.some((item) => item && item.name === record.toolName);
      return preDispatchFailure(exists
        ? `TOOL_POLICY_DENIED:工具不在当前权限或会话模式允许名单内：${record.toolName}`
        : `没有这个工具：${record.toolName}`);
    }
    if (!isToolAllowedForMember(tool, member)) {
      return preDispatchFailure(`TOOL_POLICY_DENIED:工具不在当前权限允许名单内：${record.toolName}`);
    }
    if (planMode && !isPlanAllowed(tool, { stage: planStage })) {
      return preDispatchFailure(`TOOL_POLICY_DENIED:研究规划模式禁止该工具：${record.toolName}`);
    }

    // Phase 5.2：Policy Evaluation（allow / deny / require_approval）。审批通过也只是允许进入派发前重新校验。
    const evaluation = evaluateActionPolicy({
      member, tool, toolName: record.toolName, allowedTools: allowed, allTools: all, planMode, planStage,
    });
    if (evaluation.effect === 'deny') {
      const invalid = dispatchOptions.approval ?? record.approval ?? null;
      if (invalid && ['pending', 'approved'].includes(invalid.status) && typeof onApprovalInvalidated === 'function') {
        try { await onApprovalInvalidated({ record, approval: invalid, reason: evaluation.reason, evaluation }); } catch { /* 失效记录失败不改变拒绝 */ }
      }
      return preDispatchFailure(`${evaluation.code ?? 'TOOL_POLICY_DENIED'}:${evaluation.reason}`);
    }
    let effectiveApproval = dispatchOptions.approval ?? record.approval ?? null;
    if (evaluation.effect === 'require_approval') {
      if (effectiveApproval) {
        const check = approvalMatchesAction(effectiveApproval, record.action);
        if (!check.ok) {
          if (['pending', 'approved'].includes(effectiveApproval.status) && typeof onApprovalInvalidated === 'function') {
            try { await onApprovalInvalidated({ record, approval: effectiveApproval, reason: check.reason, check, evaluation }); } catch { /* ignore */ }
          }
          return preDispatchFailure(`APPROVAL_INVALID:${check.code}:${check.reason}`);
        }
        // 已批准且指纹一致：继续派发；恢复后的当前 Policy/Permission 已在上面重新校验。
        toolJournal.setCall(callId, { ...baseJournal, state: 'prepared', status: 'prepared', actionState: 'awaiting_approval', approvalId: effectiveApproval.approvalId });
      } else {
        // 进入等待：Action awaiting_approval 事件先落盘，再创建/持久化 Approval，由 Coordinator 接管 Run waiting。
        safeTransitionAction(record, 'awaiting_approval', { at: nowIso() });
        toolJournal.setCall(callId, { ...baseJournal, state: 'prepared', status: 'prepared', actionState: 'awaiting_approval' });
        if (typeof onActionEvent === 'function') await onActionEvent('action/awaiting_approval', record);
        let approval = null;
        if (typeof onApprovalRequired === 'function') {
          approval = await onApprovalRequired({ record, action: record.action, tool, evaluation });
        }
        if (!approval || !approval.approvalId) {
          throw Object.assign(new Error('APPROVAL_MANAGER_REQUIRED:需要审批但未创建 Approval'), { code: 'APPROVAL_MANAGER_REQUIRED' });
        }
        record.approval = approval;
        record.approvalId = approval.approvalId;
        toolJournal.setCall(callId, {
          ...baseJournal, state: 'prepared', status: 'prepared', actionState: 'awaiting_approval',
          approvalId: approval.approvalId, actionFingerprint: approval.actionFingerprint,
        });
        throw Object.assign(new Error(`ACTION_AWAITING_APPROVAL:${record.toolName}`), {
          code: 'ACTION_AWAITING_APPROVAL', approval, record, toolName: record.toolName,
        });
      }
    } else if (effectiveApproval && ['pending', 'approved'].includes(effectiveApproval.status) && typeof onApprovalInvalidated === 'function') {
      // 当前策略已不需要审批且允许：记录保留，不阻断；只有仍被拒绝时才失效（上面的 deny 分支）。
    }
    if (effectiveApproval?.approvalId) {
      toolJournal.setCall(callId, { ...baseJournal, state: 'prepared', status: 'prepared', actionState: record.action.status, approvalId: effectiveApproval.approvalId });
    }

    await hooks.run('beforeToolCall', { callId, tool: record.toolName });
    if (signal?.aborted) {
      safeTransitionAction(record, 'not_dispatched', { at: nowIso() });
      safeTransitionStep(record, 'cancelled', nowIso());
      const note = '本轮中止：工具没有派发（未执行，无副作用）';
      const observation = createFailureObservation(record, { unsafe: false, state: 'not_dispatched', note, error: 'ABORTED' });
      toolJournal.setCall(callId, {
        ...baseJournal,
        state: 'not_dispatched',
        status: 'error',
        finishedAt: nowIso(),
        actionState: record.action.status,
        observationId: observation.observationId,
      });
      throw Object.assign(new Error('ABORTED'), { name: 'AbortError' });
    }

    // Fencing：真正派发前校验当前 Owner Epoch；旧 Owner 一律拒绝，不得产生 dispatch_started 或调用工具。
    if (typeof authorizeDispatch === 'function') {
      let fence = null;
      try {
        fence = await authorizeDispatch({ record, tool, action: record.action });
      } catch (error) {
        fence = { ok: false, code: error?.code ?? 'OWNER_FENCE_REJECTED', error: String(error?.message ?? error) };
      }
      if (fence && fence.ok === false) {
        const code = fence.code ?? 'OWNER_FENCE_REJECTED';
        safeTransitionAction(record, 'not_dispatched', { at: nowIso() });
        safeTransitionStep(record, 'skipped', nowIso());
        toolJournal.setCall(callId, {
          ...baseJournal,
          state: 'not_dispatched',
          status: 'error',
          finishedAt: nowIso(),
          actionState: record.action.status,
          error: code,
        });
        throw Object.assign(new Error(`${code}:${fence.error ?? code}`), {
          code, fence, record, toolName: record.toolName,
        });
      }
    }

    // 2) 真正派发：Action authorized → dispatching → dispatched；每个阶段先落事件/日志再执行工具。
    safeTransitionAction(record, 'authorized', { at: nowIso() });
    safeTransitionStep(record, 'running', nowIso());
    if (typeof onStepEvent === 'function') await onStepEvent('step/started', record);
    safeTransitionAction(record, 'dispatching', { at: nowIso() });
    if (typeof onActionEvent === 'function') await onActionEvent('action/dispatch_started', record);
    toolJournal.setCall(callId, { ...baseJournal, state: 'dispatching', actionState: 'dispatching' });
    safeTransitionAction(record, 'dispatched', { at: nowIso() });
    toolJournal.setCall(callId, { ...baseJournal, state: 'dispatched', dispatchedAt: nowIso(), actionState: 'dispatched' });
    if (typeof onActionEvent === 'function') await onActionEvent('action/dispatched', record);

    let status = 'completed';
    let resultText = '';
    let resultImages = [];
    try {
      const toolArgs = /(?:^|__)(remember|handoff_update|handoff_read)$/.test(tool.name)
        ? { ...(record.args ?? {}), session_id: sessionId }
        : (record.args ?? {});
      const out = await tool.execute(toolArgs, { signal, sessionId, memberDir, member, runId, actionId: record.action.actionId, stepId: record.step.stepId });
      if (typeof out === 'string') resultText = out;
      else if (out && typeof out === 'object' && typeof out.text === 'string') {
        resultText = out.text;
        resultImages = Array.isArray(out.images) ? out.images : [];
      } else resultText = out === undefined || out === null ? '' : JSON.stringify(out);
    } catch (error) {
      if (error?.name === 'AbortError' || classifyPostDispatchError({ record, tool, error }).outcome === 'outcome_unknown') {
        // 已派发后取消或无法确认副作用：绝不写成「未执行」；Action outcome_unknown，等待人工核实，不自动重新派发。
        const aborted = error?.name === 'AbortError';
        safeTransitionAction(record, 'outcome_unknown', { at: nowIso() });
        if (aborted) toolJournal.setCall(callId, { ...baseJournal, state: 'cancel_requested', status: 'cancelled', actionState: 'outcome_unknown' });
        const note = aborted
          ? `工具已派发但结果未知（状态：dispatched）：本轮只停止等待，不能确认操作没有发生；不要自动重试，请先人工核实结果`
          : `工具已派发但结果无法确认（${String(error?.message ?? error).slice(0, 200)}）：可能已产生外部副作用；不要自动重试，请先人工核实结果`;
        const observation = createFailureObservation(record, {
          unsafe: true, state: 'outcome_unknown', note, error: aborted ? 'ABORTED' : String(error?.message ?? error),
        });
        toolJournal.setCall(callId, {
          ...baseJournal,
          state: 'outcome_unknown',
          status: aborted ? 'unknown' : 'error',
          actionState: 'outcome_unknown',
          observationId: observation.observationId,
          observation,
          finishedAt: nowIso(),
          error: String(error?.message ?? error).slice(0, 2000),
        });
        if (typeof onActionEvent === 'function') await onActionEvent('action/outcome_unknown', record);
        if (aborted) throw error;
        throw Object.assign(new Error(`TOOL_OUTCOME_UNKNOWN:${record.toolName}:${String(error?.message ?? error)}`), {
          code: 'TOOL_OUTCOME_UNKNOWN', cause: error, observationId: observation.observationId, actionId: record.action.actionId,
        });
      }
      status = 'error';
      resultText = String(error?.message ?? error);
    }
    return {
      record,
      status,
      resultText,
      resultImages,
      ms: msOf(),
      dispatched: true,
      actionState: record.action.status,
      modelStepId: record.modelStepId ?? null,
    };
  }

  async function finalize(outcome) {
    const record = outcome.record;
    const callId = record.providerCallId;
    const resultText = outcome.resultText;
    const resultImages = Array.isArray(outcome.resultImages) ? outcome.resultImages : [];
    const finishedAt = nowIso();

    // 1) 安全处理与分类治理；2) 图片落盘；3) 组装 tool 消息与 Observation。
    const sanitized = redactSensitiveText(String(resultText ?? ''));
    const governed = governToolResultText({ tool: record.toolName, text: sanitized, callId });
    const images = persistToolImages(callId, resultImages);
    const vision = Array.isArray(llm.input) ? llm.input.includes('image') : true;
    const built = buildToolMessageContent({ text: governed.text, images, vision });
    const imageMeta = images.filter((item) => typeof item.mimeType === 'string').map((item) => ({ mimeType: item.mimeType, bytes: item.bytes, path: item.path }));
    const toolMessage = { role: 'tool', tool_call_id: callId, content: built.content };
    const journalMessage = journalToolMessage(built);
    record.toolMessage = toolMessage;

    const kind = outcome.status === 'completed' ? 'action_result' : 'execution_error';
    const observation = createObservation({
      runId,
      actionId: record.action.actionId,
      stepId: record.step.stepId,
      kind,
      payload: {
        status: outcome.status,
        tool: record.toolName,
        text: governed.text,
        bytes: Buffer.byteLength(String(resultText ?? ''), 'utf8'),
        ms: outcome.ms ?? null,
        category: governed.category ?? null,
        truncated: governed.truncated === true,
        fullResultFile: governed.savedFile ?? null,
        images: imageMeta,
        dispatched: outcome.dispatched === true,
        historyPersisted: false,
      },
      summary: governed.text.slice(0, 200),
      createdAt: finishedAt,
      metadata: { providerCallId: callId, modelStepId: record.modelStepId ?? null },
    });
    record.observation = observation;

    // 4) 先持久化 result_received（保留可恢复结果），再通过 Coordinator 回调写模型历史，最后标 result_persisted。
    const currentCall = toolJournal.getCall(callId) ?? {};
    toolJournal.setCall(callId, {
      ...currentCall,
      turnId: journalOwnerTurnId,
      runId,
      stepId: record.step.stepId,
      modelStepId: record.modelStepId ?? null,
      callId,
      providerCallId: callId,
      actionId: record.action.actionId,
      tool: record.toolName,
      state: 'result_received',
      status: outcome.status,
      finishedAt,
      ms: outcome.ms ?? null,
      resultDigest: resultDigest(governed.text),
      bytes: Buffer.byteLength(String(resultText ?? ''), 'utf8'),
      resultMessage: journalMessage,
      observationId: observation.observationId,
      observation,
      actionState: record.action.status,
      ...(governed.savedFile ? { resultRef: governed.savedFile } : {}),
    });

    // 8→9→10：先持久化 Observation（事件日志），再幂等追加 Session History。
    if (typeof onObservationRecorded === 'function') await onObservationRecorded({ observation, record });
    try {
      if (typeof onObservationReady === 'function') {
        await onObservationReady({ observation, toolMessage, record });
      }
    } catch (error) {
      throw Object.assign(new Error(`TOOL_RESULT_PERSIST_FAILED:${callId}:${error?.message ?? error}`), {
        code: 'TOOL_RESULT_PERSIST_FAILED', callId, cause: error, observationId: observation.observationId,
      });
    }

    // 5) 历史落盘后、对外宣布完成前，标 result_persisted；Action 从 dispatched 进入已确认结果。
    if (record.action.status === 'dispatched') {
      const target = outcome.status === 'completed' ? 'succeeded' : 'failed_confirmed';
      safeTransitionAction(record, target, { at: nowIso() });
    }
    let savedObservation = observation;
    try {
      savedObservation = createObservation({
        ...observation,
        observationId: observation.observationId,
        payload: { ...observation.payload, historyPersisted: true },
      });
      record.observation = savedObservation;
    } catch { savedObservation = observation; }

    toolJournal.setCall(callId, {
      ...(toolJournal.getCall(callId) ?? currentCall),
      state: 'result_persisted',
      historyPersisted: true,
      persistedAt: nowIso(),
      actionState: record.action.status,
      observationId: observation.observationId,
    });
    // 11→12：历史与 Tool Journal 已完成后，持久化 Action 终态事件，再发旧 UI 事件。
    if (typeof onActionResultPersisted === 'function') {
      await onActionResultPersisted({ record, observation: savedObservation, outcome });
    }

    const resultDisplay = governed.text.length > 4000 ? `${governed.text.slice(0, 4000)}…（界面显示截断，全文见文件）` : governed.text;
    emit({
      type: 'tool_result',
      providerCallId: callId,
      actionId: record.action.actionId,
      observationId: observation.observationId,
      status: outcome.status,
      ms: outcome.ms ?? null,
      turnId,
      runId,
      stepId: record.step.stepId,
      modelStepId: record.modelStepId ?? null,
      result: resultDisplay,
      bytes: Buffer.byteLength(String(resultText ?? ''), 'utf8'),
      at: Date.now(),
      ...(imageMeta.length > 0 ? { images: imageMeta } : {}),
      ...(governed.savedFile ? { fullResultFile: governed.savedFile } : {}),
    });
    appendEvent(memberDir, sessionId, {
      type: 'tool/result',
      callId,
      providerCallId: callId,
      actionId: record.action.actionId,
      observationId: observation.observationId,
      tool: record.toolName,
      status: outcome.status,
      turnId,
      runId,
      stepId: record.step.stepId,
      modelStepId: record.modelStepId ?? null,
      ms: outcome.ms ?? null,
      bytes: Buffer.byteLength(String(resultText ?? ''), 'utf8'),
      ...(governed.category ? { outputCategory: governed.category, outputTruncated: governed.truncated } : {}),
      ...(imageMeta.length > 0 ? { images: imageMeta.length } : {}),
      ...(governed.savedFile ? { fullResultFile: governed.savedFile } : {}),
    });
    await hooks.run('afterToolResult', { callId, tool: record.toolName, status: outcome.status, ms: outcome.ms ?? null });
    if (outcome.status === 'completed' && /(?:^|__)handoff_update$/.test(record.toolName)) {
      emit({ type: 'handoff_updated', at: nowIso(), turnId, runId });
      appendEvent(memberDir, sessionId, { type: 'handoff/update', turnId, runId });
    }
    record.finalized = true;
    return { ...outcome, observation: savedObservation, toolMessage };
  }

  function finalizeStep(record) {
    if (!record?.step) return record?.step;
    const status = record.action?.status;
    const target = status === 'succeeded' ? 'completed'
      : status === 'failed_confirmed' ? 'failed'
        : status === 'cancelled' ? 'cancelled'
          : status === 'not_dispatched' ? 'skipped'
            : 'failed';
    safeTransitionStep(record, target, nowIso());
    return record.step;
  }

  return {
    createActionForRequest: createActionRecord,
    dispatch,
    finalize,
    createFailureObservation,
    finalizeStep,
    transitionAction: safeTransitionAction,
    transitionStep: safeTransitionStep,
  };
}

/** Action 状态 → 旧 Tool Journal 状态映射（供文档、兼容解析与测试核对；执行路径在代码中逐阶段写入）。 */
export const ACTION_TO_TOOL_JOURNAL_STATE = Object.freeze({
  proposed: 'prepared',
  awaiting_approval: 'prepared',
  authorized: 'prepared',
  dispatching: 'dispatching',
  dispatched: 'dispatched',
  succeeded: 'result_persisted',
  failed_confirmed: 'failed_confirmed',
  not_dispatched: 'not_dispatched',
  outcome_unknown: 'outcome_unknown',
  cancelled: 'not_dispatched',
});
