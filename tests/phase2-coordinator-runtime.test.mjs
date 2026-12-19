// Phase 2.4：Run Coordinator 驱动的真实主执行路径——Run/Step/Action/Observation 接入、
// 多轮模型生成、多工具调用、权限拒绝、取消与隔离、Tool Journal 关联与旧字段兼容。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-phase2-coord-'));
process.env.MY_AGENT_HOME = home;
after(async () => { await fsp.rm(home, { recursive: true, force: true }).catch(() => {}); });

const {
  isCanonicalDomainId, validateAction, validateObservation, validateRun, validateStep,
  isRunId, isStepId,
} = await import('../kernel/domain/index.mjs');
const { runCoordinator } = await import('../kernel/runtime/run-coordinator.mjs');
const { listToolJournals, readToolJournalReport, acknowledgeUnknownCall } = await import('../kernel/tool-journal.mjs');
const { loadEvents, loadHistory } = await import('../kernel/session.mjs');

const NOW = '2026-12-19T08:00:00.000Z';
const llmFor = (baseUrl, extra = {}) => ({
  baseUrl, apiKey: 'test-key', model: 'fake-model', maxTokens: 512, temperature: 0,
  contextWindow: 128000, timeoutMs: 5000, maxSteps: 8, input: ['text'], ...extra,
});

