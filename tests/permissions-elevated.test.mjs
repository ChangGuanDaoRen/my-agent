// 权限档位、研究规划归属、Memory 身份注入、管理员独立提升运行环境。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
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
const { normalizeResearchPlan, applyResearchPlanAction, finalizeResearchPlanAfterTurn, isResearchPlanToolAllowed } = await import('../kernel/research-plan.mjs');
const { startElevatedWorker, callElevatedTurn, shutdownElevated, elevationStatus, switchMemberPermission } = await import('../server/elevation.mjs');
const { runTurn } = await import('../kernel/agent.mjs');
const { normalizeMember } = await import('../server/store.mjs');

test('三档权限是持久配置：默认受限；切换需要确认；中央委员没有三档权限', async () => {
  const root = await scratch('perm-switch-');
  const memberDir = path.join(root, 'm-1');
  fs.mkdirSync(memberDir, { recursive: true });
  const member = normalizeMember({ id: 'm-1', kind: 'dispatched', profile: {} });
  assert.equal(member.profile.permissionLevel, 'restricted');
  assert.equal(permissionLevelOf(member), 'restricted');
  assert.equal(permissionPolicyOf(member).toolkitRequiredForWorkspace, true);
  await assert.rejects(() => switchMemberPermission({ member, memberDir, root, permissionLevel: 'user', confirm: false }), /PERMISSION_CHANGE_CONFIRM_REQUIRED/);
  const changed = await switchMemberPermission({ member, memberDir, root, permissionLevel: 'user', confirm: true });
  assert.equal(changed.changed, true);
  assert.equal(permissionLevelOf(member), 'user');
  assert.equal(permissionPolicyOf(member).allowAnyWrite, true);
  assert.equal(permissionPolicyOf(member).directExec, true);
  // 中央委员发送研究规划请求被内核直接拒绝
  const central = normalizeMember({ id: 'm-c', kind: 'central' });
  assert.equal(permissionPolicyOf(central).researchPlanning, false);
  assert.throws(() => permissionPolicyOf({ kind: 'central' }).permissionLevel === 'central' ? (() => { throw new Error('ok'); })() : null);
  await assert.rejects(
    () => runTurn({ member: central, memberDir: path.join(root, 'm-c'), sessionId: 's-c', text: 'hi', emit() {}, llm: {}, runtime: { tools: [], close() {} }, mode: 'plan' }),
    /RESEARCH_PLAN_DISPATCHED_ONLY/,
  );
  await assert.rejects(() => switchMemberPermission({ member: central, memberDir, root, permissionLevel: 'admin', confirm: true }), /PERMISSION_DISPATCHED_ONLY/);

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

test('MCP 路由：受限与中央默认拒绝可修改/控制外部系统的工具，agent-toolkit 是受限执行入口', () => {
  const restricted = { kind: 'dispatched', profile: { permissionLevel: 'restricted' } };
  const user = { kind: 'dispatched', profile: { permissionLevel: 'user' } };
  assert.equal(isToolAllowedForMember({ name: 'mcp__browser__doctor' }, restricted), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__browser__eval' }, restricted), false);
  assert.equal(isToolAllowedForMember({ name: 'mcp__github__github_search_code' }, restricted), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__github__github_create_issue' }, restricted), false);
  assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit__run_inline' }, restricted), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit__run_inline' }, { kind: 'central' }), false);
  assert.equal(isToolAllowedForMember({ name: 'mcp__memory__memory_search' }, restricted), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__unknown__mutate' }, restricted), false);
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
