// Phase 4.3/7.5：真实 Node 子进程 SIGKILL + 真实文件系统恢复（queued Run、模型中断安全恢复、已派发未知副作用阻断不重派发）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectRunEventLog, listRunLogFiles, runEventLogFile } from '../kernel/runtime/event-store.mjs';
import { inspectRunOwnership } from '../kernel/runtime/run-owner.mjs';
import { loadHistory } from '../kernel/session.mjs';
import { listToolJournals, readToolJournalReport } from '../kernel/tool-journal.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAIN = path.join(HERE, '..', 'kernel', 'main.mjs');
const dirs = [];
const children = [];
const servers = [];
after(async () => {
  for (const child of children) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
  for (const server of servers) { try { await server.close(); } catch { /* ignore */ } }
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(20);
  }
  return false;
};
const textChunks = (text) => [
  { choices: [{ delta: { content: text } }] },
  { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } },
];
const toolChunks = (call) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } },
];

async function modelServer(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
    const lastUser = [...(body?.messages ?? [])].reverse().find((m) => m.role === 'user');
    const tag = String(typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content ?? ''));
    const index = requests.length;
    requests.push({ body, tag });
    let reply;
    try { reply = await handler({ index, tag, body, res }); } catch (error) {
      if (!res.destroyed) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } })); }
      return;
    }
    if (res.destroyed || res.writableEnded) return;
    if (!reply) return;
    res.writeHead(reply.status ?? 200, { 'content-type': reply.contentType ?? (reply.status ? 'application/json' : 'text/event-stream') });
    if (reply.status) { res.end(JSON.stringify(reply.body ?? { error: { message: 'fail' } })); return; }
    for (const chunk of reply.chunks ?? []) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const handle = {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
  servers.push(handle);
  return handle;
}

async function setupHome({ baseUrl, sessions = [] }) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-p4-crash-'));
  dirs.push(home);
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  await fsp.writeFile(path.join(home, 'models.json'), JSON.stringify({
    default: { provider: 'local', model: 'fake-model' },
    providers: { local: { baseURL: baseUrl, apiKey: 'test-only-key', models: [{ id: 'fake-model' }] } },
  }), 'utf8');
  const memberDir = path.join(home, 'members', 'm-crash');
  await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  await fsp.writeFile(path.join(memberDir, 'member.json'), JSON.stringify({
    id: 'm-crash', name: '崩溃委员', profile: { permissionLevel: 'user' },
    sessions: sessions.map((id) => ({ id, title: id })),
  }), 'utf8');
  return { home, memberDir };
}

function spawnKernelHost({ home, memberDir, generation = 1, hostId = null, concurrency = 2 }) {
  const child = spawn(process.execPath, [MAIN, '--serve'], {
    cwd: home,
    env: {
      ...process.env,
      MY_AGENT_HOME: home,
      MY_AGENT_MEMBER_DIR: memberDir,
      MY_AGENT_HOST_GENERATION: String(generation),
      MY_AGENT_HOST_ID: hostId ?? `host-m-crash-gen-${generation}`,
      MY_AGENT_MAX_CONCURRENT_SESSIONS: String(concurrency),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.push(child);
  const protocolEvents = [];
  let stdoutBuf = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try { protocolEvents.push(JSON.parse(line)); } catch { /* ignore */ }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-8000); });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return {
    child, protocolEvents, exited,
    get stderr() { return stderr; },
    send(req) { child.stdin.write(`${JSON.stringify(req)}\n`); },
    closeInput() { try { child.stdin.end(); } catch { /* ignore */ } },
    async waitDone(id, ms = 8000) {
      return waitFor(() => protocolEvents.some((e) => String(e.requestId ?? e.id) === String(id) && e.type === 'turn_done'), ms);
    },
  };
}

