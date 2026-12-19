// 滚动规则（12-19 委员长要求）：面板只在这三种情况自动滚到底——
//   1) 新进入一个会话页面（初次打开、侧栏切会话、新建/建好会话、复制分支、删会话后落到另一个）；
//   2) 在发送框发送消息；
//   3) 点输入卡里发送键左边的「↓」跳到底部按钮。
// 其他任何时刻（流式输出、思考刷新、工具行、轮次结束、断流重画 transcript）都不自动滚动；
// 上一版的「停到底部就跟随」机制（pinned / follow / nearBottom / scrollToBottom 跟随器 / watchHeights /
// 右下角「回到底部」浮动按钮）已经全部删除。
// 本测锁代码形状；真实渲染由浏览器验收。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n?/g, '\n');
const member = read('public/assets/member.js');
const settings = read('public/assets/settings.js');
const html = read('public/member.html');
const css = read('public/assets/shell.css');

test('上一版「停在底部就跟随」的机制不再回来', () => {
  for (const banned of [
    /\blet pinned\b/,
    /\bfunction nearBottom\b/,
    /\bfunction follow\(/,
    /\bfunction watchHeights\b/,
    /\bwatchHeights\(\)/,
    /\bfollow\(\)/,
    /\bpinned\s*=/,
    /nearBottom\(\)/,
    /classList\.(?:add|remove|toggle)\('on',\s*!?pinned\)/,
    /\$\(\s*'tobottom'\s*\)/,
    /id="tobottom"/,
    /\.tobottom\b/,
  ]) {
    assert.doesNotMatch(member, banned, `member.js 里仍有旧跟随逻辑：${banned}`);
  }
  assert.doesNotMatch(html, /tobottom/);
  assert.doesNotMatch(css, /\.tobottom\b/);
});

test('滚动只有 scrollToBottom 一个入口，调用点只在三类情况里', () => {
  // 只有一个定义，且实现只是把 #scroll 滚到底（加一帧补高）。
  assert.equal((member.match(/function scrollToBottom\(/g) ?? []).length, 1);
  const def = member.slice(member.indexOf('function scrollToBottom('), member.indexOf('let renderSeq = 0;'));
  assert.match(def, /box\.scrollTop = box\.scrollHeight;/);

  const calls = [...member.matchAll(/scrollToBottom\(\)/g)].map((m) => m.index);
  // 调用点：def 内部不算调用；一共 4 处调用——renderTranscript 的 toBottom 分支、sendTurn 发送时、
  // 跳到底部按钮 onclick。（def 里没有自调用）
  const callSites = calls.filter((idx) => !member.slice(idx - 12, idx + 20).includes('function scrollToBottom'));
  assert.equal(callSites.length, 3, `scrollToBottom() 只应有 3 个调用点，实际 ${callSites.length} 个`);

  const line = (idx) => member.slice(member.lastIndexOf('\n', idx) + 1, member.indexOf('\n', idx));
  const lines = callSites.map(line);
  assert.ok(lines.some((l) => /if \(toBottom\) scrollToBottom\(\)/.test(l)), '1) 进入会话（renderTranscript 的 toBottom）');
  assert.ok(lines.some((l) => /\$\('jumpBottom'\)\.onclick = \(\) => scrollToBottom\(\);/.test(l)), '3) 跳到底部按钮');
  const sendIdx = callSites.find((idx) => /^\s*scrollToBottom\(\);\s*$/.test(line(idx)) && member.slice(idx - 400, idx).includes('turn.hidden = true;'));
  assert.ok(sendIdx > 0, '2) 发送消息时滚一次（sendTurn 挂好实时区之后）');
});

test('流式输出不自动滚动：思考正文、工具步骤、实时区插入都不碰 scrollTop', () => {
  assert.doesNotMatch(member, /bodyNode\.scrollTop\s*=\s*bodyNode\.scrollHeight/);
  assert.doesNotMatch(member, /live\.steps\.scrollTop\s*=\s*live\.steps\.scrollHeight/);
  assert.doesNotMatch(member, /scroll\.scrollTop\s*=\s*scroll\.scrollHeight/);
  // handle(event)（实时事件处理）里不应出现滚动调用。
  const handle = member.slice(member.indexOf('function handle(event)'), member.indexOf('/* 会话累计：'));
  assert.doesNotMatch(handle, /scrollToBottom|scrollTop/);
});

test('进入会话页面时滚到底：初次 load、切会话、新建、复制分支都带 toBottom', () => {
  assert.match(member, /let renderSeq = 0;\nasync function renderTranscript\(\{ toBottom = false \} = \{\}\) \{/);
  assert.match(member, /async function load\(\{ transcript = true, state: refreshState = true, toBottom = false \} = \{\}\)/);
  assert.match(member, /if \(transcript\) renderTranscript\(\{ toBottom \}\);/);
  assert.match(member, /load\(\{ toBottom: true \}\)/, '初次打开页面');
  assert.match(member, /renderTranscript\(\{ toBottom: true \}\)/, '侧栏切会话');
  assert.ok((member.match(/load\(\{ state: false, toBottom: true \}\)/g) ?? []).length >= 3, '新建会话 / ensureSession / 复制分支 / 删会话后落到别的会话');
  // 非进入会话的重画仍按原比例保留位置，不滚到底。
  assert.match(member, /if \(toBottom\) scrollToBottom\(\);\s*else scrollBox\.scrollTop = prevRatio \* scrollBox\.scrollHeight;/);
  // 发送收尾、断流补画、轮次结束后的重画都不带 toBottom。
  for (const call of ['load({ transcript: !receivedDone, state: false })', 'load({ transcript: true, state: false })', 'load({ transcript: true }).catch(() => {})']) {
    assert.ok(member.includes(call), `应保留该调用：${call}`);
    assert.ok(!new RegExp(call.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '.{0,60}toBottom').test(member), `${call} 不应带 toBottom`);
  }
});

test('跳到底部按钮：放在发送框（.ccard）外面右边，与发送键同一水平线', () => {
  // 结构：.ccard-wrap 里先 .ccard（发送框），按钮是它的兄弟、在框外；不在 .cbar / 发送键旁边。
  const wrap = html.slice(html.indexOf('<div class="ccard-wrap">'), html.indexOf('<div class="cusage"'));
  const btnIdx = wrap.indexOf('id="jumpBottom"');
  assert.ok(btnIdx > 0, 'member.html 里要有 #jumpBottom');
  const before = wrap.slice(0, btnIdx);
  // 按钮之前只剩 .ccard-wrap 自己没关：.ccard / .cbar / left / right 都已闭合 → 按钮在发送框外、包裹层内。
  assert.equal((before.match(/<div\b/g) ?? []).length, (before.match(/<\/div>/g) ?? []).length + 1, '按钮必须在 .ccard 关闭之后（框外）');
  assert.ok(btnIdx > wrap.indexOf('id="cbarRight"') && !before.includes('id="jumpBottom"'));
  const composer = member.slice(member.indexOf('function renderComposer()'), member.indexOf('function renderPlanToggle()'));
  assert.doesNotMatch(composer, /jumpBottom|jump-bottom/, '按钮不是渲染在发送框里面的 cbar');
  assert.match(member, /\$\('jumpBottom'\)\.onclick = \(\) => scrollToBottom\(\);/);
  // 定位：绝对贴到 wrap 右边外面（left:100% + 8px），bottom 与发送键同高（发送键离卡底 8px + 1px 边框 = 9px）。
  const jumpRule = css.slice(css.indexOf('.jump-bottom {'), css.indexOf('.jump-bottom:hover'));
  assert.match(jumpRule, /position:\s*absolute/);
  assert.match(jumpRule, /left:\s*calc\(100% \+ 8px\)/);
  assert.match(jumpRule, /bottom:\s*9px/);
  assert.match(jumpRule, /width:\s*32px/);
  assert.match(jumpRule, /height:\s*32px/);
  assert.match(jumpRule, /border-radius:\s*999px/);
  const sendRule = css.slice(css.indexOf('.send {'), css.indexOf('.send:hover'));
  assert.match(sendRule, /width:\s*32px/);
  assert.match(sendRule, /height:\s*32px/);
  assert.match(css, /\.send, \.jump-bottom \{ width: 38px; height: 38px; \}/, '手机端同尺寸');
  assert.match(css, /\.ccard-wrap \{[^}]*max-width:\s*calc\(var\(--content\) \+ 32px\)/, '宽度与居中在包裹层');
  assert.doesNotMatch(css.slice(css.indexOf('.ccard {'), css.indexOf('.ccard textarea')), /max-width/, '.ccard 本身不再定宽');
  // 给框外按钮留右侧空间（桌面窄屏与手机端都要）。
  assert.match(css, /@media \(max-width: 1245px\) \{\s*\.composer \{ padding-right: 56px; \}/);
  assert.match(css, /手机端：发送框右边同样要留出[\s\S]*\.composer \{ padding-right: 56px; \}/);
});

test('全局设置运行日志重画不自动跟到底', () => {
  const fn = settings.slice(settings.indexOf('function renderLogs()'), settings.indexOf('$(\'reloadLog\').onclick'));
  assert.doesNotMatch(fn, /stuck\s*<\s*40/, '滚到底就跟随新行的逻辑要删掉');
  assert.doesNotMatch(fn, /pre\.scrollTop\s*=\s*pre\.scrollHeight/);
  assert.match(fn, /pre\.scrollTop = keepTop/, '只恢复原来的滚动位置');
});
