// CDP 浏览器与请求的生命周期：真起无头浏览器、真开页、真导航、真超时。
// 覆盖：找不到浏览器 / spawn 失败 / 启动即退出 / 请求超时清理 / 连接关闭拒绝 pending /
// 导航失败后资源清理 / 反复开关页不积累 / close 幂等且删掉 profile。
//
// 没有浏览器的机器（某些 CI）会 skip 掉需要真浏览器的用例；「找不到浏览器」「spawn 失败」
// 这两条不依赖真浏览器，一定跑。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const CDP_CANDIDATES = process.platform === 'win32'
  ? [
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
    ]
  : ['/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];

async function availableBrowser() {
  for (const candidate of CDP_CANDIDATES) {
    if (await fs.stat(candidate).then(() => true).catch(() => false)) return candidate;
  }
  return null;
}

async function profileDirs() {
  const entries = await fs.readdir(os.tmpdir()).catch(() => []);
  return entries.filter((name) => name.startsWith('my-ui-profile-'));
}

let server;
let baseUrl;
const savedEdge = process.env.MY_UI_EDGE;

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/slow') {
      // 故意慢：给「导航超时」用例
      setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>slow</h1>'); }, 3000);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta charset="utf-8"><h1 id="t">就绪</h1><div id="box">初始</div>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (savedEdge === undefined) delete process.env.MY_UI_EDGE;
  else process.env.MY_UI_EDGE = savedEdge;
});

test('MY_UI_EDGE 指向不存在的文件：直接报路径，不创建临时 profile', async () => {
  const { launchBrowser } = await import('../scripts/cdp.mjs');
  const before = await profileDirs();
  process.env.MY_UI_EDGE = path.join(os.tmpdir(), 'definitely-not-a-browser-20261214.exe');
  try {
    await assert.rejects(() => launchBrowser({ timeoutMs: 3000 }), /MY_UI_EDGE 指的文件不存在/);
  } finally {
    if (savedEdge === undefined) delete process.env.MY_UI_EDGE;
    else process.env.MY_UI_EDGE = savedEdge;
  }
  const after = await profileDirs();
  assert.deepEqual(after, before, '没启动就不该留 profile 目录');
});

test('浏览器可执行文件不可用（不是可执行文件）：报启动失败并清掉 profile', async () => {
  const { launchBrowser } = await import('../scripts/cdp.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdp-bad-'));
  const fake = path.join(dir, process.platform === 'win32' ? 'fake.exe' : 'fake');
  await fs.writeFile(fake, 'this is not a real executable', 'utf8');
  const before = await profileDirs();
  process.env.MY_UI_EDGE = fake;
  try {
    await assert.rejects(
      () => launchBrowser({ timeoutMs: 3000 }),
      (error) => {
        // Windows 上是 EACCES/EINVAL，Linux 上是 EACCES/ENOEXEC；只要不是「端口没响应」就行
        assert.match(error.message, /浏览器启动失败|启动即退出|报出 CDP 端口/);
        return true;
      },
    );
  } finally {
    if (savedEdge === undefined) delete process.env.MY_UI_EDGE;
    else process.env.MY_UI_EDGE = savedEdge;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  const after = await profileDirs();
  assert.deepEqual(after, before, `启动失败必须清掉自己的 profile，残留：${after.filter((x) => !before.includes(x)).join('、')}`);
});

test('启动即退出：立刻失败并带退出码，不等满超时', async () => {
  const { launchBrowser } = await import('../scripts/cdp.mjs');
  const before = await profileDirs();
  // 用 node 冒充浏览器：参数不认识，会马上以非零码退出
  process.env.MY_UI_EDGE = process.execPath;
  const started = Date.now();
  try {
    await assert.rejects(
      () => launchBrowser({ timeoutMs: 15000 }),
      (error) => {
        assert.match(error.message, /启动即退出|浏览器启动失败/);
        assert.match(error.message, /code=/);
        return true;
      },
    );
  } finally {
    if (savedEdge === undefined) delete process.env.MY_UI_EDGE;
    else process.env.MY_UI_EDGE = savedEdge;
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 12000, `启动即退出应当快速失败，实际 ${elapsed}ms（不应等满 15s 超时）`);
  assert.deepEqual(await profileDirs(), before);
});

/* ---------------- 以下需要真浏览器 ---------------- */

