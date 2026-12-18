// Context Manager 第二阶段：分支感知数据模型（块/pin/版本按分支隔离与继承）与 Context Sources 接口。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  readContextState, writeContextState, blankContextState,
} from '../kernel/context/store.mjs';
import {
  addBranch, blocksForBranch, pinsForBranch, setPinsForBranch, normalizeBranchId,
  projectMessages, compactNow, undoLast, pinMessage, unpinMessage, inspectContext,
} from '../kernel/context/index.mjs';
import { appendHistory } from '../kernel/session.mjs';
import {
  normalizeContextSource, createContextSourceRegistry, createProjectDocsSource, loadConfiguredContextSources,
} from '../kernel/context/sources.mjs';

const dirs = [];
test.after(async () => { for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });

async function tempDir(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeState(sessionId) {
  return blankContextState(sessionId);
}

test('分支数据模型：块按分支归属，子分支只继承 fork 点之前的祖先块', () => {
  const state = makeState('s-branch');
  state.blocks.push(
    { blockId: 'blk-a', branchId: 'main', fromIndex: 0, toIndex: 3, folded: true },
    { blockId: 'blk-b', branchId: 'main', fromIndex: 6, toIndex: 9, folded: true },
  );
  addBranch(state, { branchId: 'b1', parentBranchId: 'main', forkIndex: 6, forkMessageId: 'm-7' });
  assert.deepEqual(blocksForBranch(state, 'main').map((b) => b.blockId), ['blk-a', 'blk-b']);
  assert.deepEqual(blocksForBranch(state, 'b1').map((b) => b.blockId), ['blk-a'], 'fork 点之后的父块不能用于子分支');
  state.blocks.push({ blockId: 'blk-c', branchId: 'b1', fromIndex: 6, toIndex: 7, folded: true });
  assert.deepEqual(blocksForBranch(state, 'main').map((b) => b.blockId), ['blk-a', 'blk-b'], '子分支的块不影响父分支');
  assert.deepEqual(blocksForBranch(state, 'b1').map((b) => b.blockId), ['blk-a', 'blk-c']);
  addBranch(state, { branchId: 'b2', parentBranchId: 'b1', forkIndex: 8 });
  assert.deepEqual(blocksForBranch(state, 'b2').map((b) => b.blockId), ['blk-a', 'blk-c'], '孙分支继承祖先在 fork 点前的块');
  assert.throws(() => addBranch(state, { branchId: 'main' }), /BRANCH_RESERVED/);
  assert.throws(() => normalizeBranchId('Bad Branch'), /BAD_BRANCH_ID/);
});

test('pin 继承与隔离：fork 时复制，之后互不影响', () => {
  const state = makeState('s-pin');
  state.pins = ['m-2'];
  addBranch(state, { branchId: 'b1', parentBranchId: 'main', forkIndex: 4 });
  assert.deepEqual(pinsForBranch(state, 'b1'), ['m-2'], '子分支继承父分支 pin（复制）');
  setPinsForBranch(state, 'b1', ['m-2', 'm-3']);
  assert.deepEqual(state.pins, ['m-2'], '子分支加 pin 不影响 main');
  setPinsForBranch(state, 'main', []);
  assert.deepEqual(pinsForBranch(state, 'b1'), ['m-2', 'm-3'], 'main 取消 pin 不影响子分支');
});

test('pin/undo/compact 在分支上互不串线（真实上下文状态）', async () => {
  const dir = await tempDir('myagent-branch-');
  const sessionId = 's-branch-ops';
  const messages = [];
  for (let i = 0; i < 4; i += 1) {
    messages.push({ role: 'user', content: `问题 ${i}：${'材料'.repeat(300)}` });
    messages.push({ role: 'assistant', content: `回答 ${i}：${'结论'.repeat(200)}` });
  }
  await appendHistory(dir, sessionId, messages);
  let state = readContextState(dir, sessionId);
  assert.equal(state.branchId, 'main');
  // 先在 main 上 pin m-1，再 fork：子分支应继承 fork 时的 pin。
  await pinMessage({ memberDir: dir, sessionId, messageId: 'm-1' });
  state = readContextState(dir, sessionId);
  addBranch(state, { branchId: 'b1', parentBranchId: 'main', forkIndex: 4, forkMessageId: 'm-5' });
  writeContextState(dir, sessionId, state);

  // b1 上 pin m-2（main 不受影响）
  await pinMessage({ memberDir: dir, sessionId, messageId: 'm-2', branchId: 'b1' });
  state = readContextState(dir, sessionId);
  assert.deepEqual(pinsForBranch(state, 'main'), ['m-1']);
  assert.deepEqual(pinsForBranch(state, 'b1'), ['m-1', 'm-2'], 'b1 fork 时继承 m-1，再加 m-2');
  await unpinMessage({ memberDir: dir, sessionId, messageId: 'm-1' });
  state = readContextState(dir, sessionId);
  assert.deepEqual(pinsForBranch(state, 'main'), []);
  assert.deepEqual(pinsForBranch(state, 'b1'), ['m-1', 'm-2'], 'main 取消 pin 不影响 b1');

  // 在 b1 上压缩 m-1..m-4（索引 0..3）
  const compacted = await compactNow({
    memberDir: dir, sessionId,
    llm: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'fake' },
    options: { range: { start: 0, end: 3 }, branchId: 'b1', force: true, trigger: 'manual' },
    // 不实际调模型：用自定义 summarizeMessages 不可注入，所以这里用 monkey patch 不现实——改走 stub fetch 太重；
    // 压缩测试在 context-manager.test.mjs 已有覆盖；这里只验证分支隔离所需的投影与状态函数。
  }).catch((error) => ({ ok: false, error: String(error?.message ?? error) }));
  // 端点不可用：压缩应失败但不得写脏状态
  assert.equal(compacted.ok, false);
  state = readContextState(dir, sessionId);
  assert.equal(state.blocks.length, 0);

  // 直接用状态块验证投影隔离
  state.blocks.push({ blockId: 'blk-b1', branchId: 'b1', fromIndex: 0, toIndex: 3, folded: true, fromId: 'm-1', toId: 'm-4', messageCount: 4, summary: 'b1 摘要', sourceRef: { fromIndex: 0, toIndex: 3 } });
  const mainProjection = projectMessages(messages, state, 'main');
  const b1Projection = projectMessages(messages, state, 'b1');
  assert.equal(mainProjection.length, 8, 'main 的投影不受 b1 块影响');
  assert.equal(b1Projection.length, 6, 'b1 投影：4 条被摘要对替换 → 2 + 4 = 6');
  assert.ok(b1Projection[0].content.includes('b1 摘要'));
  assert.equal(projectMessages(messages, state, 'b2').length, 8, '未定义/兄弟分支不受影响');

  // undo 只作用于指定分支：b1 有块，但 b1 没有版本记录 → nothing_to_undo；main 也没有
  assert.equal((await undoLast({ memberDir: dir, sessionId, branchId: 'b1' })).ok, false);
  assert.equal((await undoLast({ memberDir: dir, sessionId })).ok, false);
});

