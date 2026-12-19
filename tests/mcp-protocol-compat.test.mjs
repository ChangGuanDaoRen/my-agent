// P2-1：MCP 工具列表分页、通知（回合边界刷新）、内容完整性/图片魔数、outputSchema 校验、多工作区 Schema 一致性。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { connect, toolResultOf, extractMcpContent, validateOutputSchema } from '../kernel/mcp/client.mjs';
import { createRuntime, toolSchemaSignature } from '../kernel/mcp/manager.mjs';
import { isToolAllowedForMember } from '../kernel/mcp/policy.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); });
async function tmp(prefix) { const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix)); dirs.push(dir); process.env.MY_AGENT_HOME = dir; return dir; }

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function fakeMcpSource({ paginate = true, cursorLoop = false, notify = false, resultMode = 'all', workspace = 'a', schema = {}, missing = false } = {}) {
  return String.raw`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const PNG = '${PNG}';
const workspace = ${JSON.stringify(workspace)};
const schema = ${JSON.stringify(schema)};
const missing = ${missing};
const tools = missing ? [] : [
  { name: 'run', description: 'run ' + workspace, inputSchema: schema, outputSchema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } },
  { name: 'extra', description: 'extra ' + workspace, inputSchema: { type: 'object', properties: {} } },
  { name: 'missing_in_b', description: 'm', inputSchema: { type: 'object', properties: {} } },
  { name: 'notify_change', description: 'n', inputSchema: { type: 'object', properties: {} } },
];
let notified = false;
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'fake', version: '1' }, instructions: 'fake instructions' } });
  if (msg.method === 'tools/list') {
    const cursor = msg.params && msg.params.cursor;
    if (${cursorLoop}) return send({ jsonrpc: '2.0', id: msg.id, result: { tools: [], nextCursor: 'same' } });
    if (!${paginate}) return send({ jsonrpc: '2.0', id: msg.id, result: { tools } });
    if (!cursor) return send({ jsonrpc: '2.0', id: msg.id, result: { tools: tools.slice(0, 2), nextCursor: 'p2' } });
    if (cursor === 'p2') return send({ jsonrpc: '2.0', id: msg.id, result: { tools: [tools[1], ...tools.slice(2)] } });
    return send({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } });
  }
  if (msg.method === 'tools/call') {
    const name = msg.params.name;
    if (name === 'run') return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ran-' + workspace }], structuredContent: { ok: (msg.params.arguments && msg.params.arguments.failSchema) ? 'yes' : true } } });
    if (name === 'run_bad_schema') return send({ jsonrpc: '2.0', id: msg.id, result: { content: [], structuredContent: { ok: 'yes' } } });
    if (name === 'notify_change') {
      const nextTools = tools.map((t) => t.name === 'notify_change' ? { ...t, description: 'notify change updated' } : t).filter((t) => t.name !== 'extra');
      if (!notified) { notified = true; send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }); tools.length = 0; tools.push(...nextTools); send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'changed' }] } }); }
      return;
    }
    if (name === 'all_content') return send({ jsonrpc: '2.0', id: msg.id, result: { content: [
      { type: 'text', text: 'hello' },
      { type: 'audio', mimeType: 'audio/wav', data: Buffer.from('RIFFxxxxWAVE').toString('base64') },
      { type: 'resource_link', uri: 'file:///x', name: 'link', description: 'desc' },
      { type: 'resource', resource: { uri: 'file:///t', mimeType: 'text/plain', text: 'embedded text' } },
      { type: 'resource', resource: { uri: 'file:///b', mimeType: 'application/octet-stream', blob: Buffer.from('blobdata').toString('base64') } },
    ] } });
    if (name === 'bad_image') return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'image', mimeType: 'image/png', data: Buffer.from('not an image').toString('base64') }] } });
    if (name === 'other') {
      if (msg.params.arguments && msg.params.arguments.failSchema) return send({ jsonrpc: '2.0', id: msg.id, result: { content: [], structuredContent: { ok: 'not-bool' } } });
      return send({ jsonrpc: '2.0', id: msg.id, result: { content: [], structuredContent: { ok: true } } });
    }
  }
});
`;
}

