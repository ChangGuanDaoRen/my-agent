// 模型按钮每点一次：从上游 /models 拉当前可用模型与思考档位（reasoning_efforts/can_disable）；
// 已保存回环 provider 允许刷新，非回环私网仍拒绝；失败保留旧缓存。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

let home;
let mock;
let apiServer;
let base;
let api;
let phase = 1;
let fail = false;

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-models-live-'));
  process.env.MY_AGENT_HOME = home;
  mock = http.createServer((req, res) => {
    if (req.url !== '/v1/models') { res.writeHead(404); res.end('{}'); return; }
    if (fail) { res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"error":"down"}'); return; }
    const data = phase === 1
      ? [
        { id: 'm1', provider: 'workbuddy', reasoning_efforts: ['low', 'medium', 'high'], reasoning_can_disable: true, capabilities: { reasoning: true } },
        // 同名模型来自多个提供者：models.json 声明 gatewayProvider=workbuddy 时应选 workbuddy 的档位。
        { id: 'm2', provider: 'codearts', reasoning_efforts: ['low'], reasoning_can_disable: false, capabilities: { reasoning: true } },
        { id: 'm2', provider: 'workbuddy', reasoning_efforts: ['low', 'high'], reasoning_can_disable: false, capabilities: { reasoning: true } },
      ]
      : [
        { id: 'm2', provider: 'workbuddy', reasoning_efforts: ['low', 'high', 'max'], reasoning_can_disable: true, capabilities: { reasoning: true } },
      ];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data }));
  });
  await listen(mock);
  const port = mock.address().port;
  await fs.mkdir(path.join(home, 'data'), { recursive: true });
  await fs.writeFile(path.join(home, 'models.json'), JSON.stringify({
    default: { provider: 'gw', model: 'old-model' },
    providers: {
      gw: {
        displayName: 'AI Gateway Hub',
        api: 'openai-completions',
        baseURL: `http://127.0.0.1:${port}/v1`,
        apiKey: 'local',
        models: [{ id: 'old-model', reasoning: false }, { id: 'm2', gatewayProvider: 'workbuddy', reasoning: true }],
      },
      lan: {
        displayName: 'LAN',
        baseURL: 'http://10.0.0.9:8080/v1',
        apiKey: 'k',
        models: [{ id: 'x' }],
      },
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
  await fs.rm(home, { recursive: true, force: true }).catch(() => {});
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

test('provider 专用刷新：拉回上游模型与思考档位，写缓存并返回新目录', async () => {
  const res = await post('/api/models/refresh', { provider: 'gw' });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.ok, true);
  assert.equal(res.data.status.gw.ok, true);
  assert.equal(res.data.status.gw.count, 2);
  const provider = res.data.models.providers.gw;
  assert.deepEqual(provider.models, ['m1', 'm2']);
  assert.deepEqual(provider.modelInfo['m1'].thinkingLevelMap, { low: 'low', medium: 'medium', high: 'high', off: 'none' });
  assert.equal(provider.modelInfo['m1'].reasoning, true);
  assert.deepEqual(provider.modelInfo['m2'].thinkingLevelMap, { low: 'low', high: 'high' });
  const live = JSON.parse(await fs.readFile(path.join(home, 'data', 'models-live.json'), 'utf8'));
  assert.deepEqual(live.__models.gw, ['m1', 'm2']);
  assert.equal(live.__gatewayProviders.gw.m1, 'workbuddy');
  assert.equal(live.__gatewayProviders.gw.m2, 'workbuddy');
  // models.json 未写死的新模型也要能从实时缓存里拿到网关 provider。
  const { loadModel } = await import('../kernel/model.mjs');
  const liveOnly = loadModel({ model: { provider: 'gw', model: 'm1' } });
  assert.equal(liveOnly.gatewayProvider, 'workbuddy');
  assert.equal(liveOnly.baseUrl, `http://127.0.0.1:${mock.address().port}/v1`);
});

test('再次点击：上游模型列表与档位更新（不是写死缓存）', async () => {
  phase = 2;
  const res = await post('/api/models/refresh', { provider: 'gw' });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const provider = res.data.models.providers.gw;
  assert.deepEqual(provider.models, ['m2']);
  assert.deepEqual(provider.modelInfo['m2'].thinkingLevelMap, { low: 'low', high: 'high', max: 'max', off: 'none' });
  assert.equal(provider.modelInfo['m1'], undefined);
});

test('上游失败：状态报错并保留上次缓存；其它私网 provider 仍被安全策略拒绝', async () => {
  fail = true;
  const failed = await post('/api/models/refresh', { provider: 'gw' });
  assert.equal(failed.status, 200, JSON.stringify(failed.data));
  assert.equal(failed.data.status.gw.ok, false);
  assert.match(failed.data.status.gw.error, /503/);
  assert.deepEqual(failed.data.models.providers.gw.models, ['m2']);

  fail = false;
  const lan = await post('/api/models/refresh', { provider: 'lan' });
  assert.equal(lan.status, 200, JSON.stringify(lan.data));
  assert.equal(lan.data.status.lan.ok, false);
  assert.match(lan.data.error || '', /安全策略拒绝|非公网地址/);
});