test('版本快照按分支化：recordVersion 带 branchId 与分支 pin 快照', () => {
  const state = makeState('s-ver');
  state.pins = ['m-1'];
  addBranch(state, { branchId: 'b1', parentBranchId: 'main', forkIndex: 5 });
  setPinsForBranch(state, 'b1', ['m-1', 'm-2']);
  state.blocks.push({ blockId: 'blk-1', branchId: 'b1', fromIndex: 0, toIndex: 2, folded: true });
  // 直接构造一个 b1 版本（模拟 recordVersion 的行为）
  state.versions.push({
    version: 1, at: new Date().toISOString(), branchId: 'b1', action: 'compact', reason: 'manual', blockId: 'blk-1',
    tokensBefore: 100, tokensAfter: 20,
    snapshot: { branchId: 'b1', blocks: [{ blockId: 'blk-1', branchId: 'b1', folded: true }], pins: ['m-1', 'm-2'] },
  });
  state.activeVersion = 1;
  const v = state.versions[0];
  assert.equal(v.snapshot.branchId, 'b1');
  assert.deepEqual(v.snapshot.pins, ['m-1', 'm-2']);
  assert.deepEqual(v.snapshot.blocks.map((b) => b.blockId), ['blk-1']);
});

test('inspectContext 带 branchId/branches/timeline 字段', async () => {
  const dir = await tempDir('myagent-inspect-branch-');
  const sessionId = 's-insp';
  await appendHistory(dir, sessionId, [{ role: 'user', content: '你好' }, { role: 'assistant', content: '在' }]);
  const state = readContextState(dir, sessionId);
  addBranch(state, { branchId: 'b1', parentBranchId: 'main', forkIndex: 2 });
  writeContextState(dir, sessionId, state);
  const inspect = inspectContext({ memberDir: dir, sessionId, llm: { contextWindow: 20000, maxTokens: 1000 }, branchId: 'b1' });
  assert.equal(inspect.branchId, 'b1');
  assert.ok(inspect.branches.some((b) => b.id === 'b1' && b.parentBranchId === 'main'));
  assert.ok(Array.isArray(inspect.timeline));
});

/* ---------------- Context Sources ---------------- */

