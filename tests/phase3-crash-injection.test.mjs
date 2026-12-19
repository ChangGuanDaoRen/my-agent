// Phase 3.5：真实子进程 SIGKILL 故障注入 + 重启恢复/恢复执行（真实文件系统，不靠 mock 抛异常）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { recoverRun, resumeRun, recoverAllRuns } from '../kernel/runtime/run-recovery.mjs';
import { inspectRunEventLog, listRunLogFiles, runEventLogFile } from '../kernel/runtime/event-store.mjs';
import { readOrRebuildRunProjection } from '../kernel/runtime/run-projection.mjs';
import { loadLatestCheckpoint, listCheckpointFiles, runCheckpointsDir, loadLatestCheckpoint as latestCp } from '../kernel/runtime/checkpoint-store.mjs';
import { readToolJournalReport, listToolJournals } from '../kernel/tool-journal.mjs';
import { loadHistory } from '../kernel/session.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, 'helpers', 'phase3-crash-child.mjs');
const dirs = [];
const children = [];
after(async () => {
  for (const child of children) { try { child.kill(); } catch { /* already dead */ } }
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});
async function tempHome() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-phase3-crash-'));
  dirs.push(dir);
  return dir;
}
function memberDir(home, id = 'm-crash') {
  const dir = path.join(home, 'members', id);
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'member.json'), JSON.stringify({ id, name: id, profile: { permissionLevel: 'user' } }));
  return dir;
}
const textChunks = (text) => [{ choices: [{ delta: { content: text } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }];
const toolChunks = (calls) => [{ choices: [{ delta: { tool_calls: calls.map((call, index) => ({ index, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } })) } }] }, { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }];

async function modelServer(handler) {
  const requests = [];
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
    requests.push(body);
    const current = index++;
    const reply = await handler(current, body, req, res);
    if (res.writableEnded) return;
    if (!reply) return;
    if (reply.hold) return;
    if (reply.status) { res.writeHead(reply.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(reply.body ?? {})); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply.chunks ?? []) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

function spawnChild(config, { timeoutMs = 20000 } = {}) {
  const child = spawn(process.execPath, [CHILD], {
    cwd: path.dirname(HERE), env: { ...process.env, PHASE3_CRASH_CONFIG: JSON.stringify(config) },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exit = new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } resolve({ timedOut: true, code: null, signal: null, stdout, stderr }); }, timeoutMs);
    child.on('exit', (code, signal) => { clearTimeout(timer); resolve({ timedOut: false, code, signal, stdout, stderr }); });
  });
  return { child, exit };
}
async function runChild(config, timeoutMs = 20000) {
  const { exit } = spawnChild(config, { timeoutMs });
  const result = await exit;
  return result;
}
async function seedAndCrash(mode, config) {
  const res = await runChild({ mode, ...config });
  if (res.timedOut) throw new Error(`child timed out: ${res.stderr}`);
  const killed = res.signal === 'SIGKILL' || res.code === null || res.code === 137 || res.code === 1 || /CHILD_COMPLETED/.test(res.stdout) === false;
  assert.equal(killed, true, `子进程应在边界被 SIGKILL：code=${res.code} signal=${res.signal} stderr=${res.stderr}`);
  return res;
}
function readCounter(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; }
}

test('崩溃注入：Event 写入前/中/后（不完整尾部显式备份修复；中间不跳过）', async () => {
  for (const boundary of ['before-second-write', 'mid-second-write', 'after-second-write']) {
    const home = await tempHome();
    const dir = memberDir(home);
    await seedAndCrash('event-tail', { home: dir, memberId: 'm-crash', sessionId: 's-event-crash', boundary });
    const logs = listRunLogFiles(dir);
    assert.equal(logs.length, 1);
    const { runId } = logs[0];
    if (boundary === 'mid-second-write') {
      const before = inspectRunEventLog({ memberDir: dir, sessionId: 's-event-crash', runId });
      assert.equal(before.ok, false);
      assert.equal(before.code, 'EVENT_LOG_CORRUPT_TAIL');
    }
    const rec = await recoverRun({ memberDir: dir, sessionId: 's-event-crash', runId });
    assert.equal(rec.ok, true, `boundary=${boundary} ${JSON.stringify(rec)}`);
    assert.equal(rec.outcome, 'resumable');
    assert.equal(rec.status, 'interrupted');
    const log = inspectRunEventLog({ memberDir: dir, sessionId: 's-event-crash', runId });
    assert.equal(log.ok, true);
    if (boundary === 'mid-second-write') {
      assert.equal(rec.tailRepair.repaired, true);
      assert.equal(fs.existsSync(rec.tailRepair.backupFile), true);
      assert.equal(fs.readFileSync(rec.tailRepair.backupFile, 'utf8').includes('"type":"run/started"'), true);
    } else {
      assert.equal(rec.tailRepair, null);
    }
  }
});

