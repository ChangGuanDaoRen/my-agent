// P1-1：请求前预算超限时调用 Context Manager 压缩旧历史，再重算；原始 JSONL 不被改写。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-budget-compact-'));
process.env.MY_AGENT_HOME = home;
after(async () => { await fs.rm(home, { recursive: true, force: true }).catch(() => {}); });

const requests = [];
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  requests.push(body);
  const isSummary = String(body.messages?.[0]?.content ?? '').includes('你在压缩一段正在进行的对话');
  const text = isSummary ? '## 摘要\n旧历史摘要：已完成前期调研。' : '最终回答';
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseURL = `http://127.0.0.1:${server.address().port}/v1`;
await fs.mkdir(path.join(home, 'data'), { recursive: true });
await fs.writeFile(path.join(home, 'models.json'), JSON.stringify({
  default: { provider: 'main', model: 'main-model' },
  providers: {
    main: { baseURL, apiKey: 'main-key', models: [{ id: 'main-model', contextWindow: 20000, maxTokens: 300 }] },
    'ai-gateway-hub': { baseURL, apiKey: 'aux-key', models: [{ id: 'hy4flash-free', gatewayProvider: 'workbuddy', contextWindow: 128000, maxTokens: 2000, reasoning: true, thinkingLevelMap: { high: 'high' } }] },
  },
}), 'utf8');

const { runTurn } = await import('../kernel/agent.mjs');
const { appendHistory, loadHistory } = await import('../kernel/session.mjs');
const { inspectContext } = await import('../kernel/context/index.mjs');

test('超预算自动压缩旧历史后模型请求才发送；原始 JSONL 不被压缩改写，规则段保留', async () => {
  const memberDir = path.join(home, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const sid = 's-auto-compact';
  const old = [];
  for (let i = 0; i < 40; i += 1) {
    old.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `第${i}段历史` + '长内容'.repeat(380) });
  }
  appendHistory(memberDir, sid, old);
  const historyFile = path.join(memberDir, 'kernel', `${sid}.jsonl`);
  const rawBefore = await fs.readFile(historyFile, 'utf8');
  const events = [];
  const llm = {
    baseUrl: baseURL, apiKey: 'main-key', model: 'main-model', maxTokens: 300,
    contextWindow: 20000, temperature: 0, timeoutMs: 5000, maxSteps: 3, input: ['text'],
  };
  await runTurn({
    member: { id: 'm', name: 't', profile: { permissionLevel: 'restricted' } },
    memberDir, sessionId: sid, text: '继续分析', emit: (e) => events.push(e), llm,
    runtime: { tools: [], stats: { mcpMs: 0 }, close() {} },
  });
  const summaryRequests = requests.filter((b) => String(b.messages?.[0]?.content ?? '').includes('你在压缩一段正在进行的对话'));
  assert.equal(summaryRequests.length, 1, '超预算应自动调用摘要压缩一次');
  assert.equal(summaryRequests[0].provider, 'workbuddy', '摘要请求必须带网关提供者 provider');
  assert.equal(summaryRequests[0].model, 'hy4flash-free');
  assert.equal(summaryRequests[0].reasoning_effort, 'high');
  const mainRequests = requests.filter((b) => !String(b.messages?.[0]?.content ?? '').includes('你在压缩一段正在进行的对话'));
  assert.equal(mainRequests.length, 1);
  const mainJson = JSON.stringify(mainRequests[0].messages);
  assert.match(mainJson, /之前对话的摘要/, '压缩摘要进入后续模型请求');
  assert.match(mainJson, /宿主安全规则|提示词分层与优先级/, 'Host 规则/优先级仍在');
  assert.ok(requests.every((body) => !JSON.stringify(body).includes('main-key')), 'API key 不在请求正文/事件');
  const final = events.find((e) => e.type === 'final');
  assert.equal(final.text, '最终回答');
  assert.equal(final.context.compacted, true);
  assert.ok(events.some((e) => e.phase === 'compacted'));
  const rawAfter = await fs.readFile(historyFile, 'utf8');
  assert.ok(rawAfter.startsWith(rawBefore.split('\n').slice(0, 40).join('\n')), '原始 16 条 JSONL 历史保持原文，只允许追加新消息/事件');
  const hist = loadHistory(memberDir, sid);
  assert.ok(hist.length >= 40, 'canonical JSONL 不丢旧消息');
  const inspected = inspectContext({ memberDir, sessionId: sid, llm });
  assert.ok(inspected.blocks.length >= 1, '压缩块已持久化可恢复');
  assert.ok(inspected.canonical.messages >= 40);
});

test.after(async () => { await new Promise((resolve) => server.close(resolve)); });
