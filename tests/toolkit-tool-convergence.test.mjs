// P2-2 第 1 项实施：多工作区 agent-toolkit 工具收敛（单套工具 + workspace 参数路由）。
// 断言：注册工具数从「工作区数 × 每套工具」降到「一套工具」；estimateToolsTokens 前后对比；
// 路由只接受本会话已配置工作区、默认用任务主工作区、workspace 不泄漏给后端；提示词与策略边界不变。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildMcpServers } from '../kernel/mcp-servers.mjs';
import { createRuntime } from '../kernel/mcp/manager.mjs';
import { estimateToolsTokens } from '../kernel/context/tokens.mjs';
import { composeSystemPrompt } from '../kernel/prompt/composer.mjs';
import { workspaceKey } from '../kernel/workshops.mjs';
import { isToolAllowedForMember, isPlanAllowed } from '../kernel/mcp/policy.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

function fakeToolDefs() {
  const tools = [];
  for (let index = 0; index < 29; index += 1) {
    tools.push({
      name: `tool_${index}`,
      description: `示例能力 ${index}：读取当前工作区的执行记录与步骤结果并返回结构化摘要；不执行外部写入，参数严格校验，完整合同用 capability_get 查询。`,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: '能力或运行 id（字母数字与中划线）' },
          stepId: { type: 'string', description: '可选：只看某一步的输出' },
          waitMs: { type: 'number', description: '等待毫秒，上限 60000' },
          verbose: { type: 'boolean', description: '是否返回完整输出' },
        },
      },
    });
  }
  tools.push({
    name: 'probe',
    description: '返回被路由到的工作区与收到的参数（测试替身）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { echo: { type: 'string', description: '原样回显' } },
    },
  });
  return tools;
}

