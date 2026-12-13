// 运行中指令与后续任务：steer 在工具结束后、下一次模型请求前注入；followup 在这一轮正文交回后自动开新一轮。
// 不打真实网络：本地假端点把每次请求的 messages 记下来。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { appendQueue, queueFileOf, readQueue } from '../kernel/queue.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function tempHome() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-steer-'));
  dirs.push(dir);
  return dir;
}

async function mockServer(script) {
  const requests = [];
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(body);
    const reply = script[Math.min(index, script.length - 1)];
    index += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply.chunks) {
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const textChunks = (text) => [{ choices: [{ delta: { content: text } }] }];
const toolChunks = (name) => [{
  choices: [{
    delta: {
      tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name, arguments: '{}' } }],
    },
  }],
}];

const llmFor = (baseUrl) => ({
  baseUrl, apiKey: 'test-only', model: 'gpt-4o-mini', maxTokens: 2048, temperature: 0,
  contextWindow: 128000, timeoutMs: 5000, maxSteps: 6, input: ['text'],
});

test('steer：工具执行期间排的指令，在下一次模型请求前注入，取走即清空', async () => {
  const home = await tempHome();
  process.env.MY_AGENT_HOME = home;
  const memberDir = path.join(home, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const sessionId = 's-steer';
  const server = await mockServer([
    { chunks: toolChunks('fake_work') },
    { chunks: textChunks('好，按新方向来。') },
  ]);
  const events = [];
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const runtime = {
      tools: [{
        name: 'fake_work',
        description: '测试用：执行期间用户追加了一条指令',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          await appendQueue(queueFileOf(memberDir, sessionId), { kind: 'steer', text: '换个方向，先给结论' });
          return 'done';
        },
      }],
      stats: { mcpMs: 0 },
      close() {},
    };
    const out = await runTurn({
      member: { id: 'm-test', name: '测试' },
      memberDir,
      sessionId,
      text: '开始干活',
      emit: (event) => events.push(event),
      llm: llmFor(server.baseUrl),
      runtime,
    });
    assert.equal(out, '好，按新方向来。');
    assert.equal(server.requests.length, 2, '要两轮：工具一次、注入后一次');
    const second = server.requests[1].messages;
    const steerMessage = second.find((item) => item.role === 'user' && String(item.content).includes('换个方向'));
    assert.ok(steerMessage, '第二次请求要带上追加的指令');
    assert.match(String(steerMessage.content), /运行中追加的指令/);
    // 注入必须发生在工具结果之后：最后一条 tool 消息要排在 steer 之前
    const steeringIndex = second.indexOf(steerMessage);
    const lastToolIndex = second.map((item) => item.role).lastIndexOf('tool');
    assert.ok(lastToolIndex >= 0 && lastToolIndex < steeringIndex, 'tool 结果先回填，指令后注入');
    assert.equal((await readQueue(queueFileOf(memberDir, sessionId))).length, 0, '取走即清空');
    assert.ok(events.some((event) => event.type === 'steer_applied' && event.count === 1));
  } finally {
    await server.close();
  }
});

test('followup：这一轮交回正文后按顺序把队列里的任务都执行掉', async () => {
  const home = await tempHome();
  process.env.MY_AGENT_HOME = home;
  const memberDir = path.join(home, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const sessionId = 's-follow';
  const queueFile = queueFileOf(memberDir, sessionId);
  await appendQueue(queueFile, { kind: 'followup', text: '再做一份短的' });
  await appendQueue(queueFile, { kind: 'followup', text: '然后再校对一遍' });
  const server = await mockServer([
    { chunks: textChunks('第一份好了。') },
    { chunks: textChunks('第二份好了。') },
  ]);
  const events = [];
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const runtime = { tools: [], stats: { mcpMs: 0 }, close() {} };
    const out = await runTurn({
      member: { id: 'm-test', name: '测试' },
      memberDir,
      sessionId,
      text: '写一份',
      emit: (event) => events.push(event),
      llm: llmFor(server.baseUrl),
      runtime,
    });
    assert.equal(out, '第二份好了。');
    assert.equal(server.requests.length, 3, '两条后续任务各开一轮');
    const second = server.requests[1].messages;
    assert.ok(second.some((item) => item.role === 'user' && item.content === '再做一份短的'));
    const third = server.requests[2].messages;
    assert.ok(third.some((item) => item.role === 'user' && item.content === '然后再校对一遍'));
    assert.equal((await readQueue(queueFile)).length, 0, '队列跑空');
    assert.equal(events.filter((event) => event.type === 'followup_started').length, 2);
  } finally {
    await server.close();
  }
});

test('队列本身：同文本 5 秒内不重复、按类型取走、坏 JSON 当空、空队列删文件', async () => {
  const home = await tempHome();
  const file = path.join(home, 'sessions', 's-q.queue.json');
  const a = await appendQueue(file, { kind: 'steer', text: ' 继续 ' });
  const b = await appendQueue(file, { kind: 'steer', text: '继续' });
  assert.equal(a.added, true);
  assert.equal(b.added, false, '连点两次只排一条');
  await appendQueue(file, { kind: 'followup', text: '下一轮' });
  assert.equal((await readQueue(file)).length, 2);

  await fs.writeFile(file, 'not json', 'utf8');
  assert.deepEqual(await readQueue(file), [], '半截文件当空队列，不炸');

  await fs.writeFile(file, JSON.stringify([{ kind: 'steer', text: '甲', at: new Date().toISOString() }, { kind: 'followup', text: '乙', at: new Date().toISOString() }]), 'utf8');
  const taken = await readQueue(file);
  assert.equal(taken.length, 2);
  const { takeQueue } = await import('../kernel/queue.mjs');
  assert.equal((await takeQueue(file, 'steer')).length, 1);
  assert.equal((await takeQueue(file, 'followup')).length, 1);
  const exists = await fs.stat(file).then(() => true).catch(() => false);
  assert.equal(exists, false, '空了就把文件删掉');
});
