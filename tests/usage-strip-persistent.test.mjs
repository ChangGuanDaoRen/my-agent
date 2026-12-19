// 底部用量条「一直完整显示」（12-19 委员长：截图的残行「本会话 146.38M 耗时 4.1s」上一边去，
// 底部一直按完整行显示：输入/输出/缓存/上下文/本会话/本轮/耗时/首字/工具）。
// 残行来源有两处：
//   1) 运行中新一轮还没拿到用量（刚发消息/等首字）：usageSummaryData 用空 turnUsage，只剩 本会话+耗时；
//   2) 最近一轮没读数（失败/停止）：renderTranscript 的 lastMetaItem 取到「只有 durationMs」的那轮。
// 修法：两处都退回「上一轮有读数的完整数据」，直到新数据到达才整体切换（不混搭新旧）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const src = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'member.js'), 'utf8');

const summaryStart = src.indexOf('function usageSummaryData(running) {');
const summaryEnd = src.indexOf('function usageDetailGroups(running) {');
const summary = src.slice(summaryStart, summaryEnd);
const detailStart = summaryEnd;
const detailEnd = src.indexOf('function paintUsage() {');
const detail = src.slice(detailStart, detailEnd);

test('usageSummaryData：运行中本轮还没读数时退回上一轮完整读数（liveTurn 标志）', () => {
  assert.match(summary, /const liveTurn = Boolean\(running\) && n\(liveState\.turnUsage\?\.total_tokens\) > 0;/);
  assert.match(summary, /const turn = liveTurn \? liveState\.turnUsage : liveState\.usageTotal;/);
  // 耗时/首字/工具与 turn 用同一个 liveTurn 判断：不会出现「旧用量 + 新耗时」混搭，也不出现只有本会话+耗时。
  assert.match(summary, /const elapsed = liveTurn\s*\?\s*\(liveState\.turnStartedAt \? Date\.now\(\) - liveState\.turnStartedAt : null\)\s*:\s*\(Number\.isFinite\(meta\.durationMs\) \? meta\.durationMs : null\);/);
  assert.match(summary, /const firstToken = liveTurn \? liveState\.firstTokenMs : \(Number\.isFinite\(meta\.firstTokenMs\)/);
  assert.match(summary, /const toolSteps = liveTurn \? liveState\.toolCalls : \(Number\.isFinite\(meta\.toolCalls\)/);
  assert.match(summary, /return \{ items, turn, session, meta, liveTurn \};/);
  // 旧写法（running 直接决定 turn）不能回来。
  assert.doesNotMatch(summary, /const turn = running \? liveState\.turnUsage : liveState\.usageTotal;/);
});

test('usageDetailGroups 的性能分组与摘要用同一个 liveTurn', () => {
  assert.match(detail, /const \{ turn, session, meta, liveTurn \} = data;/);
  assert.match(detail, /const elapsed = liveTurn/);
  assert.match(detail, /const ft = liveTurn \?/);
  assert.match(detail, /const steps = liveTurn \?/);
  assert.match(detail, /const tools = liveTurn \?/);
  assert.doesNotMatch(detail, /const elapsed = running/);
  assert.doesNotMatch(detail, /const ft = running/);
  assert.doesNotMatch(detail, /const steps = running/);
  assert.doesNotMatch(detail, /const tools = running/);
});

test('renderTranscript：最近一轮没读数时元信息跟着有读数的上一轮（不再出现只有本会话+耗时）', () => {
  assert.match(src, /const metaCandidate = \[\.\.\.assistants\]\.reverse\(\)\.find\(/);
  assert.match(src, /const lastMetaItem = withUsage \?\? withTotal \?\? metaCandidate;/);
});
