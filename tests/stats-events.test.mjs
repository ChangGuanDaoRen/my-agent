// 真实事件布局（data/members/<id>/events/<sid>.jsonl）的统计回归。
// 2026-12-18：旧实现只扫 sessions/ 且只认 turn/end、tool/result，生产统计页永远是 0；
// 这组测试用生产事件的真实形状（final / tool_call / tool_result / epoch 毫秒 at）锁住修复。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { collectStats } from '../server/stats.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-stats-events-'));
after(async () => { await fs.rm(root, { recursive: true, force: true }).catch(() => {}); });

const now = Date.parse('2026-12-18T12:00:00Z');
const ms = (iso) => Date.parse(iso);

// 形状参照生产落盘：data/members/<memberId>/events/*.jsonl
const events = [
  { type: 'status', phase: 'step_start', step: 1, at: ms('2026-12-18T10:00:00Z') },
  { type: 'tool_call', callId: 'c1', tool: 'read', input: '{}', at: ms('2026-12-18T10:00:01Z') },
  { type: 'tool_result', callId: 'c1', status: 'completed', ms: 6, bytes: 3888, at: ms('2026-12-18T10:00:02Z'), timestamp: '2026-12-18T10:00:02.000Z' },
  { type: 'tool_call', callId: 'c2', tool: 'mcp__agent-toolkit__run_inline', input: '{}', at: ms('2026-12-18T10:00:03Z') },
  { type: 'tool_result', callId: 'c2', status: 'error', ms: 200, bytes: 100, at: ms('2026-12-18T10:00:04Z'), timestamp: '2026-12-18T10:00:04.000Z' },
  // tool_result 没有 tool 字段、也没有配对的 tool_call：必须落到「(未记录)」而不是被丢掉
  { type: 'tool_result', callId: 'c-orphan', status: 'completed', ms: 1, bytes: 2, at: ms('2026-12-18T10:00:05Z'), timestamp: '2026-12-18T10:00:05.000Z' },
  // edit 共 4 次、失败 1 次：失败率必须给到 0.25，不能被「保留 1 位小数」压成 0
  ...[0, 1, 2, 3].map((n) => [
    { type: 'tool_call', callId: `e${n}`, tool: 'edit', input: '{}', at: ms(`2026-12-18T10:01:0${n}Z`) },
    { type: 'tool_result', callId: `e${n}`, status: n === 0 ? 'error' : 'completed', ms: 5, bytes: 10, at: ms(`2026-12-18T10:01:0${n}Z`), timestamp: `2026-12-18T10:01:0${n}.000Z` },
  ]).flat(),
  {
    type: 'final', reason: { kind: 'completed' }, model: 'hy4flash-free', provider: 'work-hub', contextWindow: 960000,
    usage: { prompt_tokens: 229843, completion_tokens: 1447, total_tokens: 231290, cached_tokens: 227904, reasoning_tokens: 0 },
    turnUsage: { prompt_tokens: 14903208, completion_tokens: 43881, total_tokens: 14947089, cached_tokens: 14670976, reasoning_tokens: 18221, steps: 79 },
    durationMs: 751641, firstTokenMs: 15371, mcpMs: 2242,
    at: ms('2026-12-18T10:12:32Z'), timestamp: '2026-12-18T10:12:32.000Z',
  },
  {
    type: 'final', reason: { kind: 'error' }, error: 'LLM_HTTP_500:上游挂了', model: 'hy4flash-free',
    usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
    durationMs: 1000, at: ms('2026-12-18T11:00:00Z'), timestamp: '2026-12-18T11:00:00.000Z',
  },
  // 窗口外：不计
  { type: 'final', reason: { kind: 'completed' }, model: 'old-m', usage: { total_tokens: 999 }, at: ms('2026-11-01T09:00:00Z'), timestamp: '2026-11-01T09:00:00.000Z' },
  'this is not json',
];

