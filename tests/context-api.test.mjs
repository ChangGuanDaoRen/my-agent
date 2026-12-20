// 上下文管理 API：面板通过 /api/members/:id/sessions/:sid/context/* 读状态、预览、压缩、恢复、撤销、pin、查原文。
// 原文只追加；运行中拒绝写操作；Prompt 诊断只返回结构摘要。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

let home;
let store;
let api;
let runner;
let appendEvent;
let server;
let modelServer;
const summaryBodies = [];
let base;
let member;
let session;
let kernelFile;
const dirs = [];

function writeHistory(dir, sessionId, groups) {
  fs.mkdirSync(path.join(dir, 'kernel'), { recursive: true });
  const lines = [];
  for (let index = 0; index < groups; index += 1) {
    lines.push({ role: 'user', content: `问题 ${index}：${'材料'.repeat(400)}` });
    lines.push({ role: 'assistant', content: null, tool_calls: [{ id: `call_${index}`, type: 'function', function: { name: 'fake_ping', arguments: '{}' } }] });
    lines.push({ role: 'tool', tool_call_id: `call_${index}`, content: `结果 ${index}：${'读数'.repeat(300)}` });
  }
  const file = path.join(dir, 'kernel', `${sessionId}.jsonl`);
  fs.writeFileSync(file, `${lines.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8');
  return file;
}

async function request(method, pathname, body) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { status: response.status, data };
}

before(async () => {
  home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-ctx-api-'));
  dirs.push(home);
  process.env.MY_AGENT_HOME = home;
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  // 假摘要模型
  modelServer = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    try { summaryBodies.push(JSON.parse(raw)); } catch { summaryBodies.push(null); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'API 测试摘要：前 6 条已核对。' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
  await fsp.writeFile(path.join(home, 'models.json'), JSON.stringify({
    default: { provider: 'ctx-p', model: 'ctx-m' },
    providers: {
      'ctx-p': { baseURL: `http://127.0.0.1:${modelServer.address().port}/v1`, apiKey: 'test-key', models: [{ id: 'ctx-m', contextWindow: 20000, maxTokens: 1000 }] },
      'ai-gateway-hub': { baseURL: `http://127.0.0.1:${modelServer.address().port}/v1`, apiKey: 'test-key', models: [{ id: 'hy4flash-free', gatewayProvider: 'workbuddy', contextWindow: 128000, maxTokens: 1000, reasoning: true, thinkingLevelMap: { high: 'high' } }] },
    },
  }), 'utf8');
  store = await import('../server/store.mjs');
  api = await import('../server/api.mjs');
  runner = await import('../server/runner.mjs');
  ({ appendEvent } = await import('../kernel/session.mjs'));
  member = store.createMember({ name: '上下文API委员' });
  session = store.createSession(member, '上下文API会话');
  kernelFile = writeHistory(store.memberDir(member.id), session.id, 12);
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await api.handleApi(req, res, url);
    if (!handled) { res.writeHead(404); res.end('{}'); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => {
    server?.closeAllConnections?.();
    if (server) server.close(resolve); else resolve();
  });
  await new Promise((resolve) => {
    modelServer?.closeAllConnections?.();
    if (modelServer) modelServer.close(resolve); else resolve();
  });
  for (const item of dirs) await fsp.rm(item, { recursive: true, force: true }).catch(() => {});
});

test('GET /context：初始状态（原文规模、窗口、无压缩块、自动压缩开启）', async () => {
  const { status, data } = await request('GET', `/api/members/${member.id}/sessions/${session.id}/context`);
  assert.equal(status, 200);
  assert.equal(data.canonical.messages, 36);
  assert.equal(data.blocks.length, 0);
  assert.equal(data.budget.contextWindow, 20000);
  assert.equal(data.autoCompact.enabled, true);
  assert.equal(data.running, false);
  assert.equal(data.occupancy.source, 'estimate');
});

