// 工具调用日志脱敏：敏感字段只进事件副本打码，真正传给工具的 args 不变。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runTurn, scrubToolInput } from '../kernel/agent.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});
const NL = String.fromCharCode(10);

test('scrubToolInput：敏感键整值打码，普通字符串只脱敏凭据形态', () => {
  const out = scrubToolInput({
    password: 'p@ss',
    nested: { apiKey: 'abc', note: '正常文本' },
    list: [{ authorization: 'Bearer xxxxxxxx' }],
    text: '用 Bearer abcdefghijkl 访问',
    count: 3,
  });
  assert.equal(out.password, '[redacted]');
  assert.equal(out.nested.apiKey, '[redacted]');
  assert.equal(out.nested.note, '正常文本');
  assert.equal(out.list[0].authorization, '[redacted]');
  assert.match(out.text, /Bearer \[redacted\]/);
  assert.equal(out.count, 3);
});

function fakeModel(callArgs) {
  let calls = 0;
  return http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      calls += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (calls === 1) {
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'mcp__memory__probe_work', arguments: JSON.stringify(callArgs) } }] } }],
        })}${NL}${NL}`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '完成' } }] })}${NL}${NL}`);
      }
      res.end(`data: [DONE]${NL}${NL}`);
    });
  });
}

test('runTurn：事件与日志里的敏感参数打码，工具实际收到的参数不变', async () => {
  const callArgs = { password: 'p@ss-word', token: 'tok-123456789', file: 'a.txt', note: 'Bearer abcdefghijklmn' };
  const server = fakeModel(callArgs);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const memberDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-redact-'));
  dirs.push(memberDir);
  await fs.mkdir(path.join(memberDir, 'kernel'), { recursive: true });

  const events = [];
  let received = null;
  const runtime = {
    tools: [{
      name: 'mcp__memory__probe_work',
      description: '假装带敏感参数',
      parameters: { type: 'object', properties: {} },
      execute: async (args) => { received = args; return 'ok'; },
    }],
    stats: { mcpMs: 0, servers: [] },
    close() {},
  };

  try {
    await runTurn({
      member: { id: 'm1', name: '测试委员', profile: { permissionLevel: 'user' } },
      memberDir,
      sessionId: 's-redact',
      text: '跑一下',
      emit: (event) => events.push(event),
      llm: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'fake' },
      runtime,
      mode: '',
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // 工具实际收到原始参数（脱敏只作用于日志副本）
  assert.equal(received.password, 'p@ss-word');
  assert.equal(received.token, 'tok-123456789');

  const toolCall = events.find((event) => event.type === 'tool_call');
  assert.ok(toolCall, '要有 tool_call 事件');
  assert.equal(toolCall.input.password, '[redacted]');
  assert.equal(toolCall.input.token, '[redacted]');
  assert.equal(toolCall.input.file, 'a.txt');
  assert.match(toolCall.input.note, /Bearer \[redacted\]/);

  const log = await fs.readFile(path.join(memberDir, 'kernel', 's-redact.jsonl'), 'utf8');
  const row = log.split(NL).map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .find((item) => item?.type === 'tool/call');
  assert.ok(row, '要有 tool/call 事件日志');
  assert.ok(row.input.includes('[redacted]'));
  assert.ok(!row.input.includes('p@ss-word'), '日志里不能出现明文密码');
  assert.ok(!row.input.includes('tok-123456789'), '日志里不能出现明文 token');
});
