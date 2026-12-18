// Context Manager 第二阶段：分区预算、Tool Output Governance、压缩质量评估。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  SECTION_DEFINITIONS, CONTEXT_SECTION_IDS, buildContextPlan, selectDroppableSections, partsFromPromptSections,
  classifyToolOutput, governToolOutput, extractKeyRefs, analyzeToolOutputs, RETENTION_POLICIES,
  extractMustKeepFacts, evaluateCompressionQuality,
  flattenForSummary, compactNow, evaluateBlockCompression, inspectContext,
} from '../kernel/context/index.mjs';
import { appendHistory } from '../kernel/session.mjs';

const NL = String.fromCharCode(10);
const dirs = [];
test.after(async () => { for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });

test('分区定义：14 个分区齐全，mandatory 分区不可裁剪', () => {
  for (const id of CONTEXT_SECTION_IDS) assert.ok(SECTION_DEFINITIONS[id], `缺少分区定义 ${id}`);
  assert.equal(CONTEXT_SECTION_IDS.length, 14);
  for (const id of ['system', 'persona', 'rules', 'output_reserve']) {
    assert.equal(SECTION_DEFINITIONS[id].mandatory, true, `${id} 必须 mandatory`);
    assert.equal(SECTION_DEFINITIONS[id].droppable, false);
    assert.equal(SECTION_DEFINITIONS[id].compressible, false);
  }
  for (const id of ['memory', 'tool_output', 'attachments', 'external_data']) {
    assert.equal(SECTION_DEFINITIONS[id].droppable, true, `${id} 应可丢弃`);
  }
  assert.equal(SECTION_DEFINITIONS.recent_history.compressible, true, '最近历史可压缩但不应整体丢弃');
  assert.equal(SECTION_DEFINITIONS.recent_history.droppable, false);
  for (const def of Object.values(SECTION_DEFINITIONS)) {
    for (const field of ['source', 'priority', 'trustLevel', 'tokenBudget', 'loadPolicy', 'compressible', 'droppable', 'recoverable', 'scope']) {
      assert.ok(field in def, `分区定义缺字段 ${field}`);
    }
  }
});

test('buildContextPlan：超窗口只建议处理可压缩/可丢弃分区，绝不裁 mandatory', () => {
  const llm = { contextWindow: 20000, maxTokens: 2000 };
  const plan = buildContextPlan({
    llm,
    parts: {
      system: 4000, persona: 1000, rules: 1200, task: 500, recent_history: 9000, compressed_history: 800,
      memory: 3000, skills: 600, tool_schema: 2500, attachments: 500, output_reserve: 2000,
    },
  });
  assert.equal(plan.window, 20000);
  assert.equal(plan.sections.length, 14);
  const byId = Object.fromEntries(plan.sections.map((section) => [section.id, section]));
  assert.equal(byId.system.mandatory, true);
  assert.equal(byId.rules.mandatory, true);
  assert.equal(byId.recent_history.tokenBudget, 15000, '最近历史预算取触发阈值（75%）');
  assert.ok(plan.totalUsed > 20000);
  assert.equal(plan.overWindow, true);
  for (const suggestion of plan.suggestions) {
    assert.ok(!['system', 'persona', 'rules', 'output_reserve'].includes(suggestion.section), `建议里不应出现 mandatory 分区：${suggestion.section}`);
  }
  const dropped = selectDroppableSections(plan, { targetTokens: 0 });
  assert.ok(dropped.includes('memory'));
  for (const id of ['system', 'persona', 'rules', 'output_reserve']) assert.ok(!dropped.includes(id), `${id} 不能被丢弃`);
  assert.equal(byId.system.tokenSource, 'estimate');
});

