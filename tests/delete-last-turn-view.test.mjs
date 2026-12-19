// 「删除最近一轮」与「截断」只删目标用户消息及其之后，绝不碰更早的轮次。
// 2026-12-18 生产实测：10 条消息点一次「删除最近一轮」只剩 3 条。
// 根因：旧 truncateTranscriptView 把 messageId 解析成 canonical 数字下标再比大小，
// 而视图里 assistant 记录的 messageId 是「这一轮结束时内核最后一条消息的序号」，
// 中间夹着工具消息时远大于本轮用户消息的序号，于是更早的轮次被连带丢掉。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { appendHistory } from '../kernel/session.mjs';

const dirs = [];
const servers = [];
let store;
let api;
let base;

after(async () => {
  for (const s of servers) await new Promise((resolve) => { s.closeAllConnections?.(); s.close(resolve); });
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});

/** 每个用例各起一个临时面板实例；用完必须在 after 里全部关掉，否则事件循环不退出。 */
async function startPanel(home) {
  process.env.MY_AGENT_HOME = home;
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  await fsp.writeFile(path.join(home, 'models.json'), JSON.stringify({
    default: { provider: 'p', model: 'm' },
    providers: { p: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'k', models: [{ id: 'm', contextWindow: 20000, maxTokens: 1000 }] } },
  }), 'utf8');
  store = await import('../server/store.mjs');
  api = await import('../server/api.mjs');
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await api.handleApi(req, res, url);
    if (!handled) { res.writeHead(404); res.end('{}'); }
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
}

test('删除最近一轮：只删最后一轮，assistant 的 messageId 更大也不连带删更早的轮次', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-delturn-'));
  dirs.push(home);
  await startPanel(home);

  const member = store.createMember({ name: '删轮委员' });
  const session = store.createSession(member, '删轮测试');
  const dir = store.memberDir(member.id);

  // 三轮对话，每轮带工具消息：canonical 序号里 assistant 的位置远在 user 之后。
  // 视图里 user 的 messageId 是「发送时内核已有消息数 + 1」，assistant 的是「本轮结束时内核最后一条的序号」。
  const turns = [
    { user: '第一问', assistant: '第一答', userMid: 'm-1', assistantMid: 'm-4' },
    { user: '第二问', assistant: '第二答', userMid: 'm-5', assistantMid: 'm-8' },
    { user: '第三问', assistant: '第三答', userMid: 'm-9', assistantMid: 'm-12' },
  ];
  for (const turn of turns) {
    appendHistory(dir, session.id, [
      { role: 'user', content: turn.user },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '工具结果' },
      { role: 'assistant', content: turn.assistant },
    ], { lineId: 'main' });
    store.appendTranscript(member.id, session.id, { role: 'user', text: turn.user, messageId: turn.userMid });
    store.appendTranscript(member.id, session.id, { role: 'assistant', text: turn.assistant, messageId: turn.assistantMid, fromMessageId: turn.userMid });
  }

  const before = store.readTranscript(member.id, session.id, 100);
  assert.equal(before.length, 6, '三轮共 6 条视图记录');

  const res = await fetch(`${base}/api/members/${member.id}/sessions/${session.id}/conversation/delete-last-turn`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  assert.equal(data.removedMessageId, 'm-9', '删的是第三轮的用户消息');
  assert.equal(data.transcript.matched, true);
  assert.equal(data.transcript.dropped, 2, '只丢第三轮的 2 条');
  assert.equal(data.transcript.kept, 4, '前两轮 4 条必须留下');

  const after1 = store.readTranscript(member.id, session.id, 100);
  assert.deepEqual(after1.map((e) => e.text), ['第一问', '第一答', '第二问', '第二答'],
    '旧实现这里只剩 3 条：第三轮的 assistant messageId=m-12 被当成「≥ 目标」而从更早处开始丢');

  // 再删一次：轮到第二问，仍然只删一轮
  const res2 = await fetch(`${base}/api/members/${member.id}/sessions/${session.id}/conversation/delete-last-turn`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  const data2 = await res2.json();
  assert.equal(data2.removedMessageId, 'm-5');
  assert.equal(data2.transcript.kept, 2);
  const after2 = store.readTranscript(member.id, session.id, 100);
  assert.deepEqual(after2.map((e) => e.text), ['第一问', '第一答']);
});

test('截断：视图里匹配不到目标 messageId 时一条都不动（matched=false），不猜', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-trunc-'));
  dirs.push(home);
  await startPanel(home);

  const member = store.createMember({ name: '截断委员' });
  const session = store.createSession(member, '截断测试');
  const dir = store.memberDir(member.id);
  appendHistory(dir, session.id, [{ role: 'user', content: '第一问' }, { role: 'assistant', content: '第一答' }], { lineId: 'main' });
  appendHistory(dir, session.id, [{ role: 'user', content: '第二问' }, { role: 'assistant', content: '第二答' }], { lineId: 'main' });
  // 视图里的 user 记录故意不带 messageId：匹配不到，就不该动
  store.appendTranscript(member.id, session.id, { role: 'user', text: '第一问' });
  store.appendTranscript(member.id, session.id, { role: 'assistant', text: '第一答' });
  store.appendTranscript(member.id, session.id, { role: 'user', text: '第二问' });
  store.appendTranscript(member.id, session.id, { role: 'assistant', text: '第二答' });

  const res = await fetch(`${base}/api/members/${member.id}/sessions/${session.id}/conversation/truncate`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fromMessageId: 'm-3', reason: 'edit' }),
  });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  assert.equal(data.transcript.matched, false, '匹配不到必须如实报告');
  assert.equal(data.transcript.dropped, 0);
  const view = store.readTranscript(member.id, session.id, 100);
  assert.equal(view.length, 4, '匹配不到就一条都不删');
});
