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
import { runTurn, createRuntime } from './agent.mjs';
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
  let serve = false;
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === '--json') continue;
    if (item === '--serve') { serve = true; continue; }
    if (item === '--mode') { mode = argv[index + 1] ?? ''; index += 1; continue; }
    if (item === '--session-id') { sessionId = argv[index + 1] ?? sessionId; index += 1; continue; }
    if (item === '--member-dir') { process.env.MY_AGENT_MEMBER_DIR = argv[index + 1]; index += 1; continue; }
    if (item === '--text') { rest.push(argv[index + 1] ?? ''); index += 1; continue; }
    rest.push(item);
  }
  return { sessionId, text: rest.join(' ').trim(), serve, mode: mode === 'plan' ? 'plan' : '' };
}

/**
 * 常驻模式：一次启动，多轮收活。
 * stdin 每行一个请求：{ id, sessionId, text, action? }
 *   action 缺省 = 跑一轮；action='stop' = 取消正在跑的那一轮。
 * stdout 每行一个事件，带上请求的 id；一轮结束再发一条 { type: 'turn_done', id }。
 * 这样面板不用每轮重起进程（省掉约 1.6 秒冷启动）。
 */
async function serve(memberDir) {
  const readline = await import('node:readline');
  const rl = readline.createInterface({ input: process.stdin });
  let current = null; // { id, controller }
  let lastSessionId = '';
  let runtime = null; // { key, value }：MCP 连接复用，配置变了才重建
  // 还没轮到的请求与已经点了停止的排队会话：stop 不能只找 current，
  // 两个会话同时发时，后一个还在队列里，也该被取消。
  const queuedSessions = new Set();
  const canceledSessions = new Set();

  const runtimeFor = async (member, emitTurn) => {
    // 写目录、工作目录变了也要重建：工具在创建时就把这些根路径捕获了。
    const key = JSON.stringify({
      mcp: member.mcp,
      mcpServers: member.mcpServers,
      workshop: member.workshop,
      writeRoot: member.writeRoot,
      writeRoots: member.writeRoots,
      workspace: member.workspace,
      cwd: member.cwd,
    });
    if (runtime && runtime.key === key) return runtime.value;
    if (runtime) runtime.value.close();
    // createRuntime 里的 mcp_ready / mcp_failed / mcp_tool_conflict 是在「轮外」发的；
    // 不带 id 时 runner 在待办表里找不到收件人，事件直接丢掉——面板上一个 MCP 状态都看不到。
    const value = await createRuntime({ member, memberDir, emit: emitTurn, getSessionId: () => lastSessionId });
    runtime = { key, value };
    return value;
  };

  const handleRequest = async (req) => {
    const id = req.id ?? 'turn';
    const sessionId = typeof req.sessionId === 'string' && req.sessionId !== '' ? req.sessionId : `s-${Date.now().toString(36)}`;
    if (!SESSION_ID.test(sessionId)) {
      emit({ id, type: 'final', sessionId: '', reason: { kind: 'error' }, text: '', error: `BAD_SESSION_ID:${sessionId}` });
      emit({ id, type: 'turn_done' });
      return;
    }
    const text = typeof req.text === 'string' ? req.text : '';
    const attachments = Array.isArray(req.attachments) ? req.attachments : [];
    const mode = req.mode === 'plan' ? 'plan' : '';

    // 每次收活都重新读委员配置：改了模型 / MCP / 车间，下一轮就生效
    const member = readJson(path.join(memberDir, 'member.json'));
    if (!member) {
      emit({ id, type: 'final', sessionId, reason: { kind: 'error' }, text: '', error: `MEMBER_NOT_FOUND:${memberDir}` });
      emit({ id, type: 'turn_done' });
      return;
    }

    lastSessionId = sessionId;
    const controller = new AbortController();
    current = { id, sessionId, controller };
    // 这一轮所有往外发的事件都要带 id，否则 runner 路由不到发起者。
    // ensureModel 的隧道状态、createRuntime 的 MCP 状态都走这里。
    const emitTurn = (event) => emit({ id, ...event });
    try {
      const model = await ensureModel(member, emitTurn);
      member.mcpServers = loadMcpServers(member, memberDir);
      const active = await runtimeFor(member, emitTurn);
      emit({ id, type: 'session', sessionId, cwd: member.cwd ?? process.cwd() });
      if (text.trim() === '' && attachments.length === 0) throw new Error('EMPTY_PROMPT');
      await runTurn({
        member,
        memberDir,
        sessionId,
        text,
        attachments,
        emit: (event) => emit({ id, ...event }),
        signal: controller.signal,
        llm: model,
        runtime: active,
        mode,
      });
    } catch (error) {
      const aborted = error?.name === 'AbortError';
      emit({ id, type: 'final', sessionId, reason: { kind: aborted ? 'stopped' : 'error' }, text: '', error: aborted ? '已停止' : String(error?.message ?? error) });
    } finally {
      current = null;
      emit({ id, type: 'turn_done' });
    }
  };

  // 串行化：内核一次只该跑一轮。并发处理多行会让 current 指向错的一轮，stop 也会停错。
  // 但 stop 不能排队——它要打断正在跑的那一轮，排在后面等于永远停不下来（2026-12-12 修）。
  let queue = Promise.resolve();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return;
    }
    if (req.action === 'stop') {
      // 带 sessionId 时只停那个会话，不带才停当前那一轮
      if (current && (!req.sessionId || req.sessionId === current.sessionId)) {
        current.controller.abort();
      } else if (req.sessionId && queuedSessions.has(req.sessionId)) {
        canceledSessions.add(req.sessionId);
      }
      return;
    }
    if (req.sessionId) queuedSessions.add(req.sessionId);
    queue = queue.then(() => {
      if (req.sessionId) {
        queuedSessions.delete(req.sessionId);
        if (canceledSessions.delete(req.sessionId)) {
          const id = req.id ?? 'turn';
          emit({ id, type: 'final', sessionId: req.sessionId, reason: { kind: 'stopped' }, text: '', error: '已停止' });
          emit({ id, type: 'turn_done' });
          return undefined;
        }
      }
      return handleRequest(req);
    }).catch((error) => {
      emit({ type: 'final', reason: { kind: 'error' }, text: '', error: String(error?.message ?? error) });
    });
  });

  await new Promise((resolve) => rl.on('close', resolve));
  if (runtime) runtime.value.close();
  return 0;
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

