// DeepSeek 思考模式兼容：这一组测试不打真实网络，用本地假服务器复现协议。
// 覆盖：流式 reasoning_content 累积 → 工具调用 → 第二轮必须原样回传；非流式 JSON；
// 会话重启（同一份 kernel 历史）后继续；历史压缩后协议字段不丢、tool 配对不乱。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tempDirs = [];

async function tempHome() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'myagent-ds-'));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of tempDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});

/** 起一个假的 /chat/completions：按脚本逐个响应，并把每次请求的 body 存下来。 */
async function mockServer(script) {
  const requests = [];
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(body);
    const reply = script[Math.min(index, script.length - 1)];
    index += 1;
    if (reply.json) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.json));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply.chunks ?? []) {
      res.write(`data: ${typeof chunk === 'string' ? chunk : JSON.stringify(chunk)}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function streamChunks({ reasoning = '', text = '', toolCall = null, usage = null }) {
  const chunks = [];
  if (reasoning) chunks.push({ choices: [{ delta: { reasoning_content: reasoning } }] });
  if (text) chunks.push({ choices: [{ delta: { content: text } }] });
  if (toolCall) {
    chunks.push({
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: toolCall.id ?? 'call_1',
            type: 'function',
            function: { name: toolCall.name, arguments: toolCall.args ?? '{}' },
          }],
        },
      }],
    });
  }
  if (usage) chunks.push({ choices: [{ delta: {} }], usage });
  return chunks;
}

function deepseekLlm(baseUrl) {
  return {
    baseUrl,
    apiKey: 'test-only',
    model: 'gpt-4o-mini',
    maxTokens: 4096,
    temperature: 0,
    contextWindow: 256000,
    timeoutMs: 5000,
    maxSteps: 6,
    input: ['text'],
    thinkingType: 'enabled',
    reasoningEffort: 'high',
    reasoningContent: true,
  };
}

test('流式：reasoning_content + tool_call → 第二轮原样回传 reasoning_content 与工具结果', async () => {
  const home = await tempHome();
  process.env.MY_AGENT_HOME = home;
  const server = await mockServer([
    { chunks: streamChunks({ reasoning: '我先看看文件。', toolCall: { id: 'call_a', name: 'fake_ping', args: '{"x":1}' } }) },
    { chunks: streamChunks({ reasoning: '工具回来了。', text: '完成。', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }) },
  ]);
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const memberDir = path.join(home, 'member');
    await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
    const runtime = {
      tools: [{
        name: 'fake_ping',
        description: '测试用',
        parameters: { type: 'object', properties: {} },
        execute: async () => 'pong',
      }],
      stats: { mcpMs: 0 },
      close() {},
    };
    const out = await runTurn({
      member: { id: 'm-test', name: '测试', mcp: [], model: { provider: 'x', model: 'gpt-4o-mini' } },
      memberDir,
      sessionId: 's-p1',
      text: '打个招呼',
      emit: () => {},
      llm: deepseekLlm(server.baseUrl),
      runtime,
    });
    assert.equal(out, '完成。');
    assert.equal(server.requests.length, 2);
    const second = server.requests[1];
    assert.deepEqual(second.thinking, { type: 'enabled' }, '思考开关要按 DeepSeek 的 thinking.type 发');
    assert.equal(second.reasoning_effort, 'high');
    const assistant = second.messages.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    assert.ok(assistant, '第二轮要带上一轮的 assistant(tool_calls)');
    assert.equal(assistant.reasoning_content, '我先看看文件。', 'reasoning_content 必须原样回传');
    assert.equal(assistant.tool_calls[0].id, 'call_a');
    const toolMessage = second.messages.find((m) => m.role === 'tool');
    assert.equal(toolMessage.tool_call_id, 'call_a');
    assert.match(toolMessage.content, /pong/);

    // 会话历史落盘后也要带着 reasoning_content（重启接着跑要用）
    const history = fs.readFileSync(path.join(memberDir, 'kernel', 's-p1.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const stored = history.find((item) => item.role === 'assistant' && item.tool_calls);
    assert.equal(stored.reasoning_content, '我先看看文件。');
  } finally {
    await server.close();
    delete process.env.MY_AGENT_HOME;
  }
});

test('非流式 JSON 回退：reasoning_content 也要进历史并回传', async () => {
  const home = await tempHome();
  process.env.MY_AGENT_HOME = home;
  const server = await mockServer([
    {
      json: {
        choices: [{
          message: {
            reasoning_content: '想一下再调工具。',
            content: '',
            tool_calls: [{ id: 'call_json', type: 'function', function: { name: 'fake_ping', arguments: '{}' } }],
          },
        }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      },
    },
    {
      json: {
        choices: [{ message: { reasoning_content: '想完了。', content: '好。' } }],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
      },
    },
  ]);
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const memberDir = path.join(home, 'member');
    await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
    const runtime = {
      tools: [{ name: 'fake_ping', description: 'x', parameters: { type: 'object', properties: {} }, execute: async () => 'ok' }],
      stats: { mcpMs: 0 },
      close() {},
    };
    const out = await runTurn({
      member: { id: 'm-test', name: '测试', mcp: [], model: { provider: 'x', model: 'gpt-4o-mini' } },
      memberDir, sessionId: 's-json', text: '来', emit: () => {}, llm: deepseekLlm(server.baseUrl), runtime,
    });
    assert.equal(out, '好。');
    const assistant = server.requests[1].messages.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    assert.equal(assistant.reasoning_content, '想一下再调工具。');
  } finally {
    await server.close();
    delete process.env.MY_AGENT_HOME;
  }
});

test('会话恢复：同一份历史再跑一轮，上一轮的 reasoning_content 还在请求里', async () => {
  const home = await tempHome();
  process.env.MY_AGENT_HOME = home;
  const server = await mockServer([
    { chunks: streamChunks({ reasoning: '上一轮的推理。', text: '上一轮的答案。' }) },
    { chunks: streamChunks({ text: '这一轮的答案。' }) },
  ]);
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const memberDir = path.join(home, 'member');
    await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
    const runtime = { tools: [], stats: { mcpMs: 0 }, close() {} };
    const member = { id: 'm-test', name: '测试', mcp: [], model: { provider: 'x', model: 'gpt-4o-mini' } };
    await runTurn({ member, memberDir, sessionId: 's-resume', text: '第一句', emit: () => {}, llm: deepseekLlm(server.baseUrl), runtime });
    await runTurn({ member, memberDir, sessionId: 's-resume', text: '第二句', emit: () => {}, llm: deepseekLlm(server.baseUrl), runtime });
    const second = server.requests[1];
    const assistant = second.messages.find((m) => m.role === 'assistant' && m.content === '上一轮的答案。');
    assert.equal(assistant.reasoning_content, '上一轮的推理。');
  } finally {
    await server.close();
    delete process.env.MY_AGENT_HOME;
  }
});

test('压缩后：summary 在前，tool 配对不乱，reasoning_content 不丢', async () => {
  const home = await tempHome();
  process.env.MY_AGENT_HOME = home;
  const memberDir = path.join(home, 'member');
  const kernelDir = path.join(memberDir, 'kernel');
  await fsp.mkdir(kernelDir, { recursive: true });
  // 先造一段足够长、且带 assistant(tool_calls) + tool 的历史
  const lines = [];
  for (let index = 0; index < 12; index += 1) {
    lines.push({ role: 'user', content: `问题 ${index}：${'材料'.repeat(400)}` });
    lines.push({ role: 'assistant', content: null, reasoning_content: `推理 ${index}`, tool_calls: [{ id: `call_${index}`, type: 'function', function: { name: 'fake_ping', arguments: '{}' } }] });
    lines.push({ role: 'tool', tool_call_id: `call_${index}`, content: `结果 ${index}：${'读数'.repeat(300)}` });
  }
  fs.writeFileSync(path.join(kernelDir, 's-compact.jsonl'), `${lines.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8');

  const server = await mockServer([
    { chunks: streamChunks({ text: '这是摘要。' }) }, // 压缩请求
    { chunks: streamChunks({ text: '压缩后的回答。' }) },
  ]);
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    // 上下文摘要固定走 Gateway workbuddy/hy4flash-free（唯一思考档位 high）：在 model.mjs 的 ROOT 下放对应 provider 配置。
    const { ROOT: MODEL_ROOT } = await import('../kernel/model.mjs');
    fs.writeFileSync(path.join(MODEL_ROOT, 'models.json'), JSON.stringify({
      providers: {
        'ai-gateway-hub': {
          baseURL: server.baseUrl, apiKey: 'test-only',
          models: [{ id: 'hy4flash-free', gatewayProvider: 'workbuddy', reasoning: true, thinkingLevelMap: { high: 'high' } }],
        },
      },
    }), 'utf8');
    const llm = deepseekLlm(server.baseUrl);
    // 故意把阈值压低：不用真的写几万 token 才触发
    llm.compactAtTokens = 2000;
    llm.contextWindow = 20000;
    const runtime = { tools: [], stats: { mcpMs: 0 }, close() {} };
    const out = await runTurn({
      member: { id: 'm-test', name: '测试', mcp: [], model: { provider: 'x', model: 'gpt-4o-mini' } },
      memberDir, sessionId: 's-compact', text: '接着来', emit: () => {}, llm, runtime,
    });
    assert.equal(out, '压缩后的回答。');
    const summaryBody = server.requests[0];
    assert.equal(summaryBody.provider, 'workbuddy', '压缩摘要固定走网关提供者 workbuddy');
    assert.equal(summaryBody.model, 'hy4flash-free', '压缩摘要固定 Gateway hy4flash-free');
    assert.equal(summaryBody.thinking, undefined);
    assert.equal(summaryBody.reasoning_effort, 'high');
    const body = server.requests[1];
    // Host 自己的系统提示词现在由 Prompt Composer 组装；摘要应是 system 之后的第一条历史消息
    assert.equal(body.messages[0].role, 'system');
    assert.match(body.messages[0].content, /运行环境/);
    assert.match(body.messages[1].content, /之前对话的摘要/);
    // 保留区不能以孤立的 tool 消息开头
    const afterSummary = body.messages.slice(3);
    assert.notEqual(afterSummary[0]?.role, 'tool', '切分点落在工具结果上会把配对拆散');
    for (const [index, message] of body.messages.entries()) {
      if (message.role !== 'tool') continue;
      const id = message.tool_call_id;
      const before = body.messages.slice(0, index).some((item) => Array.isArray(item.tool_calls) && item.tool_calls.some((call) => call.id === id));
      assert.ok(before, `tool ${id} 前面必须有对应的 assistant(tool_calls)`);
    }
    // 保留区里的 assistant 仍带 reasoning_content
    const kept = body.messages.find((item) => item.role === 'assistant' && item.content !== null && item.content !== '好，我接着这个摘要往下做。');
    if (kept) assert.equal(typeof kept.reasoning_content, 'string');
  } finally {
    await server.close();
    delete process.env.MY_AGENT_HOME;
  }
});

