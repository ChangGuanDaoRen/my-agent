// 第六轮：思考可见。
// 覆盖：collectSteps 保留 reasoning_content（与 thinking_summary 不重复堆）；前端实时/历史都走 thinkRow（默认折叠、标题「思考」）；
// 旧会话（events 已有 thinking 事件、transcript 没有 thinking step）读侧补回；没思考的轮次不出空块；既有工具过程/中途 text 不被破坏。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  attachHistoricalThinking, parseThinkingTurns, thinkingStepFromParts,
} from '../server/transcript-thinking.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const readSrc = (rel) => fsSync.readFileSync(path.join(ROOT, rel), 'utf8');

const dirs = [];
let home;
let store;
let runner;

before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-thinking-'));
  dirs.push(home);
  process.env.MY_AGENT_HOME = home;
  await fs.mkdir(path.join(home, 'data'), { recursive: true });
  await fs.writeFile(path.join(home, 'models.json'), JSON.stringify({
    default: { provider: 'p', model: 'm' },
    providers: { p: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'k', models: [{ id: 'm', contextWindow: 20000, maxTokens: 1000 }] } },
  }), 'utf8');
  store = await import('../server/store.mjs');
  runner = await import('../server/runner.mjs');
});

after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

/* ---------------- collectSteps（服务端：把思考落成展示 step） ---------------- */

test('collectSteps：只有 reasoning_content（thinking 事件）也保留原文，source=reasoning', () => {
  const steps = runner.collectSteps([
    { type: 'thinking', text: '先看' },
    { type: 'thinking', text: '再说' },
    { type: 'text', text: '最终回答不该进步骤' },
  ]);
  assert.deepEqual(steps, [{ kind: 'thinking', text: '先看再说', source: 'reasoning' }]);
});

test('collectSteps：thinking 与 thinking_summary 同时存在只出一个 step（预览摘要、正文原文）', () => {
  const steps = runner.collectSteps([
    { type: 'thinking', text: '原文推演' },
    { type: 'thinking_summary', text: '可读摘要' },
  ]);
  const thinking = steps.filter((step) => step.kind === 'thinking');
  assert.equal(thinking.length, 1, '不得重复堆两份');
  assert.equal(thinking[0].text, '原文推演', '展开正文是原文');
  assert.equal(thinking[0].summary, '可读摘要', '折叠预览用摘要');
  assert.equal(thinking[0].source, 'summary');
});

test('collectSteps：只有 thinking_summary 时摘要当正文；没有思考/空白思考不出空块', () => {
  const onlySummary = runner.collectSteps([{ type: 'thinking_summary', text: '只有摘要' }]);
  assert.deepEqual(onlySummary, [{ kind: 'thinking', text: '只有摘要', summary: '只有摘要', source: 'summary' }]);
  assert.deepEqual(runner.collectSteps([{ type: 'text', text: '普通回答' }]), []);
  assert.deepEqual(runner.collectSteps([{ type: 'thinking', text: '   ' }]), [], '空白思考不得生成空块');
  assert.deepEqual(runner.collectSteps([{ type: 'thinking', text: '' }, { type: 'thinking_summary', text: '\n' }]), []);
});

test('collectSteps：工具调用/结果步骤保留，thinking 放在它们之前（既有执行过程不被破坏）', () => {
  const steps = runner.collectSteps([
    { type: 'thinking', text: '先读文件' },
    { type: 'tool_call', callId: 'c1', tool: 'read', input: { file_path: 'a.md' }, at: 1 },
    { type: 'tool_result', callId: 'c1', status: 'completed', result: 'x', ms: 2, bytes: 1, at: 3 },
  ]);
  assert.equal(steps[0].kind, 'thinking');
  assert.deepEqual(steps.slice(1).map((step) => [step.kind, step.callId]), [['call', 'c1'], ['result', 'c1']]);
});

/* ---------------- 前端：历史回放 + 实时流式都渲染思考 ---------------- */

test('前端历史渲染：stepsBlock 认新旧 thinking step，带摘要只画一个 thinkRow，无思考不画块', () => {
  const js = readSrc('public/assets/member.js');
  const stepsBlock = js.slice(js.indexOf('function stepsBlock(steps)'), js.indexOf('/** 一轮里工具产出的文件路径'));
  assert.match(stepsBlock, /thinking\.push\(step\.text \?\? ''\)/, '旧记录（only text）仍能回放');
  assert.match(stepsBlock, /if \(step\.summary\) thinkingSummary\.push\(step\.summary\)/, '新记录认 summary');
  assert.match(stepsBlock, /if \(thinkBody\.trim\(\) \|\| thinkSummary\.trim\(\)\)/, '没有思考内容的轮次不生成空块');
  assert.match(stepsBlock, /thinkRow\(thinkBody\.trim\(\) \? thinkBody : thinkSummary, \{ summary: thinkSummary \}\)/, '两者都有只画一个 thinkRow（预览摘要、正文原文）');
  // 既有工具过程仍在
  assert.match(stepsBlock, /const proc = el\('details', 'proc'\)/);
});