test('partsFromPromptSections：Prompt 段映射到编排分区', () => {
  const parts = partsFromPromptSections([
    { id: 'identity', tokens: 300 }, { id: 'rules', tokens: 200 }, { id: 'priority', tokens: 50 },
    { id: 'skills', tokens: 100 }, { id: 'environment', tokens: 80 }, { id: 'mcp-instructions', tokens: 400 },
    { id: 'memory-prefetch', tokens: 500 }, { id: 'handoff', tokens: 60 },
  ]);
  assert.equal(parts.persona, 300);
  assert.equal(parts.rules, 250);
  assert.equal(parts.skills, 100);
  assert.equal(parts.task, 140);
  assert.equal(parts.tool_schema, 400);
  assert.equal(parts.memory, 500);
});

test('classifyToolOutput：状态/搜索/网页/代码/错误日志/表格/图片/JSON/文本', () => {
  assert.equal(classifyToolOutput({ text: 'ok' }), 'status');
  assert.equal(classifyToolOutput({ tool: 'search', text: JSON.stringify([{ title: 'A', url: 'https://a.example' }]) }), 'search');
  assert.equal(classifyToolOutput({ text: '- 结果一 https://a.example\n- 结果二 https://b.example' }), 'search');
  assert.equal(classifyToolOutput({ tool: 'fetch', text: `<html><body>${'正文'.repeat(600)}</body></html>` }), 'webpage');
  assert.equal(classifyToolOutput({ tool: 'read', text: 'import fs from "node:fs";\nexport function f() {\n  return 1;\n}' }), 'code');
  assert.equal(classifyToolOutput({ text: 'diff --git a/x b/x\n@@ -1 +1 @@\n-old\n+new' }), 'code');
  assert.equal(classifyToolOutput({ text: 'Traceback (most recent call last):\n  File "a.py", line 3\nValueError: bad' }), 'error_log');
  assert.equal(classifyToolOutput({ text: '| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |' }), 'table');
  assert.equal(classifyToolOutput({ text: '见 ![](/uploads/shot.png)' }), 'image');
  assert.equal(classifyToolOutput({ text: '{"ok":true,"count":3}' }), 'json');
  assert.equal(classifyToolOutput({ text: '一段普通的说明文字，'.repeat(40) }), 'text');
  for (const [category, policy] of Object.entries(RETENTION_POLICIES)) {
    assert.ok(policy.strategy, `${category} 缺策略`);
    assert.ok('recoverable' in policy);
  }
});

test('governToolOutput：代码/表格/错误日志不随机截断，关键路径/URL/ID 保留', () => {
  const codeLines = ['// 文件 C:/agent/work/app.mjs', ...Array.from({ length: 80 }, (_, i) => `const line${i} = ${i};`), 'export default main;'];
  const code = governToolOutput({ tool: 'read', text: codeLines.join(NL) });
  assert.equal(code.category, 'code');
  assert.ok(code.excerpt.includes('C:/agent/work/app.mjs'));
  assert.ok(/省略 \d+ 行/.test(code.excerpt), '按行保留头尾并说明省略行数');
  assert.ok(code.excerpt.includes('const line0'));
  assert.ok(code.excerpt.includes('export default main'));
  assert.ok(code.excerpt.includes('完整内容'));
  assert.equal(code.truncated, true);

  const tableLines = ['| 名称 | 数值 |', '|---|---|', ...Array.from({ length: 30 }, (_, i) => `| 行${i} | ${i} |`)];
  const table = governToolOutput({ tool: 'data', text: tableLines.join(NL) });
  assert.equal(table.category, 'table');
  assert.ok(table.excerpt.split(NL)[0].includes('| 名称 | 数值 |'));
  assert.ok(table.excerpt.includes('共 30 行数据'));
  assert.ok(table.excerpt.includes('| 行9 | 9 |'));
  assert.ok(!table.excerpt.includes('| 行20 |'), '只保留前 N 行并说明总数');

  const errorText = ['Error: boom at C:/agent/work/x.mjs:12', ...Array.from({ length: 40 }, (_, i) => `    at frame${i} (x.mjs:${i})`), 'exit code 1'].join(NL);
  const err = governToolOutput({ text: errorText });
  assert.equal(err.category, 'error_log');
  assert.ok(err.excerpt.includes('Error: boom'));
  assert.ok(err.excerpt.includes('exit code 1'));
  assert.ok(err.excerpt.includes('省略'));

  const searchJson = JSON.stringify(Array.from({ length: 9 }, (_, i) => ({ title: `结果 ${i}`, url: `https://e${i}.example/x` })));
  const search = governToolOutput({ tool: 'search', text: searchJson });
  assert.equal(search.category, 'search');
  assert.ok(search.excerpt.includes('https://e0.example/x'));
  assert.ok(!search.excerpt.includes('结果 8'), '只保留前 5 条结果条目（来源 URL 可留在关键引用里）');
  assert.ok(search.excerpt.includes('共 9 条结果'));

  const big = `${'正文内容'.repeat(800)} 来源 https://docs.example/page 文件 C:/agent/out/report.md 记录 m-42 与 run-abc123`;
  const page = governToolOutput({ tool: 'fetch', text: big });
  assert.equal(page.category, 'webpage');
  assert.ok(page.excerpt.length < big.length);
  assert.ok(page.excerpt.includes('https://docs.example/page'));
  assert.ok(page.excerpt.includes('C:/agent/out/report.md'));
  assert.ok(page.excerpt.includes('m-42'));
  assert.ok(page.excerpt.includes('run-abc123'));

  const refs = extractKeyRefs('见 C:/a/b.txt 和 https://x.example/y 以及 blk-abc123、m-7');
  assert.deepEqual(refs.paths, ['C:/a/b.txt']);
  assert.ok(refs.urls.includes('https://x.example/y'));
  assert.ok(refs.ids.includes('blk-abc123') && refs.ids.includes('m-7'));
});

