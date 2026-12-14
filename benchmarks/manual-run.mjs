#!/usr/bin/env node
// 真实模型小样本：用当前默认模型跑两个任务，记录耗时、请求、工具、token。
// 会消耗真实 API 费用，手动跑，不进 CI。用法：node benchmarks/manual-run.mjs
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadModel } from '../kernel/model.mjs';
import { runTurn } from '../kernel/agent.mjs';

const tasks = [
  {
    id: 'answer',
    title: '单轮回答',
    text: '只回复两个字：收到',
    tools: false,
  },
  {
    id: 'read',
    title: '读文件后回答',
    text: `用 read 工具读 C:/central/temp/ui-real.txt，然后只回答文件里的字数（不要解释，不要猜，读完再答）。`,
    tools: true,
  },
];

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-manual-'));
const memberDir = path.join(home, 'member');
await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
let llm;
try {
  llm = loadModel({ model: { provider: 'work-hub', model: 'deepseek-v4.1-flash' } });
} catch (error) {
  console.error(`读不到模型配置：${error.message}`);
  process.exit(2);
}
console.log(`模型：${llm.model}（${llm.baseUrl}）`);

const results = [];
for (const task of tasks) {
  const events = [];
  const started = Date.now();
  let error = '';
  let text = '';
  const tools = task.tools ? [{
    name: 'read',
    description: '读文件',
    parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
    execute: async (args) => {
      try { return await fs.readFile(String(args.file_path), 'utf8'); } catch (cause) { return `READ_FAILED:${cause.message}`; }
    },
  }] : [];
  try {
    text = await runTurn({
      member: { id: 'm-manual', name: '手动评测' },
      memberDir,
      sessionId: `s-${task.id}`,
      text: task.text,
      emit: (event) => events.push(event),
      llm,
      runtime: { tools, stats: { mcpMs: 0 }, close() {} },
    });
  } catch (cause) {
    error = String(cause?.message ?? cause);
  }
  const final = events.find((event) => event.type === 'final') ?? {};
  const toolCalls = events.filter((event) => event.type === 'tool_result').length;
  results.push({
    id: task.id,
    title: task.title,
    ok: error === '',
    error,
    text: text.slice(0, 80),
    ms: Date.now() - started,
    firstTokenMs: final.firstTokenMs ?? null,
    requests: events.filter((event) => event.type === 'status' && event.phase === 'step_start').length,
    toolCalls,
    tokens: final.turnUsage?.total_tokens ?? null,
  });
}

console.log('');
console.log('任务'.padEnd(10), '结果'.padEnd(6), '耗时'.padEnd(8), '首字'.padEnd(8), '请求'.padEnd(5), '工具'.padEnd(4), 'token');
for (const item of results) {
  console.log(item.id.padEnd(10), (item.ok ? '通过' : '失败').padEnd(6), `${item.ms}ms`.padEnd(8), `${item.firstTokenMs ?? '-'}ms`.padEnd(8), String(item.requests).padEnd(5), String(item.toolCalls).padEnd(4), String(item.tokens ?? '-'));
  if (item.text) console.log('  回答：', item.text.replace(/\n/g, ' '));
  if (!item.ok) console.log('  错误：', item.error);
}
await fs.writeFile(path.join(path.dirname(fileURLToPath(import.meta.url)), 'manual-last-run.json'), JSON.stringify({ at: new Date().toISOString(), model: llm.model, results }, null, 2), 'utf8');
await fs.rm(home, { recursive: true, force: true }).catch(() => {});
