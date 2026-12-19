// Session Actor（Phase 4.2）：一个 Session 对应一个 Actor。
// 管理 Session FIFO Mailbox、当前唯一活跃 Run、该 Run 的 AbortController、排队请求取消与错误隔离。
// Actor 不是委员身份，也不创建任何新角色；跨 Session 调度由 Scheduler 负责。

function normalizeRequestId(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.requestId === 'string' && item.requestId !== '') return item.requestId;
  if (typeof item.id === 'string' && item.id !== '') return item.id;
  if (typeof item.requestId === 'number') return String(item.requestId);
  return '';
}

export class SessionActor {
  constructor({
    memberId = null, sessionId = '', onExecute = null, onQueuedCancelled = null,
    onError = null, onWake = null,
  } = {}) {
    this.memberId = memberId;
    this.sessionId = String(sessionId ?? '');
    this.onExecute = typeof onExecute === 'function' ? onExecute : async () => null;
    this.onQueuedCancelled = typeof onQueuedCancelled === 'function' ? onQueuedCancelled : null;
    this.onError = typeof onError === 'function' ? onError : null;
    this.onWake = typeof onWake === 'function' ? onWake : null;
    this.mailbox = [];
    this.active = null;
    this.idleWaiters = [];
    this.cancelledCount = 0;
    this.completedCount = 0;
    this.failedCount = 0;
  }

  notify() {
    try { this.onWake?.(this); } catch { /* 调度回调失败不影响 Actor */ }
    if (!this.active && this.mailbox.length === 0 && this.idleWaiters.length > 0) {
      for (const resolve of this.idleWaiters.splice(0)) resolve(this);
    }
  }

  /** FIFO 入队；item.ready=false 用于与调度并行准备准入的占位项（队首未就绪时保持 FIFO 不越队）。 */
  enqueue(item) {
    if (!item || typeof item !== 'object') throw new Error('SESSION_ACTOR_ITEM_INVALID');
    const requestId = normalizeRequestId(item);
    item.requestId = requestId;
    if (item.ready === undefined) item.ready = true;
    if (item.canceled === undefined) item.canceled = false;
    item.enqueuedAt = item.enqueuedAt ?? new Date().toISOString();
    this.mailbox.push(item);
    this.notify();
    return item;
  }

  findItem(requestId) {
    const key = typeof requestId === 'number' ? String(requestId) : requestId;
    return this.mailbox.find((item) => item.requestId === key) ?? null;
  }

  markReady(requestId, patch = {}) {
    const item = typeof requestId === 'object' ? requestId : this.findItem(requestId);
    if (!item) return null;
    Object.assign(item, patch, { ready: true });
    this.notify();
    return item;
  }

  removeItem(requestId, patch = {}) {
    const key = typeof requestId === 'number' ? String(requestId) : requestId;
    const index = this.mailbox.findIndex((item) => item.requestId === key);
    if (index < 0) return null;
    const [item] = this.mailbox.splice(index, 1);
    Object.assign(item, patch);
    this.notify();
    return item;
  }

  /** 队首未取消的项是否已就绪；严格 FIFO：队首未就绪时不跳过它执行后面的请求。 */
  hasReadyItem() {
    while (this.mailbox.length > 0 && this.mailbox[0].canceled) this.mailbox.shift();
    const head = this.mailbox[0];
    return Boolean(head && head.ready !== false && !head.canceled);
  }

  /** 由 Scheduler 调用：若空闲且队首就绪，启动一个 Run 并返回句柄；否则返回 null。 */
  tryStart() {
    if (this.active) return null;
    this.hasReadyItem();
    const head = this.mailbox[0];
    if (!head || head.ready === false || head.canceled) return null;
    this.mailbox.shift();
    const controller = new AbortController();
    const startedAt = Date.now();
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const active = {
      item: head, requestId: head.requestId, controller, startedAt, finishedAt: null,
      runId: head.admittedRun?.runId ?? head.runId ?? null, result: undefined, error: undefined, done,
    };
    this.active = active;
    const promise = Promise.resolve()
      .then(() => {
        if (controller.signal.aborted) return { ok: false, aborted: true, error: 'ABORTED' };
        return this.onExecute(head, { signal: controller.signal, requestId: head.requestId, actor: this });
      })
      .then((result) => {
        active.result = result;
        return result;
      }, (error) => {
        active.error = error;
        this.failedCount += 1;
        try { this.onError?.(error, head, this); } catch { /* 错误回调失败不破坏 Actor */ }
        return { ok: false, error: String(error?.message ?? error) };
      })
      .finally(() => {
        active.finishedAt = Date.now();
        if (this.active === active) this.active = null;
        this.completedCount += 1;
        resolveDone(active);
        this.notify();
      });
    active.promise = promise;
    const handle = {
      actor: this, item: head, requestId: head.requestId, promise, done, active,
      abort: (reason = 'stopped') => { active.cancelReason = reason; controller.abort(); return true; },
    };
    return handle;
  }