test('前端实时：thinking/thinking_summary 都调 paintLiveThink，走 thinkRow（默认折叠、标题「思考」）', () => {
  const js = readSrc('public/assets/member.js');
  const handleThinking = js.slice(js.indexOf("if (event.type === 'thinking')"), js.indexOf("if (event.type === 'status')"));
  assert.match(handleThinking, /live\.thinkingText \+= event\.text \?\? ''/);
  assert.match(handleThinking, /paintLiveThink\(\)/, 'reasoning_content 增量要驱动实时思考块');
  assert.match(handleThinking, /live\.thinkingSummary = \(live\.thinkingSummary \?\? ''\) \+ \(event\.text \?\? ''\)/);
  assert.doesNotMatch(js, /原始 reasoning_content 是内部推理：只做内部记录，不生成面向用户的思考组件/, '旧禁令注释已移除');
  const paint = js.slice(js.indexOf('function paintLiveThink'), js.indexOf('/** 这一轮开始有内容了才让它占位'));
  assert.match(paint, /live\.thinkNode = thinkRow\(body, \{ summary \}\)/, '实时也复用 thinkRow 并带摘要');
  assert.match(paint, /updateThinkRow\(live\.thinkNode, body, summary\)/);
  assert.match(paint, /if \(raw\.trim\(\) === '' && summary\.trim\(\) === ''\) return;/, '空白思考不建节点');
  // thinkRow 默认收起、标题「思考」；有新原文时不是「思考摘要」
  const thinkRow = js.slice(js.indexOf('function thinkRow('), js.indexOf('function updateThinkRow('));
  assert.match(thinkRow, /wrap\.open = open;/);
  assert.match(thinkRow, /open = false/, '默认折叠');
  assert.match(thinkRow, /isSummaryOnly \? '思考摘要' : '思考'/);
  // 工具行仍插在思考块前面（思考在过程之下）
  assert.match(js, /live\.steps\.insertBefore\(row, live\.thinkNode\)/);
  // done 时补最后一帧并默认收起
  assert.match(js, /paintLiveThink\(true\);\s*if \(live\.thinkNode\) live\.thinkNode\.open = false;/);
});

