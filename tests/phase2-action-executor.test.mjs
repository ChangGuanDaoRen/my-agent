// Phase 2.3：Action Executor 创建/执行 Action、Tool Journal 生命周期、Observation 标准化、取消/未知结果。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createRun, transitionRun, createStep, transitionStep, createAction,
  validateAction, validateObservation, canTransitionAction, ACTION_STATES,
} from '../kernel/domain/index.mjs';
import { createActionExecutor, ACTION_TO_TOOL_JOURNAL_STATE } from '../kernel/runtime/action-executor.mjs';
import { createLegacyEventAdapter } from '../kernel/runtime/legacy-event-adapter.mjs';

const dirs = [];
const scratchMemberDir = await fs.mkdtemp(path.join(os.tmpdir(), 'phase2-ae-'));
dirs.push(scratchMemberDir);
after(async () => { for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });

function fixture({ toolName = 'read', toolExecute = async () => 'ok', member = { id: 'm-1', profile: { permissionLevel: 'user' } }, allowedTools = null, allTools = null, planMode = false, planStage = 'research', args = { path: 'a.txt' }, argsError = null } = {}) {
  const run = transitionRun(createRun({ memberId: member.id, sessionId: 's-ae', turnId: 'turn-1' }), 'running', { at: '2026-12-19T07:00:00.000Z' });
  const modelStep = transitionStep(createStep({ runId: run.runId, sequence: 1, kind: 'model_generation' }), 'running', { at: '2026-12-19T07:00:00.000Z' });
  const actionStep = createStep({ runId: run.runId, sequence: 2, kind: 'action_execution' });
  const tool = { name: toolName, description: 'test tool', parameters: { type: 'object', properties: {} }, execute: toolExecute };
  const action = createAction({
    runId: run.runId, stepId: actionStep.stepId, kind: 'tool_call', name: toolName,
    providerCallId: 'call_provider_1', input: argsError ? null : args,
  });
  const record = {
    request: { providerCallId: 'call_provider_1', tool: toolName, argumentsText: JSON.stringify(args ?? {}), args, argsError },
    providerCallId: 'call_provider_1', toolName, args: args ?? {}, argsError,
    action, step: actionStep, stepIndex: 0, modelStepId: modelStep.stepId, observation: null, finalized: false,
  };
  const journalLog = [];
  const calls = {};
  const toolJournal = {
    getCall(callId) { return calls[callId] ?? null; },
    setCall(callId, patch) {
      calls[callId] = { ...(calls[callId] ?? { callId }), ...patch, callId };
      journalLog.push({ callId, state: patch.state, actionState: patch.actionState });
      return calls[callId];
    },
    finish() {},
    calls,
    journalLog,
  };
  const events = [];
  const adapter = createLegacyEventAdapter({ emit: (event) => events.push(event), runId: run.runId, turnId: 'turn-1', sessionId: 's-ae' });
  const hookCalls = [];
  const hooks = { run: async (point, payload) => { hookCalls.push({ point, payload }); return { ok: true }; } };
  const callbacks = [];
  const handler = createActionExecutor({
    member, memberDir: scratchMemberDir, sessionId: 's-ae', turnId: 'turn-1', runId: run.runId, llm: { input: ['text'] },
    toolJournal, events: adapter,
    allowedTools: allowedTools ?? [tool], allTools: allTools ?? [tool],
    planMode, planStage, hooks,
    onObservationReady: async (input) => { callbacks.push({ state: toolJournal.getCall('call_provider_1')?.state, input }); },
  });
  return { run, modelStep, actionStep, tool, action, record, toolJournal, journalLog, events, adapter, hooks, hookCalls, callbacks, handler };
}

