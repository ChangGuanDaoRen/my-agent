// Stage 2 多模态：MCP ImageContent 保留、进入模型请求（看模型能力）、不支持时明确说明；
// 事件/日志里不出现 base64；大结果落盘可恢复。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../kernel/mcp/manager.mjs';
import { extractMcpContent, toolResultOf } from '../kernel/mcp/client.mjs';
import { loadHistory } from '../kernel/session.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });

async function tempDir(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const FAKE_MCP = String.raw`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const PNG = '${PNG_1X1}';
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-mm', version: '1.0.0' } } });
  if (msg.method === 'tools/list') return send({ jsonrpc: '2.0', id: msg.id, result: { tools: [
    { name: 'text_only', description: '', inputSchema: { type: 'object' } },
    { name: 'image_only', description: '', inputSchema: { type: 'object' } },
    { name: 'mixed', description: '', inputSchema: { type: 'object' } },
    { name: 'structured', description: '', inputSchema: { type: 'object' } },
  ] } });
  if (msg.method === 'tools/call') {
    const name = msg.params.name;
    if (name === 'text_only') return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '只有文字' }] } });
    if (name === 'image_only') return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'image', mimeType: 'image/png', data: PNG }] } });
    if (name === 'mixed') return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '看这张图' }, { type: 'image', mimeType: 'image/png', data: PNG }] } });
    return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"k":1}' }], structuredContent: { k: 1, big: 'x'.repeat(200000) } } });
  }
});
`;

test('extractMcpContent / toolResultOf：text、image、结构化内容都保留，图片不被静默丢弃', async () => {
  const parts = extractMcpContent({ content: [{ type: 'text', text: 'a' }, { type: 'image', mimeType: 'image/png', data: PNG_1X1 }, { type: 'audio', data: 'zz' }] });
  assert.deepEqual(parts.texts, ['a']);
  assert.equal(parts.images.length, 1);
  assert.equal(parts.images[0].mimeType, 'image/png');
  assert.deepEqual(parts.other, ['audio']);

  const only = await toolResultOf({ content: [{ type: 'image', mimeType: 'image/png', data: PNG_1X1 }] });
  assert.equal(only.text, '');
  assert.equal(only.images.length, 1);

  const structured = await toolResultOf({ content: [{ type: 'text', text: 'raw' }], structuredContent: { a: 1 } });
  assert.match(structured.text, /"a": 1/);
});

test('createRuntime：MCP 工具返回 { text, images }，图片按 MCP ImageContent 带回来', async () => {
  const root = await tempDir('myagent-mm-');
  const script = path.join(root, 'fake.cjs');
  await fs.writeFile(script, FAKE_MCP, 'utf8');
  const memberDir = path.join(root, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const member = { id: 'm', kind: 'central', writeRoots: [path.join(root, 'w')], mcpServers: [{ serverName: 'fakemm', command: process.execPath, args: [script] }] };
  const runtime = await createRuntime({ member, memberDir, root, emit: () => {} });
  try {
    const get = (name) => runtime.tools.find((tool) => tool.name === `mcp__fakemm__${name}`);
    const text = await get('text_only').execute({});
    assert.equal(text.text, '只有文字');
    assert.deepEqual(text.images, []);
    const image = await get('image_only').execute({});
    assert.equal(image.images.length, 1);
    assert.equal(image.images[0].mimeType, 'image/png');
    assert.equal(image.images[0].data, PNG_1X1);
    const mixed = await get('mixed').execute({});
    assert.match(mixed.text, /看这张图/);
    assert.equal(mixed.images.length, 1);
    const structured = await get('structured').execute({});
    assert.match(structured.text, /"k": 1/);
  } finally {
    runtime.close();
  }
});

async function mockModelServer(firstReply) {
  const requests = [];
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const reply = index === 0 ? firstReply : [{ choices: [{ delta: { content: '好了' } }] }];
    index += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of reply) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

const toolCallReply = [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_shot', type: 'function', function: { name: 'shot', arguments: '{}' } }] } }] }];

async function runShot({ input, tag }) {
  const home = await tempDir('myagent-mm-home-');
  process.env.MY_AGENT_HOME = home;
  const memberDir = path.join(home, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const server = await mockModelServer(toolCallReply);
  const events = [];
  try {
    const { runTurn } = await import('../kernel/agent.mjs');
    const runtime = {
      tools: [{ name: 'shot', description: '截屏', parameters: { type: 'object', properties: {} }, execute: async () => ({ text: '这是截图说明', images: [{ mimeType: 'image/png', data: PNG_1X1 }] }) }],
      stats: { mcpMs: 0 }, close() {},
    };
    const llm = { baseUrl: server.baseUrl, apiKey: 'test-only', model: 'vision-model', maxTokens: 2048, temperature: 0, contextWindow: 128000, timeoutMs: 5000, maxSteps: 6, input };
    await runTurn({ member: { id: 'm', name: 't' }, memberDir, sessionId: `s-${tag}`, text: '截个屏', emit: (event) => events.push({ ...event }), llm, runtime });
    return { server, events, memberDir, sessionId: `s-${tag}` };
  } finally { await server.close(); }
}

test('支持视觉的模型：图片以 image_url 数组进工具消息；事件里不带 base64', async () => {
  const { server, events, memberDir, sessionId } = await runShot({ input: ['text', 'image'], tag: 'vision' });
  const second = server.requests[1];
  const toolMessage = second.messages.find((message) => message.role === 'tool' && message.tool_call_id === 'call_shot');
  assert.ok(toolMessage, '要有 tool 消息');
  assert.ok(Array.isArray(toolMessage.content), '支持视觉时 content 应该是 content parts 数组');
  assert.ok(toolMessage.content.some((part) => part.type === 'image_url' && String(part.image_url?.url).startsWith('data:image/png;base64,')));
  assert.ok(toolMessage.content.some((part) => part.type === 'text' && part.text.includes('这是截图说明')));

  const toolResultEvent = events.find((event) => event.type === 'tool_result');
  assert.ok(toolResultEvent.images?.length === 1, '事件里要有图片引用（路径/大小）');
  assert.equal(JSON.stringify(toolResultEvent).includes('base64,'), false, '事件里不能带 base64');
  assert.ok(toolResultEvent.images[0].path);

  const history = loadHistory(memberDir, sessionId);
  const stored = history.find((message) => message.role === 'tool' && message.tool_call_id === 'call_shot');
  assert.ok(Array.isArray(stored.content));
});

test('不支持视觉的模型：明确说明看不到图（不假装看过），不放 image_url', async () => {
  const { server, events } = await runShot({ input: ['text'], tag: 'novision' });
  const second = server.requests[1];
  const toolMessage = second.messages.find((message) => message.role === 'tool' && message.tool_call_id === 'call_shot');
  assert.equal(typeof toolMessage.content, 'string');
  assert.match(toolMessage.content, /不支持图像输入/);
  assert.match(toolMessage.content, /看不到图片内容/);
  assert.equal(JSON.stringify(second).includes('image_url'), false);
  // 事件里仍然能看到图片元数据（界面/排查可读）
  const toolResultEvent = events.find((event) => event.type === 'tool_result');
  assert.ok(toolResultEvent.images?.length === 1);
});
