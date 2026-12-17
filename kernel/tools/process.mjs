// 直接进程执行工具（只对特派委员 user/admin 档位开放）。
// 使用结构化参数调用 child_process.spawn；不把未转义字符串交给 shell。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { safeChildEnv } from '../child-env.mjs';
import { assertNotSecretPath, mentionsSecretPath } from '../path-policy.mjs';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_CAPTURE = 2 * 1024 * 1024;

function pathCandidates(command) {
  const raw = String(command ?? '');
  if (raw === '') return [];
  if (/[\\/]/.test(raw)) return [path.resolve(raw)];
  const dirs = String(process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).filter(Boolean);
  const exts = String(process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const lower = raw.toLowerCase();
  const hasExt = exts.some((ext) => lower.endsWith(ext.toLowerCase()));
  const out = [];
  for (const dir of dirs) {
    if (hasExt) out.push(path.join(dir, raw));
    else for (const ext of exts) out.push(path.join(dir, `${raw}${ext}`));
  }
  return out;
}

function resolveExecutable(command) {
  for (const candidate of pathCandidates(command)) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return fs.realpathSync.native(candidate);
    } catch { /* 下一个 */ }
  }
  return null;
}

function quoteCmdArg(value) {
  const text = String(value ?? '');
  if (/[\r\n"&|<>^%!]/.test(text)) {
    throw new Error('PROCESS_CMD_UNSAFE_ARG: cmd/bat 参数含受保护字符（引号、换行、&|<>^%!），请改用 .exe 或 Node 脚本直调');
  }
  return /[\s()]/.test(text) ? `"${text}"` : text;
}

function quoteCmdPath(value) {
  const text = String(value ?? '');
  if (/[\r\n"]/.test(text)) throw new Error('PROCESS_CMD_UNSAFE_PATH');
  return `"${text}"`;
}

function processAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 结束整棵进程树并等它真的退出（Windows：taskkill /T /F 同步等完 + 复核 alive）。
 * 必须在父进程还活着时调用，父进程一先退，taskkill 就找不到它的子孙了。
 */
async function killTree(pid, { graceMs = 3000, taskkillTimeoutMs = 5000 } = {}) {
  const target = Number(pid);
  if (!Number.isInteger(target) || target <= 0) return { attempted: false, ok: true, status: null, error: null };
  let status = null;
  let error = null;
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/pid', String(target), '/T', '/F'], {
      windowsHide: true, timeout: taskkillTimeoutMs, encoding: 'utf8',
    });
    status = result?.status ?? null;
    error = result?.error ? String(result.error.message ?? result.error) : null;
  } else {
    try { process.kill(target, 'SIGKILL'); } catch (err) { error = String(err?.message ?? err); }
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && processAlive(target)) await sleep(100);
  const exited = !processAlive(target);
  return { attempted: true, ok: exited, status, error };
}