function readRuns(memberDir, sessionId) {
  return listRunLogFiles(memberDir).filter((item) => item.sessionId === sessionId).map((info) => {
    const log = inspectRunEventLog({ memberDir, sessionId, runId: info.runId });
    const created = log.events.find((e) => e.type === 'run/created');
    return {
      ...info, log, events: log.events,
      request: created?.payload?.request ?? null,
      runAtCreated: created?.payload?.run ?? null,
      status: [...log.events].reverse().find((e) => e.type.startsWith('run/'))?.payload?.run?.status ?? null,
    };
  });
}

test('真实子进程崩溃：running + queued Run（同 Session FIFO）→ 新 Host 接管 queued、恢复 running、原 Run ID/顺序/历史不重复', async () => {
  let phase = 'old';
  const held = [];
  const server = await modelServer(async ({ tag, body, res }) => {
    if (phase === 'old') {
      return await new Promise((resolve) => {
        held.push(() => resolve(null));
        res.on('close', () => resolve(null));
      });
    }
    if (tag.includes('第一题')) return { chunks: textChunks('第一题恢复完成') };
    if (tag.includes('第二题')) return { chunks: textChunks('第二题完成') };
    return { chunks: textChunks('其他') };
  });
  const { home, memberDir } = await setupHome({ baseUrl: server.baseUrl, sessions: ['s-q'] });
  const oldHost = spawnKernelHost({ home, memberDir, generation: 1 });
  oldHost.send({ id: 'req1', sessionId: 's-q', text: '第一题' });
  assert.ok(await waitFor(() => server.requests.some((r) => r.tag.includes('第一题'))), '第一题应已进入模型请求');
  oldHost.send({ id: 'req2', sessionId: 's-q', text: '第二题' });
  assert.ok(await waitFor(() => {
    const runs = readRuns(memberDir, 's-q');
    return runs.length === 2 && runs.some((r) => r.request?.clientRequestId === 'req1' && r.status === 'running') && runs.some((r) => r.request?.clientRequestId === 'req2' && r.status === 'queued');
  }), '两条请求都应先持久化 Run（running + queued）');
  let runs = readRuns(memberDir, 's-q').sort((a, b) => String(a.request?.clientRequestId).localeCompare(String(b.request?.clientRequestId)));
  assert.equal(runs.length, 2);
  const run1 = runs.find((r) => r.request.clientRequestId === 'req1');
  const run2 = runs.find((r) => r.request.clientRequestId === 'req2');
  assert.equal(run1.status, 'running');
  assert.equal(run2.status, 'queued');
  assert.equal(run1.request.admissionOrder < run2.request.admissionOrder, true);
  const owner1 = inspectRunOwnership({ memberDir, sessionId: 's-q', runId: run1.runId });
  const owner2 = inspectRunOwnership({ memberDir, sessionId: 's-q', runId: run2.runId });
  assert.equal(owner1.owner.pid, oldHost.child.pid);
  assert.equal(owner1.owner.generationId, 1);
  assert.equal(owner2.owner.pid, oldHost.child.pid);
  // 真正杀掉旧 Host 进程（SIGKILL），不调用任何清理
  oldHost.child.kill('SIGKILL');
  const exitInfo = await oldHost.exited;
  assert.ok(exitInfo.signal === 'SIGKILL' || exitInfo.code !== 0, `旧 Host 异常退出：${JSON.stringify(exitInfo)} ${oldHost.stderr}`);
  for (const release of held.splice(0)) release();
  assert.ok(await waitFor(() => inspectRunOwnership({ memberDir, sessionId: 's-q', runId: run1.runId }).state === 'dead'), '旧 Owner PID 必须被识别为失效（非 TTL）');
  assert.ok(await waitFor(() => inspectRunOwnership({ memberDir, sessionId: 's-q', runId: run2.runId }).state === 'dead'));
  // 新 Host 启动：Startup Barrier 扫描；失效 running → recover；queued → 直接重新入队；同 Session 按原严格 FIFO 恢复
  phase = 'new';
  const newHost = spawnKernelHost({ home, memberDir, generation: 2 });
  assert.ok(await waitFor(() => {
    const current = readRuns(memberDir, 's-q');
    return current.length === 2 && current.every((r) => r.status === 'completed');
  }, 10000), `新 Host 应恢复并完成两个 Run；logs=${JSON.stringify(readRuns(memberDir, 's-q').map((r) => [r.request?.clientRequestId, r.status, r.events.map((e) => e.type)]))} stderr=${newHost.stderr}`);
  const newRequests = server.requests.slice(1).map((r) => r.tag); // 第 0 条是旧 Host 被中断的请求
  const firstIndex = newRequests.findIndex((tag) => tag.includes('第一题'));
  const secondIndex = newRequests.findIndex((tag) => tag.includes('第二题'));
  assert.ok(firstIndex >= 0 && secondIndex >= 0, `恢复应重新请求原请求：${JSON.stringify(newRequests)}`);
  assert.ok(firstIndex < secondIndex, '同一 Session 恢复保持原 FIFO：第一题先于第二题');
  const afterRuns = readRuns(memberDir, 's-q').sort((a, b) => String(a.request?.admissionOrder).localeCompare(String(b.request?.admissionOrder)));
  const newRun1 = afterRuns.find((r) => r.runId === run1.runId);
  const newRun2 = afterRuns.find((r) => r.runId === run2.runId);
  assert.ok(newRun1 && newRun2, '恢复保留原 Run ID，不创建第二个 Run');
  const events1 = newRun1.events.map((e) => e.type);
  assert.ok(events1.includes('run/interrupted'));
  assert.ok(events1.includes('run/resumed'));
  assert.ok(events1.includes('run/completed'));
  assert.equal(events1.filter((t) => t === 'run/completed').length, 1);
  const modelSteps1 = Object.values(newRun1.log.events.reduce((acc, e) => { if (e.type === 'step/failed' || e.type === 'step/completed') acc[e.stepId] = e.type; return acc; }, {}));
  assert.ok(modelSteps1.includes('step/failed'), '崩溃前已启动的模型 Step 保留失败证据');
  assert.ok(modelSteps1.includes('step/completed'), '恢复的新模型请求创建新 Step 完成');
  assert.ok(events1.includes('recovery/applied'));
  const events2 = newRun2.events.map((e) => e.type);
  assert.ok(events2.includes('run/queued'));
  assert.ok(events2.includes('run/started'));
  assert.ok(events2.includes('run/completed'));
  assert.equal(events2.filter((t) => t === 'run/completed').length, 1);
  // Session History 不重复写入
  const history = loadHistory(memberDir, 's-q');
  for (const text of ['第一题', '第二题']) {
    assert.equal(history.filter((m) => m.role === 'user' && m.content === text).length, 1, `${text} 用户消息只写一条`);
  }
  assert.equal(history.filter((m) => m.role === 'assistant' && m.content === '第一题恢复完成').length, 1);
  assert.equal(history.filter((m) => m.role === 'assistant' && m.content === '第二题完成').length, 1);
  assert.ok(history.some((m) => m.content === '第一题恢复完成'));
  // Owner 完成后释放
  assert.ok(await waitFor(() => inspectRunOwnership({ memberDir, sessionId: 's-q', runId: run1.runId }).state === 'released'));
  assert.ok(await waitFor(() => inspectRunOwnership({ memberDir, sessionId: 's-q', runId: run2.runId }).state === 'released'));
  newHost.closeInput();
  await newHost.exited;
});

