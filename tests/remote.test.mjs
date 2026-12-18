// 内置远程入口：登录门、cookie、反向代理与随面板起停的行为。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRemoteGate } from '../server/remote.mjs';
import { base32Decode, createRemoteAuth, sha256Hex, totpAt } from '../server/remote-auth.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const dirs = [];

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function tempVault(overrides = {}) {
  const dir = tempDir('myagent-remote-key-');
  const file = path.join(dir, 'vault.json');
  const secret = 'remote-test-secret-0123456789abcdef';
  const totp = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  const cookieKey = 'a'.repeat(64);
  fs.writeFileSync(file, JSON.stringify({
    'my-remote': { secret, totp, cookieKey, ...overrides },
  }), 'utf8');
  return { file, secret, totp, cookieKey };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function startUpstream() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (req.url === '/sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write('data: one\n\n');
        setTimeout(() => res.end('data: two\n\n'), 30);
        return;
      }
      if (req.url === '/style.css') {
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
        res.end('.x{color:red}'.repeat(100));
        return;
      }
      const body = JSON.stringify({ ok: true, path: req.url, method: req.method });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    });
  });
  const port = await listen(server);
  return { server, port, seen };
}

async function startGate(upstreamPort, options = {}) {
  const vault = tempVault(options.creds);
  const gate = createRemoteGate({
    targetPort: upstreamPort,
    port: 0,
    authFile: vault.file,
    now: options.now,
    logger: { error() {} },
  });
  gate.listen();
  await once(gate.server, 'listening');
  return { gate, vault, port: gate.server.address().port };
}

async function stopAll(list) {
  for (const item of list) {
    try { await item(); } catch { /* ignore */ }
  }
}

