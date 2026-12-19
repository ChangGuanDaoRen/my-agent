// Context Store：每个会话一份上下文压缩状态（块、保护、版本），与原始历史分开存放。
//
// 两层数据：
//   Canonical History  <memberDir>/kernel/<sid>.jsonl       原始消息，只追加、不因压缩改写（事实记录）
//   Context State      <memberDir>/kernel/context/<sid>.json 压缩块 / pin / 版本快照（投影配置）
// Active Context Projection 不进文件：每轮由 manager 用「原文 + Context State」现场算出。
//
// 旧版本把压缩结果直接覆盖写回 kernel/<sid>.jsonl 并留 .before-compact-*.bak；
// 新实现不再改写原文，旧备份文件保留在原地不删除、不迁移。
import fs from 'node:fs';
import path from 'node:path';
import { withFileLock } from '../lockfile.mjs';

export const CONTEXT_STATE_VERSION = 2;
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const BRANCH_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export class ContextError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export function assertSessionId(sessionId) {
  const value = String(sessionId ?? '');
  if (!SESSION_ID_RE.test(value)) throw new ContextError('BAD_SESSION_ID', `会话 id 不合法：${value}`);
  return value;
}

export function contextDir(memberDir) {
  return path.join(memberDir, 'kernel', 'context');
}

export function contextStateFile(memberDir, sessionId) {
  return path.join(contextDir(memberDir), `${assertSessionId(sessionId)}.json`);
}

export function canonicalHistoryFile(memberDir, sessionId) {
  return path.join(memberDir, 'kernel', `${assertSessionId(sessionId)}.jsonl`);
}

/** 稳定的消息 id：按原始历史里「有 role 的消息」从 1 开始编号（原文只追加，所以编号稳定）。 */
export function messageIdAt(index) {
  return `m-${Number(index) + 1}`;
}

export function messageIndexFromId(id) {
  const match = /^m-(\d+)$/.exec(String(id ?? '').trim());
  if (!match) return -1;
  const n = Number(match[1]);
  return Number.isInteger(n) && n >= 1 ? n - 1 : -1;
}

export function blankContextState(sessionId) {
  return {
    v: CONTEXT_STATE_VERSION,
    sessionId: assertSessionId(sessionId),
    updatedAt: null,
    // 分支感知：块/版本带 branchId，pin 按分支保存（main 的 pin 仍在 pins 里，兼容旧数据）。
    branchId: 'main',
    branches: { main: { id: 'main', parentBranchId: null, forkMessageId: null, forkIndex: null, createdAt: null, status: 'active', title: '' } },
    blocks: [],
    pins: [],
    branchPins: {},
    versions: [],
    activeVersion: 0,
    lastCompaction: null,
  };
}

export function normalizeBranchId(value) {
  const id = String(value ?? '').trim();
  if (id === 'main') return 'main';
  if (!BRANCH_ID_RE.test(id)) throw new ContextError('BAD_BRANCH_ID', `分支 id 不合法：${id}`);
  return id;
}

/** 某个分支的 pin 列表（main 用顶层 pins 兼容旧数据；其他分支在 branchPins）。 */
export function pinsForBranch(state, branchId = 'main') {
  const id = branchId || 'main';
  if (id === 'main') return Array.isArray(state?.pins) ? state.pins : [];
  const list = state?.branchPins?.[id];
  return Array.isArray(list) ? list : [];
}

export function setPinsForBranch(state, branchId, pins) {
  const id = branchId || 'main';
  const unique = [...new Set((Array.isArray(pins) ? pins : []).map(String))];
  if (id === 'main') { state.pins = unique; return; }
  if (!state.branchPins || typeof state.branchPins !== 'object') state.branchPins = {};
  state.branchPins[id] = unique;
}

export function isAncestorBranch(state, candidate, branchId) {
  let cursor = branchId;
  const seen = new Set();
  while (cursor && cursor !== 'main' && !seen.has(cursor)) {
    seen.add(cursor);
    const branch = state?.branches?.[cursor];
    if (!branch) return false;
    if (branch.parentBranchId === candidate) return true;
    cursor = branch.parentBranchId;
  }
  return candidate === 'main' && branchId !== 'main' && Boolean(state?.branches?.[branchId]);
}

/** 新建分支：继承父分支当前 pin（复制，不共享）；子分支之后的操作互不影响。 */
export function addBranch(state, { branchId, parentBranchId = 'main', forkMessageId = null, forkIndex = null, title = '' } = {}) {
  const id = normalizeBranchId(branchId);
  if (id === 'main') throw new ContextError('BRANCH_RESERVED', 'main 是保留分支，不能新建同名分支');
  if (!state.branches || typeof state.branches !== 'object') state.branches = { main: { id: 'main', parentBranchId: null, forkMessageId: null, forkIndex: null, createdAt: null, status: 'active', title: '' } };
  if (!state.branches.main) state.branches.main = { id: 'main', parentBranchId: null, forkMessageId: null, forkIndex: null, createdAt: null, status: 'active', title: '' };
  const parent = state.branches[parentBranchId];
  if (!parent) throw new ContextError('BRANCH_PARENT_MISSING', `父分支不存在：${parentBranchId}`);
  state.branches[id] = {
    id,
    parentBranchId,
    forkMessageId: forkMessageId ?? null,
    forkIndex: Number.isInteger(forkIndex) ? forkIndex : null,
    createdAt: new Date().toISOString(),
    status: 'active',
    title: String(title ?? ''),
  };
  setPinsForBranch(state, id, [...pinsForBranch(state, parentBranchId)]);
  return state.branches[id];
}