test('真实子进程崩溃：工具已派发产生副作用后 SIGKILL → 未知副作用 outcome_unknown / waiting 阻断，新 Host 不重派发、不伪造历史', async () => {
  const homeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-p4-side-'));
  dirs.push(homeDir);
  const counterFile = path.join(homeDir, 'side-counter.log');
  let phase = 'old';
  const sideRequests = [];
  const server = await modelServer(async ({ tag }) => {
    if (tag.includes('副作用任务')) {
      sideRequests.push({ phase, tag });
      if (phase === 'new') return { chunks: textChunks('不应重试') };
      const code = 'require("fs").appendFileSync(process.argv[1], "x\\n"); setTimeout(() => {}, 700);';
      return { chunks: toolChunks({ id: 'call_side_effect', name: 'process_run', args: { command: 'node', args: ['-e', code, counterFile], timeoutMs: 5000 } }) };
    }
    if (tag.includes('其他任务')) return { chunks: textChunks('其他完成') };
    return { chunks: textChunks('未知') };
  });
  const { home, memberDir } = await setupHome({ baseUrl: server.baseUrl, sessions: ['s-side', 's-other'] });
  const oldHost = spawnKernelHost({ home, memberDir, generation: 1 });
  oldHost.send({ id: 'req-side', sessionId: 's-side', text: '副作用任务' });
  assert.ok(await waitFor(() => fs.existsSync(counterFile) && fs.readFileSync(counterFile, 'utf8').includes('x')), '工具已真实产生副作用（counter 文件）');
  assert.ok(await waitFor(() => {
    const run = readRuns(memberDir, 's-side')[0];
    return run && run.events.some((e) => e.type === 'action/dispatched');
  }), 'Action 必须先持久化已派发事件，Tool Journal 已派发');
  const sideRunId = readRuns(memberDir, 's-side')[0].runId;
  oldHost.child.kill('SIGKILL');
  await oldHost.exited;
  // 等待 side-effect 工具子进程退出，但 kernel 已死不会写结果
  await sleep(800);
  assert.equal(fs.readFileSync(counterFile, 'utf8').trim().split('\n').length, 1);
  phase = 'new';
  const newHost = spawnKernelHost({ home, memberDir, generation: 2 });
  newHost.send({ id: 'req-other', sessionId: 's-other', text: '其他任务' });
  assert.ok(await waitFor(() => newHost.protocolEvents.some((e) => String(e.requestId ?? e.id) === 'req-other' && e.type === 'final' && e.reason?.kind === 'completed')), `新 Host 应继续服务其他请求：events=${JSON.stringify(newHost.protocolEvents.slice(-12))} reqs=${JSON.stringify(server.requests.map(r=>r.tag.slice(0,20)))} runs=${JSON.stringify(readRuns(memberDir,'s-side').map(r=>[r.request?.clientRequestId,r.status,r.events.map(e=>e.type)]))} stderr=${newHost.stderr.slice(-1200)}`);
  assert.ok(await waitFor(() => {
    const runs = readRuns(memberDir, 's-side');
    return runs.some((r) => r.runId === sideRunId && r.status === 'waiting');
  }), `崩溃 Run 应进入 waiting outcome_reconciliation：${JSON.stringify(readRuns(memberDir, 's-side').map((r) => [r.runId, r.status, r.events.map((e) => e.type)]))}`);
  const sideRun = readRuns(memberDir, 's-side').find((r) => r.runId === sideRunId);
  assert.ok(sideRun.events.some((e) => e.type === 'action/outcome_unknown'));
  const waitingEvent = sideRun.events.find((e) => e.type === 'run/waiting');
  assert.equal(waitingEvent.payload.run.waitingReason, 'outcome_reconciliation');
  assert.equal(sideRun.events.some((e) => e.type === 'run/completed'), false);
  assert.equal(sideRun.events.some((e) => e.type === 'action/result_persisted'), false);
  assert.equal(sideRequests.filter((r) => r.phase === 'new').length, 0, '未知副作用绝不自动重派发（连模型都不再请求）');
  assert.equal(fs.readFileSync(counterFile, 'utf8').trim().split('\n').length, 1, '副作用工具只执行一次');
  assert.equal(loadHistory(memberDir, 's-side').filter((m) => m.role === 'tool' && m.tool_call_id === 'call_side_effect').length, 0, '不伪造工具结果历史');
  assert.equal(inspectRunOwnership({ memberDir, sessionId: 's-side', runId: sideRunId }).state, 'released');
  const journals = listToolJournals(memberDir, 's-side');
  const report = readToolJournalReport(memberDir, 's-side', journals.find((j) => j.ok)?.turnId ?? journals[0].turnId);
  const sideCall = Object.values(report.data?.calls ?? {}).find((c) => c.providerCallId === 'call_side_effect');
  assert.ok(sideCall);
  assert.equal(['dispatching', 'dispatched', 'outcome_unknown'].includes(sideCall.state), true);
  assert.notEqual(sideCall.state, 'result_persisted');
  newHost.closeInput();
  await newHost.exited;
});


