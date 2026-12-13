// 运行状态与日志读取。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, DATA, MEMBERS, MODELS, readText, allSessions } from './store.mjs';
import { running } from './runtime.mjs';

export function serverInfo() {
  return {
    pid: process.pid,
    node: process.version,
    platform: process.platform,
    root: ROOT,
    data: DATA,
    uptimeSec: Math.round(process.uptime()),
    modelsDefault: MODELS.default,
    members: fs.existsSync(MEMBERS) ? fs.readdirSync(MEMBERS).length : 0,
    sessions: allSessions().length,
    running: running.size,
    lanUrls: lanUrls(),
  };
}

/** 局域网可访问的地址：给手机用，扫一下或敲一次就能进，不用走隧道。 */
export function lanUrls() {
  const port = Number(process.env.MY_AGENT_PANEL_PORT ?? 8790);
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      out.push(`http://${item.address}:${port}`);
    }
  }
  return out;
}

export function latestLog() {
  const dir = path.join(ROOT, 'logs');
  try {
    const files = fs.readdirSync(dir)
      .filter((file) => file.endsWith('.log'))
      .map((file) => ({ file, time: fs.statSync(path.join(dir, file)).mtimeMs }))
      .sort((a, b) => b.time - a.time);
    if (!files.length) return { file: null, lines: [] };
    const file = path.join(dir, files[0].file);
    return { file, lines: readText(file).split(String.fromCharCode(10)).slice(-200) };
  } catch {
    return { file: null, lines: [] };
  }
}
