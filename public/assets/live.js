// 面板的全局实时通道：/api/events 一条 SSE，所有页面共用。
// 自己管重连：断线后按当前 scope（memberId / sessionId / afterSeq）重新建 EventSource，
// 把最后收到的 seq 作为 afterSeq 带回去，服务端只补漏掉的事件（不重复渲染已完成轮次）。
let source = null;
const handlers = new Set();
let scope = { memberId: '', sessionId: '', getAfterSeq: null };
let currentKey = '';
let reconnectTimer = null;
let retryMs = 1000;

function dispatch(message) {
  for (const handler of handlers) {
    try { handler(message); } catch { /* 单个页面的错不影响别人 */ }
  }
}

function buildUrl() {
  const qs = new URLSearchParams();
  if (scope.memberId) qs.set('memberId', scope.memberId);
  if (scope.sessionId) {
    qs.set('sessionId', scope.sessionId);
    const seq = Number(typeof scope.getAfterSeq === 'function' ? scope.getAfterSeq() : 0) || 0;
    if (seq > 0) qs.set('afterSeq', String(seq));
  }
  const query = qs.toString();
  return `/api/events${query ? `?${query}` : ''}`;
}

function open() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (source) { try { source.close(); } catch { /* 已关 */ } source = null; }
  try {
    source = new EventSource(buildUrl());
  } catch {
    scheduleReconnect();
    return;
  }
  source.onopen = () => {
    retryMs = 1000;
    dispatch({ type: 'live_status', state: 'up', at: Date.now() });
  };
  source.onmessage = (event) => {
    try { dispatch(JSON.parse(event.data)); } catch { /* 心跳等非 JSON 行 */ }
  };
  source.onerror = () => {
    dispatch({ type: 'live_status', state: 'down', at: Date.now() });
    try { source?.close(); } catch { /* ignore */ }
    source = null;
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = retryMs;
  retryMs = Math.min(retryMs * 2, 15000);
  reconnectTimer = setTimeout(() => { reconnectTimer = null; open(); }, delay);
}

/**
 * 连接（或切换作用域后重连）实时通道。
 * options 可以是旧的 memberId 字符串，也可以是 { memberId, sessionId, getAfterSeq }。
 * 作用域（memberId+sessionId）没变时复用现有连接，不反复重建。
 */
export function connectLive(handler, options = {}) {
  if (typeof handler === 'function') handlers.add(handler);
  const opts = typeof options === 'string' ? { memberId: options } : (options ?? {});
  scope = { ...scope, ...opts };
  const key = `${scope.memberId ?? ''}|${scope.sessionId ?? ''}`;
  if (source && key === currentKey) return source;
  currentKey = key;
  open();
  return source;
}

/** 简单的防抖：连续多个 state 事件只刷新一次。 */
export function debounce(fn, ms = 400) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    retryMs = 1000;
    if (!source) open();
  });
  window.addEventListener('offline', () => {
    dispatch({ type: 'live_status', state: 'down', at: Date.now() });
  });
}
