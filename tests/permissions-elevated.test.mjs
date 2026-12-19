// 权限档位、研究规划归属、Memory 身份注入、管理员独立提升运行环境。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const dirs = [];
const servers = [];
const workers = [];
after(async () => {
  for (const pid of workers) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  for (const srv of servers) await new Promise((resolve) => srv.close(resolve));
  for (const d of dirs) await fsp.rm(d, { recursive: true, force: true }).catch(() => {});
});

async function scratch(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const { buildMcpServers } = await import('../kernel/mcp-servers.mjs');
const { permissionPolicyOf, permissionLevelOf } = await import('../kernel/permissions.mjs');
const { isToolAllowedForMember, isPlanAllowed } = await import('../kernel/mcp/policy.mjs');
const { isSecretPath } = await import('../kernel/path-policy.mjs');
const { normalizeResearchPlan, applyResearchPlanAction, finalizeResearchPlanAfterTurn, isResearchPlanToolAllowed } = await import('../kernel/research-plan.mjs');
const { startElevatedWorker, callElevatedTurn, shutdownElevated, elevationStatus, switchMemberPermission, discoveryPath, killProcessTree, forgetElevationToken, elevationToken, createElevationHandshake } = await import('../server/elevation.mjs');
const { runTurn } = await import('../kernel/agent.mjs');
const { normalizeMember } = await import('../server/store.mjs');

test('四档权限是持久配置：默认受限；切换需要确认；旧 kind 不再特殊', async () => {
  const root = await scratch('perm-switch-');
  const memberDir = path.join(root, 'm-1');
  fs.mkdirSync(memberDir, { recursive: true });
  const member = normalizeMember({ id: 'm-1', profile: {} });
  assert.equal(member.profile.permissionLevel, 'restricted');
  assert.equal(permissionLevelOf(member), 'restricted');
  assert.equal(permissionPolicyOf(member).toolkitRequiredForWorkspace, false);
  assert.equal(permissionPolicyOf(member).toolkit, false);
  assert.equal(permissionPolicyOf(member).allowAnyWrite, false);
  await assert.rejects(() => switchMemberPermission({ member, memberDir, root, permissionLevel: 'user', confirm: false }), /PERMISSION_CHANGE_CONFIRM_REQUIRED/);
  const changed = await switchMemberPermission({ member, memberDir, root, permissionLevel: 'user', confirm: true });
  assert.equal(changed.changed, true);
  assert.equal(permissionLevelOf(member), 'user');
  assert.equal(permissionPolicyOf(member).allowAnyWrite, true);
  assert.equal(permissionPolicyOf(member).directExec, true);
  // 旧 kind='central' 不再特殊：按权限档位（默认受限制）处理，也能切档，研究规划是会话模式
  const central = normalizeMember({ id: 'm-c', kind: 'central' });
  assert.equal(permissionLevelOf(central), 'restricted');
  assert.equal(permissionPolicyOf(central).researchPlanning, true);
  const centralDir = path.join(root, 'm-c');
  fs.mkdirSync(centralDir, { recursive: true });
  const switched = await switchMemberPermission({ member: central, memberDir: centralDir, root, permissionLevel: 'executable', confirm: true });
  assert.equal(switched.permissionLevel, 'executable');
  assert.equal(permissionLevelOf(central), 'executable');
  assert.equal(permissionPolicyOf(central).toolkit, true);
  assert.equal(permissionPolicyOf(central).directExec, false);

  // 管理员提升启动失败（这里用不存在的 worker 脚本模拟 UAC 取消/启动失败）：原档位保持不变
  const prevDirect = process.env.MY_AGENT_ELEVATION_TEST_DIRECT;
  process.env.MY_AGENT_ELEVATION_TEST_DIRECT = '1';
  try {
    const before = permissionLevelOf(member);
    await assert.rejects(() => switchMemberPermission({
      member, memberDir, root, permissionLevel: 'admin', confirm: true,
      workerPath: path.join(root, 'no-such-elevated-worker.mjs'), timeoutMs: 800,
    }), /ELEVATION_START_TIMEOUT|ELEVATION/);
    assert.equal(permissionLevelOf(member), before, '启动失败不能把档位改成 admin');
    assert.equal(elevationStatus(memberDir).state, 'stopped');
  } finally {
    if (prevDirect === undefined) delete process.env.MY_AGENT_ELEVATION_TEST_DIRECT;
    else process.env.MY_AGENT_ELEVATION_TEST_DIRECT = prevDirect;
  }
});

test('研究规划状态机与阶段工具门禁：研究阶段只调查，规划阶段才允许 Plan/Strategy', () => {
  let state = normalizeResearchPlan({});
  assert.equal(state.status, 'not_started');
  state = applyResearchPlanAction(state, 'start_research');
  assert.equal(state.status, 'researching');
  assert.equal(isPlanAllowed({ name: 'goal_create' }, { stage: 'research' }), true);
  assert.equal(isPlanAllowed({ name: 'plan_create' }, { stage: 'research' }), false);
  assert.equal(isPlanAllowed({ name: 'strategy_propose' }, { stage: 'research' }), false);
  assert.equal(isPlanAllowed({ name: 'plan_create' }, { stage: 'planning' }), true);
  assert.equal(isResearchPlanToolAllowed({ name: 'write' }, 'planning'), true); // 写工具由主白名单拦截
  const done = finalizeResearchPlanAfterTurn(state, { ok: true });
  assert.equal(done.status, 'research_done');
  const planning = applyResearchPlanAction(done, 'start_planning');
  assert.equal(planning.status, 'planning');
  assert.equal(finalizeResearchPlanAfterTurn(planning, { ok: true, hasPendingPlan: true }).status, 'plan_pending');
  assert.equal(finalizeResearchPlanAfterTurn(planning, { ok: true, hasApprovedPlan: true }).status, 'plan_confirmed');
  assert.equal(finalizeResearchPlanAfterTurn(planning, { ok: true, hasOpenQuestion: true }).status, 'waiting_info');
  assert.equal(finalizeResearchPlanAfterTurn(planning, { ok: false, error: true }).status, 'failed');
});

test('Memory 身份由 Host 注入：成员标识 + Host/Member 私有关系，模型不能自报', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-id-'));
  dirs.push(home);
  const member = { id: 'm-abc123', kind: 'dispatched', profile: { permissionLevel: 'restricted' }, mcp: ['memory'] };
  const catalog = { memory: { transport: 'stdio', command: 'node', args: ['x'], env: { MEMORY_ROOT: 'C:/my/memory' } } };
  const servers = buildMcpServers({ member, memberDir: path.join(home, 'm'), catalog, root: home });
  assert.equal(servers.length, 1);
  const env = servers[0].env;
  assert.equal(env.MEMORY_ROOT, 'C:/my/memory');
  assert.equal(env.MEMORY_AGENT_ID, 'my-agent:m-abc123');
  const profile = JSON.parse(env.MEMORY_ACCESS_PROFILE);
  assert.equal(profile.name, 'my-agent:restricted');
  assert.ok(profile.readAgents.includes('my-agent'), '成员可读 Host 私有记忆（agent_private owner=my-agent）');
  assert.ok(profile.readAgents.includes('my-agent:m-abc123'), '成员可读自己的私有记忆');
  assert.equal(profile.readAgents.includes('*'), false, '不能读其他委员私有记忆');
  assert.ok(profile.collectEvents === true);
});

