// 第二版 2档测试：重复检测指纹、事件写入与回读、历史只读 role 行。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeArgs, callFingerprint } from '../kernel/agent.mjs';
import { appendHistory, appendEvent, loadHistory, loadEvents } from '../kernel/session.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function sandbox() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-session-'));
  dirs.push(dir);
  return dir;
}

test('指纹：时间戳字段与运算值被归一化', () => {
  const a = callFingerprint('read', JSON.stringify({ file_path: 'C:/a.md', at: '2026-12-12T01:02:03Z' }));
  const b = callFingerprint('read', JSON.stringify({ file_path: 'C:/a.md', at: '2026-12-12T09:09:09Z' }));
  assert.equal(a, b);

  const c = callFingerprint('read', JSON.stringify({ file_path: 'C:/a.md', timestamp: 111 }));
  const d = callFingerprint('read', JSON.stringify({ file_path: 'C:/a.md', timestamp: 999 }));
  assert.equal(c, d);
});

test('指纹：字符串里的 ISO 时间也被替换', () => {
  const out = normalizeArgs('开始 2026-12-12T01:02:03Z 结束');
  assert.equal(out, '开始 <time> 结束');
});

test('指纹：参数顺序不影响结果', () => {
  const a = callFingerprint('edit', JSON.stringify({ file: 'x', old: 'a', new: 'b' }));
  const b = callFingerprint('edit', JSON.stringify({ new: 'b', old: 'a', file: 'x' }));
  assert.equal(a, b);
});

test('指纹：长参数只有前 300 字相同也不能算重复', () => {
  const prefix = '很长的内容'.repeat(100);
  const a = callFingerprint('write', JSON.stringify({ file: 'x', content: `${prefix}甲` }));
  const b = callFingerprint('write', JSON.stringify({ file: 'x', content: `${prefix}乙` }));
  assert.notEqual(a, b);
});

test('事件：appendEvent 写入后可回读，且不污染模型历史', async () => {
  const dir = await sandbox();
  const sid = 's-test';
  await appendHistory(dir, sid, [{ role: 'user', content: '你好' }, { role: 'assistant', content: '在' }]);
  appendEvent(dir, sid, { type: 'turn/start', turn: 1 });
  appendEvent(dir, sid, { type: 'tool/result', callId: 'c1', tool: 'read', status: 'completed', bytes: 12 });
  appendEvent(dir, sid, { type: 'turn/end', reason: 'completed', durationMs: 100, usage: { total_tokens: 5 } });

  const history = loadHistory(dir, sid);
  assert.equal(history.length, 2);
  assert.deepEqual(history.map((item) => item.role), ['user', 'assistant']);

  const events = loadEvents(dir, sid);
  assert.deepEqual(events.map((item) => item.type), ['turn/start', 'tool/result', 'turn/end']);
  assert.equal(events[2].durationMs, 100);
  assert.equal(events[2].usage.total_tokens, 5);
  assert.ok(events[0].at, '事件应带时间戳');
});

test('事件：写失败不影响主流程', async () => {
  // 不能靠「不存在的盘符」（Z: 只在 Windows 上真的不可写；Linux 上 'Z:/x' 只是个相对目录，
  // mkdir 会成功，事件真的写进去，这条断言就失效——CI 的 Ubuntu job 就是这么红的）。
  // 做法：先建一个真实文件，再往它下面写——两个平台上都必然失败（不是目录）。
  const dir = await sandbox();
  const blocker = path.join(dir, 'blocker');
  await fs.writeFile(blocker, 'x', 'utf8');
  const impossible = path.join(blocker, 'nested');
  assert.doesNotThrow(() => appendEvent(impossible, 's', { type: 'turn/start' }));
  assert.deepEqual(loadEvents(impossible, 's'), []);
});

test('压缩摘要：先裁工具结果，但保留其中的绝对路径', async () => {
  const { flattenForSummary } = await import('../kernel/agent.mjs');
  const long = '输出内容'.repeat(300) + ' 成品在 C:/agent/workspace/sample/demo.svg 请验收';
  const text = flattenForSummary([
    { role: 'tool', content: long },
    { role: 'assistant', content: '好', tool_calls: [{ function: { name: 'read' } }] },
  ]);
  assert.ok(text.includes('C:/agent/workspace/sample/demo.svg'), '摘要要保留路径');
  assert.ok(text.length < 1200, `工具结果应先被裁短，实际 ${text.length}`);
  assert.match(text, /\[调用 read\]/);
});

test('跨会话检索：按关键词命中会话与角色', async () => {
  const dir = await sandbox();
  await appendHistory(dir, 's1', [
    { role: 'user', content: '手机端适配的问题' },
    { role: 'assistant', content: '先量视口再改' },
  ]);
  await appendHistory(dir, 's2', [{ role: 'user', content: '别的话题' }]);
  const { searchSessions } = await import('../kernel/session.mjs');
  const hits = searchSessions(dir, '视口', 10);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].sessionId, 's1');
  assert.equal(hits[0].role, 'assistant');
  assert.match(hits[0].snippet, /视口/);
  assert.equal(searchSessions(dir, '不存在的词', 10).length, 0);
});