test('崩溃注入：Checkpoint 原子写入 rename 前崩溃与快照落盘后事件前崩溃（临时/孤立快照绝不采用）', async () => {
  for (const boundary of ['before-rename', 'after-snapshot-before-event']) {
    const home = await tempHome();
    const dir = memberDir(home);
    await seedAndCrash('checkpoint-crash', { home: dir, memberId: 'm-crash', sessionId: 's-cp-crash', boundary });
    const logFile = listRunLogFiles(dir)[0];
    const rec = await recoverRun({ memberDir: dir, sessionId: 's-cp-crash', runId: logFile.runId });
    assert.equal(rec.ok, true, JSON.stringify(rec));
    assert.equal(rec.outcome, 'resumable');
    assert.equal(rec.status, 'interrupted');
    const log = inspectRunEventLog({ memberDir: dir, sessionId: 's-cp-crash', runId: logFile.runId });
    assert.equal(log.events.some((e) => e.type === 'checkpoint/created'), false);
    if (boundary === 'before-rename') {
      const files = fs.existsSync(runCheckpointsDir(dir, 's-cp-crash', logFile.runId)) ? fs.readdirSync(runCheckpointsDir(dir, 's-cp-crash', logFile.runId)) : [];
      assert.equal(files.some((name) => name.endsWith('.tmp')), true, '崩溃留下 .tmp 文件是真实的');
      assert.equal(listCheckpointFiles({ memberDir: dir, sessionId: 's-cp-crash', runId: logFile.runId }).length, 0, '.tmp 不能被识别为有效 checkpoint');
    } else {
      assert.equal(rec.diagnostics.some((item) => item.code === 'CHECKPOINT_ORPHAN'), true);
      assert.equal(rec.checkpoint, null, '未被事件引用的快照不能作为恢复点');
      assert.equal(listCheckpointFiles({ memberDir: dir, sessionId: 's-cp-crash', runId: logFile.runId }).length, 1);
    }
  }
});

