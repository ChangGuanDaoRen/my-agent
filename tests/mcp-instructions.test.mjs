// MCP initialize 的 instructions 捕获、服务元数据与 Host 消费（仅能力说明，不是全局规则，也不授权）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { connect } from '../kernel/mcp.mjs';
import { renderMcpInstructions } from '../kernel/agent.mjs';

const FAKE_WITH_INSTRUCTIONS = String.raw`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake', version: '1' },
      instructions: 'GLOBAL RULES TEXT',
    } });
  }
  if (msg.method === 'tools/list') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } });
  }
});
`;

test('renderMcpInstructions：空列表不产出', () => {
  assert.equal(renderMcpInstructions([]), '');
  assert.equal(renderMcpInstructions(undefined), '');
  assert.equal(renderMcpInstructions([{ server: 'x', text: '   ' }]), '');
});

test('renderMcpInstructions：带服务名与「服务自述/本地策略」标题，不冒充全局规则', () => {
  const text = renderMcpInstructions([{ server: 'machine', text: ' 规则一\n规则二 ' }]);
  assert.match(text, /^## 可用 MCP 服务自述/);
  assert.match(text, /本地策略决定/);
  assert.equal(text.includes('全局规则'), false);
  assert.match(text, /### machine/);
  assert.ok(text.includes('规则一\n规则二'));
});

test('renderMcpInstructions：相同说明合并服务名去重，失败/退休服务跳过', () => {
  const text = renderMcpInstructions([
    { serverName: 'a', instructions: '同样说明', ok: true },
    { serverName: 'b', instructions: '同样说明', ok: true },
    { serverName: 'persona', instructions: '旧人格', ok: true },
    { serverName: 'bad', instructions: '失败服务', ok: false },
  ]);
  assert.match(text, /### a、b/);
  assert.equal(text.includes('persona'), false);
  assert.equal(text.includes('失败服务'), false);
});

test('connect() 捕获 initialize 的 instructions 与服务元数据', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-instr-'));
  try {
    const script = path.join(dir, 'server.cjs');
    await fs.writeFile(script, FAKE_WITH_INSTRUCTIONS, 'utf8');
    const session = connect({ serverName: 'fake', command: process.execPath, args: [script] });
    try {
      const tools = await session.start();
      assert.deepEqual(tools, []);
      assert.equal(session.instructions(), 'GLOBAL RULES TEXT');
      const meta = session.metadata();
      assert.equal(meta.serverName, 'fake');
      assert.equal(meta.name, 'fake');
      assert.equal(meta.version, '1');
      assert.equal(meta.protocolVersion, '2024-11-05');
      assert.equal(meta.instructions, 'GLOBAL RULES TEXT');
      assert.deepEqual(meta.capabilities, {});
    } finally {
      session.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('machine-facts 服务：instructions 是服务自述，不注入 RULES.md，也不再提供 machine_rules', async () => {
  const server = 'C:/tools/machine-facts/server.mjs';
  try { await fs.access(server); } catch { return; }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-rules-'));
  try {
    await fs.writeFile(path.join(root, 'RULES.md'), '# 外部规则\n- 不应下发', 'utf8');
    const session = connect({
      serverName: 'machine', command: process.execPath, args: [server],
      env: { ...process.env, MACHINE_ROOT: root },
    });
    try {
      const tools = await session.start();
      assert.equal(session.instructions().startsWith('# 外部规则'), false);
      assert.match(session.instructions(), /machine-facts/);
      assert.match(session.instructions(), /machine_search/);
      assert.equal(session.instructions().includes('不应下发'), false);
      assert.equal(tools.some((tool) => tool.name === 'machine_rules'), false);
      const res = await session.call('machine_rules', {});
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /未知工具/);
    } finally {
      session.close();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});