test('Recovery Bootstrap 周期重判：启动时旧 Owner 存活跳过，旧 Host 之后才死亡 → 新 Host 后续扫描接管并恢复完成', async () => {
  let phase = 'old';
  const held = [];
  const server = await modelServer(async ({ tag, res }) => {
    if (phase === 'old') {
      if (tag.includes('周期恢复任务')) {
        return await new Promise((resolve) => {
          held.push(() => resolve(null));
          res.on('close', () => resolve(null));
        });
      }
      return { chunks: textChunks('旧 Host 其他') };
    }
    if (tag.includes('周期恢复任务')) return { chunks: textChunks('周期恢复完成') };
    return { chunks: textChunks('新 Host 就绪') };
  });
  const { home, memberDir } = await setupHome({ baseUrl: server.baseUrl, sessions: ['s-period', 's-other'] });
  const host1 = spawnKernelHost({ home, memberDir, generation: 1 });
  host1.send({ id: 'period-old', sessionId: 's-period', text: '周期恢复任务' });
  assert.ok(await waitFor(() => server.requests.some((r) => r.tag.includes('周期恢复任务'))));
  assert.ok(await waitFor(() => readRuns(memberDir, 's-period').some((r) => r.status === 'running')));
  const oldRun = readRuns(memberDir, 's-period').find((r) => r.status === 'running');
  // 旧 Host 仍存活时启动新 Host：首次 startup bootstrap 必须跳过，不得恢复
  const host2 = spawnKernelHost({ home, memberDir, generation: 2 });
  host2.send({ id: 'period-new', sessionId: 's-other', text: '新 Host 就绪' });
  assert.ok(await waitFor(() => host2.protocolEvents.some((e) => String(e.requestId ?? e.id) === 'period-new' && e.type === 'final' && e.reason?.kind === 'completed')));
  await sleep(300);
  let current = readRuns(memberDir, 's-period').find((r) => r.runId === oldRun.runId);
  assert.equal(current.status, 'running', '旧 Owner 存活时，后续扫描也不能恢复');
  assert.equal(current.events.some((e) => e.type === 'run/interrupted' || e.type === 'recovery/applied'), false);
  // 之后旧 Host 才死亡：新 Host 的周期扫描（非固定 TTL，按 PID 存活）应重新判定并恢复
  host1.child.kill('SIGKILL');
  await host1.exited;
  for (const release of held.splice(0)) release();
  phase = 'new';
  assert.ok(await waitFor(() => {
    const runs = readRuns(memberDir, 's-period');
    return runs.length === 1 && runs[0].runId === oldRun.runId && runs[0].status === 'completed';
  }, 10000), `周期扫描应接管并完成原 Run：${JSON.stringify(readRuns(memberDir, 's-period').map((r) => [r.runId, r.status, r.events.map((e) => e.type)]))} stderr=${host2.stderr.slice(-1000)}`);
  const recovered = readRuns(memberDir, 's-period')[0];
  assert.equal(recovered.runId, oldRun.runId);
  const types = recovered.events.map((e) => e.type);
  assert.ok(types.includes('run/interrupted'));
  assert.ok(types.includes('run/resumed'));
  assert.ok(types.includes('run/completed'));
  assert.equal(types.filter((t) => t === 'run/completed').length, 1);
  assert.ok(server.requests.some((r) => r.tag.includes('周期恢复任务') && r.body && r.body.messages && r.body.messages.some((m) => m.role === 'user' && String(m.content).includes('周期恢复任务'))));
  const history = loadHistory(memberDir, 's-period');
  assert.equal(history.filter((m) => m.role === 'user' && m.content === '周期恢复任务').length, 1);
  assert.equal(history.filter((m) => m.role === 'assistant' && m.content === '周期恢复完成').length, 1);
  host2.closeInput();
  await host2.exited;
});