test('崩溃注入：工具派发后子进程 SIGKILL —— 未知副作用阻断、不重派发、不伪造历史', async () => {
  for (const toolMode of ['kill-before-side-effect', 'kill-after-side-effect']) {
    const home = await tempHome();
    const dir = memberDir(home);
    const counter = path.join(home, 'counter.log');
    const server = await modelServer((index) => (index === 0 ? { chunks: toolChunks([{ id: 'call_crash', name: 'write_crash', args: {} }]) } : { chunks: textChunks('不应请求') }));
    try {
      await seedAndCrash('coordinator-tool', {
        home, memberDir: dir, memberId: 'm-crash', sessionId: `s-tool-${toolMode}`, baseUrl: server.baseUrl,
        toolName: 'write_crash', toolMode, counterFile: counter,
      });
      assert.equal(server.requests.length, 1);
      assert.equal(readCounter(counter), toolMode === 'kill-after-side-effect' ? 1 : 0);
      const logInfo = listRunLogFiles(dir).find((item) => item.sessionId === `s-tool-${toolMode}`);
      const journal = readToolJournalReport(dir, `s-tool-${toolMode}`, listToolJournals(dir, `s-tool-${toolMode}`)[0].turnId).data.calls.call_crash;
      assert.equal(journal.state, 'dispatched', '派发已记录但结果未收到');
      const rec = await recoverRun({ memberDir: dir, sessionId: `s-tool-${toolMode}`, runId: logInfo.runId });
      assert.equal(rec.outcome, 'blocked');
      assert.equal(rec.reason, 'outcome_reconciliation');
      assert.equal(rec.status, 'waiting');
      const projection = rec.projection;
      assert.equal(projection.actions[journal.actionId].status, 'outcome_unknown');
      const obs = Object.values(projection.observations)[0];
      assert.equal(obs.kind, 'unknown_outcome');
      assert.equal(projection.waitingReason, 'outcome_reconciliation');
      assert.equal(loadHistory(dir, `s-tool-${toolMode}`).filter((m) => m.role === 'tool').length, 0, '未知结果不能伪造 tool 历史');
      // 恢复接口必须 blocked，不自动重派发
      let executed = 0;
      const resume = await resumeRun({
        memberDir: dir, sessionId: `s-tool-${toolMode}`, runId: logInfo.runId,
        member: { id: 'm-crash', profile: { permissionLevel: 'user' } }, runtime: {
          tools: [{ name: 'write_crash', description: 'x', parameters: { type: 'object', properties: {} }, execute: async () => { executed += 1; return '不应执行'; } }],
          stats: { mcpMs: 0 }, close() {},
        },
        llm: { baseUrl: server.baseUrl, apiKey: 'k', model: 'f', maxTokens: 10, contextWindow: 10000, timeoutMs: 5000, input: ['text'] },
      });
      assert.equal(resume.resumed, false);
      assert.equal(resume.outcome, 'blocked');
      assert.equal(executed, 0);
      assert.equal(readCounter(counter), toolMode === 'kill-after-side-effect' ? 1 : 0);
      assert.equal(server.requests.length, 1);
    } finally { await server.close(); }
  }
});

test('崩溃注入：工具结果已持久化后崩溃 + Crash Recovery + 从 Checkpoint 恢复执行（不重派发/不重复历史，原 Run ID）', async () => {
  const home = await tempHome();
  const dir = memberDir(home);
  const counter = path.join(home, 'counter.log');
  const server = await modelServer((index) => {
    if (index === 0) return { chunks: toolChunks([{ id: 'call_crash', name: 'write_crash', args: {} }]) };
    return { chunks: textChunks('恢复完成') };
  });
  try {
    await seedAndCrash('coordinator-tool', {
      home, memberDir: dir, memberId: 'm-crash', sessionId: 's-resume', baseUrl: server.baseUrl,
      toolName: 'write_crash', toolMode: 'normal', counterFile: counter, killOnObservation: true,
    });
    assert.equal(readCounter(counter), 1);
    assert.equal(server.requests.length, 1);
    assert.equal(loadHistory(dir, 's-resume').filter((m) => m.role === 'tool' && m.tool_call_id === 'call_crash').length, 1);
    const logInfo = listRunLogFiles(dir).find((item) => item.sessionId === 's-resume');
    const runId = logInfo.runId;
    const rec = await recoverRun({ memberDir: dir, sessionId: 's-resume', runId });
    assert.equal(rec.ok, true);
    assert.equal(rec.outcome, 'resumable');
    assert.equal(rec.status, 'interrupted');
    assert.equal(rec.projections?.actions, undefined);
    assert.equal(Object.values(rec.projection.actions)[0].status, 'succeeded');
    assert.equal(rec.recoveryContext?.checkpoint?.checkpointId !== undefined, true, '必须从有效 Checkpoint 恢复上下文');
    assert.equal(loadHistory(dir, 's-resume').filter((m) => m.role === 'tool').length, 1, '恢复不重复历史');
    let sideEffectRetries = 0;
    const resume = await resumeRun({
      memberDir: dir, sessionId: 's-resume', runId,
      member: { id: 'm-crash', profile: { permissionLevel: 'user' } },
      runtime: {
        tools: [{ name: 'write_crash', description: '故障注入工具', parameters: { type: 'object', properties: {} }, execute: async () => { sideEffectRetries += 1; return '重试不应发生'; } }],
        stats: { mcpMs: 0 }, close() {},
      },
      llm: { baseUrl: server.baseUrl, apiKey: 'sk-resume-secret', model: 'fake-model', maxTokens: 256, temperature: 0, contextWindow: 128000, timeoutMs: 5000, input: ['text'] },
    });
    assert.equal(resume.ok, true, JSON.stringify(resume));
    assert.equal(resume.resumed, true);
    assert.equal(resume.outcome, 'completed');
    assert.equal(resume.answer, '恢复完成');
    assert.equal(resume.run.runId, runId);
    assert.equal(resume.run.status, 'completed');
    assert.equal(sideEffectRetries, 0, '已完成的工具结果绝不重新派发');
    assert.equal(readCounter(counter), 1);
    assert.equal(server.requests.length, 2);
    assert.equal(loadHistory(dir, 's-resume').filter((m) => m.role === 'tool' && m.tool_call_id === 'call_crash').length, 1);
    // 第二次模型请求必须真的看到恢复上下文里的 tool 结果
    const secondMessages = server.requests[1].messages;
    assert.equal(secondMessages.some((m) => m.role === 'tool' && m.tool_call_id === 'call_crash' && m.content === '工具正常结果'), true, '恢复模型上下文包含 Checkpoint + 游标后历史');
    const log = inspectRunEventLog({ memberDir: dir, sessionId: 's-resume', runId });
    assert.equal(log.ok, true);
    const types = log.events.map((e) => e.type);
    for (const required of ['run/interrupted', 'recovery/applied', 'run/resumed', 'run/completed']) {
      assert.ok(types.includes(required), `恢复事件日志必须包含 ${required}`);
    }
    assert.equal(types.at(-1), 'run/completed');
    const projection = readOrRebuildRunProjection({ memberDir: dir, sessionId: 's-resume', runId }).projection;
    assert.equal(projection.status, 'completed');
  } finally { await server.close(); }
});

