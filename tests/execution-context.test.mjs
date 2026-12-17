// Agent 身份与 Workspace 解耦：任务执行上下文、旧字段兼容、迁移、Prompt 与多工作区映射。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

function scratch(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `myagent-ctx-${name}-`));
  dirs.push(dir);
  return dir;
}

const {
  normalizeExecutionContext, setSessionExecutionContext, sessionExecutionContext,
  legacyWorkspaceFields, authorizedWorkspaces, executionWorkspaces, executionCwd,
  migration: _unusedNotHere,
} = await import('../kernel/execution-context.mjs').then((mod) => ({ ...mod, migration: null }));
const { buildMcpServers } = await import('../kernel/mcp-servers.mjs');
const { composeSystemPrompt } = await import('../kernel/prompt/composer.mjs');
const { normalizeMember, createMember, createSession, loadMember, saveMember } = await import('../server/store.mjs');

test('normalizeExecutionContext：路径存在性校验、资源/环境变量校验与 clear', () => {
  const root = scratch('normalize');
  const ws = path.join(root, 'ws');
  const resource = path.join(root, 'input.txt');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(resource, 'x', 'utf8');
  const ctx = normalizeExecutionContext({
    task: '分析项目', workspaces: [ws, ws], cwd: ws, resources: [resource], env: { TASK_MODE: 'check' },
  }, { baseDir: root, checkPaths: true });
  assert.equal(ctx.task, '分析项目');
  assert.deepEqual(ctx.workspaces, [ws]);
  assert.equal(ctx.cwd, ws);
  assert.deepEqual(ctx.resources, [resource]);
  assert.deepEqual(ctx.env, { TASK_MODE: 'check' });
  assert.throws(() => normalizeExecutionContext({ workspaces: [path.join(root, 'missing')] }, { baseDir: root, checkPaths: true }), /TASK_WORKSPACE_MISSING/);
  assert.throws(() => normalizeExecutionContext({ cwd: resource }, { baseDir: root, checkPaths: true }), /TASK_CWD_NOT_DIR/);
  assert.throws(() => normalizeExecutionContext({ env: { 'bad-key': 'x' } }, { baseDir: root, checkPaths: false }), /TASK_ENV_BAD_KEY/);

  const member = { id: 'm-test', sessions: [{ id: 's-1', title: '任务' }] };
  setSessionExecutionContext(member, 's-1', { workspaces: [ws], cwd: ws }, { baseDir: root });
  assert.equal(sessionExecutionContext(member, 's-1').workspaces[0], ws);
  setSessionExecutionContext(member, 's-1', { clear: true }, { baseDir: root });
  assert.equal(member.sessions[0].executionContext, null);
  assert.throws(() => setSessionExecutionContext(member, 's-nope', { workspaces: [ws] }, { baseDir: root }), /SESSION_NOT_FOUND/);
});

test('Member 不再要求固定 Workspace：dispatched 无工作区也能创建，且不启动带工作区的 toolkit 进程', () => {
  const home = scratch('home');
  process.env.MY_AGENT_HOME = home;
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });
  const member = normalizeMember(createMember({ name: '无绑定委员', kind: 'dispatched' }));
  assert.equal(member.workspaceMode, 'unbound');
  assert.deepEqual(member.workspaces, []);
  assert.deepEqual(member.authority?.workspaces ?? [], []);
  assert.deepEqual(legacyWorkspaceFields(member), []);
  assert.equal(member.writeRoot, 'C:/central');
  assert.deepEqual(member.writeRoots, ['C:/central']);
  assert.equal(member.profile.permissionLevel, 'restricted');
  assert.equal(member.kind, 'dispatched');
  const catalog = { 'agent-toolkit': { transport: 'stdio', command: 'node', args: ['mcp.mjs'], workspaceArg: true } };
  const servers = buildMcpServers({ member: { ...member, mcp: ['agent-toolkit'] }, memberDir: '', catalog, root: home });
  assert.equal(servers.length, 1);
  assert.equal(servers[0].serverName, 'agent-toolkit');
  assert.equal(servers[0].args.includes('--workspace'), false, '未给任务上下文时不能拿默认目录冒充工作区');
  assert.equal(servers[0].workspace, undefined);
});