test('MCP 路由：受限制只放读类，可执行另加注册工作区的 agent-toolkit，用户与管理员全放', () => {
  const restricted = { profile: { permissionLevel: 'restricted' } };
  const executable = { profile: { permissionLevel: 'executable' } };
  const user = { profile: { permissionLevel: 'user' } };
  const admin = { profile: { permissionLevel: 'admin' } };
  assert.equal(isToolAllowedForMember({ name: 'mcp__browser__doctor' }, restricted), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__browser__tabs' }, restricted), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__browser__launch' }, restricted), true, '2026-12-19 受控例外：共享 Chrome launch 按任务需要允许');
  assert.equal(isToolAllowedForMember({ name: 'mcp__browser__fetch' }, restricted), false);
  assert.equal(isToolAllowedForMember({ name: 'mcp__browser__harvest' }, restricted), false);
  assert.equal(isToolAllowedForMember({ name: 'mcp__browser__eval' }, restricted), false);
  assert.equal(isToolAllowedForMember({ name: 'mcp__browser__launch' }, user), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__browser__eval' }, restricted), false);
  assert.equal(isToolAllowedForMember({ name: 'mcp__github__github_search_code' }, restricted), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__github__github_create_issue' }, restricted), false);
  assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit__run_inline' }, restricted), false);
  assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit__run_inline' }, executable), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit__run_inline' }, user), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit__run_inline' }, admin), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit__run_inline' }, { kind: 'central' }), false, '旧 kind 不再特殊（默认受限制）');
  // 多工作区时服务名被复制成 agent-toolkit-<目录slug>：策略必须照样认它
  assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit-my-agent__run_inline' }, executable), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit-agent-toolkit__capability_invoke' }, executable), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit-my-agent__run_inline' }, restricted), false);
  assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit-my-agent__run_inline' }, { kind: 'central' }), false);
  assert.equal(isPlanAllowed({ name: 'mcp__agent-toolkit-my-agent__workflow_result' }, { stage: 'planning' }), true);
  assert.equal(isPlanAllowed({ name: 'mcp__agent-toolkit-my-agent__run_inline' }, { stage: 'planning' }), false);
  assert.equal(isToolAllowedForMember({ name: 'mcp__memory__memory_search' }, restricted), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__unknown__mutate' }, restricted), false);
  // 内置写工具按档位：受限制/可执行不可用，用户/管理员可用
  assert.equal(isToolAllowedForMember({ name: 'write' }, restricted), false);
  assert.equal(isToolAllowedForMember({ name: 'edit' }, executable), false);
  assert.equal(isToolAllowedForMember({ name: 'write' }, user), true);
  assert.equal(isToolAllowedForMember({ name: 'edit' }, admin), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__browser__eval' }, user), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__unknown__mutate' }, user), true);
});

