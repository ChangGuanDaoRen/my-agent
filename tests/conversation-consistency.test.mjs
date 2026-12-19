// 会话行与上下文一致性：截断/分支不切断 tool_calls 与 tool 结果；删父行照顾子行；Conversation State 损坏不静默覆盖。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fss from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendHistory } from '../kernel/session.mjs';
import {
  conversationFile, loadConversation, saveConversation, loadActiveLine, truncateLine, createBranch,
  deleteLine, switchLine, safePrefixLength, blankConversation,
} from '../kernel/conversation.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });

async function tempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-conv-'));
  dirs.push(dir);
  return dir;
}

// 9 条消息：a3 有 c2/c3 两个 tool_call，t2、t3 是它们的两个结果（t3 在 t2 之后）。
function sampleMessages() {
  return [
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 't1' },
    { role: 'assistant', content: 'a2' },
    { role: 'user', content: 'u2' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read', arguments: '{}' } }, { id: 'c3', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: 't2' },
    { role: 'tool', tool_call_id: 'c3', content: 't3' },
    { role: 'assistant', content: 'a4' },
  ];
}

test('safePrefixLength：只有半个 tool 结果的 assistant(tool_calls) 不能被留在前缀末尾', () => {
  const messages = sampleMessages();
  assert.equal(safePrefixLength(messages, 9), 9);
  assert.equal(safePrefixLength(messages, 7), 5, '切在 t2 之前（m-7）会把 a3 留下：要退到 a3 之前（下标 5）');
  assert.equal(safePrefixLength(messages, 8), 8, 't2+t3 都在前缀里时配对完整');
  assert.equal(safePrefixLength(messages, 6), 5, '切在 a3 之前（prefix 到 u2）是完整的');
});

test('truncateLine：切点会把不完整的 tool_calls 一并退掉，并在结果里如实报告', async () => {
  const memberDir = await tempDir();
  const sessionId = 's-trunc';
  appendHistory(memberDir, sessionId, sampleMessages(), { lineId: 'main' });
  const result = await truncateLine({ memberDir, sessionId, fromMessageId: 'm-7', reason: 'regenerate' });
  assert.equal(result.trimmedDangling, 1, '要报告退掉了 1 条');
  assert.equal(result.remainingActive, 5);
  const active = loadActiveLine(memberDir, sessionId);
  assert.deepEqual(active.messages.map((item) => item._mid), ['m-1', 'm-2', 'm-3', 'm-4', 'm-5']);
  const last = active.messages[active.messages.length - 1];
  assert.equal(last.role, 'user');
  assert.equal(last.content, 'u2');
});

test('createBranch：fork 点同样不切断 tool_calls 配对（forkIndex 往后退并如实报告）', async () => {
  const memberDir = await tempDir();
  const sessionId = 's-branch';
  appendHistory(memberDir, sessionId, sampleMessages(), { lineId: 'main' });
  const result = await createBranch({ memberDir, sessionId, fromMessageId: 'm-7', title: '试分支' });
  assert.equal(result.forkIndex, 5);
  assert.equal(result.trimmedDangling, 2);
  assert.equal(result.forkMessageId, 'm-5');
  const active = loadActiveLine(memberDir, sessionId);
  assert.equal(active.lineId, result.lineId);
  assert.equal(active.messages.length, 5);
  assert.equal(active.messages[active.messages.length - 1].content, 'u2');
});

test('deleteLine：删父分支时子分支改挂到父级的父级，子分支仍然可用', async () => {
  const memberDir = await tempDir();
  const sessionId = 's-del';
  appendHistory(memberDir, sessionId, sampleMessages(), { lineId: 'main' });
  const child = await createBranch({ memberDir, sessionId, fromMessageId: 'm-4', title: 'child' });
  // 在 child 上再建一个分支
  const grand = await createBranch({ memberDir, sessionId, fromMessageId: 'm-4', title: 'grand' });
  assert.equal(grand.parentLineId, child.lineId);
  const removed = await deleteLine({ memberDir, sessionId, lineId: child.lineId });
  assert.deepEqual(removed.reparented, [grand.lineId]);
  const state = loadConversation(memberDir, sessionId);
  assert.equal(state.lines[grand.lineId].parentLineId, 'main');
  assert.equal(state.lines[child.lineId].status, 'deleted');
  const switched = await switchLine({ memberDir, sessionId, lineId: grand.lineId });
  assert.equal(switched.lineId, grand.lineId);
});

test('Conversation State 损坏：读取带 corrupt 标记，写入/截断被拒绝，原文件保留', async () => {
  const memberDir = await tempDir();
  const sessionId = 's-corrupt-conv';
  appendHistory(memberDir, sessionId, sampleMessages(), { lineId: 'main' });
  const file = conversationFile(memberDir, sessionId);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '{ not json', 'utf8');

  const state = loadConversation(memberDir, sessionId);
  assert.ok(state.corrupt, '要带 corrupt 标记');

  let error = null;
  try { await truncateLine({ memberDir, sessionId, fromMessageId: 'm-5' }); } catch (caught) { error = caught; }
  assert.equal(error?.code, 'CONVERSATION_CORRUPT');
  let saveError = null;
  try { saveConversation(memberDir, sessionId, blankConversation(sessionId)); } catch (caught) { saveError = caught; }
  assert.equal(saveError?.code, 'CONVERSATION_CORRUPT');
  assert.equal(fss.readFileSync(file, 'utf8'), '{ not json', '原文件不能被覆盖');
});
