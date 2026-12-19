// P1-4：被旧进程写成空/空白/字面量「空」的标题，读侧按无标题处理（不迁移、不改写 member.json）。
// 自愈方案选 (b)：读时用首条用户消息纯本地生成兜底标题（不调模型、不写盘）；下次重新生成标题成功可持久覆盖。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dirs = [];
let store;
let api;
let member;
let polluted; // 既有污染：旧进程写成字面量「空」，titleSource=auto
let whitespace; // 空白标题，titleSource=rule
let empty; // 空串标题，无内容
let normal; // 正常标题
let server;
let base;

after(async () => {
  await new Promise((resolve) => { server?.closeAllConnections?.(); server ? server.close(resolve) : resolve(); });
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});

before(async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-title-pollution-'));
  dirs.push(home);
  process.env.MY_AGENT_HOME = home;
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  await fsp.writeFile(path.join(home, 'models.json'), JSON.stringify({
    default: { provider: 'p', model: 'm' },
    providers: { p: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'k', models: [{ id: 'm', contextWindow: 20000, maxTokens: 1000 }] } },
  }), 'utf8');
  store = await import('../server/store.mjs');
  api = await import('../server/api.mjs');
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await api.handleApi(req, res, url);
    if (!handled) { res.writeHead(404); res.end('{}'); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  member = store.createMember({ name: '标题污染委员' });
  const seed = (title, source, status) => {
    const session = store.createSession(member, '');
    session.title = title;
    session.titleSource = source;
    session.titleStatus = status;
    if (source === 'auto') session.titleGeneratedAt = new Date().toISOString();
    store.saveMember(member);
    return session;
  };
  polluted = seed('空', 'auto', 'generated');
  store.appendTranscript(member.id, polluted.id, { role: 'user', text: '请分析上下文压缩流程' });
  store.appendTranscript(member.id, polluted.id, { role: 'assistant', text: '好的，先看活动投影。' });

  whitespace = seed('   \t ', 'rule', 'pending');
  store.appendTranscript(member.id, whitespace.id, { role: 'user', text: '把这段代码重构一下' });
  store.appendTranscript(member.id, whitespace.id, { role: 'assistant', text: '可以。' });

  empty = seed('', 'auto', 'generated');
  normal = seed('正常标题', 'manual', 'locked');
});

test('P1-4 读侧判定：空串/纯空白/自动生成的「空」是无标题，正常标题不受影响', () => {
  assert.equal(store.isPlaceholderSessionTitle({ title: '' }), true);
  assert.equal(store.isPlaceholderSessionTitle({ title: '   \t ' }), true);
  assert.equal(store.isPlaceholderSessionTitle({ title: '空', titleSource: 'auto', titleStatus: 'generated' }), true);
  assert.equal(store.isPlaceholderSessionTitle({ title: '空', titleSource: 'rule', titleStatus: 'pending' }), true);
  assert.equal(store.isPlaceholderSessionTitle({ title: '正常标题' }), false);
  // 用户手动起的名字「空」不按污染处理（避免误伤手动标题）。
  assert.equal(store.isPlaceholderSessionTitle({ title: '空', titleSource: 'manual', titleLocked: true }), false);
});

test('P1-4 memberShell 读侧：既有空/空白标题按首条用户消息给兜底标题，正常标题不动，且不改写原始 member.json', () => {
  const view = store.memberShell(member);
  const byId = new Map(view.sessions.map((s) => [s.id, s]));
  const pollutedView = byId.get(polluted.id);
  const wsView = byId.get(whitespace.id);
  const emptyView = byId.get(empty.id);
  const normalView = byId.get(normal.id);

  assert.notEqual(pollutedView.title, '空', '既有污染标题不得再显示为「空」');
  assert.equal(pollutedView.title, store.suggestTitle('请分析上下文压缩流程'));
  assert.equal(pollutedView.titlePlaceholder, true);
  assert.notEqual(wsView.title, '   \t ');
  assert.equal(wsView.title, store.suggestTitle('把这段代码重构一下'));
  assert.equal(wsView.titlePlaceholder, true);
  assert.equal(emptyView.title, '新会话', '无首条消息时按默认占位');
  assert.equal(emptyView.titlePlaceholder, true);
  assert.equal(normalView.title, '正常标题');
  assert.equal(normalView.titlePlaceholder, undefined, '正常标题不加占位标记');

  // 不迁移、不改写历史 member.json：磁盘原始值仍然保留旧数据（只在读侧兜底）。
  const raw = store.loadMember(member.id).sessions;
  assert.equal(raw.find((s) => s.id === polluted.id).title, '空');
  assert.equal(raw.find((s) => s.id === whitespace.id).title, '   \t ');
  assert.equal(raw.find((s) => s.id === empty.id).title, '');
  assert.equal(raw.find((s) => s.id === normal.id).title, '正常标题');
});

test('P1-4 API 读侧：打开会话/全量会话/导出/搜索都不会把污染标题当有效标题', async () => {
  const shellRes = await fetch(`${base}/api/members/${member.id}?shell=1`);
  assert.equal(shellRes.status, 200);
  const shell = await shellRes.json();
  const one = shell.sessions.find((s) => s.id === polluted.id);
  assert.equal(one.title, store.suggestTitle('请分析上下文压缩流程'));
  assert.notEqual(one.title, '空');

  const all = await (await fetch(`${base}/api/sessions`)).json();
  const allOne = all.sessions.find((s) => s.id === polluted.id);
  assert.notEqual(allOne.title, '空');

  const single = await (await fetch(`${base}/api/members/${member.id}/sessions/${polluted.id}`)).json();
  assert.notEqual(single.session.title, '空');
  assert.equal(single.session.title, store.suggestTitle('请分析上下文压缩流程'));

  const md = store.exportSessionMarkdown(member.id, polluted.id);
  assert.ok(md.startsWith(`# ${store.suggestTitle('请分析上下文压缩流程')}`), '导出 Markdown 不得用「空」做标题');
  assert.equal(md.includes('# 空'), false);

  // 搜索词「空」不能靠污染标题命中任何会话（首条消息正文里也没有「空」字）。
  const emptyHits = store.searchSessions('空');
  assert.equal(emptyHits.some((hit) => hit.sessionId === polluted.id), false, '污染标题不得作为有效标题参与搜索');
  const normalHits = store.searchSessions('正常标题');
  assert.equal(normalHits.some((hit) => hit.sessionId === normal.id && hit.title === '正常标题'), true);
});

test('P1-4 分支名与标题元数据读侧：不会派生「空（分支）」，读侧 meta 按默认占位', () => {
  const forked = store.forkSession(member, polluted.id);
  assert.notEqual(forked.title, '空（分支）');
  assert.equal(forked.title, `${store.suggestTitle('请分析上下文压缩流程')}（分支）`);
  // 原始污染会话仍未被改写。
  assert.equal(store.loadMember(member.id).sessions.find((s) => s.id === polluted.id).title, '空');
});

test('P1-4 sessionTitleMeta：污染标题按默认占位读，不被当成有效标题', async () => {
  const titles = await import('../server/session-title.mjs');
  const meta = titles.sessionTitleMeta({ title: '空', titleSource: 'auto', titleStatus: 'generated' });
  assert.equal(meta.title, '新会话');
  const metaEmpty = titles.sessionTitleMeta({ title: '   ', titleSource: 'rule', titleStatus: 'pending' });
  assert.equal(metaEmpty.title, '新会话');
  const ok = titles.sessionTitleMeta({ title: '正常标题', titleSource: 'manual', titleLocked: true });
  assert.equal(ok.title, '正常标题');
});
