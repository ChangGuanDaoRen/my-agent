// 附件读取：上传成功 ≠ 模型读到了内容。
// 以前 fileTextNote 按「原文件名 + .txt」找文件（报告.md.txt），而上传存的是 file-xxx.md，
// 所以 TXT、MD、CSV、JSON 全部被当成「没有可提取的文字」。这里验真实路径拼对了。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const HOME = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-attach-'));
process.env.MY_AGENT_HOME = HOME;
const UPLOADS = path.join(HOME, 'data', 'uploads');
await fs.mkdir(UPLOADS, { recursive: true });

after(async () => {
  await fs.rm(HOME, { recursive: true, force: true }).catch(() => {});
});

const { fileTextNote } = await import('../kernel/agent.mjs');

test('TXT、MD、CSV、JSON 直接读内容进上下文', async () => {
  await fs.writeFile(path.join(UPLOADS, 'file-a.txt'), '这是 TXT 的内容', 'utf8');
  await fs.writeFile(path.join(UPLOADS, 'file-b.md'), '# 标题\n正文一段', 'utf8');
  await fs.writeFile(path.join(UPLOADS, 'file-c.csv'), 'a,b\n1,2', 'utf8');
  await fs.writeFile(path.join(UPLOADS, 'file-d.json'), '{"k":"v"}', 'utf8');
  const note = fileTextNote([
    { name: 'file-a.txt' }, { name: 'file-b.md' }, { name: 'file-c.csv' }, { name: 'file-d.json' },
  ]);
  assert.match(note, /这是 TXT 的内容/);
  assert.match(note, /正文一段/);
  assert.match(note, /1,2/);
  assert.match(note, /"k":"v"/);
});

test('PDF 读 pdftotext 生成的 .txt；没转出文字要说清楚', async () => {
  await fs.writeFile(path.join(UPLOADS, 'file-e.pdf.txt'), 'PDF 转出来的文字', 'utf8');
  const ok = fileTextNote([{ name: 'file-e.pdf' }]);
  assert.match(ok, /PDF 转出来的文字/);

  const missing = fileTextNote([{ name: 'file-f.pdf' }]);
  assert.match(missing, /PDF 没有转出文字/);
  assert.match(missing, /不要假装读过/);
});

test('Office 格式明确说提不出文字，不假装模型看过', async () => {
  const note = fileTextNote([{ name: 'file-g.docx' }, { name: 'file-h.xlsx' }]);
  assert.match(note, /docx.*不能可靠提取文字/);
  assert.match(note, /xlsx.*不能可靠提取文字/);
});

test('图片不进文字说明（走 image_url），未知格式也不乱读二进制', async () => {
  const note = fileTextNote([{ name: 'file-i.png', isImage: true }, { name: 'file-j.bin' }]);
  assert.doesNotMatch(note, /file-i\.png/);
  assert.match(note, /file-j\.bin/);
  assert.match(note, /不能当文本读/);
});