export function createProcessTools({ permissionPolicy = null } = {}) {
  if (!permissionPolicy?.directExec) return [];
  return [{
    name: 'process_run',
    description: '以当前委员的 Windows 身份直接运行一个程序并拿到退出码、stdout、stderr。何时用：用户/管理员权限档位下执行简单命令、查询 Git 状态、启动普通程序；复杂多步/需恢复/需验收的任务交给 agent-toolkit。参数结构化传入，不经过 shell 拼接；.cmd/.bat 会检查受保护字符。支持 timeoutMs、cwd 和取消。',
    parameters: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string', description: '可执行文件路径或 PATH 中的命令名（如 git、node、python、powershell.exe）' },
        args: { type: 'array', items: { type: 'string' }, description: '参数数组，不是整条命令行字符串' },
        cwd: { type: 'string', description: '工作目录，默认当前进程目录；不得位于秘密目录' },
        timeoutMs: { type: 'number', description: '超时毫秒，默认 120000；超时会终止整个进程树' },
        env: { type: 'object', additionalProperties: { type: 'string' }, description: '额外环境变量（只用于本次子进程）' },
      },
    },
    async execute(args = {}, ctx = {}) {
      const command = String(args?.command ?? '').trim();
      if (!command) throw new Error('PROCESS_NO_COMMAND');
      if (args?.args !== undefined && !Array.isArray(args.args)) throw new Error('PROCESS_ARGS_ARRAY_REQUIRED:请把参数作为数组传入');
      const argv = (Array.isArray(args?.args) ? args.args : []).map((item) => String(item));
      for (const arg of [command, ...argv]) {
        const hit = mentionsSecretPath(arg);
        if (hit) throw new Error(`SECRET_PATH_DENIED:命令参数引用了秘密区域 ${hit}`);
      }
      const cwd = path.resolve(String(args?.cwd ?? process.cwd()));
      assertNotSecretPath(cwd);
      try {
        if (!fs.statSync(cwd).isDirectory()) throw new Error('not dir');
      } catch {
        throw new Error(`PROCESS_CWD_MISSING:${cwd}`);
      }
      const exe = resolveExecutable(command);
      if (!exe) throw new Error(`PROCESS_COMMAND_NOT_FOUND:${command}`);
      const ext = path.extname(exe).toLowerCase();
      let spawnCmd = exe;
      let spawnArgs = argv;
      if (ext === '.cmd' || ext === '.bat') {
        const line = [quoteCmdPath(exe), ...argv.map(quoteCmdArg)].join(' ');
        spawnCmd = process.env.ComSpec || 'cmd.exe';
        spawnArgs = ['/d', '/s', '/c', `"${line}"`];
      } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
        spawnCmd = process.execPath;
        spawnArgs = [exe, ...argv];
      }
      const timeoutMs = Number.isFinite(Number(args?.timeoutMs)) && Number(args.timeoutMs) > 0
        ? Math.min(Number(args.timeoutMs), 24 * 3600 * 1000)
        : DEFAULT_TIMEOUT_MS;
      const env = safeChildEnv({
        ...(args?.env && typeof args.env === 'object' ? args.env : {}),
        ...(ctx?.env && typeof ctx.env === 'object' ? ctx.env : {}),
      });
      return await new Promise((resolve, reject) => {
        let child;
        try {
          child = spawn(spawnCmd, spawnArgs, {
            cwd,
            env,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (error) {
          reject(new Error(`PROCESS_SPAWN_FAILED:${error?.message ?? error}`));
          return;
        }
        let stdout = '';
        let stderr = '';
        let truncated = false;
        let timedOut = false;
        let aborted = false;
        const append = (which, chunk) => {
          const text = String(chunk);
          if (which === 'out') {
            if (stdout.length + text.length > MAX_CAPTURE) { truncated = true; return; }
            stdout += text;
          } else {
            if (stderr.length + text.length > MAX_CAPTURE) { truncated = true; return; }
            stderr += text;
          }
        };
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (chunk) => append('out', chunk));
        child.stderr?.on('data', (chunk) => append('err', chunk));
        let treeKill = null;
        const terminate = () => {
          if (!treeKill) treeKill = killTree(child.pid).catch((err) => ({ attempted: true, ok: false, status: null, error: String(err?.message ?? err) }));
          return treeKill;
        };
        const timer = setTimeout(() => {
          timedOut = true;
          terminate();
        }, timeoutMs);
        const onAbort = () => {
          aborted = true;
          terminate();
        };
        if (ctx?.signal) {
          if (ctx.signal.aborted) onAbort();
          else ctx.signal.addEventListener('abort', onAbort, { once: true });
        }
        child.once('error', (error) => {
          clearTimeout(timer);
          ctx?.signal?.removeEventListener?.('abort', onAbort);
          reject(new Error(`PROCESS_SPAWN_FAILED:${error?.message ?? error}`));
        });
        child.once('close', async (code, signal) => {
          clearTimeout(timer);
          ctx?.signal?.removeEventListener?.('abort', onAbort);
          // 超时/取消时先等进程树清理确认，再交回结果：不能主进程一退出就当子孙也结束了。
          const tree = treeKill ? await treeKill : null;
          const status = timedOut ? 'timeout' : (aborted ? 'cancelled' : (code === 0 ? 'completed' : 'error'));
          resolve(JSON.stringify({
            ok: code === 0 && !timedOut && !aborted,
            status,
            exitCode: code,
            signal: signal ?? null,
            timedOut,
            aborted,
            truncated,
            treeKilled: tree ? tree.ok === true : null,
            stdout,
            stderr,
            cwd,
            command: exe,
          }));
        });
      });
    },
  }];
}
