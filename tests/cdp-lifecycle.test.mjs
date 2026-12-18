// CDP 共享 Chrome 连接与页签生命周期（不启动浏览器、不用临时 profile）：
//   - 只连接 127.0.0.1:9235 这类既有 CDP 端点；连不上明确报 CHROME_CDP_UNAVAILABLE，不切换其他浏览器。
//   - openPage 只创建自己的页签（PUT /json/new），关闭时只 /json/close/<自己的 id>。
//   - browser.close() 只关自己创建的页签，永不退出浏览器；重复调用幂等。
//   - 导航超时 / 握手失败都有界清理，不挂死。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

const cdp = await import('../scripts/cdp.mjs');
const { freePort } = cdp;

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function encodeTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81; header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

function decodeFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const first = buffer[offset];
    const opcode = first & 0x0f;
    const second = buffer[offset + 1];
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (cursor + 2 > buffer.length) break;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      if (cursor + 8 > buffer.length) break;
      length = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskKey = masked ? buffer.subarray(cursor, cursor + 4) : null;
    if (masked) cursor += 4;
    if (cursor + length > buffer.length) break;
    const payload = Buffer.from(buffer.subarray(cursor, cursor + length));
    if (masked) for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i % 4];
    frames.push({ opcode, payload });
    offset = cursor + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

/**
 * 假 CDP 端点：
 *   mode.new       'ok' | 'hang'
 *   mode.close     'ok' | 'hang'
 *   mode.ws        'ok' | 'destroy' | 'silent'
 *   mode.navigate  'load'（默认发 load 事件）| 'hang'（永不 load，用于导航超时）
 */
