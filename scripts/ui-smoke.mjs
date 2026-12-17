#!/usr/bin/env node
// 界面冒烟：临时 MY_AGENT_HOME + 一个空委员 + 无头 Edge（CDP），检查委员页与 /stats 能渲染。
// 不需要真实模型、不碰用户数据；改面板后先跑这个再谈「完成」。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort, launchBrowser, openPage } from './cdp.mjs';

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

  browser = await launchBrowser({ timeoutMs: 15000 });

  // 委员页
  const memberUrl = `http://127.0.0.1:${port}/member/${member.id}?session=${longSession.id}`;
  const memberPage = await openPage(browser, memberUrl, { timeoutMs: 15000 });
  const booted = await memberPage.evaluate(`(async () => {
    if (!document.querySelector('#head')?.innerText.includes('冒烟委员')) {
      try { await import('/assets/member.js'); } catch (e) { return 'import failed: ' + e.message; }
    }
    for (let i = 0; i < 100; i += 1) {
      if (document.querySelector('#head')?.innerText.includes('冒烟委员')) return 'ready';
      await new Promise((r) => setTimeout(r, 120));
    }
    return 'still blank: ' + (document.querySelector('#head')?.innerText ?? '');
  })()`, { timeoutMs: 15000 });
  console.log(`${booted === 'ready' ? '通过' : '失败'}  委员页渲染：${booted}`);
  if (booted !== 'ready') failed = true;
  const shell = await memberPage.evaluate(`JSON.stringify({queueRow: !!document.querySelector('#queueRow'), input: !!document.querySelector('#input'), liveSay: !!document.querySelector('#liveSay'), liveTools: !!document.querySelector('#liveTools'), liveNote: !!document.querySelector('#liveNote'), primary: document.querySelector('#primary')?.title ?? ''})`);
  const shellData = JSON.parse(shell);
  console.log(`${shellData.queueRow ? '通过' : '失败'}  输入区与队列行`);
  if (!shellData.queueRow || !shellData.input) failed = true;
  console.log(`${shellData.liveSay ? '通过' : '失败'}  顶部三行旁白区存在`);
  if (!shellData.liveSay) failed = true;
  console.log(`${shellData.liveTools || shellData.liveNote ? '失败' : '通过'}  顶部只留旁白（没有工具流水与提示行）`);
  if (shellData.liveTools || shellData.liveNote) failed = true;
  const liveStyle = JSON.parse(await memberPage.evaluate(`(() => { const box = document.querySelector('#liveSay'); const css = getComputedStyle(box); return JSON.stringify({ font: css.fontSize, height: box.getBoundingClientRect().height, blank: /\\n\\s*\\n/.test(box.textContent ?? '') }); })()`));
  console.log(`${liveStyle.font === '17px' && liveStyle.height >= 80 ? '通过' : '失败'}  旁白与正文同字号、三行区变高（${liveStyle.font} / ${Math.round(liveStyle.height)}px）`);
  if (!(liveStyle.font === '17px' && liveStyle.height >= 80)) failed = true;
  console.log(`${liveStyle.blank ? '失败' : '通过'}  旁白没有空行分段`);
  if (liveStyle.blank) failed = true;
  const leftovers = JSON.parse(await memberPage.evaluate(`(() => { const body = document.querySelector('.think-body'); const think = document.querySelector('.think'); return JSON.stringify({ metaButtons: document.querySelectorAll('#transcript .a-meta .a-copy').length, thinkArg: document.querySelectorAll('.think > summary .arg').length, thinkOpen: think ? think.open : null, thinkMax: body ? getComputedStyle(body).maxHeight : 'none' }); })()`));
  console.log(`${leftovers.metaButtons === 0 ? '通过' : '失败'}  消息底部不再有复制/路径/重跑按钮（${leftovers.metaButtons}）`);
  if (leftovers.metaButtons !== 0) failed = true;
  // 思考标题现在带「N 字」（不是原来的第一行省略预览），且默认收起
  console.log(`${leftovers.thinkArg >= 1 ? '通过' : '失败'}  思考标题带字数（${leftovers.thinkArg} 处）`);
  if (leftovers.thinkArg < 1) failed = true;
  console.log(`${leftovers.thinkOpen === false ? '通过' : '失败'}  思考默认收起（open=${leftovers.thinkOpen}）`);
  if (leftovers.thinkOpen !== false) failed = true;
  const thinkExpand = JSON.parse(await memberPage.evaluate(`(() => {
    const think = document.querySelector('.think');
    if (!think) return JSON.stringify({ ok: false });
    think.open = true;
    const body = think.querySelector('.think-body');
    return JSON.stringify({ ok: true, text: (body?.textContent ?? '').length, max: getComputedStyle(body).maxHeight });
  })()`));
  console.log(`${thinkExpand.ok && thinkExpand.text > 20 ? '通过' : '失败'}  展开后能看到完整思考（${thinkExpand.text} 字）`);
  if (!(thinkExpand.ok && thinkExpand.text > 20)) failed = true;
  // 用量行改成「只留 1–3 个读数」，其余细节收进 title（悬停可见）
  const usage = await memberPage.evaluate(`JSON.stringify({ parts: document.querySelectorAll('#cusage .u').length, hasAll: !!document.querySelector('#cusage .u-all'), title: document.querySelector('#cusage')?.title ?? '' })`);
  const usageData = JSON.parse(usage);
  console.log(`${usageData.hasAll && usageData.parts >= 1 && usageData.parts <= 3 ? '通过' : '失败'}  用量行只留关键读数（${usageData.parts} 段）`);
  if (!(usageData.hasAll && usageData.parts >= 1 && usageData.parts <= 3)) failed = true;
  // 没有用量读数时 title 只会有「还没有用量读数」+ 压缩说明两项，两行即可
  const detailInTitle = /自动压缩/.test(usageData.title) && (usageData.title.split('\n').length >= 2);
  console.log(`${detailInTitle ? '通过' : '失败'}  用量细节收进悬停说明（${usageData.title.split('\n').length} 行）`);
  if (!detailInTitle) failed = true;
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
    const side = document.querySelector('.side-top .m')?.textContent ?? '';
    if (!toggle) return JSON.stringify({ ok: false, hasToggle: false, side });
    toggle.click();
    await new Promise((r) => setTimeout(r, 250));
    const stage = document.querySelector('#researchStageToggle');
    const label = document.querySelector('#planToggle')?.textContent ?? '';
    if (!stage) return JSON.stringify({ ok: false, hasToggle: true, hasStage: false, side, label });
    stage.click();
    await new Promise((r) => setTimeout(r, 300));
    const stageAfter = document.querySelector('#researchStageToggle')?.textContent ?? '';
    return JSON.stringify({ ok: true, hasToggle: true, hasStage: true, side, label, stageBefore: stage.textContent, stageAfter });
  })()`, { timeoutMs: 15000 });
  const dInfo = JSON.parse(dispatchedBoot);
  console.log(`${dInfo.hasToggle && dInfo.hasStage && /研究规划/.test(dInfo.label ?? '') ? '通过' : '失败'}  特派委员显示研究规划并区分研究/规划阶段（${dInfo.label ?? ''} / ${dInfo.stageBefore ?? ''} → ${dInfo.stageAfter ?? ''}）`);
  if (!(dInfo.hasToggle && dInfo.hasStage)) failed = true;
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
  console.error(`冒烟失败：${error.message}`);
  failed = true;
} finally {
  if (browser) await browser.close().catch(() => {});
  server.kill();
  await fsp.rm(home, { recursive: true, force: true }).catch(() => {});
}
if (failed) process.exitCode = 1;
