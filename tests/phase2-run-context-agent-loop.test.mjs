// Phase 2.1/2.2：invocation-scoped RunContext 与独立 Agent Loop（模型决策层不执行工具）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createRun, transitionRun, createStep, transitionStep, createTask,
} from '../kernel/domain/index.mjs';
import { createRunContext, bindRunContextRuntime, assertRunContext, capturedSessionGetter } from '../kernel/runtime/run-context.mjs';
import { runModelGeneration } from '../kernel/runtime/agent-loop.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dirs = [];
after(async () => { for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); });
const NOW = '2026-12-19T06:00:00.000Z';
const llmFor = (baseUrl) => ({ baseUrl, apiKey: 'test-key', model: 'fake', maxTokens: 512, temperature: 0, timeoutMs: 3000, input: ['text'] });

function runtimeAndStep(sessionId = 's-loop') {
  let run = createRun({ memberId: 'm-1', sessionId, turnId: 'turn-1' }, { now: NOW });
  run = transitionRun(run, 'running', { at: NOW });
  let step = createStep({ runId: run.runId, sequence: 1, kind: 'model_generation' }, { now: NOW });
  step = transitionStep(step, 'running', { at: NOW });
  return { run, step };
}

async function mockModel(script) {
  const requests = [];
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const reply = script[Math.min(index, script.length - 1)];
    index += 1;
    if (reply.status) {
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body ?? { error: { message: 'bad' } }));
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