async function writeFake(home, name, opts) {
  const file = path.join(home, `${name}.cjs`);
  fs.writeFileSync(file, fakeMcpSource(opts), 'utf8');
  return file;
}

test('tools/list 分页：读完 nextCursor、去重保序、检测 cursor 循环', async () => {
  const home = await tmp('mcp-page-');
  const file = await writeFake(home, 'ok');
  const session = connect({ serverName: 'fake', command: process.execPath, args: [file] });
  try {
    const tools = await session.start();
    assert.deepEqual(tools.map((t) => t.name), ['run', 'extra', 'missing_in_b', 'notify_change']);
    assert.equal(tools[0].description, 'run a');
  } finally { session.close(); }

  const loopFile = await writeFake(home, 'loop', { cursorLoop: true });
  const loop = connect({ serverName: 'loop', command: process.execPath, args: [loopFile] });
  await assert.rejects(() => loop.start(), /MCP_TOOL_CURSOR_LOOP/);
  loop.close();
});

test('通知在回合边界刷新工具列表：增/改/删生效，通知本身不授权', async () => {
  const root = await tmp('mcp-notify-');
  const file = await writeFake(root, 'srv', { paginate: false });
  const memberDir = path.join(root, 'member');
  await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const member = {
    id: 'm', profile: { permissionLevel: 'restricted' }, mcpServers: [{ serverName: 'demo', command: process.execPath, args: [file] }],
  };
  const runtime = await createRuntime({ member, memberDir, root, emit: () => {} });
  try {
    const before = runtime.tools.map((t) => t.name);
    assert.ok(before.includes('mcp__demo__extra'));
    const notify = runtime.tools.find((t) => t.name === 'mcp__demo__notify_change');
    await notify.execute({});
    await new Promise((r) => setTimeout(r, 30));
    const changes = await runtime.refreshTools();
    assert.ok(changes.removed.includes('mcp__demo__extra'), '移除的工具要消失');
    assert.ok(changes.updated.includes('mcp__demo__notify_change'));
    assert.equal(runtime.registry.has('mcp__demo__extra'), false);
    assert.equal(runtime.registry.get('mcp__demo__notify_change').description, 'notify change updated');
    // 刷新后仍走本地严格权限：restricted 不因工具刷新放行写类 MCP
    assert.equal(isToolAllowedForMember({ name: 'mcp__demo__run' }, member), false);
  } finally { runtime.close(); }
});

test('结果内容完整性：audio/resource_link/embedded resource 落盘或明确文本；未知图片不伪装 PNG', async () => {
  const home = await tmp('mcp-content-');
  const file = await writeFake(home, 'srv');
  const session = connect({ serverName: 'fake', command: process.execPath, args: [file] });
  try {
    await session.start();
    const all = await toolResultOf(await session.call('all_content', {}), { serverName: 'fake', toolName: 'all_content' });
    assert.match(all.text, /hello/);
    assert.match(all.text, /audio\/wav/);
    assert.match(all.text, /模型不能直接读取音频/);
    assert.match(all.text, /资源链接 link <file:\/\/\/x>/);
    assert.match(all.text, /embedded text/);
    assert.match(all.text, /已存 artifacts/);
    const savedPath = /artifacts[：:]\s*([^\uFF1B）)]+?\.(?:wav|audio|bin))/u.exec(all.text);
    assert.ok(savedPath || /artifacts/.test(all.text));
    const bad = await toolResultOf(await session.call('bad_image', {}), { serverName: 'fake', toolName: 'bad_image' });
    assert.equal(bad.images.length, 0, '伪造 MIME 的图片不能按 PNG 接收');
    assert.match(bad.text, /未识别内容类型|unknown-format/);
  } finally { session.close(); }
});

