// 车间模型固定为 Gateway workbuddy/hy4flash-free（唯一思考档位 high）：buildMcpServers 给 agent-toolkit 传固定端点/模型/提供者/档位。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'myagent-mcpllm-'));
process.env.MY_AGENT_HOME = home;
process.env.MY_KEY_DIR = path.join(home, 'key');
fs.mkdirSync(process.env.MY_KEY_DIR, { recursive: true });
const MODELS_FIXED = {
  default: { provider: 'p1', model: 'm1' },
  providers: {
    p1: {
      baseURL: 'http://127.0.0.1:8788/v1',
      apiKey: 'sk-test-only',
      thinkingMode: 'deepseek',
      models: [{ id: 'm1', thinkingLevelMap: { high: 'high' } }],
    },
    'ai-gateway-hub': {
      baseURL: 'http://127.0.0.1:18787/v1',
      apiKey: 'sk-fixed-only',
      models: [{ id: 'hy4flash-free', gatewayProvider: 'workbuddy', reasoning: true, thinkingLevelMap: { high: 'high' } }],
    },
  },
};
fs.writeFileSync(path.join(home, 'models.json'), JSON.stringify(MODELS_FIXED), 'utf8');

after(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* 已删 */ } });

const { buildMcpServers } = await import('../kernel/mcp-servers.mjs');

test('agent-toolkit 的 env 固定为 Gateway workbuddy/hy4flash-free + 思考档位 high（不跟委员模型走）', () => {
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
  assert.equal(shop.env.AGENT_TOOLKIT_LLM_BASE_URL, 'http://127.0.0.1:18787/v1');
  assert.equal(shop.env.AGENT_TOOLKIT_LLM_MODEL, 'hy4flash-free');
  assert.equal(shop.env.AGENT_TOOLKIT_LLM_KEY, 'sk-fixed-only');
  assert.equal(shop.env.MY_WORKSHOP_LLM_BASE_URL, 'http://127.0.0.1:18787/v1');
  const spec = JSON.parse(shop.env.AGENT_TOOLKIT_LLM_THINKING);
  assert.equal(spec.provider, 'workbuddy');
  assert.equal(spec.level, 'high');
  assert.equal(spec.reasoning_effort, 'high');
  assert.equal(spec.thinking, null);
});

test('固定 Gateway 模型配置不全时不挂 env，不拦 MCP 启动', () => {
  fs.writeFileSync(path.join(home, 'models.json'), JSON.stringify({ providers: { p1: MODELS_FIXED.providers.p1 } }), 'utf8');
  try {
    const servers = buildMcpServers({
      member: { id: 'm-x', kind: 'dispatched', workshop: 'C:/tmp/shop', workspaces: ['C:/tmp/shop'], model: { provider: 'p1', model: 'm1' }, mcp: ['my-workshop'] },
      memberDir: path.join(home, 'member2'),
      catalog: { 'my-workshop': { transport: 'stdio', command: 'node', args: [], workshopArg: true } },
      root: home,
    });
    const shop = servers.find((server) => server.serverName === 'my-workshop');
    assert.ok(shop);
    assert.equal(shop.env.AGENT_TOOLKIT_LLM_MODEL, undefined);
    assert.equal(shop.env.MY_WORKSHOP_LLM_MODEL, undefined);
  } finally {
    fs.writeFileSync(path.join(home, 'models.json'), JSON.stringify(MODELS_FIXED), 'utf8');
  }
});
