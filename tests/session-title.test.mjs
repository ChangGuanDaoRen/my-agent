// 会话自动命名：有效交互判定、标题归一、配置、锁定、失败、并发、删除、API 与 runner 接线。
// 全部离线：假模型端点 + 临时 MY_AGENT_HOME，不触真实数据与密钥。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dirs = [];
let home;
let store;
let titles;
let api;
let runner;
let modelServer;
let modelBase;
let base;
let server;
let titleReply = '上下文压缩流程梳理';
let titleMode = 'ok';
let titleDelayMs = 0;
let titleRequests = 0;
let mainRequests = 0;

function sse(res, text, usage = { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

// 模拟思考型模型在未关闭思考时把 maxTokens 全烧在 reasoning_content：正文为空 → 标题 TITLE_EMPTY。
function sseReasoningOnly(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '先推理一下……' } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 100, completion_tokens: 64, total_tokens: 164 } })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function isTitleRequest(body) {
  try {
    const parsed = JSON.parse(body);
    const system = parsed.messages?.find((m) => m.role === 'system');
    return String(system?.content ?? '').includes('生成会话标题');
  } catch {
    return false;
  }
}

before(async () => {
  home = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-title-'));
  dirs.push(home);
  process.env.MY_AGENT_HOME = home;
  delete process.env.MY_AGENT_AUTO_TITLE;
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  modelServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (isTitleRequest(body)) {
        titleRequests += 1;
        let parsed = null;
        try { parsed = JSON.parse(body); } catch { parsed = null; }
        const thinkingDisabled = parsed?.thinking?.type === 'disabled';
        setTimeout(() => {
          if (titleMode === 'fail') {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end('{"error":"boom"}');
            return;
          }
          if (titleMode === 'reasoning-only' && !thinkingDisabled) {
            sseReasoningOnly(res);
            return;
          }
          sse(res, titleReply);
        }, titleDelayMs);
        return;
      }
      mainRequests += 1;
      sse(res, '这是回答正文。', { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 });
    });
  });
  await new Promise((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
  modelBase = `http://127.0.0.1:${modelServer.address().port}/v1`;
  await fsp.writeFile(path.join(home, 'models.json'), JSON.stringify({
    default: { provider: 'tp', model: 'tm' },
    providers: {
      tp: { baseURL: modelBase, apiKey: 'test-key', models: [{ id: 'tm', contextWindow: 32000, maxTokens: 1000 }] },
      // DeepSeek 类（baseURL/模型 id 命中 deepseek）：未设思考档位时默认会思考，标题请求必须显式关闭。
      'ds-p': { baseURL: modelBase, apiKey: 'test-key', models: [{ id: 'deepseek-test-x', contextWindow: 32000, maxTokens: 1000, reasoning: true }] },
    },
  }), 'utf8');
  store = await import('../server/store.mjs');
  titles = await import('../server/session-title.mjs');
  api = await import('../server/api.mjs');
  runner = await import('../server/runner.mjs');
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await api.handleApi(req, res, url);
    if (!handled) { res.writeHead(404); res.end('{}'); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  for (const [, host] of runner?._testState?.hosts ?? []) { try { host.child?.kill(); } catch {} }
  runner?._testState?.hosts?.clear();
  await new Promise((resolve) => { server?.closeAllConnections?.(); server ? server.close(resolve) : resolve(); });
  await new Promise((resolve) => { modelServer?.closeAllConnections?.(); modelServer ? modelServer.close(resolve) : resolve(); });
  for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function request(method, pathname, body) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { status: response.status, data };
}

function makeSession(title = '') {
  const member = store.createMember({ name: '命名测试委员' });
  const session = store.createSession(member, title);
  return { member, session };
}

test('isEffectiveTurn：空输入/纯问候/纯标点不算，有内容或附件算', () => {
  assert.equal(titles.isEffectiveTurn(''), false);
  assert.equal(titles.isEffectiveTurn('   '), false);
  assert.equal(titles.isEffectiveTurn('你好'), false);
  assert.equal(titles.isEffectiveTurn('你好！'), false);
  assert.equal(titles.isEffectiveTurn('谢谢'), false);
  assert.equal(titles.isEffectiveTurn('hello'), false);
  assert.equal(titles.isEffectiveTurn('哈哈哈'), false);
  assert.equal(titles.isEffectiveTurn('？？？'), false);
  assert.equal(titles.isEffectiveTurn('帮我梳理 my-agent 的上下文压缩流程'), true);
  assert.equal(titles.isEffectiveTurn('', [{ name: 'report.pdf', url: '/uploads/x.pdf' }]), true);
  assert.equal(titles.isEffectiveTurn('你好', [{ name: '截图.png', url: '/uploads/x.png' }]), true, '带附件算实质内容');
});

test('normalizeGeneratedTitle：去引号/前缀/尾标点，限长，拒绝默认标题', () => {
  assert.equal(titles.normalizeGeneratedTitle('「上下文压缩流程梳理」'), '上下文压缩流程梳理');
  assert.equal(titles.normalizeGeneratedTitle('标题：修复登录超时。'), '修复登录超时');
  assert.equal(titles.normalizeGeneratedTitle('Title: Fix login timeout'), 'Fix login timeout');
  assert.equal(titles.normalizeGeneratedTitle('新会话'), '');
  assert.equal(titles.normalizeGeneratedTitle('   '), '');
  const long = titles.normalizeGeneratedTitle('这是一个非常非常非常非常非常非常非常非常长的标题用来测试截断行为', { maxChars: 10 });
  assert.ok(long.length <= 10, `截断后应不超过 10 字，实际 ${long.length}`);
});

test('sessionTitleMeta：旧记录无字段时按标题推断（不误覆盖旧标题）', () => {
  const legacy = titles.sessionTitleMeta({ title: '旧会话标题' });
  assert.equal(legacy.titleSource, 'legacy');
  assert.equal(legacy.titleLocked, false);
  assert.equal(titles.shouldAutoTitle({ title: '旧会话标题' }), false, '旧会话已有标题，不自动覆盖');
  const fresh = titles.sessionTitleMeta({ title: '新会话' });
  assert.equal(fresh.titleSource, 'default');
  assert.equal(titles.shouldAutoTitle({ title: '新会话' }), true);
  const manual = titles.sessionTitleMeta({ title: '我的标题', titleSource: 'manual' });
  assert.equal(manual.titleLocked, true);
  assert.equal(titles.shouldAutoTitle({ title: '我的标题', titleSource: 'manual' }), false);
});

test('resolveTitleConfig：models.json 的 title 区与 roles.title、环境变量开关', () => {
  const fromCatalog = titles.resolveTitleConfig({
    catalog: { title: { provider: 'p', model: 'm', maxChars: 16, maxAttempts: 1 }, roles: {} },
    env: {},
  });
  assert.equal(fromCatalog.enabled, true);
  assert.equal(fromCatalog.provider, 'p');
  assert.equal(fromCatalog.model, 'm');
  assert.equal(fromCatalog.maxChars, 16);
  assert.equal(fromCatalog.maxAttempts, 1);
  const fromRole = titles.resolveTitleConfig({ catalog: { roles: { title: { provider: 'r', model: 'rm' } } }, env: {} });
  assert.equal(fromRole.provider, 'r');
  assert.equal(fromRole.model, 'rm');
  const off = titles.resolveTitleConfig({ catalog: { title: { enabled: false } }, env: {} });
  assert.equal(off.enabled, false);
  const envOff = titles.resolveTitleConfig({ catalog: {}, env: { MY_AGENT_AUTO_TITLE: 'off' } });
  assert.equal(envOff.enabled, false);
  const envOn = titles.resolveTitleConfig({ catalog: { title: { enabled: false } }, env: { MY_AGENT_AUTO_TITLE: 'on' } });
  assert.equal(envOn.enabled, true);
});

test('createSession：无标题默认待命名；给了标题视为手动并锁定', () => {
  const { session: fresh } = makeSession('');
  assert.equal(fresh.title, '新会话');
  assert.equal(fresh.titleSource, 'default');
  assert.equal(fresh.titleLocked, false);
  const { session: named } = makeSession('我起的标题');
  assert.equal(named.titleSource, 'manual');
  assert.equal(named.titleLocked, true);
});

test('applyProvisionalTitle：首轮落规则占位；问候只标 skipped；锁定会话不动', () => {
  const { member, session } = makeSession('');
  assert.equal(titles.applyProvisionalTitle(session, '请帮我梳理上下文压缩流程'), true);
  assert.equal(session.titleSource, 'rule');
  assert.equal(session.titleStatus, 'pending');
  assert.ok(session.title.length > 0 && session.title !== '新会话');

  const { session: greet } = makeSession('');
  titles.applyProvisionalTitle(greet, '你好');
  assert.equal(greet.titleStatus, 'skipped');

  const { session: locked } = makeSession('用户标题');
  assert.equal(titles.applyProvisionalTitle(locked, '别动我的标题'), false);
  assert.equal(locked.title, '用户标题');
  assert.equal(locked.titleLocked, true);
  assert.equal(member.sessions.length, 1);
});

test('maybeAutoTitle：成功写入 auto 标题、元数据、用量与模型；失败保留规则标题并可重试到上限', async () => {
  const { member, session } = makeSession('');
  titles.applyProvisionalTitle(session, '帮我梳理 my-agent 的上下文压缩流程');
  store.saveMember(member);
  titleRequests = 0;
  titleMode = 'ok';
  titleReply = '上下文压缩流程梳理';
  const result = await titles.maybeAutoTitle({ member, sessionId: session.id, userText: '帮我梳理 my-agent 的上下文压缩流程', answer: '这是回答正文。' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.title, '上下文压缩流程梳理');
  assert.equal(titleRequests, 1);
  const saved = store.loadMember(member.id).sessions.find((item) => item.id === session.id);
  assert.equal(saved.title, '上下文压缩流程梳理');
  assert.equal(saved.titleSource, 'auto');
  assert.equal(saved.titleStatus, 'generated');
  assert.equal(saved.titleLocked, false);
  assert.ok(saved.titleGeneratedAt);
  assert.equal(saved.titleModel, 'tm');
  assert.equal(saved.titleUsage.total_tokens, 12);
  assert.ok(Number.isFinite(saved.titleDurationMs));
  // 再跑一次不会重复生成
  const again = await titles.maybeAutoTitle({ member, sessionId: session.id, userText: '继续问问题', answer: '继续回答' });
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'already_generated');
  assert.equal(titleRequests, 1);

  // 失败路径：保留规则标题，记 failed 与 attempts
  const second = makeSession('');
  titles.applyProvisionalTitle(second.session, '第二条会话的实质问题是什么');
  store.saveMember(second.member);
  titleMode = 'fail';
  titleReply = '不相关';
  const failed = await titles.maybeAutoTitle({ member: second.member, sessionId: second.session.id, userText: '第二条会话的实质问题是什么', answer: '回答' });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'failed');
  let savedSecond = store.loadMember(second.member.id).sessions.find((item) => item.id === second.session.id);
  assert.equal(savedSecond.titleSource, 'rule', '失败不改标题来源');
  assert.notEqual(savedSecond.title, '新会话');
  assert.equal(savedSecond.titleStatus, 'failed');
  assert.equal(savedSecond.titleAttempts, 1);
  assert.match(savedSecond.titleError, /TITLE_REQUEST_FAILED/);
  // 第二次尝试（maxAttempts 默认 2）允许；第三次被拒
  titleMode = 'ok';
  titleReply = '第二条会话的标题';
  const retry = await titles.maybeAutoTitle({ member: second.member, sessionId: second.session.id, userText: '第二条会话的实质问题是什么', answer: '回答' });
  assert.equal(retry.ok, true);
  savedSecond = store.loadMember(second.member.id).sessions.find((item) => item.id === second.session.id);
  assert.equal(savedSecond.title, '第二条会话的标题');
  assert.equal(savedSecond.titleAttempts, 2);
});

test('maybeAutoTitle：问候不生成；手动锁定不覆盖；会话删除后不写回；并发只跑一次', async () => {
  const greet = makeSession('');
  titles.applyProvisionalTitle(greet.session, '你好');
  store.saveMember(greet.member);
  const g = await titles.maybeAutoTitle({ member: greet.member, sessionId: greet.session.id, userText: '你好', answer: '你好' });
  assert.equal(g.ok, false);
  assert.equal(g.reason, 'not_effective');

  const locked = makeSession('');
  titles.applyProvisionalTitle(locked.session, '一个有实质内容的问题');
  locked.session.title = '用户改过的标题';
  locked.session.titleSource = 'manual';
  locked.session.titleLocked = true;
  store.saveMember(locked.member);
  const l = await titles.maybeAutoTitle({ member: locked.member, sessionId: locked.session.id, userText: '一个有实质内容的问题', answer: '回答' });
  assert.equal(l.ok, false);
  assert.equal(l.reason, 'locked');
  assert.equal(store.loadMember(locked.member.id).sessions.find((s) => s.id === locked.session.id).title, '用户改过的标题');

  const gone = makeSession('');
  titles.applyProvisionalTitle(gone.session, '这条会话马上会被删掉');
  store.saveMember(gone.member);
  const fresh = store.loadMember(gone.member.id);
  fresh.sessions = fresh.sessions.filter((s) => s.id !== gone.session.id);
  store.saveMember(fresh);
  const d = await titles.maybeAutoTitle({ member: gone.member, sessionId: gone.session.id, userText: '这条会话马上会被删掉', answer: '回答' });
  assert.equal(d.ok, false);
  assert.equal(d.reason, 'session_missing');

  const conc = makeSession('');
  titles.applyProvisionalTitle(conc.session, '并发测试的实质问题');
  store.saveMember(conc.member);
  titleDelayMs = 120;
  titleRequests = 0;
  titleMode = 'ok';
  titleReply = '并发标题';
  try {
    const [a, b] = await Promise.all([
      titles.maybeAutoTitle({ member: conc.member, sessionId: conc.session.id, userText: '并发测试的实质问题', answer: '回答' }),
      titles.maybeAutoTitle({ member: conc.member, sessionId: conc.session.id, userText: '并发测试的实质问题', answer: '回答' }),
    ]);
    assert.equal([a, b].filter((item) => item.ok).length, 1, '并发只应成功一次');
    assert.equal([a, b].filter((item) => item.reason === 'inflight').length, 1, '另一个应是 inflight');
    assert.equal(titleRequests, 1);
  } finally {
    titleDelayMs = 0;
  }
});

test('resolveTitleLlm：DeepSeek 类未设思考档位也强制关闭思考，标题不因推理耗尽而 TITLE_EMPTY', async () => {
  const member = { id: 'm-ds', model: { provider: 'ds-p', model: 'deepseek-test-x' } };
  const cfg = titles.resolveTitleConfig({ catalog: { title: {} }, env: {} });
  const llm = titles.resolveTitleLlm(member, cfg);
  assert.equal(llm.thinkingType, 'disabled', 'DeepSeek 类标题请求必须显式 thinking.type=disabled');
  titleMode = 'reasoning-only';
  titleReply = '收到指令确认';
  titleDelayMs = 0;
  try {
    // 不关闭思考时（模拟修复前 llm.thinkingType=undefined）正文为空。
    const bad = await titles.generateTitleWithModel({ llm: { ...llm, thinkingType: undefined }, userText: '只回复两个字：收到', answer: '收到', maxChars: 24, timeoutMs: 5000 });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'TITLE_EMPTY');
    // 修复后的 llm 会发送 thinking:{type:'disabled'}，标题正常返回。
    const good = await titles.generateTitleWithModel({ llm, userText: '只回复两个字：收到', answer: '收到', maxChars: 24, timeoutMs: 5000 });
    assert.equal(good.ok, true, JSON.stringify(good));
    assert.equal(good.title, '收到指令确认');
  } finally {
    titleMode = 'ok';
  }
});

