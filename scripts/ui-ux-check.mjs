#!/usr/bin/env node
// 交互体验回归（my-agent）：发送失败/断流的草稿恢复、键盘可达、回答与过程的层级、
// 用量与上下文管理、空正文修复、窄屏可用性。
// 全部用真面板 + 共享 Chrome（agent-browser 的 CDP 9235，同一 profile）；模型用本地假端点，不碰真实网络与用户数据。
// 测试数据放独立临时 MY_AGENT_HOME；只创建/关闭自己的测试标签页；连不上共享 Chrome 时报告「浏览器验收未完成」并以退出码 2 结束。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort, connectBrowser, openPage } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
// 隔离测试数据：MY_AGENT_HOME 指向临时目录（store.mjs 尊重 MY_AGENT_HOME），绝不改写仓库根 models.json / 用户真实委员。
const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'my-agent-ux-'));
process.env.MY_AGENT_HOME = home;
const REPO_ROOT = home;
const modelsFile = path.join(home, 'models.json');

let failed = 0;
const check = (ok, label, detail = '') => {
  console.log(`${ok ? '通过' : '失败'}  ${label}${detail ? `：${detail}` : ''}`);
  if (!ok) failed += 1;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------------- 假模型：OpenAI 兼容流式 ---------------- */
const model = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let body = null;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  const hasToolResult = msgs.some((m) => m.role === 'tool');
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
  const lastUserText = typeof lastUser?.content === 'string' ? lastUser.content : '';
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
  // 流式工具占位用例（P1-5）：先吐工具名，参数隔 1.2s 才补完——期间 UI 应已出现「准备参数」行
  if (!hasToolResult && lastUserText.includes('SLOWTOOL')) {
    send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_slow', type: 'function', function: { name: 'ls', arguments: '' } }] } }] });
    await sleep(1200);
    send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"dir_path":"C:/tools/my-agent"}' } }] } }] });
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  if (hasToolResult) {
    send({ choices: [{ delta: { content: '工具跑完了。' } }] });
    send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 } });
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  send({ choices: [{ delta: { content: '收到，' } }] });
  await sleep(30);
  send({ choices: [{ delta: { content: '这是一段回答。' } }] });
  send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } });
  res.write('data: [DONE]\n\n');
  res.end();
});
await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
const modelBase = `http://127.0.0.1:${model.address().port}/v1`;
fs.writeFileSync(modelsFile, JSON.stringify({
  default: { provider: 'ux-p', model: 'ux-m' },
  // 假 provider 也要带 apiKey：内核在启动模型前会检查（MODEL_KEY_MISSING）
  providers: { 'ux-p': { baseURL: modelBase, apiKey: 'ux-test-key', models: [{ id: 'ux-m', contextWindow: 20000, maxTokens: 1000 }] } },
}, null, 2), 'utf8');

const store = await import('../server/store.mjs');
const member = store.createMember({ name: `体验委员-${Date.now().toString(36)}` });
const session = store.createSession(member, '体验会话');
// 另一个会话专门放「长回答 + 多工具」的固定样本，避免和发送类用例互相污染
const fixtureSession = store.createSession(member, '层级样本');
const cardSession = store.createSession(member, '任务卡样本');
const otherSession = store.createSession(member, '另一个会话');
const contextSession = store.createSession(member, '上下文管理样本');

// 上下文管理样本：原文在 kernel/<sid>.jsonl（压缩块与活动投影由 Context Manager 管理）。
{
  const kernelDir = path.join(store.memberDir(member.id), 'kernel');
  fs.mkdirSync(kernelDir, { recursive: true });
  const rows = [];
  for (let i = 0; i < 24; i += 1) {
    rows.push({ role: 'user', content: `第 ${i} 轮问题：${'材料'.repeat(400)}` });
    rows.push({ role: 'assistant', content: `第 ${i} 轮回答：${'结论'.repeat(200)}` });
  }
  fs.writeFileSync(path.join(kernelDir, `${contextSession.id}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  const sessionPath = store.sessionFile(member.id, contextSession.id);
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
  const transcriptRows = [
    { at: new Date(Date.now() - 60000).toISOString(), role: 'user', text: '上下文样本：先看这一段历史' },
    { at: new Date(Date.now() - 30000).toISOString(), role: 'assistant', text: '好，这段历史已经在上下文里。', usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 }, usageTotal: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, steps: 1 } },
  ];
  fs.writeFileSync(sessionPath, `${transcriptRows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
}

// 长会话：40 条 + 一条带很多工具和思考的回答，用来看层级
{
  const lines = [];
  for (let i = 0; i < 6; i += 1) {
    lines.push(JSON.stringify({ at: new Date(Date.now() - 60000 * (20 - i)).toISOString(), role: i % 2 === 0 ? 'user' : 'assistant', text: `第 ${i} 条：${'内容'.repeat(20)}` }));
  }
  const steps = [];
  for (let i = 0; i < 6; i += 1) {
    steps.push({ kind: 'call', callId: `c${i}`, tool: `tool_${i}`, input: { q: `查询 ${i}`, path: `C:/agent/very/long/path/number/${i}/file.txt` } });
    steps.push({ kind: 'result', callId: `c${i}`, status: 'completed', durationMs: 1200, result: `工具 ${i} 的输出：${'结果'.repeat(30)}` });
  }
  steps.push({ kind: 'thinking', text: '先确认需求；再核对数据；最后给出结论。'.repeat(6) });
  steps.push({ kind: 'call', callId: 'w1', tool: 'write', input: { path: 'C:/agent/out/report.md' } });
  steps.push({ kind: 'result', callId: 'w1', status: 'completed', durationMs: 90, result: JSON.stringify({ path: 'C:/agent/out/report.md', bytes: 2048 }) });
  lines.push(JSON.stringify({ at: new Date().toISOString(), role: 'user', text: '这条回答是空的' }));
  lines.push(JSON.stringify({ at: new Date().toISOString(), role: 'assistant', text: '   ' }));
  lines.push(JSON.stringify({
    at: new Date().toISOString(),
    role: 'assistant',
    text: `## 结论\n\n这是最终回答，应该不用展开任何东西就能看到。\n\n${'正文段落。'.repeat(40)}`,
    steps,
    durationMs: 8000,
    usageTotal: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  }));
  const sessionPath = store.sessionFile(member.id, fixtureSession.id);
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
  fs.writeFileSync(sessionPath, `${lines.join('\n')}\n`, 'utf8');
}

// 任务卡样本：两张同 runId、不同工作区的回执（一张成功、一张失败）
{
  const receipt = (workshop, status, fail) => ({
    state: status,
    summary: {
      runId: 'run-20261214-001',
      programId: 'report-shop',
      workshop,
      status,
      models: ['ux-m'],
      usage: { prompt_tokens: 1200, completion_tokens: 800, total_tokens: 2000 },
      steps: [
        { id: 'read', capability: 'read-file', status: 'succeeded', durationMs: 120 },
        {
          id: 'draft', capability: 'draft', status: fail ? 'failed' : 'succeeded', durationMs: 5200,
          ...(fail ? { error: 'MODEL_TIMEOUT：模型 30s 没回包' } : {}),
        },
        { id: 'check', capability: 'judge', status: fail ? 'skipped' : 'succeeded', durationMs: 400 },
        {
          id: 'save', capability: 'promote-file', status: fail ? 'pending' : 'succeeded', durationMs: 40,
          output: { path: 'C:/work/shop/out/report.md', bytes: 4096, sha256: 'a'.repeat(64) },
        },
      ],
    },
  });
  const lines = [
    JSON.stringify({ at: new Date(Date.now() - 5000).toISOString(), role: 'user', text: '跑一下 report-shop' }),
    JSON.stringify({
      at: new Date().toISOString(),
      role: 'assistant',
      text: '两个工作区都跑了一遍。',
      steps: [
        { kind: 'call', callId: 'c1', tool: 'workshop_run', input: { program: 'report-shop' } },
        { kind: 'result', callId: 'c1', status: 'completed', durationMs: 6000, result: JSON.stringify(receipt('C:/work/shop-a', 'succeeded', false)) },
        { kind: 'call', callId: 'c2', tool: 'workshop_run', input: { program: 'report-shop' } },
        { kind: 'result', callId: 'c2', status: 'completed', durationMs: 6000, result: JSON.stringify(receipt('C:/work/shop-b', 'failed', true)) },
      ],
    }),
  ];
  const file = store.sessionFile(member.id, cardSession.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
}

/* ---------------- 面板 + 前置代理（模拟断网/断流） ---------------- */
const panelPort = await freePort();
const panel = spawn(process.execPath, [path.join(REPO, 'server.mjs')], {
  env: { ...process.env, MY_AGENT_HOME: home, MY_AGENT_PANEL_PORT: String(panelPort), MY_AGENT_NO_REMOTE: '1', MY_AGENT_NO_BROWSER: '1' },
  stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
});
let panelErr = '';
panel.stderr.on('data', (chunk) => { panelErr += chunk; });

const state = { mode: 'pass', messages: 0, lastBody: null, delayMs: 0 };
const proxy = http.createServer((req, res) => {
  const target = { hostname: '127.0.0.1', port: panelPort, path: req.url, method: req.method, headers: req.headers };
  const isMessages = req.method === 'POST' && /\/messages(\?|$)/.test(req.url);
  if (isMessages) {
    state.messages += 1;
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => { try { state.lastBody = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { state.lastBody = null; } });
  }
  const slow = state.mode === 'slow-verify' && req.method === 'GET' && /\/api\/members\/[^/]+\/sessions\//.test(req.url);
  if (slow) {
    // 核对请求故意慢一拍：用来复现「恢复还在路上，用户又发了一条」
    setTimeout(() => forward(), state.delayMs || 1500);
    return;
  }
  if (state.mode === 'slow-reject' && isMessages) {
    // 失败晚一点到：用来复现「用户已经开始写下一条，上一条才失败」
    setTimeout(() => {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: '代理拒绝连接（测试用，延迟）' }));
    }, state.delayMs || 900);
    return;
  }
  if (state.mode === 'reject' && isMessages) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: '代理拒绝连接（测试用）' }));
    return;
  }
  forward();
  function forward() {
  if (state.mode === 'blackhole' && (isMessages || (req.method === 'GET' && req.url.startsWith('/api/members')))) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: '代理拒绝连接（测试用）' }));
    return;
  }
  const upstream = http.request(target, (up) => {
    res.writeHead(up.statusCode ?? 502, up.headers);
    if (state.mode === 'cut' && isMessages) {
      // 让浏览器看到「服务端收下了」之后，立刻结束这条响应（不再转发后续事件）：
      // 这就是「已接受但 SSE 中途断掉」，且不依赖 20ms 的时序（假模型可能在那之前就写完了）。
      let seen = false;
      up.on('data', (chunk) => {
        if (seen) return;
        res.write(chunk);
        if (chunk.toString('utf8').includes('"type":"accepted"')) {
          seen = true;
          try { res.end(); } catch { /* 已断 */ }
          try { up.destroy(); } catch { /* 已断 */ }
        }
      });
      up.on('end', () => { if (!seen) { try { res.end(); } catch { /* 已断 */ } } });
      return;
    }
    up.pipe(res);
  });
  upstream.on('error', () => { try { res.writeHead(502); res.end('{}'); } catch { /* 已断 */ } });
  req.pipe(upstream);
  }
});
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const proxyBase = `http://127.0.0.1:${proxy.address().port}`;

