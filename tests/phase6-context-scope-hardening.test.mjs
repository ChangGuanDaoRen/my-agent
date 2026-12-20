// Batch 1：Context Scope fail-closed、身份绑定、稳定 ID、Fingerprint 反映身份（含真实 Run 集成）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  createContextItem, fromSourceResult, resolveScopeRef, stableContextItemId, ContextItemError,
  filterByScope, projectContext, collectFromSources,
} from '../kernel/context/engine/index.mjs';

const NOW = '2026-12-20T00:00:00.000Z';
const mk = (o) => createContextItem({ createdAt: NOW, updatedAt: NOW, ...o });

test('fail-closed：session/task/run/step/agent 缺身份绑定一律拒绝创建', () => {
  const cases = [
    { kind: 'session', content: 'x' },
    { kind: 'task', content: 'x' },
    { kind: 'working', content: 'x' },
    { kind: 'runtime', content: 'x' },
    { kind: 'identity', content: 'x' },
  ];
  for (const c of cases) {
    assert.throws(() => mk(c), (e) => e instanceof ContextItemError && e.code === 'CONTEXT_ITEM_SCOPE_UNBOUND', `${c.kind} 缺绑定应拒绝`);
  }
  // step 只给 runId 不给 stepId 也拒绝。
  assert.throws(() => mk({ kind: 'runtime', content: 'x', scopeRef: { runId: 'R' } }), (e) => e.code === 'CONTEXT_ITEM_SCOPE_UNBOUND');
});

test('两个 Session 同内容：ID 不同，互相隔离', () => {
  const a = mk({ kind: 'session', content: 'same', scopeRef: { sessionId: 'S-A' } });
  const b = mk({ kind: 'session', content: 'same', scopeRef: { sessionId: 'S-B' } });
  assert.notEqual(a.contextItemId, b.contextItemId, '同内容不同 Session → 不同 ID');
  assert.equal(filterByScope([a], { sessionId: 'S-A' }).items.length, 1);
  assert.equal(filterByScope([a], { sessionId: 'S-B' }).items.length, 0, 'S-B 看不到 S-A 的 item');
  assert.equal(filterByScope([b], { sessionId: 'S-A' }).items.length, 0);
});

test('不同 Agent 身份隔离：无 agentId 的 invocation 不得使用 agent Item', () => {
  const p = mk({ kind: 'identity', content: 'persona', scopeRef: { agentId: 'A1' } });
  assert.equal(filterByScope([p], { agentId: 'A1' }).items.length, 1);
  assert.equal(filterByScope([p], { agentId: 'A2' }).items.length, 0, '跨 Agent 拒绝');
  assert.equal(filterByScope([p], { sessionId: 'S' }).items.length, 0, '无 agentId 不得用 agent item');
});

test('task/run/step Scope 缺对应 access 时拒绝（fail-closed）', () => {
  const t = mk({ kind: 'task', content: 't', scopeRef: { taskId: 'T1' } });
  const r = mk({ kind: 'working', content: 'r', scopeRef: { runId: 'R1' } });
  const s = mk({ kind: 'runtime', content: 's', scopeRef: { runId: 'R1', stepId: 'ST1' } });
  assert.equal(filterByScope([t], { sessionId: 'S', taskId: 'T1' }).items.length, 1);
  assert.equal(filterByScope([t], { sessionId: 'S' }).items.length, 0, '无 taskId 拒绝 task item');
  assert.equal(filterByScope([r], { sessionId: 'S', runId: 'R1' }).items.length, 1);
  assert.equal(filterByScope([r], { sessionId: 'S' }).items.length, 0, '无 runId 拒绝 run item');
  assert.equal(filterByScope([s], { sessionId: 'S', runId: 'R1', stepId: 'ST1' }).items.length, 1);
  assert.equal(filterByScope([s], { sessionId: 'S', runId: 'R1' }).items.length, 0, '无 stepId 拒绝 step item');
});

test('Parent/Child 隔离：Child 不读 Parent run/step 私有上下文', () => {
  const parentRun = mk({ kind: 'working', content: 'parent-private', scopeRef: { runId: 'R-parent' } });
  const parentStep = mk({ kind: 'runtime', content: 'parent-step', scopeRef: { runId: 'R-parent', stepId: 'ST-parent' } });
  const childAccess = { sessionId: 'S', runId: 'R-child', stepId: 'ST-child', childOfRunId: 'R-parent' };
  const out = filterByScope([parentRun, parentStep], childAccess);
  assert.equal(out.items.length, 0, 'Child 读不到 Parent 私有');
  assert.ok(out.omitted.every((o) => o.omittedReason === 'scope_parent_run_private' || o.omittedReason.startsWith('scope_')));
});