/** 某分支可用的压缩块：本分支自己的块 + 祖先分支在 fork 点之前（toIndex < forkIndex）的块。 */
export function blocksForBranch(state, branchId = 'main') {
  const id = branchId || 'main';
  const blocks = Array.isArray(state?.blocks) ? state.blocks : [];
  const own = blocks.filter((block) => (block.branchId ?? 'main') === id);
  if (id === 'main') return own;
  const branch = state?.branches?.[id];
  const forkIndex = branch?.forkIndex;
  if (!branch || !Number.isInteger(forkIndex)) return own;
  const inherited = blocks.filter((block) => (block.branchId ?? 'main') !== id
    && isAncestorBranch(state, block.branchId ?? 'main', id)
    && Number.isInteger(block.toIndex) && block.toIndex < forkIndex);
  return [...inherited, ...own];
}

function normalizeState(raw, sessionId) {
  const base = blankContextState(sessionId);
  if (!raw || typeof raw !== 'object') return base;
  const { corrupt: _ignoredCorrupt, ...rest } = raw;
  const branchId = typeof rest.branchId === 'string' && rest.branchId ? rest.branchId : 'main';
  const branches = rest.branches && typeof rest.branches === 'object' ? { ...rest.branches } : {};
  if (!branches.main) branches.main = { ...base.branches.main };
  if (!branches[branchId]) branches[branchId] = { id: branchId, parentBranchId: null, forkMessageId: null, forkIndex: null, createdAt: null, status: 'active', title: '' };
  const branchPins = {};
  if (rest.branchPins && typeof rest.branchPins === 'object') {
    for (const [id, list] of Object.entries(rest.branchPins)) {
      if (Array.isArray(list)) branchPins[id] = [...new Set(list.map(String))];
    }
  }
  return {
    ...base,
    ...rest,
    v: CONTEXT_STATE_VERSION,
    sessionId: base.sessionId,
    branchId,
    branches,
    blocks: Array.isArray(rest.blocks)
      ? rest.blocks.filter((item) => item && typeof item.blockId === 'string').map((item) => ({ ...item, branchId: item.branchId ?? 'main' }))
      : [],
    pins: Array.isArray(rest.pins) ? [...new Set(rest.pins.map(String))] : [],
    branchPins,
    versions: Array.isArray(rest.versions)
      ? rest.versions.map((item) => (item && typeof item === 'object' ? { ...item, branchId: item.branchId ?? 'main' } : item))
      : [],
    activeVersion: Number.isInteger(rest.activeVersion) ? rest.activeVersion : 0,
    lastCompaction: rest.lastCompaction && typeof rest.lastCompaction === 'object' ? rest.lastCompaction : null,
  };
}

function corruptMarker(error) {
  return {
    code: error?.code ?? 'PARSE_ERROR',
    message: String(error?.message ?? error).slice(0, 200),
    at: new Date().toISOString(),
  };
}

/**
 * 读 Context State。文件不存在按空状态处理；
 * 读取失败或 JSON 损坏时返回带 corrupt 标记的空状态（不静默吞掉，调用方要告警/提示）。
 */
export function readContextState(memberDir, sessionId) {
  const file = contextStateFile(memberDir, sessionId);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return blankContextState(sessionId);
    return { ...blankContextState(sessionId), corrupt: corruptMarker(error) };
  }
  try {
    return normalizeState(JSON.parse(text), sessionId);
  } catch (error) {
    return { ...blankContextState(sessionId), corrupt: corruptMarker(error) };
  }
}

function sleep(ms) {
  return new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
}

/**
 * 同一会话的 Context State 写入用锁文件串行化（跨进程：内核进程与面板进程可能同时写）。
 * 锁的实现（owner token、心跳、原子回收、所有权校验释放）在 kernel/lockfile.mjs。
 * 拿不到锁就报 CONTEXT_LOCKED，不静默覆盖别人的修改；等待用 setTimeout，不占用事件循环。
 */
export async function withContextLock(memberDir, sessionId, fn, { timeoutMs = 3000, staleMs = 20000 } = {}) {
  const lockFile = path.join(contextDir(memberDir), `${assertSessionId(sessionId)}.lock`);
  return withFileLock(lockFile, fn, {
    timeoutMs,
    staleMs,
    onLocked: () => new ContextError('CONTEXT_LOCKED', '同一会话的上下文状态正在被另一个进程修改，稍后再试'),
  });
}