test('P0-3 标题出口校验：空字符串/纯空白判失败，正常标题通过', () => {
  for (const raw of ['', '   ', '\n\t  ']) {
    const out = titles.validateTitleText(raw);
    assert.equal(out.ok, false, `空/空白应失败：${JSON.stringify(raw)}`);
    assert.equal(out.error, 'TITLE_EMPTY');
  }
  const good = titles.validateTitleText('  正常标题  ');
  assert.equal(good.ok, true);
  assert.equal(good.title, '正常标题');
});

test('P0-3 regenerateTitle：底层误报 ok:true 但标题为空/空白时仍判失败，且不改原标题', async () => {
  const { member, session } = makeSession('原标题不能被改');
  const args = {
    member, sessionId: session.id, userText: '请分析上下文', answer: '回答',
    config: { enabled: true, provider: '', model: '', maxChars: 24, maxOutputTokens: 64, timeoutMs: 1000 },
    llm: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-key', model: 'tm', maxTokens: 64 },
  };
  for (const title of ['', '   ', '\n\t']) {
    const failed = await titles.regenerateTitle({ ...args, generate: async () => ({ ok: true, title, usage: {} }) });
    assert.equal(failed.ok, false, `空标题不得当成功：${JSON.stringify(title)}`);
    assert.equal(failed.reason, 'failed');
    assert.equal(failed.error, 'TITLE_EMPTY');
    const saved = store.loadMember(member.id).sessions.find((item) => item.id === session.id);
    assert.equal(saved.title, '原标题不能被改', '失败不得覆盖原标题');
    assert.equal(saved.titleSource, 'manual');
  }
  const normal = await titles.regenerateTitle({ ...args, generate: async () => ({ ok: true, title: '  正常标题  ', usage: {} }) });
  assert.equal(normal.ok, true);
  assert.equal(normal.title, '正常标题');
  assert.equal(store.loadMember(member.id).sessions.find((item) => item.id === session.id).title, '正常标题');
});

