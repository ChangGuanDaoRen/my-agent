// P1-5 回归：真正的工具生命周期——模型还在吐参数时就发 tool_pending（前端立刻出现「准备参数」行），
// 多工具并行时事件按 callId 正确归属；thinking_summary 作为可读摘要单独透传。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function tempHome() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-life-'));
  dirs.push(dir);
  return dir;
}

async function mockServer(replyOne) {
  const requests = [];
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const reply = index === 0 ? replyOne : [{ choices: [{ delta: { content: '好了' } }] }];
    index += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

const llmFor = (baseUrl) => ({
  baseUrl, apiKey: 'test-only', model: 'gpt-4o-mini', maxTokens: 2048, temperature: 0,
  contextWindow: 128000, timeoutMs: 5000, maxSteps: 6, input: ['text'],
});

test('工具生命周期：流式参数阶段先发 tool_pending，多工具按 callId 归属，结果配对', async () => {
  const home = await tempHome();
  process.env.MY_AGENT_HOME = home;
  const memberDir = path.join(home, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const server = await mockServer([
    // 模型先吐一个 thinking_summary 与 reasoning_content
    { choices: [{ delta: { reasoning_summary: '我要同时读两个文件', reasoning_content: '先看 a 再看 b' } }] },
    // 两个工具调用的参数是交错着流出来的：
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"i":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'read', arguments: '{"i":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '0}' } }, { index: 1, function: { arguments: '1}' } }] } }] },
  ]);
  const events = [];
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const runtime = {
      tools: ['read'].map((name) => ({
        name,
        description: name,
        parameters: { type: 'object', properties: {} },
        execute: async (args) => `${name}-${args.i}`,
      })),
      stats: { mcpMs: 0 },
      close() {},
    };
    const out = await runTurn({
      member: { id: 'm', name: 't' }, memberDir, sessionId: 's-life', text: '读两个',
      emit: (event) => events.push({ ...event }), llm: llmFor(server.baseUrl), runtime,
    });
    assert.equal(out, '好了');
    // 1) tool_pending 在 tool_call 之前、且在模型流结束前就已发出（事件序列里的先后）
    const pendingIdx = events.findIndex((e) => e.type === 'tool_pending');
    const callIdx = events.findIndex((e) => e.type === 'tool_call');
    assert.ok(pendingIdx >= 0, '必须有 tool_pending 事件');
    assert.ok(callIdx > pendingIdx, 'tool_pending 必须先于 tool_call');
    const pendings = events.filter((e) => e.type === 'tool_pending');
    assert.deepEqual(pendings.slice(0, 2).map((e) => e.callId).sort(), ['call_a', 'call_b'], '每个工具各自一条 tool_pending，callId 不串');
    assert.equal(pendings[0].tool, 'read');
    // 2) 参数完整后才有 tool_call，且带完整 input
    const calls = events.filter((e) => e.type === 'tool_call');
    assert.deepEqual(calls.map((e) => e.callId), ['call_a', 'call_b'], 'tool_call 按模型给的顺序');
    assert.deepEqual(calls.map((e) => e.input), [{ i: 0 }, { i: 1 }]);
    // 3) 结果按 callId 配对
    const results = events.filter((e) => e.type === 'tool_result');
    assert.deepEqual(results.map((e) => e.callId), ['call_a', 'call_b']);
    for (const result of results) {
      const call = calls.find((e) => e.callId === result.callId);
      assert.ok(call, '结果必须能按 callId 找到对应调用');
    }
    assert.deepEqual(results.map((e) => e.result), ['read-0', 'read-1']);
    // 4) thinking_summary 单独透传（不混进 thinking）
    const summary = events.filter((e) => e.type === 'thinking_summary');
    assert.ok(summary.length > 0, '模型给出 reasoning_summary 时应发 thinking_summary');
    assert.match(summary.map((e) => e.text).join(''), /同时读两个文件/);
    const thinking = events.filter((e) => e.type === 'thinking');
    assert.match(thinking.map((e) => e.text).join(''), /先看 a 再看 b/);
  } finally {
    await server.close();
  }
});

test('工具生命周期：id 后到时 tool_pending 与 tool_call 的 callId 保持一致', async () => {
  const home = await tempHome();
  process.env.MY_AGENT_HOME = home;
  const memberDir = path.join(home, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const server = await mockServer([
    // 第一帧只有 name，没有 id：内核应先用占位 id 发 tool_pending，之后结果与调用都用同一个 id
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'read', arguments: '{"i":5}' } }] } }] },
  ]);
  const events = [];
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const runtime = {
      tools: [{ name: 'read', description: 'r', parameters: { type: 'object', properties: {} }, execute: async (args) => `got-${args.i}` }],
      stats: { mcpMs: 0 }, close() {},
    };
    await runTurn({ member: { id: 'm', name: 't' }, memberDir, sessionId: 's-life2', text: '读', emit: (e) => events.push({ ...e }), llm: llmFor(server.baseUrl), runtime });
    const pending = events.find((e) => e.type === 'tool_pending');
    const call = events.find((e) => e.type === 'tool_call');
    const result = events.find((e) => e.type === 'tool_result');
    assert.ok(pending && call && result);
    assert.equal(pending.callId, call.callId, 'tool_pending 与 tool_call 的 callId 必须一致');
    assert.equal(call.callId, result.callId);
  } finally {
    await server.close();
  }
});
