// Phase 6.1：Compressor 经 Model Client 生成摘要，保留 usage/取消/失败语义。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { summarizeMessages } from '../kernel/context/compressor.mjs';

const servers = [];
after(async () => { for (const s of servers) await new Promise((r) => s.close(r)); });

async function mockModel(script) {
  const requests = [];
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const reply = script[Math.min(index++, script.length - 1)];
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
  servers.push(server);
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests };
}

const llmFor = (baseUrl) => ({ baseUrl, apiKey: 'test-key', model: 'fake', gatewayProvider: 'workbuddy', reasoningEffort: 'high', temperature: 0, timeoutMs: 3000 });

test('Compressor 经 Model Client：摘要拼接、usage 记账、provider 原样发出', async () => {
  const { baseUrl, requests } = await mockModel([{ chunks: [
    { choices: [{ delta: { content: '摘要' } }] },
    { choices: [{ delta: { content: '一' } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ] }]);
  const usageEvents = [];
  const result = await summarizeMessages(
    [{ role: 'user', content: '你好' }], llmFor(baseUrl),
    { onUsage: (u) => usageEvents.push(u) },
  );
  assert.equal(result.summary, '摘要一');
  assert.equal(result.usage.prompt_tokens, 10);
  assert.equal(result.usage.total_tokens, 15);
  assert.equal(result.usage.steps, 1);
  assert.equal(usageEvents.length, 1);
  assert.equal(requests[0].provider, 'workbuddy', 'gatewayProvider 经 Model Client 原样发出');
  assert.equal(requests[0].reasoning_effort, 'high', '思考档位原样发出');
  assert.equal(requests[0].temperature, 0);
});

test('Compressor：失败返回空摘要并报告 compact_error，不抛', async () => {
  const { baseUrl } = await mockModel([{ status: 500, body: { error: { message: 'boom' } } }]);
  const emits = [];
  const result = await summarizeMessages([{ role: 'user', content: 'x' }], llmFor(baseUrl), { emit: (e) => emits.push(e) });
  assert.equal(result.summary, '');
  assert.ok(emits.some((e) => e.type === 'status' && e.phase === 'compact_error'));
});

test('Compressor：AbortError 原样抛出（取消不当成摘要失败）', async () => {
  const { baseUrl } = await mockModel([{ chunks: [{ choices: [{ delta: { content: ' partial' } }] }] }]);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => summarizeMessages([{ role: 'user', content: 'x' }], llmFor(baseUrl), { signal: controller.signal }),
    (err) => err?.name === 'AbortError',
  );
});

test('Compressor：工具输出仍经治理后进入摘要（不随机截断关键路径）', async () => {
  const { baseUrl, requests } = await mockModel([{ chunks: [{ choices: [{ delta: { content: 'ok' } }] }] }]);
  await summarizeMessages([{ role: 'tool', content: 'C:/关键/路径/文件.txt 读取成功，' + 'x'.repeat(500) }], llmFor(baseUrl));
  const userContent = requests[0].messages.find((m) => m.role === 'user')?.content ?? '';
  assert.ok(userContent.includes('C:/关键/路径/文件.txt'), '关键路径保留');
  assert.ok(userContent.length < 900, '工具输出被治理裁剪');
});
