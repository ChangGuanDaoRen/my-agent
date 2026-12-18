// P0-1 回归：MCP 测试/估算入口只用安全子进程环境（白名单 + 显式 env，引用先解析），
// 不继承 Host 全量环境；超时后整棵进程树真正结束。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-mcp-env-'));
const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-mcp-key-'));
const pidFileTest = path.join(home, 'hang-test.json');
const pidFileCost = path.join(home, 'hang-cost.json');
process.env.MY_AGENT_HOME = home;
process.env.MY_KEY_DIR = keyDir;
// Host 侧的虚构密钥（Canary）：名字与值都只存在于本测试进程的环境里，不该出现在 MCP 子进程。
process.env.HOST_PLAIN = 'plain-host-value';
process.env.OPENAI_API_KEY = 'sk-canary-host-only-000000';
process.env.GITHUB_TOKEN = 'ghp_canaryhostonly000000';
process.env.MY_CANARY_SECRET = 'canary-host-secret-value';
fs.mkdirSync(path.join(home, 'data'), { recursive: true });
fs.writeFileSync(path.join(keyDir, 'vault.json'), JSON.stringify({ env: { PROBE_VAULT: 'vault-probe-secret' } }), 'utf8');
const fixture = (name) => path.join(HERE, 'fixtures', name);
fs.writeFileSync(path.join(home, 'data', 'mcp.json'), JSON.stringify({
  probe: {
    transport: 'stdio',
    command: process.execPath,
    args: [fixture('mcp-probe.mjs')],
    env: { DEMO_ENV_REF: 'env:HOST_PLAIN', DEMO_DOLLAR: '${HOST_PLAIN}', DEMO_VAULT: 'vault:PROBE_VAULT' },
  },
  broken: {
    transport: 'stdio',
    command: process.execPath,
    args: [fixture('mcp-probe.mjs')],
    env: { DEMO_ENV_REF: 'env:NOT_SET_ANYWHERE_XYZ' },
  },
  hangTest: {
    transport: 'stdio',
    command: process.execPath,
    args: [fixture('mcp-hang.mjs')],
    env: { PID_FILE: pidFileTest },
  },
  hangCost: {
    transport: 'stdio',
    command: process.execPath,
    args: [fixture('mcp-hang.mjs')],
    env: { PID_FILE: pidFileCost },
  },
}, null, 2), 'utf8');

const { testMcp } = await import('../server/mcp-test.mjs');
const { mcpCost } = await import('../server/mcp-cost.mjs');
const { mcpChildEnv } = await import('../kernel/child-env.mjs');

function alive(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
  try { process.kill(Number(pid), 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

after(() => {
  for (const dir of [home, keyDir]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录 */ }
  }
});

test('MCP 子进程环境：白名单基础变量 + 解析后的显式 env，不继承 Host 密钥', () => {
  const env = mcpChildEnv({ A: 'env:HOST_PLAIN', B: '${HOST_PLAIN}', C: 'vault:PROBE_VAULT', D: 'plain' });
  assert.equal(env.A, 'plain-host-value');
  assert.equal(env.B, 'plain-host-value');
  assert.equal(env.C, 'vault-probe-secret');
  assert.equal(env.D, 'plain');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.MY_CANARY_SECRET, undefined);
  assert.equal(env.HOST_PLAIN, undefined, '被引用的 Host 变量本身不该整份继承下来');
  assert.throws(() => mcpChildEnv({ X: 'env:NOT_SET_ANYWHERE_XYZ' }), /TASK_ENV_REF_UNRESOLVED/);
  assert.throws(() => mcpChildEnv({ X: 'vault:NOT_IN_VAULT_XYZ' }), /TASK_VAULT_REF_UNRESOLVED/);
});

test('mcp-test：子进程看不到其他 Host 密钥，env:/${}/vault: 引用解析正确', async () => {
  const result = await testMcp('probe');
  assert.equal(result.ok, true, `应连上假 MCP：${JSON.stringify(result)}`);
  assert.deepEqual(result.tools, ['probe;plain=1;vault=1;leak=0']);
});

test('mcp-test：未解析的引用直接报错，不把 env:XXX 字面量传给 MCP', async () => {
  const result = await testMcp('broken');
  assert.equal(result.ok, false);
  assert.match(result.error, /环境变量解析失败/);
});

test('mcp-cost：同样不继承 Host 密钥，引用解析正确', async () => {
  const result = await mcpCost('probe');
  assert.equal(result.ok, true, `应测出用量：${JSON.stringify(result)}`);
  assert.equal(result.tools, 1);
  assert.ok(result.tokens > 0);
  const broken = await mcpCost('broken');
  assert.equal(broken.ok, false);
  assert.match(broken.error, /环境变量解析失败/);
});

test('mcp-test 超时：连同孙进程一起结束，并确认真的退出', async () => {
  const result = await testMcp('hangTest', { timeoutMs: 1500 });
  assert.equal(result.ok, false);
  assert.match(result.error, /超时/);
  const pids = JSON.parse(fs.readFileSync(pidFileTest, 'utf8'));
  assert.equal(alive(pids.self), false, '假 MCP 进程应已退出');
  assert.equal(alive(pids.child), false, '假 MCP 起的孙进程也应被结束');
});

test('mcp-cost 超时：连同孙进程一起结束，并确认真的退出', async () => {
  const result = await mcpCost('hangCost', {}, { timeoutMs: 1500 });
  assert.equal(result.ok, false);
  assert.match(result.error, /超时/);
  const pids = JSON.parse(fs.readFileSync(pidFileCost, 'utf8'));
  assert.equal(alive(pids.self), false, '假 MCP 进程应已退出');
  assert.equal(alive(pids.child), false, '假 MCP 起的孙进程也应被结束');
});
