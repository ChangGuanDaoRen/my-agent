// 第八轮追加：recoverOutbox() 的 accepted 分支只丢弃 outbox 记录，不弹 sendNotice
// （via 'running' 与 'transcript' 都不显示「上一次那条消息其实已经发出去了…」提示栏）；
// 其它分支（not-accepted 放回输入框、unknown 保留提示）不动。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const src = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'member.js'), 'utf8');

function loadRecoverOutbox() {
  const start = src.indexOf('async function recoverOutbox() {');
  const end = src.indexOf('\nconst ATTACH_PREFIX', start);
  assert.ok(start > 0 && end > start, '找不到 recoverOutbox 函数');
  const fnSource = src.slice(start, end).trim();
  const factory = new Function(
    'activeSubmission', 'currentSession', 'outboxList', 'outboxRecoveryMark',
    'resolveSubmission', 'outboxFind', 'outboxDrop', 'restoreSubmission', 'sendNotice', 'takeBackPending',
    `${fnSource}\nreturn { recoverOutbox, getMark: () => outboxRecoveryMark, setMark: (v) => { outboxRecoveryMark = v; } };`,
  );
  return factory;
}

function runRecover({ outcome, via = 'transcript', state = 'pending' }) {
  const dropped = [];
  const restored = [];
  const notices = [];
  const pending = { id: 'sub-1', sessionId: 's-1', state };
  const current = { ...pending };
  const factory = loadRecoverOutbox();
  const api = factory(
    '',                  // activeSubmission
    { id: 's-1' },       // currentSession
    () => [pending],     // outboxList
    '',                  // outboxRecoveryMark
    async () => ({ outcome, via }),
    (id) => (id === pending.id ? current : null),
    (id) => { dropped.push(id); },
    (item, text) => { restored.push({ id: item.id, text }); },
    (text, actions) => { notices.push(text); },
    (id) => { dropped.push(`take-back:${id}`); },
  );
  return api.recoverOutbox().then(() => ({ dropped, restored, notices }));
}

test('recoverOutbox：accepted（transcript）只 outboxDrop，不显示 sendNotice', async () => {
  const out = await runRecover({ outcome: 'accepted', via: 'transcript' });
  assert.deepEqual(out.dropped, ['sub-1']);
  assert.deepEqual(out.notices, [], 'accepted 恢复后不应出现 .send-notice 提示栏');
  assert.deepEqual(out.restored, []);
});

test('recoverOutbox：accepted（running）也只 outboxDrop，不显示 sendNotice', async () => {
  const out = await runRecover({ outcome: 'accepted', via: 'running' });
  assert.deepEqual(out.dropped, ['sub-1']);
  assert.deepEqual(out.notices, [], 'via running 的同一句提示也不显示');
});

test('recoverOutbox：not-accepted 仍放回输入框；unknown 仍提示（其它 sendNotice 保留）', async () => {
  const notAccepted = await runRecover({ outcome: 'not-accepted' });
  assert.equal(notAccepted.restored.length, 1);
  assert.equal(notAccepted.notices.length, 0);

  const unknown = await runRecover({ outcome: 'unknown' });
  assert.equal(unknown.notices.length, 1, '无法确认的提示仍要保留');
  assert.match(unknown.notices[0], /无法确认/);
  assert.deepEqual(unknown.restored, []);
});

test('源码：recoverOutbox 的 accepted 分支里不再出现「其实已经发出去了」提示（sendTurn 的失败提示不受影响）', () => {
  const start = src.indexOf('async function recoverOutbox() {');
  const end = src.indexOf('\nconst ATTACH_PREFIX', start);
  const block = src.slice(start, end);
  assert.doesNotMatch(block, /其实已经发出去了/, 'recoverOutbox 不再弹这句提示');
  assert.doesNotMatch(block, /sendNotice\(verdict\.via/, 'accepted 分支不再调 sendNotice');
  // 仍保留 /stop 无关的其它提示：not-accepted 与 unknown 分支都在
  assert.match(block, /restoreSubmission\(current, '上一次的发送没成功/);
  assert.match(block, /上一次的发送状态无法确认/);
  // sendTurn 失败收尾（POST 流中断）里那段 sendNotice 不属于本次改动
  assert.match(src, /失败分三种：确认已接受 \/ 确认没接受 \/ 无法确认/);
});
