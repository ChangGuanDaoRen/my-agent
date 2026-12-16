// A档 MCP 客户端测试：启动、调用、超时分级、断线重连、大结果落盘。
// 跑法：node --test tests/
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { connect, textOf } from '../kernel/mcp.mjs';

const FAKE_SERVER = String.raw`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } });
  }
  if (msg.method === 'tools/list') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { tools: [
      { name: 'echo', description: 'echo', inputSchema: { type: 'object' } },
      { name: 'big', description: 'big', inputSchema: { type: 'object' } },
      { name: 'slow', description: 'slow', inputSchema: { type: 'object' } },
      { name: 'die', description: 'die', inputSchema: { type: 'object' } },
    ] } });
  }
  if (msg.method === 'tools/call') {
    const name = msg.params.name;
    if (name === 'echo') return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok:' + (msg.params.arguments?.v ?? '') }] } });
    if (name === 'big') return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'A'.repeat(150000) }] } });
    if (name === 'slow') { setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'late' }] } }), 2000); return; }
    if (name === 'die') process.exit(1);
  }
});
`;

const serverDirs = [];
async function fakeServerDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-mcp-'));
  serverDirs.push(dir);
  const script = path.join(dir, 'server.cjs');
  await fs.writeFile(script, FAKE_SERVER, 'utf8');
  return { dir, script };
}

after(async () => {
  for (const dir of serverDirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

test('MCP：启动列工具、正常调用', async () => {
  const { script } = await fakeServerDir();
  const session = connect({ serverName: 'fake', command: process.execPath, args: [script], timeoutMs: 2000 });
  try {
    const tools = await session.start();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ['big', 'die', 'echo', 'slow']);
    const result = await session.call('echo', { v: '42' });
    assert.equal(await textOf(result), 'ok:42');
  } finally {
    session.close();
  }
});

test('MCP：initialize 失败时把子进程关掉，不留下孤儿', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-mcp-dead-'));
  serverDirs.push(dir);
  const pidFile = path.join(dir, 'pid.txt');
  const script = path.join(dir, 'mute.cjs');
  await fs.writeFile(script, `const fs=require('node:fs');fs.writeFileSync(process.env.PID_FILE,String(process.pid));process.stdin.resume();`, 'utf8');
  const session = connect({
    serverName: 'mute', command: process.execPath, args: [script],
    env: { PID_FILE: pidFile }, listTimeoutMs: 300, timeoutMs: 300,
  });
  await assert.rejects(() => session.start(), /MCP_TIMEOUT/);
  // 不能直接读 pid 文件：机器忙的时候子进程可能还没跑起来就被关掉了（写文件发生在启动后），
  // 那种情况本来就不存在孤儿，读文件失败会把「没有孤儿」误报成失败。
  // 这里的判据是二选一：要么它根本没跑起来（无孤儿），要么跑起来了但已经不在。
  let pid = null;
  for (let i = 0; i < 20; i += 1) {
    try { pid = Number((await fs.readFile(pidFile, 'utf8')).trim()); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  if (pid !== null && Number.isInteger(pid) && pid > 0) {
    let alive = true;
    for (let i = 0; i < 30; i += 1) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 100));
      } catch (error) {
        // EPERM 表示进程还在（只是没权限发信号），不能当成「已经没了」
        if (error?.code === 'EPERM') continue;
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, `MCP 子进程 ${pid} 还活着`);
  }
});

test('MCP：调用超时按服务器配置生效', async () => {
  const { script } = await fakeServerDir();
  const session = connect({ serverName: 'fake', command: process.execPath, args: [script], timeoutMs: 300 });
  try {
    await session.start();
    await assert.rejects(() => session.call('slow', {}), /MCP_TIMEOUT:fake:tools\/call:300ms/);
  } finally {
    session.close();
  }
});

test('MCP：进程退出后自动重连，下一次调用成功', async () => {
  const { script } = await fakeServerDir();
  const session = connect({ serverName: 'fake', command: process.execPath, args: [script], timeoutMs: 3000 });
  try {
    await session.start();
    await assert.rejects(() => session.call('die', {}), /MCP_CLOSED/);
    const result = await session.call('echo', { v: 'after-reconnect' });
    assert.equal(await textOf(result), 'ok:after-reconnect');
  } finally {
    session.close();
  }
});

test('MCP：超过 100KB 的结果落盘，只把摘要交给上下文', async () => {
  const { script } = await fakeServerDir();
  const session = connect({ serverName: 'fake', command: process.execPath, args: [script], timeoutMs: 3000 });
  try {
    await session.start();
    const out = await textOf(await session.call('big', {}), { serverName: 'fake', toolName: 'big' });
    assert.match(out, /中间省略/);
    assert.match(out, /完整结果 150000 字节/);
    const match = out.match(/全文在 (.+?)；/);
    assert.ok(match, '结果里应给出落盘路径');
    const stat = await fs.stat(match[1]);
    assert.equal(stat.size, 150000);
    await fs.unlink(match[1]);
  } finally {
    session.close();
  }
});

test('MCP 协议：现代 2026-07-28——server/discover 发现并给后续请求带 _meta，不回退 initialize', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-mcp-modern-'));
  serverDirs.push(dir);
  const script = path.join(dir, 'modern.cjs');
  await fs.writeFile(script, String.raw`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  const meta = msg.params?._meta ?? {};
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'modern server must not receive initialize' } });
  }
  if (msg.method === 'server/discover') {
    if (meta['io.modelcontextprotocol/protocolVersion'] !== '2026-07-28') {
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'missing modern meta' } });
    }
    return send({ jsonrpc: '2.0', id: msg.id, result: {
      resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} },
      serverInfo: { name: 'modern', version: '1.0.0' }, instructions: '现代协议服务',
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'modern', version: '1.0.0' } },
    } });
  }
  if (msg.method === 'tools/list') {
    if (meta['io.modelcontextprotocol/protocolVersion'] !== '2026-07-28') {
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'missing modern meta' } });
    }
    return send({ jsonrpc: '2.0', id: msg.id, result: { resultType: 'complete', tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object' } }],
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'modern', version: '1.0.0' } } } });
  }
  if (msg.method === 'tools/call') {
    if (meta['io.modelcontextprotocol/protocolVersion'] !== '2026-07-28') {
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'missing modern meta' } });
    }
    return send({ jsonrpc: '2.0', id: msg.id, result: { resultType: 'complete', content: [{ type: 'text', text: 'modern:' + (msg.params.arguments?.v ?? '') }],
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'modern', version: '1.0.0' } } } });
  }
});
`, 'utf8');
  const session = connect({ serverName: 'modern', command: process.execPath, args: [script], timeoutMs: 2000, listTimeoutMs: 3000 });
  try {
    const tools = await session.start();
    assert.deepEqual(tools.map((tool) => tool.name), ['echo']);
    const result = await session.call('echo', { v: '42' });
    assert.equal(await textOf(result), 'modern:42');
    const meta = session.metadata();
    assert.equal(meta.protocolVersion, '2026-07-28');
    assert.equal(meta.protocolEra, 'modern');
    assert.equal(meta.name, 'modern');
    assert.equal(meta.instructions, '现代协议服务');
  } finally {
    session.close();
  }
});
