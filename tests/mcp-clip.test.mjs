// 大结果的裁剪与落盘：Agent 上下文里只留头尾，全文进 temp，按需再读。
// 验的是「不把整段大输出塞进上下文」，以及中文不许被切出半个字符。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { clipToBytes, textOf } from '../kernel/mcp.mjs';

test('clipToBytes：不超限原样返回；超限保留头尾并给出省略字节数', () => {
  const short = '短短一段';
  assert.deepEqual(clipToBytes(short, 1000), { text: short, clipped: false, bytes: Buffer.byteLength(short) });

  const long = '开头' + '中'.repeat(5000) + '结尾';
  const out = clipToBytes(long, 600);
  assert.equal(out.clipped, true);
  assert.ok(out.text.startsWith('开头'));
  assert.ok(out.text.endsWith('结尾'));
  assert.match(out.text, /中间省略 \d+ 字节/);
  // 裁剪后不许出现替换字符（半个汉字被切开的样子）
  assert.ok(!out.text.includes('\uFFFD'), '裁剪不能切出半个字符');
  assert.equal(out.bytes, Buffer.byteLength(long));
});

test('textOf：结构化内容优先；超限时全文落盘并给出路径', async () => {
  const big = { items: Array.from({ length: 3000 }, (_, i) => ({ i, text: '行'.repeat(20) })) };
  const body = await textOf({ content: [], structuredContent: big }, { serverName: 'my-workshop', toolName: 'result' });
  // 返回的是文本通道（带提示），不是整段 JSON
  assert.ok(body.length < 100 * 1024 + 4096);
  const match = /全文在 (.*?)；/.exec(body);
  assert.ok(match, `要给出全文路径：${body.slice(-200)}`);
  const saved = match[1];
  const raw = await fs.readFile(saved, 'utf8');
  assert.equal(JSON.parse(raw).items.length, 3000);
  await fs.rm(saved, { force: true });
});

test('textOf：小结果原样返回，不落盘不啰嗦', async () => {
  const value = await textOf({ content: [{ type: 'text', text: '{"a":1}' }] });
  assert.equal(value, '{"a":1}');
});

test('textOf：工具级错误抛出来，带 code 与建议', async () => {
  await assert.rejects(
    () => textOf({ isError: true, structuredContent: { error: { code: 'PATH_OUTSIDE_WORKSHOP', hint: '把文件放进车间' } }, content: [] }),
    /MCP_TOOL_ERROR:PATH_OUTSIDE_WORKSHOP.*建议：把文件放进车间/s,
  );
});