/** Context State 损坏时的统一拒绝：任何普通写入/压缩/保护操作都不能把损坏状态当空状态盖掉原文件。 */
export function assertContextUsable(state, action = '修改') {
  if (state && state.corrupt) {
    const detail = state.corrupt.message ?? state.corrupt.code ?? 'unknown';
    throw new ContextError('CONTEXT_CORRUPT', `Context State 文件损坏（${detail}），已拒绝${action}；原文件保留，先修复或备份后再试`);
  }
  return state;
}

/** 原子写 JSON：临时文件 + rename。rename 失败直接抛错，绝不退回直接写原文件（那会绕过原子性、可能写坏原文件）。 */
function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const body = JSON.stringify(value);
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw new ContextError('CONTEXT_WRITE_FAILED', `写 Context State 失败（原文件未动）：${error?.message ?? error}`);
  }
}

export function writeContextState(memberDir, sessionId, state) {
  // 磁盘上是一个损坏文件时，必须先走 repairContextState 明确修复并留备份；不允许普通写入把它覆盖掉。
  const existing = readContextState(memberDir, sessionId);
  if (existing.corrupt) assertContextUsable(existing, '写入');
  const next = normalizeState({ ...state, updatedAt: new Date().toISOString() }, sessionId);
  atomicWriteJson(contextStateFile(memberDir, sessionId), next);
  return next;
}

/** 在锁内完成 read → mutate → write；mutate 返回 false 表示不改写。损坏状态直接拒绝（不静默修成空状态）。 */
export function mutateContextState(memberDir, sessionId, mutate) {
  return withContextLock(memberDir, sessionId, () => {
    const state = readContextState(memberDir, sessionId);
    assertContextUsable(state, '写入');
    const result = mutate(state);
    if (result === false) return { state, changed: false };
    const saved = writeContextState(memberDir, sessionId, state);
    return { state: saved, changed: true };
  });
}

/**
 * 显式修复损坏的 Context State：先把原文件复制成独立备份（<sid>.json.corrupt-<时间>.bak），
 * 再写入一份空状态。原来的损坏文件一个字节都不改。返回备份路径供界面/日志展示。
 */
export async function repairContextState(memberDir, sessionId) {
  return withContextLock(memberDir, sessionId, () => {
    const file = contextStateFile(memberDir, sessionId);
    let text = null;
    try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
      if (error?.code === 'ENOENT') { return { repaired: false, reason: 'missing' }; }
      throw new ContextError('CONTEXT_CORRUPT', `仍然读不了 Context State（${error?.code ?? error}），无法备份，未修复`);
    }
    let ok = false;
    try { JSON.parse(text); ok = true; } catch { ok = false; }
    if (ok) return { repaired: false, reason: 'healthy' };
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = `${file}.corrupt-${stamp}.bak`;
    fs.copyFileSync(file, backup);
    const blank = blankContextState(sessionId);
    blank.updatedAt = new Date().toISOString();
    blank.repairedFrom = path.basename(backup);
    atomicWriteJson(file, blank);
    return { repaired: true, backup };
  });
}

/** 版本快照：只记该分支的块与折叠状态、pin，不复制摘要全文（摘要仍然在 blocks 里可查）。 */
export function snapshotOf(state, branchId = state?.branchId ?? 'main') {
  const id = branchId || 'main';
  const blocks = (state.blocks ?? []).filter((block) => (block.branchId ?? 'main') === id);
  return {
    branchId: id,
    blocks: blocks.map((block) => ({ blockId: block.blockId, branchId: block.branchId ?? 'main', folded: block.folded !== false })),
    pins: [...pinsForBranch(state, id)],
  };
}

export function recordVersion(state, { action, reason = '', blockId = null, tokensBefore = null, tokensAfter = null, summary = '', branchId = null, extra = {} } = {}) {
  const version = (Number.isInteger(state.activeVersion) ? state.activeVersion : 0) + 1;
  const effectiveBranch = branchId ?? state.branchId ?? 'main';
  const entry = {
    version,
    at: new Date().toISOString(),
    branchId: effectiveBranch,
    action,
    reason,
    blockId,
    tokensBefore: Number.isFinite(tokensBefore) ? tokensBefore : null,
    tokensAfter: Number.isFinite(tokensAfter) ? tokensAfter : null,
    summaryPreview: String(summary ?? '').slice(0, 160),
    snapshot: snapshotOf(state, effectiveBranch),
    ...extra,
  };
  state.versions = Array.isArray(state.versions) ? state.versions : [];
  state.versions.push(entry);
  // 版本只留最近 100 条，防止长会话无限膨胀（不删 blocks，块仍然可恢复）
  if (state.versions.length > 100) state.versions.splice(0, state.versions.length - 100);
  state.activeVersion = version;
  return entry;
}
