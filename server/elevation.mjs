// 管理员档位：独立提升运行环境的启动、状态、通信与关闭。
// 主 Host 始终以普通用户运行；只有特派委员切到 admin 且用户确认后，才通过 Windows RunAs(UAC) 启动独立进程。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { permissionLevelOf, PERMISSION_LEVELS } from '../kernel/permissions.mjs';

export const ELEVATION_DISCOVERY = 'elevation-runtime.json';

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

export function readElevationDiscovery(memberDir) {
  try {
    const data = JSON.parse(fs.readFileSync(discoveryPath(memberDir), 'utf8'));
    if (!data || typeof data !== 'object') return null;
    return { ...data, alive: processAlive(data.pid) };
  } catch {
    return null;
  }
}

export function elevationStatus(memberDir) {
  const data = readElevationDiscovery(memberDir);
  if (!data) return { state: 'stopped', pid: null, port: null, startedAt: null };
  if (!data.alive) return { state: 'stale', pid: data.pid, port: data.port ?? null, startedAt: data.startedAt ?? null };
  return { state: 'running', pid: data.pid, port: data.port, startedAt: data.startedAt ?? null };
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
  let last = null;
  while (Date.now() < deadline) {
    last = readElevationDiscovery(memberDir);
    if (last?.alive && last.port && last.token === token) {
      if (await pingWorker(last.port, token)) return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return null;
}

/**
 * 启动独立提升运行进程。生产路径用 PowerShell Start-Process -Verb RunAs；
 * 测试可设 MY_AGENT_ELEVATION_TEST_DIRECT=1 直接 spawn（不经过 UAC，只用于验证协议与生命周期）。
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
  if (existing?.alive && existing.port && existing.token) {
    if (await pingWorker(existing.port, existing.token)) {
      return { pid: existing.pid, port: existing.port, token: existing.token, startedAt: existing.startedAt, reused: true };
    }
  }
  try { fs.unlinkSync(discoveryPath(memberDir)); } catch { /* stale */ }
  const token = crypto.randomBytes(32).toString('hex');
  const tokenFile = path.join(memberDir, `.elevation-token-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tokenFile, token, { encoding: 'utf8', mode: 0o600 });
  const args = [workerPath, '--elevated', '--member-dir', memberDir, '--home', root, '--token-file', tokenFile];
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
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: Math.min(timeoutMs, 120_000),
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
      if (launchedPid) {
        try { spawnSync('taskkill', ['/pid', String(launchedPid), '/T', '/F'], { windowsHide: true, timeout: 5000 }); } catch { /* ignore */ }
      }
      try { fs.unlinkSync(tokenFile); } catch { /* 已删 */ }
      try { fs.unlinkSync(discoveryPath(memberDir)); } catch { /* ignore */ }
      throw new Error('ELEVATION_START_TIMEOUT:提升进程未在时限内就绪（可能 UAC 被取消或启动失败）');
    }
    fs.rmSync(tokenFile, { force: true });
    return { pid: found.pid, port: found.port, token: found.token, startedAt: found.startedAt, reused: false };
  } catch (error) {
    fs.rmSync(tokenFile, { force: true });
    throw error;
  }
}

async function postDiscovery(memberDir, endpoint, body = {}) {
  const data = readElevationDiscovery(memberDir);
  if (!data?.alive || !data.port) throw new Error('ELEVATION_NOT_RUNNING:管理员运行环境未启动');
  const res = await fetch(`http://127.0.0.1:${data.port}${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-elevation-token': data.token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`ELEVATION_HTTP_${res.status}:${text.slice(0, 200)}`);
  return text;
}

export async function stopElevatedTurn(memberDir, sessionId) {
  try { return await postDiscovery(memberDir, '/stop', { sessionId }); }
  catch (error) { return JSON.stringify({ ok: false, error: String(error?.message ?? error) }); }
}

export async function shutdownElevated(memberDir) {
  const data = readElevationDiscovery(memberDir);
  if (!data) return { ok: true, stopped: true, alreadyStopped: true };
  if (data.alive) {
    try { await postDiscovery(memberDir, '/shutdown', {}); } catch { /* 下面统一 kill */ }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && processAlive(data.pid)) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (processAlive(data.pid)) {
      try { spawnSync('taskkill', ['/pid', String(data.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }); } catch { /* ignore */ }
    }
  }
  fs.rmSync(discoveryPath(memberDir), { force: true });
  return { ok: true, stopped: !processAlive(data.pid), pid: data.pid };
}

/**
 * Host 向提升进程发送一轮请求并读取 NDJSON 事件流。signal 取消时调用 /stop，让 worker 自己收尾并返回 cancelled。
 */
export async function callElevatedTurn({ memberDir, payload, onEvent, signal } = {}) {
  const data = readElevationDiscovery(memberDir);
  if (!data?.alive || !data.port) throw new Error('ELEVATION_NOT_RUNNING:管理员运行环境未启动，请先在委员设置中确认并启动管理员档位');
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
      headers: { 'content-type': 'application/json', 'x-elevation-token': data.token },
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
}) {
  if (!member || member.kind !== 'dispatched') throw new Error('PERMISSION_DISPATCHED_ONLY:只有特派委员有权限档位');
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
    const stopped = await shutdownElevated(memberDir);
    if (!stopped.ok) throw new Error('ELEVATION_SHUTDOWN_FAILED:旧的管理员运行环境没有关闭，权限档位保持不变');
  }
  member.profile = { ...(member.profile && typeof member.profile === 'object' ? member.profile : {}), permissionLevel };
  return { changed: true, permissionLevel, environment: elevationStatus(memberDir) };
}