test('崩溃注入：模型请求中断（子进程被杀）→ 新 model_generation Step 恢复，不伪造 Final/不重复旧 Step', async () => {
  const home = await tempHome();
  const dir = memberDir(home);
  let releaseFirst;
  const firstArrived = new Promise((resolve) => { releaseFirst = resolve; });
  let firstRes = null;
  const server = await modelServer((index, _body, _req, res) => {
    if (index === 0) { firstRes = res; releaseFirst(); return { hold: true }; }
    return { chunks: textChunks('模型恢复完成') };
  });
  try {
    const { child, exit } = spawnChild({
      mode: 'coordinator-tool', home, memberDir: dir, memberId: 'm-crash', sessionId: 's-model-interrupt',
      baseUrl: server.baseUrl, toolName: 'write_crash', toolMode: 'normal',
    });
    await firstArrived;
    assert.ok(firstRes);
    child.kill('SIGKILL');
    const exitInfo = await exit;
    assert.equal(exitInfo.timedOut, false);
    try { firstRes.destroy(); } catch { /* ignore */ }
    assert.equal(server.requests.length, 1);
    const logInfo = listRunLogFiles(dir).find((item) => item.sessionId === 's-model-interrupt');
    const before = inspectRunEventLog({ memberDir: dir, sessionId: 's-model-interrupt', runId: logInfo.runId });
    assert.equal(before.ok, true);
    assert.ok(before.events.some((e) => e.type === 'step/started'));
    const rec = await recoverRun({ memberDir: dir, sessionId: 's-model-interrupt', runId: logInfo.runId });
    assert.equal(rec.ok, true);
    assert.equal(rec.outcome, 'resumable');
    assert.equal(rec.status, 'interrupted');
    assert.equal(rec.recoveryContext?.checkpoint?.checkpointId !== undefined, true);
    const failedModelSteps = Object.values(rec.projection.steps).filter((step) => step.kind === 'model_generation' && step.status === 'failed');
    assert.equal(failedModelSteps.length, 1, '原始中断模型 Step 保留证据（failed）');
    let executed = 0;
    const resume = await resumeRun({
      memberDir: dir, sessionId: 's-model-interrupt', runId: logInfo.runId,
      member: { id: 'm-crash', profile: { permissionLevel: 'user' } },
      runtime: { tools: [{ name: 'write_crash', description: '故障注入工具', parameters: { type: 'object', properties: {} }, execute: async () => { executed += 1; return 'x'; } }], stats: { mcpMs: 0 }, close() {} },
      llm: { baseUrl: server.baseUrl, apiKey: 'k', model: 'fake-model', maxTokens: 256, temperature: 0, contextWindow: 128000, timeoutMs: 5000, input: ['text'] },
    });
    assert.equal(resume.ok, true, JSON.stringify(resume));
    assert.equal(resume.answer, '模型恢复完成');
    assert.equal(resume.run.runId, logInfo.runId);
    assert.equal(resume.run.status, 'completed');
    assert.equal(executed, 0);
    assert.equal(server.requests.length, 2, '恢复创建新的模型请求，而不是确定性重放');
    const projection = readOrRebuildRunProjection({ memberDir: dir, sessionId: 's-model-interrupt', runId: logInfo.runId }).projection;
    const modelSteps = Object.values(projection.steps).filter((step) => step.kind === 'model_generation').sort((a, b) => a.sequence - b.sequence);
    assert.equal(modelSteps.length, 2);
    assert.equal(modelSteps[0].status, 'failed');
    assert.equal(modelSteps[1].status, 'completed');
    assert.equal(modelSteps[1].sequence > modelSteps[0].sequence, true, '恢复使用新 Step sequence，不覆盖原记录');
    const log = inspectRunEventLog({ memberDir: dir, sessionId: 's-model-interrupt', runId: logInfo.runId });
    assert.equal(log.events.some((e) => e.type === 'run/completed'), true);
  } finally { await server.close(); }
});

