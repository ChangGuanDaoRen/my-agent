// 切换会话时实时区（live）必须按会话隔离：
//   12-19 13:18 实测：刷新后点「＋ 新会话」，空「新会话」页的正文区显示着另一个会话（正跑着的
//   上一会话，例如 `s-example-0001`）的工具行，输入区还显示「运行中」和停止按钮——因为 renderTranscript 的 keepLive
//   无条件保留上一段 live，而 live 没有记它属于哪个会话。
// 本测为源码级断言；真实渲染由浏览器验收。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const member = fs.readFileSync(path.join(ROOT, 'public/assets/member.js'), 'utf8');

test('live 记录 sessionId：sendTurn 与 ensurePassiveLive 两处都要写', () => {
  const makers = member.match(/live = \{ sessionId: currentSession\?\.id \?\? '', turn, steps, body/g) ?? [];
  assert.equal(makers.length, 2, `两处创建 live 都要带 sessionId，实际匹配到 ${makers.length} 处`);
});

test('renderTranscript：live 属于别的会话时丢掉，不挂到新会话下面', () => {
  const idx = member.indexOf('if (live && live.sessionId !== currentSession?.id) live = null;');
  assert.ok(idx > -1, '要有按会话清理 live 的判断');
  const beforeKeep = member.indexOf('const keepLive = live;');
  assert.ok(idx < beforeKeep, '清理必须发生在 keepLive 之前');
  // 丢掉 live 之后走原来的重置分支：live=null 并清空 liveState（工具数/耗时等不串到新会话）。
  const after = member.slice(beforeKeep, beforeKeep + 400);
  assert.match(after, /if \(!keepLive\) \{\s*live = null;/);
  assert.match(after, /liveState\.toolCalls = 0;/);
});

test('切回正在跑的会话时仍会重建被动实时并重画发送键', () => {
  assert.match(member, /if \(!streaming && !live && currentSession\?\.running\) ensurePassiveLive\(\);/);
  assert.match(member, /function turnRunning\(\) \{[^}]*Boolean\(streaming \|\| live\)/);
});