test('换到不认识 reasoning_content 的模型：历史里的该字段在请求前摘掉', async () => {
  const home = await tempHome();
  process.env.MY_AGENT_HOME = home;
  const memberDir = path.join(home, 'member');
  const kernelDir = path.join(memberDir, 'kernel');
  await fsp.mkdir(kernelDir, { recursive: true });
  // 历史是 DeepSeek 写的：带 reasoning_content
  const seeded = [
    { role: 'user', content: '第一句' },
    { role: 'assistant', content: '第一答', reasoning_content: '旧模型的推理' },
  ];
  fs.writeFileSync(path.join(kernelDir, 's-switch.jsonl'), `${seeded.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8');
  const server = await mockServer([{ chunks: streamChunks({ text: '新模型答。' }) }]);
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const llm = deepseekLlm(server.baseUrl);
    llm.reasoningContent = false;
    llm.thinkingType = undefined;
    llm.reasoningEffort = 'high';
    const runtime = { tools: [], stats: { mcpMs: 0 }, close() {} };
    await runTurn({
      member: { id: 'm-test', name: '测试', mcp: [], model: { provider: 'x', model: 'claude-sonnet-4.5' } },
      memberDir, sessionId: 's-switch', text: '第二句', emit: () => {}, llm, runtime,
    });
    const body = server.requests[0];
    const assistant = body.messages.find((m) => m.role === 'assistant' && m.content === '第一答');
    assert.equal('reasoning_content' in assistant, false);
    assert.equal('thinking' in body, false);
  } finally {
    await server.close();
    delete process.env.MY_AGENT_HOME;
  }
});
