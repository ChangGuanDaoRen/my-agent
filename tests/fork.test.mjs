// 会话分支：复制出完整历史、原会话不动、标题带「分支」、id 不同。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'myagent-fork-'));
process.env.MY_AGENT_HOME = home;
after(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* 已删 */ } });

const store = await import('../server/store.mjs');

test('forkSession：新会话带完整副本，原会话文件与列表都不变', () => {
  const member = store.createMember({ name: '分支测试' });
  const source = store.createSession(member, '原方案');
  const file = store.sessionFile(member.id, source.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ role: 'user', content: '第一句' })}\n${JSON.stringify({ role: 'assistant', content: '答' })}\n`, 'utf8');
  const before = fs.readFileSync(file, 'utf8');

  const forked = store.forkSession(member, source.id);
  assert.notEqual(forked.id, source.id);
  assert.equal(forked.title, '原方案（分支）');
  const copied = fs.readFileSync(store.sessionFile(member.id, forked.id), 'utf8');
  assert.equal(copied, before, '历史要一字不差地复制');
  assert.equal(fs.readFileSync(file, 'utf8'), before, '原文件不能被改');
  const reloaded = store.loadMember(member.id);
  assert.equal(reloaded.sessions.length, 2);
  assert.ok(reloaded.sessions.some((item) => item.id === source.id));
});

test('forkSession：会话不存在时报错，不新建空会话', () => {
  const member = store.createMember({ name: '分支测试2' });
  const before = store.loadMember(member.id).sessions.length;
  assert.throws(() => store.forkSession(member, 's-missing'), /会话不存在/);
  assert.equal(store.loadMember(member.id).sessions.length, before);
});
