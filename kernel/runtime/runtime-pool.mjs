// Runtime Pool / Runtime Lease（Phase 4.1）：
// 静态配置相同的调用复用一组 MCP/Host Tools 资源；动态 invocation 状态（sessionId / emitter / signal）
// 通过 AsyncLocalStorage 在每次调用时解析，绝不由 Runtime 创建时的闭包捕获。
//
// 共享边界（审计结论）：
//   - createHostTools 的 executionContext 被工具捕获，因此 executionContext（含 cwd/workspace）不同不得共享；
//   - MCP Client 的 pending request 以自增 request id 分发、取消按单次 signal 处理、重连单飞，可同静态配置并发共享；
//   - 工具 execute 的 ctx（sessionId/memberDir/runId/actionId/signal）由 ActionExecutor 每次显式传入；
//   - 任何 Session 结束只释放自己的 lease；只有引用计数归零且 runtime 已退休/池关闭时才 close。
import crypto from 'node:crypto';
import { createRuntime } from '../mcp/manager.mjs';
import { runtimeFingerprint as readCodeFingerprint } from '../runtime-fingerprint.mjs';
import { currentInvocationContext } from './run-context.mjs';

function fifoId(prefix = 'runtime') {
  return `${prefix}-${crypto.randomUUID()}`;
}

function stableClone(value) {
  if (Array.isArray(value)) return value.map(stableClone);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = stableClone(value[key]);
    }
    return out;
  }
  return value;
}

/** 静态 Runtime 配置指纹：包含会导致工具闭包/连接行为不兼容的字段，不包含 sessionId 等 invocation 动态状态。 */
export function runtimeConfigKey({ member = {}, memberDir = '', root = '', codeFingerprint = null } = {}) {
  const keyData = {
    code: codeFingerprint ?? readCodeFingerprint(),
    memberId: member?.id ?? null,
    memberDir: memberDir ?? '',
    root: root ?? '',
    profile: member?.profile ?? null,
    mcp: member?.mcp ?? null,
    mcpServers: member?.mcpServers ?? null,
    workshop: member?.workshop ?? null,
    workspaces: member?.workspaces ?? null,
    writeRoot: member?.writeRoot ?? null,
    writeRoots: member?.writeRoots ?? null,
    workspace: member?.workspace ?? null,
    cwd: member?.cwd ?? null,
    executionContext: member?.executionContext ?? null,
  };
  return JSON.stringify(stableClone(keyData));
}

export class RuntimePool {
  constructor({ createRuntimeImpl = createRuntime, fallbackEmit = null, codeFingerprint = null, onDiagnostic = null } = {}) {
    this.createRuntimeImpl = createRuntimeImpl;
    this.fallbackEmit = fallbackEmit;
    this.codeFingerprint = codeFingerprint;
    this.onDiagnostic = onDiagnostic;
    this.entries = new Map();
    this.disposed = false;
    this.createdRuntimes = 0;
    this.closedRuntimes = 0;
  }

  _closeEntry(entry, reason = 'dispose') {
    if (!entry || entry.closed) return;
    entry.closed = true;
    this.closedRuntimes += 1;
    try { entry.runtime?.close?.(); } catch (error) {
      this.onDiagnostic?.({ code: 'RUNTIME_CLOSE_FAILED', key: entry.key, error: String(error?.message ?? error), reason });
    }
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
  }

  _retireEntry(entry, reason = 'config_changed') {
    if (!entry || entry.retired) return;
    entry.retired = true;
    entry.retiredReason = reason;
    entry.retiredAt = new Date().toISOString();
    if (entry.refs === 0) this._closeEntry(entry, reason);
  }

  /** 退休同一委员的旧静态配置条目；有活跃 lease 的条目等引用归零再关闭，不打断其他会话。 */
  _retireMemberScope(scope, keepKey) {
    for (const entry of [...this.entries.values()]) {
      if (entry.memberScope === scope && entry.key !== keepKey) this._retireEntry(entry, 'config_changed');
    }
  }

