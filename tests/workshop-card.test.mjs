// Workshop 回执的卡片解析：只认真正带 runId 与 steps 的回执，其他文本不冒充。
import test from 'node:test';
import assert from 'node:assert/strict';
import { workshopReceiptOf, workshopArtifacts, workshopAcceptance, workshopProgress, workshopUsage } from '../public/assets/workshop-card.js';

const receipt = {
  state: 'succeeded',
  live: false,
  summary: {
    runId: 'run-20261213-001',
    programId: 'draft-report',
    status: 'succeeded',
    usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 },
    steps: [
      { id: 'read', capability: 'read-file', status: 'succeeded', durationMs: 12, attempts: 1, output: { path: 'C:/w/a.txt', bytes: 10, sha256: 'abc123' } },
      { id: 'write', capability: 'write-file', status: 'succeeded', durationMs: 8, attempts: 1, output: { path: 'C:/w/.my-workshop/runs/x/staging/draft.md', bytes: 40, sha256: 'def456' } },
      { id: 'promote', capability: 'promote-file', status: 'succeeded', durationMs: 5, attempts: 1, output: { path: 'C:/w/report.md', bytes: 40, sha256: 'fff999', renamed: true } },
      { id: 'judge', capability: 'judge', status: 'succeeded', durationMs: 300, attempts: 1, output: { ok: true } },
    ],
  },
};

test('认得出 inspect 与 wait 两种回执；普通文本与错误不算', () => {
  assert.equal(workshopReceiptOf(JSON.stringify(receipt)).summary.runId, 'run-20261213-001');
  const waited = workshopReceiptOf(JSON.stringify({ waitedMs: 1200, timedOut: true, ...receipt }));
  assert.equal(waited.summary.runId, 'run-20261213-001');
  assert.equal(waited.receipt.timedOut, true);
  assert.equal(workshopReceiptOf('这是普通文本'), null);
  assert.equal(workshopReceiptOf(JSON.stringify({ ok: false, error: { code: 'X' } })), null);
  assert.equal(workshopReceiptOf(JSON.stringify({ runId: 'r-1', status: 'running' })), null, '没有 steps 不算回执');
});

test('产物：交付与暂存分开；带 sha 与改名标记', () => {
  const items = workshopArtifacts(receipt.summary);
  assert.equal(items.length, 3);
  assert.equal(items.find((item) => item.step === 'promote').kind, 'delivered');
  assert.equal(items.find((item) => item.step === 'write').kind, 'staged');
  assert.equal(items.find((item) => item.step === 'promote').sha256, 'fff999');
  assert.equal(items.find((item) => item.step === 'promote').renamed, true);
});

test('验收：judge 过就算过；失败指出步骤；没有校验步骤返回 null', () => {
  assert.deepEqual(workshopAcceptance(receipt.summary), { passed: true, total: 1, failed: [] });
  const failed = { ...receipt.summary, steps: receipt.summary.steps.map((step) => step.id === 'judge' ? { ...step, status: 'failed', error: 'JUDGE_REJECTED:首句没结论' } : step) };
  const out = workshopAcceptance(failed);
  assert.equal(out.passed, false);
  assert.equal(out.failed[0].step, 'judge');
  assert.equal(workshopAcceptance({ steps: [receipt.summary.steps[0]] }), null);
});

test('进度与用量：批量按 progress 显示，用量为 0 就不占地方', () => {
  const mapped = { ...receipt.summary, steps: [{ id: 'm', capability: 'draft', status: 'running', progress: { total: 4, done: 2, succeeded: 2, failed: 0, running: 0 } }] };
  assert.equal(workshopProgress(mapped).total, 4);
  assert.equal(workshopProgress(receipt.summary), null);
  assert.equal(workshopUsage(receipt.summary).total, 200);
  assert.equal(workshopUsage({ usage: { total_tokens: 0 } }), null);
});
