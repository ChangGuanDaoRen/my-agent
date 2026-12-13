// 思考档位与请求体：DeepSeek 用 thinking.type + reasoning_effort，别的网关只发 effort，
// 本地 llama 走 chat_template_kwargs。这里断言「最终发出去的 JSON」，不看中间变量。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// kernel/model.mjs 在 import 时就把 ROOT 定下来了，所以所有用例共用一个临时 home，
// 每个用例改的是同一个 models.json（改文件不会被模块缓存，改 home 才会）。
const HOME = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-model-'));
process.env.MY_AGENT_HOME = HOME;
after(async () => {
  await fs.rm(HOME, { recursive: true, force: true }).catch(() => {});
});

async function homeWith(models) {
  await fs.writeFile(path.join(HOME, 'models.json'), JSON.stringify(models), 'utf8');
  return HOME;
}

async function captureBody(llm, extra = {}) {
  let body = null;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { streamChat } = await import('../kernel/llm.mjs');
    for await (const _chunk of streamChat({
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      apiKey: 'k', model: llm.model, messages: [{ role: 'user', content: 'hi' }],
      thinkingType: llm.thinkingType, reasoningEffort: llm.reasoningEffort, thinking: llm.thinking,
      ...extra,
    })) { /* 只关心请求体 */ }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  return body;
}

test('DeepSeek（按模型 id 认出中转站）：开/关思考发的是 thinking.type，档位走 reasoning_effort', async () => {
  const home = await homeWith({
    providers: {
      relay: {
        baseURL: 'https://cn.example.org/v1', keyEnv: 'X', apiKey: 'k',
        models: [{ id: 'deepseek-chat', contextWindow: 1000000, maxTokens: 128000, thinkingLevelMap: { off: null, low: 'low', high: 'high', max: 'max' } }],
      },
    },
  });
  const { loadModel } = await import('../kernel/model.mjs');
  const base = path.join(home, 'models.json');
  assert.ok(base);
  const on = loadModel({ model: { provider: 'relay', model: 'deepseek-chat', thinkingLevel: 'high' } });
  assert.equal(on.thinkingType, 'enabled');
  assert.equal(on.reasoningEffort, 'high');
  assert.equal(on.reasoningContent, true);
  const bodyOn = await captureBody(on);
  assert.deepEqual(bodyOn.thinking, { type: 'enabled' });
  assert.equal(bodyOn.reasoning_effort, 'high');

  const off = loadModel({ model: { provider: 'relay', model: 'deepseek-chat', thinkingLevel: 'off' } });
  assert.equal(off.thinkingType, 'disabled');
  assert.equal(off.reasoningEffort, undefined);
  const bodyOff = await captureBody(off);
  assert.deepEqual(bodyOff.thinking, { type: 'disabled' });
  assert.equal('reasoning_effort' in bodyOff, false, '关思考时不要再多发一个档位');
  assert.equal('chat_template_kwargs' in bodyOff, false);

  const max = loadModel({ model: { provider: 'relay', model: 'deepseek-chat', thinkingLevel: 'max' } });
  assert.equal(max.reasoningEffort, 'max');
});

test('其他网关：只发 reasoning_effort，不发 thinking.type；不认的模型不硬套 DeepSeek 参数', async () => {
  await homeWith({
    providers: {
      relay: {
        baseURL: 'https://cn.example.org/v1', keyEnv: 'X', apiKey: 'k',
        models: [{ id: 'claude-sonnet-4.5', contextWindow: 200000, maxTokens: 64000, thinkingLevelMap: { off: 'none', low: 'low', high: 'high' } }],
      },
    },
  });
  const { loadModel } = await import('../kernel/model.mjs');
  const high = loadModel({ model: { provider: 'relay', model: 'claude-sonnet-4.5', thinkingLevel: 'high' } });
  assert.equal(high.thinkingType, undefined);
  assert.equal(high.reasoningEffort, 'high');
  assert.equal(high.reasoningContent, false);
  const body = await captureBody(high);
  assert.equal('thinking' in body, false);
  assert.equal(body.reasoning_effort, 'high');

  const off = loadModel({ model: { provider: 'relay', model: 'claude-sonnet-4.5', thinkingLevel: 'off' } });
  assert.equal(off.reasoningEffort, 'none');
});

test('本地 llama：关思考用 chat_template_kwargs，不发 reasoning_effort', async () => {
  await homeWith({
    providers: {
      phone: {
        baseURL: 'http://127.0.0.1:18080/v1', keyEnv: 'X', apiKey: 'k', forward: true,
        models: [{ id: '本地模型-9B', contextWindow: 8192, maxTokens: 2048 }],
      },
    },
  });
  const { loadModel } = await import('../kernel/model.mjs');
  const llm = loadModel({ model: { provider: 'phone', model: '本地模型-9B', thinkingLevel: 'off' } });
  assert.equal(llm.thinking, false);
  assert.equal(llm.thinkingType, undefined);
  const body = await captureBody(llm);
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
  assert.equal('reasoning_effort' in body, false);
});

test('provider 显式写 thinkingMode/reasoningContent 时以配置为准', async () => {
  await homeWith({
    providers: {
      custom: {
        baseURL: 'https://api.example.com/v1', keyEnv: 'X', apiKey: 'k', thinkingMode: 'deepseek', reasoningContent: true,
        models: [{ id: 'some-model', contextWindow: 32000, maxTokens: 4000 }],
      },
    },
  });
  const { loadModel } = await import('../kernel/model.mjs');
  const llm = loadModel({ model: { provider: 'custom', model: 'some-model', thinkingLevel: 'low' } });
  assert.equal(llm.thinkingType, 'enabled');
  assert.equal(llm.reasoningEffort, 'low');
  assert.equal(llm.reasoningContent, true);
});
