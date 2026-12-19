// Scheduler（Phase 4.2/4.4）：管理所有 Session Actor 的执行机会与有界并发槽位。
// - 每个 Session 同时最多一个主 Run（由 SessionActor 保证）；
// - 跨 Actor Round-Robin 选择下一个可运行 Session，避免一个 Session 持续提交饿死其它 Session；
// - maxConcurrentSessions 是调度容量（默认 2，可配置为 1 或更大），不是任务步数/超时/调用次数限制。
export const DEFAULT_MAX_CONCURRENT_SESSIONS = 2;

export function normalizeMaxConcurrentSessions(value, fallback = DEFAULT_MAX_CONCURRENT_SESSIONS) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (Number.isInteger(number) && number >= 1) return number;
  return fallback;
}

export class Scheduler {
  constructor({
    maxConcurrentSessions = DEFAULT_MAX_CONCURRENT_SESSIONS,
    onRunStart = null, onRunEnd = null, onError = null,
  } = {}) {
    this.maxConcurrentSessions = normalizeMaxConcurrentSessions(maxConcurrentSessions);
    this.onRunStart = typeof onRunStart === 'function' ? onRunStart : null;
    this.onRunEnd = typeof onRunEnd === 'function' ? onRunEnd : null;
    this.onError = typeof onError === 'function' ? onError : null;
    this.actors = [];
    this.activeRuns = new Map();
    this.cursor = -1;
    this.startedTotal = 0;
    this.completedTotal = 0;
    this.failedTotal = 0;
    this.paused = false;
    this.idleWaiters = [];
  }

  registerActor(actor) {
    if (!actor || typeof actor.tryStart !== 'function') throw new Error('SCHEDULER_ACTOR_INVALID');
    if (!this.actors.includes(actor)) {
      this.actors.push(actor);
      actor.onWake = () => this.pump();
    }
    this.pump();
    return actor;
  }

  unregisterActor(actor) {
    const index = this.actors.indexOf(actor);
    if (index >= 0) this.actors.splice(index, 1);
    if (this.cursor >= this.actors.length) this.cursor = this.actors.length - 1;
    this.pump();
  }

  setMaxConcurrentSessions(value) {
    this.maxConcurrentSessions = normalizeMaxConcurrentSessions(value, this.maxConcurrentSessions);
    this.pump();
    return this.maxConcurrentSessions;
  }

  pause() { this.paused = true; }
  resume() { this.paused = false; this.pump(); }

  _hasReadyWork() {
    return this.actors.some((actor) => !actor.active && typeof actor.hasReadyItem === 'function' && actor.hasReadyItem());
  }

  _pickNextActor() {
    const count = this.actors.length;
    if (count === 0) return null;
    const start = this.cursor + 1;
    for (let offset = 0; offset < count; offset += 1) {
      const index = (start + offset) % count;
      const actor = this.actors[index];
      if (actor.active) continue;
      if (typeof actor.hasReadyItem === 'function' && !actor.hasReadyItem()) continue;
      this.cursor = index;
      return actor;
    }
    return null;
  }

  pump() {
    if (this.paused) {
      this._notifyIdleWaiters();
      return;
    }
    while (this.activeRuns.size < this.maxConcurrentSessions) {
      const actor = this._pickNextActor();
      if (!actor) break;
      const handle = actor.tryStart();
      if (!handle) {
        // 该 Actor 此刻不可启动（可能是竞态）；避免原地打转，尝试下一个。
        let found = false;
        for (let n = 1; n < this.actors.length; n += 1) {
          const next = this.actors[(this.cursor + 1) % this.actors.length];
          if (next && !next.active && next.hasReadyItem?.()) { found = true; break; }
          this.cursor = (this.cursor + 1) % this.actors.length;
        }
        if (!found) break;
        continue;
      }
      this._track(handle);
    }
    this._notifyIdleWaiters();
  }

  _track(handle) {
    this.startedTotal += 1;
    const entry = { actor: handle.actor, requestId: handle.requestId, runId: handle.active?.runId ?? null, startedAt: Date.now() };
    this.activeRuns.set(handle, entry);
    try { this.onRunStart?.(entry, handle.item); } catch { /* 观察回调不影响调度 */ }
    handle.promise.then((result) => {
      if (result && result.ok === false) this.failedTotal += 1;
      else this.completedTotal += 1;
      try { this.onRunEnd?.(entry, result); } catch { /* ignore */ }
    }, (error) => {
      this.failedTotal += 1;
      try { this.onError?.(error, entry); } catch { /* ignore */ }
    }).finally(() => {
      this.activeRuns.delete(handle);
      this.pump();
      this._notifyIdleWaiters();
    });
  }

  isIdle() {
    if (this.activeRuns.size > 0) return false;
    return this.actors.every((actor) => !actor.active && (!Array.isArray(actor.mailbox) || actor.mailbox.length === 0));
  }

  _notifyIdleWaiters() {
    if (!this.isIdle() || this.idleWaiters.length === 0) return;
    for (const resolve of this.idleWaiters.splice(0)) resolve(this);
  }

  waitForIdle() {
    if (this.isIdle()) return Promise.resolve(this);
    return new Promise((resolve) => { this.idleWaiters.push(resolve); });
  }

  stop({ requestId = null, sessionId = null, reason = 'stopped' } = {}) {
    const results = [];
    for (const actor of this.actors) {
      if (sessionId && actor.sessionId !== sessionId && !requestId) continue;
      const result = actor.stop({ requestId, sessionId: sessionId ?? null, reason });
      if (result && result.action !== 'none') results.push({ sessionId: actor.sessionId, ...result });
    }
    return results;
  }

  stats() {
    return {
      maxConcurrentSessions: this.maxConcurrentSessions,
      active: this.activeRuns.size,
      activeRuns: [...this.activeRuns.values()],
      startedTotal: this.startedTotal,
      completedTotal: this.completedTotal,
      failedTotal: this.failedTotal,
      actors: this.actors.map((actor) => actor.state()),
      paused: this.paused,
    };
  }
}

export function createScheduler(options = {}) {
  return new Scheduler(options);
}