test('前端：中途 text（干活中的说话）与工具过程渲染保持原样', () => {
  const js = readSrc('public/assets/member.js');
  assert.match(js, /if \(event\.type === 'text' && typeof event\.text === 'string'\) \{\s*paintLive\(event\.text\);/);
  assert.match(js, /if \(event\.type === 'tool_pending' \|\| event\.type === 'tool_call'\)/);
  assert.match(js, /if \(event\.type === 'tool_result'\)/);
});

/* ---------------- 旧会话历史回放（读侧补 thinking step） ---------------- */

test('解析 events 轮次：聚合 thinking 原文 / thinking_summary / callId / 轮次结束时间', () => {
  const events = [
    { turnId: 't1', type: 'thinking', text: '甲', timestamp: '2026-12-18T00:00:01.000Z' },
    { turnId: 't1', type: 'thinking', text: '乙', timestamp: '2026-12-18T00:00:02.000Z' },
    { turnId: 't1', type: 'thinking_summary', text: '摘要', timestamp: '2026-12-18T00:00:02.000Z' },
    { turnId: 't1', type: 'tool_call', callId: 'c1', tool: 'read', timestamp: '2026-12-18T00:00:03.000Z' },
    { turnId: 't1', type: 'final', timestamp: '2026-12-18T00:00:04.000Z' },
    { turnId: 't2', type: 'text', text: '无思考轮', timestamp: '2026-12-18T00:05:00.000Z' },
  ].map((row) => JSON.stringify(row)).join('\n');
  const turns = parseThinkingTurns(events);
  const t1 = turns.find((turn) => turn.text === '甲乙');
  assert.ok(t1, '同一轮 thinking 文本拼起来');
  assert.equal(t1.summary, '摘要');
  assert.ok(t1.callIds.has('c1'));
  assert.equal(new Date(t1.endMs).toISOString(), '2026-12-18T00:00:04.000Z');
});

test('attachHistoricalThinking：按 callId/时间匹配，不重复、不误配无思考轮', () => {
  const turns = parseThinkingTurns([
    { turnId: 't1', type: 'thinking', text: '旧轮思考', timestamp: '2026-12-18T00:00:04.000Z' },
    { turnId: 't1', type: 'tool_call', callId: 'c1', timestamp: '2026-12-18T00:00:03.000Z' },
    { turnId: 't2', type: 'text', text: '这轮没有思考', timestamp: '2026-12-18T00:05:00.000Z' },
  ].map((row) => JSON.stringify(row)).join('\n'));
  const entries = [
    { role: 'user', text: '问', at: '2026-12-18T00:00:00.000Z' },
    { role: 'assistant', text: '答', at: '2026-12-18T00:00:04.020Z', steps: [] },
    { role: 'user', text: '再问', at: '2026-12-18T00:04:59.000Z' },
    { role: 'assistant', text: '再答', at: '2026-12-18T00:05:00.030Z', steps: [] },
    // 已有 thinking 的旧记录不重复补
    { role: 'assistant', text: '老记录', at: '2026-12-18T00:00:04.010Z', steps: [{ kind: 'thinking', text: '已有', source: 'reasoning' }] },
    // 时间差太大（早于轮次结束）不能乱配
    { role: 'assistant', text: '孤儿', at: '2026-12-17T00:00:00.000Z', steps: [] },
  ];
  const out = attachHistoricalThinking(entries, turns);
  assert.equal(out[1].steps[0].kind, 'thinking');
  assert.equal(out[1].steps[0].text, '旧轮思考');
  assert.equal(out[3].steps.filter((s) => s.kind === 'thinking').length, 0, '无思考的轮次不出空块');
  assert.equal(out[4].steps.length, 1, '已有思考不重复堆');
  assert.equal(out[5].steps.length, 0, '时间不匹配不补');
  assert.equal(entries[1].steps.length, 0, '不改原数组/原对象（只读视图）');
});

test('读侧回放：旧 transcript 没 thinking、events 有 → readTranscript 返回带思考的视图，且不改写 transcript 文件', async () => {
  const member = store.createMember({ name: '回放委员' });
  const session = store.createSession(member, '回放会话');
  const dir = store.memberDir(member.id);
  await fs.mkdir(path.join(dir, 'events'), { recursive: true });
  await fs.mkdir(path.join(dir, 'sessions'), { recursive: true });
  const transcriptFile = path.join(dir, 'sessions', `${session.id}.jsonl`);
  const eventsFile = path.join(dir, 'events', `${session.id}.jsonl`);
  const transcriptRows = [
    { role: 'user', text: '旧问题', at: '2026-12-18T01:00:00.000Z', messageId: 'm-1' },
    { role: 'assistant', text: '旧回答', at: '2026-12-18T01:00:10.060Z', messageId: 'm-2', fromMessageId: 'm-1', steps: [] },
  ];
  const eventRows = [
    { turnId: 'turn-a', type: 'thinking', text: '旧会话里的思考', timestamp: '2026-12-18T01:00:09.000Z' },
    { turnId: 'turn-a', type: 'final', timestamp: '2026-12-18T01:00:10.000Z' },
  ];
  await fs.writeFile(transcriptFile, transcriptRows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
  await fs.writeFile(eventsFile, eventRows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
  const before = await fs.readFile(transcriptFile, 'utf8');

  const view = store.readTranscript(member.id, session.id, 100);
  const assistant = view.find((entry) => entry.role === 'assistant');
  assert.ok(Array.isArray(assistant.steps) && assistant.steps.some((step) => step.kind === 'thinking'), '旧会话历史应能回放出思考');
  assert.equal(assistant.steps[0].text, '旧会话里的思考');
  assert.equal(await fs.readFile(transcriptFile, 'utf8'), before, '只是读侧视图，不得改写 transcript 文件');
});

test('读侧不误造：没有 events 文件或轮次里没有思考时保持原样', async () => {
  const member = store.createMember({ name: '无思考委员' });
  const session = store.createSession(member, '无思考会话');
  const dir = store.memberDir(member.id);
  await fs.mkdir(path.join(dir, 'sessions'), { recursive: true });
  const transcriptFile = path.join(dir, 'sessions', `${session.id}.jsonl`);
  await fs.writeFile(transcriptFile, JSON.stringify({ role: 'assistant', text: '无思考回答', at: '2026-12-18T02:00:00.000Z', steps: [] }) + '\n', 'utf8');
  const view = store.readTranscript(member.id, session.id, 100);
  assert.deepEqual(view[0].steps, [], '没有 events 就不补，不出空思考块');
});
