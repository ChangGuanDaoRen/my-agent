// 管理员档位：独立提升运行环境的启动、状态、通信与关闭。
// 主 Host 始终以普通用户运行；只有委员切到管理员档且用户确认后，才通过 Windows RunAs(UAC) 启动独立进程。
//
// 认证令牌只存在于两个进程内存里（Host 的 TOKENS 表 + 提升进程自己取走的 token）；
// 落盘的 discovery 文件只放运行状态（pid/端口/时间/委员 id），不含令牌。
// 启动握手是一次性、短时有效的本机 loopback HTTP：Host 只在内存里留令牌，
// 提升进程启动后凭随机 nonce 的握手地址取一次令牌，取完即关闭；令牌不落盘。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { permissionLevelOf, PERMISSION_LEVELS } from '../kernel/permissions.mjs';

export const ELEVATION_DISCOVERY = 'elevation-runtime.json';

// Host 进程内存里的令牌表：memberDir(小写) -> token。进程重启即丢失，需要重建运行环境。
const TOKENS = new Map();

function tokenKey(dir) {
  return path.resolve(String(dir ?? '')).toLowerCase();
}

export function elevationToken(memberDir) {
  return TOKENS.get(tokenKey(memberDir)) ?? null;
}

function setElevationToken(memberDir, token) {
  if (token) TOKENS.set(tokenKey(memberDir), token);
}

export function forgetElevationToken(memberDir) {
  TOKENS.delete(tokenKey(memberDir));
}

export function discoveryPath(memberDir) {
  return path.join(memberDir, ELEVATION_DISCOVERY);
}

export function processAlive(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 异步运行子进程并收集结果（不阻塞事件循环）；超时会结束子进程。 */
function spawnCollect(command, args, { timeoutMs = 5000, windowsHide = true } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let child;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawn(command, args, { windowsHide, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ status: null, stdout: '', stderr: '', error });
      return;
    }
    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
      done({ status: null, stdout, stderr, timedOut, error: new Error(`SPAWN_TIMEOUT:${command}`) });
    }, timeoutMs) : null;
    timer?.unref?.();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout = `${stdout}${chunk}`.slice(-8000); });
    child.stderr?.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-8000); });
    child.on('error', (error) => done({ status: null, stdout, stderr, error }));
    child.on('close', (code) => done({ status: code, stdout, stderr, ...(timedOut ? { timedOut: true } : {}) }));
  });
}

/**
 * 结束整棵进程树，并等它真的退出。全部异步（spawn 代替 spawnSync），不阻塞主事件循环。
 * 返回 { ok, exited, taskkill }；只有 target 确实不存活时才 exited=true。
 */
export async function killProcessTree(pid, { graceMs = 3000, taskkillTimeoutMs = 5000, spawnKill = null } = {}) {
  const target = Number(pid);
  if (!Number.isInteger(target) || target <= 0) return { ok: true, exited: true, taskkill: null };
  let taskkill = null;
  if (process.platform === 'win32') {
    const args = ['/pid', String(target), '/T', '/F'];
    const opts = { windowsHide: true, timeout: taskkillTimeoutMs, encoding: 'utf8' };
    try {
      const result = spawnKill
        ? await Promise.resolve(spawnKill('taskkill', args, opts))
        : await spawnCollect('taskkill', args, { timeoutMs: taskkillTimeoutMs, windowsHide: true });
      taskkill = {
        status: result?.status ?? null,
        ...(result?.error ? { error: String(result.error.message ?? result.error) } : {}),
        ...(result?.timedOut ? { timedOut: true } : {}),
      };
    } catch (error) {
      taskkill = { status: null, error: String(error?.message ?? error) };
    }
  } else {
    try { process.kill(target, 'SIGKILL'); } catch { /* 已退出 */ }
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && processAlive(target)) await sleep(100);
  const exited = !processAlive(target);
  return { ok: exited, exited, taskkill };
}

export function readElevationDiscovery(memberDir) {
  try {
    const data = JSON.parse(fs.readFileSync(discoveryPath(memberDir), 'utf8'));
    if (!data || typeof data !== 'object') return null;
    // 旧版本把 token 写进过这个文件：即使读到了也一律忽略，不当凭据用。
    const { token: _ignored, ...rest } = data;
    return { ...rest, alive: processAlive(rest.pid) };
  } catch {
    return null;
  }
}

