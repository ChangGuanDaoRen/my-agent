// P1-5：管理员进程启动/终止不再同步阻塞事件循环（spawn 异步，不出现 spawnSync）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { killProcessTree } from '../server/elevation.mjs';

test('elevation 源码不再调用 spawnSync', () => {
  const source = fs.readFileSync(new URL('../server/elevation.mjs', import.meta.url), 'utf8');
  assert.equal(/\bspawnSync\s*\(/.test(source), false);
  assert.match(source, /from 'node:child_process'/);
  assert.match(source, /\bspawn\(/);
});

test('killProcessTree 使用异步子进程：等待 taskkill 期间事件循环仍可调度定时器', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 20);
  try {
    const result = await killProcessTree(child.pid, {
      graceMs: 2500,
      taskkillTimeoutMs: 1000,
      spawnKill: async () => {
        await new Promise((resolve) => setTimeout(resolve, 220));
        try { process.kill(child.pid, 'SIGKILL'); } catch { /* 已退 */ }
        return { status: 0 };
      },
    });
    assert.equal(result.exited, true, '必须等目标进程确实退出才返回 exited');
    assert.equal(result.ok, true);
    assert.ok(ticks >= 4, `等待期间定时器应持续运行（实际 ${ticks} 次），不能阻塞事件循环`);
  } finally {
    clearInterval(timer);
    try { child.kill(); } catch { /* 已退 */ }
  }
});

test('killProcessTree 异步启动失败（错误/UAC 取消）明确返回未退出，不假报成功', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const result = await killProcessTree(child.pid, {
      graceMs: 120,
      spawnKill: async () => ({ status: 1, error: new Error('mock UAC cancelled') }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.exited, false);
    assert.match(String(result.taskkill?.error ?? ''), /mock UAC cancelled/);
  } finally {
    try { child.kill(); } catch { /* 已退 */ }
  }
});
