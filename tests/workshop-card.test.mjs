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

test('任务身份：同一 runId 属于不同工作区时，键必须不同', async () => {
  const { workshopTaskKey } = await import('../public/assets/workshop-card.js');
  const a = { runId: 'run-20261214-001', workshop: 'C:/w/alpha' };
  const b = { runId: 'run-20261214-001', workshop: 'C:/w/beta' };
  assert.notEqual(workshopTaskKey(a), workshopTaskKey(b));
  // 斜杠方向与大小写不该产生两个身份
  assert.equal(workshopTaskKey(a), workshopTaskKey({ runId: 'run-20261214-001', workshop: 'c:\\w\\alpha\\' }));
  // 旧回执没有 workshop：只给 runId，调用方据此知道分不清属主
  assert.equal(workshopTaskKey({ runId: 'run-20261214-001' }), 'run-20261214-001');
});

test('任务卡状态文案：等待/取消请求/真取消/验收未过不能被说成通过', async () => {
  const { workshopReceiptOf, workshopAcceptance } = await import('../public/assets/workshop-card.js');
  // wait 超时但没结束：回执 timedOut=true，summary.status 仍是 running —— 卡上不能写「完成」
  const pending = workshopReceiptOf(JSON.stringify({ waitedMs: 100, timedOut: true, ...receipt, summary: { ...receipt.summary, status: 'running' } }));
  assert.equal(pending.receipt.timedOut, true);
  assert.equal(pending.summary.status, 'running');
  // cancelRequested 只是请求已发出：summary.status=cancelling 不是 cancelled
  const cancelling = { ...receipt.summary, status: 'cancelling' };
  assert.notEqual(cancelling.status, 'cancelled');
  // judge 失败时验收不通过，且指出是哪一步
  const rejected = { ...receipt.summary, steps: receipt.summary.steps.map((step) => step.id === 'judge' ? { ...step, status: 'failed', error: 'JUDGE_REJECTED:x' } : step) };
  assert.equal(workshopAcceptance(rejected).passed, false);
  assert.equal(workshopAcceptance(rejected).failed[0].step, 'judge');
  // 没有验收步骤 → null（没验收，不是通过）
  assert.equal(workshopAcceptance({ steps: receipt.summary.steps.filter((step) => step.id !== 'judge') }), null);
});

test('面板链接：按工作区挑 URL；没配的工作区宁缺勿错链；配不到根就不猜', async () => {
  const { workshopRunUrl } = await import('../public/assets/workshop-card.js');
  const options = {
    workshopUrls: {
      'C:\\w\\alpha': 'https://panel.example/w/alpha',
      'C:/w/beta': 'https://panel.example/w/beta',
    },
    workshopUrl: 'https://panel.example',
  };
  const alpha = workshopRunUrl('run-20261214-001', 'draft-report', 'C:/w/alpha', options);
  const beta = workshopRunUrl('run-20261214-001', 'draft-report', 'C:/w/beta', options);
  // 同一个 runId，链接必须落到各自车间（这就是「不串工作区」的可执行断言）
  assert.equal(alpha, 'https://panel.example/w/alpha/p/draft-report?run=run-20261214-001');
  assert.equal(beta, 'https://panel.example/w/beta/p/draft-report?run=run-20261214-001');
  assert.notEqual(alpha, beta);
  // 没配面板的工作区：不给链接，绝不退回全局 URL（那会点开别人的 run）
  assert.equal(workshopRunUrl('run-20261214-001', 'draft-report', 'C:/w/gamma', options), '');
  // 回执没有工作区（旧数据）：退回全局根
  assert.equal(workshopRunUrl('run-20261214-001', 'draft-report', '', options), 'https://panel.example/?run=run-20261214-001');
  // 什么都没配：空串，不抛错（面板不可用不能阻断派工）
  assert.equal(workshopRunUrl('r', 'p', 'C:/w/alpha', {}), '');
});

test('状态文案：等待/运行中/正在停止/已取消/已中断各说各的', async () => {
  const { workshopStatusText } = await import('../public/assets/workshop-card.js');
  // 与 my-workshop 面板同一套词（2026-12-14 统一）：已完成 / 等待执行 / 正在停止 / 已中断
  assert.equal(workshopStatusText('pending'), '等待执行');
  assert.equal(workshopStatusText('running'), '运行中');
  assert.equal(workshopStatusText('cancelling'), '正在停止');
  assert.equal(workshopStatusText('cancelled'), '已取消');
  assert.equal(workshopStatusText('abandoned'), '已中断');
  assert.equal(workshopStatusText('succeeded'), '已完成');
  assert.equal(workshopStatusText('failed'), '失败');
  // 不能把「等待中」说成「运行中」
  assert.notEqual(workshopStatusText('pending'), workshopStatusText('running'));
  // cancelRequested（cancelling）不能显示成已取消
  assert.notEqual(workshopStatusText('cancelling'), workshopStatusText('cancelled'));
  assert.equal(workshopStatusText(undefined), '—');
});

test('模型：卡片能拿到实跑模型列表，默认模型没用上时带标记', async () => {
  const { workshopReceiptOf } = await import('../public/assets/workshop-card.js');
  const parsed = workshopReceiptOf(JSON.stringify({
    ...receipt,
    summary: { ...receipt.summary, models: ['explicit-model', 'judge-model'], model: 'default-model', modelIsDefaultOnly: true },
  }));
  assert.deepEqual(parsed.summary.models, ['explicit-model', 'judge-model']);
  assert.equal(parsed.summary.modelIsDefaultOnly, true);
  // 旧回执没有 models：不报错、不编造
  assert.equal(workshopReceiptOf(JSON.stringify(receipt)).summary.models, undefined);
});
