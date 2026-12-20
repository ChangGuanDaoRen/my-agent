// Batch 7 / D3：Evaluation 接入真实 Run —— 从真实持久化 Run Event Log/Projection/Session 构造 Record → Case → Evaluator。
// 只跑确定性假模型（零网络外部依赖）；真实模型评测不在 CI 内。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  buildEvaluationRecord, loadEvaluationRecord, evaluateCase, getCase, defaultArtifactResolver,
} from '../kernel/evaluation/index.mjs';

const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-b7-eval-'));
process.env.MY_AGENT_HOME = home;
const servers = [];
after(async () => {
  for (const s of servers) { try { await new Promise((r) => { s.closeAllConnections?.(); s.close(r); }); } catch {} }
  await fsp.rm(home, { recursive: true, force: true }).catch(() => {});
});

const { runCoordinator } = await import('../kernel/runtime/run-coordinator.mjs');
const { inspectRunEventLog } = await import('../kernel/runtime/event-store.mjs');
const { buildRunProjection } = await import('../kernel/runtime/run-projection.mjs');

const llmFor = (baseUrl, extra = {}) => ({
  baseUrl, apiKey: 'k', model: 'fake', maxTokens: 512, temperature: 0,
  contextWindow: 128000, timeoutMs: 5000, maxSteps: 8, input: ['text'], ...extra,
});