test('旧 Member 字段保留兼容：旧记录 normalize 后仍可按旧工作区运行，同时标出旧字段与 Authority', () => {
  const alpha = scratch('alpha');
  const legacy = normalizeMember({
    id: 'm-old', kind: 'dispatched', workshop: alpha, workspace: alpha, workspaces: [alpha],
    writeRoot: alpha, writeRoots: [alpha], mcp: ['agent-toolkit'],
  });
  assert.equal(legacy.workspaceMode, 'legacy-workspaces');
  assert.deepEqual(legacy.workspaces, [alpha]);
  assert.equal(legacy.workshop, alpha);
  assert.deepEqual(legacy.workspace, alpha);
  assert.deepEqual(legacy.writeRoots, ['C:/central'], '默认受限档位只直接写中央区域，工作区通过 Toolkit');
  assert.equal(legacy.writeRoot, 'C:/central');
  assert.equal(legacy.profile.permissionLevel, 'restricted');
  assert.ok(legacyWorkspaceFields(legacy).includes('workshop'));
  assert.ok(authorizedWorkspaces(legacy).includes(alpha));
  assert.deepEqual(executionWorkspaces({ member: legacy }), [alpha]);
});

test('同一 Agent 的两个会话可映射到不同任务 Workspace，并携带 cwd/资源/env；不改写委员字段', () => {
  const base = scratch('multi');
  const alpha = path.join(base, 'alpha');
  const beta = path.join(base, 'beta');
  const input = path.join(base, 'task-input.txt');
  fs.mkdirSync(alpha); fs.mkdirSync(beta); fs.writeFileSync(input, '输入', 'utf8');
  const member = {
    id: 'm-1', kind: 'dispatched', workspaceMode: 'unbound', workspaces: [], mcp: ['agent-toolkit'], writeRoots: ['C:/central'],
    sessions: [{ id: 's-alpha' }, { id: 's-beta' }],
  };
  setSessionExecutionContext(member, 's-alpha', { task: 'A 任务', workspaces: [alpha, beta], cwd: alpha, resources: [input], env: { TASK_ID: 'alpha' } }, { baseDir: base });
  setSessionExecutionContext(member, 's-beta', { task: 'B 任务', workspaces: [beta], env: { TASK_ID: 'beta' } }, { baseDir: base });
  const catalog = { 'agent-toolkit': { transport: 'stdio', command: 'node', args: ['mcp.mjs'], workspaceArg: true } };
  const ctxA = sessionExecutionContext(member, 's-alpha');
  const ctxB = sessionExecutionContext(member, 's-beta');
  const serversA = buildMcpServers({ member: { ...member, mcpServers: [] }, executionContext: ctxA, catalog });
  const serversB = buildMcpServers({ member: { ...member, mcpServers: [] }, executionContext: ctxB, catalog });
  assert.equal(serversA.length, 2, '一次任务映射两个 Workspace 时各起一份执行引擎进程');
  assert.deepEqual(serversA.map((s) => s.args.slice(-2)), [['--workspace', alpha], ['--workspace', beta]]);
  assert.notEqual(serversA[0].serverName, serversA[1].serverName);
  assert.deepEqual(serversB[0].args.slice(-2), ['--workspace', beta]);
  assert.equal(serversA[0].env.TASK_ID, 'alpha');
  assert.equal(serversB[0].env.TASK_ID, 'beta');
  assert.equal(executionCwd({ member: { cwd: base }, executionContext: null }), base);
  assert.equal(executionCwd({ member, executionContext: ctxA }), alpha);
  assert.deepEqual(member.authority?.workspaces ?? [], []);
  assert.deepEqual(member.writeRoots, ['C:/central']);
});

