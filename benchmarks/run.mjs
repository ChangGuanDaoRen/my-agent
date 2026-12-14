#!/usr/bin/env node
// 离线场景基准：假模型 + 假工具，跑内核真实循环，记录完成率、耗时、模型调用、工具调用、token。
// 不联网、不打真实 API；真实模型评测见 benchmarks/manual.md。
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendQueue, queueFileOf } from '../kernel/queue.mjs';
import { writeHandoff } from '../kernel/handoff.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);

const textChunk = (text, usage) => [
  { choices: [{ delta: { content: text } }] },
  ...(usage ? [{ choices: [{ delta: {} }], usage }] : []),
];
const toolChunk = (calls, usage) => [{
  choices: [{
    delta: {
      tool_calls: calls.map((call, index) => ({
        index, id: call.id ?? `call_${index}`, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
      })),
    },
  }],
  ...(usage ? [{ choices: [{ delta: {} }], usage }] : []),
}];

async function fakeModel(script) {
  const requests = [];
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const reply = script[Math.min(index, script.length - 1)];
    index += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const llmFor = (baseUrl) => ({
  baseUrl, apiKey: 'benchmark', model: 'fake-model', maxTokens: 4096, temperature: 0,
  contextWindow: 128000, timeoutMs: 5000, maxSteps: 8, input: ['text'],
});

function tools() {
  const calls = [];
  const make = (name, delay = 0, fail = false) => ({
    name, description: name, parameters: { type: 'object', properties: {} },
    execute: async () => { calls.push(name); if (delay) await sleep(delay); if (fail) throw new Error('TOOL_FAILED:模拟失败'); return `${name}-ok`; },
  });
  return { calls, list: [make('read', 20), make('write', 10), make('read_fail', 5, true)] };
}

const scenarios = [
  {
    id: 'answer', title: '单轮回答', async run({ model, runTurn, ctx }) {
      model.set([textChunk('结论先行。', { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 })]);
      return { text: await runTurn({ ...ctx, text: '给个结论' }) };
    },
  },
  {
    id: 'tool', title: '工具调用后回答', async run({ model, runTurn, ctx }) {
      model.set([toolChunk([{ name: 'read', args: { i: 1 } }], { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }), textChunk('读完。', { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135 })]);
      return { text: await runTurn({ ...ctx, text: '读一下' }) };
    },
  },
  {
    id: 'parallel', title: '两条只读并行', async run({ model, runTurn, ctx }) {
      model.set([toolChunk([{ name: 'read', args: { i: 1 } }, { name: 'read', args: { i: 2 } }]), textChunk('并行读完。')]);
      return { text: await runTurn({ ...ctx, text: '并行读两个' }) };
    },
  },
  {
    id: 'steer', title: '运行中追加指令', async run({ model, tools: t, memberDir, sessionId, runTurn, ctx }) {
      model.set([toolChunk([{ name: 'read', args: { i: 1 } }]), textChunk('按新方向。')]);
      const original = t.list[0];
      t.list[0] = { ...original, execute: async () => { await appendQueue(queueFileOf(memberDir, sessionId), { kind: 'steer', text: '换方向' }); return 'ok'; } };
      return { text: await runTurn({ ...ctx, text: '开始干活' }) };
    },
  },
  {
    id: 'followup', title: '后续任务队列', async run({ model, memberDir, sessionId, runTurn, ctx }) {
      model.set([textChunk('第一份。'), textChunk('第二份。')]);
      await appendQueue(queueFileOf(memberDir, sessionId), { kind: 'followup', text: '再做一份' });
      return { text: await runTurn({ ...ctx, text: '写一份' }) };
    },
  },
  {
    id: 'handoff', title: '交接记录更新', async run({ model, memberDir, sessionId, runTurn, ctx }) {
      await writeHandoff(memberDir, sessionId, { goal: '基准目标' });
      model.set([toolChunk([{ name: 'handoff_update', args: { facts: [{ text: '已核实', verified: true }] } }]), textChunk('记下了。')]);
      return { text: await runTurn({ ...ctx, text: '继续' }) };
    },
  },
  {
    id: 'tool_error', title: '工具失败后继续', async run({ model, runTurn, ctx }) {
      model.set([toolChunk([{ name: 'read_fail', args: {} }]), textChunk('工具失败，已换做法。')]);
      return { text: await runTurn({ ...ctx, text: '试试读' }) };
    },
  },
  {
    id: 'multi_turn', title: '多轮会话', async run({ model, runTurn, ctx }) {
      model.set([textChunk('第一轮。'), textChunk('第二轮。')]);
      await runTurn({ ...ctx, text: '第一问' });
      return { text: await runTurn({ ...ctx, text: '第二问' }) };
    },
  },
];

async function runScenarioFixed(scenario) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-bench-'));
  process.env.MY_AGENT_HOME = home;
  const memberDir = path.join(home, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const sessionId = `s-${scenario.id}`;
  const script = [];
  const server = await fakeModel(script);
  const t = tools();
  const started = Date.now();
  let text = '';
  let error = '';
  let usage = 0;
  let toolCalls = 0;
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const ctx = { member: { id: 'm-bench', name: '基准' }, memberDir, sessionId, emit: (event) => {
      if (event.type === 'tool_result') toolCalls += 1;
      if (event.type === 'final') usage += Number(event.turnUsage?.total_tokens ?? 0) || 0;
    }, llm: llmFor(server.baseUrl), runtime: { tools: t.list, stats: { mcpMs: 0 }, close() {} } };
    const model = { set: (chunks) => { script.length = 0; script.push(...chunks); } };
    const result = await scenario.run({ model, tools: t, memberDir, sessionId, runTurn, ctx });
    text = result.text;
  } catch (cause) {
    error = String(cause?.message ?? cause);
  } finally {
    await server.close();
    await fs.rm(home, { recursive: true, force: true }).catch(() => {});
  }
  return { id: scenario.id, title: scenario.title, ok: error === '', error, ms: Date.now() - started, requests: server.requests.length, tools: toolCalls, tokens: usage, text };
}

const results = [];
for (const scenario of scenarios) results.push(await runScenarioFixed(scenario));

const passed = results.filter((item) => item.ok).length;
console.log(`离线基准：${passed}/${results.length} 通过`);
console.log('场景'.padEnd(16), '结果'.padEnd(6), '耗时'.padEnd(8), '模型请求'.padEnd(8), '工具', 'token');
for (const item of results) {
  console.log(String(item.id).padEnd(16), (item.ok ? '通过' : '失败').padEnd(6), `${item.ms}ms`.padEnd(8), String(item.requests).padEnd(8), String(item.tools).padEnd(4), item.tokens);
  if (!item.ok) console.log('  错误：', item.error);
}
const out = path.join(HERE, 'last-run.json');
const payload = JSON.stringify({ at: new Date().toISOString(), results }, null, 2);
await fs.writeFile(out, payload, 'utf8');
console.log(`明细：${out}`);
if (process.argv.includes('--save')) {
  // 存基线：改代码之前跑一次，之后用 compare.mjs 看差异
  await fs.writeFile(path.join(HERE, 'baseline.json'), payload, 'utf8');
  console.log('已存基线：benchmarks/baseline.json');
}
if (passed !== results.length) process.exitCode = 1;