  /**
   * 获取 Runtime Lease。acquire 期间 static key 相同的并发调用共享同一个创建 Promise。
   * 动态 getSessionId/emit 从当前 AsyncLocalStorage invocation 解析；没有调用作用域时 getSessionId 返回 ''。
   */
  async acquire({ member = {}, memberDir = '', root = '', key = null, getInvocation = null, emitFallback = null } = {}) {
    if (this.disposed) throw Object.assign(new Error('RUNTIME_POOL_CLOSED'), { code: 'RUNTIME_POOL_CLOSED' });
    const resolvedKey = key ?? runtimeConfigKey({ member, memberDir, root, codeFingerprint: this.codeFingerprint });
    const memberScope = `${memberDir}\u0000${member?.id ?? ''}`;
    this._retireMemberScope(memberScope, resolvedKey);
    let entry = this.entries.get(resolvedKey);
    if (entry && (entry.retired || entry.closed)) {
      if (entry.refs === 0 && !entry.pending) this._closeEntry(entry, 'retired_recreate');
      entry = null;
    }
    if (!entry) {
      const dynamicInvocation = () => (typeof getInvocation === 'function' ? getInvocation() : currentInvocationContext());
      const dynamicEmit = (event) => {
        const inv = dynamicInvocation();
        if (inv && typeof inv.emit === 'function') inv.emit(event);
        else if (typeof emitFallback === 'function') emitFallback(event);
        else if (typeof this.fallbackEmit === 'function') this.fallbackEmit(event);
      };
      const dynamicGetSessionId = () => {
        const inv = dynamicInvocation();
        return typeof inv?.sessionId === 'string' ? inv.sessionId : '';
      };
      entry = {
        key: resolvedKey, memberScope, memberId: member?.id ?? null, memberDir,
        runtime: null, promise: null, refs: 0, sessions: new Set(), leases: new Set(),
        retired: false, closed: false, createdAt: new Date().toISOString(), lastUsedAt: Date.now(),
        dynamicEmit, dynamicGetSessionId,
      };
      const runtimeOptions = {
        member, memberDir, emit: dynamicEmit, getSessionId: dynamicGetSessionId,
        ...(root ? { root } : {}),
      };
      entry.promise = Promise.resolve().then(() => this.createRuntimeImpl(runtimeOptions)).then((runtime) => {
        entry.runtime = runtime;
        this.createdRuntimes += 1;
        // 创建期间池可能已被关闭：立即关闭，避免泄漏孤儿进程。
        if ((this.disposed || entry.retired) && entry.refs === 0) {
          this._closeEntry(entry, this.disposed ? 'dispose' : 'retired_during_create');
        }
        return runtime;
      }, (error) => {
        // 创建失败：清掉条目，等待中的 acquire 全部失败，后续调用可重试。
        if (this.entries.get(resolvedKey) === entry) this.entries.delete(resolvedKey);
        entry.closed = true;
        throw error;
      });
      this.entries.set(resolvedKey, entry);
    }
    entry.refs += 1;
    const current = currentInvocationContext();
    const invocation = typeof getInvocation === 'function' ? getInvocation() : current;
    const leaseId = fifoId('lease');
    const lease = {
      id: leaseId,
      key: resolvedKey,
      memberId: member?.id ?? null,
      sessionId: invocation?.sessionId ?? null,
      requestId: invocation?.requestId ?? null,
      runtime: null,
      released: false,
      release: () => this.release(lease),
    };
    entry.leases.add(lease);
    if (lease.sessionId) entry.sessions.add(lease.sessionId);
    try {
      const runtime = await entry.promise;
      if (entry.closed && !runtime) throw new Error('RUNTIME_CLOSED_DURING_ACQUIRE');
      lease.runtime = runtime;
      entry.lastUsedAt = Date.now();
      return lease;
    } catch (error) {
      this.release(lease);
      throw error;
    }
  }

  release(leaseOrId) {
    const lease = typeof leaseOrId === 'string'
      ? [...this.entries.values()].flatMap((entry) => [...entry.leases]).find((item) => item.id === leaseOrId)
      : leaseOrId;
    if (!lease || lease.released) return false;
    lease.released = true;
    const entry = this.entries.get(lease.key);
    if (!entry) return true;
    entry.leases.delete(lease);
    entry.refs = Math.max(0, entry.refs - 1);
    if (lease.sessionId) entry.sessions.delete(lease.sessionId);
    entry.lastUsedAt = Date.now();
    if (entry.refs === 0 && (entry.retired || this.disposed)) {
      this._closeEntry(entry, this.disposed ? 'dispose' : entry.retiredReason ?? 'retired');
    }
    return true;
  }

  retireKey(key, reason = 'manual_retire') {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this._retireEntry(entry, reason);
    return true;
  }

  /** 仅关闭空闲（无 lease）条目，可被回收脚本/测试调用；不影响活跃 Session。 */
  closeIdle(reason = 'idle_close') {
    let closed = 0;
    for (const entry of [...this.entries.values()]) {
      if (entry.refs === 0) {
        this._closeEntry(entry, reason);
        closed += 1;
      }
    }
    return closed;
  }

  /** 关闭整个 Pool（Host 退出时调用）：有活跃 lease 的 runtime 延迟到 release 再关闭。 */
  dispose() {
    this.disposed = true;
    for (const entry of [...this.entries.values()]) {
      entry.retired = true;
      entry.retiredReason = 'pool_disposed';
      if (entry.refs === 0) this._closeEntry(entry, 'dispose');
    }
  }

  stats() {
    return {
      disposed: this.disposed,
      entries: [...this.entries.values()].map((entry) => ({
        key: entry.key, memberId: entry.memberId, refs: entry.refs,
        sessions: [...entry.sessions], retired: entry.retired, closed: entry.closed,
        hasRuntime: Boolean(entry.runtime), pending: Boolean(entry.pending),
      })),
      createdRuntimes: this.createdRuntimes,
      closedRuntimes: this.closedRuntimes,
    };
  }
}

export function createRuntimePool(options = {}) {
  return new RuntimePool(options);
}
