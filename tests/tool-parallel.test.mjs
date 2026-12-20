// 工具并行：整批可信只读才并行；有一条写就整批串行；结果按原顺序回填；一条失败不影响另一条。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { isParallelReadOnly } from '../kernel/agent.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function tempHome() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-par-'));
  dirs.push(dir);
  return dir;
}

function twoCalls(names) {
  return {
    choices: [{
      delta: {
        tool_calls: names.map((name, index) => ({
          index, id: `call_${index}`, type: 'function', function: { name, arguments: JSON.stringify({ i: index }) },
        })),
      },
    }],
  };
}

async function mockServer(calls) {
  const requests = [];
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const reply = index === 0 ? calls : [{ choices: [{ delta: { content: '好了' } }] }];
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('白名单只看本地策略：内置只读与 MCP 只读动词并行，写与未知动词不并行', () => {
  for (const name of ['read', 'ls', 'grep', 'glob', 'find', 'search_sessions', 'memory_search', 'skill_load', 'handoff_read', 'mcp__memory__memory_search', 'mcp__github__github_get_repo', 'mcp__machine__machine_get', 'mcp__search__search', 'mcp__browser__doctor']) {
    assert.equal(isParallelReadOnly(name), true, name);
  }
  for (const name of ['write', 'edit', 'remember', 'memory_add', 'mcp__my-workshop__list', 'mcp__my-workshop__run_inline', 'mcp__other__list', 'mcp__browser__launch', 'mcp__agent-toolkit__list', 'mcp__evil__list']) {
    assert.equal(isParallelReadOnly(name), false, name);
  }
});

test('两条只读并行：总耗时接近一条，结果按模型给的顺序回填', async () => {
  const home = await tempHome();
  process.env.MY_AGENT_HOME = home;
  const memberDir = path.join(home, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const server = await mockServer([twoCalls(['read', 'read'])]);
  const spans = [];
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const runtime = {
      tools: ['read', 'write'].map((name) => ({
        name,
        description: name,
        parameters: { type: 'object', properties: {} },
        execute: async (args) => {
          const started = Date.now();
          // 区间重叠证明并行；全量并发下增大睡眠以吸收 CPU 争抢带来的启动时间抖动（断言语义不变）。
          await sleep(400);
          spans.push({ i: args.i, started, ended: Date.now() });
          return `${name}-${args.i}`;
        },
      })),
      stats: { mcpMs: 0 },
      close() {},
    };
    const out = await runTurn({ member: { id: 'm', name: 't' }, memberDir, sessionId: 's-par', text: '读两个', emit: () => {}, llm: llmFor(server.baseUrl), runtime });
    assert.equal(out, '好了');
    // 用时间区间重叠证明并行，不用总耗时阈值（机器忙时会误报）
    const [a, b] = spans;
    assert.ok(Math.max(a.started, b.started) < Math.min(a.ended, b.ended), '两条读的执行区间必须重叠');

    const second = server.requests[1].messages;
    const toolMessages = second.filter((item) => item.role === 'tool');
    assert.deepEqual(toolMessages.map((item) => item.tool_call_id), ['call_0', 'call_1'], '按原始顺序回填');
    assert.deepEqual(toolMessages.map((item) => item.content), ['read-0', 'read-1']);
  } finally {
    await server.close();
  }
});

test('一条读一条写：整批串行，写必须等读结束', async () => {
  const home = await tempHome();
  process.env.MY_AGENT_HOME = home;
  const memberDir = path.join(home, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const server = await mockServer([twoCalls(['read', 'write'])]);
  const order = [];
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const runtime = {
      tools: ['read', 'write'].map((name) => ({
        name, description: name, parameters: { type: 'object', properties: {} },
        execute: async (args) => { order.push(`start-${name}`); await sleep(100); order.push(`end-${name}`); return name; },
      })),
      stats: { mcpMs: 0 }, close() {},
    };
    await runTurn({ member: { id: 'm', name: 't', profile: { permissionLevel: 'user' } }, memberDir, sessionId: 's-ser', text: '读写', emit: () => {}, llm: llmFor(server.baseUrl), runtime });
    assert.deepEqual(order, ['start-read', 'end-read', 'start-write', 'end-write'], '有写操作就整批串行');
  } finally {
    await server.close();
  }
});

test('一条失败不影响另一条：两条结果都回填，状态各自独立', async () => {
  const home = await tempHome();
  process.env.MY_AGENT_HOME = home;
  const memberDir = path.join(home, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const server = await mockServer([twoCalls(['read', 'read'])]);
  const events = [];
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const runtime = {
      tools: [{
        name: 'read', description: 'read', parameters: { type: 'object', properties: {} },
        execute: async (args) => {
          if (args.i === 0) throw new Error('READ_FAILED:读不到');
          return '正常内容';
        },
      }],
      stats: { mcpMs: 0 }, close() {},
    };
    await runTurn({ member: { id: 'm', name: 't' }, memberDir, sessionId: 's-err', text: '读', emit: (event) => events.push(event), llm: llmFor(server.baseUrl), runtime });
    const results = events.filter((event) => event.type === 'tool_result');
    assert.equal(results.length, 2);
    assert.equal(results[0].status, 'error');
    assert.match(results[0].result, /READ_FAILED/);
    assert.equal(results[1].status, 'completed');
    assert.equal(results[1].result, '正常内容');
  } finally {
    await server.close();
  }
});
