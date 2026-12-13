// 全局事件总线：面板所有页面共用一个 SSE（/api/events），数据一变就推。
//
// 两类事件：
//   state —— 有东西被写了（成员、会话、技能、MCP、模型、记忆）。前端收到后重新 load 当前页面。
//   turn  —— 某轮的内核事件（status/text/tool_call/tool_result/done），带 memberId 与 sessionId。
//            发送方自己有 POST 流，靠这个让「旁观者」和「刷新后的页面」也能实时看到。
import { EventEmitter } from 'node:events';

export const bus = new EventEmitter();
bus.setMaxListeners(200);

// 每个会话最近一条 status 事件。刷新/刚连上时内核常常正在「等模型首字」，
// 这段时间不会有新事件；不回放的话，页面会停在「运行中」却没有任何实时区（2026-12-12 实测）。
const lastStatus = new Map();

function keyOf(data) {
  return `${data?.memberId ?? ''}/${data?.sessionId ?? ''}`;
}

/** 前端 load 时调用：把这个委员正在跑的会话的最近状态补一份。 */
export function replayStatus(memberId) {
  const out = [];
  for (const data of lastStatus.values()) {
    if ((data.memberId ?? '') === (memberId ?? '')) out.push(data);
  }
  return out;
}

export function poke(type, data = {}) {
  if (type === 'turn' && data?.event?.type === 'status') {
    lastStatus.set(keyOf(data), data);
  }
  if (type === 'turn' && data?.event?.type === 'done') {
    lastStatus.delete(keyOf(data));
  }
  try {
    bus.emit('event', { type, at: Date.now(), ...data });
  } catch { /* 单个监听器抛错不影响别的 */ }
}

/** GET /api/events?memberId=xxx：SSE 长连接，20 秒心跳，断开自动清理。 */
export function attachEvents(req, res, url) {
  const memberId = url.searchParams.get('memberId') ?? '';
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write(': connected\n\n');

  const onEvent = (message) => {
    // 指定了 memberId 就只收这个委员的；state 是全局的，永远收。
    if (message.type === 'turn' && memberId && message.memberId !== memberId) return;
    try { res.write(`data: ${JSON.stringify(message)}\n\n`); } catch { /* 客户端断开 */ }
  };
  bus.on('event', onEvent);
  // 刚连上就把正在跑的会话的最近状态补发一次：刷新后不用等下一个事件。
  for (const data of replayStatus(memberId)) {
    try { res.write(`data: ${JSON.stringify({ type: 'turn', at: Date.now(), ...data })}\n\n`); } catch { /* 断开 */ }
  }
  const ping = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { /* 断开 */ }
  }, 20_000);
  ping.unref?.();

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(ping);
    bus.off('event', onEvent);
  };
  req.on('close', close);
  req.on('error', close);
  res.on('close', close);
  res.on('error', close);
}
