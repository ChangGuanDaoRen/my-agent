// Phase 6.2：Typed Context Engine —— schema/稳定ID/Scope/Trust/Rank/Conflict/Budget/Projection/Fingerprint/Source。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createContextItem, stableContextItemId, fromSourceResult, ContextItemError,
  filterByScope, evaluateTrust, rankItems, resolveConflicts, allocateBudget, compressOmitted,
  projectContext, collectFromSources, projectionFingerprint,
} from '../kernel/context/engine/index.mjs';

const NOW = '2026-12-20T00:00:00.000Z';
// 测试辅助：按 kind 自动补默认身份绑定（fail-closed 合同要求每个 scope 必须有绑定）。
const DEFAULT_REF = { agentId: 'agent-T', sessionId: 'S', taskId: 'T', runId: 'R', stepId: 'ST' };
const REQUIRED_BY_KIND = { identity: ['agentId'], session: ['sessionId'], task: ['taskId'], working: ['runId'], historical: ['sessionId'], retrieved: ['sessionId'], runtime: ['runId', 'stepId'] };
const item = (o) => {
  const keys = REQUIRED_BY_KIND[o.kind] ?? [];
  // 显式 metadata 身份优先（测试常以 metadata 表达归属），否则用默认值。
  const defaults = Object.fromEntries(keys.map((k) => [k, o.metadata?.[k] ?? DEFAULT_REF[k]]));
  const scopeRef = { ...defaults, ...(o.scopeRef ?? {}) };
  return createContextItem({ createdAt: NOW, updatedAt: NOW, ...o, scopeRef });
};

test('Context Item schema：字段完整、kind 默认信任正确、缺内容报错', () => {
  const it = item({ kind: 'retrieved', source: 'docs', content: 'hello' });
  assert.equal(it.kind, 'retrieved');
  assert.equal(it.trustLevel, 'external', '外部检索默认 external');
  assert.equal(it.compressionPolicy, 'droppable');
  assert.ok(it.contextItemId.startsWith('ci-'));
  assert.equal(it.schemaVersion, 1);
  assert.throws(() => item({ kind: 'bogus', content: 'x' }), (e) => e instanceof ContextItemError && e.code === 'CONTEXT_ITEM_BAD_KIND');
  assert.throws(() => item({ kind: 'session', source: 'x' }), (e) => e.code === 'CONTEXT_ITEM_NO_CONTENT');
});

test('稳定 ID：同来源同内容稳定，不依赖数组位置/随机；不同内容不同', () => {
  const a = stableContextItemId({ source: 's', kind: 'session', scope: 'session', scopeRef: { sessionId: 'S' }, content: 'x' });
  const b = stableContextItemId({ source: 's', kind: 'session', scope: 'session', scopeRef: { sessionId: 'S' }, content: 'x' });
  const c = stableContextItemId({ source: 's', kind: 'session', scope: 'session', scopeRef: { sessionId: 'S' }, content: 'y' });
  assert.equal(a, b);
  assert.notEqual(a, c);
  const keyed = stableContextItemId({ stableKey: 'fixed', scope: 'session', scopeRef: { sessionId: 'S' } });
  assert.ok(keyed.startsWith('ci-') && keyed !== 'ci-fixed', 'stableKey 也拼接 scope 身份，防止跨 scope 复用');
  assert.notEqual(keyed, stableContextItemId({ stableKey: 'fixed', scope: 'session', scopeRef: { sessionId: 'OTHER' } }), '不同 session 身份 → 不同 ID');
});

