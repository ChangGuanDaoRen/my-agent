// 测试用假 MCP：起一个孙进程后什么都不回，用来验证超时后整棵进程树都被结束。
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
const pidFile = process.env.PID_FILE;
if (pidFile) {
  try { fs.writeFileSync(pidFile, JSON.stringify({ self: process.pid, child: grandchild.pid }), 'utf8'); } catch { /* ignore */ }
}
setInterval(() => {}, 1000);