test('请求超时：报 CDP_TIMEOUT，pending 归零，页面还能继续用', async (t) => {
  const executable = await availableBrowser();
  if (!executable) { t.skip('这台机器没有可用浏览器'); return; }
  const { launchBrowser, openPage } = await import('../scripts/cdp.mjs');
  const browser = await launchBrowser({ timeoutMs: 20000 });
  try {
    const page = await openPage(browser, baseUrl, { timeoutMs: 15000 });
    assert.equal(page.pendingCount(), 0);
    const started = Date.now();
    await assert.rejects(
      () => page.evaluate('new Promise((r) => setTimeout(() => r(1), 3000))', { timeoutMs: 300 }),
      /CDP_TIMEOUT/,
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2500, `超时要按自己的时限报，实际 ${elapsed}ms`);
    assert.equal(page.pendingCount(), 0, '超时后 pending 必须清空');
    // 页面还活着：再求值一次要成功
    assert.equal(await page.evaluate('1 + 1'), 2);
    await page.close();
    // 关页后 pending 也必须是 0，且再求值要明确失败而不是挂住
    await assert.rejects(() => page.evaluate('1'), /CDP_CLOSED/);
  } finally {
    const closed = await browser.close();
    assert.equal(closed.profileRemoved, true, `profile 应被删掉：${closed.notes.join('；')}`);
  }
});

test('页面被外部关闭：未完成的请求全部被拒绝，不会永远挂着', async (t) => {
  const executable = await availableBrowser();
  if (!executable) { t.skip('这台机器没有可用浏览器'); return; }
  const { launchBrowser, openPage } = await import('../scripts/cdp.mjs');
  const browser = await launchBrowser({ timeoutMs: 20000 });
  try {
    const page = await openPage(browser, baseUrl, { timeoutMs: 15000 });
    const pending = page.evaluate('new Promise((r) => setTimeout(() => r(1), 5000))', { timeoutMs: 15000 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    // 直接让浏览器把这个页签关掉
    const targets = await fetch(`http://127.0.0.1:${browser.port}/json/list`).then((r) => r.json());
    const self = targets.find((item) => item.type === 'page' && item.url.startsWith(baseUrl));
    assert.ok(self, '要能找到自己这个页签');
    await fetch(`http://127.0.0.1:${browser.port}/json/close/${self.id}`);
    await assert.rejects(() => pending, /CDP_CLOSED|CDP_WS_ERROR|CDP 错误|Target closed/i);
    assert.equal(page.pendingCount(), 0, '连接关闭后 pending 必须清空');
  } finally {
    await browser.close();
  }
});

test('导航失败：报 CDP_NAV_FAILED 或超时，并清理这一页（浏览器仍可用）', async (t) => {
  const executable = await availableBrowser();
  if (!executable) { t.skip('这台机器没有可用浏览器'); return; }
  const { launchBrowser, openPage } = await import('../scripts/cdp.mjs');
  const browser = await launchBrowser({ timeoutMs: 20000 });
  try {
    // 只数真正的页面：/json/list 里还有 devtools / service_worker 之类，数量会自己抖
    const pagesOf = async () => (await fetch(`http://127.0.0.1:${browser.port}/json/list`).then((r) => r.json()))
      .filter((item) => item.type === 'page');
    const before = (await pagesOf()).length;
    await assert.rejects(
      () => openPage(browser, 'http://127.0.0.1:1/', { timeoutMs: 4000 }),
      /CDP_NAV_FAILED|CDP_NAV_TIMEOUT/,
    );
    // 失败的那一页要被关掉：页签数量不该涨
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = (await pagesOf()).length;
    assert.equal(after, before, `失败的页签应当被清理干净，before=${before} after=${after}`);
    // 浏览器还能正常开新页
    const page = await openPage(browser, baseUrl, { timeoutMs: 15000 });
    assert.equal(await page.evaluate('document.querySelector("#t").textContent'), '就绪');
    await page.close();
  } finally {
    await browser.close();
  }
});

test('反复开关页 8 次：每次都成功，pending 始终 0，浏览器不退化', async (t) => {
  const executable = await availableBrowser();
  if (!executable) { t.skip('这台机器没有可用浏览器'); return; }
  const { launchBrowser, openPage } = await import('../scripts/cdp.mjs');
  const browser = await launchBrowser({ timeoutMs: 20000 });
  try {
    for (let index = 0; index < 8; index += 1) {
      const page = await openPage(browser, baseUrl, { timeoutMs: 15000 });
      try {
        assert.equal(await page.evaluate('document.querySelector("#t").textContent'), '就绪');
        assert.equal(page.pendingCount(), 0);
      } finally {
        await page.close();
      }
    }
    // 页签不会越攒越多
    const targets = await fetch(`http://127.0.0.1:${browser.port}/json/list`).then((r) => r.json());
    const pages = targets.filter((item) => item.type === 'page');
    assert.ok(pages.length <= 2, `关掉的页签应当消失，残留 ${pages.length} 个：${pages.map((p) => p.url).join('、')}`);
  } finally {
    const closed = await browser.close();
    assert.equal(closed.profileRemoved, true, closed.notes.join('；'));
    // close 幂等：再调一次不抛、也不重复删
    const again = await browser.close();
    assert.equal(again.profileRemoved, true);
  }
});