test('outputSchema：合法 structuredContent 通过，非法在工具层明确报错；支持基本 JSON Schema 校验', async () => {
  const home = await tmp('mcp-schema-');
  const file = await writeFake(home, 'srv', { paginate: false });
  assert.deepEqual(validateOutputSchema({ type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } }, { ok: true }), []);
  const errors = validateOutputSchema({ type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } }, { ok: 'yes' });
  assert.ok(errors.length > 0);
  const memberDir = path.join(home, 'member');
  await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const runtime = await createRuntime({
    member: { id: 'm', profile: { permissionLevel: 'user' }, mcpServers: [{ serverName: 'demo', command: process.execPath, args: [file] }] },
    memberDir, root: home, emit: () => {},
  });
  try {
    const okTool = runtime.tools.find((t) => t.name === 'mcp__demo__run');
    const ok = await okTool.execute({});
    assert.match(ok.text, /"ok": true/);
    await assert.rejects(() => okTool.execute({ failSchema: true }), /MCP_OUTPUT_SCHEMA_INVALID/, '服务端返回不合法 structuredContent 必须明确报错');
    // 直接在 client 层验证 outputSchema 调用路径
    const session = connect({ serverName: 'fake', command: process.execPath, args: [file] });
    await session.start();
    const good = await toolResultOf(await session.call('run', {}), { outputSchema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } });
    assert.match(good.text, /"ok": true/);
    await assert.rejects(async () => toolResultOf(await session.call('run', { failSchema: true }), { outputSchema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } }), /MCP_OUTPUT_SCHEMA_INVALID/);
    session.close();
  } finally { runtime.close(); }
});

test('多工作区共享工具 Schema 不一致/目标工作区缺工具：调用返回 WORKSPACE_TOOL_SCHEMA_MISMATCH', async () => {
  const root = await tmp('mcp-ws-schema-');
  const aFile = await writeFake(root, 'a', { paginate: false, workspace: 'a', schema: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] } });
  const bFile = await writeFake(root, 'b', { paginate: false, workspace: 'b', schema: { type: 'object', properties: { y: { type: 'number' } }, required: ['y'] } });
  const cFile = await writeFake(root, 'c', { paginate: false, workspace: 'c', missing: true });
  assert.notEqual(
    toolSchemaSignature({ inputSchema: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] } }),
    toolSchemaSignature({ inputSchema: { type: 'object', properties: { y: { type: 'number' } }, required: ['y'] } }),
  );
  const memberDir = path.join(root, 'member');
  await fsp.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const member = {
    id: 'm', profile: { permissionLevel: 'executable' },
    mcpServers: [
      { serverName: 'agent-toolkit-a', workspaceEntry: 'agent-toolkit', workspace: 'C:/work/a', workspaceDefault: true, command: process.execPath, args: [aFile] },
      { serverName: 'agent-toolkit-b', workspaceEntry: 'agent-toolkit', workspace: 'C:/work/b', command: process.execPath, args: [bFile] },
      { serverName: 'agent-toolkit-c', workspaceEntry: 'agent-toolkit', workspace: 'C:/work/c', command: process.execPath, args: [cFile] },
    ],
  };
  const runtime = await createRuntime({ member, memberDir, root, emit: () => {} });
  try {
    const run = runtime.tools.find((t) => t.name === 'mcp__agent-toolkit__run');
    assert.ok(run, '分组共享工具已注册');
    const ok = await run.execute({ x: 'hi', workspace: 'C:/work/a' });
    assert.match(ok.text, /"ok": true/);
    await assert.rejects(() => run.execute({ y: 1, workspace: 'C:/work/b' }), /WORKSPACE_TOOL_SCHEMA_MISMATCH/);
    const noTool = runtime.tools.find((t) => t.name === 'mcp__agent-toolkit__missing_in_b');
    await assert.rejects(() => noTool.execute({ workspace: 'C:/work/c' }), /WORKSPACE_TOOL_SCHEMA_MISMATCH/);
  } finally { runtime.close(); }
});
