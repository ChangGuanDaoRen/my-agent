// cloudflared 租约客户端：远程入口监听期间持有命名管道连接，
// 首个租约触发独立 supervisor 启动 cloudflared，最后一个租约断开后自动停止并退出。
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const DEFAULT_LEASE_PIPE = '\\\\.\\pipe\\cloudflared-lease';
export const DEFAULT_SUPERVISOR = 'C:/tools/cloudflared/cloudflared-supervisor.exe';

export function createCloudflaredLease(options = {}) {
  const pipePath = options.pipePath || process.env.CLOUDFLARED_LEASE_PIPE || DEFAULT_LEASE_PIPE;
  const supervisorPath = options.supervisorPath || process.env.CLOUDFLARED_SUPERVISOR || DEFAULT_SUPERVISOR;
  const retryMs = Number(options.retryMs ?? 800);
  const onError = typeof options.onError === 'function' ? options.onError : () => {};
  let socket = null;
  let timer = null;
  let releasing = false;
  let lastSpawnErrorAt = 0;

  function scheduleRetry(delay = retryMs) {
    if (releasing || timer) return;
    timer = setTimeout(() => {
      timer = null;
      acquire();
    }, delay);
    timer.unref?.();
  }

  function spawnSupervisor() {
    try {
      const child = spawn(supervisorPath, ['serve'], {
        cwd: path.dirname(supervisorPath),
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.once('error', (error) => {
        if (Date.now() - lastSpawnErrorAt > 10000) {
          lastSpawnErrorAt = Date.now();
          onError(error);
        }
      });
      child.unref();
    } catch (error) {
      if (Date.now() - lastSpawnErrorAt > 10000) {
        lastSpawnErrorAt = Date.now();
        onError(error);
      }
    }
  }

  function connectOnce() {
    return new Promise((resolve, reject) => {
      const candidate = net.createConnection(pipePath);
      const onConnect = () => {
        candidate.removeListener('error', onErrorOnce);
        resolve(candidate);
      };
      const onErrorOnce = (error) => {
        candidate.removeListener('connect', onConnect);
        reject(error);
      };
      candidate.once('connect', onConnect);
      candidate.once('error', onErrorOnce);
    });
  }

  async function acquire() {
    if (releasing || socket) return;
    try {
      const connected = await connectOnce();
      if (releasing) {
        connected.destroy();
        return;
      }
      socket = connected;
      socket.on('error', () => {});
      socket.on('close', () => {
        if (socket === connected) socket = null;
        scheduleRetry();
      });
    } catch {
      spawnSupervisor();
      scheduleRetry();
    }
  }

  function release() {
    releasing = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (socket) {
      const s = socket;
      socket = null;
      try {
        s.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  return {
    acquire,
    release,
    get connected() {
      return Boolean(socket);
    },
  };
}

export default createCloudflaredLease;