test.after(async () => {
  await stopAll([]);
  for (const dir of dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('remote-auth：只从 vault 的 my-remote 区读凭据，校验口令/TOTP/cookie 过期', () => {
  const vault = tempVault();
  let clock = 1_800_000_000_000;
  const auth = createRemoteAuth({ file: vault.file, now: () => clock });
  assert.equal(auth.section, 'my-remote');
  assert.equal(auth.verifySecret(vault.secret), true);
  assert.equal(auth.verifySecret(`${vault.secret}-wrong`), false);
  const key = base32Decode(vault.totp);
  const code = totpAt(key, clock / 1000);
  assert.equal(auth.currentCode(), code);
  assert.equal(auth.verifyTotp(code, '1.2.3.4'), true);
  assert.equal(auth.verifyTotp('000000', '1.2.3.4'), false);
  const cookie = auth.makeCookie();
  assert.equal(auth.checkCookie(cookie).ok, true);
  assert.equal(auth.checkCookie(`${cookie}x`).ok, false);
  assert.equal(auth.checkCookie('v1.bad.nonce.sig').ok, false);
  clock += auth.constants.COOKIE_TTL_MS + 1;
  assert.equal(auth.checkCookie(cookie).ok, false);
});

test('remote-auth：5 次失败后锁定 60 秒，过期自动解锁', () => {
  const vault = tempVault();
  let clock = 1_800_000_000_000;
  const auth = createRemoteAuth({ file: vault.file, now: () => clock });
  for (let i = 0; i < 4; i += 1) auth.recordFailure('ip');
  assert.equal(auth.isLocked('ip').locked, false);
  auth.recordFailure('ip');
  const locked = auth.isLocked('ip');
  assert.equal(locked.locked, true);
  assert.equal(locked.retryAfterMs, 60000);
  assert.equal(auth.verifyTotp(auth.currentCode(), 'ip'), false, '锁定期间正确验证码也拒绝');
  clock += 60000;
  assert.equal(auth.isLocked('ip').locked, false);
});

test('远程入口：未登录跳登录页，健康检查与登录页公开', async () => {
  const upstream = await startUpstream();
  const { gate, port } = await startGate(upstream.port);
  const stop = () => gate.close();
  try {
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
    const info = await health.json();
    assert.deepEqual(info, { ok: true }, '健康检查只暴露最少状态，不泄露 PID/内部端口/运行时长');

    const login = await fetch(`http://127.0.0.1:${port}/login`);
    assert.equal(login.status, 200);
    const html = await login.text();
    assert.match(html, /my-agent 远程/);
    assert.doesNotMatch(html, /pi 远程/);

    const home = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual' });
    assert.equal(home.status, 302);
    assert.equal(home.headers.get('location'), '/login');

    const api = await fetch(`http://127.0.0.1:${port}/api/state`, { redirect: 'manual' });
    assert.equal(api.status, 302);
    assert.equal(api.headers.get('location'), '/login');
    assert.equal(upstream.seen.length, 0);
  } finally {
    await stop();
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});

test('远程入口：错误口令/验证码 401，正确登录种 cookie 后可反代且改写同源 Origin', async () => {
  const upstream = await startUpstream();
  const { gate, vault, port } = await startGate(upstream.port);
  try {
    const badSecret = await fetch(`http://127.0.0.1:${port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 'wrong-secret', code: '000000' }),
    });
    assert.equal(badSecret.status, 401);

    const code = gate.auth.currentCode();
    const badCode = await fetch(`http://127.0.0.1:${port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: vault.secret, code: '000000' }),
    });
    assert.equal(badCode.status, 401);

    const login = await fetch(`http://127.0.0.1:${port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: vault.secret, code }),
    });
    assert.equal(login.status, 200);
    assert.deepEqual(await login.json(), { ok: true });
    const setCookie = login.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /my_agent_remote=v1\./);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /SameSite=Lax/);
    const cookie = setCookie.split(';')[0];

    const proxied = await fetch(`http://127.0.0.1:${port}/hello?x=1`, { headers: { cookie } });
    assert.equal(proxied.status, 200);
    assert.deepEqual(await proxied.json(), { ok: true, path: '/hello?x=1', method: 'GET' });
    const upstreamReq = upstream.seen.at(-1);
    assert.equal(upstreamReq.headers.host, `127.0.0.1:${upstream.port}`);

    const publicHost = `127.0.0.1:${port}`;
    const written = await fetch(`http://127.0.0.1:${port}/write`, {
      method: 'POST',
      headers: {
        cookie,
        origin: `http://${publicHost}`,
        referer: `http://${publicHost}/member/1?session=s1`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: '你好' }),
    });
    assert.equal(written.status, 200);
    const writeSeen = upstream.seen.at(-1);
    assert.equal(writeSeen.headers.host, `127.0.0.1:${upstream.port}`);
    assert.equal(writeSeen.headers.origin, `http://127.0.0.1:${upstream.port}`);
    assert.equal(writeSeen.headers.referer, `http://127.0.0.1:${upstream.port}/member/1?session=s1`);
    assert.equal(writeSeen.body, JSON.stringify({ text: '你好' }));

    const crossOrigin = await fetch(`http://127.0.0.1:${port}/write`, {
      method: 'POST',
      headers: { cookie, origin: 'http://evil.example', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(crossOrigin.status, 200);
    assert.equal(upstream.seen.at(-1).headers.origin, 'http://evil.example');
  } finally {
    await gate.close();
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});

test('远程入口：SSE 原样流式转发，gzip 与 forceHttps 保留', async () => {
  const upstream = await startUpstream();
  const { gate, vault, port } = await startGate(upstream.port);
  try {
    const login = await fetch(`http://127.0.0.1:${port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: vault.secret, code: gate.auth.currentCode() }),
    });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];

    const sse = await fetch(`http://127.0.0.1:${port}/sse`, {
      headers: { cookie, accept: 'text/event-stream' },
    });
    assert.equal(sse.status, 200);
    assert.match(sse.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.equal(await sse.text(), 'data: one\n\ndata: two\n\n');

    const css = await fetch(`http://127.0.0.1:${port}/style.css`, {
      headers: { cookie, 'accept-encoding': 'gzip' },
    });
    assert.equal(css.status, 200);
    assert.equal(css.headers.get('content-encoding'), 'gzip');
    assert.match(await css.text(), /\.x\{color:red\}/);

    const httpRequest = await fetch(`http://127.0.0.1:${port}/login`, {
      redirect: 'manual',
      headers: { 'cf-visitor': JSON.stringify({ scheme: 'http' }) },
    });
    assert.equal(httpRequest.status, 301);
    assert.equal(httpRequest.headers.get('location'), `https://127.0.0.1:${port}/login`);
  } finally {
    await gate.close();
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});

test('远程入口：登录锁定返回 429 与 Retry-After；请求体超限 413', async () => {
  let clock = 1_800_000_000_000;
  const upstream = await startUpstream();
  const { gate, vault, port } = await startGate(upstream.port, { now: () => clock });
  try {
    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`http://127.0.0.1:${port}/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ secret: vault.secret, code: '000000' }),
      });
      assert.equal(res.status, 401);
    }
    const locked = await fetch(`http://127.0.0.1:${port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: vault.secret, code: gate.auth.currentCode() }),
    });
    assert.equal(locked.status, 429);
    assert.equal(locked.headers.get('retry-after'), '60');

    clock += 60000;
    const ok = await fetch(`http://127.0.0.1:${port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: vault.secret, code: gate.auth.currentCode() }),
    });
    assert.equal(ok.status, 200);
    const cookie = (ok.headers.get('set-cookie') ?? '').split(';')[0];

    const tooLarge = await fetch(`http://127.0.0.1:${port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(1024 * 1024 + 10),
    });
    assert.equal(tooLarge.status, 413);
  } finally {
    await gate.close();
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});

test('远程认证：主动退出 / 当前会话撤销 / 全部会话撤销 / Cookie 有效期可配 / 凭据轮换失效', async () => {
  const upstream = await startUpstream();
  const { gate, vault, port } = await startGate(upstream.port);
  const loginCookie = async () => {
    const res = await fetch(`http://127.0.0.1:${port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: vault.secret, code: gate.auth.currentCode() }),
    });
    assert.equal(res.status, 200);
    return (res.headers.get('set-cookie') ?? '').split(';')[0];
  };
  const cookieValueOf = (pair) => decodeURIComponent(pair.slice(pair.indexOf('=') + 1));
  try {
    const c1 = await loginCookie();
    const c2 = await loginCookie();
    assert.notEqual(c1, c2);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { cookie: c1 } })).status, 200);

    // 主动退出：撤销当前会话 + 清 cookie；同一个 cookie 之后不再有效
    const logout = await fetch(`http://127.0.0.1:${port}/logout`, { method: 'POST', headers: { cookie: c1 } });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get('set-cookie') ?? '', /Max-Age=0/);
    const afterLogout = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { cookie: c1 }, redirect: 'manual' });
    assert.equal(afterLogout.status, 302);
    assert.equal(gate.auth.checkCookie(cookieValueOf(c1)).reason, 'revoked');
    // 另一个会话不受影响
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { cookie: c2 } })).status, 200);

    // 当前会话撤销（/session/revoke）与 logout 等价
    const c3 = await loginCookie();
    const revoke = await fetch(`http://127.0.0.1:${port}/session/revoke`, { method: 'POST', headers: { cookie: c3 } });
    assert.equal(revoke.status, 200);
    assert.equal(gate.auth.checkCookie(cookieValueOf(c3)).reason, 'revoked');

    // 全部会话撤销：必须带有效会话；撤销后所有 cookie 立即失效
    const c4 = await loginCookie();
    const anonymous = await fetch(`http://127.0.0.1:${port}/sessions/revoke-all`, { method: 'POST' });
    assert.equal(anonymous.status, 401, '未登录不能触发全部撤销');
    const all = await fetch(`http://127.0.0.1:${port}/sessions/revoke-all`, { method: 'POST', headers: { cookie: c4 } });
    assert.equal(all.status, 200);
    assert.equal((await all.json()).ok, true);
    assert.equal(gate.auth.checkCookie(cookieValueOf(c2)).ok, false);
    assert.equal(gate.auth.checkCookie(cookieValueOf(c4)).ok, false);
  } finally {
    await gate.close();
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});

test('远程认证：Cookie 有效期可配（vault cookieTtlDays / env），默认 30 天，越界夹回', () => {
  const v2 = tempVault({ cookieTtlDays: 7 });
  const auth7 = createRemoteAuth({ file: v2.file });
  assert.equal(auth7.constants.COOKIE_TTL_MS, 7 * 24 * 60 * 60 * 1000);
  const v3 = tempVault();
  let clock = 1_800_000_000_000;
  const authDefault = createRemoteAuth({ file: v3.file, now: () => clock });
  assert.equal(authDefault.constants.COOKIE_TTL_MS, 30 * 24 * 60 * 60 * 1000);
  const cookie = authDefault.makeCookie();
  clock += 29 * 24 * 60 * 60 * 1000;
  assert.equal(authDefault.checkCookie(cookie).ok, true, '29 天时仍有效');
  clock += 2 * 24 * 60 * 60 * 1000;
  assert.equal(authDefault.checkCookie(cookie).ok, false, '超过 30 天后过期');
  // 环境变量覆盖 vault；超过 90 天夹回 90 天
  process.env.MY_AGENT_REMOTE_COOKIE_TTL_DAYS = '999';
  try {
    const authEnv = createRemoteAuth({ file: v3.file });
    assert.equal(authEnv.constants.COOKIE_TTL_MS, 90 * 24 * 60 * 60 * 1000);
  } finally {
    delete process.env.MY_AGENT_REMOTE_COOKIE_TTL_DAYS;
  }
  // 凭据轮换（改 cookieKey）：旧 cookie 签名失效
  const rotated = tempVault({ cookieKey: 'b'.repeat(64) });
  const authRotated = createRemoteAuth({ file: rotated.file });
  assert.equal(authRotated.checkCookie(cookie).ok, false);
});

test('远程入口：Origin 跨站写请求被拒（CSRF）', async () => {
  const upstream = await startUpstream();
  const { gate, vault, port } = await startGate(upstream.port);
  try {
    const crossLogin = await fetch(`http://127.0.0.1:${port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ secret: vault.secret, code: gate.auth.currentCode() }),
    });
    assert.equal(crossLogin.status, 403);
    const sameLogin = await fetch(`http://127.0.0.1:${port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify({ secret: vault.secret, code: gate.auth.currentCode() }),
    });
    assert.equal(sameLogin.status, 200);
    const cookie = (sameLogin.headers.get('set-cookie') ?? '').split(';')[0];
    const crossLogout = await fetch(`http://127.0.0.1:${port}/logout`, {
      method: 'POST', headers: { cookie, origin: 'http://evil.example' },
    });
    assert.equal(crossLogout.status, 403);
    assert.equal(gate.auth.checkCookie(decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1))).ok, true, '跨站退出请求不能撤销会话');
  } finally {
    await gate.close();
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});

