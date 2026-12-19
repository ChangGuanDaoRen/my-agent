// P1-1：请求前真实预算控制；超预算先压缩，仍超则阻止发送模型请求，不修改原始 JSONL。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { evaluateRequestBudget } from '../kernel/context/budget.mjs';
import { runTurn } from '../kernel/agent.mjs';
import { appendHistory } from '../kernel/session.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });

async function tempHome() { const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-budget-')); dirs.push(dir); process.env.MY_AGENT_HOME = dir; return dir; }

function mockServer(requests) {
  return http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
}

test('evaluateRequestBudget：包含 messages/tools/输出预留/安全余量，图片 base64 计入', () => {
  const llm = { contextWindow: 1000, maxTokens: 100 };
  const base = evaluateRequestBudget({ llm, messages: [{ role: 'user', content: 'hi' }], tools: [] });
  assert.equal(base.ok, true);
  assert.equal(base.safetyMargin, 20);
  assert.equal(base.outputReserve, 100);
  const withImage = evaluateRequestBudget({ llm, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(4000)}` } }] }] });
  assert.ok(withImage.messageTokens > base.messageTokens + 1000, '图片数据必须计入预算');
  const over = evaluateRequestBudget({ llm: { contextWindow: 50, maxTokens: 20 }, messages: [{ role: 'system', content: '规则'.repeat(500) }] });
  assert.equal(over.ok, false);
  assert.ok(over.overBy > 0);
});

test('超预算且无可压缩历史：请求前阻止，不发任何模型请求，原始历史不变', async () => {
  const home = await tempHome();
  const memberDir = path.join(home, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const sid = 's-budget-block';
  appendHistory(memberDir, sid, [{ role: 'user', content: '历史 '.repeat(500) }]);
  const historyFile = path.join(memberDir, 'kernel', `${sid}.jsonl`);
  const before = await fs.readFile(historyFile, 'utf8');
  const requests = [];
  const server = mockServer(requests);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const llm = {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'test', model: 'm',
    maxTokens: 40, contextWindow: 120, temperature: 0, timeoutMs: 3000, maxSteps: 3, input: ['text'],
  };
  const events = [];
  try {
    await assert.rejects(() => runTurn({
      member: { id: 'm', name: 't' }, memberDir, sessionId: sid, text: '当前问题',
      emit: (e) => events.push(e), llm,
      runtime: { tools: [{ name: 'read', description: 'r', parameters: { type: 'object', properties: {} }, execute: async () => 'x' }], stats: { mcpMs: 0 }, close() {} },
    }), /CONTEXT_BUDGET_EXCEEDED/);
    assert.equal(requests.length, 0, '超预算请求绝不能发给模型');
    assert.ok(events.some((e) => e.phase === 'context_budget_blocked' || /CONTEXT_BUDGET/.test(String(e.error ?? ''))));
    const after = await fs.readFile(historyFile, 'utf8');
    assert.ok(after.startsWith(before.split('\n')[0]), '原始历史第一行不得被重写/截断（只允许追加本轮消息与事件）');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
