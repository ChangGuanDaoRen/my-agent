// A档工具测试：read 二进制与分段、write 原子与覆盖、edit diff 与 CRLF、grep/glob。
// 跑法：node --test tests/
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFileTools } from '../kernel/tools.mjs';

const sandboxes = [];
async function sandbox() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-tools-'));
  sandboxes.push(dir);
  const tools = createFileTools({ writeRoot: dir, memberDir: dir });
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  return { dir, byName };
}

after(async () => {
  for (const dir of sandboxes) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

test('read：行号、总行数、续读提示', async () => {
  const { dir, byName } = await sandbox();
  const file = path.join(dir, 'a.txt');
  await fs.writeFile(file, Array.from({ length: 600 }, (_, i) => `第${i + 1}行`).join('\n'), 'utf8');

  const first = await byName.read.execute({ file_path: file });
  assert.match(first.split('\n')[0], /共 600 行；本次第 1-400 行/);
  assert.match(first, /1: 第1行/);
  assert.match(first, /还有 200 行；接着读用 offset=401/);

  const second = await byName.read.execute({ file_path: file, offset: 590, limit: 20 });
  assert.match(second, /第 590-600 行/);
  assert.match(second, /590: 第590行/);
  assert.doesNotMatch(second, /还有/);
});

test('read：offset 超出末尾时给出范围而不是负数区间', async () => {
  const { dir, byName } = await sandbox();
  const file = path.join(dir, 'short.txt');
  await fs.writeFile(file, 'a\nb\n', 'utf8');
  const out = await byName.read.execute({ file_path: file, offset: 99 });
  assert.match(out, /共 2 行；offset=99 超出末尾/);
});

test('read：二进制文件拒读', async () => {
  const { dir, byName } = await sandbox();
  const file = path.join(dir, 'bin.dat');
  await fs.writeFile(file, Buffer.from([0x41, 0x00, 0x42, 0x43]));
  await assert.rejects(() => byName.read.execute({ file_path: file }), /READ_BINARY/);
});

test('write：新建与覆盖回显旧大小', async () => {
  const { dir, byName } = await sandbox();
  const file = path.join(dir, 'w.txt');
  const created = await byName.write.execute({ file_path: file, content: 'abc' });
  assert.match(created, /已新建/);
  assert.match(created, /3 字节/);

  const overwritten = await byName.write.execute({ file_path: file, content: 'abcdefgh' });
  assert.match(overwritten, /已覆盖/);
  assert.match(overwritten, /旧 3 字节 → 新 8 字节/);
  assert.equal(await fs.readFile(file, 'utf8'), 'abcdefgh');
});

test('write：越界拒绝', async () => {
  const { byName } = await sandbox();
  await assert.rejects(
    () => byName.write.execute({ file_path: 'C:/Windows/not-allowed.txt', content: 'x' }),
    /WRITE_OUTSIDE/,
  );
});

test('edit：替换并返回 diff', async () => {
  const { dir, byName } = await sandbox();
  const file = path.join(dir, 'e.md');
  await fs.writeFile(file, ['第一行', '第二行 old', '第三行'].join('\n'), 'utf8');
  const out = await byName.edit.execute({ file_path: file, oldText: '第二行 old', newText: '第二行 new' });
  assert.match(out, /已替换 1 处/);
  assert.match(out, /@@ 第 2 行 @@/);
  assert.match(out, /- 第二行 old/);
  assert.match(out, /\+ 第二行 new/);
  assert.equal(await fs.readFile(file, 'utf8'), ['第一行', '第二行 new', '第三行'].join('\n'));
});

test('edit：newText 里的 $& 按字面写入，不被当成替换模式', async () => {
  const { dir, byName } = await sandbox();
  const file = path.join(dir, 'dollar.txt');
  await fs.writeFile(file, 'before TOKEN after', 'utf8');
  await byName.edit.execute({ file_path: file, oldText: 'TOKEN', newText: '$&$1$$' });
  assert.equal(await fs.readFile(file, 'utf8'), 'before $&$1$$ after');
});

test('edit：锚点不唯一与不存在的提示', async () => {
  const { dir, byName } = await sandbox();
  const file = path.join(dir, 'dup.txt');
  await fs.writeFile(file, 'aaa\naaa\n', 'utf8');
  await assert.rejects(() => byName.edit.execute({ file_path: file, oldText: 'aaa', newText: 'b' }), /EDIT_NOT_UNIQUE/);
  await assert.rejects(() => byName.edit.execute({ file_path: file, oldText: 'zzz', newText: 'b' }), /EDIT_NOT_FOUND/);
});

test('edit：CRLF 文件里用 LF 锚点也能改，写回保持 CRLF', async () => {
  const { dir, byName } = await sandbox();
  const file = path.join(dir, 'crlf.txt');
  await fs.writeFile(file, '第一行\r\n第二行\r\n第三行\r\n', 'utf8');
  const out = await byName.edit.execute({ file_path: file, oldText: '第一行\n第二行', newText: '甲\n乙' });
  assert.match(out, /已替换 1 处/);
  assert.match(out, /按文件原换行写回/);
  assert.match(out, /- 第一行/);
  assert.match(out, /\+ 甲/);
  // 整份文件保持 CRLF，不能把 LF 混进来
  assert.equal(await fs.readFile(file, 'utf8'), '甲\r\n乙\r\n第三行\r\n');
});

test('edit：CRLF 文件里锚点写 CRLF 也能改（逐字命中）', async () => {
  const { dir, byName } = await sandbox();
  const file = path.join(dir, 'crlf2.txt');
  await fs.writeFile(file, 'A\r\nB\r\n', 'utf8');
  const out = await byName.edit.execute({ file_path: file, oldText: 'A\r\nB', newText: 'C\r\nD' });
  assert.match(out, /已替换 1 处/);
  assert.equal(await fs.readFile(file, 'utf8'), 'C\r\nD\r\n');
});

test('edit：CRLF 文件里多行锚点 + all 全部替换并保持 CRLF', async () => {
  const { dir, byName } = await sandbox();
  const file = path.join(dir, 'crlf3.txt');
  await fs.writeFile(file, 'x\r\ny\r\nz\r\nx\r\ny\r\n', 'utf8');
  const out = await byName.edit.execute({ file_path: file, oldText: 'x\ny', newText: 'p\nq', all: true });
  assert.match(out, /已替换 2 处/);
  assert.equal(await fs.readFile(file, 'utf8'), 'p\r\nq\r\nz\r\np\r\nq\r\n');
});

test('edit：换行归一化后仍命不中，报 EDIT_NOT_FOUND 而不是硬说换行问题', async () => {
  const { dir, byName } = await sandbox();
  const file = path.join(dir, 'crlf4.txt');
  await fs.writeFile(file, '第一行\r\n第二行\r\n', 'utf8');
  await assert.rejects(
    () => byName.edit.execute({ file_path: file, oldText: '第一行\n不存在', newText: 'x' }),
    /EDIT_NOT_FOUND/,
  );
});

test('grep：正则与文件名过滤', async () => {
  const { dir, byName } = await sandbox();
  await fs.mkdir(path.join(dir, 'sub'), { recursive: true });
  await fs.writeFile(path.join(dir, 'a.md'), 'hello world\nsecond\n', 'utf8');
  await fs.writeFile(path.join(dir, 'b.txt'), 'hello txt\n', 'utf8');
  await fs.writeFile(path.join(dir, 'sub', 'c.md'), 'HELLO upper\n', 'utf8');

  const onlyMd = await byName.grep.execute({ pattern: 'hello', path: dir, glob: '*.md' });
  assert.match(onlyMd, /a\.md:1: hello world/);
  assert.doesNotMatch(onlyMd, /b\.txt/);

  const insensitive = await byName.grep.execute({ pattern: 'hello', path: dir, ignore_case: true });
  assert.match(insensitive, /c\.md:1: HELLO upper/);
});

test('glob：** 递归与上限', async () => {
  const { dir, byName } = await sandbox();
  await fs.mkdir(path.join(dir, 'src', 'deep'), { recursive: true });
  await fs.writeFile(path.join(dir, 'src', 'x.mjs'), '', 'utf8');
  await fs.writeFile(path.join(dir, 'src', 'deep', 'y.mjs'), '', 'utf8');
  await fs.writeFile(path.join(dir, 'src', 'z.txt'), '', 'utf8');

  const out = await byName.glob.execute({ pattern: '**/*.mjs', path: dir });
  assert.match(out, /找到 2 个/);
  assert.match(out, /x\.mjs/);
  assert.match(out, /y\.mjs/);
  assert.doesNotMatch(out, /z\.txt/);
});

test('remember：MCP 场景下用隐藏的 session_id 记来源', async () => {
  const { dir, byName } = await sandbox();
  await byName.remember.execute({ text: '测试来源会话', type: '事实', session_id: 's-test-1' });
  const inbox = await fs.readFile(path.join(dir, 'memory', 'inbox.jsonl'), 'utf8');
  assert.match(inbox, /"sessionId":"s-test-1"/);
});

test('glob 与 grep 跳过 node_modules', async () => {
  const { dir, byName } = await sandbox();
  await fs.mkdir(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
  await fs.writeFile(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'needle\n', 'utf8');
  const out = await byName.grep.execute({ pattern: 'needle', path: dir });
  assert.match(out, /没有匹配/);
});
