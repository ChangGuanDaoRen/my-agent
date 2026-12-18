// 用量与模型窗口口径：kernel → runner → done 事件 → transcript 的链路要保留
// 本轮 usage、累计 turnUsage（含 known 标记）、模型/窗口与上下文信息；模型切换不引用旧窗口。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dirs = [];
let home;
let store;
let runner;
let modelServer;
let modelBase;
let usageMode = 'with-details';

before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-usage-meta-'));
  dirs.push(home);
  process.env.MY_AGENT_HOME = home;
  await fs.mkdir(path.join(home, 'data'), { recursive: true });
  modelServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '好的，收到。' } }] })}\n\n`);
      const usage = usageMode === 'with-details'
        ? { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 60 }, completion_tokens_details: { reasoning_tokens: 5 } }
        : { prompt_tokens: 80, completion_tokens: 10, total_tokens: 90 };
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
  modelBase = `http://127.0.0.1:${modelServer.address().port}/v1`;
  await fs.writeFile(path.join(home, 'models.json'), JSON.stringify({
    default: { provider: 'um-p', model: 'um-m' },
    providers: {
      'um-p': { baseURL: modelBase, apiKey: 'test-key', models: [{ id: 'um-m', contextWindow: 20000, maxTokens: 1000 }] },
      'um-q': { baseURL: modelBase, apiKey: 'test-key', models: [{ id: 'um-q-m', contextWindow: 64000, maxTokens: 2000 }] },
    },
  }), 'utf8');
  store = await import('../server/store.mjs');
  runner = await import('../server/runner.mjs');
});

after(async () => {
  for (const [, host] of runner?._testState?.hosts ?? []) {
    try { host.child?.kill(); } catch { /* 已退出 */ }
  }
  runner?._testState?.hosts?.clear();
  await new Promise((resolve) => {
    modelServer?.closeAllConnections?.();
    if (modelServer) modelServer.close(resolve); else resolve();
  });
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

test('streamTurn：done 事件与 transcript 带上模型/窗口/上下文；turnUsage 区分缺失字段与真实 0', async () => {
  const member = store.createMember({ name: '用量委员', model: { provider: 'um-p', model: 'um-m' } });
  const session = store.createSession(member, '用量会话');

  usageMode = 'with-details';
  const events = [];
  const first = await runner.streamTurn(member, session, '第一句', (event) => events.push(event), {});
  assert.equal(first.ok, true, JSON.stringify(first));
  const done = events.find((event) => event.type === 'done');
  assert.ok(done, '要有 done 事件');
  assert.equal(done.model, 'um-m');
  assert.equal(done.provider, 'um-p');
  assert.equal(done.contextWindow, 20000);
  assert.equal(done.usage.prompt_tokens, 120);
  assert.equal(done.usageTotal.total_tokens, 150);
  assert.equal(done.usageTotal.cached_tokens, 60);
  assert.equal(done.usageTotal.reasoning_tokens, 5);
  assert.equal(done.usageTotal.known.cached, true);
  assert.equal(done.usageTotal.known.reasoning, true);
  assert.ok(done.context && typeof done.context === 'object');
  assert.equal(done.context.promptTokens, 120);
  assert.equal(done.context.contextWindow, 20000);
  assert.equal(done.context.source, 'usage');

  let transcript = store.readTranscript(member.id, session.id, Number.MAX_SAFE_INTEGER);
  let assistant = transcript.filter((item) => item.role === 'assistant').pop();
  assert.equal(assistant.model, 'um-m');
  assert.equal(assistant.provider, 'um-p');
  assert.equal(assistant.contextWindow, 20000);
  assert.equal(assistant.usage.prompt_tokens, 120);
  assert.equal(assistant.usageTotal.total_tokens, 150);
  assert.equal(assistant.context.source, 'usage');

  // 第二次：提供方不给 cached/reasoning 字段 → known 应为 false（不能把缺失当真实 0）
  usageMode = 'no-details';
  const events2 = [];
  await runner.streamTurn(member, session, '第二句', (event) => events2.push(event), {});
  const done2 = events2.find((event) => event.type === 'done');
  assert.equal(done2.usageTotal.total_tokens, 90);
  assert.equal(done2.usageTotal.known.cached, false);
  assert.equal(done2.usageTotal.known.reasoning, false);
  transcript = store.readTranscript(member.id, session.id, Number.MAX_SAFE_INTEGER);
  assistant = transcript.filter((item) => item.role === 'assistant').pop();
  assert.equal(assistant.usageTotal.known.cached, false);

  // 换模型：新轮记录新模型的窗口，旧记录仍保留旧窗口（不引用新模型）
  const fresh = store.loadMember(member.id);
  fresh.model = { provider: 'um-q', model: 'um-q-m' };
  store.saveMember(fresh);
  member.model = fresh.model;
  const events3 = [];
  await runner.streamTurn(member, session, '第三句', (event) => events3.push(event), {});
  const done3 = events3.find((event) => event.type === 'done');
  assert.equal(done3.model, 'um-q-m');
  assert.equal(done3.contextWindow, 64000);
  transcript = store.readTranscript(member.id, session.id, Number.MAX_SAFE_INTEGER);
  const assistants = transcript.filter((item) => item.role === 'assistant');
  assert.equal(assistants[0].contextWindow, 20000, '旧轮仍按旧模型窗口记录');
  assert.equal(assistants[assistants.length - 1].contextWindow, 64000, '新轮按新模型窗口记录');
});
