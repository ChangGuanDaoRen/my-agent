// 侧栏与头部的四处界面修复的源码级回归（12-19 截图发现）：
//   1. 空会话（「新会话」，messageCount=0）不再进侧栏列表（当前会话与运行中的除外）—— 11 个同名空会话把真会话挤下去；
//   2. 侧栏卡头 .side-top 不再写死 height:60 裁掉名字，简介截断出省略号；
//   3. 权限/模型/环境分开包 nowrap span，模型名不再被拆两截；
//   4. 面包屑文字包 .crumb-text 出省略号，不再硬切会话名。
// 真实渲染由浏览器验收，本测试只锁代码形状。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('空会话不进侧栏列表（当前会话 / 运行中除外）', () => {
  const member = read('public/assets/member.js');
  assert.match(member, /const isEmptySession = \(session\) => \(session\.messageCount \?\? session\.transcript\?\.length \?\? 0\) === 0/);
  assert.match(member, /\.filter\(\(session\) => !isEmptySession\(session\) \|\| session\.id === currentSession\?\.id \|\| session\.running \|\| session\.queued\)/);
  // 过滤后的列表为空时仍要有提示（不能拿 member.sessions.length 判断）。
  assert.match(member, /if \(!ordered\.length\) list\.append\(el\('div', 'empty-note'/);
  assert.doesNotMatch(member, /if \(!member\.sessions\.length\) list\.append\(el\('div', 'empty-note'/);
});

test('侧栏卡头不再写死 60 高、名字过长有省略号', () => {
  const css = read('public/assets/shell.css');
  const topStart = css.indexOf('.side-top {');
  const rawTopRule = css.slice(topStart, css.indexOf('}', topStart) + 1);
  const topRule = rawTopRule.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(topRule, /min-height:\s*60px/);
  assert.doesNotMatch(topRule, /(^|[^-])height:\s*60px/);
  assert.match(css, /\.side-top \.n \{[^}]*text-overflow:\s*ellipsis/);
});

test('侧栏卡头只显示委员名称：头像方块、权限、模型、执行环境、简介全都不渲染', () => {
  const member = read('public/assets/member.js');
  const css = read('public/assets/shell.css');
  const sideStart = member.indexOf('function renderSide()');
  const sideTop = member.slice(sideStart, member.indexOf('side.append(top);', sideStart));
  assert.match(sideTop, /top\.append\(el\('div', 'n', member\.name\)\)/);
  // 卡头里不能再有头像方块、权限/模型/环境/简介。
  assert.doesNotMatch(sideTop, /\bmark\b/);
  assert.doesNotMatch(sideTop, /permissionLabelOf/);
  assert.doesNotMatch(sideTop, /member\.model\?\.model|member\.model\.model/);
  assert.doesNotMatch(sideTop, /执行环境就绪|提升环境已启动/);
  assert.doesNotMatch(sideTop, /member\.tagline/);
  assert.match(css, /\.side-top \.n \{[^}]*font-size:\s*20px[^}]*text-overflow:\s*ellipsis/, '名称字号放大（12-19 委员长要求）');
  // 旧写法（拼成一整行字符串）不能再回来。
  assert.doesNotMatch(member, /el\('div', 'm', `\$\{permissionLabelOf\(member\)\} · \$\{member\.model\.model\}/);
});

test('面包屑文字包 crumb-text 出省略号，保留 title 与既有文案', () => {
  const member = read('public/assets/member.js');
  const css = read('public/assets/shell.css');
  assert.match(member, /const hereText = `\$\{member\.name\} · \$\{currentSession \? displaySessionTitle\(currentSession\) : '未选会话'\}`/);
  assert.match(member, /here\.append\(el\('span', 'crumb-text', hereText\)\)/);
  assert.match(member, /here\.title = hereText/);
  assert.match(css, /\.crumb \.crumb-text \{[^}]*text-overflow:\s*ellipsis/);
  assert.match(css, /\.crumb\.now \{[^}]*max-width:\s*min\(640px, 62vw\)/);
});
