#!/usr/bin/env node
// 基准前后对比：先 `node benchmarks/run.mjs --save` 存一份基线，改完再跑一次，然后跑本脚本。
// 只比较同一批场景的读数，不跨机器、不跨场景解释。
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const baselineFile = path.join(HERE, 'baseline.json');
const currentFile = path.join(HERE, 'last-run.json');

async function load(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

const baseline = await load(baselineFile);
const current = await load(currentFile);
if (!baseline) {
  console.error(`没有基线：先跑 node benchmarks/run.mjs --save（生成 ${baselineFile}）`);
  process.exit(2);
}
if (!current) {
  console.error('没有当前结果：先跑 node benchmarks/run.mjs');
  process.exit(2);
}

const byId = new Map((baseline.results ?? []).map((item) => [item.id, item]));
const round = (value) => Math.round(value * 10) / 10;
const sign = (value) => (value > 0 ? `+${value}` : String(value));

console.log(`基线：${baseline.at ?? '未知时间'}`);
console.log(`当前：${current.at ?? '未知时间'}`);
console.log('');
console.log('场景'.padEnd(14), '通过'.padEnd(8), '耗时变化'.padEnd(12), '请求变化'.padEnd(10), '工具变化'.padEnd(8), 'token 变化');
let regressions = 0;
for (const item of current.results ?? []) {
  const before = byId.get(item.id);
  if (!before) { console.log(item.id.padEnd(14), '（基线里没有）'); continue; }
  const dMs = item.ms - before.ms;
  const dReq = item.requests - before.requests;
  const dTools = item.tools - before.tools;
  const dTokens = item.tokens - before.tokens;
  if (before.ok && !item.ok) regressions += 1;
  console.log(
    item.id.padEnd(14),
    `${item.ok ? '通过' : '失败'}/${before.ok ? '通过' : '失败'}`.padEnd(8),
    `${sign(dMs)}ms`.padEnd(12),
    sign(dReq).padEnd(10),
    sign(dTools).padEnd(8),
    sign(dTokens),
  );
}
if (regressions > 0) {
  console.log('');
  console.log(`回归：${regressions} 个场景从通过变成失败`);
  process.exitCode = 1;
}