test('flattenForSummary 使用治理摘录（保留路径与类别）', () => {
  const longCode = ['// C:/agent/work/app.mjs', ...Array.from({ length: 60 }, (_, i) => `const v${i} = ${i};`)].join(NL);
  const text = flattenForSummary([
    { role: 'tool', content: longCode },
    { role: 'tool', content: 'ok' },
  ]);
  assert.ok(text.includes('工具结果（code）'));
  assert.ok(text.includes('C:/agent/work/app.mjs'));
  assert.ok(text.includes('工具结果（status）：ok'));
});

test('evaluateCompressionQuality：好摘要通过；缺路径/缺 ID/幻觉/工具配对断/未完成调用丢失/末条改动都能抓出', () => {
  const before = [
    { role: 'user', content: '请分析 C:/agent/out/report.md 并给出结论：采用方案 A。未完成：补回归测试。' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '文件内容 m-42 已读' },
    { role: 'assistant', content: '已核对报告。' },
  ];
  const goodSummary = '用户要求分析 C:/agent/out/report.md；结论：采用方案 A；未完成：补回归测试；工具结果 m-42 已核对。';
  const afterGood = [{ role: 'user', content: '摘要' }, { role: 'assistant', content: '好' }, before[3]];
  const good = evaluateCompressionQuality({ before, after: afterGood, summary: goodSummary, block: { fromId: 'm-1', toId: 'm-4', messageCount: 4, sourceRef: { fromIndex: 0, toIndex: 3 } } });
  assert.equal(good.ok, true, JSON.stringify(good.checks.filter((c) => !c.ok)));
  assert.equal(good.failed, 0);

  const missingPath = evaluateCompressionQuality({ before, summary: '用户要求分析报告；采用方案 A；m-42 已核对；未完成补测试。' });
  assert.equal(missingPath.ok, false);
  assert.ok(missingPath.checks.some((c) => c.code === 'KEY_PATH_MISSING' && !c.ok));

  const missingId = evaluateCompressionQuality({ before, summary: '分析 C:/agent/out/report.md；采用方案 A；未完成补测试。' });
  assert.equal(missingId.ok, false);
  assert.ok(missingId.checks.some((c) => c.code === 'KEY_ID_MISSING' && !c.ok));

  const hallucinated = evaluateCompressionQuality({ before, summary: `${goodSummary} 另见 C:/agent/ghost/never.md 与 m-999` });
  assert.ok(hallucinated.checks.some((c) => c.code === 'SUSPICIOUS_REFERENCE' && !c.ok));

  const brokenPair = evaluateCompressionQuality({ before, after: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] }, { role: 'assistant', content: '结尾' }], summary: goodSummary });
  assert.ok(brokenPair.checks.some((c) => c.code === 'TOOL_PAIR_BROKEN' && !c.ok));

  const pendingBefore = [...before.slice(0, 2)];
  const droppedPending = evaluateCompressionQuality({ before: pendingBefore, after: [{ role: 'user', content: '摘要' }], summary: '摘要' });
  assert.ok(droppedPending.checks.some((c) => c.code === 'PENDING_CALL_DROPPED' && !c.ok));

  const lastChanged = evaluateCompressionQuality({ before, after: [{ role: 'user', content: '摘要' }, { role: 'assistant', content: '不一样了' }], summary: goodSummary });
  assert.ok(lastChanged.checks.some((c) => c.code === 'LAST_MESSAGE_CHANGED' && !c.ok));

  const noRef = evaluateCompressionQuality({ before, summary: goodSummary, block: { fromId: 'm-1' } });
  assert.ok(noRef.checks.some((c) => c.code === 'RECOVERY_REF_MISSING' && !c.ok));

  const facts = extractMustKeepFacts(before);
  assert.deepEqual(facts.paths, ['C:/agent/out/report.md']);
  assert.ok(facts.decisions.length >= 1);
  assert.ok(facts.unfinished.length >= 1);
});