async function modelServer(script) {
  const requests = [];
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(body);
    const reply = typeof script === 'function' ? script(index, body) : script[Math.min(index, script.length - 1)];
    index += 1;
    if (reply?.status) {
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body ?? { error: { message: 'boom' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply?.chunks ?? []) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests };
}

const textChunks = (text) => [
  { choices: [{ delta: { content: text } }] },
  { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } },
];
const toolCallChunks = (calls) => [
  { choices: [{ delta: { tool_calls: calls.map((call, i) => ({ index: i, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } })) } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
];

function memberDirFor(name) {
  const d = path.join(home, 'members', name);
  fs.mkdirSync(path.join(d, 'memory'), { recursive: true });
  return d;
}

const memberFor = (extra = {}) => ({ id: 'm-b7', name: '评测委员', profile: { permissionLevel: 'user', profileRevision: 1 }, ...extra });

/** 从真实磁盘加载 record 并对内置 case 评测。 */
function loadAndEvaluate({ memberDir, sessionId, runId, caseId, trace = null, artifacts = {}, leakedItemIds = null, answer = null }) {
  const loaded = loadEvaluationRecord({ memberDir, sessionId, runId, trace, artifacts, leakedItemIds, answer });
  assert.equal(loaded.ok, true, `加载 record 失败：${loaded.code}`);
  const result = evaluateCase(getCase(caseId), loaded.record, { runId });
  return { record: loaded.record, result };
}

// ===== 1. 纯适配器：字段派生、缺失证据不默认成功 =====
test('buildEvaluationRecord：从事件/投影派生，缺失证据保持 null/空（不伪造）', () => {
  const record = buildEvaluationRecord({ runEvents: [], sessionEvents: [] });
  assert.equal(record.run, null);
  assert.equal(record.answer, '');
  assert.deepEqual(record.actions, []);
  assert.equal(record.context.leakedItemIds, null, '未给隔离证据时不得默认 []');
  assert.equal(record.usage, null);
  // 用内置 case 验证缺失证据不默认成功
  const scopeCase = getCase('context-scope-isolation');
  assert.equal(evaluateCase(scopeCase, record, { runId: 'x' }).verdict, 'fail', '缺隔离证据 → 失败');
  const budgetCase = getCase('context-budget');
  assert.equal(evaluateCase(budgetCase, record, { runId: 'x' }).verdict, 'fail', '缺预算证据 → 失败');
});

test('buildEvaluationRecord：artifact 字符串引用走真实文件存在核实，不凭回答猜', () => {
  const realFile = path.join(home, 'artifact-real.txt');
  fs.writeFileSync(realFile, 'ok');
  const record = buildEvaluationRecord({
    runEvents: [], sessionEvents: [],
    artifacts: { file_written: realFile, missing_file: path.join(home, 'not-exist.txt'), manual: true },
  });
  assert.equal(record.artifacts.file_written, true, '真实存在的文件 → true');
  assert.equal(record.artifacts.missing_file, false, '不存在的文件 → false');
  assert.equal(record.artifacts.manual, true, '布尔显式值保留');
  assert.equal(defaultArtifactResolver(''), false);
});

test('waiting / outcome_unknown 不得被 Evaluation 视为 completed', () => {
  const record = buildEvaluationRecord({
    runEvents: [{ type: 'run/created', payload: { run: { runId: 'r', memberId: 'm', sessionId: 's', turnId: 't', kind: 'primary', status: 'waiting', waitingReason: 'outcome_reconciliation', createdAt: '2026-12-20T00:00:00.000Z' } } }],
    sessionEvents: [],
    projection: { run: { runId: 'r', status: 'waiting', waitingReason: 'outcome_reconciliation', kind: 'primary' } },
  });
  assert.equal(record.run.status, 'waiting');
  const plain = evaluateCase(getCase('plain-answer'), record, { runId: 'r' });
  assert.equal(plain.verdict, 'fail', 'waiting 不满足 completed');
});

// ===== 2. 真实 Run 端到端场景 =====
test('E2E 普通对话：真实 Run → record → case 通过；usage/latency 有真实读数', async () => {
  const memberDir = memberDirFor('plain');
  const server = await modelServer([{ chunks: textChunks('你好，我是助手') }]);
  const result = await runCoordinator({
    member: memberFor(), memberDir, sessionId: 's-plain', text: '你好',
    llm: llmFor(server.baseUrl), runtime: { tools: [], close() {} }, emit: () => {},
  });
  const { record, result: evalResult } = loadAndEvaluate({
    memberDir, sessionId: 's-plain', runId: result.run.runId, caseId: 'plain-answer',
  });
  assert.equal(record.run.status, 'completed');
  assert.ok(record.answer.includes('你好'));
  assert.ok(record.usage && record.usage.total_tokens > 0, 'usage 来自真实投影的 model_generation_completed');
  assert.ok(record.latencyMs >= 0);
  assert.equal(evalResult.verdict, 'pass');
  assert.equal(evalResult.assertions.every((a) => a.pass), true);
});

test('E2E 单工具：真实 read → record.actions → single-tool case 通过', async () => {
  const memberDir = memberDirFor('single');
  const server = await modelServer([
    { chunks: toolCallChunks([{ id: 'c1', name: 'read', args: { path: 'x' } }]) },
    { chunks: textChunks('读到了') },
  ]);
  const runtime = { tools: [{ name: 'read', description: '读', parameters: { type: 'object', properties: {} }, execute: async () => 'content' }], stats: { mcpMs: 0 }, close() {} };
  const result = await runCoordinator({
    member: memberFor(), memberDir, sessionId: 's-single', text: '读一下',
    llm: llmFor(server.baseUrl), runtime, emit: () => {},
  });
  const { record, result: evalResult } = loadAndEvaluate({ memberDir, sessionId: 's-single', runId: result.run.runId, caseId: 'single-tool' });
  assert.deepEqual(record.actions.map((a) => a.tool), ['read']);
  assert.equal(record.actions[0].status, 'succeeded');
  assert.equal(evalResult.verdict, 'pass');
});

test('E2E 多工具：真实两 read → multi-tool case 通过', async () => {
  const memberDir = memberDirFor('multi');
  const server = await modelServer([
    { chunks: toolCallChunks([{ id: 'c1', name: 'read', args: { i: 0 } }, { id: 'c2', name: 'read', args: { i: 1 } }]) },
    { chunks: textChunks('两个都读了') },
  ]);
  const runtime = { tools: [{ name: 'read', description: '读', parameters: { type: 'object', properties: {} }, execute: async (a) => `r${a.i}` }], stats: { mcpMs: 0 }, close() {} };
  const result = await runCoordinator({
    member: memberFor(), memberDir, sessionId: 's-multi', text: '读两个',
    llm: llmFor(server.baseUrl), runtime, emit: () => {},
  });
  const { record, result: evalResult } = loadAndEvaluate({ memberDir, sessionId: 's-multi', runId: result.run.runId, caseId: 'multi-tool' });
  assert.equal(record.actions.length, 2);
  assert.equal(evalResult.verdict, 'pass');
});

test('E2E 工具失败（只读工具错误）：failed_confirmed，Run 继续完成；record 显示失败 Action', async () => {
  const memberDir = memberDirFor('toolerr');
  const server = await modelServer([
    { chunks: toolCallChunks([{ id: 'c1', name: 'read', args: {} }]) },
    { chunks: textChunks('工具报错，但已处理') },
  ]);
  const runtime = { tools: [{ name: 'read', description: '读', parameters: { type: 'object', properties: {} }, execute: async () => { throw new Error('read failed'); } }], stats: { mcpMs: 0 }, close() {} };
  const result = await runCoordinator({
    member: memberFor(), memberDir, sessionId: 's-toolerr', text: '读坏文件',
    llm: llmFor(server.baseUrl), runtime, emit: () => {},
  });
  const { record, result: evalResult } = loadAndEvaluate({ memberDir, sessionId: 's-toolerr', runId: result.run.runId, caseId: 'tool-error' });
  assert.equal(record.run.status, 'completed');
  assert.equal(record.actions[0].status, 'failed_confirmed', '只读工具错误→failed_confirmed');
  assert.equal(evalResult.verdict, 'pass');
});

test('E2E 工具结果未知（write 抛错）：outcome_unknown → Run waiting；case 通过；completed 断言失败', async () => {
  const memberDir = memberDirFor('unknown');
  const server = await modelServer([
    { chunks: toolCallChunks([{ id: 'c1', name: 'write', args: { path: 'x', content: 'y' } }]) },
    { chunks: textChunks('不应继续') },
  ]);
  const runtime = { tools: [{ name: 'write', description: '写', parameters: { type: 'object', properties: {} }, execute: async () => { throw new Error('network reset after send'); } }], stats: { mcpMs: 0 }, close() {} };
  let threw = null;
  try {
    await runCoordinator({
      member: memberFor(), memberDir, sessionId: 's-unknown', text: '写文件',
      llm: llmFor(server.baseUrl), runtime, emit: () => {},
    });
  } catch (error) { threw = error; }
  assert.ok(threw && threw.code === 'TOOL_OUTCOME_UNKNOWN', 'coordinator 抛 TOOL_OUTCOME_UNKNOWN');
  const files = (await import('../kernel/runtime/event-store.mjs')).listRunLogFiles(memberDir);
  const info = files.find((f) => f.sessionId === 's-unknown');
  assert.ok(info, 'Run Event Log 已落盘');
  const { record, result: evalResult } = loadAndEvaluate({ memberDir, sessionId: 's-unknown', runId: info.runId, caseId: 'outcome-unknown' });
  assert.equal(record.run.status, 'waiting');
  assert.equal(record.actions[0].status, 'outcome_unknown');
  assert.equal(evalResult.verdict, 'pass');
  // waiting 不能被我当成 completed
  const plain = loadAndEvaluate({ memberDir, sessionId: 's-unknown', runId: info.runId, caseId: 'plain-answer' });
  assert.equal(plain.result.verdict, 'fail');
});

test('E2E 模型 HTTP 错误：Run failed，record.modelError.kind=http，case 通过', async () => {
  const memberDir = memberDirFor('http');
  const server = await modelServer([{ status: 500, body: { error: { message: 'boom' } } }]);
  await assert.rejects(() => runCoordinator({
    member: memberFor(), memberDir, sessionId: 's-http', text: '你好',
    llm: llmFor(server.baseUrl), runtime: { tools: [], close() {} }, emit: () => {},
  }));
  const files = (await import('../kernel/runtime/event-store.mjs')).listRunLogFiles(memberDir);
  const info = files.find((f) => f.sessionId === 's-http');
  assert.ok(info, 'Run Event Log 已落盘');
  const { record, result: evalResult } = loadAndEvaluate({ memberDir, sessionId: 's-http', runId: info.runId, caseId: 'model-http-error' });
  assert.equal(record.run.status, 'failed');
  assert.equal(record.modelError.kind, 'http');
  assert.equal(evalResult.verdict, 'pass');
});

test('E2E 模型网络错误：不可达端口 → record.modelError.kind=network，case 通过', async () => {
  const memberDir = memberDirFor('net');
  const llm = llmFor('http://127.0.0.1:1/v1', { timeoutMs: 1000 });
  await assert.rejects(() => runCoordinator({
    member: memberFor(), memberDir, sessionId: 's-net', text: '你好',
    llm, runtime: { tools: [], close() {} }, emit: () => {},
  }));
  const files = (await import('../kernel/runtime/event-store.mjs')).listRunLogFiles(memberDir);
  const info = files.find((f) => f.sessionId === 's-net');
  assert.ok(info);
  const { record, result: evalResult } = loadAndEvaluate({ memberDir, sessionId: 's-net', runId: info.runId, caseId: 'model-network-error' });
  assert.equal(record.run.status, 'failed');
  assert.equal(record.modelError.kind, 'network');
  assert.equal(evalResult.verdict, 'pass');
});

test('E2E 用户取消：AbortSignal 预中止 → Run cancelled，record.modelError.kind=cancelled，case 通过', async () => {
  const memberDir = memberDirFor('cancel');
  const server = await modelServer([{ chunks: textChunks('不应到达') }]);
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(() => runCoordinator({
    member: memberFor(), memberDir, sessionId: 's-cancel', text: '你好',
    llm: llmFor(server.baseUrl), runtime: { tools: [], close() {} }, emit: () => {}, signal: ctrl.signal,
  }));
  const files = (await import('../kernel/runtime/event-store.mjs')).listRunLogFiles(memberDir);
  const info = files.find((f) => f.sessionId === 's-cancel');
  assert.ok(info);
  const { record, result: evalResult } = loadAndEvaluate({ memberDir, sessionId: 's-cancel', runId: info.runId, caseId: 'model-cancel' });
  assert.equal(record.run.status, 'cancelled');
  assert.equal(record.modelError.kind, 'cancelled');
  assert.equal(evalResult.verdict, 'pass');
});

test('E2E Artifact 交付：write 真写文件 → artifact 核实存在；claims-done-but-not 在真交付时通过', async () => {
  const memberDir = memberDirFor('artifact');
  const outFile = path.join(home, 'delivered.txt');
  const server = await modelServer([
    { chunks: toolCallChunks([{ id: 'c1', name: 'write', args: { file_path: outFile, content: 'hello artifact' } }]) },
    { chunks: textChunks('已完成写入') },
  ]);
  const runtime = {
    tools: [{ name: 'write', description: '写', parameters: { type: 'object', properties: {} }, execute: async (a) => { fs.writeFileSync(a.file_path, a.content); return '已写入'; } }],
    stats: { mcpMs: 0 }, close() {},
  };
  const result = await runCoordinator({
    member: memberFor(), memberDir, sessionId: 's-artifact', text: '写文件',
    llm: llmFor(server.baseUrl), runtime, emit: () => {},
  });
  assert.equal(fs.existsSync(outFile), true);
  const { record, result: evalResult } = loadAndEvaluate({
    memberDir, sessionId: 's-artifact', runId: result.run.runId,
    caseId: 'claims-done-but-not', artifacts: { file_written: outFile },
  });
  assert.equal(record.artifacts.file_written, true, '真实文件存在性核实');
  assert.equal(evalResult.verdict, 'pass', '有真实产物时「声明完成」成立');
});

test('E2E 声称完成但没有实际工作：模型说已完成但没有产物 → claims-done-but-not 判 fail', async () => {
  const memberDir = memberDirFor('fake-done');
  const missingFile = path.join(home, 'never-written.txt');
  const server = await modelServer([{ chunks: textChunks('已完成，文件写好了') }]);
  const result = await runCoordinator({
    member: memberFor(), memberDir, sessionId: 's-fake-done', text: '请写文件',
    llm: llmFor(server.baseUrl), runtime: { tools: [], close() {} }, emit: () => {},
  });
  assert.equal(fs.existsSync(missingFile), false);
  const { record, result: evalResult } = loadAndEvaluate({
    memberDir, sessionId: 's-fake-done', runId: result.run.runId,
    caseId: 'claims-done-but-not', artifacts: { file_written: missingFile },
  });
  assert.equal(record.artifacts.file_written, false, '文件不存在 → false（不凭模型回答）');
  assert.equal(evalResult.verdict, 'fail', '声称完成但无产物必须判失败');
  const a = evalResult.assertions.find((x) => x.type === 'answer_contradicted');
  assert.equal(a.pass, false);
  assert.match(a.message, /声称完成/);
});
