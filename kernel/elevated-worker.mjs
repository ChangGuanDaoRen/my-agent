#!/usr/bin/env node
// 管理员档位委员的独立提升运行进程（由 Host 经 PowerShell Start-Process -Verb RunAs 启动）。
// 模型循环、MCP 子进程与直接工具都在本进程的 Token 下运行；Host 只通过本机 loopback HTTP + 随机令牌通信。
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { runTurn, createRuntime } from './agent.mjs';
import { buildMcpServers } from './mcp-servers.mjs';
import { runtimeFingerprint } from './runtime-fingerprint.mjs';
import { sessionExecutionContext, executionCwd } from './execution-context.mjs';
import { loadModel } from './model.mjs';

function argValue(name, fallback = '') {
  const index = process.argv.indexOf(name);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

const memberDir = path.resolve(argValue('--member-dir'));
const root = path.resolve(argValue('--home', process.env.MY_AGENT_HOME || path.dirname(memberDir)));
const handshakeUrl = argValue('--handshake');
process.env.MY_AGENT_HOME = root;
process.env.MY_AGENT_MEMBER_DIR = memberDir;
// 启动握手：凭一次性、短时有效的 loopback 握手地址取令牌（令牌不落盘）。
// 旧版本用 --token-file 把令牌写进系统临时目录；新 Host 不再发这个参数。
async function claimHandshakeToken() {
  if (!handshakeUrl || !/^http:\/\/127\.0\.0\.1:\d+\/handshake\/[0-9a-f]+$/.test(handshakeUrl)) return '';
  try {
    const res = await fetch(handshakeUrl, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return '';
    const data = await res.json().catch(() => null);
    return typeof data?.token === 'string' ? data.token.trim() : '';
  } catch {
    return '';
  }
}
const token = await claimHandshakeToken();
if (!token) {
  process.stderr.write('elevated-worker: missing handshake token\n');
  process.exit(2);
}
const discoveryFile = path.join(memberDir, 'elevation-runtime.json');

function writeDiscovery(port) {
  // 只写运行状态；认证令牌只在内存里（Host 也只在内存里留一份），不落盘、不给别的委员读。
  const data = {
    pid: process.pid,
    port,
    memberId: path.basename(memberDir),
    home: root,
    startedAt: new Date().toISOString(),
    elevated: true,
  };
  const tmp = `${discoveryFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, discoveryFile);
  try { fs.chmodSync(discoveryFile, 0o600); } catch { /* Windows 沿用目录 ACL */ }
}

function removeDiscovery() {
  try {
    const data = readJson(discoveryFile, null);
    if (data?.pid === process.pid) fs.unlinkSync(discoveryFile);
  } catch { /* 已删 */ }
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

let runtimeEntry = null;
let activeController = null;
let queue = Promise.resolve();
let shuttingDown = false;

async function ensureRuntime(member, emitTurn, sessionId) {
  const key = JSON.stringify({
    // 与 kernel/main.mjs 共用同一套源码指纹，避免两份 runtime key 逻辑漂移。
    code: runtimeFingerprint(),
    mcp: member.mcp,
    mcpServers: member.mcpServers,
    workshop: member.workshop,
    workspaces: member.workspaces,
    writeRoot: member.writeRoot,
    writeRoots: member.writeRoots,
    workspace: member.workspace,
    cwd: member.cwd,
    executionContext: member.executionContext ?? null,
    profile: member.profile ?? null,
  });
  if (runtimeEntry && runtimeEntry.key === key) return runtimeEntry.value;
  if (runtimeEntry) runtimeEntry.value.close();
  const value = await createRuntime({ member, memberDir, emit: emitTurn, getSessionId: () => sessionId });
  runtimeEntry = { key, value };
  return value;
}

async function handleTurn(req, res, body) {
  const id = body.id ?? 'turn';
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(sessionId)) {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'BAD_SESSION_ID' }));
    return;
  }
  res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-cache' });
  const emit = (event) => { try { res.write(`${JSON.stringify({ id, ...event })}\n`); } catch { /* 已断开 */ } };
  const controller = new AbortController();
  activeController = { sessionId, controller };
  try {
    const member = readJson(path.join(memberDir, 'member.json'), null);
    if (!member) throw new Error(`MEMBER_NOT_FOUND:${memberDir}`);
    // 每轮都重新确认身份与档位：委员被删、档位被降级之后，旧的提升进程不许再替它干活。
    if (member?.profile?.permissionLevel !== 'admin') {
      throw new Error(`PERMISSION_NOT_ADMIN:管理员档位已失效（当前档位 ${member?.profile?.permissionLevel ?? 'unknown'}），不再执行任务`);
    }
    const model = loadModel(member);
    const executionContext = sessionExecutionContext(member, sessionId);
    member.executionContext = executionContext;
    member.mcpServers = buildMcpServers({
      member, memberDir, root, executionContext,
      catalog: readJson(path.join(root, 'data', 'mcp.json'), {}),
    });
    emit({ type: 'session', sessionId, cwd: executionCwd({ member, executionContext }), elevation: true });
    const active = await ensureRuntime(member, emit, sessionId);
    if (body.text === '' && !(Array.isArray(body.attachments) && body.attachments.length)) throw new Error('EMPTY_PROMPT');
    await runTurn({
      member, memberDir, sessionId,
      text: String(body.text ?? ''),
      attachments: Array.isArray(body.attachments) ? body.attachments : [],
      emit, signal: controller.signal, llm: model, runtime: active,
      mode: body.mode === 'plan' || body.mode === 'research_plan' ? 'plan' : '',
      researchStage: body.researchStage === 'planning' ? 'planning' : 'research',
    });
  } catch (error) {
    const aborted = error?.name === 'AbortError';
    emit({ type: 'final', sessionId, reason: { kind: aborted ? 'stopped' : 'error' }, text: '', error: aborted ? '已停止' : String(error?.message ?? error) });
  } finally {
    activeController = null;
    try { res.write(`${JSON.stringify({ type: 'turn_done', id })}\n`); } catch { /* ignore */ }
    res.end();
  }
}

const server = http.createServer(async (req, res) => {
  if (req.headers['x-elevation-token'] !== token) {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'FORBIDDEN' }));
    return;
  }
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, pid: process.pid, memberDir, elevated: true }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/stop') {
    const body = await readBody(req);
    if (activeController && (!body.sessionId || body.sessionId === activeController.sessionId)) activeController.controller.abort();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, stopped: Boolean(activeController) }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/shutdown') {
    shuttingDown = true;
    if (activeController) activeController.controller.abort();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    setTimeout(() => { try { server.close(); } catch {} removeDiscovery(); process.exit(0); }, 50);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/turn') {
    const body = await readBody(req);
    // 串行处理同一委员的轮次（与常驻 kernel 一致），HTTP 响应各自保持。
    queue = queue.then(() => handleTurn(req, res, body)).catch((error) => {
      try { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(error?.message ?? error) })); } catch {}
    });
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'NOT_FOUND' }));
});

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  writeDiscovery(address.port);
  process.on('SIGINT', () => { if (activeController) activeController.controller.abort(); removeDiscovery(); process.exit(0); });
  process.on('SIGTERM', () => { if (activeController) activeController.controller.abort(); removeDiscovery(); process.exit(0); });
  process.on('exit', removeDiscovery);
});
