// Phase 3.2：Coordinator 完整生命周期持久化、确定性异常分类、Run Projection/Checkpoint 真实接入。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { getEventListeners } from 'node:events';
import { inspectRunEventLog } from '../kernel/runtime/event-store.mjs';
import { readOrRebuildRunProjection } from '../kernel/runtime/run-projection.mjs';
import { loadLatestCheckpoint } from '../kernel/runtime/checkpoint-store.mjs';
import { classifyPostDispatchError, toolHasReadOnlyContract } from '../kernel/runtime/action-executor.mjs';
import { listToolJournals, createToolJournal } from '../kernel/tool-journal.mjs';
import { listRunLogFiles } from '../kernel/runtime/event-store.mjs';
import { loadHistory } from '../kernel/session.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); });
async function tempHome() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-phase3-life-'));
  dirs.push(dir);
  return dir;
}
const llmFor = (baseUrl, extra = {}) => ({
  baseUrl, apiKey: 'sk-test-key-should-not-enter-checkpoint', model: 'fake-model', maxTokens: 512, temperature: 0,
  contextWindow: 128000, timeoutMs: 5000, maxSteps: 8, input: ['text'], ...extra,
});
const textChunks = (text) => [{ choices: [{ delta: { content: text } }] }];
const usageChunk = () => ({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
const toolChunks = (calls) => [{ choices: [{ delta: { tool_calls: calls.map((call, index) => ({ index, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } })) } }] }];
async function modelServer(script) {
  let index = 0;
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(body);
    const reply = typeof script === 'function' ? script(index, body) : script[Math.min(index, script.length - 1)];
    index += 1;
    if (reply.status) { res.writeHead(reply.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(reply.body ?? { error: { message: 'fail' } })); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply.chunks ?? []) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}
function memberDir(home, name = 'm') {
  const dir = path.join(home, 'members', name);
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  const data = { id: name, name, profile: { permissionLevel: 'user' } };
  fs.writeFileSync(path.join(dir, 'member.json'), JSON.stringify(data));
  return dir;
}

test('Coordinator 真实生命周期：Run/Step/Action/Observation/Checkpoint 全程落盘，最终事件先于 final', async () => {
  const home = await tempHome();
  const dir = memberDir(home, 'm-life');
  const { runCoordinator } = await import('../kernel/runtime/run-coordinator.mjs');
  const server = await modelServer([
    { chunks: [...toolChunks([{ id: 'call_life', name: 'read', args: { path: 'x' } }]), usageChunk()] },
    { chunks: [...textChunks('阶段三完成'), usageChunk()] },
  ]);
  const events = [];
  const runtime = {
    tools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} }, execute: async () => '内容'.repeat(500) }],
    stats: { mcpMs: 0 }, close() {},
  };
  try {
    const result = await runCoordinator({
      member: { id: 'm-life', profile: { permissionLevel: 'user' } }, memberDir: dir, sessionId: 's-life',
      text: '执行一次读取', emit: (e) => events.push(e), llm: llmFor(server.baseUrl), runtime,
    });
    assert.equal(result.answer, '阶段三完成');
    assert.equal(result.run.status, 'completed');
    const runId = result.run.runId;
    const log = inspectRunEventLog({ memberDir: dir, sessionId: 's-life', runId });
    assert.equal(log.ok, true);
    const types = log.events.map((e) => e.type);
    for (const required of ['run/created', 'run/started', 'step/created', 'step/started', 'step/completed', 'model/generation_completed', 'action/proposed', 'action/dispatch_started', 'action/dispatched', 'action/result_persisted', 'observation/recorded', 'checkpoint/created', 'run/completed']) {
      assert.ok(types.includes(required), `事件日志必须包含 ${required}: ${types.join(',')}`);
    }
    assert.equal(types.at(-1), 'run/completed');
    const projection = readOrRebuildRunProjection({ memberDir: dir, sessionId: 's-life', runId }).projection;
    assert.equal(projection.status, 'completed');
    assert.equal(Object.keys(projection.steps).length, 3);
    assert.equal(Object.keys(projection.actions).length, 1);
    assert.equal(Object.keys(projection.observations).length, 1);
    assert.equal(projection.actions[result.actions[0].actionId].status, 'succeeded');
    assert.equal(projection.observations[result.observations[0].observationId].kind, 'action_result');
    assert.equal(projection.lastEventSequence, log.events.length);
    assert.ok(projection.lastCheckpoint, '必须有有效 checkpoint 引用');
    const latest = loadLatestCheckpoint({ memberDir: dir, sessionId: 's-life', runId });
    assert.equal(latest.ok, true);
    assert.equal(latest.snapshot.run.status, 'running', 'checkpoint 是安全边界快照（before_completion 时仍 running）');
    assert.equal(latest.snapshot.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'call_life'), true);
    // 秘密不进入 checkpoint 文件；消息正文未截断
    const cpRaw = fs.readFileSync(latest.file, 'utf8');
    assert.equal(cpRaw.includes('sk-test-key-should-not-enter-checkpoint'), false);
    assert.equal(cpRaw.includes('内容'.repeat(500)), true);
    const finalEvent = events.find((e) => e.type === 'final');
    assert.ok(finalEvent);
    assert.equal(finalEvent.runId, runId);
  } finally { await server.close(); }
});

