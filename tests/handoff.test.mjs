// 长任务交接：合并规则、每轮注入系统提示词、工具更新后下一轮能接上。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mergeHandoff, readHandoff, writeHandoff, handoffFileOf, renderHandoff, emptyHandoff } from '../kernel/handoff.mjs';
import { createHandoffTools } from '../kernel/handoff-tool.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function tempHome() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-handoff-'));
  dirs.push(dir);
  return dir;
}

async function mockServer(script) {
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

const text = (value) => [{ choices: [{ delta: { content: value } }] }];
const call = (name, args) => [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_h', type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }];

const llmFor = (baseUrl) => ({
  baseUrl, apiKey: 'test-only', model: 'gpt-4o-mini', maxTokens: 2048, temperature: 0,
  contextWindow: 128000, timeoutMs: 5000, maxSteps: 6, input: ['text'],
});

test('合并：默认追加去重，replace 才替换；事实先推断后核实会升级', () => {
  const first = mergeHandoff(emptyHandoff(), {
    goal: '写完报告',
    facts: [{ text: '样本量 32', verified: false }],
    done: ['提纲'],
    next: ['补数据'],
  });
  const second = mergeHandoff(first, {
    facts: [{ text: '样本量 32', verified: true, source: 'run-1' }],
    done: ['提纲', '初稿'],
    next: ['补数据', '校对'],
  });
  assert.equal(second.facts.length, 1, '同一条事实不重复');
  assert.equal(second.facts[0].verified, true);
  assert.equal(second.facts[0].source, 'run-1');
  assert.deepEqual(second.done, ['提纲', '初稿']);
  assert.deepEqual(second.next, ['补数据', '校对']);
  const replaced = mergeHandoff(second, { done: ['定稿'], replace: true });
  assert.deepEqual(replaced.done, ['定稿']);
  assert.equal(replaced.goal, '写完报告', 'replace 只替换给了的字段');
  const rendered = renderHandoff(second);
  assert.match(rendered, /目标：写完报告/);
  assert.match(renderHandoff(first), /未核实/, '推断要标出来');
  assert.doesNotMatch(rendered, /未核实/, '核实过就不标');
});

test('读写：原子落盘、坏文件当没有', async () => {
  const home = await tempHome();
  const memberDir = path.join(home, 'member');
  const file = handoffFileOf(memberDir, 's-1');
  assert.equal(await readHandoff(memberDir, 's-1'), null);
  await writeHandoff(memberDir, 's-1', { goal: '甲', facts: [{ text: '乙', verified: true }] });
  const back = await readHandoff(memberDir, 's-1');
  assert.equal(back.goal, '甲');
  assert.ok(back.updatedAt);
  await fs.writeFile(file, 'not json', 'utf8');
  assert.equal(await readHandoff(memberDir, 's-1'), null);
});

test('交接工具是 MCP 工具：execute 需要内核注入的 session_id，写完能读回', async () => {
  const home = await tempHome();
  const memberDir = path.join(home, 'member');
  const [update, read] = createHandoffTools(memberDir);
  assert.equal(update.name, 'handoff_update');
  await update.execute({ session_id: 's-tool', goal: '工具测试', facts: [{ text: '甲', verified: true }] });
  const back = JSON.parse(await read.execute({ session_id: 's-tool' }));
  assert.equal(back.goal, '工具测试');
  assert.equal(back.facts[0].verified, true);
  await assert.rejects(() => update.execute({ goal: '没有会话' }), /HANDOFF_NO_CONTEXT/);
});

test('内核：交接进系统提示词；模型调 MCP 的 handoff_update 后下一轮能读到更新', async () => {
  const home = await tempHome();
  process.env.MY_AGENT_HOME = home;
  const memberDir = path.join(home, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  await writeHandoff(memberDir, 's-h', { goal: '把第三节改完', acceptance: ['字数不超过 800'] });
  const server = await mockServer([
    call('mcp__my-agent-base__handoff_update', { facts: [{ text: '第三节已有 640 字', verified: true, source: 'read 第 12 行' }], next: ['压缩到 800 以内'] }),
    text('已记下，继续。'),
    text('第二轮。'),
  ]);
  const events = [];
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const runtime = {
      tools: createHandoffTools(memberDir).map((tool) => ({ ...tool, name: `mcp__my-agent-base__${tool.name}` })),
      stats: { mcpMs: 0 }, close() {},
    };
    const out = await runTurn({ member: { id: 'm', name: 't' }, memberDir, sessionId: 's-h', text: '继续', emit: (event) => events.push(event), llm: llmFor(server.baseUrl), runtime });
    assert.equal(out, '已记下，继续。');
    const firstSystem = server.requests[0].messages.find((item) => item.role === 'system').content;
    assert.match(firstSystem, /## 任务交接/);
    assert.match(firstSystem, /把第三节改完/);
    assert.match(firstSystem, /字数不超过 800/);

    const saved = await readHandoff(memberDir, 's-h');
    assert.equal(saved.facts[0].verified, true);
    assert.deepEqual(saved.next, ['压缩到 800 以内']);
    assert.ok(events.some((event) => event.type === 'handoff_updated'));

    await runTurn({ member: { id: 'm', name: 't' }, memberDir, sessionId: 's-h', text: '再来', emit: () => {}, llm: llmFor(server.baseUrl), runtime });
    const secondSystem = server.requests[2].messages.find((item) => item.role === 'system').content;
    assert.match(secondSystem, /第三节已有 640 字/);
    assert.match(secondSystem, /压缩到 800 以内/);
  } finally {
    await server.close();
  }
});