  /** 取消指定 requestId 的排队项（立即从队列移除，不触发执行）。 */
  cancelQueued(requestId, reason = 'stopped') {
    const key = typeof requestId === 'number' ? String(requestId) : requestId;
    const matches = [];
    for (let index = this.mailbox.length - 1; index >= 0; index -= 1) {
      const item = this.mailbox[index];
      if (key !== undefined && key !== null && key !== '' && item.requestId !== key) continue;
      this.mailbox.splice(index, 1);
      item.canceled = true;
      item.cancelReason = reason;
      item.cancelledAt = new Date().toISOString();
      matches.push(item);
    }
    matches.reverse();
    this.cancelledCount += matches.length;
    if (matches.length > 0) this.notify();
    for (const item of matches) {
      try { this.onQueuedCancelled?.(item, { reason, actor: this }); } catch (error) {
        try { this.onError?.(error, item, this); } catch { /* ignore */ }
      }
    }
    return matches;
  }

  /** 取消活跃请求（只 abort 当前 Session 的 AbortController，不影响其他 Actor）。 */
  cancelActive(reason = 'stopped') {
    if (!this.active) return false;
    this.active.cancelReason = reason;
    try { this.active.controller.abort(); } catch { /* ignore */ }
    return true;
  }

  /**
   * 停止路由：
   * - 给 requestId：匹配活跃则 abort，匹配排队则立即移除；
   * - 只给 sessionId：仅作用于本 Actor；有活跃 Run 时停止活跃 Run，否则取消排队项；
   * - sessionId 不匹配本 Actor：不做任何事（Session 隔离）。
   */
  stop({ requestId = null, sessionId = null, reason = 'stopped' } = {}) {
    if (sessionId !== null && sessionId !== undefined && sessionId !== '' && String(sessionId) !== this.sessionId) {
      return { action: 'none', reason: 'different_session' };
    }
    if (requestId !== null && requestId !== undefined && String(requestId) !== '') {
      const key = String(requestId);
      if (this.active && this.active.requestId === key) {
        this.cancelActive(reason);
        return { action: 'abort-active', requestId: key, runId: this.active.runId };
      }
      const queued = this.cancelQueued(key, reason);
      if (queued.length > 0) return { action: 'cancel-queued', requestId: key, items: queued };
      return { action: 'none' };
    }
    if (this.active) {
      const requestIdActive = this.active.requestId;
      this.cancelActive(reason);
      return { action: 'abort-active', requestId: requestIdActive, runId: this.active.runId };
    }
    const queued = this.cancelQueued(undefined, reason);
    if (queued.length > 0) return { action: 'cancel-queued', items: queued };
    return { action: 'none' };
  }

  waitUntilIdle() {
    if (!this.active && this.mailbox.length === 0) return Promise.resolve(this);
    return new Promise((resolve) => { this.idleWaiters.push(resolve); });
  }

  state() {
    return {
      memberId: this.memberId,
      sessionId: this.sessionId,
      active: Boolean(this.active),
      activeRequestId: this.active?.requestId ?? null,
      activeRunId: this.active?.runId ?? null,
      activeStartedAt: this.active?.startedAt ?? null,
      queuedCount: this.mailbox.filter((item) => !item.canceled).length,
      queuedRequestIds: this.mailbox.filter((item) => !item.canceled).map((item) => item.requestId),
      admittingCount: this.mailbox.filter((item) => !item.canceled && item.ready === false).length,
      cancelledCount: this.cancelledCount,
      completedCount: this.completedCount,
      failedCount: this.failedCount,
    };
  }
}

export function createSessionActor(options = {}) {
  return new SessionActor(options);
}