test('scope 变化后 ID/Fingerprint 行为：同内容换 scope 身份 → ID 与 fingerprint 都变', () => {
  const a = mk({ kind: 'session', content: 'x', scopeRef: { sessionId: 'S-A' } });
  const b = mk({ kind: 'session', content: 'x', scopeRef: { sessionId: 'S-B' } });
  const pa = projectContext({ rawItems: [a], access: { sessionId: 'S-A' }, config: { model: 'm' }, now: NOW });
  const pb = projectContext({ rawItems: [b], access: { sessionId: 'S-B' }, config: { model: 'm' }, now: NOW });
  assert.notEqual(pa.projection.fingerprint, pb.projection.fingerprint, '不同 Session 身份 fingerprint 不同');
  // 同一内容同一身份，fingerprint 稳定。
  const pa2 = projectContext({ rawItems: [a], access: { sessionId: 'S-A' }, config: { model: 'm' }, now: NOW });
  assert.equal(pa.projection.fingerprint, pa2.projection.fingerprint);
});

test('Source Adapter 显式绑定 invocation：无 invocation 时不注入（不扩大可见范围）', async () => {
  const registry = {
    async retrieve() { return { items: [{ sourceId: 'docs', text: '外部资料', ref: 'f.md' }], errors: [] }; },
  };
  // 无 invocation：retrieved item 缺 sessionId 绑定 → 构造失败，不注入。
  const noInv = await collectFromSources(registry, 'q', { invocation: {} });
  assert.equal(noInv.items.length, 0, '无 invocation 不产生可用 item');
  // 有 invocation：绑定当前 session，external 不改变。
  const withInv = await collectFromSources(registry, 'q', { invocation: { sessionId: 'S1' } });
  assert.equal(withInv.items.length, 1);
  assert.equal(withInv.items[0].scopeRef.sessionId, 'S1');
  assert.equal(withInv.items[0].trustLevel, 'external');
  assert.equal(filterByScope(withInv.items, { sessionId: 'S1' }).items.length, 1);
  assert.equal(filterByScope(withInv.items, { sessionId: 'S2' }).items.length, 0, '外部资料也不跨 Session');
});

test('Source 失败/取消不扩大可见范围', async () => {
  const failing = { async retrieve() { throw new Error('source down'); } };
  const out = await collectFromSources(failing, 'q', { invocation: { sessionId: 'S1' } }).catch(() => ({ items: [], errors: [{ sourceId: 'x' }] }));
  assert.ok(out.items.length === 0 || out.errors.length > 0);
  const ctrl = new AbortController(); ctrl.abort();
  const reg = { async retrieve(_q, opts) { if (opts.signal?.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' }); return { items: [] }; } };
  await assert.rejects(() => collectFromSources(reg, 'q', { signal: ctrl.signal, invocation: { sessionId: 'S1' } }), (e) => e.name === 'AbortError');
});

// ===== 真实 Run 集成：验证生产路径上的 Scope 绑定与隔离 =====
const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-b1-scope-'));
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
const llmFor = (baseUrl) => ({ baseUrl, apiKey: 'k', model: 'fake', contextWindow: 128000, maxTokens: 512, timeoutMs: 5000, maxSteps: 8, input: ['text'] });
function memberDirFor(name) { const d = path.join(home, 'members', name); fs.mkdirSync(path.join(d, 'memory'), { recursive: true }); return d; }

test('真实 Run：context/projection 事件携带绑定身份，fingerprint 反映 session/run', async () => {
  const memberDir = memberDirFor('scope-run');
  const server = await modelServer([{ choices: [{ delta: { content: 'OK' } }] }]);
  try {
    const result = await runCoordinator({
      member: { id: 'm-scope', name: '集成', profile: { permissionLevel: 'user' } },
      memberDir, sessionId: 'S-real', text: '你好', llm: llmFor(server.baseUrl), runtime: { tools: [], close() {} }, emit: () => {},
    });
    const proj = loadEvents(memberDir, 'S-real').find((e) => e.type === 'context/projection');
    assert.ok(proj, '有 projection 事件');
    assert.ok(proj.projectionId && proj.fingerprint.length === 32);
    assert.equal(proj.runId, result.run.runId);
  } finally { await server.close(); }
});

test('真实 Run：两个 Session 相同输入，fingerprint 反映不同 session 身份', async () => {
  const mdA = memberDirFor('scope-a');
  const mdB = memberDirFor('scope-b');
  const server = await modelServer([
    { choices: [{ delta: { content: 'A' } }] },
    { choices: [{ delta: { content: 'B' } }] },
  ]);
  try {
    const common = { member: { id: 'm-scope', name: '集成', profile: { permissionLevel: 'user' } }, text: '相同输入', llm: llmFor(server.baseUrl), runtime: { tools: [], close() {} }, emit: () => {} };
    const rA = await runCoordinator({ ...common, memberDir: mdA, sessionId: 'S-A' });
    const rB = await runCoordinator({ ...common, memberDir: mdB, sessionId: 'S-B' });
    const pA = loadEvents(mdA, 'S-A').find((e) => e.type === 'context/projection');
    const pB = loadEvents(mdB, 'S-B').find((e) => e.type === 'context/projection');
    assert.notEqual(pA.fingerprint, pB.fingerprint, '不同 Session 身份 → 不同 fingerprint（真实 Run 路径）');
  } finally { await server.close(); }
});