test('RunContext：显式、独立、捕获 Session ID，不依赖全局 lastSessionId', async () => {
  const task = createTask({ memberId: 'm-1' }, { now: NOW });
  const runA = createRun({ memberId: 'm-1', sessionId: 's-A', turnId: 'turn-A' }, { now: NOW });
  const runB = createRun({ memberId: 'm-1', sessionId: 's-B', turnId: 'turn-B' }, { now: NOW });
  const runtime = { tools: [], close() {} };
  const ctxA = createRunContext({
    memberId: 'm-1', sessionId: 's-A', turnId: 'turn-A', runId: runA.runId, taskId: task.taskId,
    permissionLevel: 'restricted', sessionMode: 'research_plan', researchStage: 'planning',
    executionContext: { task: 'A', workspaces: [], cwd: 'C:/a', resources: [], env: {} },
    runtime, model: llmFor('http://127.0.0.1:1/v1'), signal: null, emit: () => {}, startedAt: NOW,
  });
  const ctxB = createRunContext({
    memberId: 'm-1', sessionId: 's-B', turnId: 'turn-B', runId: runB.runId,
    permissionLevel: 'user', sessionMode: 'normal', researchStage: null,
    executionContext: null, runtime: null, model: llmFor('http://127.0.0.1:1/v1'),
    emit: () => {}, startedAt: NOW,
  });
  assert.equal(ctxA.sessionId, 's-A');
  assert.equal(ctxB.sessionId, 's-B');
  assert.equal(ctxA.getSessionId(), 's-A');
  assert.equal(ctxB.getSessionId(), 's-B', '两个 RunContext 的 getter 不得互相影响');
  assert.equal(ctxA.getSessionId(), 's-A');
  assert.equal(ctxA.runId, runA.runId);
  assert.equal(ctxA.taskId, task.taskId);
  assert.equal(ctxA.permissionLevel, 'restricted');
  assert.equal(ctxA.sessionMode, 'research_plan');
  assert.equal(ctxA.researchStage, 'planning');
  assert.equal(ctxA.runtime, runtime);
  assert.equal(ctxB.taskId, null);
  assert.equal(assertRunContext(ctxA), ctxA);
  assert.throws(() => assertRunContext(ctxB), (e) => e.code === 'DOMAIN_REQUIRED_FIELD', '未绑定 runtime 的上下文不完整');
  bindRunContextRuntime(ctxB, runtime);
  assert.equal(ctxB.runtime, runtime);
  assert.equal(assertRunContext(ctxB), ctxB);
  assert.equal(capturedSessionGetter('s-capture')(), 's-capture');
  const forced = createRunContext({ ...ctxA, sessionId: 's-B', getSessionId: () => 's-A' });
  assert.equal(forced.getSessionId(), 's-B', 'RunContext 自己捕获 Session ID，不信任外部 getSessionId');
  assert.throws(() => createRunContext({
    memberId: 'm-1', sessionId: 's-A', turnId: 'turn-A', runId: runA.runId,
    permissionLevel: 'restricted', sessionMode: 'normal', researchStage: 'research', runtime, model: llmFor('http://127.0.0.1:1/v1'), emit: () => {},
  }), (e) => e.code === 'DOMAIN_FIELD_VALUE', 'researchStage 不能属于 normal 模式');
  assert.throws(() => createRunContext({
    memberId: 'm-1', sessionId: 's-A', turnId: 'turn-A', runId: 'call_1',
    permissionLevel: 'restricted', sessionMode: 'normal', runtime, model: llmFor('http://127.0.0.1:1/v1'), emit: () => {},
  }), (e) => e.code === 'DOMAIN_INVALID_ID');

  const mainSource = fs.readFileSync(path.join(HERE, '..', 'kernel', 'main.mjs'), 'utf8');
  assert.equal(mainSource.includes('lastSessionId'), false, '常驻 Host 不得用 lastSessionId 全局变量取当前 Session');
  assert.equal(/getSessionId:\s*\(\)\s*=>\s*sessionId/.test(mainSource), false, 'Runtime 不得捕获单个请求的 sessionId 闭包');
  assert.match(mainSource, /serveHost\(/, '常驻 Host 应委托 invocation-scoped Host Service');
  const poolSource = fs.readFileSync(path.join(HERE, '..', 'kernel', 'runtime', 'runtime-pool.mjs'), 'utf8');
  assert.match(poolSource, /currentInvocationContext\(\)/, '共享 Runtime 的动态 getter/emitter 必须读取当前调用上下文');
});

test('Agent Loop：一次模型生成返回结构化 Action Requests，不执行工具、不写 Journal、不创建 Step', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'phase2-loop-'));
  dirs.push(home);
  process.env.MY_AGENT_HOME = home;
  const server = await mockModel([
    { chunks: [
      { choices: [{ delta: { reasoning_content: '先看两个文件', reasoning_summary: '需要读文件' } }] },
      { choices: [{ delta: { content: '我来读。' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"path":"a.txt","token":"secret-a"}' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'read', arguments: '{"path":"b.txt"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } },
    ] },
    { chunks: [
      { choices: [{ delta: { content: '读完了。' } }] },
      { choices: [{ delta: {} }], usage: { prompt_tokens: 30, completion_tokens: 2, total_tokens: 32 } },
    ] },
  ]);
  let executed = 0;
  const tools = [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} }, execute: async () => { executed += 1; return 'SHOULD NOT RUN'; } }];
  const { run, step } = runtimeAndStep('s-loop-1');
  const events = [];
  try {
    const result = await runModelGeneration({
      run, step, stepNumber: 1, messages: [{ role: 'user', content: '读文件' }], tools,
      llm: llmFor(server.baseUrl), emit: (event) => events.push(event), turnId: 'turn-1', startedAt: Date.now(),
    });
    assert.equal(executed, 0, 'Agent Loop 不执行工具');
    assert.equal(result.text, '我来读。');
    assert.equal(result.reasoning, '先看两个文件');
    assert.equal(result.reasoningSummary, '需要读文件');
    assert.equal(result.actionRequests.length, 2);
    assert.deepEqual(result.actionRequests.map((item) => item.providerCallId), ['call_a', 'call_b']);
    assert.deepEqual(result.actionRequests.map((item) => item.tool), ['read', 'read']);
    assert.equal(result.actionRequests[0].args.path, 'a.txt');
    assert.equal(result.actionRequests[0].args.token, 'secret-a', 'Action Request 保留执行所需的原始参数');
    assert.equal(result.actionRequests[0].argsError, null);
    assert.equal(result.actionRequests[0].argumentsText.includes('secret-a'), true);
    // 持久化 assistantMessage 的参数副本仍做敏感字段脱敏
    assert.equal(result.assistantMessage.role, 'assistant');
    assert.equal(result.assistantMessage.tool_calls.length, 2);
    assert.equal(result.assistantMessage.tool_calls[0].function.arguments.includes('secret-a'), false);
    assert.match(result.assistantMessage.tool_calls[0].function.arguments, /\[redacted\]/);
    assert.equal(result.finishReason, 'tool_calls');
    assert.equal(result.usage.total_tokens, 25);
    assert.equal(typeof result.firstTokenAt, 'number');
    // 事件是流式归一化事件：只有 pending/thinking/text，没有 tool_call/tool_result
    assert.equal(events.some((e) => e.type === 'tool_call' || e.type === 'tool_result'), false);
    const pendings = events.filter((e) => e.type === 'tool_pending');
    assert.deepEqual(pendings.map((e) => e.providerCallId), ['call_a', 'call_b']);
    assert.equal(pendings.every((e) => e.stepId === step.stepId && e.runId === run.runId), true);
    assert.ok(events.some((e) => e.type === 'thinking_summary' && e.text === '需要读文件'));
    assert.ok(events.some((e) => e.type === 'text' && e.text === '我来读。'));
    assert.equal(fs.existsSync(path.join(home, 'turns')), false, 'Agent Loop 不写 Tool Journal / Turn Journal');
    assert.equal(fs.existsSync(path.join(home, 'kernel')), false, 'Agent Loop 不写会话历史');

    // 第二次模型生成：无工具调用，直接 Final
    let step2 = createStep({ runId: run.runId, sequence: 2, kind: 'model_generation' }, { now: NOW });
    step2 = transitionStep(step2, 'running', { at: NOW });
    const finalEvents = [];
    const finalResult = await runModelGeneration({
      run, step: step2, stepNumber: 2, messages: [{ role: 'user', content: '总结' }], tools,
      llm: llmFor(server.baseUrl), emit: (event) => finalEvents.push(event), turnId: 'turn-1', startedAt: Date.now(),
    });
    assert.equal(finalResult.text, '读完了。');
    assert.equal(finalResult.actionRequests.length, 0);
    assert.equal(finalResult.finishReason, 'stop');
    assert.equal(finalResult.assistantMessage.role, 'assistant');
    assert.equal(finalResult.assistantMessage.content, '读完了。');
    assert.equal(executed, 0);
    assert.equal(finalResult.usage.total_tokens, 32);

    // 非 model_generation Step 被拒绝；模型端点错误向上传播
    const wrongStep = createStep({ runId: run.runId, sequence: 3, kind: 'action_execution' }, { now: NOW });
    await assert.rejects(() => runModelGeneration({ run, step: wrongStep, messages: [], tools: [], llm: llmFor(server.baseUrl), emit: () => {} }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  } finally {
    await server.close();
  }
});

test('Agent Loop：模型失败/停止信号向上传播，不伪装 Final', async () => {
  const server = await mockModel([{ status: 500, body: { error: { message: 'boom' } } }]);
  const { run, step } = runtimeAndStep('s-loop-err');
  try {
    await assert.rejects(() => runModelGeneration({
      run, step, messages: [{ role: 'user', content: 'x' }], tools: [],
      llm: llmFor(server.baseUrl), emit: () => {},
    }), /LLM_HTTP_500/);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => runModelGeneration({
      run, step, messages: [{ role: 'user', content: 'x' }], tools: [],
      llm: llmFor(server.baseUrl), signal: controller.signal, emit: () => {},
    }), (e) => e?.name === 'AbortError');
  } finally {
    await server.close();
  }
});
