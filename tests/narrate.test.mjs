// 旁白的接线测试：不连真实模型，用假的 SSE 响应验证接线——
// 1) 触发单位是「一个小循环」：一个循环里多个工具算一次，进入下一次思考（step_start）才发请求；
// 2) prompt 里带用户原话、这一小轮的动作与结果，且不规定句数（不限制输出）；
// 3) 收到的旁白按 seq 递增，花费按次累加；
// 4) takeNarration 能把最后一句与花费取走（runner 用它落盘），配置不全时不抛错。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// loadModel 会读仓库根的 models.json 与 vault，这里指到一个临时目录，避免碰到真密钥。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-narrate-'));
const MODELS_FIXED = {
  providers: {
    fake: { displayName: '假服务', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test-only', models: [{ id: 'fake-1' }] },
    'ai-gateway-hub': {
      displayName: 'AI Gateway Hub', baseURL: 'http://127.0.0.1:18787/v1', apiKey: 'test-only',
      models: [{ id: 'hy4flash-free', gatewayProvider: 'workbuddy', reasoning: true, thinkingLevelMap: { high: 'high' } }],
    },
  },
};
fs.writeFileSync(path.join(home, 'models.json'), JSON.stringify(MODELS_FIXED));
fs.writeFileSync(path.join(home, 'vault.json'), JSON.stringify({ env: {} }));
process.env.MY_AGENT_HOME = home;
process.env.MY_KEY_DIR = home;

const { createNarrator, takeNarration } = await import('../server/narrate.mjs');

const MEMBER = { id: 'm-test', model: { provider: 'fake', model: 'fake-1' }, narration: true };
const SESSION = { id: 's-test' };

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

function installFetch(seen) {
  globalThis.fetch = async (url, init) => {
    seen.push(JSON.parse(init.body));
    return sseResponse([
      { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, choices: [{ delta: { content: '先把自测跑一遍，跑完看哪一处没过。' } }] },
      { choices: [{ delta: { content: '没过的补上。' } }] },
    ]);
  };
}

const waitFor = async (fn, ms = 2000) => {
  const started = Date.now();
  for (;;) {
    if (fn()) return true;
    if (Date.now() - started > ms) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test('一个思考轮次里的多个工具只发一次请求，内容含结果', async () => {
  const seen = [];
  installFetch(seen);
  const got = [];
  const narrator = createNarrator({
    member: MEMBER, session: SESSION, text: '改完跑自测',
    emit: (event) => got.push(event),
  });

  // 一整个小循环：两个工具，先后拿到结果
  narrator.observe({ type: 'tool_call', callId: 'c1', tool: 'edit', input: { path: 'C:/a.mjs', oldText: 'x' } });
  narrator.observe({ type: 'tool_result', callId: 'c1', status: 'completed', result: '已替换 1 处' });
  narrator.observe({ type: 'tool_call', callId: 'c2', tool: 'bash', input: { command: 'node --test tests/' } });
  narrator.observe({ type: 'tool_result', callId: 'c2', status: 'error', result: 'assert failed: 3 tests' });

  assert.equal(seen.length, 0, '还没进入下一次思考就发请求了');
  narrator.observe({ type: 'status', phase: 'step_start', step: 2 });

  assert.equal(await waitFor(() => got.length >= 1), true, '第一句旁白没上屏');
  assert.equal(seen.length, 1, '一个循环应该只发一次请求');
  assert.equal(seen[0].provider, 'workbuddy', '旁白固定走 Gateway 提供者 workbuddy');
  assert.equal(seen[0].model, 'hy4flash-free', '旁白固定走 Gateway workbuddy/hy4flash-free，不跟委员模型');
  assert.equal(seen[0].thinking, undefined);
  assert.equal(seen[0].reasoning_effort, 'high');

  const ask = seen[0].messages[1].content;
  assert.match(ask, /改完跑自测/);
  assert.match(ask, /edit C:\/a\.mjs/);
  assert.match(ask, /已替换 1 处/);
  assert.match(ask, /bash node --test tests\//);
  assert.match(ask, /✗失败/);
  assert.match(ask, /assert failed: 3 tests/);
  // 不限制输出：不设 max_tokens，也不在 prompt 里规定句数
  assert.equal(seen[0].max_tokens, undefined);
  assert.equal(/必须写满三句|不超过 3 行/.test(ask), false);

  // 第二个循环
  narrator.observe({ type: 'tool_call', callId: 'c3', tool: 'read', input: { path: 'C:/b.mjs' } });
  narrator.observe({ type: 'status', phase: 'step_start', step: 3 });
  assert.equal(await waitFor(() => seen.length >= 2), true, '第二个循环没有发请求');
  assert.equal(await waitFor(() => got.length >= 2), true, '第二句旁白没上屏');
  assert.equal(got.at(-1).seq > got[0].seq, true);

  const snap = takeNarration(MEMBER, SESSION);
  assert.match(snap.text, /自测/);
  assert.equal(snap.usage.total_tokens > 0, true);
  narrator.close();
});

test('旁白默认关闭：未显式开启（member.narration !== true）就不发请求；MY_AGENT_NARRATE=off 也关', async () => {
  const seen = [];
  installFetch(seen);
  const got = [];
  const narrator = createNarrator({
    member: { ...MEMBER, id: 'm-default', narration: undefined },
    session: { id: 's-off' }, text: '随便',
    emit: (event) => got.push(event),
  });
  narrator.observe({ type: 'tool_call', callId: 'c1', tool: 'read', input: { path: 'C:/x.mjs' } });
  narrator.observe({ type: 'status', phase: 'step_start', step: 2 });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(seen.length, 0, '默认关闭却还在发旁白请求');
  assert.equal(got.length, 0);
  assert.equal(takeNarration({ id: 'm-off' }, { id: 's-off' }), null);
  // MY_AGENT_NARRATE=off 也能全局关闭
  process.env.MY_AGENT_NARRATE = 'off';
  const seen2 = [];
  installFetch(seen2);
  const offGlobal = createNarrator({ member: { ...MEMBER, id: 'm-off2' }, session: { id: 's-off2' }, text: '随便', emit: () => {} });
  offGlobal.observe({ type: 'status', phase: 'step_start', step: 2 });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(seen2.length, 0);
  delete process.env.MY_AGENT_NARRATE;
});

test('固定 Gateway 模型配置缺失时旁白缺席，但不抛错、也不退回委员模型', async () => {
  fs.writeFileSync(path.join(home, 'models.json'), JSON.stringify({ providers: { fake: MODELS_FIXED.providers.fake } }));
  try {
    const seen = [];
    installFetch(seen);
    const narrator = createNarrator({ member: { id: 'm-x', model: { provider: 'fake', model: 'fake-1' } }, session: { id: 's-x' }, text: '随便', emit: () => {} });
    narrator.observe({ type: 'tool_call', callId: 'c9', tool: 'ls', input: {} });
    narrator.observe({ type: 'status', phase: 'step_start', step: 2 });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(seen.length, 0, '缺少固定模型配置时不能退回委员当前模型');
    assert.equal(takeNarration({ id: 'm-x' }, { id: 's-x' }), null);
    narrator.close();
  } finally {
    fs.writeFileSync(path.join(home, 'models.json'), JSON.stringify(MODELS_FIXED));
  }
});
