#!/usr/bin/env node
// 界面冒烟：临时 MY_AGENT_HOME + 一个空委员 + 无头 Edge（CDP），检查委员页与 /stats 能渲染。
// 不需要真实模型、不碰用户数据；改面板后先跑这个再谈「完成」。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort, launchBrowser, openPage } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'my-agent-ui-'));
process.env.MY_AGENT_HOME = home;
fs.mkdirSync(path.join(home, 'data'), { recursive: true });
fs.writeFileSync(path.join(home, 'models.json'), JSON.stringify({
  default: { provider: 'smoke-p', model: 'smoke-m' },
  providers: { 'smoke-p': { baseURL: 'http://127.0.0.1:9/v1', models: [{ id: 'smoke-m' }] } },
}), 'utf8');

const store = await import('../server/store.mjs');
const member = store.createMember({ name: '冒烟委员' });

const port = await freePort();
const server = spawn(process.execPath, [path.join(REPO, 'server.mjs')], {
  env: { ...process.env, MY_AGENT_HOME: home, MY_AGENT_PANEL_PORT: String(port), MY_AGENT_NO_SIDECARS: '1' },
  stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
});
let serverErr = '';
server.stderr.on('data', (chunk) => { serverErr += chunk; });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let browser = null;
let failed = false;
try {
  let ready = false;
  for (let i = 0; i < 120; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/models`);
      if (response.ok) { ready = true; break; }
    } catch { /* 还没起来 */ }
    await sleep(100);
  }
  if (!ready) throw new Error(`面板没起来：${serverErr.slice(-400)}`);

  browser = await launchBrowser({ timeoutMs: 15000 });

  // 委员页
  const memberUrl = `http://127.0.0.1:${port}/member/${member.id}`;
  const memberPage = await openPage(browser, memberUrl, { timeoutMs: 15000 });
  const booted = await memberPage.evaluate(`(async () => {
    if (!document.querySelector('#head')?.innerText.includes('冒烟委员')) {
      try { await import('/assets/member.js'); } catch (e) { return 'import failed: ' + e.message; }
    }
    for (let i = 0; i < 100; i += 1) {
      if (document.querySelector('#head')?.innerText.includes('冒烟委员')) return 'ready';
      await new Promise((r) => setTimeout(r, 120));
    }
    return 'still blank: ' + (document.querySelector('#head')?.innerText ?? '');
  })()`, { timeoutMs: 15000 });
  console.log(`${booted === 'ready' ? '通过' : '失败'}  委员页渲染：${booted}`);
  if (booted !== 'ready') failed = true;
  const shell = await memberPage.evaluate(`JSON.stringify({queueRow: !!document.querySelector('#queueRow'), input: !!document.querySelector('#input'), primary: document.querySelector('#primary')?.title ?? ''})`);
  const shellData = JSON.parse(shell);
  console.log(`${shellData.queueRow ? '通过' : '失败'}  输入区与队列行`);
  if (!shellData.queueRow || !shellData.input) failed = true;
  await memberPage.close();

  // 统计页
  const statsUrl = `http://127.0.0.1:${port}/stats`;
  const statsPage = await openPage(browser, statsUrl, { timeoutMs: 15000 });
  const totals = await statsPage.evaluate(`(async () => {
    if (!document.querySelector('#totals')?.innerText.includes('共')) {
      try { await import('/assets/stats.js'); } catch (e) { return 'import failed: ' + e.message; }
    }
    for (let i = 0; i < 100; i += 1) {
      if (document.querySelector('#totals')?.innerText.includes('共')) return document.querySelector('#totals').innerText.trim();
      await new Promise((r) => setTimeout(r, 120));
    }
    return 'still blank';
  })()`, { timeoutMs: 15000 });
  const statsOk = typeof totals === 'string' && totals.includes('共');
  console.log(`${statsOk ? '通过' : '失败'}  统计页渲染：${String(totals).slice(0, 60)}`);
  if (!statsOk) failed = true;
  await statsPage.close();
} catch (error) {
  console.error(`冒烟失败：${error.message}`);
  failed = true;
} finally {
  if (browser) await browser.close().catch(() => {});
  server.kill();
  await fsp.rm(home, { recursive: true, force: true }).catch(() => {});
}
if (failed) process.exitCode = 1;
