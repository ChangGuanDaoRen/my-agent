#!/usr/bin/env node
// 我们自己的入口：给一个委员、一个会话、一句话，跑一轮，按行吐事件。
//   node kernel/main.mjs --session-id s-xxx "用户这句话"
// 环境：MY_AGENT_MEMBER_DIR（委员目录）、MY_AGENT_HOME（本仓库根）
// 事件：session / status / thinking / text / tool_call / tool_result / final
// 退出码：成功 0，失败 1（错误信息也作为 final 事件给出，面板照原样显示）
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runTurn } from './agent.mjs';
import { serveHost } from './runtime/host-service.mjs';
import { buildMcpServers } from './mcp-servers.mjs';
import { runtimeFingerprint } from './runtime-fingerprint.mjs';
import { sessionExecutionContext, executionCwd } from './execution-context.mjs';
// 模型配置解析搬到 model.mjs（2026-12-13）：服务端旁白也要同一套，留两份会漂。
import { loadModel } from './model.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.MY_AGENT_HOME ? path.resolve(process.env.MY_AGENT_HOME) : path.dirname(HERE);

const emit = (event) => {
  process.stdout.write(`${JSON.stringify(event)}\n`);
};

const SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function parseArgv(argv) {
  const rest = [];
  let sessionId = process.env.MY_AGENT_SESSION_ID ?? '';
  let mode = '';
  let stage = '';
  let serve = false;
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === '--json') continue;
    if (item === '--serve') { serve = true; continue; }
    if (item === '--mode') { mode = argv[index + 1] ?? ''; index += 1; continue; }
    if (item === '--research-stage') { stage = argv[index + 1] ?? ''; index += 1; continue; }
    if (item === '--session-id') { sessionId = argv[index + 1] ?? sessionId; index += 1; continue; }
    if (item === '--member-dir') { process.env.MY_AGENT_MEMBER_DIR = argv[index + 1]; index += 1; continue; }
    if (item === '--text') { rest.push(argv[index + 1] ?? ''); index += 1; continue; }
    rest.push(item);
  }
  return { sessionId, text: rest.join(' ').trim(), serve, mode: (mode === 'plan' || mode === 'research_plan') ? 'plan' : '', stage: stage === 'planning' ? 'planning' : 'research' };
}

/**
 * 常驻模式：一次启动，多轮收活。真实调度在 kernel/runtime/host-service.mjs：
 * Request Admission → SessionActor FIFO → Scheduler（有界并发/公平 Round-Robin）→ Runtime Pool/Lease → RunCoordinator。
 * stdin 每行一个请求：{ id, sessionId, text, action? }；action='stop' 立即路由到对应 Session/Request，不进入 FIFO。
 */
async function serve(memberDir) {
  return serveHost({
    memberDir,
    root: ROOT,
    emitLine: emit,
    ensureModel,
    readJson,
    onDiagnostic: (entry) => {
      try { process.stderr.write(`[host-diag] ${JSON.stringify(entry)}\n`); } catch { /* ignore */ }
    },
  });
}

/** 探一下本地端口通不通；超时/拒绝都算不通。 */
function probePort(host, port, ms = 600) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(ms);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

const ADB_CANDIDATES = [
  process.env.PHONE_ADB,
  'adb',
  'C:/Program Files (x86)/pcsuite/adb/adb.exe',
  'C:/Program Files (x86)/pcsuite/adb_41/adb.exe',
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe') : null,
].filter(Boolean);

function resolveAdb() {
  for (const candidate of ADB_CANDIDATES) {
    try {
      execFileSync(candidate, ['version'], { stdio: 'ignore', timeout: 8000 });
      return candidate;
    } catch { /* 试下一个 */ }
  }
  return null;
}

/**
 * 确保本地端口能到手机：不通就 adb forward 重建一次。
 * 背景：adb 隧道在 adb server 重启、USB 抖动后会消失，而手机侧服务还活着；
 * 不重建的话每轮都报 LLM_NETWORK:fetch failed。
 */
async function ensureForward(spec) {
  const host = spec.host ?? '127.0.0.1';
  const local = Number(spec.local);
  const remote = Number(spec.remote);
  if (!Number.isInteger(local) || !Number.isInteger(remote)) return null;
  if (await probePort(host, local)) return { ok: true, rebuilt: false, local, remote };
  const adb = resolveAdb();
  if (!adb) return { ok: false, rebuilt: false, local, remote, error: 'ADB_NOT_FOUND' };
  try {
    execFileSync(adb, ['forward', `tcp:${local}`, `tcp:${remote}`], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  } catch (error) {
    return { ok: false, rebuilt: false, local, remote, error: String(error?.message ?? error) };
  }
  const ok = await probePort(host, local);
  return { ok, rebuilt: true, local, remote };
}

/** 加载模型配置，顺便把需要的隧道拉起来。 */
async function ensureModel(member, emit) {
  const model = loadModel(member);
  if (model.forward) {
    const result = await ensureForward(model.forward);
    if (result) emit?.({ type: 'status', phase: 'tunnel', ...result });
  }
  return model;
}


async function main() {
  const args = parseArgv(process.argv.slice(2));
  const memberDir = process.env.MY_AGENT_MEMBER_DIR;
  if (!memberDir) throw new Error('MISSING_MY_AGENT_MEMBER_DIR');
  if (args.serve) return serve(memberDir);
  const member = readJson(path.join(memberDir, 'member.json'));
  if (!member) throw new Error(`MEMBER_NOT_FOUND:${memberDir}`);

  const sessionId = args.sessionId || `s-${Date.now().toString(36)}`;
  if (!SESSION_ID.test(sessionId)) throw new Error(`BAD_SESSION_ID:${sessionId}`);
  const model = await ensureModel(member, emit);
  const executionContext = sessionExecutionContext(member, sessionId);
  member.executionContext = executionContext;
  member.mcpServers = buildMcpServers({ member, memberDir, catalog: readJson(path.join(ROOT, 'data', 'mcp.json'), {}), root: ROOT, executionContext });

  emit({ type: 'session', sessionId, cwd: executionCwd({ member, executionContext }) });

  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  if (args.text === '') throw new Error('EMPTY_PROMPT');

  const answer = await runTurn({
    member,
    memberDir,
    sessionId,
    text: args.text,
    emit,
    signal: controller.signal,
    llm: model,
    mode: args.mode,
    researchStage: args.stage,
  });
  return answer;
}

main().then(() => {
  process.exitCode = 0;
}).catch((error) => {
  emit({ type: 'final', sessionId: process.env.MY_AGENT_SESSION_ID ?? '', reason: { kind: 'error' }, text: '', error: String(error?.message ?? error) });
  process.stderr.write(`${String(error?.stack ?? error)}\n`);
  process.exitCode = 1;
});