async function modelServer(script) {
  const requests = [];
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(body);
    const reply = typeof script === 'function' ? script(index, body) : script[Math.min(index, script.length - 1)];
    index += 1;
    if (reply.status) {
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body ?? { error: { message: 'model failed' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply.chunks ?? []) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

const toolCallChunks = (calls) => [{
  choices: [{
    delta: {
      tool_calls: calls.map((call, index) => ({
        index, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
      })),
    },
  }],
}];
const textChunks = (text) => [{ choices: [{ delta: { content: text } }] }];
const usageChunk = (n) => ({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: n, completion_tokens: 2, total_tokens: n + 2 } });

function memberDirFor(name) {
  const dir = path.join(home, 'members', name);
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  return dir;
}

test('Coordinator 真实路径：同一 Run ID，Model/Action Steps 递增，Action/Observation 与 Tool Journal 全链路关联', async () => {
  const memberDir = memberDirFor('full');
  const sessionId = 's-phase2-full';
  const server = await modelServer([
    { chunks: [...toolCallChunks([{ id: 'call_0', name: 'read', args: { i: 0 } }, { id: 'call_1', name: 'read', args: { i: 1 } }]), usageChunk(10)] },
    { chunks: [...toolCallChunks([{ id: 'call_2', name: 'read', args: { i: 2 } }]), usageChunk(20)] },
    { chunks: [...textChunks('完成'), usageChunk(30)] },
  ]);
  const spans = [];
  const runtime = {
    tools: [{
      name: 'read', description: '测试读取', parameters: { type: 'object', properties: {} },
      execute: async (args, ctx) => {
        spans.push({ i: args.i, sessionId: ctx.sessionId });
        await new Promise((resolve) => setTimeout(resolve, 5));
        return `read-${args.i}`;
      },
    }],
    stats: { mcpMs: 0 }, close() {},
  };
  const events = [];
  const observed = [];
  try {
    const result = await runCoordinator({
      member: { id: 'm-int', name: '集成', profile: { permissionLevel: 'user' } },
      memberDir, sessionId, text: '读三个输入并总结',
      emit: (event) => events.push(event),
      onObservation: (observation) => observed.push(observation),
      llm: llmFor(server.baseUrl), runtime,
    });
    assert.equal(result.answer, '完成');
    assert.equal(validateRun(result.run).status, 'completed');
    assert.equal(isCanonicalDomainId('run', result.run.runId), true, 'Run ID 使用规范 UUID，不再是 run-<step>-<seq>');
    assert.equal(result.run.memberId, 'm-int');
    assert.equal(result.run.sessionId, sessionId);
    assert.equal(result.run.turnId.startsWith('turn-'), true);
    assert.equal(result.run.kind, 'primary');
    assert.equal(result.run.parentRunId, null);
    assert.ok(result.run.startedAt && result.run.finishedAt);
    assert.equal(result.runContext.sessionId, sessionId);
    assert.equal(result.runContext.runId, result.run.runId);
    assert.equal(result.runContext.getSessionId(), sessionId);
    assert.equal(result.runContext.permissionLevel, 'user');
    assert.equal(result.runContext.runtime, runtime);

    // 6 个 Step：3 个 model_generation + 3 个 action_execution，sequence 在 Run 内连续递增
    assert.equal(result.steps.length, 6);
    const steps = result.steps.map((step) => validateStep(step));
    assert.deepEqual(steps.map((step) => step.sequence), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(steps.map((step) => step.kind), [
      'model_generation', 'action_execution', 'action_execution', 'model_generation', 'action_execution', 'model_generation',
    ]);
    assert.equal(steps.every((step) => isCanonicalDomainId('step', step.stepId)), true);
    assert.equal(new Set(steps.map((step) => step.stepId)).size, steps.length, 'Step ID 必须唯一');
    assert.equal(steps.every((step) => step.runId === result.run.runId && step.status === 'completed'), true);
    assert.equal(steps.every((step) => step.startedAt && step.finishedAt), true);

    // 3 个 Action：每个独立 actionId，保留模型 providerCallId，绑定各自 action_execution Step
    assert.equal(result.actions.length, 3);
    const actions = result.actions.map((action) => validateAction(action));
    assert.deepEqual(actions.map((action) => action.providerCallId), ['call_0', 'call_1', 'call_2']);
    assert.deepEqual(actions.map((action) => action.status), ['succeeded', 'succeeded', 'succeeded']);
    assert.equal(new Set(actions.map((action) => action.actionId)).size, 3);
    assert.equal(actions.every((action) => isCanonicalDomainId('action', action.actionId)), true);
    assert.equal(actions.every((action) => action.providerCallId !== action.actionId), true);
    assert.equal(actions.every((action) => action.runId === result.run.runId), true);
    const actionSteps = steps.filter((step) => step.kind === 'action_execution');
    assert.deepEqual(actions.map((action) => action.stepId), actionSteps.map((step) => step.stepId));
    const modelSteps = steps.filter((step) => step.kind === 'model_generation');
    assert.equal(actions.every((action) => modelSteps.some((step) => step.stepId === action.metadata?.modelStepId)), true, '每个 Action 记录所属 Model Generation Step');
    assert.equal(actions.every((action) => {
      const actionStep = steps.find((step) => step.stepId === action.stepId);
      const modelStep = modelSteps.find((step) => step.stepId === action.metadata?.modelStepId);
      return actionStep && modelStep && modelStep.sequence < actionStep.sequence;
    }), true, 'Action Execution Step 在对应模型生成步骤之后');

    // 3 个 Observation：每个 Action 一一对应，含完整结果（非工具返回文本别名）
    assert.equal(result.observations.length, 3);
    assert.equal(observed.length, 3);
    const observations = result.observations.map((observation) => validateObservation(observation));
    assert.deepEqual(observations.map((o) => o.kind), ['action_result', 'action_result', 'action_result']);
    assert.deepEqual(observations.map((o) => o.actionId), actions.map((a) => a.actionId));
    assert.deepEqual(observations.map((o) => o.stepId), actions.map((a) => a.stepId));
    assert.deepEqual(observations.map((o) => o.payload.text), ['read-0', 'read-1', 'read-2']);
    assert.equal(observations.every((o) => o.runtime === undefined && o.runId === result.run.runId && isCanonicalDomainId('observation', o.observationId)), true);
    assert.equal(new Set(observations.map((o) => o.observationId)).size, 3);
    assert.equal(observations.every((o) => o.payload.historyPersisted === true), true);
    assert.deepEqual(spans.map((item) => item.sessionId), [sessionId, sessionId, sessionId]);

    // 事件适配：旧字段保持（callId=providerCallId），新领域 ID 全部携带且同一 runId
    const toolCalls = events.filter((event) => event.type === 'tool_call');
    const toolResults = events.filter((event) => event.type === 'tool_result');
    const toolPendings = events.filter((event) => event.type === 'tool_pending');
    assert.deepEqual(toolCalls.map((e) => e.callId), ['call_0', 'call_1', 'call_2']);
    assert.deepEqual(toolCalls.map((e) => e.providerCallId), ['call_0', 'call_1', 'call_2']);
    assert.deepEqual(toolCalls.map((e) => e.actionId), actions.map((a) => a.actionId));
    assert.deepEqual(toolCalls.map((e) => e.stepId), actions.map((a) => a.stepId));
    assert.deepEqual(toolResults.map((e) => e.callId), ['call_0', 'call_1', 'call_2']);
    assert.deepEqual(toolResults.map((e) => e.actionId), actions.map((a) => a.actionId));
    assert.deepEqual(toolResults.map((e) => e.observationId), observations.map((o) => o.observationId));
    assert.deepEqual(toolResults.map((e) => e.stepId), actions.map((a) => a.stepId));
    assert.equal(toolPendings.length, 3);
    assert.deepEqual(toolPendings.map((e) => e.callId), ['call_0', 'call_1', 'call_2']);
    assert.equal([...toolCalls, ...toolResults].every((e) => e.runId === result.run.runId), true);
    assert.equal([...toolCalls, ...toolResults].every((e) => e.callId !== e.actionId), true, '旧 callId 绝不能填 Action ID');
    const modelStepStarts = events.filter((e) => e.type === 'status' && e.phase === 'step_start');
    assert.deepEqual(modelStepStarts.map((e) => e.step), [1, 2, 3], '旧 UI 的 step 数字兼容字段保留');
    assert.deepEqual(modelStepStarts.map((e) => e.stepId), modelSteps.map((s) => s.stepId));
    assert.equal(modelStepStarts.every((e) => e.runId === result.run.runId), true);
    const final = events.find((e) => e.type === 'final');
    assert.equal(final.runId, result.run.runId);
    assert.equal(final.text, '完成');
    assert.equal(events.some((e) => e.type === 'tool_call' && e.callId?.startsWith('action-')), false);

    // Tool Journal：保留旧 callId 键与安全状态机，同时关联新 actionId / observationId / 规范 stepId+runId
    const journals = listToolJournals(memberDir, sessionId);
    assert.equal(journals.length, 1, '每轮独立 tool journal');
    const data = journals[0].data;
    assert.equal(data.turnId, result.run.turnId);
    for (let i = 0; i < 3; i += 1) {
      const callId = `call_${i}`;
      const entry = data.calls[callId];
      assert.ok(entry, `journal 仍按旧 callId 键保存：${callId}`);
      assert.equal(entry.callId, callId);
      assert.equal(entry.providerCallId, callId);
      assert.equal(entry.actionId, actions[i].actionId);
      assert.equal(entry.observationId, observations[i].observationId);
      assert.equal(entry.runId, result.run.runId);
      assert.equal(entry.stepId, actions[i].stepId);
      assert.equal(isCanonicalDomainId('step', entry.modelStepId), true);
      assert.equal(modelSteps.some((step) => step.stepId === entry.modelStepId), true);
      assert.equal(entry.stepId, actions[i].stepId);
      assert.equal(entry.state, 'result_persisted');
      assert.equal(entry.actionState, 'succeeded');
      assert.equal(entry.status, 'completed');
    }
    const history = loadHistory(memberDir, sessionId);
    assert.deepEqual(history.filter((m) => m.role === 'tool').map((m) => m.tool_call_id), ['call_0', 'call_1', 'call_2']);
    assert.deepEqual(history.filter((m) => m.role === 'tool').map((m) => m.content), ['read-0', 'read-1', 'read-2']);
    // 旧 README/历史读取路径不要求 actionId 存在
    const compat = (await import('../kernel/domain/index.mjs')).parseLegacyToolJournal(data);
    assert.equal(compat.calls.length, 3);
    assert.equal(compat.calls[0].providerCallId, 'call_0');
    assert.equal(compat.calls[0].actionId, actions[0].actionId);
  } finally {
    await server.close();
  }
});

test('Coordinator 权限拒绝：受限委员拒绝的 write Action 不派发，Action not_dispatched + Observation execution_error', async () => {
  const memberDir = memberDirFor('permission');
  const sessionId = 's-phase2-perm';
  const server = await modelServer([
    { chunks: [...toolCallChunks([{ id: 'call_write', name: 'write', args: { path: 'x.txt', content: 'x' } }]), usageChunk(5)] },
    { chunks: [...textChunks('被拒绝后继续完成'), usageChunk(6)] },
  ]);
  let writes = 0;
  const runtime = {
    tools: [
      { name: 'read', description: 'r', parameters: { type: 'object', properties: {} }, execute: async () => 'read-ok' },
      { name: 'write', description: 'w', parameters: { type: 'object', properties: {} }, execute: async () => { writes += 1; return 'WROTE'; } },
    ],
    stats: { mcpMs: 0 }, close() {},
  };
  try {
    const result = await runCoordinator({
      member: { id: 'm-perm', name: '受限', profile: { permissionLevel: 'restricted' } }, memberDir, sessionId,
      text: '写文件', emit: () => {}, llm: llmFor(server.baseUrl), runtime,
    });
    assert.equal(result.answer, '被拒绝后继续完成');
    assert.equal(writes, 0, '权限拒绝的 Action 绝不能派发执行');
    assert.equal(result.actions.length, 1);
    assert.equal(validateAction(result.actions[0]).status, 'not_dispatched');
    assert.equal(result.observations.length, 1);
    assert.equal(result.observations[0].kind, 'execution_error');
    assert.equal(result.observations[0].payload.dispatched, false);
    assert.equal(result.observations[0].actionId, result.actions[0].actionId);
    const call = listToolJournals(memberDir, sessionId)[0].data.calls.call_write;
    assert.equal(call.state, 'result_persisted');
    assert.equal(call.actionState, 'not_dispatched');
    assert.equal(call.actionId, result.actions[0].actionId);
    assert.equal(call.observationId, result.observations[0].observationId);
    assert.equal(server.requests.length, 2, '错误 Observation 回填后模型继续直到 Final');
  } finally {
    await server.close();
  }
});

test('Coordinator 调用隔离：同一 runtime 连续两个 Session 不串 Session ID / Run ID / 历史', async () => {
  const memberDir = memberDirFor('isolation');
  const server = await modelServer([
    { chunks: [...toolCallChunks([{ id: 'call_a', name: 'read', args: { i: 'a' } }]), usageChunk(5)] },
    { chunks: [...textChunks('A 完成'), usageChunk(6)] },
    { chunks: [...toolCallChunks([{ id: 'call_b', name: 'read', args: { i: 'b' } }]), usageChunk(7)] },
    { chunks: [...textChunks('B 完成'), usageChunk(8)] },
  ]);
  const seenSessions = [];
  const runtime = {
    getSessionId: () => 'STALE-GLOBAL', // 故意提供错误/陈旧的 runtime getter：执行必须用当前 RunContext 显式 Session
    tools: [{
      name: 'read', description: 'r', parameters: { type: 'object', properties: {} },
      execute: async (args, ctx) => { seenSessions.push(ctx.sessionId); return `read-${args.i}`; },
    }],
    stats: { mcpMs: 0 }, close() {},
  };
  try {
    const member = { id: 'm-iso', name: '隔离', profile: { permissionLevel: 'user' } };
    const first = await runCoordinator({ member, memberDir, sessionId: 's-iso-A', text: 'A', emit: () => {}, llm: llmFor(server.baseUrl), runtime });
    const ctxA = first.runContext;
    const second = await runCoordinator({ member, memberDir, sessionId: 's-iso-B', text: 'B', emit: () => {}, llm: llmFor(server.baseUrl), runtime });
    const ctxB = second.runContext;
    assert.equal(first.answer, 'A 完成');
    assert.equal(second.answer, 'B 完成');
    assert.equal(ctxA.sessionId, 's-iso-A');
    assert.equal(ctxA.getSessionId(), 's-iso-A');
    assert.equal(ctxB.sessionId, 's-iso-B');
    assert.equal(ctxB.getSessionId(), 's-iso-B');
    assert.equal(ctxA.getSessionId(), 's-iso-A', '创建 B 后 A 的上下文不受影响');
    assert.notEqual(first.run.runId, second.run.runId);
    assert.deepEqual(seenSessions, ['s-iso-A', 's-iso-B']);
    const historyA = loadHistory(memberDir, 's-iso-A');
    const historyB = loadHistory(memberDir, 's-iso-B');
    assert.equal(historyA.some((m) => String(m.content).includes('B 完成')), false);
    assert.equal(historyB.some((m) => String(m.content).includes('A 完成')), false);
    assert.equal(listToolJournals(memberDir, 's-iso-A')[0].data.calls.call_a.actionId.startsWith('action-'), true);
    assert.equal(listToolJournals(memberDir, 's-iso-B')[0].data.calls.call_b.actionId.startsWith('action-'), true);
  } finally {
    await server.close();
  }
});

test('Coordinator 取消：已派发后停止 → Action/Observation/Journal outcome_unknown，恢复屏障阻断且不自动重派发', async () => {
  const memberDir = memberDirFor('cancel');
  const sessionId = 's-phase2-cancel';
  const server = await modelServer([
    { chunks: [...toolCallChunks([{ id: 'call_cancel', name: 'slow_write', args: {} }]), usageChunk(5)] },
    { chunks: [...textChunks('不应到达')] },
  ]);
  let executed = 0;
  const controller = new AbortController();
  const runtime = {
    tools: [{
      name: 'slow_write', description: 'slow', parameters: { type: 'object', properties: {} },
      execute: async (_args, ctx) => {
        executed += 1;
        return new Promise((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
          setTimeout(() => controller.abort(), 30);
        });
      },
    }],
    stats: { mcpMs: 0 }, close() {},
  };
  const events = [];
  const observed = [];
  try {
    await assert.rejects(() => runCoordinator({
      member: { id: 'm-cancel', name: '取消', profile: { permissionLevel: 'user' } },
      memberDir, sessionId, text: '执行', emit: (e) => events.push(e),
      onObservation: (o) => observed.push(o), signal: controller.signal, llm: llmFor(server.baseUrl), runtime,
    }), (e) => e?.name === 'AbortError');
    assert.equal(executed, 1);
    const journal = listToolJournals(memberDir, sessionId)[0].data;
    const call = journal.calls.call_cancel;
    assert.equal(call.state, 'outcome_unknown');
    assert.equal(call.actionState, 'outcome_unknown');
    assert.equal(isCanonicalDomainId('action', call.actionId), true);
    assert.equal(isCanonicalDomainId('observation', call.observationId), true);
    assert.equal(call.providerCallId, 'call_cancel');
    const resultEvent = events.find((e) => e.type === 'tool_result');
    assert.ok(resultEvent);
    assert.equal(resultEvent.callId, 'call_cancel');
    assert.equal(resultEvent.providerCallId, 'call_cancel');
    assert.equal(resultEvent.actionId, call.actionId);
    assert.equal(resultEvent.observationId, call.observationId);
    assert.equal(resultEvent.outcome, 'unknown');
    assert.equal(resultEvent.status, 'error');
    assert.match(resultEvent.result, /结果未知/);
    assert.equal(/工具没有执行|没有派发/.test(resultEvent.result), false);
    assert.equal(observed.some((o) => o.kind === 'unknown_outcome' && o.actionId === call.actionId && o.observationId === call.observationId), true, '未知结果必须是独立 Observation');
    const history = loadHistory(memberDir, sessionId);
    assert.equal(history.filter((m) => m.role === 'tool' && m.tool_call_id === 'call_cancel').length, 1, '取消后历史仍补齐 tool 结果配对');

    // 下一轮恢复屏障必须阻断；模型不会再被请求，不会自动重派发
    const beforeRequests = server.requests.length;
    const afterHistory = history.length;
    await assert.rejects(() => runCoordinator({
      member: { id: 'm-cancel', name: '取消', profile: { permissionLevel: 'user' } },
      memberDir, sessionId, text: '继续', emit: () => {}, llm: llmFor(server.baseUrl),
      runtime: { tools: [], stats: { mcpMs: 0 }, close() {} },
    }), /TOOL_OUTCOME_UNKNOWN/);
    assert.equal(server.requests.length, beforeRequests, '恢复屏障阻断前不得请求模型');
    assert.equal(loadHistory(memberDir, sessionId).length, afterHistory, '恢复屏障阻断不得重复写历史');
    // 人工核实后允许新轮继续；旧 Action 仍保持 outcome_unknown，不自动重派发
    const turnId = journal.turnId;
    acknowledgeUnknownCall({ memberDir, sessionId, turnId, callId: 'call_cancel', note: '人工核实' });
    const next = await runCoordinator({
      member: { id: 'm-cancel', name: '取消', profile: { permissionLevel: 'user' } },
      memberDir, sessionId, text: '继续', emit: () => {}, llm: llmFor(server.baseUrl),
      runtime: { tools: [{ name: 'slow_write', description: 'slow', parameters: { type: 'object', properties: {} }, execute: async () => { executed += 1; return '重试不应发生'; } }], stats: { mcpMs: 0 }, close() {} },
    });
    assert.equal(next.answer, '不应到达');
    assert.equal(executed, 1, '人工核实后不得自动重派发历史工具');
  } finally {
    await server.close();
  }
});

test('Coordinator 模型失败：错误传播、Run/Journal/历史不伪装成功，不发出 completed Final', async () => {
  const memberDir = memberDirFor('model-error');
  const sessionId = 's-phase2-model-err';
  const server = await modelServer([{ status: 500, body: { error: { message: 'upstream down' } } }]);
  const events = [];
  const runtime = { tools: [], stats: { mcpMs: 0 }, close() {} };
  try {
    await assert.rejects(() => runCoordinator({
      member: { id: 'm-err', name: '错误', profile: { permissionLevel: 'user' } },
      memberDir, sessionId, text: '你好', emit: (e) => events.push(e), llm: llmFor(server.baseUrl), runtime,
    }), /LLM_HTTP_500/);
    assert.equal(events.some((e) => e.type === 'final' && e.reason?.kind === 'completed'), false);
    const logs = loadEvents(memberDir, sessionId);
    const turnEnd = logs.find((e) => e.type === 'turn/end');
    assert.equal(turnEnd.reason, 'error');
    const journal = listToolJournals(memberDir, sessionId)[0].data;
    assert.equal(journal.status, 'failed');
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});