test('崩溃注入：Run 终态写入前/后崩溃；before_completion 直接恢复完成；终态后不重复处理', async () => {
  for (const boundary of ['before-terminal', 'after-terminal']) {
    const home = await tempHome();
    const dir = memberDir(home);
    await seedAndCrash('terminal-crash', { home: dir, memberId: 'm-crash', sessionId: `s-term-${boundary}`, boundary });
    const logInfo = listRunLogFiles(dir)[0];
    const rec = await recoverRun({ memberDir: dir, sessionId: `s-term-${boundary}`, runId: logInfo.runId });
    assert.equal(rec.ok, true);
    if (boundary === 'before-terminal') {
      assert.equal(rec.outcome, 'resumable');
      assert.equal(rec.status, 'interrupted');
      assert.equal(rec.recoveryContext.resumeInfo.kind, 'before_completion');
      const beforeLog = inspectRunEventLog({ memberDir: dir, sessionId: `s-term-${boundary}`, runId: logInfo.runId });
      assert.equal(beforeLog.events.some((e) => e.type === 'run/completed'), false);
      const resumed = await resumeRun({
        memberDir: dir, sessionId: `s-term-${boundary}`, runId: logInfo.runId,
        member: { id: 'm-crash', profile: { permissionLevel: 'user' } },
        llm: { baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'f', maxTokens: 10, contextWindow: 1000, timeoutMs: 1000, input: ['text'] },
      });
      assert.equal(resumed.ok, true, JSON.stringify(resumed));
      assert.equal(resumed.resumed, true);
      assert.equal(resumed.outcome, 'completed');
      assert.equal(resumed.answer, '恢复完成');
      const log = inspectRunEventLog({ memberDir: dir, sessionId: `s-term-${boundary}`, runId: logInfo.runId });
      assert.equal(log.events.some((e) => e.type === 'run/resumed'), true);
      assert.equal(log.events.at(-1).type, 'run/completed');
      assert.equal(loadHistory(dir, `s-term-${boundary}`).filter((m) => m.role === 'assistant').length, 1, '恢复完成不重复写最终回答历史');
    } else {
      assert.equal(rec.outcome, 'terminal');
      assert.equal(rec.status, 'completed');
      const before = inspectRunEventLog({ memberDir: dir, sessionId: `s-term-${boundary}`, runId: logInfo.runId }).events.length;
      const resumed = await resumeRun({ memberDir: dir, sessionId: `s-term-${boundary}`, runId: logInfo.runId, member: { id: 'm-crash', profile: { permissionLevel: 'user' } } });
      assert.equal(resumed.resumed, false);
      assert.equal(resumed.outcome, 'terminal');
      assert.equal(inspectRunEventLog({ memberDir: dir, sessionId: `s-term-${boundary}`, runId: logInfo.runId }).events.length, before);
    }
  }
});

