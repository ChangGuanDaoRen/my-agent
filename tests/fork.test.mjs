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
const { loadHistory } = await import('../kernel/session.mjs');
const { deleteLastTurn, loadActiveLine, loadConversation, conversationFile } = await import('../kernel/conversation.mjs');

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

test('forkSession：canonical 历史与会话状态一起复制（sessionId 映射到新 id），分支可读原历史、可删除最近一轮，源文件不动', async () => {
  const member = store.createMember({ name: '分支完整' });
  const source = store.createSession(member, '原会话');
  const dir = store.memberDir(member.id);

  // 界面 transcript
  const transcriptFile = store.sessionFile(member.id, source.id);
  fs.mkdirSync(path.dirname(transcriptFile), { recursive: true });
  const transcriptText = `${JSON.stringify({ role: 'user', text: '第一问', messageId: 'm-1' })}\n${JSON.stringify({ role: 'assistant', text: '第一答', messageId: 'm-2', fromMessageId: 'm-1' })}\n${JSON.stringify({ role: 'user', text: '第二问', messageId: 'm-3' })}\n${JSON.stringify({ role: 'assistant', text: '第二答', messageId: 'm-4', fromMessageId: 'm-3' })}\n`;
  fs.writeFileSync(transcriptFile, transcriptText, 'utf8');

  // canonical 历史（模型实际看到的那份）：kernel/<sid>.jsonl
  const kernelFile = path.join(dir, 'kernel', `${source.id}.jsonl`);
  fs.mkdirSync(path.dirname(kernelFile), { recursive: true });
  const kernelText = [
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第一答' },
    { role: 'user', content: '第二问' },
    { role: 'assistant', content: '第二答' },
  ].map((row) => JSON.stringify(row)).join(String.fromCharCode(10)) + String.fromCharCode(10);
  fs.writeFileSync(kernelFile, kernelText, 'utf8');

  // 会话状态：带着指向旧会话的 sessionId 与行状态
  const convFile = conversationFile(dir, source.id);
  const convState = {
    v: 1,
    sessionId: source.id,
    activeLineId: 'main',
    lines: {
      main: { id: 'main', parentLineId: null, forkMessageId: null, forkIndex: null, title: '', createdAt: null, status: 'active', baseRefs: [], startIndex: 0 },
    },
  };
  fs.writeFileSync(convFile, `${JSON.stringify(convState, null, 2)}\n`, 'utf8');
  const originals = {
    transcript: fs.readFileSync(transcriptFile, 'utf8'),
    kernel: fs.readFileSync(kernelFile, 'utf8'),
    conv: fs.readFileSync(convFile, 'utf8'),
  };

  const forked = store.forkSession(member, source.id);

  // 复制到位
  const forkedKernelFile = path.join(dir, 'kernel', `${forked.id}.jsonl`);
  assert.equal(fs.readFileSync(forkedKernelFile, 'utf8'), originals.kernel, 'canonical 历史要原样复制到新 session id');
  const forkedConv = JSON.parse(fs.readFileSync(conversationFile(dir, forked.id), 'utf8'));
  assert.equal(forkedConv.sessionId, forked.id, '会话状态里的 sessionId 要映射到新会话');
  assert.deepEqual(forkedConv.lines, convState.lines, '行状态/消息引用沿用同一坐标系');
  assert.equal(forkedConv.activeLineId, 'main');

  // 源会话文件一个都不能动
  assert.equal(fs.readFileSync(transcriptFile, 'utf8'), originals.transcript);
  assert.equal(fs.readFileSync(kernelFile, 'utf8'), originals.kernel);
  assert.equal(fs.readFileSync(convFile, 'utf8'), originals.conv);

  // 分支里继续对话：模型读到的 canonical 历史是完整的原历史
  assert.deepEqual(loadHistory(dir, forked.id).map((item) => item.content), ['第一问', '第一答', '第二问', '第二答']);
  assert.equal(loadConversation(dir, forked.id).sessionId, forked.id);

  // 分支里删除最近一轮可用（修复前缺 canonical 历史 → NO_TURN_TO_DELETE）
  const removed = await deleteLastTurn({ memberDir: dir, sessionId: forked.id });
  assert.equal(removed.removedUserMessageId, 'm-3');
  assert.equal(removed.removedText, '第二问');
  assert.deepEqual(loadActiveLine(dir, forked.id).messages.map((item) => item.content), ['第一问', '第一答']);
  // 删除只影响分支的行状态；原文（append-only）与源会话仍不动
  assert.equal(fs.readFileSync(forkedKernelFile, 'utf8'), originals.kernel, '删除最近一轮不改写原文');
  assert.equal(fs.readFileSync(kernelFile, 'utf8'), originals.kernel, '源会话 canonical 历史不受影响');
  assert.equal(loadActiveLine(dir, source.id).messages.length, 4, '源会话的活动历史不受影响');
});