test('确定性分类：只读合同异常 failed_confirmed，可能副作用工具普通异常默认 outcome_unknown 并阻断等待核实', async () => {
  assert.equal(toolHasReadOnlyContract({ name: 'read' }), true);
  assert.equal(toolHasReadOnlyContract({ name: 'write' }), false);
  assert.equal(toolHasReadOnlyContract({ name: 'custom', readOnlyContract: true }), true);
  assert.equal(classifyPostDispatchError({ tool: { name: 'read' }, error: new Error('x') }).outcome, 'failed_confirmed');
  assert.equal(classifyPostDispatchError({ tool: { name: 'write' }, error: new Error('network reset') }).outcome, 'outcome_unknown');
  assert.equal(classifyPostDispatchError({ tool: { name: 'write' }, error: Object.assign(new Error('x'), { noSideEffect: true }) }).outcome, 'failed_confirmed');
  assert.equal(classifyPostDispatchError({ tool: { name: 'write' }, error: Object.assign(new Error('aborted'), { name: 'AbortError' }) }).outcome, 'outcome_unknown');

  const home = await tempHome();
  const dir = memberDir(home, 'm-side');
  const { runCoordinator } = await import('../kernel/runtime/run-coordinator.mjs');
  const server = await modelServer([{ chunks: [...toolChunks([{ id: 'call_side', name: 'write', args: { path: 'a' } }]), usageChunk()] }]);
  let sideEffects = 0;
  const runtime = {
    tools: [{
      name: 'write', description: '写', parameters: { type: 'object', properties: {} },
      execute: async () => { sideEffects += 1; throw new Error('ECONNRESET:响应丢失'); },
    }],
    stats: { mcpMs: 0 }, close() {},
  };
  try {
    await assert.rejects(() => runCoordinator({
      member: { id: 'm-side', profile: { permissionLevel: 'user' } }, memberDir: dir, sessionId: 's-side',
      text: '写文件', emit: () => {}, llm: llmFor(server.baseUrl), runtime,
    }), (e) => e.code === 'TOOL_OUTCOME_UNKNOWN' || /TOOL_OUTCOME_UNKNOWN/.test(String(e.message)));
    assert.equal(sideEffects, 1);
    const journals = listToolJournals(dir, 's-side');
    const call = journals[0].data.calls.call_side;
    assert.equal(call.state, 'outcome_unknown', '副作用工具普通异常不得默认 failed_confirmed');
    assert.equal(call.actionState, 'outcome_unknown');
    const runId = call.runId;
    const projection = readOrRebuildRunProjection({ memberDir: dir, sessionId: 's-side', runId }).projection;
    assert.equal(projection.actions[call.actionId].status, 'outcome_unknown');
    assert.equal(projection.pendingReconciliation.length, 1);
    assert.equal(projection.observations[call.observationId].kind, 'unknown_outcome');
    assert.equal(projection.status, 'waiting');
    assert.equal(projection.waitingReason, 'outcome_reconciliation');
    // 下一轮恢复屏障阻断，不重新派发
    await assert.rejects(() => runCoordinator({
      member: { id: 'm-side', profile: { permissionLevel: 'user' } }, memberDir: dir, sessionId: 's-side',
      text: '继续', emit: () => {}, llm: llmFor(server.baseUrl),
      runtime: { tools: [{ name: 'write', description: '写', parameters: { type: 'object', properties: {} }, execute: async () => { sideEffects += 1; return '不应重试'; } }], stats: { mcpMs: 0 }, close() {} },
    }), /TOOL_OUTCOME_UNKNOWN/);
    assert.equal(sideEffects, 1);
    assert.equal(server.requests.length, 1);
    assert.equal(loadHistory(dir, 's-side').filter((m) => m.role === 'tool' && m.tool_call_id === 'call_side').length, 1);
  } finally { await server.close(); }
});