let browser = null;
let browserUnavailable = null;
try {
  let ready = false;
  for (let i = 0; i < 120; i += 1) {
    try { if ((await fetch(`${proxyBase}/api/models`)).ok) { ready = true; break; } } catch { /* 还没起来 */ }
    await sleep(100);
  }
  if (!ready) throw new Error(`面板没起来：${panelErr.slice(-400)}`);
  try { browser = await connectBrowser({ timeoutMs: 4000 }); } catch (error) { browserUnavailable = error; throw error; }

  /* ---------- 1) 请求没到服务端：正文与附件都恢复，且不重复发送 ---------- */
  {
    const page = await openPage(browser, `${proxyBase}/member/${member.id}?session=${session.id}`, { timeoutMs: 15000 });
    await page.evaluate(`(async () => {
      for (let i = 0; i < 100; i += 1) { if (document.querySelector('#input')) return true; await new Promise((r) => setTimeout(r, 120)); }
      return false;
    })()`);
    // 造一个「已上传」的附件（面板只接受 /uploads/ 下的 URL）
    const uploadName = `ux-${Date.now()}.txt`;
    const uploadDir = path.join(REPO_ROOT, 'data', 'uploads');
    fs.mkdirSync(uploadDir, { recursive: true });
    fs.writeFileSync(path.join(uploadDir, uploadName), '附件内容', { encoding: 'utf8' });
    state.mode = 'reject';
    const before = state.messages;
    const out = await page.evaluate(`(async () => {
      const input = document.querySelector('#input');
      input.value = '这条应该被放回输入框';
      input.dispatchEvent(new Event('input'));
      // 直接把附件塞进待发列表（模拟已经选好附件）
      const list = [{ url: '/uploads/${uploadName}', name: 'ux.txt', type: 'text/plain', size: 4, isImage: false }];
      window.__uxAttachments = list;
      document.querySelector('#sendBtn, .send')?.click();
      for (let i = 0; i < 120; i += 1) {
        const notice = document.querySelector('.send-notice');
        if (notice) return { notice: notice.textContent, input: document.querySelector('#input').value, attachments: document.querySelectorAll('.u-att .att, .att-chip').length };
        await new Promise((r) => setTimeout(r, 100));
      }
      return { notice: '(没有提示)', input: document.querySelector('#input').value };
    })()`);
    check(state.messages === before + 1, '确实尝试发送了一次', `${before} → ${state.messages}`);
    check(out.input === '这条应该被放回输入框', '失败后正文回到输入框', JSON.stringify(out.input));
    check(/放回输入框/.test(out.notice ?? ''), '给出「已放回输入框」的说明', String(out.notice));
    const transcriptUsers = await page.evaluate(`[...document.querySelectorAll('#transcript .u-bubble')].filter((n) => n.textContent.includes('这条应该被放回输入框')).length`);
    check(transcriptUsers === 0, '没发出去的消息不在对话里留假条目', String(transcriptUsers));
    // 刷新页面后草稿仍在（localStorage 的草稿 + outbox 已清）
    await page.evaluate(`location.reload()`);
    await sleep(1200);
    const afterReload = await page.evaluate(`(async () => {
      for (let i = 0; i < 100; i += 1) { if (document.querySelector('#input')) break; await new Promise((r) => setTimeout(r, 120)); }
      return document.querySelector('#input')?.value ?? '';
    })()`);
    check(afterReload === '这条应该被放回输入框', '刷新后草稿还在', JSON.stringify(afterReload));
    await page.close();
  }

  /* ---------- 2) 服务端已接受、SSE 中途断：不重复、不误恢复 ---------- */
  {
    const page = await openPage(browser, `${proxyBase}/member/${member.id}?session=${session.id}`, { timeoutMs: 15000 });
    await page.evaluate(`(async () => { for (let i = 0; i < 100; i += 1) { if (document.querySelector('#input')) return; await new Promise((r) => setTimeout(r, 120)); } })()`);
    state.mode = 'cut';
    const before = state.messages;
    const out = await page.evaluate(`(async () => {
      const input = document.querySelector('#input');
      input.value = '接受之后断开的这一句';
      input.dispatchEvent(new Event('input'));
      document.querySelector('#sendBtn, .send')?.click();
      for (let i = 0; i < 150; i += 1) {
        const notice = document.querySelector('.send-notice');
        if (notice) return { notice: notice.textContent, input: document.querySelector('#input').value };
        await new Promise((r) => setTimeout(r, 100));
      }
      return { notice: '(没有提示)', input: document.querySelector('#input').value };
    })()`);
    state.mode = 'pass';
    check(state.messages === before + 1, '只发了一次请求', `${before} → ${state.messages}`);
    check(/已经收到|还在跑/.test(out.notice ?? ''), '提示「服务端已经收到」', String(out.notice));
    check(out.input === '', '已接受的消息不再放回输入框（避免重发）', JSON.stringify(out.input));
    // 等服务端把这一轮落盘，确认只有一条
    let occurrences = -1;
    for (let i = 0; i < 80; i += 1) {
      const transcript = await (await fetch(`${proxyBase}/api/members/${member.id}/sessions/${session.id}`)).json();
      const list = transcript.transcript ?? [];
      occurrences = list.filter((item) => item.role === 'user' && String(item.text).includes('接受之后断开的这一句')).length;
      const done = list.some((item) => item.role === 'assistant' && String(item.text).includes('这是一段回答'));
      if (occurrences >= 1 && done) break;
      await sleep(250);
    }
    check(occurrences === 1, '会话记录里这条消息只有一条（没有重复）', String(occurrences));
    await page.close();
  }

  /* ---------- 3) 无法确认：保留草稿，不自动重发 ---------- */
  {
    const page = await openPage(browser, `${proxyBase}/member/${member.id}?session=${session.id}`, { timeoutMs: 15000 });
    // 先在正常模式下把页面起来（不然连会话都加载不出来，点发送不会走到真实流程）
    await page.evaluate(`(async () => {
      for (let i = 0; i < 120; i += 1) {
        if (document.querySelectorAll('#transcript .turn').length) return true;
        await new Promise((r) => setTimeout(r, 120));
      }
      return false;
    })()`);
    state.mode = 'blackhole';
    const before = state.messages;
    const out = await page.evaluate(`(async () => {
      const input = document.querySelector('#input');
      input.value = '无法确认的一条';
      input.dispatchEvent(new Event('input'));
      document.querySelector('#sendBtn, .send')?.click();
      for (let i = 0; i < 150; i += 1) {
        const notice = document.querySelector('.send-notice');
        if (notice) return { notice: notice.textContent, outbox: localStorage.getItem('my-agent:outbox:${member.id}') };
        await new Promise((r) => setTimeout(r, 100));
      }
      return { notice: '(没有提示)', outbox: localStorage.getItem('my-agent:outbox:${member.id}') };
    })()`);
    await sleep(1500);
    const again = state.messages;
    state.mode = 'pass';
    check(/无法确认|没有成功/.test(out.notice ?? ''), '无法确认时说明「不能确定是否收到」', String(out.notice));
    check(Boolean(out.outbox) && out.outbox.includes('无法确认的一条'), '草稿留在 outbox（刷新也不丢）', String(out.outbox).slice(0, 60));
    check(again === before + 1, '没有自动重发', `${before} → ${again}`);
    await page.close();
  }

  /* ---------- 3.5) outbox：存储失败、并发提交、按 id 精确核对 ---------- */
  {
    const outboxKey = `my-agent:outbox:${member.id}`;
    const readOutbox = () => page_eval_outbox(pageRef);
    let pageRef = null;
    const page_eval_outbox = async (page) => {
      const raw = await page.evaluate(`localStorage.getItem(${JSON.stringify(outboxKey)})`);
      try { return raw ? JSON.parse(raw) : { v: 2, items: [] }; } catch { return { v: 2, items: [] }; }
    };
    const setOutbox = async (items) => {
      await pageRef.evaluate(`localStorage.setItem(${JSON.stringify(outboxKey)}, ${JSON.stringify(JSON.stringify({ v: 2, items }))})`);
    };
    const openChat = async () => {
      const page = await openPage(browser, `${proxyBase}/member/${member.id}?session=${session.id}`, { timeoutMs: 15000 });
      await page.evaluate(`(async () => {
        for (let i = 0; i < 120; i += 1) { if (document.querySelector('#input')) return; await new Promise((r) => setTimeout(r, 120)); }
      })()`);
      pageRef = page;
      return page;
    };
    const waitIdle = async (limit = 120) => {
      for (let i = 0; i < limit; i += 1) {
        const data = await (await fetch(`${proxyBase}/api/members/${member.id}?shell=1`)).json().catch(() => null);
        const found = (data?.sessions ?? []).find((item) => item.id === session.id);
        if (found && found.running !== true) return true;
        await sleep(150);
      }
      return false;
    };
    const typeAndSend = (text) => pageRef.evaluate(`(async () => {
      const input = document.querySelector('#input');
      input.value = ${JSON.stringify(text)};
      input.dispatchEvent(new Event('input'));
      document.querySelector('#sendBtn, .send')?.click();
      return true;
    })()`);
    const waitNotice = async (needle) => {
      for (let i = 0; i < 120; i += 1) {
        const text = await pageRef.evaluate(`document.querySelector('.send-notice')?.textContent ?? ''`);
        if (text && (!needle || needle.test(text))) return text;
        await sleep(100);
      }
      return await pageRef.evaluate(`document.querySelector('.send-notice')?.textContent ?? ''`);
    };

    // (1) 存储写不进去：不发、也不清空输入
    {
      const page = await openChat();
      state.mode = 'pass';
      const before = state.messages;
      const uploadName2 = `ux2-${Date.now()}.txt`;
      const uploadDir = path.join(REPO_ROOT, 'data', 'uploads');
      fs.mkdirSync(uploadDir, { recursive: true });
      fs.writeFileSync(path.join(uploadDir, uploadName2), '附件', 'utf8');
      // 先把附件写进「待发附件」并刷新，让输入区真的挂着这个附件
      await page.evaluate(`localStorage.setItem('my-agent:attachments:${member.id}:${session.id}', ${JSON.stringify(JSON.stringify([{ url: `/uploads/${uploadName2}`, name: 'ux2.txt', type: 'text/plain', size: 3, isImage: false }]))})`);
      await page.evaluate(`location.reload()`);
      await page.evaluate(`(async () => {
        for (let i = 0; i < 120; i += 1) {
          if (document.querySelector('.u-att .att-chip, .u-att .att, .att-chip')) return;
          await new Promise((r) => setTimeout(r, 100));
        }
      })()`);
      const out = await page.evaluate(`(async () => {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function patched(key, value) {
          if (String(key).startsWith('my-agent:outbox:')) throw new Error('storage disabled（测试用）');
          return original.call(this, key, value);
        };
        const input = document.querySelector('#input');
        input.value = '这条不该被清空';
        input.dispatchEvent(new Event('input'));
        document.querySelector('#sendBtn, .send')?.click();
        await new Promise((r) => setTimeout(r, 600));
        const notice = document.querySelector('.send-notice')?.textContent ?? '';
        const value = input.value;
        const atts = document.querySelectorAll('.u-att .att-chip, .u-att .att, .att-chip').length;
        Storage.prototype.setItem = original;
        return { notice, value, atts };
      })()`);
      check(state.messages === before, '存储写不进去时不发请求', `${before} → ${state.messages}`);
      check(out.value === '这条不该被清空', '存储失败时正文没被清空', JSON.stringify(out.value));
      check(/没法可靠保存|没有发出去/.test(out.notice), '明确说明「没能保存、没有发出」', String(out.notice));
      check(out.atts >= 1, '附件也留在输入区', String(out.atts));
      const draft = await page.evaluate(`localStorage.getItem('my-agent:draft:${member.id}:${session.id}') ?? ''`);
      check(draft === '这条不该被清空', '草稿也还在（刷新能接着写）', JSON.stringify(draft));
      await page.close();
    }

    // (2) 附件/长文导致超额：提示里说清是存储满了
    {
      const page = await openChat();
      const before = state.messages;
      const out = await page.evaluate(`(async () => {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function patched(key, value) {
          if (String(key).startsWith('my-agent:outbox:')) {
            const error = new Error('QuotaExceededError: 超出配额（测试用）');
            error.name = 'QuotaExceededError';
            throw error;
          }
          return original.call(this, key, value);
        };
        const input = document.querySelector('#input');
        input.value = '带大附件的这条';
        input.dispatchEvent(new Event('input'));
        document.querySelector('#sendBtn, .send')?.click();
        await new Promise((r) => setTimeout(r, 600));
        const notice = document.querySelector('.send-notice')?.textContent ?? '';
        Storage.prototype.setItem = original;
        return { notice, value: input.value };
      })()`);
      check(state.messages === before, '超额时也不发请求', `${before} → ${state.messages}`);
      check(/存储空间满|配额|存储空间/.test(out.notice), '超额提示说清是存储满了', String(out.notice));
      check(out.value === '带大附件的这条', '超额时正文仍在', JSON.stringify(out.value));
      await page.close();
    }

    // (3) 未确认的提交不会被第二次提交覆盖
    {
      const page = await openChat();
      await waitIdle();
      state.mode = 'blackhole';
      await typeAndSend('无法确认的第一条');
      const firstNotice = await waitNotice(/无法确认/);
      check(/无法确认/.test(firstNotice), '第一条进入「无法确认」', String(firstNotice).slice(0, 40));
      await waitIdle();
      state.mode = 'pass';
      await typeAndSend('第二条正常发送');
      for (let i = 0; i < 100; i += 1) {
        const list = (await readOutbox()).items ?? [];
        if (!list.some((item) => item.text === '第二条正常发送')) break;
        await sleep(150);
      }
      const items = (await readOutbox()).items ?? [];
      const kept = items.find((item) => item.text === '无法确认的第一条');
      check(Boolean(kept), '第一条（无法确认）仍留在 outbox 里', JSON.stringify(items.map((item) => `${item.text}/${item.state}`)));
      check(new Set(items.map((item) => item.id)).size === items.length, '每条提交各占一条记录（按 id 分开）', JSON.stringify(items.map((item) => item.id)));
      check(!items.some((item) => item.text === '第二条正常发送'), '第二条发成功后按 id 清掉自己那条', JSON.stringify(items.map((item) => item.text)));
      await page.close();
    }

    // (4) 恢复核对还没返回时，新提交不能被旧恢复流程清掉
    {
      const page = await openChat();
      await setOutbox([{ id: 'sub-manual-old', sessionId: session.id, text: '上一次没确认的一条', attachments: [], mode: '', at: Date.now() - 60000, state: 'pending' }]);
      state.mode = 'slow-verify';
      state.delayMs = 1600;
      await page.evaluate(`location.reload()`);
      await sleep(500); // 核对请求还在路上
      await page.evaluate(`(async () => {
        for (let i = 0; i < 120; i += 1) { if (document.querySelector('#input')) return; await new Promise((r) => setTimeout(r, 100)); }
      })()`);
      await waitIdle();
      await typeAndSend('恢复期间发的新一条');
      // 等恢复（1.6s 延迟）与新提交都收尾
      for (let i = 0; i < 120; i += 1) {
        const items = (await readOutbox()).items ?? [];
        if (!items.some((item) => item.id === 'sub-manual-old')) break;
        await sleep(150);
      }
      state.mode = 'pass';
      state.delayMs = 0;
      const items = (await readOutbox()).items ?? [];
      check(!items.some((item) => item.id === 'sub-manual-old'), '旧提交被处理掉（按 id）', JSON.stringify(items.map((item) => item.id)));
      const transcript = await (await fetch(`${proxyBase}/api/members/${member.id}/sessions/${session.id}`)).json();
      const found = (transcript.transcript ?? []).filter((item) => item.role === 'user' && item.text === '恢复期间发的新一条');
      check(found.length === 1, '新提交没被旧恢复流程清掉（记录里在）', String(found.length));
      const inputValue = await page.evaluate(`document.querySelector('#input')?.value ?? ''`);
      check(inputValue.includes('上一次没确认的一条'), '旧提交的内容被放回输入框', JSON.stringify(inputValue));
      await page.close();
    }

    // (5) 用户已经开始写下一条：上一条失败的内容不能被覆盖
    {
      const page = await openChat();
      await waitIdle();
      state.mode = 'slow-reject';
      state.delayMs = 1000;
      await typeAndSend('上一条会失败的');
      await sleep(200);
      await page.evaluate(`(() => {
        const input = document.querySelector('#input');
        input.value = '我正在写的下一条';
        input.dispatchEvent(new Event('input'));
      })()`);
      const notice = await waitNotice(/没有覆盖|取回上一条/);
      state.mode = 'pass';
      state.delayMs = 0;
      const value = await page.evaluate(`document.querySelector('#input')?.value ?? ''`);
      check(value === '我正在写的下一条', '正在写的内容没被覆盖', JSON.stringify(value));
      check(/没有覆盖/.test(notice), '提示说明「没有覆盖」，并给取回入口', String(notice).slice(0, 60));
      const items = (await readOutbox()).items ?? [];
      check(items.some((item) => item.state === 'restore-pending' && item.text === '上一条会失败的'), '上一条挂起在 outbox（没丢）', JSON.stringify(items.map((item) => `${item.text}/${item.state}`)));
      // 点「取回上一条」（确认框直接放行）
      const taken = await page.evaluate(`(async () => {
        window.confirm = () => true;
        const btn = [...document.querySelectorAll('.send-notice .link')].find((b) => b.textContent.includes('取回上一条'));
        if (!btn) return { ok: false };
        btn.click();
        await new Promise((r) => setTimeout(r, 300));
        return { ok: true, value: document.querySelector('#input')?.value ?? '', outbox: localStorage.getItem(${JSON.stringify(outboxKey)}) };
      })()`);
      check(taken.ok === true && taken.value === '上一条会失败的', '点取回后内容回到输入框', JSON.stringify(taken.value));
      check(!String(taken.outbox ?? '').includes('上一条会失败的'), '取回后按 id 清掉那条记录', String(taken.outbox).slice(0, 60));
      await page.close();
    }

    // (6) 两条正文完全相同、时间接近：靠 submissionId 区分，且不会被误认成同一次
    {
      const page = await openChat();
      await waitIdle();
      state.mode = 'pass';
      await typeAndSend('完全一样的一句话');
      for (let i = 0; i < 120; i += 1) {
        const items = (await readOutbox()).items ?? [];
        if (!items.length) break;
        await sleep(150);
      }
      await waitIdle();
      await typeAndSend('完全一样的一句话');
      for (let i = 0; i < 120; i += 1) {
        const items = (await readOutbox()).items ?? [];
        if (!items.length) break;
        await sleep(150);
      }
      const transcript = await (await fetch(`${proxyBase}/api/members/${member.id}/sessions/${session.id}`)).json();
      const same = (transcript.transcript ?? []).filter((item) => item.role === 'user' && item.text === '完全一样的一句话');
      check(same.length === 2, '两条同文消息都落进记录', String(same.length));
      const ids = same.map((item) => item.submissionId ?? '(缺)');
      check(new Set(ids).size === 2 && ids.every((id) => id !== '(缺)'), '两条的 submissionId 不同（服务端写进了记录）', JSON.stringify(ids));
      // 伪造一条「正文一样、id 不同」的 outbox：恢复时必须判成「没收到」，不能因为正文相同就当成已接受
      await setOutbox([{ id: 'sub-fake-same-text', sessionId: session.id, text: '完全一样的一句话', attachments: [], mode: '', at: Date.now(), state: 'pending' }]);
      await page.evaluate(`location.reload()`);
      const notice = await waitNotice(/没成功|放回输入框/);
      check(/没成功|放回输入框/.test(notice), '同文不同 id 被判成「没收到」而不是「已接受」', String(notice).slice(0, 50));
      const value = await page.evaluate(`document.querySelector('#input')?.value ?? ''`);
      check(value === '完全一样的一句话', '内容回到输入框', JSON.stringify(value));
      await page.close();
    }

    // (6.5) 切会话：只处理属于当前会话的那条，别的会话的草稿不被动
    {
      const page = await openChat();
      await setOutbox([{ id: 'sub-other-session', sessionId: otherSession.id, text: '属于另一个会话的一条', attachments: [], mode: '', at: Date.now(), state: 'pending' }]);
      await page.evaluate(`location.reload()`);
      await sleep(1200);
      const items = (await readOutbox()).items ?? [];
      check(items.some((item) => item.id === 'sub-other-session'), '当前会话不去动别的会话的提交', JSON.stringify(items.map((item) => item.id)));
      await page.close();

      const other = await openPage(browser, `${proxyBase}/member/${member.id}?session=${otherSession.id}`, { timeoutMs: 15000 });
      const restored = await (async () => {
        for (let i = 0; i < 120; i += 1) {
          const value = await other.evaluate(`document.querySelector('#input')?.value ?? ''`);
          if (value.includes('属于另一个会话的一条')) return value;
          await sleep(150);
        }
        return '';
      })();
      check(restored.includes('属于另一个会话的一条'), '切到那个会话后按 id 取回', JSON.stringify(restored));
      const left = await other.evaluate(`localStorage.getItem(${JSON.stringify(outboxKey)})`);
      check(!String(left ?? '').includes('sub-other-session'), '取回后按 id 清掉', String(left ?? '').slice(0, 60));
      await other.close();
    }

    // (7) 已接受的提交不会被放回、也不会自动重发；记录里带服务端回显的 submissionId
    {
      const page = await openChat();
      await waitIdle();
      state.mode = 'cut';
      const before = state.messages;
      await typeAndSend('接受之后断开的这句');
      const notice = await waitNotice(/已经收到|还在跑/);
      state.mode = 'pass';
      const sentId = state.lastBody?.submissionId ?? '';
      check(/已经收到|还在跑/.test(notice), '断流后提示「已经收到」', String(notice).slice(0, 40));
      check(state.messages === before + 1, '只发了一次（不自动重发）', `${before} → ${state.messages}`);
      check(typeof sentId === 'string' && /^sub-/.test(sentId), '请求里带了 submissionId', sentId);
      for (let i = 0; i < 100; i += 1) {
        const transcript = await (await fetch(`${proxyBase}/api/members/${member.id}/sessions/${session.id}`)).json();
        const mine = (transcript.transcript ?? []).find((item) => item.submissionId === sentId);
        if (mine) {
          check(mine.role === 'user' && mine.text === '接受之后断开的这句', '服务端把 submissionId 写在用户消息上', `${mine.role}/${mine.text}`);
          break;
        }
        await sleep(200);
      }
      const value = await page.evaluate(`document.querySelector('#input')?.value ?? ''`);
      check(!value.includes('接受之后断开的这句'), '已接受的内容没有被放回输入框', JSON.stringify(value));
      const items = (await readOutbox()).items ?? [];
      check(items.length === 0, '收尾后 outbox 清空（按 id）', JSON.stringify(items.map((item) => item.text)));
      await page.close();
    }
  }

  /* ---------- 4) 键盘：控制台核心入口 ---------- */
  {
    const page = await openPage(browser, `${proxyBase}/`, { timeoutMs: 15000 });
    await page.evaluate(`(async () => { for (let i = 0; i < 100; i += 1) { if (document.querySelector('.member-card')) return; await new Promise((r) => setTimeout(r, 120)); } })()`);
    const kinds = await page.evaluate(`(() => {
      const card = document.querySelector('.member-card:not(.new-card)');
      const feed = document.querySelector('.feed-item');
      const add = document.querySelector('.new-card');
      const describe = (node) => node ? {
        tag: node.tagName,
        type: node.getAttribute('type'),
        tab: node.tabIndex,
        href: node.getAttribute('href') ?? '',
      } : null;
      return { card: describe(card), feed: describe(feed), add: describe(add) };
    })()`);
    check(kinds.card?.tag === 'A' && /^\/member\//.test(kinds.card.href), '委员卡片是原生链接（Enter / 右键新标签都自然可用）', JSON.stringify(kinds.card));
    check(kinds.feed?.tag === 'BUTTON' && kinds.feed.type === 'button' && kinds.feed.tab === 0, '最近活动条目是 button（Tab / Enter / Space）', JSON.stringify(kinds.feed));
    check(kinds.add?.tag === 'BUTTON' && kinds.add.type === 'button', '新建委员卡片是 button', JSON.stringify(kinds.add));

    // 上面的写法依赖辅助函数；这里直接用 CDP 发真实 Tab 键
    const focused = [];
    for (let i = 0; i < 14; i += 1) {
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
      const info = await page.evaluate(`(() => { const a = document.activeElement; if (!a) return null; const style = getComputedStyle(a); return { tag: a.tagName, cls: a.className, outline: style.outlineStyle + ' ' + style.outlineWidth, href: a.getAttribute('href') ?? '' }; })()`);
      focused.push(info);
    }
    check(focused.some((item) => item?.tag === 'A' && /member-card/.test(item.cls)), 'Tab 能定位到委员卡片', JSON.stringify(focused.map((f) => `${f?.tag}.${String(f?.cls ?? '').split(' ')[0]}`)));
    // 最近活动在委员卡片之后：用「是否在自然 Tab 顺序里」判断，不靠数到第几个
    const feedInOrder = await page.evaluate(`(() => { const node = document.querySelector('.feed-item'); if (!node) return null; node.focus(); return document.activeElement === node; })()`);
    check(feedInOrder === true, '最近活动条目在 Tab 顺序里（可获得焦点）', String(feedInOrder));
    const visibleFocus = focused.some((item) => /solid/.test(String(item?.outline ?? '')) && !/0px/.test(String(item?.outline ?? '')));
    check(visibleFocus, '焦点有可见轮廓', JSON.stringify(focused.map((f) => f?.outline)));
    // 新建委员弹窗：填了一半按 Esc，先问一句
    const escGuard = await page.evaluate(`(async () => {
      document.querySelector('#newMember').click();
      await new Promise((r) => setTimeout(r, 120));
      const name = document.querySelector('#mName');
      if (!name) return { ok: false };
      name.value = '半截委员';
      window.confirm = () => false;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 80));
      const stillOpen = !document.querySelector('#modal').classList.contains('hidden');
      window.confirm = () => true;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 80));
      return { ok: true, stillOpen, closed: document.querySelector('#modal').classList.contains('hidden') };
    })()`);
    check(escGuard.ok === true && escGuard.stillOpen === true && escGuard.closed === true, '新建委员填了一半按 Esc：先问一句，确认后才关', JSON.stringify(escGuard));
    await page.close();
  }

  /* ---------- 5) 长回答 + 多工具：最终回答先看到，过程折叠 ---------- */
  {
    const page = await openPage(browser, `${proxyBase}/member/${member.id}?session=${fixtureSession.id}`, { timeoutMs: 15000 });
    const out = await page.evaluate(`(async () => { try {
      for (let i = 0; i < 60; i += 1) { if (document.querySelector('details.proc')) break; await new Promise((r) => setTimeout(r, 120)); }
      const turns = [...document.querySelectorAll('#transcript .turn')];
      const turn = turns[turns.length - 1];
      const proc = turn.querySelector('details.proc');
      const body = turn.querySelector('.a-body');
      const steps = turn.querySelectorAll('details.step').length;
      const files = [...turn.querySelectorAll('.a-files .file-chip')].map((n) => n.textContent);
      return {
        procOpen: proc ? proc.open : null,
        procText: proc?.querySelector('summary')?.textContent ?? '',
        steps,
        bodyTop: body ? Math.round(body.getBoundingClientRect().top) : -1,
        bodyText: body?.textContent?.slice(0, 40) ?? '',
        files,
        thinks: turn.querySelectorAll('details.think').length,
        thinkOpen: turn.querySelector('details.think')?.open ?? null,
      };
    } catch (error) { return { error: String(error && error.message), turns: document.querySelectorAll('#transcript .turn').length }; } })()`);
    check(out.procOpen === false, '过程默认折叠（一行摘要）', String(out.procOpen));
    check(/7 个步骤/.test(out.procText), '摘要写明几个步骤', out.procText.trim());
    check(out.steps >= 7, '工具细节还在（折叠里至少 7 行）', String(out.steps));
    check(/结论/.test(out.bodyText), '最终回答不展开就能看到', out.bodyText);
    check(out.thinkOpen === false && out.thinks === 1, '思考默认收起', `open=${out.thinkOpen}`);
    check(out.files.length >= 1 && /report\.md/.test(out.files.join(' ')), '产物入口在正文下方直接可见', JSON.stringify(out.files));
    // 空 Assistant 记录不生成空白正文/气泡，也不画省略号
    const blankBodies = await page.evaluate(`JSON.stringify({ empty: [...document.querySelectorAll('#transcript .a-body')].filter((n) => n.textContent.trim() === '').length, total: document.querySelectorAll('#transcript .a-body').length })`);
    const blankData = JSON.parse(blankBodies);
    check(blankData.empty === 0 && blankData.total >= 1, '空 Assistant 记录不生成空白 .a-body / 省略号', JSON.stringify(blankData));
    // 展开过程后能看到工具名与输出
    const expanded = await page.evaluate(`(() => {
      const turn = [...document.querySelectorAll('#transcript .turn')].pop();
      const proc = turn.querySelector('details.proc');
      proc.open = true;
      const names = [...proc.querySelectorAll('details.step summary .name')].map((n) => n.textContent);
      return { names, errorVisible: !!proc.querySelector('.step pre') };
    })()`);
    check(expanded.names.includes('tool_0') && expanded.names.includes('write'), '展开后工具名都在', JSON.stringify(expanded.names.slice(0, 4)));
    await page.close();
  }

  /* ---------- 5.5) 流式工具占位：模型还在吐参数时工具行已出现（P1-5）；完成后可展开看参数/结果 ---------- */
  {
    const page = await openPage(browser, `${proxyBase}/member/${member.id}?session=${session.id}`, { timeoutMs: 15000 });
    await page.evaluate(`(async () => { for (let i = 0; i < 120; i += 1) { if (document.querySelector('#input')) return; await new Promise((r) => setTimeout(r, 120)); } })()`);
    const out = await page.evaluate(`(async () => {
      const input = document.querySelector('#input');
      input.value = 'SLOWTOOL 占位测试';
      input.dispatchEvent(new Event('input'));
      document.querySelector('#sendBtn, .send')?.click();
      let seenPreparing = '';
      let seenDone = '';
      for (let i = 0; i < 160; i += 1) {
        const tags = [...document.querySelectorAll('#transcript details.step .tag')].map((n) => n.textContent);
        if (!seenPreparing && tags.some((t) => t === '准备参数')) seenPreparing = '准备参数';
        if (!seenDone && tags.some((t) => t === '执行中' || t === '完成')) seenDone = tags.join(',');
        if (seenPreparing && seenDone) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      return { preparing: seenPreparing, done: seenDone };
    })()`);
    check(out.preparing === '准备参数', '模型流未结束时工具行已出现「准备参数」占位', JSON.stringify(out));
    check(/执行中|完成/.test(out.done), '参数到齐后同一工具行转为执行中/完成', JSON.stringify(out.done));
    // 等工具真正跑完（状态到「完成」/「失败」）再看折叠态，避免把「执行中」当成最终状态
    const folded = await page.evaluate(`(async () => {
      for (let i = 0; i < 120; i += 1) {
        const step = [...document.querySelectorAll('#transcript details.step')].reverse().find((n) => /ls|看目录/.test(n.querySelector('summary .name')?.textContent ?? ''));
        const tag = step?.querySelector('summary .tag')?.textContent ?? '';
        if (step && (tag === '完成' || tag === '失败')) return { found: true, open: step.open, tag };
        await new Promise((r) => setTimeout(r, 50));
      }
      return { found: false, open: null, tag: '' };
    })()`);
    check(folded.found === true && folded.open === false, '正常完成的工具行默认折叠（详细参数点开才看）', JSON.stringify(folded));
    check(folded.tag === '完成', '工具结果成功后同一行显示「完成」', JSON.stringify(folded));
    // 用量摘要：单行关键指标（1440 宽）+ 整条可点击/键盘操作展开分类详情；没有「详情」文字或独立按钮
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const usageSummary = await page.evaluate(`(async () => {
      for (let i = 0; i < 160; i += 1) {
        if (document.querySelector('#cusage .cusage-summary .u-in')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const summary = document.querySelector('#cusage .cusage-summary');
      const items = [...(summary?.querySelectorAll('.u') ?? [])].map((n) => n.textContent);
      const tops = [...(summary?.querySelectorAll('.u') ?? [])].map((n) => n.getBoundingClientRect());
      const centers = tops.map((r) => r.top + r.height / 2);
      const toggle = document.querySelector('#cusage .cusage-toggle');
      const toggleRect = toggle?.getBoundingClientRect();
      const toggleCenter = toggleRect ? toggleRect.top + toggleRect.height / 2 : null;
      const singleLine = tops.length > 0 && Math.max(...centers) - Math.min(...centers) <= 2;
      const centered = toggleCenter !== null && centers.every((c) => Math.abs(c - toggleCenter) <= 2);
      const hasDetailWord = /详情|收起/.test(toggle?.textContent ?? '');
      const extraButton = !!document.querySelector('#cusage .u-more, #cusage .ctx-manage-btn');
      const keyboard = toggle ? { tag: toggle.tagName, type: toggle.type, tabIndex: toggle.tabIndex } : null;
      toggle?.click();
      const detail = document.querySelector('#cusage .cusage-detail');
      const titles = [...(detail?.querySelectorAll('.ud-title') ?? [])].map((n) => n.textContent);
      const text = detail?.textContent ?? '';
      return JSON.stringify({ items, singleLine, centered, hasDetailWord, extraButton, keyboard, titles, text, expanded: document.querySelector('#cusage .cusage-toggle')?.getAttribute('aria-expanded') });
    })()`);
    const usageData = JSON.parse(usageSummary);
    check(usageData.items.some((t) => /输入/.test(t)) && usageData.items.some((t) => /输出/.test(t)) && usageData.items.some((t) => /上下文/.test(t)) && usageData.items.some((t) => /本会话/.test(t)) && usageData.items.some((t) => /耗时/.test(t)), '用量摘要单行显示输入/输出/上下文/本会话/耗时', JSON.stringify(usageData.items));
    check(usageData.singleLine && usageData.centered, '1440 宽下用量项目单行且垂直居中', JSON.stringify({ singleLine: usageData.singleLine, centered: usageData.centered }));
    check(usageData.hasDetailWord === false && usageData.extraButton === false, '不再有「详情」文字或独立详情/上下文按钮（整条可点）', JSON.stringify({ word: usageData.hasDetailWord, extra: usageData.extraButton }));
    check(usageData.keyboard?.tag === 'BUTTON' && usageData.keyboard?.type === 'button' && usageData.keyboard?.tabIndex === 0, '整条用量是可用键盘聚焦/操作的 button', JSON.stringify(usageData.keyboard));
    check(usageData.expanded === 'true' && ['本轮用量', '会话累计', '上下文与压缩', '响应性能', '费用'].every((t) => usageData.titles.includes(t)) && /输入 Token/.test(usageData.text) && /费用/.test(usageData.text), '点击整条用量可展开五类数据（含 Token 与费用口径）', JSON.stringify(usageData.titles));
    await page.send('Emulation.clearDeviceMetricsOverride');
    await page.close();
  }

  /* ---------- 6) 任务卡：默认摘要 / 详细信息两层 ---------- */
  {
    const page = await openPage(browser, `${proxyBase}/member/${member.id}?session=${cardSession.id}`, { timeoutMs: 15000 });
    const out = await page.evaluate(`(async () => {
      for (let i = 0; i < 120; i += 1) { if (document.querySelectorAll('.wcard').length >= 2) break; await new Promise((r) => setTimeout(r, 120)); }
      const cards = [...document.querySelectorAll('.wcard')];
      return cards.map((card) => {
        const proc = card.closest('.turn')?.querySelector('details.proc');
        const more = card.querySelector('details.wcard-more');
        return {
          head: card.querySelector('.wcard-head')?.textContent ?? '',
          text: card.textContent,
          moreOpen: more ? more.open : null,
          moreHint: more?.querySelector('.wcard-more-hint')?.textContent ?? '',
          files: [...card.querySelectorAll('.wcard-file .wcard-path')].map((n) => n.textContent),
          error: card.querySelector('.wcard-error')?.textContent ?? '',
          procOpen: proc ? proc.open : null,
          detailHidden: more ? !more.open : true,
        };
      });
    })()`);
    check(out.length === 2, '两个工作区的任务卡都渲染出来', String(out.length));
    const [ok, bad] = out;
    check(/report-shop/.test(ok.head) && /已完成/.test(ok.head), '默认视图有工序名与状态', ok.head);
    check(/report\.md/.test(ok.files.join(' ')), '默认视图直接给出交付文件名', JSON.stringify(ok.files));
    check(!/run-2026/.test(ok.head), 'runId 默认不占头部（收进详细信息）', ok.head);
    check(ok.moreOpen === false && ok.detailHidden === true, '详细信息默认收起', String(ok.moreOpen));
    check(/2 步|4 步|模型/.test(ok.moreHint), '收起时摘要写明几步/用什么模型', ok.moreHint);
    check(/MODEL_TIMEOUT/.test(bad.error), '失败原因不用展开就能看到', bad.error);
    // 任务卡本身是「主要结果」，不折进过程里：它不在任何收起状态的 details 内
    const visible = await page.evaluate(`(() => {
      const card = [...document.querySelectorAll('.wcard')].find((node) => node.textContent.includes('MODEL_TIMEOUT'));
      if (!card) return null;
      const closed = card.closest('details:not([open])');
      return { hidden: closed !== null, closedCls: closed?.className ?? '' };
    })()`);
    check(visible?.hidden === false, '失败的任务卡没有被折进收起的过程里', JSON.stringify(visible));
    // 展开详细信息：runId、工作区、sha256 都在
    const detail = await page.evaluate(`(() => {
      const card = document.querySelectorAll('.wcard')[0];
      const more = card.querySelector('details.wcard-more');
      more.open = true;
      const text = more.querySelector('.wcard-detail')?.textContent ?? '';
      return { text };
    })()`);
    check(/run-20261214-001/.test(detail.text), '展开后能看到 runId', detail.text.slice(0, 60));
    check(/shop-a/.test(detail.text), '展开后能看到工作区身份', detail.text.slice(0, 80));
    check(/sha256/.test(detail.text), '展开后能看到哈希', detail.text.slice(0, 120));
    // 两张同 runId 的卡要能区分工作区
    const tags = await page.evaluate(`[...document.querySelectorAll('.wcard-workshop')].map((n) => n.textContent)`);
    check(tags.length === 2 && new Set(tags).size === 2, '同 runId 的两张卡靠工作区标签区分', JSON.stringify(tags));
    await page.close();
  }

  /* ---------- 6.5) 上下文管理：预览 → 确认压缩 → 展开原文 → 恢复 → 撤销 ---------- */
  {
    const page = await openPage(browser, `${proxyBase}/member/${member.id}?session=${contextSession.id}`, { timeoutMs: 15000 });
    await page.evaluate(`(async () => { for (let i = 0; i < 120; i += 1) { if (document.querySelector('.ctx-manage-btn')) return; await new Promise((r) => setTimeout(r, 120)); } })()`);
    const ctxPlacement = await page.evaluate(`(() => {
      const btn = document.querySelector('.ctx-manage-btn');
      const right = document.querySelector('#cbarRight');
      return JSON.stringify({ inComposer: Boolean(btn && right && right.contains(btn)), inUsage: Boolean(document.querySelector('#cusage .ctx-manage-btn')), text: btn?.textContent ?? '' });
    })()`);
    const ctxPlacementData = JSON.parse(ctxPlacement);
    check(ctxPlacementData.inComposer && !ctxPlacementData.inUsage && /上下文/.test(ctxPlacementData.text), '上下文按钮在输入卡右侧（不在用量区里）', ctxPlacement);
    const flow = await page.evaluate(`(async () => {
      const wait = async (fn, ms = 8000) => { const start = Date.now(); while (Date.now() - start < ms) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } return null; };
      document.querySelector('.ctx-manage-btn')?.click();
      const modal = await wait(() => (document.querySelector('.ctx-modal .ctx-summary') ? document.querySelector('.ctx-modal') : null));
      if (!modal) return { ok: false, stage: 'open' };
      const summaryText = modal.querySelector('.ctx-summary')?.textContent ?? '';
      // 保护（pin）：区间起始消息选 m-3 → 保护 → 选项标已保护 → 取消保护
      const fromSel = modal.querySelector('.ctx-range select[aria-label="区间起始消息"]');
      if (fromSel) { fromSel.value = 'm-3'; fromSel.dispatchEvent(new Event('change')); }
      const pinBtn = [...modal.querySelectorAll('.ctx-range button')].find((b) => b.textContent.includes('保护起始消息'));
      pinBtn?.click();
      const pinned = await wait(() => [...modal.querySelectorAll('.ctx-range select[aria-label="区间起始消息"] option')].some((o) => o.value === 'm-3' && o.textContent.includes('已保护')));
      const unpinBtn = [...modal.querySelectorAll('.ctx-range button')].find((b) => b.textContent.includes('取消保护'));
      unpinBtn?.click();
      const unpinned = await wait(() => [...modal.querySelectorAll('.ctx-range select[aria-label="区间起始消息"] option')].some((o) => o.value === 'm-3' && !o.textContent.includes('已保护')));
      const previewBtn = [...modal.querySelectorAll('.ctx-actions button')].find((b) => b.textContent.includes('预览压缩'));
      previewBtn?.click();
      const preview = await wait(() => modal.querySelector('.ctx-preview'));
      if (!preview) return { ok: false, stage: 'preview', feedback: modal.querySelector('.ctx-feedback')?.textContent ?? '' };
      const previewText = preview.textContent;
      const confirm = [...preview.querySelectorAll('button')].find((b) => b.textContent.includes('确认压缩'));
      confirm?.click();
      const block = await wait(() => modal.querySelector('.ctx-block'));
      if (!block) return { ok: false, stage: 'confirm', feedback: modal.querySelector('.ctx-feedback')?.textContent ?? '' };
      const blockText = block.textContent;
      const qualityBtn = [...modal.querySelectorAll('.ctx-block button')].find((b) => b.textContent.includes('质量检查'));
      qualityBtn?.click();
      const qualityNode = await wait(() => modal.querySelector('.ctx-quality'));
      const qualityText = qualityNode?.textContent ?? '';
      const timelineText = modal.querySelector('.ctx-timeline')?.textContent ?? '';
      const toolsText = modal.querySelector('.ctx-tools')?.textContent ?? '';
      const sourceBtn = [...modal.querySelectorAll('.ctx-block button')].find((b) => b.textContent.includes('展开查看原文'));
      sourceBtn?.click();
      const source = await wait(() => modal.querySelector('.ctx-source-pre'));
      const sourceText = source?.textContent ?? '';
      const restoreBtn = [...modal.querySelectorAll('.ctx-block button')].find((b) => b.textContent.includes('恢复到活动上下文'));
      restoreBtn?.click();
      const restored = await wait(() => /已恢复/.test(modal.querySelector('.ctx-feedback')?.textContent ?? ''));
      const restoredText = modal.querySelector('.ctx-block')?.textContent ?? '';
      const undoBtn = [...modal.querySelectorAll('.ctx-actions button')].find((b) => b.textContent.includes('撤销上一次'));
      undoBtn?.click();
      const undone = await wait(() => /已撤销/.test(modal.querySelector('.ctx-feedback')?.textContent ?? ''));
      const feedback = modal.querySelector('.ctx-feedback')?.textContent ?? '';
      modal.querySelector('.ctx-modal-close')?.click();
      await new Promise((r) => setTimeout(r, 100));
      return { ok: true, summaryText, previewText, blockText, sourceText, qualityText, timelineText, toolsText, restored: Boolean(restored), restoredText, undone: Boolean(undone), pinned: Boolean(pinned), unpinned: Boolean(unpinned), feedback, closed: !document.querySelector('.ctx-modal') };
    })()`);
    check(flow.ok === true, '上下文管理弹窗能完成预览→压缩→展开→恢复→撤销流程', JSON.stringify({ ok: flow.ok, stage: flow.stage, feedback: flow.feedback }));
    check(flow.pinned === true && flow.unpinned === true, '上下文弹窗可以保护与取消保护指定消息', JSON.stringify({ pinned: flow.pinned, unpinned: flow.unpinned }));
    check(/保留的原文/.test(flow.summaryText ?? '') && /自动压缩/.test(flow.summaryText ?? ''), '上下文弹窗显示原文规模/压缩块/自动压缩状态', String(flow.summaryText ?? '').slice(0, 80));
    check(/压缩预览/.test(flow.previewText ?? '') && /预计节省/.test(flow.previewText ?? ''), '预览给出区间与预计节省量（估算）', String(flow.previewText ?? '').slice(0, 80));
    check(/已折叠/.test(flow.blockText ?? '') && /token/.test(flow.blockText ?? ''), '压缩后出现折叠块（含 token 估算）', String(flow.blockText ?? '').slice(0, 80));
    check(/质量检查/.test(flow.qualityText ?? ''), '压缩块可做程序化质量检查', String(flow.qualityText ?? '').slice(0, 80));
    check(/上下文时间线/.test(flow.timelineText ?? '') && /摘要/.test(flow.timelineText ?? '') && /原文/.test(flow.timelineText ?? ''), '上下文时间线显示原因/摘要/原文来源', String(flow.timelineText ?? '').slice(0, 100));
    check(/工具输出治理/.test(flow.toolsText ?? ''), '上下文弹窗显示工具输出治理分类', String(flow.toolsText ?? '').slice(0, 60));
    check(/第 0 轮问题/.test(flow.sourceText ?? ''), '展开查看原文能看到原文（只读）', String(flow.sourceText ?? '').slice(0, 60));
    check(flow.restored === true && /已恢复/.test(flow.restoredText ?? ''), '恢复到活动上下文后块状态变为已恢复', String(flow.restoredText ?? '').slice(0, 60));
    check(flow.undone === true && flow.closed === true, '撤销上一次压缩可用，弹窗可关闭', String(flow.feedback ?? ''));
    await page.close();
  }

  /* ---------- 7) 窄屏：主要操作可达（360/390/430/768/1024/1280/1440，P1-10） ---------- */
  for (const [width, height, label] of [[360, 640, '360px'], [390, 760, '390px'], [430, 800, '430px'], [768, 900, '768px'], [1024, 768, '1024px'], [1280, 900, '1280px'], [1440, 900, '1440px']]) {
    const page = await openPage(browser, `${proxyBase}/member/${member.id}?session=${session.id}`, { timeoutMs: 15000 });
    await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    const metrics = await page.evaluate(`(async () => {
      for (let i = 0; i < 120; i += 1) { if (document.querySelector('#input')) break; await new Promise((r) => setTimeout(r, 120)); }
      const doc = document.documentElement;
      const send = document.querySelector('#sendBtn, .send')?.getBoundingClientRect();
      const box = document.querySelector('#input')?.getBoundingClientRect();
      const usage = document.querySelector('#cusage')?.getBoundingClientRect();
      // 用量详情在窄屏也要可点开、不横向溢出
      document.querySelector('#cusage .cusage-toggle')?.click();
      const detail = document.querySelector('#cusage .cusage-detail');
      const detailVisible = detail ? !detail.hidden : false;
      const detailOverflow = detail ? detail.scrollWidth - detail.clientWidth : 0;
      document.querySelector('#cusage .cusage-toggle')?.click();
      return {
        overflow: doc.scrollWidth - doc.clientWidth,
        sendIn: send ? send.right <= innerWidth + 1 && send.bottom <= innerHeight + 2 && send.left >= -1 : false,
        inputIn: box ? box.right <= innerWidth + 1 : false,
        usageRight: usage ? usage.right <= innerWidth + 1 : true,
        detailVisible,
        detailOverflow,
      };
    })()`);
    check(metrics.overflow <= 1, `${label} 委员页没有横向溢出`, `溢出 ${metrics.overflow}px`);
    check(metrics.sendIn, `${label} 发送键在屏幕内`, JSON.stringify(metrics));
    check(metrics.inputIn, `${label} 输入框在屏幕内`, JSON.stringify(metrics));
    check(metrics.usageRight, `${label} 用量行不溢出屏幕`, JSON.stringify(metrics));
    check(metrics.detailVisible && metrics.detailOverflow <= 1, `${label} 用量详情可点开且不横向溢出`, JSON.stringify({ visible: metrics.detailVisible, overflow: metrics.detailOverflow }));
    if (width <= 430) {
      // 侧栏抽屉与模态窗口
      const drawer = await page.evaluate(`(async () => {
        document.querySelector('.menu-btn, #menuBtn, [title="会话列表"]')?.click();
        await new Promise((r) => setTimeout(r, 200));
        const side = document.querySelector('#side');
        const open = side ? side.classList.contains('drawer') || getComputedStyle(side).display !== 'none' : false;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        await new Promise((r) => setTimeout(r, 200));
        return { open, closed: side ? !side.classList.contains('drawer') : true };
      })()`);
      check(drawer.open === true && drawer.closed === true, `${label} 侧栏能开、Esc 能关`, JSON.stringify(drawer));
      const modal = await page.evaluate(`(async () => { try {
        const mask = document.createElement('div');
        mask.className = 'modal';
        mask.id = 'uxModal';
        // 真实弹窗不会自己设高度：内容长，靠 .modal-box 的 max-height + overflow 滚
        mask.innerHTML = '<div class="modal-box form"><p style="height:1600px">高内容</p></div>';
        document.body.append(mask);
        await new Promise((r) => setTimeout(r, 100));
        const node = document.getElementById('uxModal');
        const sheet = node.querySelector('.modal-box');
        const style = getComputedStyle(sheet);
        sheet.scrollTop = 400; // 真滚一下：能滚出内容才算可滚动
        const scrolled = sheet.scrollTop > 0;
        const fits = sheet.getBoundingClientRect().height <= innerHeight + 1;
        const scrollable = scrolled && fits && (style.overflowY === 'auto' || style.overflowY === 'scroll');
        const out = { scrollable, scrolled, fits, height: Math.round(sheet.getBoundingClientRect().height), win: innerHeight };
        node.remove();
        return out;
      } catch (error) { return { scrollable: false, error: String(error && error.message) }; } })()`);
      check(modal.scrollable === true, `${label} 模态窗口内容过长时可滚动`, JSON.stringify(modal));
      // 上下文管理弹窗在手机宽度下不出屏、可关闭
      const ctxModal = await page.evaluate(`(async () => {
        document.querySelector('.ctx-manage-btn')?.click();
        await new Promise((r) => setTimeout(r, 500));
        const modal = document.querySelector('.ctx-modal');
        const rect = modal?.getBoundingClientRect();
        const close = modal?.querySelector('.ctx-modal-close');
        const closeRect = close?.getBoundingClientRect();
        const fits = rect ? rect.left >= -1 && rect.right <= innerWidth + 1 && rect.height <= innerHeight + 1 : false;
        const closeIn = closeRect ? closeRect.right <= innerWidth + 1 && closeRect.bottom <= innerHeight + 1 : false;
        close?.click();
        await new Promise((r) => setTimeout(r, 100));
        return { fits, closeIn, closed: !document.querySelector('.ctx-modal') };
      })()`);
      check(ctxModal.fits && ctxModal.closeIn && ctxModal.closed, `${label} 上下文管理弹窗在屏幕内且可关闭`, JSON.stringify(ctxModal));
    }
    await page.send('Emulation.clearDeviceMetricsOverride');
    await page.close();
  }

  /* ---------- 8) 性能基线读数（只记录，不做硬断言；给「是否要虚拟列表」留数据） ---------- */
  {
    const page = await openPage(browser, `${proxyBase}/member/${member.id}?session=${session.id}`, { timeoutMs: 15000 });
    await page.evaluate(`(async () => { for (let i = 0; i < 120; i += 1) { if (document.querySelector('#transcript')) return; await new Promise((r) => setTimeout(r, 100)); } })()`);
    const perf = await page.evaluate(`(async () => {
      const tick = String.fromCharCode(96);
      const sample = ('## 标题' + String.fromCharCode(10, 10) + '- 列表项 **粗体** 与 ' + tick + 'code' + tick + String.fromCharCode(10)).repeat(200)
        + String.fromCharCode(10) + tick.repeat(3) + 'js' + String.fromCharCode(10) + ('const x = 1;' + String.fromCharCode(10)).repeat(200) + tick.repeat(3);
      const t0 = performance.now();
      const mod = await import('/assets/markdown.js');
      const t1 = performance.now();
      const html = mod.renderMarkdown(sample);
      const t2 = performance.now();
      const apiT0 = performance.now();
      await fetch('/api/members/${member.id}/sessions/${session.id}').then((r) => r.json());
      const apiT1 = performance.now();
      return JSON.stringify({
        domNodes: document.querySelectorAll('*').length,
        transcriptNodes: document.querySelector('#transcript')?.querySelectorAll('*').length ?? 0,
        markdownSampleChars: sample.length,
        markdownHtmlChars: html.length,
        markdownImportMs: Math.round(t1 - t0),
        markdownRenderMs: Math.round(t2 - t1),
        sessionFetchMs: Math.round(apiT1 - apiT0),
      });
    })()`);
    console.log(`性能基线读数：${perf}`);
    await page.close();
  }
} catch (error) {
  if (browserUnavailable) {
    console.log(`浏览器验收未完成：${browserUnavailable.message}`);
    process.exitCode = 2;
  } else {
    console.error(`交互回归失败：${error.message}`);
    failed += 1;
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  panel.kill();
  proxy.close();
  model.close();
  // 清理隔离的临时测试根（数据、models.json、上传附件都在里面）；用户真实数据从未被触碰。
  await fsp.rm(home, { recursive: true, force: true }).catch(() => {});
}
if (failed) process.exitCode = 1;
