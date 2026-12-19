// 第八轮前端回归：队列 chip 取走即隐藏；刷新/断线后被动实时仍有停止入口且工具行不被重建清掉；重建不跳回顶部。
// 前端脚本没有构建步骤也没有 DOM 测试环境：沿用仓库既有做法做源码级断言（行为后端侧另有 API/内核测试覆盖）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const src = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'member.js'), 'utf8').replace(/\r\n?/g, '\n');

test('队列 chip：内核取走事件（steer_applied/followup_started）+ 工具/状态事件后节流刷新，空队列隐藏', () => {
  const handleStart = src.indexOf('function handle(event)');
  const handleHead = src.slice(handleStart, handleStart + 1200);
  assert.match(handleHead, /event\.type === 'steer_applied' \|\| event\.type === 'followup_started'/);
  assert.match(handleHead, /refreshQueueSoon\(true\)/, '取走事件要立刻刷新排队条');
  assert.match(handleHead, /event\.type === 'tool_pending' \|\| event\.type === 'tool_call' \|\| event\.type === 'tool_result' \|\| event\.type === 'status'/);
  assert.match(handleHead, /refreshQueueSoon\(\);/, '工具/状态事件后节流刷新');

  const refresh = src.slice(src.indexOf('function refreshQueueSoon('), src.indexOf('function renderQueueRow()'));
  assert.match(refresh, /const wait = 1000 - \(now - lastQueueCheck\)/, '节流 1 秒最多一次');
  assert.match(refresh, /loadQueue\(\)/);
  assert.match(refresh, /queueCheckTimer = setTimeout/, '节流窗口内的事件合并成一次');

  assert.match(src, /function setQueueItems\(items\)/, '队列列表写界面要比较签名，内容没变不重画');
  assert.match(src, /const signature = `\$\{currentSession\?\.id \?\? ''\}\|\$\{JSON\.stringify\(/);
  assert.match(src, /if \(signature === queueSignature\) return;/);
  assert.match(src, /if \(queueItems\.length === 0\) \{ row\.classList\.add\('hidden'\); return; \}/, '空队列必须隐藏');
});

test('停止入口：刷新/断线后（被动 live）发送键显示停止、点击/Esc//stop 都能停，不再只看 streaming', () => {
  assert.match(src, /function turnRunning\(\) \{\s*return Boolean\(streaming \|\| live\);\s*\}/);
  assert.match(src, /const busy = turnRunning\(\);/);
  assert.match(src, /primary\.append\(busy \? iconStop\(\) : iconArrow\(\)\)/);
  assert.match(src, /primary\.onclick = \(\) => \{ if \(turnRunning\(\)\) stopTurn\(\); else sendTurn\(\); \}/);
  assert.match(src, /if \(event\.key === 'Escape' && turnRunning\(\)\)/);
  assert.match(src, /if \(!turnRunning\(\)\) return toast\('当前没有在跑'\)/);
  assert.match(src, /if \(turnRunning\(\)\) \{\s*\/\/ 运行中 Enter=追加指令/, '被动实时按运行中处理：Enter 排队而不是发新轮');
  // 被动 live 建起来/结束时同步重画发送键
  const passive = src.slice(src.indexOf('function ensurePassiveLive()'), src.indexOf('function onTurn(message)'));
  assert.match(passive, /updateBusy\(\);/, '被动 live 创建后要重画发送键为停止');
  const onTurn = src.slice(src.indexOf('function onTurn(message)'), src.indexOf('// 先 load 再连'));
  assert.match(onTurn, /streaming = false;\s*live = null;\s*updateBusy\(\);/, 'done 后发送键要回到箭头');
  // POST 流收尾时先释放 live 再 updateBusy（否则正常结束那一刻还画成停止）
  const finallyBlock = src.slice(src.indexOf('  } finally {\n    streaming = false;'), src.indexOf('  if (!failure) {'));
  assert.ok(finallyBlock.indexOf('live = null;') >= 0 && finallyBlock.indexOf('live = null;') < finallyBlock.indexOf('updateBusy();'));
});

test('被动 live 不被 renderTranscript 重建清掉：历史在前、实时区接回最后', () => {
  const start = src.indexOf('async function renderTranscript(');
  const end = src.indexOf('/** 中断状态提示：进程被强杀后', start);
  const fn = src.slice(start, end);
  assert.doesNotMatch(fn, /box\.innerHTML = ''/, '重建前不能先清空 #transcript');
  assert.match(fn, /const keepLive = live;/, '保留正在跑的被动 live');
  assert.match(fn, /const out = document\.createDocumentFragment\(\);/, '新内容建在离线片段里');
  assert.match(fn, /const liveTurn = live\?\.turn \?\? null;/);
  assert.match(fn, /box\.replaceChildren\(out, liveTurn\)/, '历史在前、实时区在最后');
  assert.match(fn, /if \(liveTurn\?\.parentNode\) liveTurn\.remove\(\);/);
  assert.match(fn, /if \(!keepLive\) \{[\s\S]*?live = null;[\s\S]*?liveState\.toolCalls = 0;/, '只有没有 live 时才重置本轮运行态');
  assert.match(fn, /if \(!streaming && !live && currentSession\?\.running\) ensurePassiveLive\(\);/, 'running 时仍会建被动实时');
  assert.match(fn, /updateBusy\(\);/, '重建后同步发送键（停止/发送）');
  // 替换发生在数据到达之后（同一同步任务里替换 + 恢复 scrollTop，不暴露塌陷帧）
  const awaitIdx = fn.indexOf('const data = await api(');
  const replaceIdx = fn.indexOf('box.replaceChildren(out');
  assert.ok(awaitIdx > 0 && replaceIdx > awaitIdx, 'replaceChildren 必须在 fetch 之后');
});

test('重建不跳顶部也不自动滚：renderTranscript 只在进入会话时滚到底，其余按原比例恢复位置；paintUsage 重画不动 #scroll 也不抢焦点滚动', () => {
  const start = src.indexOf('async function renderTranscript(');
  const end = src.indexOf('/** 中断状态提示：进程被强杀后', start);
  const fn = src.slice(start, end);
  // 滚动只由进入页面时的 toBottom 触发；其余重建按原比例恢复，不往底部跳。
  assert.match(fn, /if \(toBottom\) scrollToBottom\(\);\s*else scrollBox\.scrollTop = prevRatio \* scrollBox\.scrollHeight;/);

  const paintStart = src.indexOf('function paintUsage() {');
  const paintEnd = src.indexOf('/* 上下文状态（/context）', paintStart);
  const paint = src.slice(paintStart, paintEnd);
  assert.match(paint, /const prevScrollTop = scrollBox \? scrollBox\.scrollTop : 0;/, '重画前记录 #scroll 位置');
  assert.match(paint, /if \(scrollBox && scrollBox\.scrollTop !== prevScrollTop\) scrollBox\.scrollTop = prevScrollTop;/, '重画后原样恢复');
  assert.match(paint, /toggle\.focus\(\{ preventScroll: true \}\)/, '恢复焦点不能把页面滚走');
  // 记录必须在清空之前、恢复必须在 append 之后
  assert.ok(paint.indexOf('const prevScrollTop') < paint.indexOf("node.innerHTML = ''"));
  assert.ok(paint.indexOf('scrollBox.scrollTop = prevScrollTop') > paint.indexOf('node.append(detail)'));
});