export function elevationStatus(memberDir) {
  const data = readElevationDiscovery(memberDir);
  const hasToken = Boolean(elevationToken(memberDir));
  if (!data) return { state: 'stopped', pid: null, port: null, startedAt: null, usable: false };
  if (!data.alive) return { state: 'stale', pid: data.pid, port: data.port ?? null, startedAt: data.startedAt ?? null, usable: false };
  // 进程活着但本 Host 进程内存里没有令牌（例如 Host 重启过）：视为不可用的遗留进程。
  if (!hasToken) return { state: 'orphaned', pid: data.pid, port: data.port ?? null, startedAt: data.startedAt ?? null, usable: false };
  return { state: 'running', pid: data.pid, port: data.port, startedAt: data.startedAt ?? null, usable: true };
}

function shellQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`;
}

async function pingWorker(port, token, timeoutMs = 2000) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { 'x-elevation-token': token },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    return Boolean(data?.ok);
  } catch {
    return false;
  }
}

async function waitForWorker(memberDir, token, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = readElevationDiscovery(memberDir);
    if (found?.alive && found.port) {
      if (await pingWorker(found.port, token)) return found;
    }
    await sleep(150);
  }
  return null;
}

/**
 * 一次性、短时有效的本机握手：提升进程启动后凭随机 nonce 的 URL 取一次令牌，取完即关。
 * 令牌不写磁盘；只响应 127.0.0.1 上第一个拿到 nonce 的请求，过期或已领取都拒绝。
 * 残余风险：握手 URL（nonce，不是令牌）会出现在提升进程命令行参数里，同一 Windows 用户身份下
 * 其他进程可能通过进程列表看到它；所以 nonce 一次性、TTL 很短（与启动超时一致，上限 120s）。
 */
export async function createElevationHandshake(token, { ttlMs = 60_000 } = {}) {
  const nonce = crypto.randomBytes(24).toString('hex');
  const expiresAt = Date.now() + ttlMs;
  let claimed = false;
  const server = http.createServer((req, res) => {
    const json = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    if (req.method !== 'GET' || req.url !== `/handshake/${nonce}`) return json(404, { error: 'NOT_FOUND' });
    if (claimed) return json(410, { error: 'ALREADY_CLAIMED' });
    if (Date.now() > expiresAt) return json(410, { error: 'EXPIRED' });
    claimed = true;
    return json(200, { token });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/handshake/${nonce}`,
    claimed: () => claimed,
    expired: () => Date.now() > expiresAt,
    close: () => {
      try {
        server.close();
        server.closeAllConnections?.();
      } catch { /* 已关 */ }
    },
  };
}

/**
 * 启动独立提升运行进程。生产路径用 PowerShell Start-Process -Verb RunAs；
 * 测试可设 MY_AGENT_ELEVATION_TEST_DIRECT=1 直接 spawn（不经过 UAC，只用于验证协议与生命周期）。
 * 返回的句柄里没有令牌：令牌只留在本进程内存里，对外一律不外泄。
 */