test('管理员档位：独立提升进程启动、执行真实模型轮次、停止并清理（测试用 direct 启动，不弹 UAC）', async () => {
  const root = await scratch('elevated-home-');
  const memberDir = path.join(root, 'data', 'members', 'm-admin');
  fs.mkdirSync(path.join(memberDir, 'kernel'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  // 假模型端点：OpenAI 兼容 SSE
  const modelServer = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (p) => res.write(`data: ${JSON.stringify(p)}\n\n`);
    send({ choices: [{ delta: { content: 'elevated-ok' } }] });
    send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } });
    res.write('data: [DONE]\n\n');
    res.end();
  });
  servers.push(modelServer);
  await new Promise((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${modelServer.address().port}/v1`;
  fs.writeFileSync(path.join(root, 'models.json'), JSON.stringify({
    default: { provider: 'local', model: 'm' },
    providers: { local: { baseURL: base, apiKey: 'test', models: [{ id: 'm' }] } },
  }), 'utf8');
  const member = normalizeMember({
    id: 'm-admin', name: '管理员委员', kind: 'dispatched',
    profile: { permissionLevel: 'admin' },
    model: { provider: 'local', model: 'm' },
    mcp: [], sessions: [],
  });
  fs.writeFileSync(path.join(memberDir, 'member.json'), JSON.stringify(member, null, 2), 'utf8');
  const prevDirect = process.env.MY_AGENT_ELEVATION_TEST_DIRECT;
  process.env.MY_AGENT_ELEVATION_TEST_DIRECT = '1';
  let started = null;
  try {
    started = await startElevatedWorker({
      memberDir, root, workerPath: path.join(REPO, 'kernel', 'elevated-worker.mjs'), timeoutMs: 15000,
    });
    workers.push(started.pid);
    assert.notEqual(started.pid, process.pid, '必须是独立进程，不是主 Host 内标记');
    assert.equal(elevationStatus(memberDir).state, 'running');
    // 令牌不落盘：discovery 只有运行状态，委员目录里也不留令牌文件
    const discoveryRaw = fs.readFileSync(discoveryPath(memberDir), 'utf8');
    assert.equal('token' in JSON.parse(discoveryRaw), false, 'discovery 文件不许含认证令牌');
    assert.equal(discoveryRaw.includes(started.token ?? '@@none@@'), false);
    for (const name of fs.readdirSync(memberDir)) {
      assert.equal(/token/i.test(name), false, `委员目录里不许留令牌文件：${name}`);
    }
    // 令牌只在内存里：磁盘上任何地方都不该有它，也不再打系统临时目录的令牌文件
    const memoryToken = elevationToken(memberDir);
    assert.ok(typeof memoryToken === 'string' && memoryToken.length >= 32, '令牌只在 Host 内存里');
    for (const name of fs.readdirSync(memberDir)) {
      const full = path.join(memberDir, name);
      if (fs.statSync(full).isFile()) assert.equal(fs.readFileSync(full, 'utf8').includes(memoryToken), false, `${name} 不许出现明文令牌`);
    }
    assert.equal(fs.readdirSync(os.tmpdir()).filter((name) => /^my-agent-elevation-.*\.token$/i.test(name)).length, 0, '不应再生成临时令牌文件');
    const events = [];
    const result = await callElevatedTurn({
      memberDir,
      payload: { id: 'e1', sessionId: 's-elev', text: '回复 elevated-ok', attachments: [], mode: '' },
      onEvent: (event) => events.push(event),
    });
    assert.ok(result.events.some((e) => e.type === 'session' && e.elevation === true));
    const final = result.events.find((e) => e.type === 'final');
    assert.ok(final, '提升进程要交回 final');
    assert.match(String(final.text ?? ''), /elevated-ok/);
    assert.equal(elevationStatus(memberDir).pid, started.pid, '同一提升进程复用');
    const stopped = await shutdownElevated(memberDir);
    assert.equal(stopped.ok, true);
    assert.equal(elevationStatus(memberDir).state, 'stopped');
  } finally {
    if (started) { try { await shutdownElevated(memberDir); } catch { /* ignore */ } }
    if (prevDirect === undefined) delete process.env.MY_AGENT_ELEVATION_TEST_DIRECT;
    else process.env.MY_AGENT_ELEVATION_TEST_DIRECT = prevDirect;
  }
});

test('管理员 Worker 每轮校验档位：委员被改成 restricted 后拒绝执行', async () => {
  const root = await scratch('elevated-recheck-');
  const memberDir = path.join(root, 'data', 'members', 'm-recheck');
  fs.mkdirSync(memberDir, { recursive: true });
  const member = normalizeMember({ id: 'm-recheck', name: '复核委员', kind: 'dispatched', profile: { permissionLevel: 'admin' }, mcp: [], sessions: [] });
  fs.writeFileSync(path.join(memberDir, 'member.json'), JSON.stringify(member, null, 2), 'utf8');
  const prevDirect = process.env.MY_AGENT_ELEVATION_TEST_DIRECT;
  process.env.MY_AGENT_ELEVATION_TEST_DIRECT = '1';
  let started = null;
  try {
    started = await startElevatedWorker({ memberDir, root, workerPath: path.join(REPO, 'kernel', 'elevated-worker.mjs'), timeoutMs: 15000 });
    workers.push(started.pid);
    // 档位被降级（或委员被改成非特派）：旧提升进程必须拒绝继续干活
    fs.writeFileSync(path.join(memberDir, 'member.json'), JSON.stringify({ ...member, profile: { ...member.profile, permissionLevel: 'restricted' } }, null, 2), 'utf8');
    const result = await callElevatedTurn({ memberDir, payload: { id: 'e2', sessionId: 's-recheck', text: '随便干点活', attachments: [], mode: '' } });
    const final = result.events.find((e) => e.type === 'final');
    assert.ok(final, '被拒绝时也要交回 final');
    assert.match(String(final.error ?? final.text ?? ''), /PERMISSION_NOT_ADMIN/, '必须按档位拒绝，不能照常执行');
  } finally {
    if (started) { try { await shutdownElevated(memberDir); } catch { /* ignore */ } }
    if (prevDirect === undefined) delete process.env.MY_AGENT_ELEVATION_TEST_DIRECT;
    else process.env.MY_AGENT_ELEVATION_TEST_DIRECT = prevDirect;
  }
});

test('权限降级：提升进程没停下来就不许改档位；停下来了才改', async () => {
  const root = await scratch('elevated-stop-');
  const memberDir = path.join(root, 'data', 'members', 'm-stop');
  fs.mkdirSync(memberDir, { recursive: true });
  const member = normalizeMember({ id: 'm-stop', name: '降级委员', kind: 'dispatched', profile: { permissionLevel: 'admin' }, mcp: [], sessions: [] });
  // 一个不会自己退出的“提升进程”占位（真实进程，能验证 alive 判定）
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  workers.push(child.pid);
  fs.writeFileSync(discoveryPath(memberDir), JSON.stringify({
    pid: child.pid, port: 1, memberId: 'm-stop', home: root, startedAt: new Date().toISOString(), elevated: true,
  }), 'utf8');

  // 1) taskkill 失败、进程还活着 → 拒绝降级，档位与运行环境都不变
  const failingKill = () => ({ status: 1, error: new Error('mock: taskkill failed') });
  await assert.rejects(
    () => switchMemberPermission({ member, memberDir, root, permissionLevel: 'user', confirm: true, spawnKill: failingKill }),
    /ELEVATION_SHUTDOWN_FAILED/,
  );
  assert.equal(permissionLevelOf(member), 'admin', '进程没停就不许改档位');
  assert.equal(elevationStatus(memberDir).state, 'orphaned', '运行环境还在（进程活着）');

  // 2) taskkill 正常 → 确认进程真的退出，才把档位改成 user
  const changed = await switchMemberPermission({ member, memberDir, root, permissionLevel: 'user', confirm: true });
  assert.equal(changed.changed, true);
  assert.equal(permissionLevelOf(member), 'user');
  assert.equal(elevationStatus(memberDir).state, 'stopped');
  assert.equal(fs.existsSync(discoveryPath(memberDir)), false, '降级后不该留 discovery 文件');
  await killProcessTree(child.pid);
});

test('Host 重启后：内存令牌丢失 → 旧提升进程标 orphaned，重新启动时会先结束它再建新的', async () => {
  const root = await scratch('elevated-restart-');
  const memberDir = path.join(root, 'data', 'members', 'm-restart');
  fs.mkdirSync(memberDir, { recursive: true });
  const member = normalizeMember({ id: 'm-restart', name: '重启委员', kind: 'dispatched', profile: { permissionLevel: 'admin' }, mcp: [], sessions: [] });
  fs.writeFileSync(path.join(memberDir, 'member.json'), JSON.stringify(member, null, 2), 'utf8');
  const prevDirect = process.env.MY_AGENT_ELEVATION_TEST_DIRECT;
  process.env.MY_AGENT_ELEVATION_TEST_DIRECT = '1';
  let first = null;
  let second = null;
  try {
    first = await startElevatedWorker({ memberDir, root, workerPath: path.join(REPO, 'kernel', 'elevated-worker.mjs'), timeoutMs: 15000 });
    workers.push(first.pid);
    assert.equal(elevationStatus(memberDir).state, 'running');
    // 模拟 Host 重启：进程内存清空，磁盘上还留着 discovery
    forgetElevationToken(memberDir);
    const orphaned = elevationStatus(memberDir);
    assert.equal(orphaned.state, 'orphaned');
    assert.equal(orphaned.usable, false);
    // 重新建立：先结束旧的（不靠令牌），再起新的
    second = await startElevatedWorker({ memberDir, root, workerPath: path.join(REPO, 'kernel', 'elevated-worker.mjs'), timeoutMs: 15000 });
    workers.push(second.pid);
    assert.notEqual(second.pid, first.pid, '必须重建提升进程，不能继承旧进程');
    assert.equal(elevationStatus(memberDir).state, 'running');
    let oldAlive = true;
    try { process.kill(first.pid, 0); } catch { oldAlive = false; }
    assert.equal(oldAlive, false, '旧提升进程必须已被结束');
  } finally {
    try { await shutdownElevated(memberDir); } catch { /* ignore */ }
    if (prevDirect === undefined) delete process.env.MY_AGENT_ELEVATION_TEST_DIRECT;
    else process.env.MY_AGENT_ELEVATION_TEST_DIRECT = prevDirect;
  }
});

test('秘密目录单一权威：Host 把同一套目录显式传给 Toolkit 子进程', async () => {
  const root = await scratch('perm-secret-');
  const s1 = path.join(root, 'secret-a');
  const s2 = path.join(root, 'secret-b');
  fs.mkdirSync(s1, { recursive: true });
  fs.mkdirSync(s2, { recursive: true });
  const member = { id: 'm-sec', kind: 'dispatched', profile: { permissionLevel: 'restricted' }, mcp: ['agent-toolkit'], workspaces: [root] };
  const catalog = { 'agent-toolkit': { transport: 'stdio', command: process.execPath, args: ['x'], env: {}, workspaceArg: true } };
  const prev = process.env.MY_AGENT_SECRET_DIRS;
  try {
    // 默认：只有 C:/my/key
    delete process.env.MY_AGENT_SECRET_DIRS;
    const def = buildMcpServers({ member, memberDir: path.join(root, 'm'), catalog, root });
    assert.equal(def.length, 1);
    assert.equal(def[0].env.AGENT_TOOLKIT_SECRET_DIRS, 'C:/my/key');
    assert.equal(isSecretPath('C:/my/key/vault.json', { root }), true);
    // 用户加两个自定义目录：只改 Host 一处配置，Toolkit 收到的是同一套
    process.env.MY_AGENT_SECRET_DIRS = `${s1};${s2}`;
    const custom = buildMcpServers({ member, memberDir: path.join(root, 'm'), catalog, root });
    assert.equal(custom[0].env.AGENT_TOOLKIT_SECRET_DIRS, [path.resolve(s1), path.resolve(s2)].join(';'));
    assert.equal(custom[0].env.MY_WORKSHOP_SECRET_DIRS, custom[0].env.AGENT_TOOLKIT_SECRET_DIRS);
    assert.equal(isSecretPath(path.join(s1, 'vault.json'), { root }), true);
    assert.equal(isSecretPath(path.join(s2, 'nested', 'k.json'), { root }), true);
    assert.equal(isSecretPath(path.join(root, 'public.txt'), { root }), false, '普通目录仍然可读');
  } finally {
    if (prev === undefined) delete process.env.MY_AGENT_SECRET_DIRS;
    else process.env.MY_AGENT_SECRET_DIRS = prev;
  }
});

test('管理员握手：一次性、并发只发一次、过期拒绝、路径不对拒绝', async () => {
  const token = 'elevation-handshake-token-0123456789';
  const handshake = await createElevationHandshake(token, { ttlMs: 5000 });
  try {
    const results = await Promise.all(Array.from({ length: 5 }, async () => {
      const res = await fetch(handshake.url);
      return { status: res.status, body: await res.json().catch(() => null) };
    }));
    const ok = results.filter((item) => item.status === 200);
    assert.equal(ok.length, 1, '并发请求里只能有一个领到令牌');
    assert.equal(ok[0].body.token, token);
    assert.equal(results.filter((item) => item.status === 410).length, 4, '其余都是已领取');
    assert.equal(handshake.claimed(), true);
    const wrongPath = await fetch(handshake.url.replace('/handshake/', '/other/'));
    assert.equal(wrongPath.status, 404);
  } finally {
    handshake.close();
  }
  const shortLived = await createElevationHandshake('expire-token', { ttlMs: 30 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 80));
    const res = await fetch(shortLived.url);
    assert.equal(res.status, 410);
    assert.equal((await res.json()).error, 'EXPIRED');
  } finally {
    shortLived.close();
  }
});

test('管理员 Worker 没有有效握手就退出（旧的 --token-file 不再被接受）', async () => {
  const root = await scratch('elevated-nohandshake-');
  const memberDir = path.join(root, 'data', 'members', 'm-nh');
  fs.mkdirSync(memberDir, { recursive: true });
  // 1) 旧的 --token-file 已不再识别：给了令牌文件也拿不到令牌
  const oldTokenFile = path.join(root, 'old.token');
  fs.writeFileSync(oldTokenFile, 'legacy-token-value', 'utf8');
  const childA = spawn(process.execPath, [
    path.join(REPO, 'kernel', 'elevated-worker.mjs'), '--elevated', '--member-dir', memberDir, '--home', root, '--token-file', oldTokenFile,
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const codeA = await new Promise((resolve) => childA.on('close', resolve));
  assert.equal(codeA, 2, '没有握手令牌必须以 2 退出');
  // 2) 握手地址连不上同样退出，不写 discovery
  const childB = spawn(process.execPath, [
    path.join(REPO, 'kernel', 'elevated-worker.mjs'), '--elevated', '--member-dir', memberDir, '--home', root,
    '--handshake', 'http://127.0.0.1:1/handshake/0123456789abcdef0123456789abcdef',
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const codeB = await new Promise((resolve) => childB.on('close', resolve));
  assert.equal(codeB, 2);
  assert.equal(fs.existsSync(discoveryPath(memberDir)), false, '拿不到令牌不能写 discovery');
});