test('崩溃注入：Tool Journal / Observation / Session History 写入各边界（幂等恢复，不重复、不丢）', async () => {
  const boundaries = [
    ['before-journal-result-received', 'blocked', 0],
    ['after-journal-result-received-before-observation', 'resumable', 1],
    ['after-observation-recorded-before-history', 'resumable', 1],
    ['after-history-before-journal-persisted', 'resumable', 1],
    ['after-journal-result-persisted-before-action-event', 'resumable', 1],
  ];
  for (const [boundary, expectedOutcome, expectedHistory] of boundaries) {
    const home = await tempHome();
    const dir = memberDir(home);
    const sessionId = `s-j-${boundary}`;
    await seedAndCrash('action-boundary', { home: dir, memberId: 'm-crash', sessionId, boundary });
    const logInfo = listRunLogFiles(dir).find((item) => item.sessionId === sessionId);
    const runId = logInfo.runId;
    const journalBefore = readToolJournalReport(dir, sessionId, 'turn-child-1').data.calls.call_child_action;
    if (boundary === 'before-journal-result-received') {
      assert.equal(journalBefore.state, 'dispatched');
      assert.equal(loadHistory(dir, sessionId).filter((m) => m.role === 'tool').length, 0);
    }
    const rec = await recoverRun({ memberDir: dir, sessionId, runId });
    assert.equal(rec.ok, true, `${boundary} ${JSON.stringify(rec)}`);
    assert.equal(rec.outcome, expectedOutcome, boundary);
    if (expectedOutcome === 'blocked') {
      assert.equal(rec.status, 'waiting');
      assert.equal(rec.projection.waitingReason, 'outcome_reconciliation');
      assert.equal(Object.values(rec.projection.actions)[0].status, 'outcome_unknown');
      assert.equal(loadHistory(dir, sessionId).filter((m) => m.role === 'tool').length, 0, '未知结果不得写假历史');
    } else {
      assert.equal(rec.status, 'interrupted');
      assert.equal(Object.values(rec.projection.actions)[0].status, 'succeeded');
      const obs = Object.values(rec.projection.observations)[0];
      assert.ok(obs);
      assert.equal(obs.kind, 'action_result');
      assert.equal(obs.payload.text, '工具边界结果');
      const history = loadHistory(dir, sessionId).filter((m) => m.role === 'tool' && m.tool_call_id === 'call_child_action');
      assert.equal(history.length, expectedHistory, `${boundary} 历史恰好一条`);
      assert.equal(history[0].content, '工具边界结果');
      const journal = readToolJournalReport(dir, sessionId, 'turn-child-1').data.calls.call_child_action;
      assert.equal(journal.state, 'result_persisted');
      assert.equal(journal.historyPersisted, true);
      // 二次恢复幂等
      const count = loadHistory(dir, sessionId).length;
      await recoverRun({ memberDir: dir, sessionId, runId });
      assert.equal(loadHistory(dir, sessionId).length, count);
      assert.equal(readToolJournalReport(dir, sessionId, 'turn-child-1').data.calls.call_child_action.state, 'result_persisted');
    }
  }
});

