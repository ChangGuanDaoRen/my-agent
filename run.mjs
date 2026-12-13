#!/usr/bin/env node
// 命令行入口：把参数原样交给我们自己的内核（kernel/main.mjs）。
// 面板不走这里，它直接 spawn kernel/main.mjs；这个文件只是让
//   node run.mjs "一句话"
// 也能跑一轮，方便手测。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const child = spawn(process.execPath, [path.join(HERE, 'kernel', 'main.mjs'), ...process.argv.slice(2)], {
  stdio: 'inherit',
  cwd: process.cwd(),
  env: { ...process.env, MY_AGENT_HOME: process.env.MY_AGENT_HOME ?? HERE },
});

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
