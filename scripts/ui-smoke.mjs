#!/usr/bin/env node
// 界面冒烟：临时 MY_AGENT_HOME + 一个空委员 + 共享 Chrome（agent-browser 的 CDP 9235，同一 profile），
// 检查委员页与 /stats 能渲染。不启动任何浏览器、不用临时 profile、不改用户数据；
// 连不上共享 Chrome 时报告「浏览器验收未完成」并以退出码 2 结束（不切换 Edge/其他浏览器）。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort, connectBrowser, openPage } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'my-agent-ui-'));
process.env.MY_AGENT_HOME = home;
fs.mkdirSync(path.join(home, 'data'), { recursive: true });
fs.writeFileSync(path.join(home, 'models.json'), JSON.stringify({
  default: { provider: 'smoke-p', model: 'smoke-m' },
  providers: { 'smoke-p': { baseURL: 'http://127.0.0.1:9/v1', models: [{ id: 'smoke-m' }] } },
}), 'utf8');

const store = await import('../server/store.mjs');
const member = store.createMember({ name: '冒烟委员' });
const dispatched = store.createMember({ name: '特派烟测', kind: 'dispatched' });
const dispatchedSession = store.createSession(dispatched, '研究规划烟测');
// 造一个长会话：用来看「打开时不自动滚到底」和右下角箭头
const longSession = store.createSession(member, '滚动冒烟');
{
  const lines = [];
  for (let i = 0; i < 40; i += 1) {
    lines.push(JSON.stringify({ at: new Date().toISOString(), role: i % 2 === 0 ? 'user' : 'assistant', text: `第 ${i} 条：${'内容'.repeat(30)}` }));
  }
  const longFile = store.sessionFile(member.id, longSession.id);
  fs.mkdirSync(path.dirname(longFile), { recursive: true });
  lines.push(JSON.stringify({
    at: new Date().toISOString(),
    role: 'assistant',
    text: '这一轮带一段思考。',
    steps: [{ kind: 'thinking', text: '先确认用户要的是三行高度；再核对字号与行高，最后把默认展开状态写进 details。' }],
  }));
  lines.push(JSON.stringify({ at: new Date().toISOString(), role: 'user', text: '这一条故意没有回答' }));
  // 空 Assistant 记录：旧数据/中断留下的空壳，不应生成空白气泡或省略号。
  lines.push(JSON.stringify({ at: new Date().toISOString(), role: 'user', text: '这条的回答是空的' }));
  lines.push(JSON.stringify({ at: new Date().toISOString(), role: 'assistant', text: '   ' }));
  fs.writeFileSync(longFile, `${lines.join('\n')}\n`, 'utf8');
}