test('崩溃注入：recoverAllRuns 能发现所有非终态 Run 并分别阻断/恢复；已终态不重复处理', async () => {
  const home = await tempHome();
  const dir = memberDir(home);
  // 一个终态 Run（after-terminal） + 一个阻塞 Run（工具派发后崩溃） + 一个可恢复 Run（event after second write）
  const terminalRes = await seedAndCrash('terminal-crash', { home: dir, memberId: 'm-crash', sessionId: 's-all-term', boundary: 'after-terminal' });
  void terminalRes;
  await seedAndCrash('event-tail', { home: dir, memberId: 'm-crash', sessionId: 's-all-resume', boundary: 'after-second-write' });
  const server = await modelServer((index) => (index === 0 ? { chunks: toolChunks([{ id: 'call_all', name: 'write_crash', args: {} }]) } : { chunks: textChunks('x') }));
  try {
    await seedAndCrash('coordinator-tool', {
      home, memberDir: dir, memberId: 'm-crash', sessionId: 's-all-block', baseUrl: server.baseUrl,
      toolName: 'write_crash', toolMode: 'kill-after-side-effect', counterFile: path.join(home, 'all-counter.log'),
    });
    const results = await recoverAllRuns({ memberDir: dir });
    assert.equal(results.length, 3);
    const bySession = Object.fromEntries(results.map((item) => [item.sessionId, item]));
    assert.equal(bySession['s-all-term'].outcome, 'terminal');
    assert.equal(bySession['s-all-resume'].outcome, 'resumable');
    assert.equal(bySession['s-all-resume'].status, 'interrupted');
    assert.equal(bySession['s-all-block'].outcome, 'blocked');
    assert.equal(bySession['s-all-block'].status, 'waiting');
    // 再扫描：终态跳过，其他不再改变核心状态
    const second = await recoverAllRuns({ memberDir: dir });
    const bySession2 = Object.fromEntries(second.map((item) => [item.sessionId, item]));
    assert.equal(bySession2['s-all-term'].outcome, 'terminal');
    assert.equal(bySession2['s-all-block'].outcome, 'blocked');
    assert.equal(bySession2['s-all-resume'].outcome, 'resumable');
  } finally { await server.close(); }
});

test('崩溃注入：Run 已创建但初始化阶段崩溃（无 Checkpoint）→ 发现并恢复执行（重新组装上下文，原 Run ID）', async () => {
  const home = await tempHome();
  const dir = memberDir(home);
  await seedAndCrash('event-tail', { home: dir, memberId: 'm-crash', sessionId: 's-init-crash', boundary: 'before-second-write' });
  const logInfo = listRunLogFiles(dir).find((item) => item.sessionId === 's-init-crash');
  const runId = logInfo.runId;
  const rec = await recoverRun({ memberDir: dir, sessionId: 's-init-crash', runId });
  assert.equal(rec.ok, true, JSON.stringify(rec));
  assert.equal(rec.outcome, 'resumable');
  assert.equal(rec.status, 'interrupted');
  assert.equal(rec.checkpoint, null, '初始化崩溃时还没有 Checkpoint');
  assert.equal(rec.request.text, '恢复测试');
  const server = await modelServer(() => ({ chunks: textChunks('初始化恢复完成') }));
  try {
    const resumed = await resumeRun({
      memberDir: dir, sessionId: 's-init-crash', runId,
      member: { id: 'm-crash', profile: { permissionLevel: 'user' } },
      runtime: { tools: [], stats: { mcpMs: 0 }, close() {} },
      llm: { baseUrl: server.baseUrl, apiKey: 'k', model: 'fake-model', maxTokens: 256, temperature: 0, contextWindow: 128000, timeoutMs: 5000, input: ['text'] },
    });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.answer, '初始化恢复完成');
    assert.equal(resumed.run.runId, runId);
    assert.equal(resumed.run.status, 'completed');
    assert.equal(server.requests.length, 1);
    const history = loadHistory(dir, 's-init-crash');
    assert.equal(history.filter((m) => m.role === 'user').length, 1, '恢复不得重复追加用户消息');
    assert.equal(history.filter((m) => m.role === 'assistant').length, 1);
    const log = inspectRunEventLog({ memberDir: dir, sessionId: 's-init-crash', runId });
    assert.equal(log.events.some((e) => e.type === 'run/interrupted'), true);
    assert.equal(log.events.some((e) => e.type === 'run/completed'), true);
    assert.equal(loadHistory(dir, 's-init-crash')[0].content, '恢复测试');
  } finally { await server.close(); }
});
