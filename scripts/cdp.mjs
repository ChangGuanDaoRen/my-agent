// 极简 CDP 客户端：无第三方依赖，只够跑界面冒烟（起无头 Edge、开页、轮询选择器、取文本）。
// Node 26 自带 fetch 与 WebSocket。
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// 浏览器可执行文件：优先环境变量，其次按平台找常见安装位置，最后交给 PATH。
// 为什么不再写死一条 Windows 路径：写死之后换台机器 / 换平台就只会报「无头浏览器没起来」，
// 而真正原因是路径不对，不是浏览器坏了。
const CANDIDATES = process.platform === 'win32'
  ? [
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    ]
  : [
      process.env.CHROME_PATH,
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
    ].filter(Boolean);

export const EDGE = process.env.MY_UI_EDGE ?? CANDIDATES[0];

export async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 找出第一个真的能用的浏览器；一个都找不到就明确报路径，不假装是「端口没响应」。 */
async function resolveBrowser() {
  const asked = process.env.MY_UI_EDGE;
  if (asked) {
    if (await fs.stat(asked).then(() => true).catch(() => false)) return asked;
    throw new Error(`MY_UI_EDGE 指的文件不存在：${asked}`);
  }
  for (const candidate of CANDIDATES) {
    if (await fs.stat(candidate).then(() => true).catch(() => false)) return candidate;
  }
  return null;
}

export async function launchBrowser({ timeoutMs = 20000 } = {}) {
  const executable = await resolveBrowser();
  if (executable === null) {
    throw new Error(`找不到可用浏览器（试过：${CANDIDATES.join('、')}）；用 MY_UI_EDGE 指定路径`);
  }
  const port = await freePort();
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'my-ui-profile-'));
  const child = spawn(executable, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--mute-audio',
    // 容器 / CI 里常以 root 跑，不加这两个 Chrome 直接退；桌面上加也无害
    ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
  const started = Date.now();
  for (;;) {
    if (Date.now() - started > timeoutMs) {
      child.kill();
      throw new Error(`无头浏览器没起来（${executable}：CDP 端口 ${port} 无响应）`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) {
        const info = await response.json();
        return {
          port,
          start: Date.now(),
          close: async () => {
            try { child.kill(); } catch { /* 已退出 */ }
            await sleep(200);
            await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
          },
        };
      }
    } catch { /* 还没起来 */ }
    await sleep(100);
  }
}

/** 开一个页签并导航到 url，返回可反复求值的会话（同一页，不重开）。 */
export async function openPage(browser, url, { timeoutMs = 20000 } = {}) {
  const target = await fetch(`http://127.0.0.1:${browser.port}/json/new`, { method: 'PUT' }).then((r) => r.json());
  if (!target?.webSocketDebuggerUrl) throw new Error(`开页失败：${JSON.stringify(target).slice(0, 200)}`);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  let nextId = 1;
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('CDP 连接失败'));
  });
  ws.onmessage = (message) => {
    let data = null;
    try { data = JSON.parse(String(message.data)); } catch { return; }
    const entry = pending.get(data.id);
    if (!entry) return;
    pending.delete(data.id);
    if (data.error) entry.reject(new Error(`CDP 错误：${data.error.message ?? JSON.stringify(data.error)}`));
    else if (data.result?.exceptionDetails) entry.reject(new Error(`页面脚本异常：${data.result.exceptionDetails.text ?? 'unknown'}`));
    else entry.resolve(data.result);
  };
  const deadline = Date.now() + timeoutMs;
  await call('Page.enable');
  await call('Page.navigate', { url });
  for (;;) {
    if (Date.now() > deadline) throw new Error(`页面加载超时（${timeoutMs}ms）`);
    try {
      const ready = await call('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
      if (ready?.result?.value === 'complete') break;
    } catch { /* 导航重建上下文时会失败，等一会重试 */ }
    await sleep(150);
  }
  return {
    async evaluate(expression, { awaitPromise = true, timeoutMs: evalTimeout = 15000 } = {}) {
      const out = await Promise.race([
        call('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true }),
        sleep(evalTimeout).then(() => { throw new Error(`页面求值超时（${evalTimeout}ms）`); }),
      ]);
      return out?.result?.value;
    },
    async close() {
      ws.close();
      await fetch(`http://127.0.0.1:${browser.port}/json/close/${target.id}`).catch(() => {});
    },
  };
}

/** 一次性求值：开一个页、跑一段、关掉。 */
export async function evaluatePage(browser, url, expression, options = {}) {
  const page = await openPage(browser, url, options);
  try {
    return await page.evaluate(expression, options);
  } finally {
    await page.close();
  }
}

/** 页签可能因为地址栏规范化而重建上下文：遇到 Execution context destroyed 就重开一次再试。 */
export async function evaluatePageRetry(browser, url, expression, options = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await evaluatePage(browser, url, expression, options);
    } catch (error) {
      lastError = error;
      if (!/Execution context was destroyed|Cannot find context/.test(String(error.message))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  throw lastError;
}

/** 等到选择器出现（最多 timeoutMs），返回它的 innerText；等不到返回空串。 */
export const waitForText = (selector, timeoutMs = 12000) => `(async () => {
  const started = Date.now();
  for (;;) {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (node) return (node.innerText || node.textContent || '').trim();
    if (Date.now() - started > ${timeoutMs}) return '';
    await new Promise((r) => setTimeout(r, 120));
  }
})()`;