export async function startElevatedWorker({
  memberDir,
  root,
  nodePath = process.execPath,
  workerPath = path.join(root, 'kernel', 'elevated-worker.mjs'),
  timeoutMs = 45_000,
  direct = process.env.MY_AGENT_ELEVATION_TEST_DIRECT === '1',
} = {}) {
  const existing = readElevationDiscovery(memberDir);
  const savedToken = elevationToken(memberDir);
  if (existing?.alive && existing.port && savedToken) {
    if (await pingWorker(existing.port, savedToken)) {
      return { pid: existing.pid, port: existing.port, startedAt: existing.startedAt, reused: true };
    }
  }
  // 活着但没令牌（Host 重启过）或响应不对：先结束旧进程，避免留下无人认领的管理员进程。
  if (existing?.alive) {
    await killProcessTree(existing.pid);
    forgetElevationToken(memberDir);
  }
  try { fs.unlinkSync(discoveryPath(memberDir)); } catch { /* stale */ }
  const token = crypto.randomBytes(32).toString('hex');
  // 握手：一次性、短时有效的 loopback HTTP；令牌只在内存里，不落盘。
  const handshake = await createElevationHandshake(token, { ttlMs: Math.min(Math.max(timeoutMs, 5_000), 120_000) });
  const args = [workerPath, '--elevated', '--member-dir', memberDir, '--home', root, '--handshake', handshake.url];
  let launchedPid = null;
  try {
    if (direct) {
      const child = spawn(nodePath, args, {
        cwd: root,
        env: { ...process.env, MY_AGENT_HOME: root, MY_AGENT_MEMBER_DIR: memberDir },
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      launchedPid = child.pid;
    } else {
      if (process.platform !== 'win32') throw new Error('ELEVATION_WINDOWS_ONLY');
      const script = [
        `$ErrorActionPreference = 'Stop'`,
        `$p = Start-Process -FilePath ${shellQuote(nodePath)} -ArgumentList @(${args.map(shellQuote).join(',')}) -Verb RunAs -WindowStyle Hidden -PassThru`,
        `Write-Output $p.Id`,
      ].join('; ');
      // 异步启动 PowerShell：UAC 弹窗/等待期间不能卡住 panel server 的事件循环。
      const result = await spawnCollect('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        timeoutMs: Math.min(timeoutMs, 120_000), windowsHide: true,
      });
      if (result.error) throw new Error(`ELEVATION_LAUNCH_FAILED:${result.error.message ?? result.error}`);
      if (result.status !== 0) {
        const detail = String(result.stderr || result.stdout || '').trim().slice(0, 300);
        throw new Error(`ELEVATION_LAUNCH_FAILED:${detail || `powershell exit ${result.status}`}`);
      }
      launchedPid = Number(String(result.stdout || '').trim().split(/\s+/).pop()) || null;
    }
    const found = await waitForWorker(memberDir, token, timeoutMs);
    if (!found) {
      if (launchedPid) await killProcessTree(launchedPid);
      try { fs.unlinkSync(discoveryPath(memberDir)); } catch { /* ignore */ }
      throw new Error('ELEVATION_START_TIMEOUT:提升进程未在时限内就绪（可能 UAC 被取消或启动失败）');
    }
    setElevationToken(memberDir, token);
    return { pid: found.pid, port: found.port, startedAt: found.startedAt, reused: false };
  } catch (error) {
    forgetElevationToken(memberDir);
    throw error;
  } finally {
    handshake.close();
  }
}

/** 发一条带令牌的请求；令牌只从本进程内存取，不从 discovery 文件读。 */
async function postToWorker(memberDir, endpoint, body = {}, { timeoutMs = 8000 } = {}) {
  const data = readElevationDiscovery(memberDir);
  if (!data?.alive || !data.port) throw new Error('ELEVATION_NOT_RUNNING:管理员运行环境未启动');
  const token = elevationToken(memberDir);
  if (!token) throw new Error('ELEVATION_TOKEN_UNAVAILABLE:管理员运行环境凭据不在本进程内存里，请重新启动管理员档位');
  const res = await fetch(`http://127.0.0.1:${data.port}${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-elevation-token': token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`ELEVATION_HTTP_${res.status}:${text.slice(0, 200)}`);
  return text;
}

export async function stopElevatedTurn(memberDir, sessionId) {
  try { return await postToWorker(memberDir, '/stop', { sessionId }); }
  catch (error) { return JSON.stringify({ ok: false, error: String(error?.message ?? error) }); }
}

/**
 * 关闭提升运行环境。返回 { ok, stopped, pid, state }：
 * stopped 才是「进程真的没了」；只有 ok 不能说明进程已停。
 */
export async function shutdownElevated(memberDir, { spawnKill = null, graceMs = 3000 } = {}) {
  const data = readElevationDiscovery(memberDir);
  if (!data) {
    forgetElevationToken(memberDir);
    return { ok: true, stopped: true, alreadyStopped: true, pid: null, state: 'stopped' };
  }
  if (data.alive) {
    try { await postToWorker(memberDir, '/shutdown', {}); } catch { /* 下面统一杀 */ }
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && processAlive(data.pid)) await sleep(100);
    if (processAlive(data.pid)) {
      await killProcessTree(data.pid, { spawnKill, graceMs });
    }
  }
  const stopped = !processAlive(data.pid);
  if (stopped) {
    forgetElevationToken(memberDir);
    fs.rmSync(discoveryPath(memberDir), { force: true });
  }
  return {
    ok: stopped,
    stopped,
    pid: data.pid,
    state: stopped ? 'stopped' : 'running',
  };
}

/**
 * Host 向提升进程发送一轮请求并读取 NDJSON 事件流。signal 取消时调用 /stop，让 worker 自己收尾并返回 cancelled。
 */
export async function callElevatedTurn({ memberDir, payload, onEvent, signal } = {}) {
  const data = readElevationDiscovery(memberDir);
  if (!data?.alive || !data.port) throw new Error('ELEVATION_NOT_RUNNING:管理员运行环境未启动，请先在委员设置中确认并启动管理员档位');
  const token = elevationToken(memberDir);
  if (!token) throw new Error('ELEVATION_TOKEN_UNAVAILABLE:管理员运行环境凭据不在本进程内存里，请重新启动管理员档位');
  let stoppedRequested = false;
  const requestStop = () => {
    if (stoppedRequested) return;
    stoppedRequested = true;
    stopElevatedTurn(memberDir, payload?.sessionId).catch(() => {});
  };
  if (signal?.aborted) requestStop();
  else signal?.addEventListener('abort', requestStop, { once: true });
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${data.port}/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-elevation-token': token },
      body: JSON.stringify(payload ?? {}),
    });
  } catch (error) {
    signal?.removeEventListener?.('abort', requestStop);
    throw new Error(`ELEVATION_CONNECT_FAILED:${error?.message ?? error}`);
  }
  if (!res.ok) {
    signal?.removeEventListener?.('abort', requestStop);
    const text = await res.text().catch(() => '');
    throw new Error(`ELEVATION_HTTP_${res.status}:${text.slice(0, 200)}`);
  }
  const events = [];
  const decoder = new TextDecoder();
  let buffer = '';
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.type === 'turn_done') continue;
        events.push(event);
        try { onEvent?.(event); } catch { /* 监听方异常不影响事件流 */ }
      }
    }
    if (buffer.trim()) {
      try {
        const event = JSON.parse(buffer);
        if (event.type !== 'turn_done') { events.push(event); onEvent?.(event); }
      } catch { /* ignore */ }
    }
  } finally {
    signal?.removeEventListener?.('abort', requestStop);
    try { await reader.cancel(); } catch { /* ignore */ }
  }
  return { events };
}

export async function switchMemberPermission({
  member, memberDir, root, permissionLevel, confirm = false, workerPath = null, nodePath = process.execPath, timeoutMs = 45_000,
  spawnKill = null,
}) {
  if (!member) throw new Error('PERMISSION_MEMBER_REQUIRED:切换权限档位需要委员');
  if (!PERMISSION_LEVELS.includes(permissionLevel)) throw new Error(`PERMISSION_LEVEL_INVALID:${permissionLevel}`);
  if (confirm !== true) throw new Error('PERMISSION_CHANGE_CONFIRM_REQUIRED:更改长期运行权限档位需要明确确认');
  const current = permissionLevelOf(member);
  if (current === permissionLevel) {
    return { changed: false, permissionLevel: current, environment: elevationStatus(memberDir) };
  }
  if (permissionLevel === 'admin') {
    // 先启动提升进程；UAC 取消/启动失败时保持原档位，不显示切换成功。
    const started = await startElevatedWorker({ memberDir, root, ...(workerPath ? { workerPath } : {}), nodePath, timeoutMs });
    member.profile = { ...(member.profile && typeof member.profile === 'object' ? member.profile : {}), permissionLevel: 'admin' };
    return { changed: true, permissionLevel: 'admin', environment: { state: 'running', pid: started.pid, port: started.port, startedAt: started.startedAt } };
  }
  if (current === 'admin') {
    const stopped = await shutdownElevated(memberDir, { spawnKill });
    if (stopped.stopped !== true) {
      // 进程没停就不许降级：否则配置说降级了，旧管理员进程还在跑。
      const state = elevationStatus(memberDir);
      throw new Error(`ELEVATION_SHUTDOWN_FAILED:管理员运行环境未停止（pid ${stopped.pid ?? '未知'}，状态 ${state.state}），权限档位保持不变`);
    }
  }
  member.profile = { ...(member.profile && typeof member.profile === 'object' ? member.profile : {}), permissionLevel };
  return { changed: true, permissionLevel, environment: elevationStatus(memberDir) };
}