test('Action Executor 成功：Action ID / providerCallId / Observation 独立，Journal 顺序与 Observation 回调正确', async () => {
  let executed = 0;
  const fx = fixture({
    toolExecute: async (args, ctx) => {
      executed += 1;
      assert.equal(args.path, 'a.txt');
      assert.equal(ctx.sessionId, 's-ae');
      assert.equal(ctx.actionId, fx.record.action.actionId);
      return '文件内容';
    },
  });
  assert.equal(fx.record.action.actionId.startsWith('action-'), true);
  assert.equal(fx.record.providerCallId, 'call_provider_1');
  assert.notEqual(fx.record.action.actionId, fx.record.providerCallId);
  assert.equal(fx.record.action.providerCallId, 'call_provider_1');
  const outcome = await fx.handler.dispatch(fx.record);
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.dispatched, true);
  assert.equal(fx.record.action.status, 'dispatched');
  assert.equal(fx.toolJournal.getCall('call_provider_1').state, 'dispatched');
  const result = await fx.handler.finalize(outcome);
  assert.equal(executed, 1);
  // 历史回调必须发生在 result_received 之后、result_persisted 之前
  assert.equal(fx.callbacks.length, 1);
  assert.equal(fx.callbacks[0].state, 'result_received');
  assert.equal(result.toolMessage.role, 'tool');
  assert.equal(result.toolMessage.tool_call_id, 'call_provider_1');
  // 最终 Action/Observation/Journal
  assert.equal(fx.record.action.status, 'succeeded');
  assert.equal(fx.record.action.actionId, validateAction(fx.record.action).actionId);
  const obs = validateObservation(result.observation);
  assert.equal(obs.kind, 'action_result');
  assert.equal(obs.actionId, fx.record.action.actionId);
  assert.equal(obs.stepId, fx.record.step.stepId);
  assert.equal(obs.payload.text, '文件内容');
  assert.equal(obs.payload.historyPersisted, true);
  assert.equal(obs.payload.dispatched, true);
  const finalCall = fx.toolJournal.getCall('call_provider_1');
  assert.equal(finalCall.state, 'result_persisted');
  assert.equal(finalCall.actionId, fx.record.action.actionId);
  assert.equal(finalCall.providerCallId, 'call_provider_1');
  assert.equal(finalCall.callId, 'call_provider_1');
  assert.equal(finalCall.observationId, obs.observationId);
  assert.equal(finalCall.actionState, 'succeeded');
  assert.equal(finalCall.stepId, fx.record.step.stepId);
  assert.equal(finalCall.runId, fx.run.runId);
  // Journal 状态顺序：先记派发再执行，结果先 result_received 再 result_persisted
  assert.deepEqual(fx.journalLog.map((item) => item.state), ['prepared', 'dispatching', 'dispatched', 'result_received', 'result_persisted']);
  // 事件适配：旧 callId 等于 providerCallId，不是 actionId；新字段保留
  assert.equal(fx.events.length, 1);
  const event = fx.events[0];
  assert.equal(event.type, 'tool_result');
  assert.equal(event.callId, 'call_provider_1');
  assert.equal(event.providerCallId, 'call_provider_1');
  assert.equal(event.actionId, fx.record.action.actionId);
  assert.equal(event.observationId, obs.observationId);
  assert.equal(event.status, 'completed');
  assert.equal(event.result, '文件内容');
  assert.equal(event.stepId, fx.record.step.stepId);
  assert.equal(event.modelStepId, fx.modelStep.stepId);
  assert.equal(event.runId, fx.run.runId);
  assert.deepEqual(fx.hookCalls.map((item) => item.point), ['beforeToolCall', 'afterToolResult']);
  assert.deepEqual(fx.hookCalls[0].payload, { callId: 'call_provider_1', tool: 'read' });
  fx.handler.finalizeStep(fx.record);
  assert.equal(fx.record.step.status, 'completed');
  assert.equal(ACTION_TO_TOOL_JOURNAL_STATE.succeeded, 'result_persisted');
  // Action Executor 自己生成 Action ID / providerCallId 绑定
  const created = fx.handler.createActionForRequest({ request: { providerCallId: 'call_second', tool: 'read', args: { path: 'b' }, argsError: null }, stepId: fx.actionStep.stepId, modelStepId: fx.modelStep.stepId });
  assert.equal(created.actionId.startsWith('action-'), true);
  assert.notEqual(created.actionId, fx.record.action.actionId);
  assert.equal(created.providerCallId, 'call_second');
  assert.equal(created.runId, fx.run.runId);
  assert.equal(created.stepId, fx.actionStep.stepId);
  assert.equal(validateAction(created).status, 'proposed');
});

test('Action Executor 校验/缺工具/权限拒绝：不派发、Action not_dispatched、Observation execution_error', async () => {
  for (const scenario of [
    { argsError: 'TOOL_ARGS_INVALID:坏参数', label: '参数坏' },
    { toolName: 'missing_tool', label: '缺工具' },
  ]) {
    let executed = 0;
    const fx = fixture({
      ...scenario,
      toolExecute: async () => { executed += 1; return 'x'; },
      allowedTools: scenario.toolName === 'missing_tool' ? [] : undefined,
      allTools: scenario.toolName === 'missing_tool' ? [] : undefined,
    });
    const outcome = await fx.handler.dispatch(fx.record);
    assert.equal(outcome.status, 'error');
    assert.equal(outcome.dispatched, false);
    assert.equal(executed, 0, `${scenario.label} 不得执行工具`);
    assert.equal(fx.record.action.status, 'not_dispatched');
    assert.equal(fx.toolJournal.getCall('call_provider_1').state, 'failed_confirmed');
    assert.equal(fx.toolJournal.getCall('call_provider_1').actionState, 'not_dispatched');
    const result = await fx.handler.finalize(outcome);
    assert.equal(result.observation.kind, 'execution_error');
    assert.equal(result.observation.actionId, fx.record.action.actionId);
    assert.equal(result.observation.payload.dispatched, false);
    assert.equal(fx.toolJournal.getCall('call_provider_1').state, 'result_persisted');
    assert.equal(fx.toolJournal.getCall('call_provider_1').actionState, 'not_dispatched');
    assert.equal(fx.events[0].status, 'error');
    assert.equal(fx.events[0].callId, 'call_provider_1');
    assert.equal(fx.events[0].actionId, fx.record.action.actionId);
    assert.equal(fx.callbacks.length, 1, '错误结果也回填 tool 消息');
  }

  // 权限拒绝：工具真实存在且可执行，但不在允许名单（restricted 的 write）
  let executed = 0;
  const denied = fixture({
    toolName: 'write', member: { id: 'm-r', profile: { permissionLevel: 'restricted' } },
    allowedTools: [], allTools: [{ name: 'write', execute: async () => { executed += 1; return 'SHOULD_NOT'; } }],
    toolExecute: async () => { executed += 1; return 'SHOULD_NOT'; },
  });
  const deniedOut = await denied.handler.dispatch(denied.record);
  assert.equal(executed, 0, '权限拒绝的 Action 绝不能派发');
  assert.match(deniedOut.resultText, /TOOL_POLICY_DENIED/);
  assert.equal(denied.record.action.status, 'not_dispatched');
  assert.equal(denied.toolJournal.getCall('call_provider_1').state, 'failed_confirmed');

  // 研究规划模式门禁：即使权限档位允许，规划阶段白名单拒绝 eval 也绝不派发
  let planExecuted = 0;
  const evalTool = { name: 'mcp__browser__eval', execute: async () => { planExecuted += 1; return 'SHOULD_NOT'; } };
  const planDenied = fixture({
    toolName: 'mcp__browser__eval', member: { id: 'm-u', profile: { permissionLevel: 'user' } },
    allowedTools: [evalTool], allTools: [evalTool], planMode: true, planStage: 'research',
    toolExecute: evalTool.execute,
  });
  const planOut = await planDenied.handler.dispatch(planDenied.record);
  assert.equal(planExecuted, 0);
  assert.match(planOut.resultText, /TOOL_POLICY_DENIED/);
  assert.equal(planDenied.record.action.status, 'not_dispatched');
});