test('P0-3 API 重新生成标题：空/纯空白返回失败且保留原标题，正常标题才写回', async () => {
  const { member, session } = makeSession('原标题 API');
  store.appendTranscript(member.id, session.id, { role: 'user', text: '请分析上下文压缩的恢复流程' });
  store.appendTranscript(member.id, session.id, { role: 'assistant', text: '恢复流程是 restoreBlock。' });
  titleMode = 'ok';
  for (const reply of ['', '   ', '\n\t  ']) {
    titleReply = reply;
    const res = await request('POST', `/api/members/${member.id}/sessions/${session.id}/title/regenerate`, {});
    assert.equal(res.status, 400, `空/空白标题应返回失败：${JSON.stringify(reply)} ${JSON.stringify(res.data)}`);
    assert.equal(res.data.code, 'TITLE_GENERATE_FAILED');
    assert.match(res.data.error, /标题生成失败：TITLE_EMPTY/);
    const saved = store.loadMember(member.id).sessions.find((item) => item.id === session.id);
    assert.equal(saved.title, '原标题 API', '失败不能把会话标题改成空');
    assert.equal(saved.titleSource, 'manual');
  }
  titleReply = '正常新标题';
  const okRes = await request('POST', `/api/members/${member.id}/sessions/${session.id}/title/regenerate`, {});
  assert.equal(okRes.status, 200, JSON.stringify(okRes.data));
  assert.equal(okRes.data.ok, true);
  assert.equal(okRes.data.title, '正常新标题');
  assert.equal(okRes.data.session.title, '正常新标题');
  assert.equal(store.loadMember(member.id).sessions.find((item) => item.id === session.id).title, '正常新标题');
});