test('确定性分类：只读工具普通异常 failed_confirmed，模型继续完成；事件投影记录失败 Observation', async () => {
  const home = await tempHome();
  const dir = memberDir(home, 'm-read');
  const { runCoordinator } = await import('../kernel/runtime/run-coordinator.mjs');
  const server = await modelServer([
    { chunks: [...toolChunks([{ id: 'call_read', name: 'read', args: {} }]), usageChunk()] },
    { chunks: [...textChunks('读失败但继续'), usageChunk()] },
  ]);
  const runtime = {
    tools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} }, execute: async () => { throw new Error('ENOENT:读不到'); } }],
    stats: { mcpMs: 0 }, close() {},
  };
  try {
    const result = await runCoordinator({
      member: { id: 'm-read', profile: { permissionLevel: 'user' } }, memberDir: dir, sessionId: 's-read',
      text: '读', emit: () => {}, llm: llmFor(server.baseUrl), runtime,
    });
    assert.equal(result.answer, '读失败但继续');
    assert.equal(result.actions[0].status, 'failed_confirmed');
    assert.equal(result.observations[0].kind, 'execution_error');
    const journal = listToolJournals(dir, 's-read')[0].data.calls.call_read;
    assert.equal(journal.state, 'result_persisted');
    assert.equal(journal.status, 'error');
    const projection = readOrRebuildRunProjection({ memberDir: dir, sessionId: 's-read', runId: result.run.runId }).projection;
    assert.equal(projection.status, 'completed');
    assert.equal(projection.actions[result.actions[0].actionId].status, 'failed_confirmed');
  } finally { await server.close(); }
});

test('生命周期初始化失败：恢复屏障异常也持久化 Run failed 并关闭/不关闭正确 runtime', async () => {
  const home = await tempHome();
  const dir = memberDir(home, 'm-setup');
  // 预先留下一条未核实工具日志，让新 Run 在 setup 的恢复屏障处失败
  const prior = createToolJournal({ memberDir: dir, memberId: 'm-setup', sessionId: 's-setup', turnId: 'turn-prior' });
  prior.setCall('call_prior', { state: 'outcome_unknown', status: 'unknown', tool: 'write', actionId: 'action-00000000-0000-4000-8000-000000000001', providerCallId: 'call_prior' });
  prior.finish('failed');
  const { runCoordinator } = await import('../kernel/runtime/run-coordinator.mjs');
  const server = await modelServer([{ chunks: [...textChunks('不应请求')] }]);
  let externalClosed = 0;
  const runtime = { tools: [], stats: { mcpMs: 0 }, close() { externalClosed += 1; } };
  const events = [];
  try {
    await assert.rejects(() => runCoordinator({
      member: { id: 'm-setup', profile: { permissionLevel: 'user' } }, memberDir: dir, sessionId: 's-setup',
      text: '启动', emit: (e) => events.push(e), llm: llmFor(server.baseUrl), runtime,
    }), /TOOL_OUTCOME_UNKNOWN/);
    assert.equal(externalClosed, 0, '外部传入共享 runtime 不得被 Coordinator 关闭');
    assert.equal(server.requests.length, 0);
    const logs = listRunLogFiles(dir);
    assert.equal(logs.length, 1);
    const log = inspectRunEventLog({ memberDir: dir, sessionId: 's-setup', runId: logs[0].runId });
    assert.equal(log.ok, true);
    assert.equal(log.events.at(-1).type, 'run/failed', '初始化失败必须持久化 Run 终态，不能留下 running');
    assert.equal(log.events.some((e) => e.type === 'run/completed'), false);
    const projection = readOrRebuildRunProjection({ memberDir: dir, sessionId: 's-setup', runId: logs[0].runId }).projection;
    assert.equal(projection.status, 'failed');
    assert.equal(events.some((e) => e.type === 'final' && e.reason?.kind === 'completed'), false);
    assert.match(events.find((e) => e.type === 'turn_end')?.error ?? events.at(-1)?.error ?? '', /TOOL_OUTCOME_UNKNOWN|/);
  } finally { await server.close(); }
});
