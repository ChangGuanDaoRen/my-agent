// Phase 6.2：Context Engine 接入真实 Run Coordinator 路径，产出可审计的 Projection 与 model/generation 关联。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-phase6-ctx-'));
process.env.MY_AGENT_HOME = home;
after(async () => { await fsp.rm(home, { recursive: true, force: true }).catch(() => {}); });

const { runCoordinator } = await import('../kernel/runtime/run-coordinator.mjs');
const { loadEvents } = await import('../kernel/session.mjs');

const llmFor = (baseUrl) => ({ baseUrl, apiKey: 'test-key', model: 'fake-model', maxTokens: 512, temperature: 0, contextWindow: 128000, timeoutMs: 5000, maxSteps: 8, input: ['text'] });

async function modelServer(chunks) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const buf = [];
    for await (const c of req) buf.push(c);
    requests.push(JSON.parse(Buffer.concat(buf).toString('utf8')));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

function memberDirFor(name) {
  const dir = path.join(home, 'members', name);
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  return dir;
}

test('真实 Run：产出 context/projection 事件，fingerprint 稳定且带 omitted/selected 计数', { concurrency: false }, async () => {
  const memberDir = memberDirFor('proj');
  const sessionId = 's-proj';
  const server = await modelServer([
    { choices: [{ delta: {} }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
    { choices: [{ delta: { content: '回答' } }] },
  ]);
  const runtime = { tools: [], close() {} };
  const events = [];
  try {
    const result = await runCoordinator({
      member: { id: 'm', name: '集成', profile: { permissionLevel: 'user' } },
      memberDir, sessionId, text: '你好', llm: llmFor(server.baseUrl), runtime,
      emit: (e) => events.push(e),
    });
    assert.equal(result.answer, '回答');
    const persisted = loadEvents(memberDir, sessionId);
    const projections = persisted.filter((e) => e.type === 'context/projection');
    assert.equal(projections.length, 1, '每轮产出一条 context/projection');
    const p = projections[0];
    assert.ok(p.projectionId && p.projectionId.startsWith('cp-'));
    assert.ok(p.fingerprint && p.fingerprint.length === 32);
    assert.equal(p.runId, result.run.runId);
    assert.ok(p.version >= 1);
    assert.ok(Number.isInteger(p.selectedCount) && Number.isInteger(p.omittedCount));
    assert.ok(events.some((e) => e.type === 'context_projection'), 'UI 也收到 context_projection 事件');
  } finally {
    await server.close();
  }
});

test('真实 Run：model/generation 事件关联 requestId 与 projectionId', { concurrency: false }, async () => {
  const memberDir = memberDirFor('assoc');
  const sessionId = 's-assoc';
  const server = await modelServer([{ choices: [{ delta: { content: '完成' } }] }]);
  const runtime = { tools: [], close() {} };
  try {
    const result = await runCoordinator({
      member: { id: 'm', name: '集成', profile: { permissionLevel: 'user' } },
      memberDir, sessionId, text: '继续', llm: llmFor(server.baseUrl), runtime, emit: () => {},
    });
    const persisted = loadEvents(memberDir, sessionId);
    const gen = persisted.find((e) => e.type === 'model/generation');
    const proj = persisted.find((e) => e.type === 'context/projection');
    assert.ok(gen, 'model/generation 事件存在');
    assert.ok(gen.modelRequestId && gen.modelRequestId.startsWith('mreq-'), '关联 Model requestId');
    assert.equal(gen.projectionId, proj.projectionId, '关联同一 Context Projection');
    assert.equal(gen.runId, result.run.runId);
    assert.equal(gen.stepId, result.steps.find((s) => s.kind === 'model_generation').stepId);
  } finally {
    await server.close();
  }
});

test('无 Source 配置时行为不变：不注入任何 reference 消息，回答正常', { concurrency: false }, async () => {
  const memberDir = memberDirFor('nosrc');
  const sessionId = 's-nosrc';
  const server = await modelServer([{ choices: [{ delta: { content: 'OK' } }] }]);
  let seenMessages = null;
  const runtime = { tools: [], close() {} };
  try {
    await runCoordinator({
      member: { id: 'm', name: '集成', profile: { permissionLevel: 'user' } },
      memberDir, sessionId, text: '你好', llm: llmFor(server.baseUrl), runtime, emit: () => {},
    });
    seenMessages = server.requests[0].messages;
    assert.ok(seenMessages.some((m) => m.role === 'system'), 'system 保留');
    assert.ok(!seenMessages.some((m) => typeof m.content === 'string' && m.content.includes('参考资料（来自')), '无 source 时 Context Engine 不注入 retrieved 参考资料');
  } finally {
    await server.close();
  }
});
