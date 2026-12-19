// MCP Manager：服务身份/版本/instructions/capabilities 记录、工具注册冲突、本地策略不信任远程注解。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../kernel/mcp/manager.mjs';
import { composeSystemPrompt, renderMcpInstructions } from '../kernel/prompt/composer.mjs';
import { isPlanAllowed, isParallelReadOnly, RETIRED_MCP_NAMES } from '../kernel/mcp/policy.mjs';
import { createToolRegistry } from '../kernel/mcp/registry.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });

const FAKE_MCP = String.raw`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'fake-service', version: '2.1.0' },
      instructions: 'FAKE 服务自述：只提供演示查询与演示写入。',
    } });
  }
  if (msg.method === 'tools/list') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { tools: [
      { name: 'look', description: '只读查询演示', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } },
      { name: 'poke', description: '外部写入演示', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
    ] } });
  }
  if (msg.method === 'tools/call') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'called:' + msg.params.name }] } });
  }
});
`;

test('createRuntime：MCP 元数据完整记录，instructions 到达 Prompt Composer（仅服务自述）；退休服务被忽略', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-mcpmanager-'));
  dirs.push(root);
  const script = path.join(root, 'fake.cjs');
  await fs.writeFile(script, FAKE_MCP, 'utf8');
  const memberDir = path.join(root, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const member = {
    id: 'm', kind: 'central', writeRoots: [path.join(root, 'w')],
    mcpServers: [
      { serverName: 'fake', command: process.execPath, args: [script] },
      { serverName: 'persona', command: process.execPath, args: [script] },
      { serverName: 'my-agent-base', command: process.execPath, args: [script] },
    ],
  };
  const events = [];
  const runtime = await createRuntime({ member, memberDir, root, emit: (event) => events.push(event) });
  try {
    const names = runtime.tools.map((tool) => tool.name);
    assert.ok(names.includes('read') && names.includes('write') && names.includes('write_plan'));
    assert.ok(names.includes('mcp__fake__look') && names.includes('mcp__fake__poke'));
    assert.equal(names.some((name) => name.startsWith('mcp__persona__') || name.startsWith('mcp__my-agent-base__')), false);
    assert.equal(runtime.mcpServers.length, 1);
    const meta = runtime.mcpServers[0];
    assert.equal(meta.serverName, 'fake');
    assert.equal(meta.name, 'fake-service');
    assert.equal(meta.version, '2.1.0');
    assert.equal(meta.protocolVersion, '2024-11-05');
    assert.equal(meta.instructions, 'FAKE 服务自述：只提供演示查询与演示写入。');
    assert.deepEqual(meta.capabilities, { tools: {} });
    assert.deepEqual(meta.tools.map((tool) => tool.name), ['look', 'poke']);
    assert.equal(meta.ok, true);
    assert.deepEqual(runtime.mcpInstructions, [{ server: 'fake', text: meta.instructions }]);
    assert.ok(events.some((event) => event.phase === 'mcp_retired_ignored' && event.server === 'persona'));
    assert.ok(events.some((event) => event.phase === 'mcp_ready'));

    const prompt = await composeSystemPrompt({ member, memberDir, sessionId: 's', root, runtime, text: 'hi' });
    assert.match(prompt.text, /## 可用 MCP 服务自述/);
    assert.match(prompt.text, /### fake（v2\.1\.0）/);
    assert.match(prompt.text, /FAKE 服务自述/);
    assert.equal(prompt.text.includes('## 全局规则（fake'), false);
    assert.ok(prompt.meta.mcpServices.includes('fake'));

    const called = await runtime.tools.find((tool) => tool.name === 'mcp__fake__look').execute({});
    // 2026-12-18 起 MCP 工具返回 { text, images }（多模态）：纯文本结果看 text，图片进 images。
    assert.equal(typeof called === 'string' ? called : called.text, 'called:look');
    if (typeof called === 'object') assert.deepEqual(called.images, []);
  } finally {
    runtime.close();
  }
});

test('工具注册表：同名工具冲突记录且不覆盖先注册的工具', () => {
  const registry = createToolRegistry();
  assert.equal(registry.register({ name: 'read', execute: async () => 'local' }), true);
  assert.equal(registry.register({ name: 'read', execute: async () => 'remote' }), false);
  assert.deepEqual(registry.conflicts(), ['read']);
  assert.equal(registry.get('read').execute.toString().includes('local'), true);
});

test('本地信任策略：只看本地名单，不看远程 annotations；未知与写工具不并行、不进规划模式', () => {
  assert.equal(isParallelReadOnly('read'), true);
  assert.equal(isParallelReadOnly('find'), true);
  assert.equal(isParallelReadOnly('skill_load'), true);
  assert.equal(isParallelReadOnly('remember'), false);
  assert.equal(isParallelReadOnly('mcp__evil__list'), false); // 未知/非白名单 MCP 默认串行
  assert.equal(isParallelReadOnly('mcp__browser__launch'), false);
  assert.equal(isPlanAllowed({ name: 'mcp__evil__list', annotations: { readOnlyHint: true } }), false);
  assert.equal(isPlanAllowed({ name: 'mcp__memory__memory_search', annotations: { readOnlyHint: false } }), true);
  assert.equal(isPlanAllowed({ name: 'mcp__memory__memory_add', annotations: { readOnlyHint: true } }), false);
  assert.equal(isPlanAllowed({ name: 'write', annotations: { readOnlyHint: true } }), false);
  assert.equal(isPlanAllowed({ name: 'read' }), true);
  assert.equal(isPlanAllowed({ name: 'write_plan' }), true);
  assert.equal(isPlanAllowed({ name: 'skill_read_reference' }), true);
  assert.equal(isPlanAllowed({ name: 'mcp__agent-toolkit__list' }), true);
  assert.equal(isPlanAllowed({ name: 'mcp__agent-toolkit__run_inline' }), false);
  assert.equal(isPlanAllowed({ name: 'mcp__browser__doctor' }), true);
  assert.equal(isPlanAllowed({ name: 'mcp__browser__launch' }), true, '2026-12-18：任务需要时可自主启动浏览器');
  assert.equal(isPlanAllowed({ name: 'mcp__browser__eval' }), false);
  assert.equal(RETIRED_MCP_NAMES.has('my-agent-base'), true);
  assert.equal(RETIRED_MCP_NAMES.has('persona'), true);
  assert.equal(RETIRED_MCP_NAMES.has('memory'), false);
  // 相同说明去重渲染（渲染器不读取 annotations 作授权）
  assert.match(renderMcpInstructions([{ serverName: 'x', info: 1, instructions: 'same' }]), /### x/);
});