test('Scope 隔离：session/task/run/step 各归其位，Child 不读 Parent 私有', () => {
  const items = [
    item({ kind: 'session', content: 's', metadata: { sessionId: 'S1' } }),
    item({ kind: 'task', content: 't', metadata: { taskId: 'T1' } }),
    item({ kind: 'working', content: 'r', metadata: { runId: 'R1' } }),
    item({ kind: 'runtime', content: 'st', metadata: { runId: 'R1', stepId: 'ST1' } }),
  ];
  const pass = filterByScope(items, { sessionId: 'S1', taskId: 'T1', runId: 'R1', stepId: 'ST1' });
  assert.equal(pass.items.length, 4);
  const wrong = filterByScope(items, { sessionId: 'S2', taskId: 'T2', runId: 'R2', stepId: 'ST2' });
  assert.equal(wrong.items.length, 0, '跨 session/task/run/step 全部隔离');
  const child = filterByScope(items, { sessionId: 'S1', taskId: 'T1', runId: 'Rchild', stepId: 'STchild', childOfRunId: 'R1' });
  assert.equal(child.items.some((i) => i.content === 'r'), false, 'Child 不读 Parent run 私有');
});

test('Trust：external 只能作 reference，不升级为指令', () => {
  const trusted = item({ kind: 'identity', content: 'id' });
  const external = item({ kind: 'retrieved', content: 'ext' });
  const evaluated = evaluateTrust([trusted, external]);
  assert.equal(evaluated[0]._usage, 'instruction');
  assert.equal(evaluated[1]._usage, 'reference');
  assert.equal(evaluated[1]._trustRank > evaluated[0]._trustRank, true);
});

test('Rank：trust → priority → freshness → tokenCost 可解释排序', () => {
  const low = item({ kind: 'retrieved', content: 'x', priority: 99 });
  const high = item({ kind: 'identity', content: 'y', priority: 1 });
  const ranked = rankItems(evaluateTrust([low, high]), Date.parse(NOW));
  assert.equal(ranked[0].kind, 'identity', 'trusted 优先于 external，即使 priority 低');
});

test('Conflict：同 scope+kind 冲突保留来源与时间，不静默覆盖', () => {
  const a = item({ kind: 'session', content: 'A', source: 'user', metadata: { sessionId: 'S' } });
  const b = item({ kind: 'session', content: 'B', source: 'doc', metadata: { sessionId: 'S' }, updatedAt: '2026-12-21T00:00:00.000Z' });
  const resolved = resolveConflicts([a, b]);
  assert.equal(resolved.items.length, 1);
  assert.equal(resolved.conflicts.length, 1);
  assert.equal(resolved.conflicts[0].source, 'doc');
  assert.ok(resolved.conflicts[0].detail.winnerSource);
});

test('Budget：超限 droppable 淘汰、summarizable 压缩、retain 标记 overBudget', () => {
  const items = [
    { ...item({ kind: 'identity', content: 'id' }), tokenCost: 5, _trustRank: 0, priority: 100, compressionPolicy: 'retain' },
    { ...item({ kind: 'retrieved', content: 'drop' }), tokenCost: 100, _trustRank: 3, priority: 10, compressionPolicy: 'droppable' },
    { ...item({ kind: 'task', content: 'sum' }), tokenCost: 100, _trustRank: 1, priority: 20, compressionPolicy: 'summarizable' },
    { ...item({ kind: 'working', content: 'keep' }), tokenCost: 100, _trustRank: 0, priority: 50, compressionPolicy: 'retain' },
  ];
  const r = allocateBudget(items, { maxTokens: 10, reserved: 0 });
  assert.deepEqual(r.selected.map((s) => s.content), ['id']);
  assert.ok(r.omitted.some((o) => o.omittedReason === 'budget_droppable'));
  assert.ok(r.omitted.some((o) => o.omittedReason === 'budget_summarizable'));
  assert.ok(r.overBudget.some((o) => o.omittedReason === 'budget_retain_over_limit'));
  const summaries = compressOmitted(r.omitted);
  assert.ok(summaries[0].content.includes('已压缩'));
});

