// 会话历史完整性：序号 checkpoint 不丢号、不重号；半行/坏行/读错误都要报告；并发追加安全。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fss from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendHistory, appendHistoryLocked, loadHistoryReport, historyCounts, sessionFile,
} from '../kernel/session.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });

async function tempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-hist-'));
  dirs.push(dir);
  return dir;
}

test('大规模历史：2000 条消息序号连续唯一；warm checkpoint 之后追加不再全量扫描', async () => {
  const memberDir = await tempDir();
  const sessionId = 's-big';
  const file = sessionFile(memberDir, sessionId);
  fss.mkdirSync(path.dirname(file), { recursive: true });
  const rows = [];
  for (let i = 0; i < 2000; i += 1) rows.push(JSON.stringify({ role: i % 2 === 0 ? 'user' : 'assistant', content: `第 ${i} 条 ${'内容'.repeat(40)}` }));
  fss.writeFileSync(file, `${rows.join('\n')}\n`, 'utf8');

  // 冷启动一次全量扫描（重建 checkpoint）
  const scanStart = Date.now();
  const report = loadHistoryReport(memberDir, sessionId);
  const scanMs = Date.now() - scanStart;
  assert.equal(report.messages.length, 2000);
  assert.equal(report.badLines, 0);

  // 第一次追加会建 checkpoint；之后每次追加只做 stat + append，不再整份读 JSONL
  appendHistory(memberDir, sessionId, [{ role: 'user', content: '第 2000 条' }]);
  const appendStart = Date.now();
  let fullReads = 0;
  const origRead = fss.readFileSync;
  fss.readFileSync = function patched(...args) { fullReads += 1; return origRead.apply(fss, args); };
  try {
    for (let i = 0; i < 10; i += 1) appendHistory(memberDir, sessionId, [{ role: 'assistant', content: `追加 ${i}` }]);
  } finally {
    fss.readFileSync = origRead;
  }
  const appendMs = Date.now() - appendStart;
  assert.equal(fullReads, 0, 'warm checkpoint 之后追加不应再整份读 JSONL');

  const reportAfter = loadHistoryReport(memberDir, sessionId);
  assert.equal(reportAfter.messages.length, 2000 + 11);
  const mids = reportAfter.messages.map((item, index) => item._mid ?? `m-${index + 1}`);
  assert.equal(new Set(mids).size, 2000 + 11, '消息 id 不能重复');
  assert.equal(mids[mids.length - 1], `m-${2000 + 11}`);
  assert.equal(historyCounts(memberDir, sessionId), 2000 + 11);
  assert.ok(appendMs < 5000, `10 次追加不该慢到 ${appendMs}ms`);
});

test('并发追加（appendHistoryLocked）：20 个并发调用不重号', async () => {
  const memberDir = await tempDir();
  const sessionId = 's-concurrent';
  await Promise.all(Array.from({ length: 20 }, (_, i) => appendHistoryLocked(memberDir, sessionId, [{ role: 'user', content: `并发 ${i}` }])));
  const report = loadHistoryReport(memberDir, sessionId);
  assert.equal(report.messages.length, 20);
  const mids = report.messages.map((item) => item._mid);
  assert.equal(new Set(mids).size, 20);
  assert.deepEqual([...mids].sort((a, b) => Number(a.slice(2)) - Number(b.slice(2))), Array.from({ length: 20 }, (_, i) => `m-${i + 1}`));
});

test('不完整末尾行：要报告 partialTail/badLines；追加前自动补换行，新消息进入新的一行', async () => {
  const memberDir = await tempDir();
  const sessionId = 's-partial';
  const file = sessionFile(memberDir, sessionId);
  fss.mkdirSync(path.dirname(file), { recursive: true });
  fss.writeFileSync(file, `${JSON.stringify({ role: 'user', content: '第一条' })}\n{"role":"assistant","content":"写到一半`, 'utf8');

  const report = loadHistoryReport(memberDir, sessionId);
  assert.equal(report.messages.length, 1);
  assert.equal(report.partialTail, true);
  assert.equal(report.badLines, 1);

  appendHistory(memberDir, sessionId, [{ role: 'user', content: '新的这条' }]);
  const after = loadHistoryReport(memberDir, sessionId);
  assert.equal(after.messages.length, 2, '新消息要能读出来');
  assert.equal(after.messages[1].content, '新的这条');
  assert.equal(after.messages[1]._mid, 'm-2', '坏行不占序号');
  assert.equal(after.badLines, 1, '坏行仍然如实报告');
});

test('读取错误不伪装成空历史：readError 如实返回', async () => {
  const memberDir = await tempDir();
  const sessionId = 's-isdir';
  const file = sessionFile(memberDir, sessionId);
  // 用一个同名目录制造读取失败（Windows 上也是 EISDIR/EPERM 类错误）
  fss.mkdirSync(file, { recursive: true });
  const report = loadHistoryReport(memberDir, sessionId);
  assert.ok(report.readError, '要报告读取错误');
  assert.equal(report.messages.length, 0);
});

test('checkpoint 不一致时从 JSONL 重建：外部直接改文件后序号仍接得上', async () => {
  const memberDir = await tempDir();
  const sessionId = 's-rebuild';
  appendHistory(memberDir, sessionId, [{ role: 'user', content: 'a' }]);
  appendHistory(memberDir, sessionId, [{ role: 'assistant', content: 'b' }]);
  // 模拟另一个进程绕过本进程缓存直接追加
  const file = sessionFile(memberDir, sessionId);
  fss.appendFileSync(file, `${JSON.stringify({ role: 'user', content: '外部追加', _mid: 'm-3' })}\n`, 'utf8');
  appendHistory(memberDir, sessionId, [{ role: 'assistant', content: 'c' }]);
  const mids = loadHistoryReport(memberDir, sessionId).messages.map((item) => item._mid);
  assert.equal(new Set(mids).size, mids.length, '不能重号');
  assert.equal(mids[mids.length - 1], 'm-4');
});
