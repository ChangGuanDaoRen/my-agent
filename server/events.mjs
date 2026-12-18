// 全局事件总线：面板所有页面共用一个 SSE（/api/events），数据一变就推。
//
// 两类事件：
//   state —— 有东西被写了（成员、会话、技能、MCP、模型、记忆）。前端收到后重新 load 当前页面。
//   turn  —— 某轮的内核事件（status/text/tool_call/tool_result/done），带 memberId 与 sessionId。
//            发送方自己有 POST 流，靠这个让「旁观者」和「刷新后的页面」也能实时看到。
import { EventEmitter } from 'node:events';
import { memberDir } from './store.mjs';
import { replayTurnEvents, replayActiveTurn } from './turn-events.mjs';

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

/** GET /api/events?memberId=xxx[&sessionId=sss&afterSeq=N]：SSE 长连接，20 秒心跳，断开自动清理。 */
export function attachEvents(req, res, url) {
  const memberId = url.searchParams.get('memberId') ?? '';
  const sessionId = url.searchParams.get('sessionId') ?? '';
  const rawAfter = url.searchParams.get('afterSeq');
  const headerAfter = req.headers?.['last-event-id'];
  const parsedAfter = Number(rawAfter ?? headerAfter ?? '');
  const afterSeq = Number.isFinite(parsedAfter) && parsedAfter > 0 ? Math.trunc(parsedAfter) : 0;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write(': connected\n\n');

  const write = (payload, id) => {
    try {
      // 带 seq 的 turn 事件一并写 SSE id 行：浏览器 EventSource 断线重连时会把 Last-Event-ID 带回来。
      if (Number.isInteger(id) && id > 0) res.write(`id: ${id}\n`);
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch { /* 客户端断开 */ }
  };

  const onEvent = (message) => {
    if (message.type === 'turn') {
      // 指定了 memberId / sessionId 就只收这个委员（会话）的；state 是全局的，永远收。
      if (memberId && message.memberId !== memberId) return;
      if (sessionId && message.sessionId !== sessionId) return;
    }
    const seq = message?.type === 'turn' ? message?.event?.seq : undefined;
    write(message, seq);
  };
  bus.on('event', onEvent);

  // 回放：带 afterSeq（或 Last-Event-ID）就按 seq 续传该会话的事件；
  // 没带 afterSeq 时只补当前还在跑的那一轮，不重放已完成轮次（避免刷新后重复渲染旧轮）。
  if (memberId && sessionId) {
    let missed = [];
    try {
      const dir = memberDir(memberId);
      missed = afterSeq > 0
        ? replayTurnEvents({ memberId, memberDir: dir, sessionId, afterSeq })
        : replayActiveTurn({ memberId, sessionId });
    } catch { missed = []; }
    for (const event of missed) {
      write({ type: 'turn', at: Date.now(), memberId, sessionId, event, replay: true }, event.seq);
    }
  } else {
    // 旧行为：刚连上就把正在跑的会话的最近状态补发一次（刷新后不用等下一个事件）。
    for (const data of replayStatus(memberId)) {
      write({ type: 'turn', at: Date.now(), ...data });
    }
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