test('GET /context/messages：给出 m-编号与 pin 状态', async () => {
  const { status, data } = await request('GET', `/api/members/${member.id}/sessions/${session.id}/context/messages?limit=50`);
  assert.equal(status, 200);
  assert.equal(data.total, 36);
  assert.equal(data.messages.length, 36);
  assert.equal(data.messages[0].id, 'm-1');
  assert.equal(data.messages[0].role, 'user');
  assert.equal(data.messages[0].pinned, false);
});

test('预览 → 指定区间压缩 → 原文不改写 → 展开原文 → 搜索 → pin/unpin', async () => {
  const beforeBytes = fs.readFileSync(kernelFile, 'utf8');
  const preview = await request('POST', `/api/members/${member.id}/sessions/${session.id}/context/preview`, { force: true });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.ok, true);
  assert.ok(preview.data.range.messageCount >= 4);
  assert.ok(preview.data.stats.estimatedSavedTokens > 0);
  assert.equal(preview.data.stats.tokenSource, 'estimate');

  const compact = await request('POST', `/api/members/${member.id}/sessions/${session.id}/context/compact`, { fromId: 'm-1', toId: 'm-6' });
  assert.equal(compact.status, 200, JSON.stringify(compact.data));
  assert.equal(compact.data.ok, true);
  const compactBody = summaryBodies.at(-1);
  assert.equal(compactBody?.provider, 'workbuddy', '压缩摘要固定走网关提供者 workbuddy');
  assert.equal(compactBody?.model, 'hy4flash-free', '压缩摘要固定 Gateway hy4flash-free');
  assert.equal(compactBody?.thinking, undefined);
  assert.equal(compactBody?.reasoning_effort, 'high', '压缩摘要固定思考档位 high');
  assert.equal(compact.data.block.model, 'hy4flash-free');
  assert.equal(compact.data.block.fromId, 'm-1');
  assert.equal(compact.data.block.toId, 'm-6');
  // 原文只追加：原文件内容保持为前缀（压缩不改写历史），后面只多了一条 context/compacted 审计事件
  const afterText = fs.readFileSync(kernelFile, 'utf8');
  assert.ok(afterText.startsWith(beforeBytes), '原文内容必须保持原样（只在末尾追加事件）');
  const roleLines = afterText.split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter((item) => item && typeof item.role === 'string');
  assert.equal(roleLines.length, 36, '原始 36 条 role 消息一条不少');
  assert.ok(afterText.includes('"type":"context/compacted"'), '压缩操作留审计事件');
  assert.equal(fs.readdirSync(path.join(store.memberDir(member.id), 'kernel')).some((name) => name.includes('.before-compact-')), false, '新实现不再产生 .before-compact 备份');
  const blockId = compact.data.block.blockId;

  const after = await request('GET', `/api/members/${member.id}/sessions/${session.id}/context`);
  assert.equal(after.data.blocks.length, 1);
  assert.equal(after.data.blocks[0].folded, true);
  assert.equal(after.data.lastCompaction.blockId, blockId);

  const source = await request('POST', `/api/members/${member.id}/sessions/${session.id}/context/source`, { blockId });
  assert.equal(source.status, 200);
  assert.equal(source.data.messages.length, 6);
  assert.match(source.data.messages[0].content, /问题 0/);

  const search = await request('POST', `/api/members/${member.id}/sessions/${session.id}/context/search`, { query: '结果 5' });
  assert.equal(search.status, 200);
  assert.ok(search.data.hits.length >= 1);
  assert.equal(search.data.hits[0].role, 'tool');

  const pin = await request('POST', `/api/members/${member.id}/sessions/${session.id}/context/pin`, { messageId: 'm-8' });
  assert.equal(pin.status, 200);
  assert.ok(pin.data.pinned.includes('m-8'));
  const unpin = await request('POST', `/api/members/${member.id}/sessions/${session.id}/context/unpin`, { messageId: 'm-8' });
  assert.equal(unpin.status, 200);
  assert.equal(unpin.data.pinned.includes('m-8'), false);
});

