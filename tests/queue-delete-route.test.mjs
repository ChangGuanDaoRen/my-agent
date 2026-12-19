// 第八轮：DELETE 队列项不能被「删会话」路由截胡；会话在跑时挂队列；内核取走队列会发 steer_applied 事件。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dirs = [];
let home;
let store;
let api;
let server;
let base;
let running;
let queueFileOf;

function listen(srv, host = '127.0.0.1') {
  return new Promise((resolve) => srv.listen(0, host, resolve));
}

before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-queue-route-'));
  dirs.push(home);
  process.env.MY_AGENT_HOME = home;
  await fs.mkdir(path.join(home, 'data'), { recursive: true });
  await fs.writeFile(path.join(home, 'models.json'), JSON.stringify({
    default: { provider: 'p', model: 'm' },
    providers: { p: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'k', models: [{ id: 'm', contextWindow: 20000, maxTokens: 1000 }] } },
  }), 'utf8');
  store = await import('../server/store.mjs');
  api = await import('../server/api.mjs');
  ({ running } = await import('../server/runtime.mjs'));
  ({ queueFileOf } = await import('../kernel/queue.mjs'));
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await api.handleApi(req, res, url);
    if (!handled) { res.writeHead(404); res.end('{}'); }
  });
  await listen(server);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server?.close(resolve) ?? resolve());
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

function makeSession(tag) {
  const member = store.createMember({ name: `队列测试${tag}` });
  const session = store.createSession(member, `会话${tag}`);
  const dir = store.memberDir(member.id);
  const transcriptFile = store.sessionFile(member.id, session.id);
  fsSync.mkdirSync(path.dirname(transcriptFile), { recursive: true });
  fsSync.writeFileSync(transcriptFile, `${JSON.stringify({ role: 'user', text: '你好' })}\n`, 'utf8');
  fsSync.mkdirSync(path.join(dir, 'kernel'), { recursive: true });
  fsSync.writeFileSync(path.join(dir, 'kernel', `${session.id}.jsonl`), `${JSON.stringify({ role: 'user', content: '你好' })}\n`, 'utf8');
  return { member, session, dir, transcriptFile };
}

function writeQueue(dir, sessionId, items) {
  const file = queueFileOf(dir, sessionId);
  fsSync.mkdirSync(path.dirname(file), { recursive: true });
  fsSync.writeFileSync(file, JSON.stringify(items), 'utf8');
  return file;
}

async function call(method, pathname, body) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { status: res.status, data };
}

test('会话在跑时：DELETE 队列项返回 200（removed），不是 409，且会话仍在', async () => {
  const { member, session, dir, transcriptFile } = makeSession('运行中');
  const queue = [
    { id: 'q-run-1', kind: 'steer', text: '排队 指令 两步工具为何看不到调用', at: new Date().toISOString() },
    { id: 'q-run-2', kind: 'steer', text: '第二条', at: new Date().toISOString() },
  ];
  const queueFile = writeQueue(dir, session.id, queue);
  running.add(`${member.id}/${session.id}`);
  try {
    const res = await call('DELETE', `/api/members/${member.id}/sessions/${session.id}/queue/q-run-1`);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.removed, true);
    assert.deepEqual(res.data.items.map((item) => item.id), ['q-run-2']);
    // 会话没被删：member.json 列表、transcript、canonical 历史都在
    const reloaded = store.loadMember(member.id);
    assert.ok(reloaded.sessions.some((item) => item.id === session.id), '会话必须还在');
    assert.ok(fsSync.existsSync(transcriptFile));
    assert.ok(fsSync.existsSync(path.join(dir, 'kernel', `${session.id}.jsonl`)));
    // 队列文件也确实删掉了这一条
    const left = JSON.parse(fsSync.readFileSync(queueFile, 'utf8'));
    assert.deepEqual(left.map((item) => item.id), ['q-run-2']);

    // 已被取走/不存在的 id：200 removed:false，不是 409；会话仍在
    const miss = await call('DELETE', `/api/members/${member.id}/sessions/${session.id}/queue/q-nope`);
    assert.equal(miss.status, 200);
    assert.equal(miss.data.removed, false);
    assert.ok(store.loadMember(member.id).sessions.some((item) => item.id === session.id));
  } finally {
    running.delete(`${member.id}/${session.id}`);
  }
});

