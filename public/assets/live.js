// 面板的全局实时通道：/api/events 一条 SSE，所有页面共用。
// EventSource 自带断线重连；回调里按 type 分发。
let source = null;
const handlers = new Set();

function dispatch(message) {
  for (const handler of handlers) {
    try { handler(message); } catch { /* 单个页面的错不影响别人 */ }
  }
}

export function connectLive(handler, memberId = '') {
  if (typeof handler === 'function') handlers.add(handler);
  if (source) return source;
  // 委员页把自己的 id 传进来：一是手机不必收别人的事件，
  // 二是带上 memberId 服务端才会补发最近一条 status，刷新后三行区立刻有事可看。
  const scoped = memberId || new URLSearchParams(location.search).get('member') || '';
  source = new EventSource(`/api/events${scoped ? `?memberId=${encodeURIComponent(scoped)}` : ''}`);
  source.onmessage = (event) => {
    try { dispatch(JSON.parse(event.data)); } catch { /* 心跳等非 JSON 行 */ }
  };
  source.onerror = () => {
    // EventSource 会自己重连；这里只标记一下，页面照常能用。
    dispatch({ type: 'live_down', at: Date.now() });
  };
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
