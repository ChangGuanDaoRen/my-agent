// 车间模型默认跟委员同源：buildMcpServers 给 my-workshop 传 provider/model/key 与思考档位。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'myagent-mcpllm-'));
process.env.MY_AGENT_HOME = home;
process.env.MY_KEY_DIR = path.join(home, 'key');
fs.mkdirSync(process.env.MY_KEY_DIR, { recursive: true });
fs.writeFileSync(path.join(home, 'models.json'), JSON.stringify({
  default: { provider: 'p1', model: 'm1' },
  providers: {
    p1: {
      baseURL: 'http://127.0.0.1:8788/v1',
      apiKey: 'sk-test-only',
      thinkingMode: 'deepseek',
      models: [{ id: 'm1', thinkingLevelMap: { high: 'high' } }],
    },
  },
}), 'utf8');

after(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* 已删 */ } });

const { buildMcpServers } = await import('../kernel/mcp-servers.mjs');

test('my-workshop 的 env 带上委员的模型与思考档位', () => {
  const servers = buildMcpServers({
    member: {
      id: 'm-test', kind: 'dispatched', workshop: 'C:/tmp/shop', workspaces: ['C:/tmp/shop'],
      model: { provider: 'p1', model: 'm1', thinkingLevel: 'high' }, mcp: ['my-workshop'],
    },
    memberDir: path.join(home, 'member'),
    catalog: { 'my-workshop': { transport: 'stdio', command: 'node', args: [], workshopArg: true } },
    root: home,
  });
  const shop = servers.find((server) => server.serverName === 'my-workshop');
  assert.ok(shop, '要起一个 my-workshop');
  assert.equal(shop.env.AGENT_TOOLKIT_LLM_BASE_URL, 'http://127.0.0.1:8788/v1');
  assert.equal(shop.env.AGENT_TOOLKIT_LLM_MODEL, 'm1');
  assert.equal(shop.env.AGENT_TOOLKIT_LLM_KEY, 'sk-test-only');
  assert.equal(shop.env.MY_WORKSHOP_LLM_BASE_URL, 'http://127.0.0.1:8788/v1');
  const spec = JSON.parse(shop.env.AGENT_TOOLKIT_LLM_THINKING);
  assert.equal(spec.level, 'high');
  assert.equal(spec.reasoning_effort, 'high');
  assert.deepEqual(spec.thinking, { type: 'enabled' });
});

test('模型配置不全时不挂 env，不拦 MCP 启动', () => {
  const servers = buildMcpServers({
    member: { id: 'm-x', kind: 'dispatched', workshop: 'C:/tmp/shop', workspaces: ['C:/tmp/shop'], model: { provider: 'nope', model: 'nope' }, mcp: ['my-workshop'] },
    memberDir: path.join(home, 'member2'),
    catalog: { 'my-workshop': { transport: 'stdio', command: 'node', args: [], workshopArg: true } },
    root: home,
  });
  const shop = servers.find((server) => server.serverName === 'my-workshop');
  assert.ok(shop);
  assert.equal(shop.env.AGENT_TOOLKIT_LLM_MODEL, undefined);
  assert.equal(shop.env.MY_WORKSHOP_LLM_MODEL, undefined);
});