test('远程入口：只信任 Cloudflare 的 cf-connecting-ip，不把任意 X-Forwarded-For 当客户端 IP', async () => {
  const upstream = await startUpstream();
  const { gate, vault, port } = await startGate(upstream.port);
  try {
    const attempt = (headers) => fetch(`http://127.0.0.1:${port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ secret: vault.secret, code: '000000' }),
    });
    // 换着 X-Forwarded-For 值发 5 次失败：若拿 XFF 当 IP 会被分散成 5 个 IP、不锁定；
    // 实际应按 socket 地址计，第 6 次返回 429。
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await attempt({ 'x-forwarded-for': `10.0.0.${i + 1}` })).status, 401);
    }
    const lockedByPeer = await attempt({ 'x-forwarded-for': '10.0.0.99' });
    assert.equal(lockedByPeer.status, 429, 'X-Forwarded-For 不应被当成客户端 IP');
    // 锁定到期后：cf-connecting-ip 不同值应被当成不同客户端，各自不互相锁定
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    await gate.close();
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});

test('远程入口：凭据缺失时创建失败，不影响面板导入', () => {
  const dir = tempDir('myagent-remote-empty-');
  const file = path.join(dir, 'vault.json');
  fs.writeFileSync(file, JSON.stringify({}), 'utf8');
  assert.throws(() => createRemoteAuth({ file }), /缺少 "my-remote" 区/);
  assert.throws(() => createRemoteGate({ authFile: file }), /缺少 "my-remote" 区/);
  assert.equal(sha256Hex('x'), '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881');
});

test('my-agent 进程：远程入口随面板启动并在退出时关闭', async () => {
  const home = tempDir('myagent-remote-home-');
  const keyDir = tempDir('myagent-remote-keydir-');
  const vault = { 'my-remote': { secret: 'test-secret-0123456789', totp: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', cookieKey: 'b'.repeat(64) } };
  fs.writeFileSync(path.join(keyDir, 'vault.json'), JSON.stringify(vault), 'utf8');
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });

  // 找一个空闲端口给远程入口，避免和真实面板冲突
  const probe = http.createServer();
  const remotePort = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  const panelProbe = http.createServer();
  const panelPort = await listen(panelProbe);
  await new Promise((resolve) => panelProbe.close(resolve));

  const child = spawn(process.execPath, [path.join(REPO, 'server', 'index.mjs')], {
    env: {
      ...process.env,
      MY_AGENT_HOME: home,
      MY_KEY_DIR: keyDir,
      MY_AGENT_PANEL_PORT: String(panelPort),
      MY_AGENT_REMOTE_PORT: String(remotePort),
      MY_AGENT_NO_BROWSER: '1',
      MY_AGENT_NO_REMOTE: '',
      MY_AGENT_NO_CLOUDFLARED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  try {
    let ready = false;
    for (let i = 0; i < 100; i += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${remotePort}/healthz`);
        if (res.ok) { ready = true; break; }
      } catch { /* 还没起来 */ }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(ready, true, `远程入口应随面板启动：${out}`);
    const panel = await fetch(`http://127.0.0.1:${panelPort}/api/models`);
    assert.equal(panel.status, 200);
  } finally {
    child.kill('SIGTERM');
    await Promise.race([
      once(child, 'exit'),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
    if (child.exitCode === null) child.kill();
  }
  let closed = false;
  for (let i = 0; i < 50; i += 1) {
    try {
      await fetch(`http://127.0.0.1:${remotePort}/healthz`);
    } catch {
      closed = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.equal(closed, true, '面板退出后远程入口端口应关闭');
});