const memberDir = path.join(root, 'data', 'members', 'm-1');
await fs.mkdir(path.join(memberDir, 'events'), { recursive: true });
await fs.mkdir(path.join(memberDir, 'sessions'), { recursive: true });
const dump = (rows) => `${rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join(String.fromCharCode(10))}\n`;
await fs.writeFile(path.join(memberDir, 'events', 's-1.jsonl'), dump(events), 'utf8');
// 面板视图文件：没有 type 字段，不能被当成事件算进去
await fs.writeFile(path.join(memberDir, 'sessions', 's-1.jsonl'), dump([
  { at: '2026-12-18T10:00:00Z', role: 'user', text: '你好', messageId: 'm-1' },
  { at: '2026-12-18T10:12:32Z', role: 'assistant', text: '在', messageId: 'm-266' },
]), 'utf8');
// 备份文件不参与统计
await fs.writeFile(path.join(memberDir, 'sessions', 's-1.jsonl.bak-2026-12-18'), dump([
  { type: 'final', reason: { kind: 'completed' }, model: 'ghost-m', usage: { total_tokens: 1 }, at: ms('2026-12-18T10:00:00Z') },
]), 'utf8');
await fs.writeFile(path.join(root, 'models.json'), JSON.stringify({
  providers: { p1: { models: [{ id: 'hy4flash-free', pricing: { input: 1, output: 2 } }] } },
}), 'utf8');

const collect = (days = 7) => collectStats({ dataDir: path.join(root, 'data'), modelsFile: path.join(root, 'models.json'), days, now });

test('真实事件布局能统计出轮数与工具调用（旧实现这里是 0）', async () => {
  const stats = await collect();
  assert.equal(stats.totals.turns, 2, '窗口内两轮 final');
  assert.equal(stats.totals.errors, 1);
  assert.equal(stats.totals.toolCalls, 7, '三条原有 tool_result 加四条 edit，都算');
  assert.equal(stats.totals.toolErrors, 2);
  assert.equal(stats.files, 2, 'events 与 sessions 各一个文件，备份不算');
  assert.ok(stats.byModel.some((item) => item.model === 'hy4flash-free'));
  assert.ok(!stats.byModel.some((item) => item.model === 'ghost-m'), '备份文件里的记录不能进统计');
});

test('按模型：优先用 turnUsage（跨步累加），失败按 reason.kind 判定', async () => {
  const stats = await collect();
  const model = stats.byModel.find((item) => item.model === 'hy4flash-free');
  assert.equal(model.turns, 2);
  assert.equal(model.errors, 1);
  assert.equal(model.total, 14947089 + 10, '第二轮没有 turnUsage，退回 usage');
  assert.equal(model.cached, 14670976);
  assert.equal(model.reasoning, 18221);
  // 14903208/1e6*1 + 43881/1e6*2 = 14.99098，四舍五入到 4 位小数
  assert.equal(model.cost, 14.991);
  assert.deepEqual(stats.errorsByCode, [{ code: 'LLM_HTTP_500', count: 1 }]);
});

test('按工具：tool_result 靠 callId 关联 tool_call 拿工具名', async () => {
  const stats = await collect();
  const read = stats.byTool.find((item) => item.tool === 'read');
  assert.equal(read.calls, 1);
  assert.equal(read.errorRate, 0);
  assert.equal(read.bytes, 3888);
  const toolkit = stats.byTool.find((item) => item.tool.includes('run_inline'));
  assert.equal(toolkit.calls, 1);
  assert.equal(toolkit.errorRate, 1);
  const orphan = stats.byTool.find((item) => item.tool === '(未记录)');
  assert.equal(orphan.calls, 1, '配不上 tool_call 的 tool_result 不能丢');
  // 生产实测：edit 调用 206 次、失败 4 次，页面却显示失败率 0.0%。
  // 根因是 errorRate 走了 round（保留 1 位小数），4/206=0.0194 被压成 0。
  const edit = stats.byTool.find((item) => item.tool === 'edit');
  assert.equal(edit.calls, 4);
  assert.equal(edit.errors, 1);
  assert.equal(edit.errorRate, 0.25, '失败率不能被四舍五入成 0');
  assert.equal(stats.byDay.length, 1);
  assert.equal(stats.byDay[0].day, '2026-12-18');
});

test('没有 models.json 也能跑：费用全为 null', async () => {
  const stats = await collectStats({ dataDir: path.join(root, 'data'), modelsFile: path.join(root, 'missing.json'), days: 7, now });
  assert.ok(stats.byModel.every((item) => item.cost === null));
});

