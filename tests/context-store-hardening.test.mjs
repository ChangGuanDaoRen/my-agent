// Context State 加固：损坏文件不再静默当空状态；锁等待不再用 Atomics.wait 阻塞事件循环。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readContextState, withContextLock, contextStateFile, blankContextState, writeContextState } from '../kernel/context/store.mjs';
import { inspectContext, prepareActiveContext } from '../kernel/context/manager.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function tempDir(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

test('损坏的 Context State 文件：readContextState 带 corrupt 标记，inspectContext 透出，不静默当正常空状态', async () => {
  const memberDir = await tempDir('myagent-ctx-corrupt-');
  const sessionId = 's-bad';
  const file = contextStateFile(memberDir, sessionId);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '{ broken json', 'utf8');

  const state = readContextState(memberDir, sessionId);
  assert.ok(state.corrupt, '要带 corrupt 标记');
  assert.equal(state.corrupt.code, 'PARSE_ERROR');
  assert.equal(state.blocks.length, 0);

  const inspected = inspectContext({ memberDir, sessionId, llm: { contextWindow: 20000, maxTokens: 1000 } });
  assert.ok(inspected.corrupt, 'inspectContext 要透出 corrupt');
  assert.equal(inspected.corrupt.code, 'PARSE_ERROR');

  // 一轮开始时也要发状态事件提醒，而不是假装没事
  const events = [];
  await prepareActiveContext({ memberDir, sessionId, llm: { contextWindow: 20000, maxTokens: 1000 }, emit: (e) => events.push(e) });
  assert.ok(events.some((e) => e.type === 'status' && e.phase === 'context_corrupt'), '要有 context_corrupt 状态事件');

  // 普通写入必须被拒绝，原文件一个字节都不动（不能把损坏状态静默 normalize 成空状态写回去）
  let rejected = null;
  try { writeContextState(memberDir, sessionId, { ...blankContextState(sessionId) }); } catch (error) { rejected = error; }
  assert.ok(rejected, '损坏状态下普通写入要被拒绝');
  assert.equal(rejected.code, 'CONTEXT_CORRUPT');
  assert.equal(await fs.readFile(file, 'utf8'), '{ broken json');
  assert.ok(readContextState(memberDir, sessionId).corrupt, '拒绝写入后 corrupt 标记仍在');
});

test('文件不存在时不算损坏（正常空状态，无 corrupt 标记）', async () => {
  const memberDir = await tempDir('myagent-ctx-missing-');
  const state = readContextState(memberDir, 's-none');
  assert.equal(state.corrupt, undefined);
  assert.equal(state.blocks.length, 0);
});

test('withContextLock 等待时不阻塞事件循环（定时器在等锁期间照常触发）', async () => {
  const memberDir = await tempDir('myagent-ctx-lock-');
  const sessionId = 's-lock';
  const lockFile = path.join(memberDir, 'kernel', 'context', `${sessionId}.lock`);
  await fs.mkdir(path.dirname(lockFile), { recursive: true });
  await fs.writeFile(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');

  let timerFired = false;
  const timer = setTimeout(() => { timerFired = true; }, 20);
  setTimeout(() => { fs.rm(lockFile, { force: true }).catch(() => {}); }, 90);

  const result = await withContextLock(memberDir, sessionId, () => 'got-lock', { timeoutMs: 2000 });
  clearTimeout(timer);
  const fired = timerFired;
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(result, 'got-lock');
  assert.equal(fired, true, '等锁期间定时器必须照常触发（同步阻塞会饿死事件循环）');
});
