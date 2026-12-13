// 表现统计：从会话事件聚合，窗口过滤、费用只在有价格时出现、坏行不炸。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { collectStats } from '../server/stats.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-stats-'));
after(async () => { await fs.rm(root, { recursive: true, force: true }).catch(() => {}); });

const now = Date.parse('2026-12-13T12:00:00Z');
const at = (iso) => ({ at: iso });
const lines = [
  { type: 'turn/end', ...at('2026-12-13T10:00:00Z'), model: 'fast-m', role: 'general', reason: 'completed', durationMs: 2000, firstTokenMs: 400, mcpMs: 120, turnUsage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500, cached_tokens: 300, reasoning_tokens: 100 } },
  { type: 'turn/end', ...at('2026-12-13T11:00:00Z'), model: 'fast-m', role: 'general', reason: 'completed', durationMs: 4000, firstTokenMs: 600, turnUsage: { prompt_tokens: 2000, completion_tokens: 1000, total_tokens: 3000 } },
  { type: 'turn/end', ...at('2026-12-12T09:00:00Z'), model: 'slow-m', role: 'judge', reason: 'error', error: 'LLM_HTTP_500:上游挂了', durationMs: 1000, turnUsage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 } },
  { type: 'turn/end', ...at('2026-11-01T09:00:00Z'), model: 'old-m', reason: 'completed', durationMs: 5000, turnUsage: { total_tokens: 999 } },
  { type: 'tool/result', ...at('2026-12-13T10:00:01Z'), tool: 'mcp__my-workshop__run_inline', status: 'completed', ms: 800, bytes: 4000 },
  { type: 'tool/result', ...at('2026-12-13T10:00:02Z'), tool: 'mcp__my-workshop__run_inline', status: 'error', ms: 200, bytes: 100 },
  { type: 'tool/result', ...at('2026-12-13T10:00:03Z'), tool: 'read', status: 'completed', ms: 5, bytes: 50 },
  { type: 'step/end', ...at('2026-12-13T10:00:04Z'), usage: { total_tokens: 1 } },
  'this is not json',
];

await fs.mkdir(path.join(root, 'data', 'members', 'm-1', 'sessions'), { recursive: true });
await fs.writeFile(path.join(root, 'data', 'members', 'm-1', 'sessions', 's-1.jsonl'), `${lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join(String.fromCharCode(10))}\n`, 'utf8');
await fs.writeFile(path.join(root, 'models.json'), JSON.stringify({
  providers: { p1: { models: [{ id: 'fast-m', pricing: { input: 1, output: 2 } }, { id: 'slow-m' }] } },
}), 'utf8');

test('按模型聚合：轮数、平均耗时与首 token、token 明细、费用只算有价格的', async () => {
  const stats = await collectStats({ dataDir: path.join(root, 'data'), modelsFile: path.join(root, 'models.json'), days: 7, now });
  assert.equal(stats.totals.turns, 3, '窗口外的旧记录不算');
  assert.equal(stats.totals.errors, 1);
  assert.equal(stats.files, 1);
  const fast = stats.byModel.find((item) => item.model === 'fast-m');
  assert.equal(fast.turns, 2);
  assert.equal(fast.prompt, 3000);
  assert.equal(fast.completion, 1500);
  assert.equal(fast.cached, 300);
  assert.equal(fast.reasoning, 100);
  assert.equal(fast.avgDurationMs, 3000);
  assert.equal(fast.avgFirstTokenMs, 500);
  // 1 美元每百万输入、2 美元每百万输出：(3000/1e6)*1 + (1500/1e6)*2 = 0.006
  assert.equal(fast.cost, 0.006);
  const slow = stats.byModel.find((item) => item.model === 'slow-m');
  assert.equal(slow.cost, null, '没配价格不能显示 0');
  assert.equal(slow.errors, 1);
});

test('按工具：调用、失败率、平均耗时；错误码可读', async () => {
  const stats = await collectStats({ dataDir: path.join(root, 'data'), modelsFile: path.join(root, 'models.json'), days: 7, now });
  const shop = stats.byTool.find((item) => item.tool.includes('run_inline'));
  assert.equal(shop.calls, 2);
  assert.equal(shop.errors, 1);
  assert.equal(shop.errorRate, 0.5);
  assert.equal(shop.avgMs, 500);
  assert.equal(stats.byTool.find((item) => item.tool === 'read').errorRate, 0);
  assert.deepEqual(stats.errorsByCode, [{ code: 'LLM_HTTP_500', count: 1 }]);
  assert.equal(stats.byDay.length, 2);
  assert.equal(stats.byDay.at(-1).day, '2026-12-13');
});

test('没有 models.json 也能跑：费用全为 null', async () => {
  const stats = await collectStats({ dataDir: path.join(root, 'data'), modelsFile: path.join(root, 'missing.json'), days: 7, now });
  assert.ok(stats.byModel.every((item) => item.cost === null));
});
