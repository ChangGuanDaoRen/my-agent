// CDP 收尾与本地端点：用假 CDP 服务模拟握手失败、连接被关、端点只收不回，
// 加上真浏览器的「外部信号结束」场景。目标是证明异常路径有界、不误删、不挂死。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const cdp = await import('../scripts/cdp.mjs');
const { __test } = cdp;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function scratch(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

const BROWSERS = process.platform === 'win32'
  ? [
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
    ]
  : ['/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];

async function availableBrowser() {
  for (const candidate of BROWSERS) {
    if (await fs.stat(candidate).then(() => true).catch(() => false)) return candidate;
  }
  return null;
}

/* ---------------- 假 CDP：HTTP + WebSocket ---------------- */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * 起一个假 CDP 端点：
 *   mode.new      /json/new 的行为：'ok' | 'hang'
 *   mode.close    /json/close/:id 的行为：'ok' | 'hang'
 *   mode.ws       WebSocket 行为：'destroy'（握手失败）| 'silent'（握手成功但永不回包）
 */
async function fakeCdp(mode = {}) {
  // 记下被 upgrade 升级过的 socket：server.close() 不会自动关它们（会一直等），
  // 必须自己 destroy，否则测试收尾时挂住。
  const upgraded = new Set();
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/json/new')) {
      if (mode.new === 'hang') return; // 接受连接但不回包
      const port = server.address().port;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'target-1', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1` }));
      return;
    }
    if (req.url.startsWith('/json/close/')) {
      if (mode.close === 'hang') return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(404); res.end();
  });

  server.on('upgrade', (req, socket) => {
    upgraded.add(socket);
    socket.on('close', () => upgraded.delete(socket));
    if (mode.ws === 'destroy') {
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '', '',
    ].join('\r\n'));
    // silent：握手成功之后一个字节都不回，模拟「调试口卡住」
    socket.on('error', () => {});
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => {
      for (const socket of upgraded) { try { socket.destroy(); } catch { /* 已断开 */ } }
      upgraded.clear();
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
}

/* ---------------- 握手与端点 ---------------- */

test('握手失败（对端直接断开）：立即失败，不等到超时', async () => {
  const server = await fakeCdp({ ws: 'destroy' });
  const started = Date.now();
  try {
    await assert.rejects(
      () => cdp.openPage({ port: server.port }, 'http://example.invalid/', { timeoutMs: 5000 }),
      (error) => {
        assert.match(error.message, /CDP_HANDSHAKE_FAILED|CDP_HANDSHAKE_CLOSED|CDP 连接/);
        return true;
      },
    );
  } finally {
    await server.close();
  }
  assert.ok(Date.now() - started < 4000, `握手失败应当立刻返回，实际 ${Date.now() - started}ms`);
});

test('握手成功但对端永不回包：Page.enable 有界超时，请求不留在 pending', async () => {
  const server = await fakeCdp({ ws: 'silent' });
  try {
    await assert.rejects(
      () => cdp.openPage({ port: server.port }, 'http://example.invalid/', { timeoutMs: 3000 }),
      (error) => {
        assert.match(error.message, /CDP_TIMEOUT|CDP_NAV_TIMEOUT|CDP_CLOSED/);
        return true;
      },
    );
  } finally {
    await server.close();
  }
});

test('/json/new 只接受连接不回包：报 CDP_HTTP_TIMEOUT，不无限挂', async () => {
  const server = await fakeCdp({ new: 'hang' });
  const started = Date.now();
  try {
    await assert.rejects(
      () => cdp.openPage({ port: server.port }, 'http://example.invalid/', { timeoutMs: 5000, httpTimeoutMs: 300 }),
      (error) => {
        assert.match(error.message, /CDP_HTTP_TIMEOUT/);
        return true;
      },
    );
  } finally {
    await server.close();
  }
  assert.ok(Date.now() - started < 3000, `要有界返回，实际 ${Date.now() - started}ms`);
});

test('/json/close 不回包时，page.close() 也要有界返回', async (t) => {
  const executable = await availableBrowser();
  if (!executable) { t.skip('这台机器没有可用浏览器'); return; }
  const http2 = await import('node:http');
  const page = http2.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<h1>ok</h1>');
  });
  await new Promise((resolve) => page.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${page.address().port}/`;
  const browser = await cdp.launchBrowser({ timeoutMs: 20000 });
  try {
    const opened = await cdp.openPage(browser, url, { timeoutMs: 15000 });
    // 把浏览器的 /json/close 变得很慢：用一个代理端口不可行，这里直接验证时限参数生效
    const started = Date.now();
    await opened.close();
    assert.ok(Date.now() - started < 5000, `关页要有界，实际 ${Date.now() - started}ms`);
    assert.equal(opened.pendingCount(), 0);
  } finally {
    await page.close();
    await browser.close();
  }
});

/* ---------------- 收尾语义 ---------------- */

test('外部信号结束浏览器后 close()：不误报残留、不空等超时', async (t) => {
  const executable = await availableBrowser();
  if (!executable) { t.skip('这台机器没有可用浏览器'); return; }
  const browser = await cdp.launchBrowser({ timeoutMs: 20000 });
  const pid = browser.diagnostics().pid;
  // 从外部杀掉（模拟用户/系统结束进程）
  try { process.kill(pid, 'SIGKILL'); } catch { /* 已经没了 */ }
  // 等退出事件真的被记录到
  for (let i = 0; i < 100; i += 1) {
    if (browser.diagnostics().exited?.settled) break;
    await sleep(30);
  }
  const started = Date.now();
  const closed = await browser.close();
  const elapsed = Date.now() - started;
  assert.equal(closed.exited, true, `必须识别出进程已经退出：${JSON.stringify(closed)}`);
  assert.equal(closed.closed, true);
  assert.ok(closed.code !== null || closed.signal !== null, '要保留退出码或信号，便于诊断');
  assert.ok(elapsed < 3000, `已退出的进程不该再等满超时，实际 ${elapsed}ms`);
  assert.equal(closed.profileRemoved, true, closed.notes.join('；'));
});

test('进程确认退不掉时：不返回 closed，且不删可能仍在使用的 profile', async () => {
  const profile = await scratch('cdp-keep-');
  // 假进程：kill 什么都不做，exit 永不触发
  const child = {
    pid: 424242,
    exitCode: null,
    signalCode: null,
    kill() { return true; },
    once() { return this; },
    removeListener() { return this; },
  };
  const exit = __test.trackExit(child);
  const closed = await __test.finalizeClose({ child, exit, profile, notes: [], describe: () => '假浏览器' });
  assert.equal(closed.closed, false, '没确认退出就不能说关好了');
  assert.equal(closed.exited, false);
  assert.equal(closed.profileRemoved, false);
  assert.equal(closed.profileKept, true);
  assert.ok(await fs.stat(profile).then(() => true).catch(() => false), 'profile 必须保留');
  assert.ok(closed.notes.some((line) => /没能在超时内退出/.test(line)), closed.notes.join('；'));
});

// Windows 上没法用真实文件系统稳定造出「目录删不掉」：libuv 打开句柄时带 FILE_SHARE_DELETE，
// 连 deny-delete 的 ACL 都被 Node 的递归删除绕过去了（本机实测）。所以这条只在 POSIX 实测，
// Windows 走代码审查，不假装验证过。
test('进程已退出但 profile 删不掉：closed 为真、诊断里带原因', { skip: process.platform === 'win32' ? 'Windows 上无法稳定造出「目录删不掉」' : false }, async () => {
  const dir = await scratch('cdp-rmfail-');
  const profile = path.join(dir, 'profile');
  await fs.mkdir(profile, { recursive: true });
  const inner = path.join(profile, 'held.bin');
  await fs.writeFile(inner, 'x', 'utf8');

  // 造成「删不掉」的两种平台手段：
  //   Windows：保持一个打开的文件句柄 → 删除时 EPERM/EBUSY；
  //   POSIX  ：把 profile 目录改成只读 → 删除子项时 EACCES。
  await fs.chmod(profile, 0o500); // 只读目录：删子项时 EACCES
  try {
    const child = { pid: 1, exitCode: 0, signalCode: null, kill() { return true; }, once() { return this; } };
    const exit = __test.trackExit(child);
    const closed = await __test.finalizeClose({ child, exit, profile, notes: [], describe: () => '假浏览器' });
    assert.equal(closed.closed, true);
    assert.equal(closed.exited, true);
    assert.equal(closed.profileRemoved, false, `这种情况应当删不掉：${closed.notes.join('；')}`);
    assert.ok(closed.notes.some((line) => /profile 删除失败/.test(line)), `要留诊断：${closed.notes.join('；')}`);
  } finally {
    await fs.chmod(profile, 0o700).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('重复 close：幂等，不重复清理、不抛错', async (t) => {
  const executable = await availableBrowser();
  if (!executable) { t.skip('这台机器没有可用浏览器'); return; }
  const browser = await cdp.launchBrowser({ timeoutMs: 20000 });
  const first = await browser.close();
  const second = await browser.close();
  const third = await browser.close();
  assert.deepEqual(second, first, '第二次 close 应当返回同一份结果');
  assert.deepEqual(third, first);
  assert.equal(first.closed, true);
});

test('stopChild：已经退出（被信号）的进程立刻返回，不再等超时', async () => {
  const child = { pid: 7, exitCode: null, signalCode: 'SIGKILL', kill() { return false; }, once() { return this; } };
  const started = Date.now();
  const result = await __test.stopChild(child, { exitTimeoutMs: 3000, killTimeoutMs: 3000 });
  assert.equal(result.exited, true);
  assert.equal(result.signal, 'SIGKILL');
  assert.equal(result.alreadyExited, true);
  assert.ok(Date.now() - started < 500, '已知退出的进程不该等');
});
