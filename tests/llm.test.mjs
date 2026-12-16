// 模型客户端：SSE 断流尾帧与「网关忽略 stream 直接回 JSON」两种情况的回归测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { streamChat } from '../kernel/llm.mjs';

async function withServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await run(`http://127.0.0.1:${port}/v1`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function collect(options) {
  const events = [];
  for await (const event of streamChat(options)) events.push(event);
  return events;
}

test('SSE：最后一帧没有换行也不丢', async () => {
  await withServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"尾帧"}}]}');
    });
  }, async (baseUrl) => {
    const events = await collect({ baseUrl, model: 'x', messages: [{ role: 'user', content: 'hi' }] });
    assert.deepEqual(events, [{ type: 'text', text: '尾帧' }]);
  });
});

test('非流式 JSON：网关忽略 stream 时也能读出正文与工具调用', async () => {
  await withServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: '整段回答',
            tool_calls: [{ id: 'c1', function: { name: 'read', arguments: '{"file_path":"C:/a.txt"}' } }],
          },
        }],
        usage: { total_tokens: 12 },
      }));
    });
  }, async (baseUrl) => {
    const events = await collect({ baseUrl, model: 'x', messages: [{ role: 'user', content: 'hi' }] });
    assert.ok(events.some((event) => event.type === 'usage' && event.usage.total_tokens === 12));
    assert.ok(events.some((event) => event.type === 'text' && event.text === '整段回答'));
    assert.ok(events.some((event) => event.type === 'tool_call' && event.name === 'read' && event.args.includes('a.txt')));
  });
});

test('超时是「多久没数据」而不是「整轮到多久」：持续出字不被砍', async () => {
  await withServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // 每 150ms 一帧，共 5 帧（750ms），超时给 400ms：整轮早过超时，但单帧间隔远小于超时（留机器负载抖动余量）。
      let index = 0;
      const tick = setInterval(() => {
        index += 1;
        res.write(`data: {"choices":[{"delta":{"content":"字${index}"}}]}\n\n`);
        if (index === 5) { clearInterval(tick); res.end('data: [DONE]\n\n'); }
      }, 150);
    });
  }, async (baseUrl) => {
    const events = await collect({ baseUrl, model: 'x', messages: [{ role: 'user', content: 'hi' }], timeoutMs: 400 });
    assert.equal(events.filter((event) => event.type === 'text').length, 5);
  });
});

test('模型卡住不吐字：报 LLM_TIMEOUT，不伪装成用户停止', async () => {
  await withServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // 只发一帧就吊住，不再结束
      res.write('data: {"choices":[{"delta":{"content":"开头"}}]}\n\n');
    });
  }, async (baseUrl) => {
    const events = [];
    let error = null;
    try {
      for await (const event of streamChat({ baseUrl, model: 'x', messages: [{ role: 'user', content: 'hi' }], timeoutMs: 120 })) events.push(event);
    } catch (cause) { error = cause; }
    assert.equal(error?.name, 'Error');
    assert.match(String(error?.message), /^LLM_TIMEOUT:/);
    assert.equal(error?.name === 'AbortError', false);
  });
});
