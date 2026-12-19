// Stage 2：工具输出先脱敏再按类别治理（>8000 字符走治理 + 原文落盘可恢复；小结果原样；凭据形态脱敏）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fss from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dirs = [];
after(async () => { for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });

async function tempDir(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function mockModelServer(firstReply) {
  const requests = [];
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const reply = index === 0 ? firstReply : [{ choices: [{ delta: { content: '好了' } }] }];
    index += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

const callReply = (name) => [{ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${name}`, type: 'function', function: { name, arguments: '{}' } }] } }] }];

async function runTool(toolName, execute) {
  const home = await tempDir('myagent-gov-');
  process.env.MY_AGENT_HOME = home;
  const memberDir = path.join(home, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const server = await mockModelServer(callReply(toolName));
  const events = [];
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const runtime = { tools: [{ name: toolName, description: 't', parameters: { type: 'object', properties: {} }, execute }], stats: { mcpMs: 0 }, close() {} };
    const llm = { baseUrl: server.baseUrl, apiKey: 'test-only', model: 'm', maxTokens: 2048, temperature: 0, contextWindow: 128000, timeoutMs: 5000, maxSteps: 6, input: ['text'] };
    await runTurn({ member: { id: 'm', name: 't' }, memberDir, sessionId: `s-${toolName}`, text: '跑一下', emit: (event) => events.push({ ...event }), llm, runtime });
    return { server, events };
  } finally { await server.close(); }
}

test('大输出：按类别保留摘录 + 原文落盘可恢复（文件真实存在），事件带 fullResultFile', async () => {
  const big = Array.from({ length: 400 }, (_, i) => `第 ${i} 行 内容${'材料'.repeat(20)}`).join('\n');
  assert.ok(big.length > 8000);
  const { server, events } = await runTool('bigread', async () => big);
  const toolMessage = server.requests[1].messages.find((message) => message.role === 'tool' && message.tool_call_id === 'call_bigread');
  assert.ok(toolMessage.content.length < big.length, '大输出要被治理成摘录');
  assert.match(toolMessage.content, /已存盘/);
  const match = /已存盘：(.+?\.txt)/.exec(toolMessage.content);
  assert.ok(match, '摘要里要给出存盘路径');
  assert.equal(fss.readFileSync(match[1], 'utf8'), big, '存盘文件必须和原文一致（可恢复）');
  const event = events.find((item) => item.type === 'tool_result');
  assert.equal(event.fullResultFile, match[1]);
  assert.ok(event.result.length <= 4200, '界面事件里的结果要截短');
});

test('小输出不走治理：原样进模型消息', async () => {
  const small = '小结果：一切正常';
  const { server } = await runTool('smallread', async () => small);
  const toolMessage = server.requests[1].messages.find((message) => message.role === 'tool' && message.tool_call_id === 'call_smallread');
  assert.equal(toolMessage.content, small);
});

test('工具输出里的凭据形态必须脱敏（不只脱敏输入参数）', async () => {
  const secret = '返回里带了 sk-abcdefgh12345678 和 api_key=topsecretvalue 两段';
  const { server, events } = await runTool('secretread', async () => secret);
  const toolMessage = server.requests[1].messages.find((message) => message.role === 'tool' && message.tool_call_id === 'call_secretread');
  assert.equal(toolMessage.content.includes('sk-abcdefgh12345678'), false, '模型历史里不能有原始 key');
  assert.equal(toolMessage.content.includes('topsecretvalue'), false);
  assert.match(toolMessage.content, /\[redacted\]/);
  const event = events.find((item) => item.type === 'tool_result');
  assert.equal(JSON.stringify(event).includes('sk-abcdefgh12345678'), false, '事件里不能有原始 key');
});