test('Prompt Composer：任务执行上下文进提示词（不泄露 env 值），任务工作区项目规则被加载，写权限按委员类型提示', async () => {
  const root = scratch('prompt');
  const ws = path.join(root, 'project');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# 任务项目规则\n- 只改 src\n', 'utf8');
  const memberDir = path.join(root, 'data', 'members', 'm-test');
  fs.mkdirSync(path.join(memberDir, 'memory'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data', 'rules', 'global'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data', 'rules', 'hosts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'rules', 'global', '00-a.md'), '# 全局\n- 规则\n', 'utf8');
  fs.writeFileSync(path.join(root, 'data', 'rules', 'hosts', 'my-agent.md'), '# Host\n- 规则\n', 'utf8');
  fs.mkdirSync(path.join(root, 'data', 'skills'), { recursive: true });
  const member = {
    id: 'm-test', kind: 'dispatched', workspaceMode: 'unbound', workspaces: [], writeRoots: [path.join(root, 'writable')],
    cwd: path.join(root, 'committee'),
    sessions: [{ id: 's-task', executionContext: { task: '把报告写完', workspaces: [ws], cwd: ws, resources: [path.join(root, 'input.txt')], env: { TASK_SECRET: 'do-not-print-value' } } }],
  };
  const { text, meta } = await composeSystemPrompt({ member, memberDir, sessionId: 's-task', root, runtime: { tools: [], mcpServers: [] } });
  assert.match(text, /任务执行上下文/);
  assert.match(text, /把报告写完/);
  assert.ok(text.includes(ws));
  assert.match(text, /只改 src/);
  assert.match(text, /任务环境变量名（不显示值）：TASK_SECRET/);
  assert.equal(text.includes('do-not-print-value'), false, '任务 env 值不能进提示词');
  assert.match(text, /不是 Agent 身份/);
  assert.match(text, /受限档位/);
  assert.match(text, /读取全盘/);
  assert.match(text, /agent-toolkit Toolkit/);
  assert.ok(meta.executionContext.workspaces.includes(ws));
});

test('迁移脚本：默认 dry-run 不改文件，--apply 备份后补 Authority/标记且保留旧字段', async () => {
  const root = scratch('migrate');
  const membersDir = path.join(root, 'data', 'members');
  const memberDir = path.join(membersDir, 'm-old');
  fs.mkdirSync(memberDir, { recursive: true });
  const legacy = { id: 'm-old', name: '旧委员', kind: 'dispatched', workshop: 'C:/work/a', workspace: 'C:/work/a', workspaces: ['C:/work/a'], sessions: [] };
  const file = path.join(memberDir, 'member.json');
  fs.writeFileSync(file, JSON.stringify(legacy, null, 2), 'utf8');
  const { migrateMembersRoot } = await import('../scripts/migrate-workspace-context.mjs');
  const dry = migrateMembersRoot(root, { dryRun: true });
  assert.equal(dry[0].changed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), legacy, 'dry-run 不改文件');
  const applied = migrateMembersRoot(root, { dryRun: false });
  assert.equal(applied[0].changed, true);
  assert.ok(applied[0].backup && fs.existsSync(applied[0].backup));
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.workshop, 'C:/work/a', '旧字段不能删');
  assert.equal(after.workspaceMode, 'legacy-workspaces');
  assert.ok(after.authority.workspaces.includes(path.resolve('C:/work/a')));
  assert.ok(after.migration.workspaceDecoupledAt);
  // 迁移后的记录仍可被 Host normalize 读取运行
  const loaded = normalizeMember(after);
  assert.equal(loaded.sessions.length, 0);
  assert.equal(loaded.workspaces[0], 'C:/work/a');
});