test('会话不在跑时：DELETE 队列项只删队列项，不会误删整个会话', async () => {
  const { member, session, dir, transcriptFile } = makeSession('不在跑');
  const queueFile = writeQueue(dir, session.id, [
    { id: 'q-idle-1', kind: 'steer', text: '唯一一条', at: new Date().toISOString() },
  ]);
  const res = await call('DELETE', `/api/members/${member.id}/sessions/${session.id}/queue/q-idle-1`);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.removed, true);
  assert.deepEqual(res.data.items, []);
  // 会话仍在（修复前这里会把整个会话删掉并返回 200）
  assert.ok(store.loadMember(member.id).sessions.some((item) => item.id === session.id), '会话不能被误删');
  assert.ok(fsSync.existsSync(transcriptFile), 'transcript 文件不能被误删');
  assert.ok(fsSync.existsSync(path.join(dir, 'kernel', `${session.id}.jsonl`)), 'canonical 历史不能被误删');
  assert.equal(fsSync.existsSync(queueFile), false, '最后一条删掉后队列文件按约定移除');
});

test('DELETE /api/members/:id/sessions/:sid 仍然能删会话（路由没被改坏）', async () => {
  const { member, session, transcriptFile } = makeSession('删会话');
  const res = await call('DELETE', `/api/members/${member.id}/sessions/${session.id}`);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.ok, true);
  assert.equal(store.loadMember(member.id).sessions.some((item) => item.id === session.id), false);
  assert.equal(fsSync.existsSync(transcriptFile), false);
});

test('单会话 GET 返回 session.running（刷新后被动实时/停止入口依据，以服务端实时状态为准）', async () => {
  const { member, session } = makeSession('running字段');
  const before = await call('GET', `/api/members/${member.id}/sessions/${session.id}`);
  assert.equal(before.status, 200);
  assert.equal(before.data.session.running, false);

  running.add(`${member.id}/${session.id}`);
  try {
    const during = await call('GET', `/api/members/${member.id}/sessions/${session.id}`);
    assert.equal(during.data.session.running, true);
  } finally {
    running.delete(`${member.id}/${session.id}`);
  }
});

test('内核在回合边界取走 steer 队列时会发 steer_applied 事件（界面据此立刻刷新排队条）', async () => {
  const memberDir = path.join(home, 'member-steer');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const sessionId = 's-steer-test';
  const qFile = queueFileOf(memberDir, sessionId);
  await fs.mkdir(path.dirname(qFile), { recursive: true });
  await fs.writeFile(qFile, JSON.stringify([
    { id: 'q-steer-1', kind: 'steer', text: '运行中追加的指令', at: new Date().toISOString() },
  ]), 'utf8');

  const modelServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '收到' } }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await listen(modelServer);
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const events = [];
    const runtime = { tools: [], stats: { mcpMs: 0 }, close() {} };
    const llm = {
      baseUrl: `http://127.0.0.1:${modelServer.address().port}/v1`,
      apiKey: 'test-only', model: 'gpt-4o-mini', maxTokens: 512, temperature: 0,
      contextWindow: 128000, timeoutMs: 5000, maxSteps: 4, input: ['text'],
    };
    await runTurn({
      member: { id: 'm-steer', name: 't' }, memberDir, sessionId, text: '开始', emit: (event) => events.push({ ...event }), llm, runtime,
    });
    const applied = events.filter((event) => event.type === 'steer_applied');
    assert.ok(applied.length > 0, '取走队列必须发 steer_applied 事件');
    assert.equal(applied[0].count, 1);
    assert.deepEqual(applied[0].ids, ['q-steer-1']);
    assert.equal(fsSync.existsSync(qFile), false, '取走后队列文件应按约定移除');
  } finally {
    await new Promise((resolve) => modelServer.close(resolve));
  }
});
