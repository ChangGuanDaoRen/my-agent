// 本地推理 provider 的「测试」「发现模型」：只在这两条有用户显式意图的路由放行回环，
// 其它私网地址仍拒；逐跳校验保持；策略拒绝与网络失败文案分开（策略拒绝不能叫「连不上」）。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dirs = [];
let home;
let mock;
let apiServer;
let base;
let closedPort;
let api;

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve) => server.listen(0, host, resolve));
}

before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-provider-loopback-'));
  dirs.push(home);
  process.env.MY_AGENT_HOME = home;

  // 假本地推理服务：/v1/models 正常返回；/redir/v1/models 重定向到其它私网；/hop/v1/models 重定向到回环自己。
  mock = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'local-m', context_length: 20000 }] }));
      return;
    }
    if (req.url === '/hop/v1/models') {
      res.writeHead(302, { location: `http://127.0.0.1:${mock.address().port}/v1/models` });
      res.end();
      return;
    }
    if (req.url === '/redir/v1/models') {
      res.writeHead(302, { location: 'http://10.0.0.5/secret' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await listen(mock);
  const mockPort = mock.address().port;

  // 拿一个确定已关闭的 127.0.0.1 端口（用于网络失败文案：ECONNREFUSED）。
  const probe = http.createServer();
  await listen(probe);
  closedPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  await fs.mkdir(path.join(home, 'data'), { recursive: true });
  await fs.writeFile(path.join(home, 'models.json'), JSON.stringify({
    default: { provider: 'local', model: 'local-m' },
    providers: {
      local: { baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'local', models: [{ id: 'local-m' }] },
      hop: { baseURL: `http://127.0.0.1:${mockPort}/hop/v1`, apiKey: 'local', models: [{ id: 'local-m' }] },
      redir: { baseURL: `http://127.0.0.1:${mockPort}/redir/v1`, apiKey: 'local', models: [{ id: 'local-m' }] },
      'private-net': { baseURL: 'http://10.1.2.3:9/v1', apiKey: 'k', models: [{ id: 'x' }] },
      'lan-net': { baseURL: 'http://192.168.1.10:8080/v1', apiKey: 'k', models: [{ id: 'x' }] },
      dead: { baseURL: `http://127.0.0.1:${closedPort}/v1`, apiKey: 'local', models: [{ id: 'x' }] },
    },
  }), 'utf8');

  api = await import('../server/api.mjs');
  apiServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await api.handleApi(req, res, url);
    if (!handled) { res.writeHead(404); res.end('{}'); }
  });
  await listen(apiServer);
  base = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  await new Promise((resolve) => apiServer?.close(resolve) ?? resolve());
  await new Promise((resolve) => mock?.close(resolve) ?? resolve());
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function post(pathname, body) {
  const res = await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: res.status, data };
}

test('测试路由：models.json 里已保存回环 provider（127.0.0.1）放行，能列出模型', async () => {
  const res = await post('/api/models/providers/local/test');
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.ok, true);
  assert.equal(res.data.models[0].id, 'local-m');
});

test('测试路由：回环 provider 重定向到回环仍然放行（逐跳校验）', async () => {
  const res = await post('/api/models/providers/hop/test');
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.ok, true);
});

test('测试路由：回环 provider 重定向到其它私网被拒，且文案是「安全策略拒绝」不是「连不上」', async () => {
  const res = await post('/api/models/providers/redir/test');
  assert.equal(res.status, 400);
  assert.match(res.data.error, /安全策略拒绝/);
  assert.doesNotMatch(res.data.error, /连不上/);
  assert.match(res.data.error, /非公网地址/);
});

test('测试路由：其它私网（10/8、192.168/16）即使已保存也仍拒绝', async () => {
  for (const name of ['private-net', 'lan-net']) {
    const res = await post(`/api/models/providers/${name}/test`);
    assert.equal(res.status, 400, name);
    assert.match(res.data.error, /安全策略拒绝/);
    assert.doesNotMatch(res.data.error, /连不上/);
  }
});

test('测试路由：网络失败（回环上端口没开）说「连不上」，不冒充安全策略拒绝', async () => {
  const res = await post('/api/models/providers/dead/test');
  assert.equal(res.status, 400);
  assert.match(res.data.error, /连不上/);
  assert.doesNotMatch(res.data.error, /安全策略拒绝/);
});

test('发现路由：勾选本地服务（local:true）才放行回环；未勾选仍然拒绝且文案为安全策略拒绝', async () => {
  const ok = await post('/api/models/providers/discover', { baseURL: `http://127.0.0.1:${mock.address().port}/v1`, local: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.ok, true);
  assert.equal(ok.data.models[0].id, 'local-m');

  for (const body of [
    { baseURL: `http://127.0.0.1:${mock.address().port}/v1` },
    { baseURL: `http://127.0.0.1:${mock.address().port}/v1`, local: false },
  ]) {
    const denied = await post('/api/models/providers/discover', body);
    assert.equal(denied.status, 400);
    assert.match(denied.data.error, /安全策略拒绝/);
    assert.doesNotMatch(denied.data.error, /连不上/);
    assert.match(denied.data.error, /非公网地址/);
  }
});

test('发现路由：勾选本地服务也不放行 10/8 等其它私网；非法 URL 报安全策略拒绝', async () => {
  const lan = await post('/api/models/providers/discover', { baseURL: 'http://10.0.0.5:8080/v1', local: true });
  assert.equal(lan.status, 400);
  assert.match(lan.data.error, /安全策略拒绝/);
  assert.doesNotMatch(lan.data.error, /连不上/);

  const badUrl = await post('/api/models/providers/discover', { baseURL: 'ftp://example.com/v1', local: true });
  assert.equal(badUrl.status, 400);
  assert.match(badUrl.data.error, /安全策略拒绝/);
  assert.doesNotMatch(badUrl.data.error, /连不上/);
});

test('通用 safeFetchText 默认不放宽：models-live 用的入口仍拒绝回环', async () => {
  const { safeFetchText } = await import('../server/net-policy.mjs');
  await assert.rejects(() => safeFetchText(`http://127.0.0.1:${mock.address().port}/v1/models`), /非公网地址/);
});

test('sanity：测试用 models.json 在临时目录，未触碰仓库真实 models.json', () => {
  assert.ok(fsSync.existsSync(path.join(home, 'models.json')));
});
