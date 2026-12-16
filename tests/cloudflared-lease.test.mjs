// cloudflared 租约客户端：连接命名管道、断线重连、release 清理。
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createCloudflaredLease } from '../server/cloudflared-lease.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await sleep(20);
  }
  return predicate();
}

test('cloudflared 租约客户端：保持连接、服务端断开后自动重连、release 后停止', async () => {
  const pipePath = `\\\\.\\pipe\\my-agent-lease-test-${process.pid}-${Date.now()}`;
  let connects = 0;
  let active = [];
  const server = net.createServer((socket) => {
    connects += 1;
    active.push(socket);
    socket.on('error', () => {});
    socket.on('close', () => {
      active = active.filter((item) => item !== socket);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipePath, resolve);
  });
  const lease = createCloudflaredLease({
    pipePath,
    supervisorPath: 'C:/definitely/not/here/cloudflared-supervisor.exe',
    retryMs: 50,
    onError: () => {},
  });
  try {
    lease.acquire();
    assert.equal(await waitFor(() => lease.connected && connects === 1), true, '应连接到租约管道');
    active.at(-1).destroy();
    assert.equal(await waitFor(() => connects >= 2 && lease.connected), true, '连接断开后应自动重连');
    lease.release();
    assert.equal(await waitFor(() => active.length === 0), true, 'release 应关闭租约连接');
    await sleep(150);
    assert.equal(lease.connected, false);
    assert.equal(connects, 2, 'release 后不应再重连');
  } finally {
    lease.release();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('cloudflared 租约客户端：找不到 supervisor 时上报错误但不崩溃，release 后停止重试', async () => {
  const errors = [];
  const lease = createCloudflaredLease({
    pipePath: `\\\\.\\pipe\\my-agent-lease-missing-${process.pid}-${Date.now()}`,
    supervisorPath: 'C:/definitely/not/here/cloudflared-supervisor.exe',
    retryMs: 30,
    onError: (error) => errors.push(error),
  });
  lease.acquire();
  assert.equal(await waitFor(() => errors.length === 1), true, 'spawn 失败应回调 onError');
  lease.release();
  await sleep(120);
  const count = errors.length;
  await sleep(120);
  assert.equal(errors.length, count, 'release 后不应继续重试');
});
