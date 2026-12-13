// 一轮的用量必须跨步累加：面板、落盘、今日统计都读 turnUsage。
// 回归点：以前只留最后一步的 usage，多步的一轮少记一到两个数量级（2026-12-13 实测 1.8～124 倍）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runTurn } from '../kernel/agent.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

const NL = String.fromCharCode(10);

/** 假模型：第一轮给一个工具调用，第二轮给正文。每个响应都带 usage。 */
function fakeModel() {
  let calls = 0;
  return http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      calls += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (calls === 1) {
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'mcp__probe__work', arguments: '{}' } }] } }],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 60 }, completion_tokens_details: { reasoning_tokens: 4 } },
        })}${NL}${NL}`);
        res.end(`data: [DONE]${NL}${NL}`);
        return;
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '好了' } }], usage: { prompt_tokens: 150, completion_tokens: 20, total_tokens: 170, prompt_tokens_details: { cached_tokens: 90 } } })}${NL}${NL}`);
      res.end(`data: [DONE]${NL}${NL}`);
    });
  });
}

test('runTurn：turnUsage 累加两步（含缓存与推理），usage 仍是最后一步', async () => {
  const server = fakeModel();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const memberDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-usage-'));
  dirs.push(memberDir);
  await fs.mkdir(path.join(memberDir, 'kernel'), { recursive: true });

  const events = [];
  const runtime = {
    tools: [{
      name: 'mcp__probe__work',
      description: '假装干一件活',
      parameters: { type: 'object', properties: {} },
      execute: async () => '干完了',
    }],
    stats: { mcpMs: 0, servers: [] },
    close() {},
  };

  try {
    await runTurn({
      member: { id: 'm1', name: '测试委员' },
      memberDir,
      sessionId: 's-usage',
      text: '干件事',
      emit: (event) => events.push(event),
      llm: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'fake' },
      runtime,
      mode: '',
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  const final = events.find((event) => event.type === 'final');
  assert.ok(final, '要有 final 事件');
  // 两步相加：prompt 100+150、completion 10+20、总数 110+170
  assert.equal(final.turnUsage.prompt_tokens, 250);
  assert.equal(final.turnUsage.completion_tokens, 30);
  assert.equal(final.turnUsage.total_tokens, 280);
  assert.equal(final.turnUsage.cached_tokens, 150);
  assert.equal(final.turnUsage.reasoning_tokens, 4);
  assert.equal(final.turnUsage.steps, 2);
  // 最后一步的读数单独保留：上下文占用要的就是它，不能换成总额
  assert.equal(final.usage.total_tokens, 170);
  assert.equal(final.usage.prompt_tokens, 150);

  // 事件日志也要带上总额，事后排障能核对
  const log = await fs.readFile(path.join(memberDir, 'kernel', 's-usage.jsonl'), 'utf8');
  const turnEnd = log.split(NL).map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .find((item) => item?.type === 'turn/end');
  assert.equal(turnEnd.turnUsage.total_tokens, 280);
});
