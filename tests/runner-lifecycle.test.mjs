// 停止语义与轮次清理：真起内核子进程跑一轮（LLM 端点故意不可用），
// 加上对「停谁 / 状态怎么报」的确定性断言。
//
// 两条硬要求：
//   1. 停止请求 ≠ 已停止：请求发出是 requested，进程退出才 stopped；
//   2. 任何异常路径都不能让会话永久显示「正在跑」，也不能把 user / assistant 写两遍。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dirs = [];
let home;
let store;
let runner;

before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-runners-'));
  dirs.push(home);
  process.env.MY_AGENT_HOME = home;
  // 没有可用的模型端点：内核会尽快以错误收尾，正好用来测「异常路径也要干净退出」
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.OPENAI_API_KEY;
  await fs.mkdir(path.join(home, 'data'), { recursive: true });
  await fs.writeFile(path.join(home, 'models.json'), JSON.stringify({
    default: { provider: 'dead', model: 'dead-model' },
    providers: { dead: { baseURL: 'http://127.0.0.1:9/v1', models: [{ id: 'dead-model' }] } },
  }), 'utf8');
  store = await import('../server/store.mjs');
  runner = await import('../server/runner.mjs');
});

after(async () => {
  // 收掉测试期间起的常驻内核，别让它带着事件循环继续跑
  for (const [, host] of runner?._testState?.hosts ?? []) {
    try { host.child?.kill(); } catch { /* 已经退出 */ }
  }
  runner?._testState?.hosts?.clear();
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

function makeSession() {
  const member = store.createMember({ name: '测试委员' });
  const session = store.createSession(member, '测试会话');
  return { member, session };
}

function readTranscript(member, session) {
  // store 自己有读 transcript 的入口（面板就用它），直接复用，别另写一套解析
  return Promise.resolve(store.readTranscript(member.id, session.id, Number.MAX_SAFE_INTEGER));
}

test('streamTurn：模型端点不可用也要干净收尾（running 释放、只写一遍 user/assistant）', async () => {
  const { member, session } = makeSession();
  const events = [];
  const result = await runner.streamTurn(member, session, '随便问一句', (event) => events.push(event), {});
  assert.equal(result.ok, false, '端点不可用不该报成功');
  assert.ok(String(result.error ?? '').length > 0, '要给出可读的失败原因');
  assert.equal(runner.isRunning(member.id, session.id), false, '结束后 running 必须释放');
  assert.equal(runner._testState.children.size, 0, '一次性进程用完要从 children 里清掉');
  // 同一会话可以立刻再跑一轮（说明没有被卡在「正在跑」）
  const again = await runner.streamTurn(member, session, '再来一句', () => {}, {});
  assert.equal(again.ok, false);
  const transcript = await readTranscript(member, session);
  const users = transcript.filter((item) => item.role === 'user');
  const assistants = transcript.filter((item) => item.role === 'assistant');
  assert.equal(users.length, 2, `两轮应各写一条 user，实际 ${users.length}`);
  assert.equal(assistants.length, 2, `两轮应各写一条 assistant，实际 ${assistants.length}（重复写就会多出来）`);
});

test('runTurn：同样在端点不可用时干净收尾，不重复写 transcript', async () => {
  const { member, session } = makeSession();
  const result = await runner.runTurn(member, session, '问一句', {});
  assert.equal(result.ok, false);
  assert.equal(runner.isRunning(member.id, session.id), false);
  assert.equal(runner._testState.children.size, 0);
  const transcript = await readTranscript(member, session);
  assert.equal(transcript.filter((item) => item.role === 'user').length, 1);
  assert.equal(transcript.filter((item) => item.role === 'assistant').length, 1);
});

test('spawn 失败（工作目录不存在）：轮次失败但 running 一定释放', async () => {
  const { member, session } = makeSession();
  member.cwd = path.join(home, 'no-such-dir-20261214');
  member.workspace = member.cwd;
  const result = await runner.runTurn(member, session, '问一句', {});
  assert.equal(result.ok, false);
  assert.match(String(result.error ?? ''), /目录|cwd|ENOENT|失败|出错|不存在|配置|模型/i);
  assert.equal(runner.isRunning(member.id, session.id), false, '起不来也必须释放 running');
  assert.equal(runner._testState.children.size, 0);
});

test('轮次被中途杀掉：只收尾一次，running 释放，transcript 不重复', async () => {
  // 起一个「永远不回复」的模型端点，让这一轮停在等模型的地方，再从外部杀子进程
  const http = await import('node:http');
  const hanging = http.createServer(() => { /* 不回包 */ });
  await new Promise((resolve) => hanging.listen(0, '127.0.0.1', resolve));
  const baseURL = `http://127.0.0.1:${hanging.address().port}/v1`;
  await fs.writeFile(path.join(home, 'models.json'), JSON.stringify({
    default: { provider: 'hang', model: 'hang-model' },
    providers: { hang: { baseURL, models: [{ id: 'hang-model' }] } },
  }), 'utf8');

  const { member, session } = makeSession();
  try {
    // 走常驻路径：spawn 是同步的，host 一建立就能拿到子进程，不用猜冷启动要多久
    const promise = runner.streamTurn(member, session, '会卡住的一句', () => {}, {});
    const host = runner._testState.hosts.get(member.id);
    assert.ok(host?.child, '常驻路径应当立刻建立起内核进程');
    // 等它真的进入「等模型」的状态（pending 里有这一轮），再杀
    for (let i = 0; i < 40 && host.pending.size === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(host.pending.size > 0, '这一轮应当已经交给内核');
    host.child.kill();
    const result = await promise;
    assert.equal(result.ok, false, '被杀掉的一轮不该报成功');
    assert.equal(runner.isRunning(member.id, session.id), false, 'running 必须释放');
    assert.equal(runner._testState.children.has(`${member.id}/${session.id}`), false, 'children 必须清掉');
    const transcript = readTranscript(member, session);
    const entries = await transcript;
    assert.equal(entries.filter((item) => item.role === 'user').length, 1);
    assert.equal(entries.filter((item) => item.role === 'assistant').length, 1, 'error 与 close 前后脚触发也只能收尾一次');
  } finally {
    await new Promise((resolve) => hanging.close(resolve));
  }
});

test('常驻 host 写入 EPIPE：立即判死、结束其它 pending、回退一次性且只写一条 assistant', async () => {
  const { member, session } = makeSession();
  const other = makeSession();
  // 造一个「看起来还活着但 stdin 已经坏了」的 host
  const rejected = [];
  const host = {
    memberId: member.id,
    dead: false,
    pending: new Map(),
    nextId: 1,
    idleTimer: null,
    createdAt: Date.now(),
    readyMs: null,
    child: {
      pid: 999_123,
      stdin: { write() { throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }); } },
      kill() { return true; },
    },
    rejectAll(message) {
      for (const [, waiter] of host.pending) {
        rejected.push(message);
        waiter.reject(new Error(message));
      }
      host.pending.clear();
    },
  };
  // 另一个会话在这个 host 上挂着等（它的 pending 必须被一起结束）
  host.pending.set('other-1', {
    sessionId: other.session.id,
    timer: null,
    reject(error) { rejected.push(String(error.message)); },
    resolve() {},
  });
  runner._testState.hosts.set(member.id, host);
  runner._testState.running.add(`${other.member.id}/${other.session.id}`);

  try {
    const result = await runner.streamTurn(member, session, '写不进去的一句', () => {}, {});
    assert.equal(result.ok, false, '端点也不可用，这一轮应当失败');
    // host 必须立刻失效，而不是等后面的事件碰运气
    assert.equal(host.dead, true, 'host 应当立即被标记失效');
    assert.equal(runner._testState.hosts.has(member.id), false, '失效 host 必须从 hosts 里摘掉');
    assert.ok(rejected.some((line) => /HOST_WRITE_FAILED/.test(line)), `其它 pending 要被结束：${rejected.join('|')}`);
    // 回退路径仍然只写一遍
    const transcript = await readTranscript(member, session);
    assert.equal(transcript.filter((item) => item.role === 'user').length, 1);
    assert.equal(transcript.filter((item) => item.role === 'assistant').length, 1);
    // 下一轮不会复用这个坏 host：它会重新起一个，而且一定是另一个对象
    await runner.streamTurn(member, session, '再问一句', () => {}, {});
    const nextHost = runner._testState.hosts.get(member.id);
    assert.ok(nextHost, '下一轮应当重新建了一个 host');
    assert.notEqual(nextHost, host, '不能复用已经判死的 host');
    assert.notEqual(nextHost.dead, true);
    assert.equal(runner.isRunning(member.id, session.id), false);
    // 测试收尾：常驻进程会一直占着事件循环，必须自己收掉
    try { nextHost.child.kill(); } catch { /* 已退出 */ }
    runner._testState.hosts.delete(member.id);
  } finally {
    runner._testState.hosts.delete(member.id);
    runner._testState.running.delete(`${other.member.id}/${other.session.id}`);
    // 收掉可能新建的 host
    const left = runner._testState.hosts.get(member.id);
    try { left?.child?.kill(); } catch { /* 已退出 */ }
    runner._testState.hosts.delete(member.id);
  }
});

test('stop：kill() 返回 false 时区分「已退出」与「信号没发出去」', async () => {
  // 情形一：进程还活着但 kill 返回 false（信号没发出去）→ 必须报 failed
  const aliveChild = { exitCode: null, signalCode: null, kill() { return false; } };
  runner._testState.children.set('m-kill/m-a', aliveChild);
  runner._testState.running.add('m-kill/m-a');
  try {
    const result = runner.stopSession('m-kill', 'm-a');
    assert.equal(result.stopped, false, '信号没发出去不能说 stopped');
    assert.equal(result.state, 'failed');
    assert.match(String(result.error ?? ''), /STOP_KILL_NOT_DELIVERED/);
  } finally {
    runner._testState.children.delete('m-kill/m-a');
    runner._testState.running.delete('m-kill/m-a');
  }

  // 情形二：进程其实已经退出（exitCode 有值）→ 目标是停止的，只是不必再发信号
  const deadChild = { exitCode: 0, signalCode: null, kill() { return false; } };
  runner._testState.children.set('m-kill/m-b', deadChild);
  runner._testState.running.add('m-kill/m-b');
  try {
    const result = runner.stopSession('m-kill', 'm-b');
    assert.equal(result.stopped, true);
    assert.equal(result.state, 'stopped');
    assert.equal(result.confirmed, true);
    assert.match(String(result.note ?? ''), /已退出/);
  } finally {
    runner._testState.children.delete('m-kill/m-b');
    runner._testState.running.delete('m-kill/m-b');
  }
});

/* ---------------- 停止语义（可确定性断言） ---------------- */

function fakeHost({ failWrite = false, sessionId = 's1' } = {}) {
  const writes = [];
  return {
    memberId: 'm-stop',
    child: {
      stdin: {
        write(line) {
          if (failWrite) throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
          writes.push(line);
          return true;
        },
      },
    },
    pending: new Map([['req-1', { sessionId, resolve() {}, reject() {}, timer: null }]]),
    writes,
  };
}

test('stop：stdin 写失败如实报 failed，不能报 stopped', async () => {
  const host = fakeHost({ failWrite: true });
  runner._testState.hosts.set('m-stop', host);
  runner._testState.running.add('m-stop/s1');
  try {
    const result = runner.stopSession('m-stop', 's1');
    assert.equal(result.stopped, false, '请求没送到就不能说 stopped');
    assert.equal(result.state, 'failed');
    assert.equal(result.requested, false);
    assert.match(String(result.error ?? ''), /STOP_SIGNAL_FAILED/);
    assert.equal(host.writes.length, 0);
  } finally {
    runner._testState.hosts.delete('m-stop');
    runner._testState.running.delete('m-stop/s1');
  }
});

test('stop：请求发出是 requested，确认停下才是 stopped', async () => {
  const host = fakeHost();
  runner._testState.hosts.set('m-stop', host);
  runner._testState.running.add('m-stop/s1');
  try {
    const quick = runner.stopSession('m-stop', 's1');
    assert.deepEqual(
      { stopped: quick.stopped, state: quick.state, requested: quick.requested, confirmed: quick.confirmed },
      { stopped: true, state: 'requested', requested: true, confirmed: false },
      '默认不等待：只说请求已发出',
    );
    assert.equal(host.writes.length, 1);
    assert.match(host.writes[0], /"action":"stop"/);

    // 内核真的停下（running 被清掉）之后，confirmMs 的等待要报 stopped
    const waiting = runner.stopSession('m-stop', 's1', { confirmMs: 2000 });
    setTimeout(() => runner._testState.running.delete('m-stop/s1'), 80);
    const confirmed = await waiting;
    assert.equal(confirmed.state, 'stopped');
    assert.equal(confirmed.confirmed, true);
  } finally {
    runner._testState.hosts.delete('m-stop');
    runner._testState.running.delete('m-stop/s1');
  }
});

test('stop：一次性的会话进程走 kill，报 terminating；无关会话不受影响', async () => {
  let killed = 0;
  const child = { kill() { killed += 1; } };
  runner._testState.children.set('m-stop2/s-once', child);
  runner._testState.running.add('m-stop2/s-once');
  runner._testState.running.add('m-stop2/s-other');
  try {
    const result = runner.stopSession('m-stop2', 's-once');
    assert.equal(result.stopped, true);
    assert.equal(result.state, 'terminating');
    assert.equal(killed, 1);
    // 同委员的另一个会话不该被动到
    assert.equal(runner.isRunning('m-stop2', 's-other'), true);
    assert.equal(runner._testState.children.has('m-stop2/s-other'), false, '不该给别的会话凭空建 child');
  } finally {
    runner._testState.children.delete('m-stop2/s-once');
    runner._testState.running.delete('m-stop2/s-once');
    runner._testState.running.delete('m-stop2/s-other');
  }
});

test('stop：会话没在跑时什么都不做（不误停「最后一个」）', () => {
  const host = fakeHost();
  runner._testState.hosts.set('m-stop3', host);
  try {
    const result = runner.stopSession('m-stop3', 's-not-running');
    assert.deepEqual(result, { stopped: false, state: 'none', requested: false, confirmed: false });
    assert.equal(host.writes.length, 0, '没在跑的会话不该收到 stop 指令');
    assert.deepEqual(runner.stopSession('m-stop3', ''), { stopped: false, state: 'none', requested: false, confirmed: false });
  } finally {
    runner._testState.hosts.delete('m-stop3');
  }
});
