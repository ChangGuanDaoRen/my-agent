// Batch 6 D1：Context Engine 选择层预算与最终请求门禁口径统一（selectionBudgetFor + 真实 Run 事件字段）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { selectionBudgetFor, evaluateRequestBudget, compactBudget } from '../kernel/context/budget.mjs';

const T = 'estimate';

test('selectionBudgetFor：正常窗口 → min(窗口25%, 门禁剩余) 取窗口比例，basis=window_ratio', () => {
  const llm = { contextWindow: 100000, maxTokens: 1000 };
  const r = selectionBudgetFor({ llm, messages: [{ role: 'user', content: 'hi' }], tools: [] });
  assert.equal(r.basis, 'window_ratio');
  assert.equal(r.maxTokens, Math.floor(100000 * 0.25));
  assert.equal(r.window, 100000);
  assert.ok(r.finalGate && r.finalGate.source === T, '与最终门禁同一把尺（estimate）');
});

test('selectionBudgetFor：重负载（门禁剩余 < 25%）→ 剩余额度绑定，不得把请求推向超限', () => {
  const llm = { contextWindow: 4000, maxTokens: 500 };
  // 构造大消息：使 pre.total > window*0.75
  const messages = [{ role: 'user', content: 'x'.repeat(9000) }];
  const finalGate = evaluateRequestBudget({ llm, messages, tools: [] });
  const remaining = Math.max(0, 4000 - finalGate.total);
  const r = selectionBudgetFor({ llm, messages, tools: [] });
  assert.equal(r.basis, 'remaining');
  assert.equal(r.maxTokens, remaining);
  assert.ok(r.maxTokens < Math.floor(4000 * 0.25), '剩余额度小于窗口 25% 时以剩余为准');
  assert.ok(r.maxTokens >= 0);
});

test('selectionBudgetFor：无 contextWindow → 回退 2000，basis=no_window_fallback', () => {
  const r = selectionBudgetFor({ llm: {}, messages: [], tools: [] });
  assert.equal(r.maxTokens, 2000);
  assert.equal(r.basis, 'no_window_fallback');
  assert.equal(r.window, null);
});

test('selectionBudgetFor 与 compactBudget/evaluateRequestBudget 用同一窗口口径', () => {
  const llm = { contextWindow: 16384, maxTokens: 512 };
  const cb = compactBudget(llm);
  const r = selectionBudgetFor({ llm, messages: [], tools: [] });
  assert.equal(r.window, cb.contextWindow);
  const fg = evaluateRequestBudget({ llm, messages: [], tools: [] });
  assert.equal(r.finalGate.window, fg.window);
});

// ===== 真实 Run 集成：事件记录选择层预算与依据 =====
const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-b6-budget-'));
process.env.MY_AGENT_HOME = home;
after(async () => { await fsp.rm(home, { recursive: true, force: true }).catch(() => {}); });
const { runCoordinator } = await import('../kernel/runtime/run-coordinator.mjs');
const { loadEvents } = await import('../kernel/session.mjs');

async function modelServer(chunks) {
  const server = http.createServer(async (req, res) => {
    const buf = []; for await (const c of req) buf.push(c);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n'); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

test('真实 Run：context/projection 事件带 selectionMaxTokens 与 selectionBudgetBasis，与最终门禁口径一致', async () => {
  const memberDir = path.join(home, 'members', 'm-budget');
  fs.mkdirSync(path.join(memberDir, 'memory'), { recursive: true });
  const server = await modelServer([{ choices: [{ delta: { content: 'OK' } }] }]);
  try {
    const llm = { baseUrl: server.baseUrl, apiKey: 'k', model: 'fake', contextWindow: 100000, maxTokens: 1000, timeoutMs: 5000, maxSteps: 8, input: ['text'] };
    await runCoordinator({
      member: { id: 'm-budget', name: 'b', profile: { permissionLevel: 'user' } },
      memberDir, sessionId: 's-budget', text: '你好', llm, runtime: { tools: [], close() {} }, emit: () => {},
    });
    const proj = loadEvents(memberDir, 's-budget').find((e) => e.type === 'context/projection');
    assert.ok(proj, '有 context/projection');
    assert.ok(Number.isInteger(proj.selectionMaxTokens), '记录选择层预算额度');
    assert.ok(['window_ratio', 'remaining', 'no_window_fallback'].includes(proj.selectionBudgetBasis), '记录预算依据');
    assert.ok(proj.selectionMaxTokens <= Math.floor(100000 * 0.25), '额度不超过窗口比例上限');
    assert.ok(proj.selectionMaxTokens >= 0);
  } finally {
    await server.close();
  }
});