test('Execution Context 敏感环境变量：禁止明文存盘，引用在运行时解析，API/工具视图脱敏', async () => {
  const root = scratch('secrets');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const member = { id: 'm-sec', kind: 'central', sessions: [{ id: 's-1' }], writeRoots: [path.join(root, 'w')] };
  assert.throws(
    () => setSessionExecutionContext(member, 's-1', { workspaces: [ws], env: { OPENAI_API_KEY: 'sk-plain-secret-123456' } }, { baseDir: root }),
    /TASK_ENV_SECRET_REF_REQUIRED/,
  );
  assert.throws(
    () => setSessionExecutionContext(member, 's-1', { env: { GITHUB_TOKEN: 'ghp_plain' } }, { baseDir: root }),
    /TASK_ENV_SECRET_REF_REQUIRED/,
  );
  // 引用形式允许保存；member 对象里不出现明文
  setSessionExecutionContext(member, 's-1', {
    workspaces: [ws], env: { TASK_TOKEN: 'env:MY_TEST_TASK_TOKEN', TASK_MODE: 'check' },
  }, { baseDir: root });
  const savedCtx = sessionExecutionContext(member, 's-1');
  assert.equal(savedCtx.env.TASK_TOKEN, 'env:MY_TEST_TASK_TOKEN');
  assert.equal(JSON.stringify(member).includes('super-secret-value'), false);

  process.env.MY_TEST_TASK_TOKEN = 'super-secret-value';
  try {
    const { executionEnv, redactExecutionContext, redactSensitiveText } = await import('../kernel/execution-context.mjs');
    assert.deepEqual(executionEnv(savedCtx), { TASK_TOKEN: 'super-secret-value', TASK_MODE: 'check' });
    assert.equal(executionEnv(savedCtx, { resolve: false }).TASK_TOKEN, 'env:MY_TEST_TASK_TOKEN');

    // 旧数据里的明文在 API/工具视图一律脱敏，但阅读时仍能兼容
    const legacyCtx = { env: { OPENAI_API_KEY: 'sk-legacy-plain', TASK_MODE: 'check' } };
    const redacted = redactExecutionContext(legacyCtx);
    assert.equal(redacted.env.OPENAI_API_KEY, '[redacted]');
    assert.equal(redacted.env.TASK_MODE, 'check');

    const { createHostTools } = await import('../kernel/tools/index.mjs');
    const memberWithLegacy = { ...member, sessions: [{ id: 's-2', executionContext: legacyCtx }] };
    const tools = createHostTools({ member: memberWithLegacy, memberDir: path.join(root, 'member'), root, writeRoots: [], executionContext: legacyCtx });
    const ecTool = tools.find((t) => t.name === 'execution_context_read');
    const text = await ecTool.execute({});
    assert.equal(text.includes('sk-legacy-plain'), false);
    assert.match(text, /\[redacted\]/);

    assert.equal(redactSensitiveText('call failed token=abc123 key sk-abcdef1234567890').includes('abcdef1234567890'), false);
  } finally {
    delete process.env.MY_TEST_TASK_TOKEN;
  }
});

test('子进程环境白名单：Host 秘密不传给 MCP/Worker，显式 task env 才注入执行引擎', async () => {
  const { safeChildEnv } = await import('../kernel/child-env.mjs');
  const childEnv = safeChildEnv({ EXPLICIT: 'yes' }, { PATH: '/bin', OPENAI_API_KEY: 'sk-host-secret', GITHUB_MCP_TOKEN: 'ghp_host', CLOUDFLARE_API_TOKEN: 'cf-host', MY_AGENT_HOME: 'C:/home' });
  assert.equal(childEnv.PATH, '/bin');
  assert.equal(childEnv.EXPLICIT, 'yes');
  assert.equal(childEnv.MY_AGENT_HOME, 'C:/home');
  assert.equal(childEnv.OPENAI_API_KEY, undefined);
  assert.equal(childEnv.GITHUB_MCP_TOKEN, undefined);
  assert.equal(childEnv.CLOUDFLARE_API_TOKEN, undefined);

  const root = scratch('childenv');
  const ws = path.join(root, 'ws'); fs.mkdirSync(ws);
  process.env.MY_TEST_CHILD_TOKEN = 'resolved-task-secret';
  try {
    const member = { id: 'm-1', kind: 'dispatched', mcp: ['agent-toolkit', 'memory'], sessions: [{ id: 's-1' }] };
    setSessionExecutionContext(member, 's-1', { workspaces: [ws], env: { TASK_TOKEN: 'env:MY_TEST_CHILD_TOKEN', TASK_MODE: 'x' } }, { baseDir: root });
    const catalog = {
      'agent-toolkit': { transport: 'stdio', command: 'node', args: [], workspaceArg: true },
      memory: { transport: 'stdio', command: 'node', args: [] },
    };
    const servers = buildMcpServers({ member, memberDir: path.join(root, 'm'), catalog, root, executionContext: sessionExecutionContext(member, 's-1') });
    const toolkit = servers.find((s) => s.serverName === 'agent-toolkit');
    const memory = servers.find((s) => s.serverName === 'memory');
    assert.equal(toolkit.env.TASK_TOKEN, 'resolved-task-secret');
    assert.equal(memory.env.TASK_TOKEN, undefined, '非执行引擎 MCP 不应拿到任务 env');
    assert.equal(memory.env.TASK_MODE, undefined);
  } finally {
    delete process.env.MY_TEST_CHILD_TOKEN;
  }
});
