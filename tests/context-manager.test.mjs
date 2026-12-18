// 内嵌 Context Manager：原文不改写、压缩块可追踪、活动投影与保护/恢复/回滚/并发/隔离。
// 用本地假模型（OpenAI 兼容流式）打摘要请求，不访问真实 API。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  inspectContext, previewCompact, compactNow, restoreBlock, undoLast, pinMessage, unpinMessage,
  prepareActiveContext, projectMessages, analyzeProtection, loadCanonicalMessages,
  blockSourceMessages, searchContext, normalizeRange, ContextError,
} from '../kernel/context/index.mjs';
import { readContextState } from '../kernel/context/store.mjs';

const tempDirs = [];
after(async () => {
  for (const dir of tempDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function tempDir(prefix = 'myagent-ctx-') {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** 造一段带工具调用配对的原始历史（groups 组：user + assistant(tool_calls) + tool）。 */
function writeHistory(dir, sessionId, groups, head = []) {
  fs.mkdirSync(path.join(dir, 'kernel'), { recursive: true });
  const lines = [...head];
  for (let index = 0; index < groups; index += 1) {
    lines.push({ role: 'user', content: `问题 ${index}：${'材料'.repeat(400)}` });
    lines.push({
      role: 'assistant', content: null, reasoning_content: `推理 ${index}`,
      tool_calls: [{ id: `call_${index}`, type: 'function', function: { name: 'fake_ping', arguments: '{}' } }],
    });
    lines.push({ role: 'tool', tool_call_id: `call_${index}`, content: `结果 ${index}：${'读数'.repeat(300)}` });
  }
  const file = path.join(dir, 'kernel', `${sessionId}.jsonl`);
  fs.writeFileSync(file, `${lines.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8');
  return { lines, file };
}

function appendMessages(dir, sessionId, items) {
  const file = path.join(dir, 'kernel', `${sessionId}.jsonl`);
  fs.appendFileSync(file, `${items.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8');
}

/** 假摘要模型：可控制返回文本 / 延迟 / 错误 / 空文本；记录请求。 */
async function fakeSummaryModel({ text = '这是压缩摘要：用户要整理材料，已确认路径 C:/work/out.md；未完事项：核对读数。', delayMs = 0, status = 200, error = null } = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (status !== 200) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: error ?? 'summary failed' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (text) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    requests,
    llm: {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'test-only', model: 'summary-model',
      contextWindow: 20000, maxTokens: 1000, compactAtTokens: 1500,
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function assertToolPairs(messages, label) {
  for (const [index, message] of messages.entries()) {
    if (message?.role !== 'tool') continue;
    const id = message.tool_call_id;
    const before = messages.slice(0, index).some((item) => item?.role === 'assistant'
      && Array.isArray(item.tool_calls) && item.tool_calls.some((call) => call?.id === id));
    assert.ok(before, `${label}：tool ${id} 前面必须有对应的 assistant(tool_calls)`);
  }
}

test('空会话与短会话：inspect 为空、预览不误压', async () => {
  const dir = await tempDir();
  const empty = inspectContext({ memberDir: dir, sessionId: 's-empty', llm: { contextWindow: 20000 } });
  assert.equal(empty.canonical.messages, 0);
  assert.equal(empty.blocks.length, 0);
  assert.equal(empty.autoCompact.enabled, true);
  const preview = previewCompact({ memberDir: dir, sessionId: 's-empty', llm: { contextWindow: 20000 } });
  assert.equal(preview.ok, false);
  assert.equal(preview.reason, 'empty');

  writeHistory(dir, 's-short', 1); // 3 条
  const model = await fakeSummaryModel();
  try {
    const shortPreview = previewCompact({ memberDir: dir, sessionId: 's-short', llm: model.llm, options: { force: true } });
    assert.equal(shortPreview.ok, false);
    assert.equal(shortPreview.reason, 'too_few_messages');
    const skipped = await prepareActiveContext({ memberDir: dir, sessionId: 's-short', llm: model.llm });
    assert.equal(skipped.info.reason, 'too_few_messages');
    assert.equal(model.requests.length, 0, '短会话不该为了压缩去调模型');
  } finally {
    await model.close();
  }
});

test('自动压缩：活动投影用摘要替换较早区间，原文 jsonl 一条不少（不改写）', async () => {
  const dir = await tempDir();
  const { file } = writeHistory(dir, 's-auto', 12);
  const originalBytes = fs.readFileSync(file, 'utf8');
  const model = await fakeSummaryModel();
  try {
    const events = [];
    const result = await prepareActiveContext({
      memberDir: dir, sessionId: 's-auto', llm: model.llm,
      emit: (event) => events.push(event),
    });
    assert.equal(result.info.compacted, true);
    assert.equal(model.requests.length, 1, '压缩应调用一次摘要模型');
    // 原文没被改写，也没有新建 .before-compact 备份
    assert.equal(fs.readFileSync(file, 'utf8'), originalBytes);
    const files = fs.readdirSync(path.join(dir, 'kernel'));
    assert.equal(files.some((name) => name.includes('.before-compact-')), false);
    // 活动投影第一条是摘要对，长度比原文短
    assert.match(result.messages[0].content, /之前对话的摘要（压缩块 blk-/);
    assert.equal(result.messages[1].role, 'assistant');
    assert.ok(result.messages.length < 36);
    assertToolPairs(result.messages, '自动压缩后投影');
    // 块字段齐备
    const state = readContextState(dir, 's-auto');
    assert.equal(state.blocks.length, 1);
    const block = state.blocks[0];
    for (const key of ['blockId', 'sessionId', 'fromId', 'toId', 'fromIndex', 'toIndex', 'summary', 'sourceRef', 'createdAt', 'model', 'tokensBefore', 'tokensAfter', 'tokenSource', 'folded', 'recoverable']) {
      assert.ok(block[key] !== undefined, `块缺少字段 ${key}`);
    }
    assert.equal(block.sessionId, 's-auto');
    assert.equal(block.folded, true);
    assert.equal(block.recoverable, true);
    assert.match(block.sourceRef.file, /kernel\/s-auto\.jsonl/);
    assert.equal(block.tokenSource, 'estimate');
    assert.equal(block.summaryUsage.total_tokens, 18);
    assert.ok(block.tokensBefore > block.tokensAfter);
    // 状态事件包含 compacting/compacted
    assert.ok(events.some((event) => event.phase === 'compacting'));
    assert.ok(events.some((event) => event.phase === 'compacted' && event.blockId === block.blockId));
    // 原始历史仍可读回 36 条
    assert.equal(loadCanonicalMessages(dir, 's-auto').length, 36);
  } finally {
    await model.close();
  }
});

test('摘要失败 / 取消：活动上下文保持原样，不写块；取消原样抛出', async () => {
  const dir = await tempDir();
  writeHistory(dir, 's-fail', 12);
  const failModel = await fakeSummaryModel({ status: 503, error: 'upstream down' });
  try {
    const events = [];
    const result = await prepareActiveContext({ memberDir: dir, sessionId: 's-fail', llm: failModel.llm, emit: (event) => events.push(event) });
    assert.equal(result.info.compacted, false);
    assert.equal(result.messages.length, 36, '摘要失败不能丢历史');
    assert.equal(readContextState(dir, 's-fail').blocks.length, 0);
    assert.ok(events.some((event) => event.phase === 'compact_error' || event.phase === 'compact_failed'));
  } finally {
    await failModel.close();
  }

  const emptyModel = await fakeSummaryModel({ text: '' });
  try {
    const out = await compactNow({ memberDir: dir, sessionId: 's-fail', llm: emptyModel.llm, options: { force: true } });
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'empty_summary');
    assert.equal(readContextState(dir, 's-fail').blocks.length, 0);
  } finally {
    await emptyModel.close();
  }

  // 中途取消：AbortError 原样抛出，不写块
  const slowModel = await fakeSummaryModel({ delayMs: 600 });
  const controller = new AbortController();
  try {
    const pending = compactNow({ memberDir: dir, sessionId: 's-fail', llm: slowModel.llm, signal: controller.signal, options: { force: true } });
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(pending, (error) => error?.name === 'AbortError');
    assert.equal(readContextState(dir, 's-fail').blocks.length, 0);
  } finally {
    await slowModel.close();
  }
});

test('手动压缩与指定区间：预览 → 压缩 → 压缩结果预览不落盘', async () => {
  const dir = await tempDir();
  writeHistory(dir, 's-manual', 12);
  const model = await fakeSummaryModel();
  try {
    const before = previewCompact({ memberDir: dir, sessionId: 's-manual', llm: model.llm, options: { force: true } });
    assert.equal(before.ok, true);
    assert.equal(before.mode, 'auto');
    assert.ok(before.range.messageCount >= 4);
    assert.ok(before.stats.estimatedSavedTokens > 0);
    assert.equal(before.stats.tokenSource, 'estimate');
    assert.equal(model.requests.length, 0, '压缩前预览不调模型');
    assert.ok(Array.isArray(before.protectedMessages) && before.protectedMessages.some((item) => item.reason === 'last_message'));

    // 压缩结果预览：调模型但不写块
    const previewResult = await compactNow({
      memberDir: dir, sessionId: 's-manual', llm: model.llm,
      options: { fromId: 'm-1', toId: 'm-6', previewOnly: true },
    });
    assert.equal(previewResult.ok, true);
    assert.equal(previewResult.preview, true);
    assert.match(previewResult.summary, /压缩摘要/);
    assert.equal(readContextState(dir, 's-manual').blocks.length, 0, '预览不写块');
    assert.equal(loadCanonicalMessages(dir, 's-manual').length, 36);

    // 真正按区间压缩
    const compacted = await compactNow({
      memberDir: dir, sessionId: 's-manual', llm: model.llm,
      options: { fromId: 'm-1', toId: 'm-6', trigger: 'range' },
    });
    assert.equal(compacted.ok, true);
    assert.equal(compacted.block.fromId, 'm-1');
    assert.equal(compacted.block.toId, 'm-6');
    assert.equal(compacted.block.messageCount, 6);
    const state = readContextState(dir, 's-manual');
    assert.equal(state.blocks.length, 1);
    assert.equal(state.lastCompaction.trigger, 'range');
    const projected = projectMessages(loadCanonicalMessages(dir, 's-manual'), state);
    assert.match(projected[0].content, /压缩块 blk-/);
    assertToolPairs(projected, '区间压缩后');
    // 后续消息仍在
    assert.equal(projected[projected.length - 1].role, 'tool');
  } finally {
    await model.close();
  }
});

test('区间归一化：不会切断工具调用配对；保护区间的压缩被拒', async () => {
  const dir = await tempDir();
  writeHistory(dir, 's-range', 6);
  const model = await fakeSummaryModel();
  try {
    const messages = loadCanonicalMessages(dir, 's-range');
    const state = readContextState(dir, 's-range');
    // m-3 是 tool（第 3 条）：往前扩到对应 assistant（m-2，index 1）
    const normalized = normalizeRange(messages, state, 2, 4);
    assert.equal(normalized.startIndex, 1);
    const start = normalized.startIndex;
    assert.equal(messages[start].role, 'assistant');
    // 区间结束落在 assistant(tool_calls) 上（index 4）：把后面属于它的 tool（index 5）也纳进来
    const extended = normalizeRange(messages, state, 0, 4);
    assert.ok(extended.endIndex >= 5);
    assertToolPairs(messages.slice(extended.startIndex, extended.endIndex + 1), '归一化后的区间');

    // pin 一条后，包含它的区间被拒
    await pinMessage({ memberDir: dir, sessionId: 's-range', messageId: 'm-2' });
    const blocked = await compactNow({
      memberDir: dir, sessionId: 's-range', llm: model.llm,
      options: { fromId: 'm-1', toId: 'm-6' },
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'protected_message');
    assert.ok(Array.isArray(blocked.details?.protected) && blocked.details.protected.some((item) => item.id === 'm-2'));
    // 最后一条消息也受保护
    const tailBlocked = await compactNow({
      memberDir: dir, sessionId: 's-range', llm: model.llm,
      options: { fromId: 'm-10', toId: 'm-18' },
    });
    assert.equal(tailBlocked.ok, false);
    assert.equal(tailBlocked.reason, 'protected_message');

    // 未完成工具调用受保护：只有 assistant(tool_calls) 没有对应 tool
    writeHistory(dir, 's-unfinished', 0, [
      { role: 'user', content: '开始一段长任务' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_open', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'user', content: '又插一句' },
      { role: 'assistant', content: '好的' },
    ]);
    const protection = analyzeProtection(loadCanonicalMessages(dir, 's-unfinished'), readContextState(dir, 's-unfinished'));
    assert.ok(protection.some((item) => item.reason === 'unfinished_tool_call' && item.id === 'm-2'));
    assert.throws(
      () => normalizeRange(loadCanonicalMessages(dir, 's-unfinished'), readContextState(dir, 's-unfinished'), 0, 3),
      (error) => error instanceof ContextError && error.code === 'PROTECTED_MESSAGE',
    );
  } finally {
    await model.close();
  }
});

test('保护消息（pin）：自动压缩避开保护消息，unpin 后可包含', async () => {
  const dir = await tempDir();
  writeHistory(dir, 's-pin', 12);
  const model = await fakeSummaryModel();
  try {
    await pinMessage({ memberDir: dir, sessionId: 's-pin', messageId: 'm-4' });
    const first = await prepareActiveContext({ memberDir: dir, sessionId: 's-pin', llm: model.llm });
    assert.equal(first.info.compacted, true);
    const state = readContextState(dir, 's-pin');
    for (const block of state.blocks) {
      assert.equal(block.fromIndex <= 3 && block.toIndex >= 3, false, `压缩块 ${block.blockId} 不能包含被 pin 的 m-4`);
    }
    // 被 pin 的消息仍在投影中可见
    assert.ok(first.messages.some((message) => typeof message.content === 'string' && message.content.includes('问题 1：')));
    await unpinMessage({ memberDir: dir, sessionId: 's-pin', messageId: 'm-4' });
    assert.deepEqual(readContextState(dir, 's-pin').pins, []);
  } finally {
    await model.close();
  }
});

test('恢复块（重新进入活动上下文）与撤销上一次压缩：原文始终不丢', async () => {
  const dir = await tempDir();
  const { file } = writeHistory(dir, 's-restore', 12);
  const original = fs.readFileSync(file, 'utf8');
  const model = await fakeSummaryModel();
  try {
    const auto = await prepareActiveContext({ memberDir: dir, sessionId: 's-restore', llm: model.llm });
    const blockId = auto.info.blockId;
    assert.ok(blockId);
    const beforeCount = auto.messages.length;

    // 展开查看原文：只读、不改活动投影
    const source = blockSourceMessages({ memberDir: dir, sessionId: 's-restore', blockId });
    assert.equal(source.messages.length, source.block.messageCount);
    assert.equal(projectMessages(loadCanonicalMessages(dir, 's-restore'), readContextState(dir, 's-restore')).length, beforeCount);

    // 恢复到活动上下文：块标为未折叠，原文重新进入投影
    const restored = await restoreBlock({ memberDir: dir, sessionId: 's-restore', blockId });
    assert.equal(restored.ok, true);
    assert.equal(restored.restored, true);
    const afterRestore = projectMessages(loadCanonicalMessages(dir, 's-restore'), readContextState(dir, 's-restore'));
    assert.equal(afterRestore.length, 36);
    assert.notEqual(afterRestore[0].content, auto.messages[0].content);

    // 撤销上一次恢复：回到压缩后的状态（版本历史可查）
    const undone = await undoLast({ memberDir: dir, sessionId: 's-restore' });
    assert.equal(undone.ok, true);
    assert.equal(undone.undoneAction, 'restore');
    const afterUndo = projectMessages(loadCanonicalMessages(dir, 's-restore'), readContextState(dir, 's-restore'));
    assert.equal(afterUndo.length, beforeCount);
    assert.match(afterUndo[0].content, /之前对话的摘要/);

    // 再撤销一次：回到未压缩（原文全部展开）
    const undone2 = await undoLast({ memberDir: dir, sessionId: 's-restore' });
    assert.equal(undone2.ok, true);
    assert.equal(undone2.undoneAction, 'compact');
    assert.equal(projectMessages(loadCanonicalMessages(dir, 's-restore'), readContextState(dir, 's-restore')).length, 36);

    // 版本历史保留，原文未变
    assert.ok(readContextState(dir, 's-restore').versions.length >= 3);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  } finally {
    await model.close();
  }
});

test('模型切换：预算按当前模型重算，已有压缩块不丢', async () => {
  const dir = await tempDir();
  writeHistory(dir, 's-switch', 12);
  const model = await fakeSummaryModel();
  try {
    const small = inspectContext({ memberDir: dir, sessionId: 's-switch', llm: { contextWindow: 20000, maxTokens: 1000 } });
    const large = inspectContext({ memberDir: dir, sessionId: 's-switch', llm: { contextWindow: 200000, maxTokens: 8000 } });
    assert.equal(small.budget.triggerTokens, 15000);
    assert.equal(large.budget.triggerTokens, 150000);
    const auto = await prepareActiveContext({ memberDir: dir, sessionId: 's-switch', llm: model.llm });
    assert.equal(auto.info.compacted, true);
    const state = readContextState(dir, 's-switch');
    const afterSwitch = inspectContext({ memberDir: dir, sessionId: 's-switch', llm: { contextWindow: 1000000, maxTokens: 128000 } });
    assert.equal(afterSwitch.blocks.length, state.blocks.length, '换模型不丢压缩块');
    assert.equal(afterSwitch.canonical.messages, 36);
    // 新模型下投影仍能用（旧摘要在，后续请求按新窗口）
    const projected = projectMessages(loadCanonicalMessages(dir, 's-switch'), readContextState(dir, 's-switch'));
    assert.match(projected[0].content, /之前对话的摘要/);
  } finally {
    await model.close();
  }
});

test('小上下文模型：自动压缩跳过并说明原因，不写块', async () => {
  const dir = await tempDir();
  writeHistory(dir, 's-small', 12);
  const model = await fakeSummaryModel();
  try {
    model.llm.contextWindow = 8000;
    const events = [];
    const result = await prepareActiveContext({ memberDir: dir, sessionId: 's-small', llm: model.llm, emit: (event) => events.push(event) });
    assert.equal(result.info.compacted, false);
    assert.equal(result.info.reason, 'model_context_too_small');
    assert.equal(readContextState(dir, 's-small').blocks.length, 0);
    assert.ok(events.some((event) => event.phase === 'compact_skipped' && event.reason === 'model_context_too_small'));
    assert.equal(model.requests.length, 0);
  } finally {
    await model.close();
  }
});

test('多次连续压缩：多个块并存、投影顺序正确、工具配对不乱', async () => {
  const dir = await tempDir();
  writeHistory(dir, 's-multi', 12);
  const model = await fakeSummaryModel({ text: '阶段摘要：前一段已核对。' });
  try {
    const first = await prepareActiveContext({ memberDir: dir, sessionId: 's-multi', llm: model.llm });
    assert.equal(first.info.compacted, true);
    const firstBlockId = first.info.blockId;
    // 再追加一段长历史，触发第二次自动压缩
    const more = [];
    for (let index = 12; index < 20; index += 1) {
      more.push({ role: 'user', content: `后续问题 ${index}：${'补充'.repeat(400)}` });
      more.push({ role: 'assistant', content: null, tool_calls: [{ id: `call_${index}`, type: 'function', function: { name: 'fake_ping', arguments: '{}' } }] });
      more.push({ role: 'tool', tool_call_id: `call_${index}`, content: `后续结果 ${index}：${'数据'.repeat(300)}` });
    }
    appendMessages(dir, 's-multi', more);
    const second = await prepareActiveContext({ memberDir: dir, sessionId: 's-multi', llm: model.llm });
    const state = readContextState(dir, 's-multi');
    assert.ok(state.blocks.length >= 2, `应有至少两个压缩块，实际 ${state.blocks.length}`);
    assert.ok(state.blocks.some((block) => block.blockId === firstBlockId));
    // 块之间不能重叠
    const sorted = [...state.blocks].sort((a, b) => a.fromIndex - b.fromIndex);
    for (let i = 1; i < sorted.length; i += 1) assert.ok(sorted[i].fromIndex > sorted[i - 1].toIndex);
    const projected = second.messages ?? projectMessages(loadCanonicalMessages(dir, 's-multi'), state);
    assertToolPairs(projected, '多次压缩后投影');
    // 两个摘要对都在（位置按块顺序）
    assert.ok(projected.filter((message) => typeof message.content === 'string' && message.content.includes('之前对话的摘要')).length >= 2);
    assert.equal(loadCanonicalMessages(dir, 's-multi').length, 60);
  } finally {
    await model.close();
  }
});

test('同一会话并发压缩：后到者在锁内发现区间重叠并失败，不写脏数据', async () => {
  const dir = await tempDir();
  writeHistory(dir, 's-race', 12);
  const model = await fakeSummaryModel({ delayMs: 150 });
  try {
    const options = { fromId: 'm-1', toId: 'm-6' };
    const [a, b] = await Promise.all([
      compactNow({ memberDir: dir, sessionId: 's-race', llm: model.llm, options: { ...options, trigger: 'range' } }),
      compactNow({ memberDir: dir, sessionId: 's-race', llm: model.llm, options: { ...options, trigger: 'range' } }),
    ]);
    const oks = [a, b].filter((item) => item.ok);
    const fails = [a, b].filter((item) => !item.ok);
    assert.equal(oks.length, 1, `只能有一个成功：${JSON.stringify([a.ok, b.ok, a.reason, b.reason])}`);
    assert.equal(fails.length, 1);
    assert.equal(fails[0].reason, 'range_overlaps_block');
    const state = readContextState(dir, 's-race');
    assert.equal(state.blocks.length, 1);
    assert.equal(state.activeVersion, 1);
    assertToolPairs(projectMessages(loadCanonicalMessages(dir, 's-race'), state), '并发后投影');
  } finally {
    await model.close();
  }
});

test('不同会话互相隔离；原文搜索与 inspect 字段可读', async () => {
  const dir = await tempDir();
  writeHistory(dir, 's-a', 12);
  writeHistory(dir, 's-b', 3);
  const model = await fakeSummaryModel();
  try {
    await compactNow({ memberDir: dir, sessionId: 's-a', llm: model.llm, options: { force: true } });
    const stateA = readContextState(dir, 's-a');
    const stateB = readContextState(dir, 's-b');
    assert.equal(stateA.blocks.length, 1);
    assert.equal(stateB.blocks.length, 0);
    assert.equal(fs.existsSync(path.join(dir, 'kernel', 'context', 's-b.json')), false, '没动过的会话不写状态文件');
    const infoB = inspectContext({ memberDir: dir, sessionId: 's-b', llm: { contextWindow: 20000 } });
    assert.equal(infoB.blocks.length, 0);
    const hits = searchContext({ memberDir: dir, sessionId: 's-a', query: '读数', limit: 5 });
    assert.ok(hits.hits.length >= 1);
    assert.match(hits.hits[0].messageId, /^m-\d+$/);
    const infoA = inspectContext({ memberDir: dir, sessionId: 's-a', llm: { contextWindow: 20000 } });
    assert.equal(infoA.blocks[0].folded, true);
    assert.ok(infoA.versions.length >= 1);
    assert.equal(infoA.lastCompaction.blockId, infoA.blocks[0].blockId);
    assert.ok(infoA.occupancy.estimatedPercent !== null);
  } finally {
    await model.close();
  }
});

test('重启后恢复：状态从磁盘读回，块与版本都在；running 时拒绝写入', async () => {
  const dir = await tempDir();
  writeHistory(dir, 's-restart', 12);
  const model = await fakeSummaryModel();
  try {
    const out = await compactNow({ memberDir: dir, sessionId: 's-restart', llm: model.llm, options: { force: true } });
    assert.equal(out.ok, true);
    // 模拟重启：重新读状态（不依赖内存缓存）
    const reloaded = inspectContext({ memberDir: dir, sessionId: 's-restart', llm: model.llm });
    assert.equal(reloaded.blocks.length, 1);
    assert.equal(reloaded.blocks[0].blockId, out.block.blockId);
    assert.ok(reloaded.versions.length >= 1);
    // running=true 拒绝写入（不在模型请求进行中改写活动上下文）
    await assert.rejects(
      () => compactNow({ memberDir: dir, sessionId: 's-restart', llm: model.llm, options: { force: true, running: true } }),
      (error) => error instanceof ContextError && error.code === 'SESSION_RUNNING',
    );
  } finally {
    await model.close();
  }
});
