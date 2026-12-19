// 名字与简介各改各的：只发 tagline 不能被「名字不能为空」挡住。
// 2026-12-18 面板实测：点「改简介」输入文字保存 → toast「保存失败：名字不能为空」，
// curl -d '{"tagline":"..."}' 同样 400。根因是 POST /name 无条件要求 name。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dirs = [];
let server;
let store;
let api;
let base;

after(async () => {
  await new Promise((resolve) => { server?.closeAllConnections?.(); server ? server.close(resolve) : resolve(); });
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});

test('POST /name：只给 tagline 能存下简介，名字不变', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-tagline-'));
  dirs.push(home);
  process.env.MY_AGENT_HOME = home;
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  await fsp.writeFile(path.join(home, 'models.json'), JSON.stringify({
    default: { provider: 'p', model: 'm' },
    providers: { p: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'k', models: [{ id: 'm', contextWindow: 20000, maxTokens: 1000 }] } },
  }), 'utf8');
  store = await import('../server/store.mjs');
  api = await import('../server/api.mjs');
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await api.handleApi(req, res, url);
    if (!handled) { res.writeHead(404); res.end('{}'); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  const member = store.createMember({ name: '简介委员' });
  const post = async (body) => {
    const res = await fetch(`${base}/api/members/${member.id}/name`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };

  // 旧实现在这里返回 400「名字不能为空」
  const onlyTagline = await post({ tagline: '只改简介' });
  assert.equal(onlyTagline.status, 200, JSON.stringify(onlyTagline.data));
  assert.equal(onlyTagline.data.tagline, '只改简介');
  assert.equal(onlyTagline.data.name, '简介委员', '名字不能被顺手改掉');

  // 只改名字，简介保留
  const onlyName = await post({ name: '新名字' });
  assert.equal(onlyName.status, 200, JSON.stringify(onlyName.data));
  assert.equal(onlyName.data.name, '新名字');
  assert.equal(onlyName.data.tagline, '只改简介');

  // 给了 name 就必须非空
  const emptyName = await post({ name: '   ' });
  assert.equal(emptyName.status, 400);
  assert.match(emptyName.data.error, /名字不能为空/);

  // 什么都没给：明确报错，不是静默成功
  const nothing = await post({});
  assert.equal(nothing.status, 400);
  assert.match(nothing.data.error, /没有要改的内容/);

  // 简介超长按 60 字截断
  const long = await post({ tagline: '简'.repeat(200) });
  assert.equal(long.status, 200);
  assert.equal(long.data.tagline.length, 60);

  // 清空简介是合法操作（不是「没给」）
  const cleared = await post({ tagline: '' });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.tagline, '');
});