const port = await freePort();
const server = spawn(process.execPath, [path.join(REPO, 'server.mjs')], {
  env: { ...process.env, MY_AGENT_HOME: home, MY_AGENT_PANEL_PORT: String(port), MY_AGENT_NO_REMOTE: '1', MY_AGENT_NO_BROWSER: '1' },
  stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
});
let serverErr = '';
server.stderr.on('data', (chunk) => { serverErr += chunk; });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let browser = null;
let failed = false;
let browserUnavailable = null;
try {
  let ready = false;
  for (let i = 0; i < 120; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/models`);
      if (response.ok) { ready = true; break; }
    } catch { /* 还没起来 */ }
    await sleep(100);
  }
  if (!ready) throw new Error(`面板没起来：${serverErr.slice(-400)}`);

  try { browser = await connectBrowser({ timeoutMs: 4000 }); } catch (error) { browserUnavailable = error; throw error; }

  // 委员页
  const memberUrl = `http://127.0.0.1:${port}/member/${member.id}?session=${longSession.id}`;
  const memberPage = await openPage(browser, memberUrl, { timeoutMs: 15000 });
  const booted = await memberPage.evaluate(`(async () => {
    if (!document.querySelector('#head')?.innerText.includes('冒烟委员')) {
      try { await import('/assets/member.js'); } catch (e) { return 'import failed: ' + e.message; }
    }
    for (let i = 0; i < 120; i += 1) {
      // 等 head 与 transcript 都渲染完（renderTranscript 是异步的，只等 head 会抢在对话渲染前断言）
      const head = document.querySelector('#head')?.innerText ?? '';
      const turns = document.querySelectorAll('#transcript .turn').length;
      const gaps = document.querySelectorAll('#transcript .gap-note').length;
      if (head.includes('冒烟委员') && turns >= 10 && gaps >= 1) return 'ready';
      await new Promise((r) => setTimeout(r, 120));
    }
    return 'still blank: ' + (document.querySelector('#head')?.innerText ?? '');
  })()`, { timeoutMs: 20000 });
  console.log(`${booted === 'ready' ? '通过' : '失败'}  委员页渲染：${booted}`);
  if (booted !== 'ready') failed = true;
  const shell = await memberPage.evaluate(`JSON.stringify({queueRow: !!document.querySelector('#queueRow'), input: !!document.querySelector('#input'), topLive: !!document.querySelector('#live, #liveSay, #liveTools, #liveNote'), primary: document.querySelector('#primary')?.title ?? ''})`);
  const shellData = JSON.parse(shell);
  console.log(`${shellData.queueRow ? '通过' : '失败'}  输入区与队列行`);
  if (!shellData.queueRow || !shellData.input) failed = true;
  console.log(`${!shellData.topLive ? '通过' : '失败'}  顶部常驻三行区已移除（P1-4）`);
  if (shellData.topLive) failed = true;
  const leftovers = JSON.parse(await memberPage.evaluate(`(() => { const think = document.querySelector('.think'); const preview = think?.querySelector('.think-preview'); const pstyle = preview ? getComputedStyle(preview) : null; return JSON.stringify({ metaButtons: [...document.querySelectorAll('#transcript .a-meta .a-copy')].filter((b) => /复制路径|重跑/.test(b.textContent ?? '')).length, editButtons: [...document.querySelectorAll('#transcript .u-actions .a-copy')].filter((b) => /编辑重发/.test(b.textContent ?? '')).length, thinkArg: document.querySelectorAll('.think > summary .arg').length, thinkOpen: think ? think.open : null, previewHeight: preview ? preview.getBoundingClientRect().height : -1, previewLine: pstyle ? parseFloat(pstyle.lineHeight) : 0, clamp: pstyle?.webkitLineClamp ?? '' }); })()`));
  console.log(`${leftovers.metaButtons === 0 ? '通过' : '失败'}  消息底部不再有旧的「复制路径/重跑」按钮（${leftovers.metaButtons}；编辑重发入口 ${leftovers.editButtons} 个）`);
  if (leftovers.metaButtons !== 0) failed = true;
  // 思考标题现在带「N 字」，默认收起；折叠时只露三行预览（P1-6）
  console.log(`${leftovers.thinkArg >= 1 ? '通过' : '失败'}  思考标题带字数（${leftovers.thinkArg} 处）`);
  if (leftovers.thinkArg < 1) failed = true;
  console.log(`${leftovers.thinkOpen === false ? '通过' : '失败'}  思考默认收起（open=${leftovers.thinkOpen}）`);
  if (leftovers.thinkOpen !== false) failed = true;
  const previewOk = leftovers.previewHeight >= 0 && leftovers.previewHeight <= leftovers.previewLine * 3 + 1 && String(leftovers.clamp) === '3';
  console.log(`${previewOk ? '通过' : '失败'}  思考折叠预览不超过三行（${Math.round(leftovers.previewHeight)}px / 行高 ${leftovers.previewLine}px / clamp ${leftovers.clamp}）`);
  if (!previewOk) failed = true;
  const thinkExpand = JSON.parse(await memberPage.evaluate(`(() => {
    const think = document.querySelector('.think');
    if (!think) return JSON.stringify({ ok: false });
    think.open = true;
    const body = think.querySelector('.think-body');
    const preview = think.querySelector('.think-preview');
    return JSON.stringify({ ok: true, text: (body?.textContent ?? '').length, previewHidden: preview ? getComputedStyle(preview).display === 'none' : false });
  })()`));
  console.log(`${thinkExpand.ok && thinkExpand.text > 20 && thinkExpand.previewHidden ? '通过' : '失败'}  展开后能看到完整思考且预览不重复显示（${thinkExpand.text} 字）`);
  if (!(thinkExpand.ok && thinkExpand.text > 20 && thinkExpand.previewHidden)) failed = true;
  // 用量区（2026-12-18）：单行摘要（输入/输出/缓存/上下文/本会话/耗时…）+ 整条可点击分类详情；
  // 没有「详情」文字或独立按钮；没有数据时只留一行「还没有用量读数」；上下文入口在输入卡右侧。
  const usage = await memberPage.evaluate(`JSON.stringify({
    toggle: !!document.querySelector('#cusage .cusage-toggle'),
    expanded: document.querySelector('#cusage .cusage-toggle')?.getAttribute('aria-expanded'),
    empty: !!document.querySelector('#cusage .u-empty'),
    ctxBtn: !!document.querySelector('.ctx-manage-btn'),
    ctxInComposer: !!document.querySelector('#cbarRight .ctx-manage-btn'),
    detailWord: /详情|收起/.test(document.querySelector('#cusage .cusage-toggle')?.textContent ?? ''),
    extraInUsage: !!document.querySelector('#cusage .u-more, #cusage .ctx-manage-btn'),
    fixedHeight: Math.round(document.querySelector('#cusage')?.getBoundingClientRect().height ?? 0),
  })`);
  const usageData = JSON.parse(usage);
  console.log(`${usageData.toggle && usageData.expanded === 'false' && usageData.empty && usageData.ctxBtn && usageData.ctxInComposer ? '通过' : '失败'}  用量区默认一行提示（无固定空白），上下文入口在输入卡`);
  if (!(usageData.toggle && usageData.expanded === 'false' && usageData.empty && usageData.ctxBtn && usageData.ctxInComposer)) failed = true;
  console.log(`${!usageData.detailWord && !usageData.extraInUsage ? '通过' : '失败'}  用量行没有「详情」文字或独立按钮（整条可点）`);
  if (usageData.detailWord || usageData.extraInUsage) failed = true;
  const usageDetail = JSON.parse(await memberPage.evaluate(`(() => {
    const node = document.querySelector('#cusage');
    node.querySelector('.cusage-toggle')?.click();
    const detail = node.querySelector('.cusage-detail');
    const titles = [...detail.querySelectorAll('.ud-title')].map((n) => n.textContent);
    return JSON.stringify({ hidden: detail?.hidden, titles, text: detail?.textContent ?? '', expanded: node.querySelector('.cusage-toggle')?.getAttribute('aria-expanded') });
  })()`));
  const detailOk = usageDetail.hidden === false && usageDetail.expanded === 'true'
    && ['本轮用量', '会话累计', '上下文与压缩', '响应性能', '费用'].every((title) => usageDetail.titles.includes(title))
    && /会话/.test(usageDetail.text) && /费用/.test(usageDetail.text);
  console.log(`${detailOk ? '通过' : '失败'}  用量详情可点击展开并按五类组织（${usageDetail.titles.join('、')}）`);
  if (!detailOk) failed = true;
  await memberPage.evaluate(`document.querySelector('#cusage .cusage-toggle')?.click()`);
  // 空正文与省略号修复：空 Assistant 记录不生成空白正文/气泡，正文容器都有真实内容
  const blank = JSON.parse(await memberPage.evaluate(`JSON.stringify({
    emptyBodies: [...document.querySelectorAll('#transcript .a-body')].filter((n) => n.textContent.trim() === '').length,
    bodies: document.querySelectorAll('#transcript .a-body').length,
    gapNotes: document.querySelectorAll('#transcript .gap-note').length,
  })`));
  console.log(`${blank.emptyBodies === 0 && blank.bodies >= 1 ? '通过' : '失败'}  空正文不生成 .a-body（${blank.bodies} 个正文容器，0 空）`);
  if (!(blank.emptyBodies === 0 && blank.bodies >= 1)) failed = true;
  console.log(`${blank.gapNotes >= 1 ? '通过' : '失败'}  没有有效回答的轮次有说明（${blank.gapNotes} 处）`);
  if (blank.gapNotes < 1) failed = true;
  // 上下文管理弹窗：打开 → 显示状态 → Esc 关闭
  const ctxModal = JSON.parse(await memberPage.evaluate(`(async () => {
    document.querySelector('.ctx-manage-btn')?.click();
    await new Promise((r) => setTimeout(r, 500));
    const modal = document.querySelector('.ctx-modal');
    const text = modal?.textContent ?? '';
    const open = !!modal && /上下文管理/.test(text) && /保留的原文/.test(text) && /自动压缩/.test(text);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    return JSON.stringify({ open, closed: !document.querySelector('.ctx-modal') });
  })()`));
  console.log(`${ctxModal.open && ctxModal.closed ? '通过' : '失败'}  上下文管理弹窗可打开（状态可读）且 Esc 可关闭`);
  if (!(ctxModal.open && ctxModal.closed)) failed = true;
  const scroll = await memberPage.evaluate(`(async () => { await new Promise((r) => setTimeout(r, 800)); const box = document.querySelector('#scroll'); return JSON.stringify({ top: box?.scrollTop ?? -1, arrow: document.querySelector('#tobottom')?.classList.contains('on') ?? false }); })()`);
  const scrollData = JSON.parse(scroll);
  console.log(`${scrollData.top < 20 ? '通过' : '失败'}  打开长会话不自动滚到底（scrollTop=${scrollData.top}）`);
  if (scrollData.top >= 20) failed = true;
  console.log(`${scrollData.arrow ? '通过' : '失败'}  右下角箭头提示还有内容`);
  if (!scrollData.arrow) failed = true;
  const gap = await memberPage.evaluate(`document.querySelectorAll('.gap-note').length`);
  console.log(`${gap >= 1 ? '通过' : '失败'}  断掉的轮次有提示（${gap} 处）`);
  if (gap < 1) failed = true;
  const centralPlan = await memberPage.evaluate(`JSON.stringify({ toggle: !!document.querySelector('#planToggle'), side: document.querySelector('.side-top .m')?.textContent ?? '' })`);
  const centralPlanData = JSON.parse(centralPlan);
  console.log(`${!centralPlanData.toggle ? '通过' : '失败'}  中央委员界面没有研究规划入口`);
  if (centralPlanData.toggle) failed = true;
  console.log(`${/中央委员/.test(centralPlanData.side) ? '通过' : '失败'}  中央委员身份清晰显示（${centralPlanData.side}）`);
  if (!/中央委员/.test(centralPlanData.side)) failed = true;
  await memberPage.close();

  // 特派委员：研究规划入口 + 阶段切换 + 权限档位设置
  const dispatchedUrl = `http://127.0.0.1:${port}/member/${dispatched.id}?session=${dispatchedSession.id}`;
  const dispatchedPage = await openPage(browser, dispatchedUrl, { timeoutMs: 15000 });
  const dispatchedBoot = await dispatchedPage.evaluate(`(async () => {
    for (let i = 0; i < 100; i += 1) {
      if (document.querySelector('#head')?.innerText.includes('特派烟测')) break;
      await new Promise((r) => setTimeout(r, 120));
    }
    const toggle = document.querySelector('#planToggle');
    const ctxBtn = document.querySelector('.ctx-manage-btn');
    const side = document.querySelector('.side-top .m')?.textContent ?? '';
    if (!toggle) return JSON.stringify({ ok: false, hasToggle: false, side });
    // 上下文按钮在「研究规划」左侧（同一行，不遮挡）
    const ctxRect = ctxBtn?.getBoundingClientRect();
    const planRect = toggle.getBoundingClientRect();
    const ctxLeftOfPlan = ctxRect ? ctxRect.right <= planRect.left + 1 : false;
    toggle.click();
    await new Promise((r) => setTimeout(r, 250));
    const stage = document.querySelector('#researchStageToggle');
    const label = document.querySelector('#planToggle')?.textContent ?? '';
    if (!stage) return JSON.stringify({ ok: false, hasToggle: true, hasStage: false, side, label, ctxLeftOfPlan });
    stage.click();
    await new Promise((r) => setTimeout(r, 300));
    const stageAfter = document.querySelector('#researchStageToggle')?.textContent ?? '';
    return JSON.stringify({ ok: true, hasToggle: true, hasStage: true, side, label, stageBefore: stage.textContent, stageAfter, ctxLeftOfPlan });
  })()`, { timeoutMs: 15000 });
  const dInfo = JSON.parse(dispatchedBoot);
  console.log(`${dInfo.hasToggle && dInfo.hasStage && /研究规划/.test(dInfo.label ?? '') ? '通过' : '失败'}  特派委员显示研究规划并区分研究/规划阶段（${dInfo.label ?? ''} / ${dInfo.stageBefore ?? ''} → ${dInfo.stageAfter ?? ''}）`);
  if (!(dInfo.hasToggle && dInfo.hasStage)) failed = true;
  console.log(`${dInfo.ctxLeftOfPlan ? '通过' : '失败'}  「上下文」按钮在「研究规划」按钮左侧`);
  if (!dInfo.ctxLeftOfPlan) failed = true;
  console.log(`${/特派委员/.test(dInfo.side ?? '') && /受限/.test(dInfo.side ?? '') ? '通过' : '失败'}  特派委员显示类型与权限档位（${dInfo.side ?? ''}）`);
  if (!(/特派委员/.test(dInfo.side ?? '') && /受限/.test(dInfo.side ?? ''))) failed = true;
  const planState = await (await fetch(`http://127.0.0.1:${port}/api/members/${dispatched.id}/sessions/${dispatchedSession.id}/research-plan`)).json();
  console.log(`${planState.researchPlan?.phase === 'planning' ? '通过' : '失败'}  研究规划阶段状态已持久化（phase=${planState.researchPlan?.phase}）`);
  if (planState.researchPlan?.phase !== 'planning') failed = true;
  await dispatchedPage.close();

  // 设置页：权限档位 UI 与真实持久化切换（受限 → 用户权限，不触发 UAC）
  const settingsUrl = `http://127.0.0.1:${port}/member/${dispatched.id}/settings#dispatch`;
  const settingsPage = await openPage(browser, settingsUrl, { timeoutMs: 15000 });
  const permUi = await settingsPage.evaluate(`(async () => {
    for (let i = 0; i < 100; i += 1) {
      if (document.body.innerText.includes('持久权限档位')) break;
      await new Promise((r) => setTimeout(r, 120));
    }
    const buttons = [...document.querySelectorAll('.kindpick button')].map((b) => b.textContent.trim());
    const hasAll = ['受限', '用户权限', '管理员权限'].every((label) => buttons.some((t) => t.includes(label)));
    const userBtn = [...document.querySelectorAll('.kindpick button')].find((b) => b.textContent.includes('用户权限') && !b.textContent.includes('受限'));
    if (!userBtn) return JSON.stringify({ ok: false, hasAll, buttons });
    userBtn.click();
    const check = document.querySelector('label.check input[type=checkbox]');
    if (check) check.click();
    const apply = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('应用权限档位'));
    if (!apply) return JSON.stringify({ ok: false, hasAll, buttons, noApply: true, checked: check?.checked ?? null });
    const checkedBefore = check?.checked ?? null;
    apply.click();
    for (let i = 0; i < 80; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      if (document.body.innerText.includes('当前档位：用户权限')) return JSON.stringify({ ok: true, hasAll, buttons, text: '当前档位：用户权限' });
    }
    const resp = await fetch('/api/members/${dispatched.id}').then((r) => r.json()).catch((e) => ({ error: String(e) }));
    return JSON.stringify({ ok: false, hasAll, buttons, checkedBefore, toast: document.querySelector('#toast')?.textContent ?? '', perm: resp.permissionLevel, body: document.body.innerText.slice(0, 300) });
  })()`, { timeoutMs: 20000 });
  const permData = JSON.parse(permUi);
  console.log(`${permData.ok && permData.hasAll ? '通过' : '失败'}  设置页权限档位展示并切换到用户权限（${permData.ok ? 'ok' : JSON.stringify({ ok: permData.ok, hasAll: permData.hasAll, checkedBefore: permData.checkedBefore, toast: permData.toast, perm: permData.perm, body: permData.body })}）`);
  if (!(permData.ok && permData.hasAll)) failed = true;
  const afterSwitch = await (await fetch(`http://127.0.0.1:${port}/api/members/${dispatched.id}`)).json();
  console.log(`${afterSwitch.permissionLevel === 'user' && afterSwitch.executionEnvironment?.state === 'ready' ? '通过' : '失败'}  权限档位持久化且显示执行环境状态（${afterSwitch.permissionLevel}/${afterSwitch.executionEnvironment?.state}）`);
  if (!(afterSwitch.permissionLevel === 'user' && afterSwitch.executionEnvironment?.state === 'ready')) failed = true;
  await settingsPage.close();

  // 统计页
  const statsUrl = `http://127.0.0.1:${port}/stats`;
  const statsPage = await openPage(browser, statsUrl, { timeoutMs: 15000 });
  const totals = await statsPage.evaluate(`(async () => {
    if (!document.querySelector('#totals')?.innerText.includes('共')) {
      try { await import('/assets/stats.js'); } catch (e) { return 'import failed: ' + e.message; }
    }
    for (let i = 0; i < 100; i += 1) {
      if (document.querySelector('#totals')?.innerText.includes('共')) return document.querySelector('#totals').innerText.trim();
      await new Promise((r) => setTimeout(r, 120));
    }
    return 'still blank';
  })()`, { timeoutMs: 15000 });
  const statsOk = typeof totals === 'string' && totals.includes('共');
  console.log(`${statsOk ? '通过' : '失败'}  统计页渲染：${String(totals).slice(0, 60)}`);
  if (!statsOk) failed = true;
  await statsPage.close();
} catch (error) {
  if (browserUnavailable) {
    console.log(`浏览器验收未完成：${browserUnavailable.message}`);
    process.exitCode = 2;
  } else {
    console.error(`冒烟失败：${error.message}`);
    failed = true;
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  server.kill();
  await fsp.rm(home, { recursive: true, force: true }).catch(() => {});
}
if (failed) process.exitCode = 1;