test('用户主动停止不是失败：不计入 errors/errorsByCode，单列 stopped；无 model 的 final 叫「（未调用模型）」', async () => {
  const root2 = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-stats-stopped-'));
  try {
    const memberDir = path.join(root2, 'data', 'members', 'm-2');
    await fs.mkdir(path.join(memberDir, 'events'), { recursive: true });
    const rows = [
      // 生产真实形状：用户点停止 → reason.kind='stopped'、error='已停止'、没有 model 字段
      { type: 'final', reason: { kind: 'stopped' }, error: '已停止', at: ms('2026-12-18T10:00:00Z'), timestamp: '2026-12-18T10:00:00.000Z' },
      // 没走到模型就失败的 final（429 配额/限流），同样没有 model 字段
      { type: 'final', reason: { kind: 'error' }, error: 'LLM_HTTP_429:quota exceeded', at: ms('2026-12-18T10:05:00Z'), timestamp: '2026-12-18T10:05:00.000Z' },
      // 正常一轮有 model
      { type: 'final', reason: { kind: 'completed' }, model: 'ok-m', usage: { total_tokens: 5 }, turnUsage: { total_tokens: 5 }, at: ms('2026-12-18T10:10:00Z'), timestamp: '2026-12-18T10:10:00.000Z' },
    ];
    await fs.writeFile(path.join(memberDir, 'events', 's-2.jsonl'), `${rows.map((row) => JSON.stringify(row)).join(String.fromCharCode(10))}\n`, 'utf8');
    const stats = await collectStats({ dataDir: path.join(root2, 'data'), modelsFile: path.join(root2, 'models.json'), days: 7, now });

    assert.equal(stats.totals.turns, 3);
    assert.equal(stats.totals.errors, 1, '停止不算失败，只有 429 那条算错误');
    assert.equal(stats.totals.stopped, 1, '停止单列计数');

    // 无 model 的 final 不再叫「(未记录)」，改叫「（未调用模型）」
    assert.equal(stats.byModel.some((item) => item.model === '(未记录)'), false);
    const noModel = stats.byModel.find((item) => item.model === '（未调用模型）');
    assert.ok(noModel, '无 model 的轮次归到「（未调用模型）」');
    assert.equal(noModel.turns, 2);
    assert.equal(noModel.errors, 1, '429 算错误，停止不算');
    assert.equal(noModel.stopped, 1, 'byModel 行也带 stopped');
    assert.equal(noModel.role, null);

    // 错误码不含「已停止」
    assert.deepEqual(stats.errorsByCode, [{ code: 'LLM_HTTP_429', count: 1 }]);
    assert.equal(stats.errorsByCode.some((item) => item.code === '已停止'), false);

    // 按天：停止单列，不计入当天 errors
    const day = stats.byDay.find((item) => item.day === '2026-12-18');
    assert.ok(day);
    assert.equal(day.stopped, 1);
    assert.equal(day.errors, 1);
  } finally {
    await fs.rm(root2, { recursive: true, force: true }).catch(() => {});
  }
});

test('统计页前端：role 全为 null 时不渲染「角色」列；有停止时显示停止列与总数', async () => {
  const { fileURLToPath } = await import('node:url');
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const src = await fs.readFile(path.join(repo, 'public', 'assets', 'stats.js'), 'utf8');
  assert.match(src, /const hasRole = data\.byModel\.some\(\(item\) => item\.role !== null && item\.role !== undefined && item\.role !== ''\)/);
  assert.match(src, /if \(hasRole\) modelHeaders\.push\(\['角色'\]\)/, '角色列必须按条件渲染');
  assert.match(src, /if \(hasRole\) row\.push\(item\.role \?\? '—'\)/, '角色单元格也跟列一起出现');
  assert.doesNotMatch(src, /\[\['模型', 'mono'\], \['角色'\]/, '不能再无条件写死「角色」表头');
  assert.match(src, /const hasStopped = data\.byModel\.some\(\(item\) => Number\(item\.stopped\) > 0\)/);
  assert.match(src, /if \(hasStopped\) modelHeaders\.push\(\['停止', 'num'\]\)/);
  assert.match(src, /stoppedTotal > 0 \? ` · 停止 \$\{fmt\(stoppedTotal\)\}` : ''/);
});
