// P0-3：工具执行状态机、结果先持久化再宣布完成、取消/结果未知恢复屏障、Journal 区分损坏。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { runTurn, recoverToolJournals } from '../kernel/agent.mjs';
import { acknowledgeUnknownCall, readToolJournalReport, createToolJournal, listToolJournals, toolJournalFile } from '../kernel/tool-journal.mjs';
import { loadHistory } from '../kernel/session.mjs';
import { createTurnJournal, readJournal, readJournalReport, listJournals, reconcileJournal } from '../server/turn-journal.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); });
async function tempHome() { const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-toolstate-')); dirs.push(dir); process.env.MY_AGENT_HOME = dir; return dir; }

function mockServer(replyChunksFactory) {
  const requests = [];
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const chunksOut = replyChunksFactory(index);
    index += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of chunksOut) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      requests,
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}
const toolReply = [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_state', type: 'function', function: { name: 'write_test', arguments: '{"x":1}' } }] } }] }];
const finalReply = [{ choices: [{ delta: { content: '完成' } }] }];
const llmFor = (baseUrl, extra = {}) => ({ baseUrl, apiKey: 'test-only', model: 'm', maxTokens: 512, temperature: 0, contextWindow: 128000, timeoutMs: 5000, maxSteps: 5, input: ['text'], ...extra });

test('工具结果先写日志+历史并标 result_persisted，再发 UI tool_result；日志含 trace 字段且无敏感参数', async () => {
  const home = await tempHome();
  const memberDir = path.join(home, 'member');
  fs.mkdirSync(path.join(memberDir, 'memory'), { recursive: true });
  const sid = 's-state-ok';
  const server = await mockServer((i) => (i === 0 ? toolReply : finalReply));
  const seenAtResult = [];
  try {
    const events = [];
    const runtime = {
      tools: [{ name: 'write_test', description: 't', parameters: { type: 'object', properties: {} }, execute: async () => '结果正文' }],
      stats: { mcpMs: 0 }, close() {},
    };
    await runTurn({
      member: { id: 'm', name: 't' }, memberDir, sessionId: sid, text: '执行',
      emit: (event) => {
        events.push(event);
        if (event.type === 'tool_result' && event.callId === 'call_state') {
          const journals = listToolJournals(memberDir, sid);
          const data = journals[0].data;
          seenAtResult.push(data.calls.call_state?.state ?? null);
        }
      },
      llm: llmFor(server.baseUrl), runtime,
    });
    assert.equal(seenAtResult[0], 'result_persisted', 'UI 收到完成事件时日志必须已持久化 result_persisted');
    const journals = listToolJournals(memberDir, sid);
    assert.equal(journals.length, 1, '每轮独立 journal');
    const call = journals[0].data.calls.call_state;
    assert.equal(call.state, 'result_persisted');
    assert.equal(call.turnId, journals[0].data.turnId);
    assert.match(call.runId, /^run-/);
    assert.match(call.stepId, /^step-/);
    assert.ok(call.resultDigest);
    assert.equal(call.resultMessage.role, 'tool');
    assert.equal(JSON.stringify(call).includes('test-only'), false);
    const tr = events.find((e) => e.type === 'tool_result');
    assert.equal(tr.turnId, journals[0].data.turnId);
    assert.match(tr.runId, /^run-/);
    assert.match(tr.stepId, /^step-/);
  } finally { await server.close(); }
});

test('取消发生在工具已派发后：标 outcome_unknown（绝不写“没有执行”），下一轮自动屏障阻断直到人工核实', async () => {
  const home = await tempHome();
  const memberDir = path.join(home, 'member');
  fs.mkdirSync(path.join(memberDir, 'memory'), { recursive: true });
  const sid = 's-state-abort';
  const server = await mockServer((i) => (i === 0 ? toolReply : finalReply));
  const controller = new AbortController();
  const events = [];
  try {
    const runtime = {
      tools: [{
        name: 'write_test', description: 't', parameters: { type: 'object', properties: {} },
        execute: async (_args, ctx) => new Promise((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
          setTimeout(() => controller.abort(), 30);
        }),
      }],
      stats: { mcpMs: 0 }, close() {},
    };
    await assert.rejects(() => runTurn({
      member: { id: 'm', name: 't' }, memberDir, sessionId: sid, text: '执行',
      emit: (e) => events.push(e), signal: controller.signal, llm: llmFor(server.baseUrl), runtime,
    }), (e) => e?.name === 'AbortError');
    const result = events.find((e) => e.type === 'tool_result');
    assert.ok(result, '必须给面板/历史回填结果事件');
    assert.equal(result.outcome, 'unknown');
    assert.equal(result.status, 'error');
    assert.match(result.result, /结果未知/);
    assert.equal(/工具没有执行|没有派发/.test(result.result), false, '不能把已派发工具说成未执行');
    const journals = listToolJournals(memberDir, sid);
    const turnId = journals[0].data.turnId;
    assert.equal(journals[0].data.calls.call_state.state, 'outcome_unknown');
    assert.equal(loadHistory(memberDir, sid).filter((m) => m.role === 'tool' && m.tool_call_id === 'call_state').length, 1);
    const histBefore = loadHistory(memberDir, sid).length;

    // 下一轮自动恢复屏障必须阻断，且模型端点一次也不能被请求
    await assert.rejects(() => runTurn({
      member: { id: 'm', name: 't' }, memberDir, sessionId: sid, text: '继续',
      emit: () => {}, llm: llmFor(server.baseUrl),
      runtime: { tools: [], stats: { mcpMs: 0 }, close() {} },
    }), /TOOL_OUTCOME_UNKNOWN/);
    assert.equal(server.requests.length, 1, '未核实的未知结果不能自动触发新一轮模型调用');
    assert.equal(loadHistory(memberDir, sid).length, histBefore, '阻断屏障不能重复写历史');

    // 人工确认后可继续，不重派发旧工具
    acknowledgeUnknownCall({ memberDir, sessionId: sid, turnId, callId: 'call_state', note: '人工已核实外部操作完成' });
    const second = await runTurn({
      member: { id: 'm', name: 't' }, memberDir, sessionId: sid, text: '继续',
      emit: () => {}, llm: llmFor(server.baseUrl),
      runtime: { tools: [{ name: 'write_test', description: 't', parameters: { type: 'object', properties: {} }, execute: async () => { throw new Error('不应重试'); } }], stats: { mcpMs: 0 }, close() {} },
    });
    assert.equal(second, '完成');
    assert.equal(server.requests.length, 2, '核实后新轮正常请求模型');
  } finally { await server.close(); }
});

test('外部操作已成功但历史落盘失败：不宣布成功；恢复屏障用持久结果补写历史且不重派发', async () => {
  const home = await tempHome();
  const memberDir = path.join(home, 'member');
  fs.mkdirSync(path.join(memberDir, 'memory'), { recursive: true });
  const sid = 's-state-persist';
  const server = await mockServer((i) => (i === 0 ? toolReply : finalReply));
  const events = [];
  let executed = 0;
  const historyFile = path.join(memberDir, 'kernel', `${sid}.jsonl`);
  const backupFile = `${historyFile}.test-backup`;
  try {
    const runtime = {
      tools: [{
        name: 'write_test', description: 't', parameters: { type: 'object', properties: {} },
        execute: async () => {
          executed += 1;
          // 模拟历史文件在工具成功后被替换成不可追加的目录：appendHistoryLocked 会失败。
          fs.renameSync(historyFile, backupFile);
          fs.mkdirSync(historyFile);
          return '外部操作已完成';
        },
      }],
      stats: { mcpMs: 0 }, close() {},
    };
    await assert.rejects(() => runTurn({
      member: { id: 'm', name: 't' }, memberDir, sessionId: sid, text: '执行',
      emit: (e) => events.push(e), llm: llmFor(server.baseUrl), runtime,
    }), /TOOL_RESULT_PERSIST_FAILED/);
    assert.equal(executed, 1);
    assert.equal(events.some((e) => e.type === 'tool_result' && e.status === 'completed'), false, '历史未落盘不能提前宣布成功');
    const failedEvent = events.find((e) => e.type === 'tool_result');
    assert.ok(failedEvent);
    assert.equal(failedEvent.status, 'error');
    assert.equal(failedEvent.outcome, 'result_received');
    const journals = listToolJournals(memberDir, sid);
    const entry = journals[0].data.calls.call_state;
    assert.equal(entry.state, 'result_received', '保留 result_received 供恢复，不改写为成功或未执行');
    assert.equal(entry.resultMessage.content, '外部操作已完成');

    // 修复历史文件，再走恢复屏障：从日志补写结果，去重，不重派发
    fs.rmSync(historyFile, { recursive: true, force: true });
    fs.renameSync(backupFile, historyFile);
    const recovered = await recoverToolJournals({ memberDir, sessionId: sid });
    assert.equal(recovered.recovered.length, 1);
    const history = loadHistory(memberDir, sid);
    const toolMsgs = history.filter((m) => m.role === 'tool' && m.tool_call_id === 'call_state');
    assert.equal(toolMsgs.length, 1);
    assert.equal(toolMsgs[0].content, '外部操作已完成');
    assert.equal(listToolJournals(memberDir, sid)[0].data.calls.call_state.state, 'result_persisted');
    await recoverToolJournals({ memberDir, sessionId: sid });
    assert.equal(loadHistory(memberDir, sid).filter((m) => m.tool_call_id === 'call_state').length, 1, '恢复幂等，不重复追加');
    assert.equal(executed, 1, '恢复绝不能重新派发外部操作');
  } finally {
    try { fs.rmSync(historyFile, { recursive: true, force: true }); } catch {}
    try { if (fs.existsSync(backupFile)) fs.renameSync(backupFile, historyFile); } catch {}
    await server.close();
  }
});

test('未派发调用可安全补历史；Journal 区分 missing/corrupt/invalid/read_error 且保留多轮', async () => {
  const home = await tempHome();
  const memberDir = path.join(home, 'member');
  const sid = 's-state-journal';
  fs.mkdirSync(path.join(memberDir, 'memory'), { recursive: true });
  const journal = createToolJournal({ memberDir, memberId: 'm', sessionId: sid, turnId: 'turn-not-dispatched' });
  journal.setCall('call-a', { state: 'not_dispatched', tool: 'x' });
  journal.finish('completed');
  await recoverToolJournals({ memberDir, sessionId: sid });
  const hist = loadHistory(memberDir, sid);
  assert.equal(hist.filter((m) => m.tool_call_id === 'call-a').length, 1);
  assert.match(String(hist.find((m) => m.tool_call_id === 'call-a').content), /没有派发/);
  assert.equal(readToolJournalReport(memberDir, sid, 'missing-turn').code, 'MISSING');
  const bad = toolJournalFile(memberDir, sid, 'turn-bad');
  fs.writeFileSync(bad, '{bad', 'utf8');
  assert.equal(readToolJournalReport(memberDir, sid, 'turn-bad').code, 'PARSE_ERROR');
  fs.writeFileSync(bad, JSON.stringify({ v: 1, calls: null }), 'utf8');
  assert.equal(readToolJournalReport(memberDir, sid, 'turn-bad').code, 'INVALID_STRUCTURE');
  await assert.rejects(() => recoverToolJournals({ memberDir, sessionId: sid }), /TOOL_JOURNAL_CORRUPT/);

  // Server Turn Journal：每轮独立文件，新一轮不覆盖旧中断证据；损坏/缺失/非法可区分
  const serverDir = path.join(home, 'server-member');
  const j1 = createTurnJournal({ memberDir: serverDir, memberId: 'm', sessionId: sid, turnId: 't1' });
  j1.observe({ type: 'tool_call', callId: 'c1', tool: 'send' });
  const j2 = createTurnJournal({ memberDir: serverDir, memberId: 'm', sessionId: sid, turnId: 't2' });
  j2.finish({ status: 'completed' });
  assert.equal(readJournal(serverDir, sid).turnId, 't2');
  assert.equal(readJournal(serverDir, sid, 't1').status, 'running', '旧轮次证据仍在');
  assert.equal(listJournals(serverDir, sid).length, 2);
  const rec = reconcileJournal({ memberDir: serverDir, sessionId: sid, turnId: 't1', running: false });
  assert.equal(rec.status, 'interrupted');
  assert.equal(rec.pendingCalls[0].state, 'outcome_unknown');
  assert.equal(readJournalReport(serverDir, sid, 'nope').code, 'MISSING');
  const jpath = path.join(serverDir, 'turns', sid, 'bad.json');
  fs.writeFileSync(jpath, '{x', 'utf8');
  assert.equal(readJournalReport(serverDir, sid, 'bad').code, 'CORRUPT');
  fs.writeFileSync(jpath, JSON.stringify({ hello: 1 }), 'utf8');
  assert.equal(readJournalReport(serverDir, sid, 'bad').code, 'INVALID');
});