test('Projection fingerprint：相同输入稳定；item 顺序/内容变化则变化', () => {
  const a = item({ kind: 'session', content: 'x', source: 's' });
  const b = item({ kind: 'task', content: 'y', source: 's' });
  const r1 = projectContext({ rawItems: [a, b], access: { sessionId: 'S', taskId: 'T' }, config: { model: 'm' }, now: NOW });
  const r2 = projectContext({ rawItems: [a, b], access: { sessionId: 'S', taskId: 'T' }, config: { model: 'm' }, now: NOW });
  assert.equal(r1.projection.fingerprint, r2.projection.fingerprint, '相同输入 fingerprint 稳定');
  // 排序是确定性的：候选输入顺序不同，最终投影顺序相同 → fingerprint 相同（正确）。
  const r3 = projectContext({ rawItems: [b, a], access: { sessionId: 'S', taskId: 'T' }, config: { model: 'm' }, now: NOW });
  assert.equal(r1.projection.fingerprint, r3.projection.fingerprint, '确定性排序消除候选输入顺序差异');
  // 内容变化 → fingerprint 变化；直接交换 itemRefs 顺序 → fingerprint 变化。
  const r4 = projectContext({ rawItems: [item({ kind: 'session', content: 'z', source: 's' })], access: { sessionId: 'S' }, config: { model: 'm' }, now: NOW });
  assert.notEqual(r1.projection.fingerprint, r4.projection.fingerprint, '内容变化 fingerprint 变化');
  const refsA = [{ contextItemId: 'x', contentHash: '1' }, { contextItemId: 'y', contentHash: '2' }];
  assert.notEqual(
    projectionFingerprint({ itemRefs: refsA }),
    projectionFingerprint({ itemRefs: [...refsA].reverse() }),
    'itemRefs 顺序进入 fingerprint',
  );
  assert.ok(r4.projection.projectionId);
});

test('Projection：记录 selected/omitted reason、estimatedTokens、budget breakdown', () => {
  const a = item({ kind: 'session', content: 'x', metadata: { sessionId: 'S' } });
  const r = projectContext({ rawItems: [a], access: { sessionId: 'S' }, budget: { maxTokens: 100, reserved: 10 }, config: { model: 'm' }, now: NOW });
  assert.equal(r.projection.itemRefs.length, 1);
  assert.ok(r.projection.itemRefs[0].selectedReason);
  assert.equal(r.projection.budgetBreakdown.reserved, 10);
  assert.ok(r.projection.estimatedTokens >= 0);
  assert.equal(r.projection.runId, null);
});

test('Source 适配：retrieve 结果转 retrieved Item，失败不拖垮，取消传递', async () => {
  const registry = {
    async retrieve(query, opts) {
      if (opts.signal?.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' });
      return { items: [{ sourceId: 'docs', text: '命中', ref: 'file.md', title: '文档' }], errors: [] };
    },
  };
  const out = await collectFromSources(registry, '关键词', { invocation: { sessionId: 'S' } });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].trustLevel, 'external', '外部来源不升级');
  assert.equal(out.items[0].scopeRef.sessionId, 'S', '外部来源绑定当前 Session');
  assert.deepEqual(out.refs, ['file.md']);
  const ctrl = new AbortController(); ctrl.abort();
  await assert.rejects(() => collectFromSources(registry, 'x', { signal: ctrl.signal }), (e) => e.name === 'AbortError');
});

test('fromSourceResult：外部来源的 title/score 进 metadata，不成为可信事实', () => {
  const it = fromSourceResult({ text: 'x', title: 'T', score: 0.8, ref: 'r' }, { id: 'docs', priority: 70 }, { sessionId: 'S' });
  assert.equal(it.kind, 'retrieved');
  assert.equal(it.trustLevel, 'external');
  assert.equal(it.metadata.title, 'T');
  assert.equal(it.priority, 70);
});

test('结构化内容保真：对象 content 不被 String() 强转', () => {
  const partsItem = item({ kind: 'session', content: [{ type: 'image', source: 'data' }], metadata: { sessionId: 'S' } });
  const r = projectContext({ rawItems: [partsItem], access: { sessionId: 'S' }, now: NOW });
  assert.ok(Array.isArray(r.messages[0].content), '图片 parts 保持数组结构');
  assert.equal(r.messages[0].content[0].type, 'image');
});