async function fakeCdp(mode = {}) {
  const upgraded = new Set();
  const closedTargets = [];
  const newRequests = [];
  let nextTarget = 1;
  const server = http.createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ Browser: 'Chrome/140.0.0.0', 'Protocol-Version': '1.3', webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/browser` }));
      return;
    }
    if (req.url.startsWith('/json/new')) {
      newRequests.push(req.method);
      if (mode.new === 'hang') return;
      const id = `target-${nextTarget}`;
      nextTarget += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/page/${id}` }));
      return;
    }
    if (req.url.startsWith('/json/close/')) {
      closedTargets.push(req.url.slice('/json/close/'.length));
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
    socket.on('error', () => {});
    if (mode.ws === 'destroy') { socket.destroy(); return; }
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`, '', '',
    ].join('\r\n'));
    if (mode.ws === 'silent') return;
    let buffer = Buffer.alloc(0);
    let currentUrl = 'about:blank';
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const { frames, rest } = decodeFrames(buffer);
      buffer = rest;
      for (const frame of frames) {
        if (frame.opcode !== 1) continue;
        let message;
        try { message = JSON.parse(frame.payload.toString('utf8')); } catch { continue; }
        const reply = (result) => socket.write(encodeTextFrame(JSON.stringify({ id: message.id, result })));
        if (message.method === 'Page.enable') { reply({}); continue; }
        if (message.method === 'Page.navigate') {
          currentUrl = message.params?.url ?? 'about:blank';
          reply({ frameId: 'frame-1' });
          if (mode.navigate !== 'hang') {
            setTimeout(() => {
              try {
                socket.write(encodeTextFrame(JSON.stringify({ method: 'Page.frameNavigated', params: { frame: { id: 'frame-1', url: currentUrl } } })));
                socket.write(encodeTextFrame(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: Date.now() } })));
              } catch { /* 已断开 */ }
            }, 20);
          }
          continue;
        }
        if (message.method === 'Runtime.evaluate') {
          const expression = String(message.params?.expression ?? '');
          if (expression.includes('location.href')) {
            reply({ result: { type: 'object', value: { href: currentUrl, readyState: 'complete' } } });
          } else {
            reply({ result: { type: 'string', value: `EVAL:${expression}` } });
          }
          continue;
        }
        reply({});
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    endpoint: `http://127.0.0.1:${server.address().port}`,
    closedTargets,
    newRequests,
    close: () => new Promise((resolve) => {
      for (const socket of upgraded) { try { socket.destroy(); } catch { /* 已断开 */ } }
      upgraded.clear();
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
}

test('连不上共享 Chrome CDP：明确报 CHROME_CDP_UNAVAILABLE，且说明不切换其他浏览器', async () => {
  const port = await freePort();
  await assert.rejects(
    () => cdp.connectBrowser({ endpoint: `http://127.0.0.1:${port}`, timeoutMs: 500 }),
    (error) => {
      assert.match(error.message, /CHROME_CDP_UNAVAILABLE/);
      assert.match(error.message, /不切换 Edge\/其他浏览器\/临时 profile/);
      return true;
    },
  );
});

test('connectBrowser：只读探活 /json/version；close 只关自己创建的页签、不退出浏览器且幂等', async () => {
  const fake = await fakeCdp();
  try {
    const browser = await cdp.connectBrowser({ endpoint: fake.endpoint, timeoutMs: 2000 });
    assert.equal(browser.port, fake.port);
    assert.equal(browser.diagnostics().browser, 'Chrome/140.0.0.0');
    assert.deepEqual(browser.diagnostics().createdTabs, []);
    const first = await browser.close();
    const second = await browser.close();
    assert.deepEqual(second, first);
    assert.equal(first.closed, true);
    assert.equal(first.browserClosed, false, '绝不退出共享 Chrome');
    assert.deepEqual(first.closedTabs, []);
    assert.deepEqual(fake.closedTargets, [], '没创建过页签就不该去关任何标签');
    assert.equal(typeof cdp.launchBrowser, 'undefined', '不再提供启动浏览器/临时 profile 的入口');
  } finally {
    await fake.close();
  }
});

test('openPage：用 PUT /json/new 建自己的页签；close 只关自己那一页', async () => {
  const fake = await fakeCdp();
  try {
    const browser = await cdp.connectBrowser({ endpoint: fake.endpoint });
    const page = await cdp.openPage(browser, 'http://example.test/page', { timeoutMs: 5000 });
    assert.deepEqual(fake.newRequests, ['PUT']);
    assert.equal(page.targetId, 'target-1');
    assert.deepEqual([...browser.createdTargets], ['target-1']);
    const value = await page.evaluate('1 + 1');
    assert.equal(value, 'EVAL:1 + 1');
    await page.close();
    assert.deepEqual(fake.closedTargets, ['target-1'], '只关自己创建的标签');
    assert.deepEqual([...browser.createdTargets], []);
    assert.equal(browser.info.Browser, 'Chrome/140.0.0.0');
    await browser.close();
  } finally {
    await fake.close();
  }
});

test('browser.close：只关闭本脚本还开着的页签，重复 close 不重复关', async () => {
  const fake = await fakeCdp();
  try {
    const browser = await cdp.connectBrowser({ endpoint: fake.endpoint });
    const a = await cdp.openPage(browser, 'http://example.test/a', { timeoutMs: 5000 });
    const b = await cdp.openPage(browser, 'http://example.test/b', { timeoutMs: 5000 });
    await a.close();
    const closed = await browser.close();
    assert.deepEqual(closed.closedTabs, [b.targetId]);
    assert.deepEqual(fake.closedTargets, [a.targetId, b.targetId]);
    await browser.close();
    assert.equal(fake.closedTargets.length, 2, '重复 close 不应再发关闭请求');
  } finally {
    await fake.close();
  }
});

test('导航一直不完成：有界超时并清理自己的页签', async () => {
  const fake = await fakeCdp({ navigate: 'hang' });
  try {
    const browser = await cdp.connectBrowser({ endpoint: fake.endpoint });
    const started = Date.now();
    await assert.rejects(
      () => cdp.openPage(browser, 'http://example.test/slow', { timeoutMs: 800 }),
      (error) => /CDP_NAV_TIMEOUT/.test(error.message),
    );
    assert.ok(Date.now() - started < 4000, '导航超时要及时返回');
    assert.deepEqual(fake.closedTargets, ['target-1'], '超时后要关掉自己开的页签');
    assert.deepEqual([...browser.createdTargets], []);
  } finally {
    await fake.close();
  }
});

test('握手失败 / 对端不回包：有界失败并清理自己的页签', async () => {
  for (const mode of [{ ws: 'destroy' }, { ws: 'silent' }]) {
    const fake = await fakeCdp(mode);
    try {
      const browser = await cdp.connectBrowser({ endpoint: fake.endpoint });
      await assert.rejects(
        () => cdp.openPage(browser, 'http://example.test/x', { timeoutMs: 2000 }),
        (error) => /CDP_HANDSHAKE|CDP_TIMEOUT|CDP_CLOSED/.test(error.message),
      );
      assert.deepEqual(fake.closedTargets, ['target-1']);
    } finally {
      await fake.close();
    }
  }
});

test('/json/new 只收不回：报 CDP_HTTP_TIMEOUT，不无限挂；/json/close 不回包时关页也有界', async () => {
  const hangNew = await fakeCdp({ new: 'hang' });
  const started = Date.now();
  try {
    await assert.rejects(
      () => cdp.openPage({ endpoint: hangNew.endpoint, port: hangNew.port }, 'http://example.test/', { timeoutMs: 1000, httpTimeoutMs: 300 }),
      (error) => /CDP_HTTP_TIMEOUT/.test(error.message),
    );
    assert.ok(Date.now() - started < 2500);
  } finally {
    await hangNew.close();
  }

  const hangClose = await fakeCdp({ close: 'hang' });
  const closeStarted = Date.now();
  try {
    await cdp.__test.closeTarget({ endpoint: hangClose.endpoint, port: hangClose.port }, 'target-1');
  } finally {
    await hangClose.close();
  }
  assert.ok(Date.now() - closeStarted < 4500, '关页必须有界（3s 超时）');
});
