// P1-2 / P1-3：Host 代码更新 drain（不杀在途工具/模型请求）；queued 与 running 状态准确、停止排队不触发工具。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

let home;
let store;
let runner;
let server;
let requests = 0;
const dirs = [];

before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-drain-'));
  dirs.push(home);
  process.env.MY_AGENT_HOME = home;
  server = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain request */ }
    requests += 1;
    await new Promise((resolve) => setTimeout(resolve, 450));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '回答完成' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  await fs.mkdir(path.join(home, 'data'), { recursive: true });
  await fs.writeFile(path.join(home, 'models.json'), JSON.stringify({
    default: { provider: 'local', model: 'm' },
    providers: { local: { baseURL: base, apiKey: 'test-only-key', models: [{ id: 'm' }] } },
  }), 'utf8');
  store = await import('../server/store.mjs');
  runner = await import('../server/runner.mjs');
});

after(async () => {
  for (const host of [...runner._testState.hosts.values(), ...runner._testState.drainingHosts]) {
    try { host.child?.kill(); } catch { /* 已退 */ }
  }
  await new Promise((resolve) => server.close(resolve));
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

const waitFor = async (fn, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return false;
};

test('代码指纹变化：旧 Host 标 draining 不 kill/reject，在途请求照常完成，新请求由新 generation 承担', async () => {
  const member = store.createMember({ name: 'drain 委员' });
  const a = store.createSession(member, '会话 A');
  const b = store.createSession(member, '会话 B');
  requests = 0;
  const eventsA = [];
  const pA = runner.streamTurn(member, a, 'A 问题', (e) => eventsA.push(e), {});
  assert.ok(await waitFor(() => runner._testState.hosts.get(member.id)?.pending.size > 0), '旧 host 应收到 A 请求');
  const oldHost = runner._testState.hosts.get(member.id);
  const oldGen = oldHost.generationId;
  oldHost.codeFingerprint = 'old-fingerprint-for-test';
  const pB = runner.streamTurn(member, b, 'B 问题', () => {}, {});
  assert.ok(await waitFor(() => runner._testState.hosts.get(member.id) && runner._testState.hosts.get(member.id) !== oldHost), '应创建新 generation host');
  const newHost = runner._testState.hosts.get(member.id);
  assert.ok(newHost.generationId > oldGen);
  assert.equal(oldHost.dead, false, '旧 Host 不能因代码更新被杀');
  assert.ok(['draining', 'stopping'].includes(oldHost.state), `旧 Host 应为 draining/stopping，实际 ${oldHost.state}`);
  assert.equal(oldHost.pending.size >= 1, true, '旧 Host 仍持有 A 在途请求');
  assert.equal(runner._testState.drainingHosts.has(oldHost), true);
  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(resA.ok, true, `A 应正常完成（旧 Host 在途不被打断）：${resA.error ?? ''}`);
  assert.equal(resA.answer, '回答完成');
  assert.equal(resB.ok, true, `B 应由新 Host 完成：${resB.error ?? ''}`);
  assert.equal(oldHost.pending.size, 0);
  assert.ok(await waitFor(() => oldHost.dead === true || oldHost.state === 'stopping'), '旧 Host 空闲后优雅退出');
  assert.equal(eventsA.some((e) => e.type === 'final'), true);
  try { newHost.child.kill(); } catch { /* ignore */ }
  runner._testState.hosts.delete(member.id);
});

test('同一委员两个会话排队：B 显示 queued 而不是 running；停止 B 取消排队且 B 不调用模型', async () => {
  const member = store.createMember({ name: 'queue 委员' });
  const a = store.createSession(member, '队列 A');
  const b = store.createSession(member, '队列 B');
  requests = 0;
  const pA = runner.streamTurn(member, a, 'A 运行', () => {}, {});
  assert.ok(await waitFor(() => runner.isRunning(member.id, a.id)), 'A 应进入 running');
  const pB = runner.streamTurn(member, b, 'B 排队', () => {}, {});
  assert.ok(await waitFor(() => runner.isQueued(member.id, b.id)), 'B 立即处于 queued');
  assert.equal(runner.isRunning(member.id, b.id), false, 'queued 不能算 running');
  const shell = store.memberShell(store.loadMember(member.id));
  const viewB = shell.sessions.find((s) => s.id === b.id);
  assert.equal(viewB.queued, true);
  assert.equal(viewB.running, false);
  // 停止排队中的 B：不启动工具/模型执行
  const stopped = runner.stopSession(member.id, b.id, { confirmMs: 1500 });
  const resultB = await pB;
  await stopped;
  assert.equal(resultB.ok, false);
  assert.match(String(resultB.error ?? ''), /已停止/);
  const resultA = await pA;
  assert.equal(resultA.ok, true);
  await waitFor(() => !runner._testState.running.has(`${member.id}/${a.id}`));
  assert.equal(requests, 1, 'B 被排队取消，只有 A 真正调用模型');
  assert.equal(runner.isQueued(member.id, b.id), false);
  const host = runner._testState.hosts.get(member.id);
  try { host?.child?.kill(); } catch { /* ignore */ }
  runner._testState.hosts.delete(member.id);
});
