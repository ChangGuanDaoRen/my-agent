// 请求体读取：多字节 UTF-8 被分片时不能出 U+FFFD；超限时带标记返回而不是把请求挂死。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readBody } from '../server/api.mjs';

async function withServer(run) {
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req, 64);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const request = (payload, chunks = 1) => new Promise((resolve, reject) => {
    const buf = Buffer.from(payload, 'utf8');
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/' }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve(JSON.parse(text)));
    });
    req.on('error', reject);
    const step = Math.ceil(buf.length / chunks);
    for (let i = 0; i < chunks; i += 1) req.write(buf.subarray(i * step, Math.min(buf.length, (i + 1) * step)));
    req.end();
  });
  try {
    return await run(request);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('readBody：多字节 UTF-8 被拆成多片仍能正确解码', async () => {
  await withServer(async (request) => {
    const body = await request(JSON.stringify({ text: '中文不要变乱码' }), 7);
    assert.equal(body.text, '中文不要变乱码');
  });
});

test('readBody：超过上限带 __tooLarge 标记，不挂起请求', async () => {
  await withServer(async (request) => {
    const body = await request(JSON.stringify({ text: 'x'.repeat(500) }));
    // 带标记而不是空对象：上传超限时路由能回一句「附件太大」，不是「格式不对」。
    assert.equal(body.__tooLarge, true);
    assert.equal(body.text, undefined);
  });
});