function loadMcpServers(member, memberDir) {
  const catalog = readJson(path.join(ROOT, 'data', 'mcp.json'), {});
  const servers = [];
  for (const name of member.mcp ?? []) {
    const spec = catalog[name];
    if (!spec) continue;
    if (spec.transport !== 'stdio') continue;
    const args = [...(spec.args ?? [])];
    const env = { ...(spec.env ?? {}) };
    // 车间型服务：一个车间一个进程，把委员的车间目录传下去
    if (spec.workshopArg) {
      const workshop = member.workshop ?? member.writeRoot ?? member.workspace;
      if (typeof workshop === 'string' && workshop !== '') {
        args.push('--workshop', workshop);
        delete env.MY_WORKSHOP_DATA_DIR;
      }
    }
    // 基础包：把委员目录、可写目录、已挂 MCP 传过去，它据此拼提示词、管写权限。
    if (spec.contextArg) {
      const context = {
        memberDir,
        writeRoots: member.writeRoots ?? [member.writeRoot ?? member.workshop].filter(Boolean),
        workspace: member.workshop ?? member.writeRoot ?? member.workspace ?? '',
        cwd: member.cwd ?? process.cwd(),
        mcp: Array.isArray(member.mcp) ? member.mcp : [],
        root: ROOT,
      };
      args.push('--context', Buffer.from(JSON.stringify(context), 'utf8').toString('base64'));
    }
    servers.push({
      serverName: name,
      command: spec.command,
      args,
      env,
      cwd: spec.cwd,
      // 超时可按服务器覆盖：慢服务器（如浏览器）给长一点，本地脚本给短一点。
      ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}),
      ...(spec.listTimeoutMs ? { listTimeoutMs: spec.listTimeoutMs } : {}),
    });
  }
  return servers;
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
  member.mcpServers = loadMcpServers(member, memberDir);

  emit({ type: 'session', sessionId, cwd: member.cwd ?? process.cwd() });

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