function fakeServerScript(tools) {
  return [
    "const readline = require('node:readline');",
    `const TOOLS = ${JSON.stringify(tools)};`,
    'const argv = process.argv.slice(2);',
    'const take = (name) => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : ""; };',
    'const workspace = take("--workspace") || take("--workshop") || "";',
    'const rl = readline.createInterface({ input: process.stdin });',
    'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'rl.on("line", (line) => {',
    '  let msg;',
    '  try { msg = JSON.parse(line); } catch { return; }',
    '  if (!msg || typeof msg.method !== "string") return;',
    '  if (msg.method === "initialize") {',
    '    return send({ jsonrpc: "2.0", id: msg.id, result: {',
    '      protocolVersion: "2024-11-05", capabilities: { tools: {} },',
    '      serverInfo: { name: "fake-toolkit", version: "9.9.9" },',
    '      instructions: "FAKE TOOLKIT 服务自述：统一能力与 Workflow 执行引擎（测试替身）。",',
    '    } });',
    '  }',
    '  if (msg.method === "tools/list") {',
    '    return send({ jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } });',
    '  }',
    '  if (msg.method === "tools/call") {',
    '    const payload = { workspace, tool: msg.params && msg.params.name, args: (msg.params && msg.params.arguments) || {} };',
    '    return send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });',
    '  }',
    '  if (msg.id !== undefined) {',
    '    return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });',
    '  }',
    '});',
  ].join('\n');
}

test('buildMcpServers：多工作区才标记 workspaceGroup/Entry 与唯一默认工作区；单工作区保持原名', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-ws-marks-'));
  dirs.push(root);
  const alpha = path.join(root, 'alpha');
  const beta = path.join(root, 'beta');
  const gamma = path.join(root, 'gamma');
  const catalog = { 'agent-toolkit': { transport: 'stdio', command: process.execPath, args: ['mcp.mjs'], workspaceArg: true } };
  const base = { id: 'm-1', kind: 'dispatched', profile: { permissionLevel: 'restricted' }, mcp: ['agent-toolkit'], workspaces: [alpha, beta, gamma] };

  const multi = buildMcpServers({ member: base, memberDir: path.join(root, 'member'), catalog, root });
  assert.equal(multi.length, 3);
  assert.equal(multi.every((server) => server.workspaceGroup === 'agent-toolkit' && server.workspaceEntry === 'agent-toolkit'), true);
  assert.equal(multi.every((server) => /^agent-toolkit-/.test(server.serverName)), true, '后端进程名仍按目录区分');
  const defaults = multi.filter((server) => server.workspaceDefault === true);
  assert.equal(defaults.length, 1);
  assert.equal(workspaceKey(defaults[0].workspace), workspaceKey(alpha), '没有 cwd 命中时默认列表第一个');

  const withCwd = buildMcpServers({
    member: base, memberDir: path.join(root, 'member'), catalog, root,
    executionContext: { task: 't', workspaces: [alpha, beta, gamma], cwd: beta, resources: [], env: {} },
  });
  const cwdDefault = withCwd.filter((server) => server.workspaceDefault === true);
  assert.equal(cwdDefault.length, 1);
  assert.equal(workspaceKey(cwdDefault[0].workspace), workspaceKey(beta), 'cwd 命中哪个工作区，默认就是哪个');

  const single = buildMcpServers({
    member: { ...base, workspaces: [alpha] },
    memberDir: path.join(root, 'member'), catalog, root,
  });
  assert.equal(single.length, 1);
  assert.equal(single[0].serverName, 'agent-toolkit');
  assert.equal('workspaceEntry' in single[0], false, '单工作区不加分组字段');
  assert.equal('workspaceGroup' in single[0], false);
  assert.equal('workspaceDefault' in single[0], false);
});

test('多工作区 agent-toolkit 工具收敛：单套工具 + workspace 参数路由，estimateToolsTokens 显著下降', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-toolkit-conv-'));
  dirs.push(root);
  const script = path.join(root, 'fake-toolkit.cjs');
  const FAKE_TOOLS = fakeToolDefs();
  await fs.writeFile(script, fakeServerScript(FAKE_TOOLS), 'utf8');
  const memberDir = path.join(root, 'member');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  const workspaces = Array.from({ length: 12 }, (_item, index) => path.join(root, `ws-${String(index + 1).padStart(2, '0')}`));
  for (const dir of workspaces) await fs.mkdir(dir, { recursive: true });
  const executionContext = { task: '多工作区收敛测试', workspaces, cwd: workspaces[4], resources: [], env: {} };
  const member = {
    id: 'm-conv', profile: { permissionLevel: 'executable' },
    mcp: ['agent-toolkit'], skills: [], executionContext,
  };
  const catalog = { 'agent-toolkit': { transport: 'stdio', command: process.execPath, args: [script], workspaceArg: true } };
  const specs = buildMcpServers({ member, memberDir, catalog, root, executionContext });
  assert.equal(specs.length, 12, '12 个工作区仍各起一份后端进程');

  // 收敛前形态：每个工作区一套 30 个工具（360 个工具）。
  const oldToolDefs = specs.flatMap((spec) => FAKE_TOOLS.map((tool) => ({
    name: `mcp__${spec.serverName}__${tool.name}`,
    description: tool.description,
    parameters: tool.inputSchema,
  })));
  assert.equal(oldToolDefs.length, 360);

  const runtime = await createRuntime({ member: { ...member, mcpServers: specs }, memberDir, root });
  try {
    const toolkitTools = runtime.tools.filter((tool) => tool.name.startsWith('mcp__agent-toolkit__'));
    assert.equal(toolkitTools.length, 30, '12 个工作区只注册一套 30 个工具');
    assert.equal(runtime.tools.some((tool) => /^mcp__agent-toolkit-ws-/.test(tool.name)), false, '不再按工作区复制工具名');
    for (const tool of toolkitTools) {
      const props = tool.parameters?.properties ?? {};
      assert.equal(props.workspace?.type, 'string', `${tool.name} 应带 workspace 参数`);
      assert.equal((tool.parameters?.required ?? []).includes('workspace'), false, 'workspace 不能是必填');
    }

    const oldTokens = estimateToolsTokens(oldToolDefs);
    const newTokens = estimateToolsTokens(toolkitTools);
    assert.ok(oldTokens > 0 && newTokens > 0);
    const savedRatio = 1 - newTokens / oldTokens;
    assert.ok(savedRatio > 0.8, `收敛后应省 >80% 工具 Schema 估算 token（实测 ${oldTokens} → ${newTokens}，省 ${(savedRatio * 100).toFixed(1)}%）`);

    const probe = runtime.tools.find((tool) => tool.name === 'mcp__agent-toolkit__probe');
    const parseOut = (out) => JSON.parse(typeof out === 'string' ? out : out.text);
    const fallback = parseOut(await probe.execute({ echo: '默认' }));
    assert.equal(workspaceKey(fallback.workspace), workspaceKey(workspaces[4]), '不传 workspace 时路由到任务 cwd 命中的主工作区');
    assert.deepEqual(fallback.args, { echo: '默认' });
    const routed = parseOut(await probe.execute({ workspace: workspaces[1].replace(/\\/g, '/'), echo: '指定' }));
    assert.equal(workspaceKey(routed.workspace), workspaceKey(workspaces[1]), 'workspace 用正斜杠也能匹配同一目录');
    assert.deepEqual(routed.args, { echo: '指定' }, 'workspace 参数只用于路由，不传给后端工具');
    await assert.rejects(() => probe.execute({ workspace: path.join(root, 'not-a-workspace') }), /WORKSPACE_UNKNOWN/);
    await assert.rejects(() => probe.execute({ workspace: 123 }), /WORKSPACE_INVALID/);

    const records = runtime.mcpServers.filter((item) => item.workspace);
    assert.equal(records.length, 12);
    assert.equal(records.every((item) => item.serverName === 'agent-toolkit'), true, '元数据按入口名记录，供提示词映射工作区');
    assert.equal(runtime.mcpInstructions.length, 1, '同一份服务自述只保留一条');
    assert.equal(runtime.mcpInstructions[0].server, 'agent-toolkit');

    const composed = await composeSystemPrompt({ member, memberDir, sessionId: 's-conv', root, runtime, text: '开始' });
    assert.match(composed.text, /多个工作区共用同一套 mcp__agent-toolkit__ 工具/);
    assert.match(composed.text, /workspace 参数选择工作区/);
    assert.equal((composed.text.match(/FAKE TOOLKIT 服务自述/g) ?? []).length, 1, '服务自述只注入一次，不随工作区重复');
    assert.equal((composed.text.match(/mcp__agent-toolkit-ws-/g) ?? []).length, 0, '提示词不再出现按工作区复制的工具前缀');
    for (const dir of workspaces) {
      assert.ok(composed.text.includes(`${dir} → mcp__agent-toolkit__`), `${dir} 应映射到同一入口前缀`);
    }

    // 本地 policy 过滤：受限制档不能用 Toolkit，可执行档放行；规划模式仍只放行白名单工具。
    const restricted = { profile: { permissionLevel: 'restricted' } };
    const executable = { profile: { permissionLevel: 'executable' } };
    assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit__run_inline' }, restricted), false);
    assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit__run_inline' }, executable), true);
    assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit__run_inline' }, { kind: 'central' }), false);
    assert.equal(isPlanAllowed({ name: 'mcp__agent-toolkit__list' }, { stage: 'planning' }), true);
    assert.equal(isPlanAllowed({ name: 'mcp__agent-toolkit__run_inline' }, { stage: 'planning' }), false);
  } finally {
    runtime.close();
  }
});