test('compactNow → evaluateBlockCompression：真实压缩块质量可重复评估，inspect 给出时间线与工具输出治理', async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '用户要求分析 C:/agent/out/report.md；结论：采用方案 A；未完成：补回归测试；工具结果 m-42 已核对。' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-quality-'));
  dirs.push(dir);
  try {
    const sessionId = 's-quality';
    const messages = [];
    for (let i = 0; i < 5; i += 1) {
      messages.push({ role: 'user', content: `第 ${i} 轮：请分析 C:/agent/out/report.md，结论：采用方案 A。未完成：补回归测试。` });
      messages.push({ role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'read', arguments: '{}' } }] });
      messages.push({ role: 'tool', tool_call_id: `c${i}`, content: `| 项 | 值 |\n|---|---|\n| m-42 | ${i} |` });
    }
    await appendHistory(dir, sessionId, messages);
    const result = await compactNow({
      memberDir: dir, sessionId,
      llm: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'k', model: 'fake' },
      options: { fromId: 'm-1', toId: 'm-6', force: true, trigger: 'manual' },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.block.branchId, 'main');
    const report = evaluateBlockCompression({ memberDir: dir, sessionId, blockId: result.block.blockId });
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
    assert.ok(report.coverage.paths.total >= 1);
    assert.equal(report.stats.ratio !== null, true);

    const inspect = inspectContext({ memberDir: dir, sessionId, llm: { contextWindow: 20000, maxTokens: 1000 } });
    assert.equal(inspect.branchId, 'main');
    assert.ok(Array.isArray(inspect.timeline) && inspect.timeline.length >= 1);
    const compactEvent = inspect.timeline.find((item) => item.kind === 'compact');
    assert.ok(compactEvent && compactEvent.blockId === result.block.blockId);
    assert.ok(Number.isFinite(compactEvent.tokensBefore) && Number.isFinite(compactEvent.tokensAfter));
    assert.ok(compactEvent.summaryPreview.includes('report.md'));
    assert.ok(compactEvent.sourceRef && compactEvent.sourceRef.file === `kernel/${sessionId}.jsonl`);
    assert.equal(compactEvent.canUndo, true);
    assert.ok(Array.isArray(inspect.toolOutputs) && inspect.toolOutputs.some((item) => item.category === 'table'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
