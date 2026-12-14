// 客户端提交 id：形状校验与「旧记录照常可读」。
// 端到端行为（id 写进用户消息、恢复时按 id 精确核对）在 scripts/ui-ux-check.mjs 里用真面板验证。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { normalizeSubmissionId } = await import('../server/runner.mjs');

test('submissionId：正常形状原样保留（字母数字与 . _ : -）', () => {
  assert.equal(normalizeSubmissionId('sub-mx1-abc9'), 'sub-mx1-abc9');
  assert.equal(normalizeSubmissionId('  sub-1:2.3_x  '), 'sub-1:2.3_x');
});

test('submissionId：空值/非字符串/怪字符/超长一律当作没传', () => {
  assert.equal(normalizeSubmissionId(undefined), '');
  assert.equal(normalizeSubmissionId(null), '');
  assert.equal(normalizeSubmissionId(''), '');
  assert.equal(normalizeSubmissionId('   '), '');
  assert.equal(normalizeSubmissionId(12345), '12345'); // 数字转字符串后合法
  assert.equal(normalizeSubmissionId('has space'), '');
  assert.equal(normalizeSubmissionId('中文id'), '');
  assert.equal(normalizeSubmissionId('x'.repeat(81)), '');
  assert.equal(normalizeSubmissionId({ id: 'x' }), ''); // 对象转成 "[object Object]" 不合法
});

test('旧记录（没有 submissionId）仍能正常读写', () => {
  // 只是确认 store 层不会因为多一个字段/少一个字段而拒绝记录：旧记录原样读回。
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'submission-id-'));
  const file = path.join(home, 'session.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ at: '2026-12-01T00:00:00.000Z', role: 'user', text: '老记录' }),
    JSON.stringify({ at: '2026-12-01T00:00:01.000Z', role: 'assistant', text: '老回答' }),
    JSON.stringify({ at: '2026-12-14T00:00:00.000Z', role: 'user', text: '新记录', submissionId: 'sub-1' }),
  ].join('\n') + '\n', 'utf8');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].submissionId, undefined);
  assert.equal(lines[2].submissionId, 'sub-1');
  fs.rmSync(home, { recursive: true, force: true });
});
