// 旁白固定模型测试：不管委员自己用什么模型，旁白都发
// AI Gateway Hub 的 workbuddy/deepseek-v4.1-flash，并且最高思考（thinking enabled + reasoning_effort max）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-narrate-fixed-'));
fs.writeFileSync(path.join(home, 'models.json'), JSON.stringify({
  providers: {
    fake: { displayName: '假服务', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test-only', models: [{ id: 'fake-1' }] },
    'ai-gateway-hub': {
      displayName: 'AI Gateway Hub',
      baseURL: 'http://127.0.0.1:18787/v1',
      apiKey: 'test-only',
      models: [{ id: 'workbuddy/deepseek-v4.1-flash', reasoning: true, thinkingLevelMap: { off: 'none', low: 'low', high: 'high', max: 'max' } }],
    },
  },
}));
fs.writeFileSync(path.join(home, 'vault.json'), JSON.stringify({ env: {} }));
process.env.MY_AGENT_HOME = home;
process.env.MY_KEY_DIR = home;

const { createNarrator, takeNarration } = await import('../server/narrate.mjs');

const MEMBER = { id: 'm-fixed', model: { provider: 'fake', model: 'fake-1' }, narration: true };
const SESSION = { id: 's-fixed' };

function sseResponse(frames) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const waitFor = async (fn, ms = 2000) => {
  const started = Date.now();
  for (;;) {
    if (fn()) return true;
    if (Date.now() - started > ms) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test('旁白固定 Gateway DeepSeek Flash + 最高思考档位（不受委员模型影响）', async () => {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push(JSON.parse(init.body));
    return sseResponse([
      { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, choices: [{ delta: { content: '看一眼目录里有什么。' } }] },
    ]);
  };
  const got = [];
  const narrator = createNarrator({
    member: MEMBER,
    session: SESSION,
    text: '看看目录',
    emit: (event) => got.push(event),
  });
  narrator.observe({ type: 'tool_call', callId: 'c1', tool: 'read', input: { path: 'C:/a.mjs' } });
  narrator.observe({ type: 'status', phase: 'step_start', step: 2 });

  assert.equal(await waitFor(() => got.length >= 1), true, '旁白没上屏');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].model, 'workbuddy/deepseek-v4.1-flash');
  assert.deepEqual(seen[0].thinking, { type: 'enabled' });
  assert.equal(seen[0].reasoning_effort, 'max');
  takeNarration(MEMBER, SESSION);
  narrator.close();
});
