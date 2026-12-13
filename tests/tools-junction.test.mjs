// 写边界：除了路径前缀，还要看真实路径。
// 在授权目录里放一个指向外面的 junction（Windows 的目录链接），字符串前缀看起来还在里面，
// 实际落盘到别处——这类越权必须挡住。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createFileTools } from '../kernel/tools.mjs';

const execFileP = promisify(execFile);
const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function roots() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-junction-'));
  dirs.push(base);
  const inside = path.join(base, 'inside');
  const outside = path.join(base, 'outside');
  await fs.mkdir(inside, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  return { base, inside, outside };
}

test('普通路径：授权目录内可写，外面被拒', async () => {
  const { inside, outside } = await roots();
  const tools = createFileTools({ writeRoot: inside, writeRoots: [inside], memberDir: inside, getSessionId: () => '' });
  const write = tools.find((tool) => tool.name === 'write');
  const ok = await write.execute({ file_path: path.join(inside, 'ok.txt'), content: 'fine' });
  assert.match(ok, /已新建/);
  await assert.rejects(() => write.execute({ file_path: path.join(outside, 'no.txt'), content: 'x' }), /WRITE_OUTSIDE/);
  await assert.rejects(() => write.execute({ file_path: path.join(inside, '..', 'outside', 'no2.txt'), content: 'x' }), /WRITE_OUTSIDE/);
});

test('目录 junction：链接指到外面时写入被拒', async (t) => {
  const { inside, outside } = await roots();
  const link = path.join(inside, 'link');
  try {
    // /J 建目录联接不需要管理员权限；失败就跳过（不同 Windows 权限下可能建不了）
    await execFileP('cmd', ['/c', 'mklink', '/J', link, outside], { windowsHide: true });
  } catch {
    t.skip('这台机器建不了 junction，跳过');
    return;
  }
  const tools = createFileTools({ writeRoot: inside, writeRoots: [inside], memberDir: inside, getSessionId: () => '' });
  const write = tools.find((tool) => tool.name === 'write');
  await assert.rejects(
    () => write.execute({ file_path: path.join(link, 'escaped.txt'), content: 'x' }),
    /WRITE_OUTSIDE/,
  );
  const edit = tools.find((tool) => tool.name === 'edit');
  await assert.rejects(
    () => edit.execute({ file_path: path.join(link, 'escaped.txt'), oldText: 'a', newText: 'b' }),
    /EDIT_OUTSIDE/,
  );
});