test('Action Executor 工具执行失败：failed_confirmed + execution_error，仍完整落历史/事件', async () => {
  const fx = fixture({ toolExecute: async () => { throw new Error('READ_FAILED:boom'); } });
  const outcome = await fx.handler.dispatch(fx.record);
  assert.equal(outcome.status, 'error');
  assert.equal(outcome.dispatched, true);
  assert.equal(fx.toolJournal.getCall('call_provider_1').state, 'dispatched');
  const result = await fx.handler.finalize(outcome);
  assert.equal(fx.record.action.status, 'failed_confirmed');
  assert.equal(result.observation.kind, 'execution_error');
  assert.equal(result.observation.payload.text, 'READ_FAILED:boom');
  assert.equal(fx.toolJournal.getCall('call_provider_1').state, 'result_persisted');
  assert.equal(fx.toolJournal.getCall('call_provider_1').status, 'error');
  assert.equal(fx.events[0].status, 'error');
  fx.handler.finalizeStep(fx.record);
  assert.equal(fx.record.step.status, 'failed');
});

test('Action Executor 已派发后取消：outcome_unknown + unknown_outcome，绝不写成未执行，也不自动重派发', async () => {
  const controller = new AbortController();
  let executed = 0;
  const fx = fixture({
    toolExecute: async (_args, ctx) => {
      executed += 1;
      return new Promise((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        setTimeout(() => controller.abort(), 30);
      });
    },
  });
  // fixture 创建后才拿到 handler/record；给 executor 传入同一个 signal（需重建带 signal 的 executor）
  fx.handler = createActionExecutor({
    member: { id: 'm-1', profile: { permissionLevel: 'user' } }, memberDir: scratchMemberDir, sessionId: 's-ae', turnId: 'turn-1',
    runId: fx.run.runId, llm: { input: [] }, toolJournal: fx.toolJournal, events: fx.adapter,
    allowedTools: [fx.tool], allTools: [fx.tool], signal: controller.signal, hooks: fx.hooks,
    onObservationReady: async (input) => { fx.callbacks.push(input); },
  });
  await assert.rejects(() => fx.handler.dispatch(fx.record), (e) => e?.name === 'AbortError');
  assert.equal(executed, 1);
  assert.equal(fx.record.action.status, 'outcome_unknown');
  const call = fx.toolJournal.getCall('call_provider_1');
  assert.equal(call.state, 'outcome_unknown');
  assert.equal(call.actionState, 'outcome_unknown');
  assert.equal(call.actionId, fx.record.action.actionId);
  assert.equal(call.providerCallId, 'call_provider_1');
  assert.ok(call.observationId);
  assert.ok(fx.record.observation, '未知结果也必须是独立 Observation');
  assert.equal(fx.record.observation.kind, 'unknown_outcome');
  assert.equal(fx.record.observation.actionId, fx.record.action.actionId);
  assert.equal(fx.record.observation.payload.outcome, 'unknown');
  assert.equal(/工具没有执行|没有派发/.test(JSON.stringify(fx.record.observation.payload)), false);
  assert.equal(canTransitionAction(fx.record.action, 'succeeded'), false, 'outcome_unknown 不能自动变成功');
  assert.equal(ACTION_STATES.includes(fx.record.action.status), true);
  assert.equal(fx.journalLog.some((item) => item.state === 'cancel_requested'), true);
  assert.equal(fx.journalLog.at(-1).state, 'outcome_unknown');
  assert.equal(call.observationId, fx.record.observation.observationId);
});