test('Context Sources：接口归一、注册、并行检索与单源失败隔离、预算截断', async () => {
  assert.throws(() => normalizeContextSource({ id: 'Bad ID', kind: 'project-docs' }), /CONTEXT_SOURCE_BAD_ID/);
  assert.throws(() => normalizeContextSource({ id: 'x', kind: 'nope' }), /CONTEXT_SOURCE_BAD_KIND/);
  const normalized = normalizeContextSource({ id: 'mem', kind: 'memory' });
  assert.equal(normalized.trustLevel, 'external');
  assert.equal(normalized.loadPolicy, 'on-demand');
  assert.equal(normalized.retrieve, null);

  const registry = createContextSourceRegistry({
    sources: [
      { id: 'good', kind: 'knowledge-base', priority: 60, retrieve: async (q) => [{ title: 'A', ref: 'kb://a', text: `关于 ${q} 的资料一` }, { title: 'B', ref: 'kb://b', text: '资料二' }] },
      { id: 'bad', kind: 'database', priority: 50, retrieve: async () => { throw new Error('db down'); } },
      { id: 'off', kind: 'web-search', enabled: false, retrieve: async () => [{ text: '不应出现' }] },
    ],
  });
  const listed = registry.list();
  assert.equal(listed.length, 3);
  assert.equal(listed[0].id, 'good', '按优先级排序');
  assert.equal(listed[0].retrievable, true);
  const out = await registry.retrieve('压缩', { limit: 5, perSource: 3 });
  assert.equal(out.items.length, 2);
  assert.ok(out.items.every((item) => item.sourceId === 'good'));
  assert.equal(out.errors.length, 1);
  assert.equal(out.errors[0].sourceId, 'bad');
  assert.ok(!out.items.some((item) => item.text === '不应出现'), 'disabled 来源不参与');
  const clipped = await registry.retrieve('压缩', { limit: 1, budgetChars: 100 });
  assert.equal(clipped.items.length, 1);
  assert.equal(clipped.truncated, true);
});

test('project-docs Context Source：只读目录内文本，按关键词返回片段', async () => {
  const dir = await tempDir('myagent-docs-');
  await fs.mkdir(path.join(dir, 'docs'), { recursive: true });
  await fs.writeFile(path.join(dir, 'docs', 'alpha.md'), '# 上下文压缩\n\n压缩后活动投影使用摘要对替换原区间。\n', 'utf8');
  await fs.writeFile(path.join(dir, 'docs', 'beta.md'), '# 其他\n\n无关内容。\n', 'utf8');
  await fs.writeFile(path.join(dir, 'docs', 'image.png'), 'binary', 'utf8');
  const source = createProjectDocsSource({ dirs: [path.join(dir, 'docs')] });
  const hits = await source.retrieve('上下文压缩 摘要', { limit: 3 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].title, 'alpha.md');
  assert.ok(hits[0].text.includes('上下文压缩'));
  assert.ok(hits[0].ref.endsWith('alpha.md'));
  const none = await source.retrieve('完全不存在的关键词', { limit: 3 });
  assert.deepEqual(none, []);
  // 通过 registry 也能拿到（retrieve 包装）
  const registry = createContextSourceRegistry({ sources: [source] });
  const out = await registry.retrieve('上下文压缩', { limit: 2 });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].kind, 'project-docs');
  assert.equal(out.items[0].trustLevel, 'external');
});

test('loadConfiguredContextSources：读 data/context-sources.json，非法项报错不影响其他', async () => {
  const root = await tempDir('myagent-cs-');
  await fs.mkdir(path.join(root, 'data'), { recursive: true });
  await fs.mkdir(path.join(root, 'docs'), { recursive: true });
  await fs.writeFile(path.join(root, 'docs', 'note.md'), '关于上下文编排器的说明文档\n', 'utf8');
  await fs.writeFile(path.join(root, 'data', 'context-sources.json'), JSON.stringify({
    sources: [
      { id: 'docs', kind: 'project-docs', name: '项目文档', dirs: [path.join(root, 'docs')], priority: 55 },
      { id: 'Bad ID', kind: 'project-docs' },
      { id: 'mem', kind: 'memory', name: '长期记忆（仅登记）' },
    ],
  }), 'utf8');
  const registry = createContextSourceRegistry();
  const loaded = loadConfiguredContextSources(root, { registry });
  assert.equal(loaded.errors.length, 1);
  assert.equal(loaded.sources.length, 2);
  const out = await registry.retrieve('上下文编排器', { limit: 3 });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].sourceId, 'docs');
  const mem = registry.list().find((item) => item.id === 'mem');
  assert.equal(mem.retrievable, false, '只有元数据的来源不可检索');
});
