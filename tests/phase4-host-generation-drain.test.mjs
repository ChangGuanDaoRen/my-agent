// Phase 4.3 / 7.4：Host Generation / Drain 真实进程协作：
// 旧 Host 存活时新 Host 不恢复其 Run；旧 Host 正常完成并退出；旧 Host 真崩溃后新 Host 安全恢复原 Run。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { inspectRunEventLog, listRunLogFiles } from '../kernel/runtime/event-store.mjs';
import { inspectRunOwnership } from '../kernel/runtime/run-owner.mjs';
import { loadHistory } from '../kernel/session.mjs';

let home; let store; let runner; let server;
const dirs = [];
const heldReleases = [];
let holdTags = new Set();
const seen = [];
let phase = 'normal';

before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-p4-gen-'));
  dirs.push(home);
  process.env.MY_AGENT_HOME = home;
  server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
    const users = (body?.messages ?? []).filter((m) => m.role === 'user').map((m) => String(m.content));
    const tag = users.at(-1) ?? '';
    seen.push({ tag, length: String(body?.messages?.length ?? 0) });
    const send = (text) => {
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], finish_reason: 'stop', usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };
    if (holdTags.has(tag)) {
      const release = () => { if (!res.destroyed && !res.writableEnded) send(`完成:${tag}`); };
      heldReleases.push(release);
      res.on('close', () => { /* 旧 Host 崩溃时连接关闭；不自动回包 */ });
      return;
    }
    send(`完成:${tag}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  await fs.mkdir(path.join(home, 'data'), { recursive: true });
  await fs.writeFile(path.join(home, 'models.json'), JSON.stringify({
    default: { provider: 'local', model: 'fake' },
    providers: { local: { baseURL: base, apiKey: 'test-only-key', models: [{ id: 'fake' }] } },
  }), 'utf8');
  store = await import('../server/store.mjs');
  runner = await import('../server/runner.mjs');
});
after(async () => {
  for (const release of heldReleases.splice(0)) { try { release(); } catch { /* ignore */ } }
  for (const host of [...(runner?._testState?.hosts?.values() ?? []), ...(runner?._testState?.drainingHosts ?? [])]) {
    try { host.child?.kill('SIGKILL'); } catch { /* ignore */ }
  }
  runner?._testState?.hosts?.clear?.();
  runner?._testState?.drainingHosts?.clear?.();
  await new Promise((resolve) => server.close(resolve));
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(20); }
  return false;
};
function runInfo(memberDir, sessionId) {
  return listRunLogFiles(memberDir).filter((item) => item.sessionId === sessionId).map((info) => {
    const log = inspectRunEventLog({ memberDir, sessionId, runId: info.runId });
    return {
      ...info, events: log.events,
      status: [...log.events].reverse().find((e) => e.type.startsWith('run/'))?.payload?.run?.status ?? null,
    };
  });
}
function memberDirOf(member) { return store.memberDir(member.id); }

test('Host Generation / Drain：旧 Host 活跃 Run 正常完成，新 Generation 不错误恢复旧 Run、服务新请求并回收资源', async () => {
  phase = 'normal';
  const member = store.createMember({ name: '代际委员' });
  const a = store.createSession(member, '旧代会话');
  const b = store.createSession(member, '新代会话');
  holdTags = new Set(['旧代慢任务']);
  const releaseBefore = heldReleases.length;
  const eventsA = [];
  const pA = runner.streamTurn(member, a, '旧代慢任务', (e) => eventsA.push(e), {});
  assert.ok(await waitFor(() => seen.some((item) => item.tag === '旧代慢任务')), '旧 Host 正在执行旧 Run');
  const oldHost = runner._testState.hosts.get(member.id);
  assert.ok(oldHost && oldHost.pending.size >= 1);
  const oldGen = oldHost.generationId;
  assert.ok(await waitFor(() => runInfo(memberDirOf(member), a.id).some((r) => r.status === 'running')), '旧 Run running 落盘');
  const oldRun = runInfo(memberDirOf(member), a.id).find((r) => r.status === 'running');
  const oldOwn = inspectRunOwnership({ memberDir: memberDirOf(member), sessionId: a.id, runId: oldRun.runId });
  assert.equal(oldOwn.state, 'alive');
  assert.equal(oldOwn.owner.pid, oldHost.child.pid);
  assert.equal(oldOwn.owner.generationId, oldGen);
  // 触发代码更新 drain：旧 Host 进入 draining，不 kill；新请求由新 generation 的 Host 执行
  oldHost.codeFingerprint = 'old-fingerprint-phase4-test';
  const pB = runner.streamTurn(member, b, '新代任务', () => {}, {});
  assert.ok(await waitFor(() => runner._testState.hosts.get(member.id) && runner._testState.hosts.get(member.id) !== oldHost), '应启动新 generation Host');
  const newHost = runner._testState.hosts.get(member.id);
  assert.ok(newHost.generationId > oldGen);
  assert.equal(oldHost.dead, false, '旧 Host 不能因 drain 被杀');
  assert.ok(await waitFor(() => runInfo(memberDirOf(member), b.id).some((r) => r.status === 'completed')), '新 Host 完成新请求');
  const newRun = runInfo(memberDirOf(member), b.id)[0];
  const newOwn = inspectRunOwnership({ memberDir: memberDirOf(member), sessionId: b.id, runId: newRun.runId });
  assert.equal(newOwn.owner.generationId, newHost.generationId);
  assert.equal(newOwn.owner.pid, newHost.child.pid);
  // 新 Host 启动扫描在中途已完成（B 已 served）；旧 Host 仍存活，旧 Run 不得被恢复/打断
  await sleep(250);
  const oldDuring = runInfo(memberDirOf(member), a.id).find((r) => r.runId === oldRun.runId);
  assert.equal(oldDuring.status, 'running');
  assert.equal(oldDuring.events.some((e) => e.type === 'run/interrupted' || e.type === 'run/resumed' || e.type === 'recovery/applied'), false, '存活旧 Owner 的 Run 不得被新 Host 恢复');
  assert.equal(inspectRunOwnership({ memberDir: memberDirOf(member), sessionId: a.id, runId: oldRun.runId }).owner.pid, oldHost.child.pid);
  // 放行旧 Run：旧 Host 正常收尾，Run 只完成一次
  for (const release of heldReleases.slice(releaseBefore)) release();
  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(resA.ok, true, `旧 Run 应正常完成：${resA.error ?? ''}`);
  assert.equal(resA.answer, '完成:旧代慢任务');
  assert.equal(resB.ok, true);
  assert.equal(resB.answer, '完成:新代任务');
  const oldAfter = runInfo(memberDirOf(member), a.id);
  assert.equal(oldAfter.length, 1, '旧 Run 不创建第二个 Run');
  assert.equal(oldAfter[0].runId, oldRun.runId);
  assert.equal(oldAfter[0].status, 'completed');
  assert.equal(oldAfter[0].events.filter((e) => e.type === 'run/started').length, 1);
  assert.equal(oldAfter[0].events.filter((e) => e.type === 'run/completed').length, 1);
  assert.equal(oldAfter[0].events.some((e) => e.type === 'run/interrupted'), false);
  assert.ok(await waitFor(() => inspectRunOwnership({ memberDir: memberDirOf(member), sessionId: a.id, runId: oldRun.runId }).state === 'released'));
  assert.ok(await waitFor(() => oldHost.dead === true || oldHost.state === 'stopping' || oldHost.state === 'dead'), '旧 Host pending 归零后优雅退出/资源回收');
  assert.equal(eventsA.some((e) => e.type === 'final' && e.reason?.kind === 'completed' || e.type === 'final'), true);
  // 清理当前新 Host；保留测试隔离
  try { newHost.child.kill('SIGKILL'); } catch { /* ignore */ }
  runner._testState.hosts.delete(member.id);
});

test('Host Generation / Drain：旧 Host 真崩溃（SIGKILL）→ 新 Host 启动恢复其 Run，原 Run ID/失败 Step/历史正确，不重复执行', async () => {
  phase = 'crash';
  const member = store.createMember({ name: '崩溃代际委员' });
  const a = store.createSession(member, '崩溃会话');
  const b = store.createSession(member, '后续会话');
  holdTags = new Set(['崩溃前任务']);
  const eventsA = [];
  const pA = runner.streamTurn(member, a, '崩溃前任务', (e) => eventsA.push(e), {});
  assert.ok(await waitFor(() => seen.some((item) => item.tag === '崩溃前任务')), '旧 Host 已把请求送到模型');
  const oldHost = runner._testState.hosts.get(member.id);
  assert.ok(oldHost?.child?.pid);
  const oldGen = oldHost.generationId;
  assert.ok(await waitFor(() => runInfo(memberDirOf(member), a.id).some((r) => r.status === 'running')));
  const oldRun = runInfo(memberDirOf(member), a.id).find((r) => r.status === 'running');
  assert.equal(inspectRunOwnership({ memberDir: memberDirOf(member), sessionId: a.id, runId: oldRun.runId }).owner.pid, oldHost.child.pid);
  // 真正杀掉旧 Host；旧请求在 runner 侧以错误收尾（不伪造成功）
  oldHost.child.kill('SIGKILL');
  const resA = await pA;
  assert.equal(resA.ok, false, '旧 Host 被杀，原 HTTP/流请求不得报成功');
  assert.match(String(resA.error ?? ''), /HOST_CLOSED|已退出|signal/i);
  assert.ok(await waitFor(() => inspectRunOwnership({ memberDir: memberDirOf(member), sessionId: a.id, runId: oldRun.runId }).state === 'dead'), '旧 Owner PID 失效');
  // 新请求触发新 Generation Host；启动屏障应识别失效 Owner 并恢复旧 Run（模型层安全恢复）
  holdTags = new Set();
  const seenBeforeResume = seen.length;
  const pB = runner.streamTurn(member, b, '崩溃后新任务', () => {}, {});
  assert.ok(await waitFor(() => runInfo(memberDirOf(member), a.id).some((r) => r.status === 'completed'), 10000), `旧 Run 应被新 Host 恢复完成：${JSON.stringify(runInfo(memberDirOf(member), a.id).map((r) => [r.status, r.events.map((e) => e.type)]))}`);
  const resB = await pB;
  assert.equal(resB.ok, true, `新请求应完成：${resB.error ?? ''}`);
  assert.equal(resB.answer, '完成:崩溃后新任务');
  const newHost = runner._testState.hosts.get(member.id);
  assert.ok(newHost && newHost.generationId > oldGen);
  const recovered = runInfo(memberDirOf(member), a.id);
  assert.equal(recovered.length, 1, '恢复不创建第二个 Run');
  assert.equal(recovered[0].runId, oldRun.runId);
  assert.equal(recovered[0].status, 'completed');
  const types = recovered[0].events.map((e) => e.type);
  assert.ok(types.includes('run/interrupted'));
  assert.ok(types.includes('recovery/applied'));
  assert.ok(types.includes('run/resumed'));
  assert.ok(types.includes('run/completed'));
  assert.equal(types.filter((t) => t === 'run/completed').length, 1);
  const stepStates = new Set(recovered[0].events.filter((e) => e.type === 'step/failed' || e.type === 'step/completed').map((e) => e.type));
  assert.equal(stepStates.has('step/failed'), true, '崩在模型请求中：原模型 Step 保留 failed');
  assert.equal(stepStates.has('step/completed'), true, '恢复重新请求模型：新 Step completed');
  // 恢复请求带原用户消息（模型看到过原请求），新任务与恢复消息不串
  const afterSeen = seen.slice(seenBeforeResume);
  assert.ok(afterSeen.some((s) => s.tag.includes('崩溃前任务')), '恢复模型请求包含原请求文本');
  assert.ok(afterSeen.some((s) => s.tag.includes('崩溃后新任务')));
  // Session History 不重复（内核历史）
  const history = loadHistory(memberDirOf(member), a.id);
  assert.equal(history.filter((m) => m.role === 'user' && m.content === '崩溃前任务').length, 1);
  assert.equal(history.filter((m) => m.role === 'assistant' && m.content === '完成:崩溃前任务').length, 1);
  assert.ok(await waitFor(() => inspectRunOwnership({ memberDir: memberDirOf(member), sessionId: a.id, runId: oldRun.runId }).state === 'released'));
  try { newHost.child.kill('SIGKILL'); } catch { /* ignore */ }
  runner._testState.hosts.delete(member.id);
});
