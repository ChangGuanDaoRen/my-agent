// Stage 4/5：会话行（编辑重发/删除最近一轮/截断/分支）+ 上下文块对齐 + API 集成。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { appendHistory, loadHistory } from '../kernel/session.mjs';
import {
  loadConversation, saveConversation, blankConversation, activeIndexes, loadActiveLine,
  truncateLine, deleteLastTurn, createBranch, switchLine, deleteLine, withMessageIds,
} from '../kernel/conversation.mjs';
import {
  projectMessages, reconcileContextForLine, ensureContextBranch, compactNow,
} from '../kernel/context/index.mjs';
import { readContextState, writeContextState } from '../kernel/context/store.mjs';

const dirs = [];
let home;
let store;
let api;
let server;
let base;

async function tempDir(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

test.after(async () => {
  await new Promise((resolve) => { server?.closeAllConnections?.(); server ? server.close(resolve) : resolve(); });
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});

function writeKernelHistory(dir, sessionId, messages, lineId = 'main') {
  appendHistory(dir, sessionId, messages, { lineId });
}

test('appendHistory 给消息稳定 id 与行归属；loadActiveLine 只返回当前行活动消息', async () => {
  const dir = await tempDir('myagent-conv-');
  writeKernelHistory(dir, 's1', [{ role: 'user', content: 'u1' }, { role: 'assistant', content: 'a1' }], 'main');
  writeKernelHistory(dir, 's1', [{ role: 'user', content: 'u2' }, { role: 'assistant', content: 'a2' }], 'main');
  const all = loadHistory(dir, 's1');
  assert.equal(all.length, 4);
  assert.deepEqual(all.map((m) => m._mid), ['m-1', 'm-2', 'm-3', 'm-4']);
  assert.ok(all.every((m) => m._line === 'main'));
  const active = loadActiveLine(dir, 's1');
  assert.equal(active.lineId, 'main');
  assert.equal(active.messages.length, 4);
  assert.deepEqual(active.ids, ['m-1', 'm-2', 'm-3', 'm-4']);

  // 旧消息没有 _mid：内存补 id，不改盘
  const legacy = withMessageIds([{ role: 'user', content: '旧' }, { role: 'assistant', content: '旧答' }]);
  assert.deepEqual(legacy.map((m) => m._mid), ['m-1', 'm-2']);
});

test('编辑/截断：截断后旧消息仍在原文；新追加消息进入活动行', async () => {
  const dir = await tempDir('myagent-conv2-');
  const sid = 's2';
  writeKernelHistory(dir, sid, [
    { role: 'user', content: 'u1' }, { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' }, { role: 'assistant', content: 'a2' },
    { role: 'user', content: 'u3' }, { role: 'assistant', content: 'a3' },
  ]);
  const result = await truncateLine({ memberDir: dir, sessionId: sid, fromMessageId: 'm-5', reason: 'edit' });
  assert.equal(result.ok, true);
  assert.equal(result.removedActive, 2);
  assert.equal(result.remainingActive, 4);
  // 原文只追加：一条不少
  assert.equal(loadHistory(dir, sid).length, 6);
  let active = loadActiveLine(dir, sid);
  assert.deepEqual(active.ids, ['m-1', 'm-2', 'm-3', 'm-4']);
  // 截断后追加新消息（模拟编辑后的新轮次）：新消息进活动行
  writeKernelHistory(dir, sid, [{ role: 'user', content: 'u3-改' }, { role: 'assistant', content: 'a3-新' }]);
  active = loadActiveLine(dir, sid);
  assert.deepEqual(active.ids, ['m-1', 'm-2', 'm-3', 'm-4', 'm-7', 'm-8']);
  assert.equal(active.messages[4].content, 'u3-改');
  // 控制日志有记录
  const state = loadConversation(dir, sid);
  assert.equal(state.lines.main.baseRefs.length, 4);
  assert.equal(state.lines.main.startIndex, 6);
  // 再次截断到 m-3：baseRefs 变成 m-1,m-2；之后追加继续进活动行
  await truncateLine({ memberDir: dir, sessionId: sid, fromMessageId: 'm-3', reason: 'edit' });
  active = loadActiveLine(dir, sid);
  assert.deepEqual(active.ids, ['m-1', 'm-2']);
  writeKernelHistory(dir, sid, [{ role: 'user', content: 'u2-改' }]);
  active = loadActiveLine(dir, sid);
  assert.deepEqual(active.ids, ['m-1', 'm-2', 'm-9']);
});

test('删除最近一轮：移除最后一条用户消息及之后的助手/工具消息，原文不动', async () => {
  const dir = await tempDir('myagent-conv3-');
  const sid = 's3';
  writeKernelHistory(dir, sid, [
    { role: 'user', content: 'u1' }, { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '结果' },
    { role: 'assistant', content: 'a2' },
  ]);
  const result = await deleteLastTurn({ memberDir: dir, sessionId: sid });
  assert.equal(result.removedUserMessageId, 'm-3');
  assert.equal(loadHistory(dir, sid).length, 6, '原文一条不少');
  const active = loadActiveLine(dir, sid);
  assert.deepEqual(active.ids, ['m-1', 'm-2']);
  await assert.rejects(() => deleteLastTurn({ memberDir: dir, sessionId: 's3-empty' }), /NO_TURN_TO_DELETE/);
});

test('分支：子行继承 fork 点前的活动前缀，父子之后各自追加互不可见', async () => {
  const dir = await tempDir('myagent-conv4-');
  const sid = 's4';
  writeKernelHistory(dir, sid, [
    { role: 'user', content: 'u1' }, { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' }, { role: 'assistant', content: 'a2' },
  ]);
  const branch = await createBranch({ memberDir: dir, sessionId: sid, fromMessageId: 'm-2', title: '方案 B' });
  assert.equal(branch.parentLineId, 'main');
  assert.equal(branch.forkIndex, 2);
  let state = loadConversation(dir, sid);
  assert.equal(state.activeLineId, branch.lineId);
  // 子分支继续对话：消息带 _line = 分支 id
  writeKernelHistory(dir, sid, [{ role: 'user', content: 'b-u' }, { role: 'assistant', content: 'b-a' }], branch.lineId);
  const childActive = loadActiveLine(dir, sid);
  assert.deepEqual(childActive.ids, ['m-1', 'm-2', 'm-5', 'm-6']);
  assert.equal(childActive.messages[2].content, 'b-u');
  // 切回 main：看不到分支里的消息
  await switchLine({ memberDir: dir, sessionId: sid, lineId: 'main' });
  const mainActive = loadActiveLine(dir, sid);
  assert.deepEqual(mainActive.ids, ['m-1', 'm-2', 'm-3', 'm-4']);
  // main 继续追加：不影响分支
  writeKernelHistory(dir, sid, [{ role: 'user', content: 'm-u3' }, { role: 'assistant', content: 'm-a3' }], 'main');
  assert.deepEqual(loadActiveLine(dir, sid).ids, ['m-1', 'm-2', 'm-3', 'm-4', 'm-7', 'm-8']);
  const childAgain = loadActiveLine(dir, sid, { lineId: branch.lineId });
  assert.deepEqual(childAgain.ids, ['m-1', 'm-2', 'm-5', 'm-6'], '分支看不到 main 后续消息');
  // 删除分支（不物理删除原文）
  const removed = await deleteLine({ memberDir: dir, sessionId: sid, lineId: branch.lineId });
  assert.equal(removed.activeLineId, 'main');
  state = loadConversation(dir, sid);
  assert.equal(state.lines[branch.lineId].status, 'deleted');
  await assert.rejects(() => deleteLine({ memberDir: dir, sessionId: sid, lineId: 'main' }), /LINE_MAIN_PROTECTED/);
  await assert.rejects(() => switchLine({ memberDir: dir, sessionId: sid, lineId: branch.lineId }), /LINE_NOT_FOUND/);
});

test('上下文块对齐：仍连续则更新位置，被截断则失效（不删块、不改原文）', async () => {
  const dir = await tempDir('myagent-conv5-');
  const sid = 's5';
  const messages = [];
  for (let i = 0; i < 8; i += 1) messages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `m${i + 1}` });
  writeKernelHistory(dir, sid, messages);
  // 写入一个折叠块（覆盖 m-1..m-4）
  const state = readContextState(dir, sid);
  state.blocks.push({
    blockId: 'blk-1', branchId: 'main', fromId: 'm-1', toId: 'm-4', fromIndex: 0, toIndex: 3, messageCount: 4,
    summary: '摘要', folded: true, sourceRef: { fromIndex: 0, toIndex: 3 },
  });
  writeContextState(dir, sid, state);

  // 在 m-7 处截断：m-1..m-4 仍连续存在 → 块仍有效，位置不变
  await truncateLine({ memberDir: dir, sessionId: sid, fromMessageId: 'm-7', reason: 'edit' });
  let active = loadActiveLine(dir, sid);
  let rec = await reconcileContextForLine({ memberDir: dir, sessionId: sid, lineId: 'main', messages: active.messages });
  assert.equal(rec.ok, true);
  let ctx = readContextState(dir, sid);
  let block = ctx.blocks.find((b) => b.blockId === 'blk-1');
  assert.equal(block.folded, true);
  assert.equal(block.fromIndex, 0);
  assert.equal(block.toIndex, 3);
  const projected = projectMessages(active.messages, ctx, 'main');
  assert.equal(projected[0].content.includes('摘要'), true, '块仍参与投影');

  // 在 m-3 处截断：块覆盖的 m-3/m-4 被截掉 → 块失效（folded=false, invalidated=true），但保留在状态里
  await truncateLine({ memberDir: dir, sessionId: sid, fromMessageId: 'm-3', reason: 'edit' });
  active = loadActiveLine(dir, sid);
  await reconcileContextForLine({ memberDir: dir, sessionId: sid, lineId: 'main', messages: active.messages });
  ctx = readContextState(dir, sid);
  block = ctx.blocks.find((b) => b.blockId === 'blk-1');
  assert.equal(block.folded, false);
  assert.equal(block.invalidated, true);
  assert.equal(block.invalidatedReason, 'line_changed');
  const after = projectMessages(active.messages, ctx, 'main');
  assert.ok(!after.some((m) => String(m.content ?? '').includes('摘要')), '失效块不再进入投影');
});

test('ensureContextBranch：分支与 Context State 对齐，forkIndex 之前的父块可继承', async () => {
  const dir = await tempDir('myagent-conv6-');
  const sid = 's6';
  writeKernelHistory(dir, sid, [
    { role: 'user', content: 'u1' }, { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' }, { role: 'assistant', content: 'a2' },
  ]);
  const state = readContextState(dir, sid);
  state.blocks.push({ blockId: 'blk-pre', branchId: 'main', fromId: 'm-1', toId: 'm-2', fromIndex: 0, toIndex: 1, messageCount: 2, summary: '早前摘要', folded: true, sourceRef: { fromIndex: 0, toIndex: 1 } });
  writeContextState(dir, sid, state);
  const branch = await createBranch({ memberDir: dir, sessionId: sid, fromMessageId: 'm-2' });
  await ensureContextBranch({ memberDir: dir, sessionId: sid, lineId: branch.lineId, parentLineId: 'main', forkIndex: branch.forkIndex });
  const ctx = readContextState(dir, sid);
  assert.equal(ctx.branchId, branch.lineId);
  assert.ok(ctx.branches[branch.lineId]);
  assert.equal(ctx.branches[branch.lineId].forkIndex, 2);
  // 子行活动消息 = m-1,m-2；父块（toIndex 1 < forkIndex 2）可继承
  const childActive = loadActiveLine(dir, sid);
  const projected = projectMessages(childActive.messages, ctx, branch.lineId);
  assert.ok(projected.some((m) => String(m.content ?? '').includes('早前摘要')));
  // main 分支投影不受影响
  const mainActive = loadActiveLine(dir, sid, { lineId: 'main' });
  assert.ok(projectMessages(mainActive.messages, ctx, 'main').some((m) => String(m.content ?? '').includes('早前摘要')));
});

test('API 集成：截断/删除最近一轮/重新生成/分支/切换（transcript 视图备份，原文保留）', async () => {
  home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-conv-api-'));
  dirs.push(home);
  process.env.MY_AGENT_HOME = home;
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  await fsp.writeFile(path.join(home, 'models.json'), JSON.stringify({ default: { provider: 'p', model: 'm' }, providers: { p: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'k', models: [{ id: 'm', contextWindow: 20000, maxTokens: 1000 }] } } }), 'utf8');
  store = await import('../server/store.mjs');
  api = await import('../server/api.mjs');
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await api.handleApi(req, res, url);
    if (!handled) { res.writeHead(404); res.end('{}'); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  const member = store.createMember({ name: '会话操作委员' });
  const session = store.createSession(member, '会话操作测试');
  const dir = store.memberDir(member.id);
  // 两轮对话（kernel 原文 + transcript 视图）
  writeKernelHistory(dir, session.id, [{ role: 'user', content: '第一问' }, { role: 'assistant', content: '第一答' }]);
  writeKernelHistory(dir, session.id, [{ role: 'user', content: '第二问' }, { role: 'assistant', content: '第二答' }]);
  store.appendTranscript(member.id, session.id, { role: 'user', text: '第一问', messageId: 'm-1' });
  store.appendTranscript(member.id, session.id, { role: 'assistant', text: '第一答', messageId: 'm-2', fromMessageId: 'm-1' });
  store.appendTranscript(member.id, session.id, { role: 'user', text: '第二问', messageId: 'm-3' });
  store.appendTranscript(member.id, session.id, { role: 'assistant', text: '第二答', messageId: 'm-4', fromMessageId: 'm-3' });

  const request = async (method, pathname, body) => {
    const res = await fetch(`${base}${pathname}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    return { status: res.status, data };
  };

  // GET conversation
  let conv = await request('GET', `/api/members/${member.id}/sessions/${session.id}/conversation`);
  assert.equal(conv.status, 200);
  assert.equal(conv.data.activeLineId, 'main');
  assert.equal(conv.data.lines.length, 1);

  // 截断到第二问：transcript 只剩第一轮；原文 4 条不变；有备份
  let res = await request('POST', `/api/members/${member.id}/sessions/${session.id}/conversation/truncate`, { fromMessageId: 'm-3', reason: 'edit' });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.transcript.dropped, 2);
  assert.equal(res.data.transcript.kept, 2);
  assert.ok(res.data.transcript.backup, '改视图前有备份');
  assert.equal(loadHistory(dir, session.id).length, 4, 'kernel 原文只追加');
  let transcript = store.readTranscript(member.id, session.id, 100);
  assert.deepEqual(transcript.map((e) => e.text), ['第一问', '第一答']);

  // 模拟编辑重发后的新消息（带 line main）
  writeKernelHistory(dir, session.id, [{ role: 'user', content: '第二问（改）' }, { role: 'assistant', content: '第二答（新）' }]);
  store.appendTranscript(member.id, session.id, { role: 'user', text: '第二问（改）', messageId: 'm-5' });
  store.appendTranscript(member.id, session.id, { role: 'assistant', text: '第二答（新）', messageId: 'm-6', fromMessageId: 'm-5' });

  // 删除最近一轮：回到第一轮
  res = await request('POST', `/api/members/${member.id}/sessions/${session.id}/conversation/delete-last-turn`, {});
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.removedMessageId, 'm-5');
  transcript = store.readTranscript(member.id, session.id, 100);
  assert.deepEqual(transcript.map((e) => e.text), ['第一问', '第一答']);

  // 重新生成：没有用户消息可重发时 400；恢复一条后成功并返回文本
  writeKernelHistory(dir, session.id, [{ role: 'user', content: '第三问' }, { role: 'assistant', content: '第三答' }]);
  store.appendTranscript(member.id, session.id, { role: 'user', text: '第三问', messageId: 'm-7' });
  store.appendTranscript(member.id, session.id, { role: 'assistant', text: '第三答', messageId: 'm-8', fromMessageId: 'm-7' });
  res = await request('POST', `/api/members/${member.id}/sessions/${session.id}/conversation/regenerate`, {});
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.text, '第三问');
  assert.equal(res.data.fromMessageId, 'm-7');
  transcript = store.readTranscript(member.id, session.id, 100);
  assert.deepEqual(transcript.map((e) => e.text), ['第一问', '第一答']);

  // 分支：从 m-1 建分支 → 活动行切换，Context State 分支对齐
  res = await request('POST', `/api/members/${member.id}/sessions/${session.id}/conversation/branch`, { fromMessageId: 'm-1', title: '分支 A' });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const lineId = res.data.lineId;
  assert.match(lineId, /^b-/);
  conv = await request('GET', `/api/members/${member.id}/sessions/${session.id}/conversation`);
  assert.equal(conv.data.activeLineId, lineId);
  assert.equal(conv.data.lines.length, 2);
  const ctxState = readContextState(dir, session.id);
  assert.equal(ctxState.branchId, lineId);
  assert.ok(ctxState.branches[lineId]);
  // 切回 main
  res = await request('POST', `/api/members/${member.id}/sessions/${session.id}/conversation/switch`, { lineId: 'main' });
  assert.equal(res.status, 200);
  assert.equal(loadConversation(dir, session.id).activeLineId, 'main');
  // 删除分支
  res = await request('POST', `/api/members/${member.id}/sessions/${session.id}/conversation/delete-line`, { lineId });
  assert.equal(res.status, 200);
  assert.equal(loadConversation(dir, session.id).lines[lineId].status, 'deleted');

  // 未知操作 / 缺参数
  res = await request('POST', `/api/members/${member.id}/sessions/${session.id}/conversation/nope`, {});
  assert.equal(res.status, 404);
  res = await request('POST', `/api/members/${member.id}/sessions/${session.id}/conversation/truncate`, {});
  assert.equal(res.status, 400);
});
