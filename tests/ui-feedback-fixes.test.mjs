// 面板交互修复的源码级回归：
//   P0-2 全局设置提供方「测试」按钮必须有常驻成功/失败提示（不能只靠 3.6 秒 toast）；
//   P1-1 空会话禁用/拦截「上下文」入口；
//   P1-2 已归档会话在列表里有可见文字标记；
//   P1-3 队列撤回限制写进 README 与前端提示，不假装后端能撤回已取走条目。
// 界面实际渲染由共享 Chrome 手工/冒烟验收（本测试只锁定代码与文档形状，不替代界面验收）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('P0-2：全局设置提供方测试结果写进卡片常驻提示，并在状态刷新后保留', () => {
  const settings = read('public/assets/settings.js');
  const css = read('public/assets/settings-page.css');
  assert.match(settings, /const providerTestNotes = new Map\(\)/, '要记住最近一次测试结果');
  assert.match(settings, /data-provider-note=/, '卡片里要有测试结果节点');
  assert.match(settings, /providerTestNotes\.set\(name, \{ text, ok \}\)/, '测试完成要更新结果');
  assert.match(settings, /providerTestNotes\.get\(name\)/, '重画卡片时要读回上次结果');
  assert.match(settings, /data-provider-note="\$\{CSS\.escape\(name\)\}"/, '测试函数要定位对应卡片的结果节点');
  assert.match(css, /\.provider-actions \.test-note\b/, '常驻提示要有可见样式');
  assert.match(css, /\.provider-actions \.test-note\.bad/, '失败样式要区分');
});

test('P1-1：空会话禁用上下文入口并有明确拦截提示；有消息后恢复', () => {
  const member = read('public/assets/member.js');
  assert.match(member, /function sessionHasContent\(session = currentSession\)/);
  assert.match(member, /ctxBtn\.disabled = !ctxReady/, '输入区按钮按会话是否有内容禁用');
  assert.match(member, /这个会话还没有内容：先发一条消息，再来管理上下文/, '空会话点击要有明确提示');
  assert.match(member, /空会话还没有上下文可管理；先发一条消息/, '禁用态 title/aria 要说明原因');
  // 发送后 messageCount 变化要经过 updateBusy 重新同步按钮状态。
  const updateBusy = member.slice(member.indexOf('function updateBusy()'), member.indexOf('async function ensureSession()'));
  assert.match(updateBusy, /ctxBtn\.disabled = !ctxReady/, 'updateBusy 要同步上下文按钮禁用状态');
});

test('P1-2：已归档会话在列表里有可见「已归档」标记', () => {
  const member = read('public/assets/member.js');
  const css = read('public/assets/shell.css');
  assert.match(member, /el\('span', 'arch-badge', '已归档'\)/, '归档行要有文字 badge');
  assert.match(member, /session\.archived/, '仅归档会话显示');
  assert.match(css, /\.side-item \.arch-badge\s*\{/, 'badge 要有样式');
});

test('P1-3：队列撤回限制写进文档，前端不谎称已取走的能撤回', () => {
  const member = read('public/assets/member.js');
  const readme = read('README.md');
  assert.match(readme, /运行中队列撤回限制/, 'README 已知边界要写清后端限制');
  assert.match(readme, /后端无法真正撤回已取走的条目/, '要明确说明后端语义没改');
  assert.match(member, /已经不在队列里（多半已被这一轮取走生效），撤不掉/, '前端提示保持诚实');
  assert.match(member, /if \(out\?\.removed\) toast\('已撤掉'\)/, '只有真删掉才说撤掉');
});

test('P0-3：前端收到空标题不提示已更新，如实提示失败并保留原标题', () => {
  const member = read('public/assets/member.js');
  assert.match(member, /const title = String\(out\?\.title \?\? ''\)\.trim\(\)/);
  assert.match(member, /if \(!title\) \{\s*toast\('生成标题失败：模型返回了空标题，原标题已保留'\)/);
  assert.doesNotMatch(member, /if \(out\?\.title\) toast\(`标题已更新：\$\{out\.title\}`\)/);
});

test('P1-4：界面读侧不显示污染的「空」标题，侧栏/头部/概览都走默认占位函数', () => {
  const member = read('public/assets/member.js');
  const overview = read('public/assets/overview.js');
  assert.match(member, /function displaySessionTitle\(session\)/);
  assert.match(member, /if \(raw === ''\) return '新会话'/);
  assert.match(member, /if \(raw === '空' && session\.titleSource !== 'manual' && session\.titleLocked !== true\) return '新会话'/);
  assert.match(member, /row\.append\(el\('span', 't', displaySessionTitle\(session\)\)\)/);
  assert.match(member, /currentSession \? displaySessionTitle\(currentSession\) : '未选会话'/);
  assert.match(overview, /function displaySessionTitle\(session\)/);
  assert.match(overview, /what\.textContent = displaySessionTitle\(session\)/);
});