test('API：PATCH 标题后锁定；重新生成标题解除锁定；无内容时明确报错', async () => {
  const { member, session } = makeSession('');
  titles.applyProvisionalTitle(session, 'API 测试的实质问题');
  store.saveMember(member);
  const patched = await request('PATCH', `/api/members/${member.id}/sessions/${session.id}`, { title: '我手动改的标题' });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.session.title, '我手动改的标题');
  assert.equal(patched.data.session.titleSource, 'manual');
  assert.equal(patched.data.session.titleLocked, true);
  assert.equal(patched.data.session.titleStatus, 'locked');
  // 锁定后自动命名不覆盖
  const auto = await titles.maybeAutoTitle({ member, sessionId: session.id, userText: 'API 测试的实质问题', answer: '回答' });
  assert.equal(auto.reason, 'locked');

  // 会话没有 transcript 内容时，重新生成明确报错
  const emptyRegen = await request('POST', `/api/members/${member.id}/sessions/${session.id}/title/regenerate`, {});
  assert.equal(emptyRegen.status, 400);
  assert.match(emptyRegen.data.error, /还没有内容/);

  // 写入一条 transcript 后重新生成：解除锁定并写回 auto 标题
  store.appendTranscript(member.id, session.id, { role: 'user', text: '请分析上下文压缩的恢复流程' });
  store.appendTranscript(member.id, session.id, { role: 'assistant', text: '恢复流程是 restoreBlock，只改折叠状态不改原文。' });
  titleMode = 'ok';
  titleReply = '上下文压缩恢复流程';
  const regen = await request('POST', `/api/members/${member.id}/sessions/${session.id}/title/regenerate`, {});
  assert.equal(regen.status, 200, JSON.stringify(regen.data));
  assert.equal(regen.data.title, '上下文压缩恢复流程');
  assert.equal(regen.data.session.title, '上下文压缩恢复流程');
  assert.equal(regen.data.session.titleSource, 'auto');
  assert.equal(regen.data.session.titleLocked, false);
});

test('runner 接线：一轮成功后异步生成标题，不阻塞回答', async () => {
  const { member, session } = makeSession('');
  titleMode = 'ok';
  titleReply = '真实接线标题';
  titleDelayMs = 50;
  const before = titleRequests;
  try {
    const events = [];
    const result = await runner.streamTurn(member, session, '请帮我确认 runner 的标题接线是否正确', (event) => events.push(event), {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(titleRequests, before, '回答返回时命名请求可能还没完成（异步）');
    // 等异步命名落盘
    let saved = null;
    for (let i = 0; i < 80; i += 1) {
      saved = store.loadMember(member.id).sessions.find((item) => item.id === session.id);
      if (saved?.titleSource === 'auto') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(saved?.titleSource, 'auto', JSON.stringify(saved));
    assert.equal(saved.title, '真实接线标题');
    assert.equal(saved.titleStatus, 'generated');
  } finally {
    titleDelayMs = 0;
  }
});