test('恢复到活动上下文 → 撤销恢复 → 撤销压缩；未知块返回 400', async () => {
  const list = await request('GET', `/api/members/${member.id}/sessions/${session.id}/context`);
  const blockId = list.data.blocks[0].blockId;

  const restore = await request('POST', `/api/members/${member.id}/sessions/${session.id}/context/restore`, { blockId });
  assert.equal(restore.status, 200);
  assert.equal(restore.data.restored, true);
  const afterRestore = await request('GET', `/api/members/${member.id}/sessions/${session.id}/context`);
  assert.equal(afterRestore.data.blocks[0].folded, false);

  const undo1 = await request('POST', `/api/members/${member.id}/sessions/${session.id}/context/undo`, {});
  assert.equal(undo1.status, 200);
  assert.equal(undo1.data.undoneAction, 'restore');
  const undo2 = await request('POST', `/api/members/${member.id}/sessions/${session.id}/context/undo`, {});
  assert.equal(undo2.status, 200);
  assert.equal(undo2.data.undoneAction, 'compact');
  const afterUndo = await request('GET', `/api/members/${member.id}/sessions/${session.id}/context`);
  assert.equal(afterUndo.data.blocks[0].folded, false);

  const missing = await request('POST', `/api/members/${member.id}/sessions/${session.id}/context/restore`, { blockId: 'blk-not-exist' });
  assert.equal(missing.status, 400);
  assert.equal(missing.data.code, 'BLOCK_NOT_FOUND');
});

test('运行中拒绝写操作（409 SESSION_RUNNING）', async () => {
  const key = `${member.id}/${session.id}`;
  runner._testState.running.add(key);
  try {
    const compact = await request('POST', `/api/members/${member.id}/sessions/${session.id}/context/compact`, { force: true });
    assert.equal(compact.status, 409);
    assert.equal(compact.data.code, 'SESSION_RUNNING');
    const restore = await request('POST', `/api/members/${member.id}/sessions/${session.id}/context/restore`, { blockId: 'blk-any' });
    assert.equal(restore.status, 409);
    assert.equal(restore.data.code, 'SESSION_RUNNING');
    // 读操作仍允许
    const inspect = await request('GET', `/api/members/${member.id}/sessions/${session.id}/context`);
    assert.equal(inspect.status, 200);
    assert.equal(inspect.data.running, true);
  } finally {
    runner._testState.running.delete(key);
  }
});

test('Prompt 诊断：只返回结构摘要（section 名/来源/长度/估算 token/指纹）', async () => {
  appendEvent(store.memberDir(member.id), session.id, {
    type: 'prompt/structure',
    sections: [
      { id: 'identity', source: 'persona.md + memory/core.md', chars: 100, tokens: 40 },
      { id: 'rules', source: 'agent-rules + project AGENTS.md', chars: 200, tokens: 80, files: 2 },
    ],
    totalChars: 300,
    totalTokens: 120,
    tokenSource: 'estimate',
    fingerprint: 'a'.repeat(40),
    rulesFiles: ['global/00.md'],
    rulesErrors: [],
    skills: ['alpha'],
    mcpServices: ['demo'],
    memoryPrefetched: false,
    handoffLoaded: true,
    goals: 1,
    researchPlan: null,
  });
  const { status, data } = await request('GET', `/api/members/${member.id}/sessions/${session.id}/prompt-diagnostics`);
  assert.equal(status, 200);
  assert.equal(data.count, 1);
  assert.equal(data.structure.totalChars, 300);
  assert.equal(data.structure.totalTokens, 120);
  assert.equal(data.structure.tokenSource, 'estimate');
  assert.equal(data.structure.sections[0].id, 'identity');
  assert.equal(data.structure.sections[1].files, 2);
  assert.equal(data.structure.fingerprint, 'a'.repeat(40));
  assert.equal(data.structure.handoffLoaded, true);
});
