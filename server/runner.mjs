// 委员每轮的执行：
//   常驻路：一个委员一个 kernel/main.mjs --serve 进程，多轮复用（省掉每轮 1.6 秒冷启动）；
//   一次性路：进程起不来时退回「起一个、跑一轮、退出」，行为与之前一致。
// 两条路的事件形状、transcript 写法完全相同。
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  ROOT, CODE_ROOT, memberDir, loadMember, saveMember, now, appendTranscript, isPlaceholderSessionTitle,
} from './store.mjs';
import { running, queued, children } from './runtime.mjs';
import { poke } from './events.mjs';
import { createNarrator, takeNarration, narrationEnabled } from './narrate.mjs';
import { safeChildEnv } from '../kernel/child-env.mjs';
import { permissionLevelOf } from '../kernel/permissions.mjs';
import { callElevatedTurn, stopElevatedTurn, readElevationDiscovery } from './elevation.mjs';
import { envelopeFor, startTurnEvents, persistTurnEvents } from './turn-events.mjs';
import { createTurnJournal } from './turn-journal.mjs';
import { applyProvisionalTitle, scheduleAutoTitle } from './session-title.mjs';
import { historyCounts } from '../kernel/session.mjs';
import { runtimeFingerprint, fingerprintChanged } from '../kernel/runtime-fingerprint.mjs';

// 本轮用户消息在 kernel 原文里的稳定 id（m-<序号>），给 transcript 记录用；不落盘到 session。
const turnUserMessageId = new WeakMap();

const IDLE_MS = 30 * 60 * 1000; // 常驻进程空闲多久回收（不丢活：会话状态在盘上）
// 单轮不再设时长上限（2026-12-13 用户令「不要加限制」）：原来 4 小时，跑久了会被硬砍。
// 设 0 表示不装定时器，停不停由人决定。
const HOST_TIMEOUT_MS = 0;

const hosts = new Map(); // memberId → 当前可接收新请求的 host（旧 generation 在 drainingHosts 中继续收尾）
const drainingHosts = new Set(); // 旧代码 generation：不再接新请求，等在途请求自然结束
let nextGenerationId = 1;

function memberEnv(member) {
  return safeChildEnv({
    MY_AGENT_HOME: ROOT,
    MY_AGENT_MEMBER_DIR: memberDir(member.id),
    ...(process.env.MY_KEY_DIR ? { MY_KEY_DIR: process.env.MY_KEY_DIR } : {}),
  });
}


/** 内核事件反映真实排队/执行阶段：queued 等待前一轮结束时不能显示为 running。 */
function observeSessionPhase(member, session, event) {
  if (!member?.id || !session?.id || !event || event.type !== 'status') return;
  const key = `${member.id}/${session.id}`;
  if (event.phase === 'queued') { queued.add(key); return; }
  if (event.phase === 'running' || event.phase === 'turn_start' || event.phase === 'step_start') queued.delete(key);
}
function markQueued(member, session) { queued.add(`${member.id}/${session.id}`); }

// 会话记录自己的进程目录；进程目录变了，历史消息仍保留（内核自己存消息）。
function prepareSession(member, session) {
  // 任务执行上下文的 cwd 只影响本次会话的进程基准，不修改委员身份与写根。
  const cwd = session?.executionContext?.cwd || member.cwd || member.workspace || process.cwd();
  session.cwd = cwd;
  return cwd;
}

function errorOf(stderr, fallback) {
  const lines = String(stderr ?? '').split(String.fromCharCode(10)).filter((line) => line.trim());
  const real = lines.filter((line) => !line.trim().startsWith('[mcp-server]'));
  return [...lines.filter((line) => line.trim().startsWith('[mcp-server]')), ...real].slice(-12).join(String.fromCharCode(10)) || fallback;
}

export function collectSteps(events) {
  const steps = [];
  let thinkingText = '';
  let thinkingSummary = '';
  for (const event of events) {
    // 思考只用于界面展示（折叠在「思考」块里），不进模型历史、不进提示词。
    // reasoning_content（thinking 事件）是模型原文；reasoning_summary（thinking_summary）是模型给出的可读摘要。
    if (event.type === 'thinking' && typeof event.text === 'string') { thinkingText += event.text; continue; }
    if (event.type === 'thinking_summary' && typeof event.text === 'string') { thinkingSummary += event.text; continue; }
    if (event.type === 'tool_call') steps.push({ kind: 'call', callId: event.callId, tool: event.tool, input: event.input, at: event.at ?? null });
    else if (event.type === 'tool_result') steps.push({ kind: 'result', callId: event.callId, status: event.status, result: String(event.result ?? ''), ms: event.ms ?? null, bytes: event.bytes ?? null, at: event.at ?? null });
  }
  // 兼容：两种思考同时存在时不堆两份——折叠预览用可读摘要，展开正文看原文（thinkRow 的 summary 语义）。
  // 只有原文就正文原文；只有摘要就摘要当正文；两者都空就不加 step（没有思考的轮次不出现空块）。
  const think = thinkingStepOf({ text: thinkingText, summary: thinkingSummary });
  if (think) steps.unshift(think);
  return steps;
}

/** 把一轮收到的 thinking / thinking_summary 合成一个用于展示的 thinking step（没有内容返回 null）。 */
function thinkingStepOf({ text = '', summary = '' } = {}) {
  const raw = String(text ?? '');
  const sum = String(summary ?? '');
  if (raw.trim() === '' && sum.trim() === '') return null;
  if (sum.trim() === '') return { kind: 'thinking', text: raw, source: 'reasoning' };
  return { kind: 'thinking', text: raw.trim() === '' ? sum : raw, summary: sum, source: 'summary' };
}

/** 把常见的底层错误翻成一句人话；原始信息保留在 rawError 里，方便排障。 */
function friendlyError(error) {
  if (!error) return null;
  const raw = String(error);
  if (/LLM_HTTP_503|rate_limiter|Admission temporarily paused/i.test(raw)) {
    return '模型服务在排队（503），等一会儿再发一次；不用重复点。';
  }
  if (/LLM_HTTP_5\d\d/.test(raw)) {
    return `模型服务出错（5xx），稍后再试；持续出现就查服务日志。原始信息：${raw}`;
  }
  if (/LLM_HTTP_400/.test(raw)) {
    return `模型拒绝了这次请求（400），可能是上下文太长或参数不支持。原始信息：${raw}`;
  }
  if (/LLM_HTTP_401|LLM_HTTP_403|unauthorized|invalid api key/i.test(raw)) {
    return '模型密钥被拒（401/403），去设置页检查密钥。';
  }
  if (/LLM_HTTP_429|too many requests/i.test(raw)) {
    return '模型服务限流（429），等一会儿再发一次。';
  }
  if (/HOST_CLOSED|HOST_SPAWN_FAILED/.test(raw)) {
    return `内核进程异常退出；面板会重起，连续出现就查日志。原始信息：${raw}`;
  }
  if (/MCP_UNAVAILABLE|MCP_RECONNECT_FAILED|MCP_SPAWN_FAILED/.test(raw)) {
    return `MCP 服务连不上，检查它是否还在运行。原始信息：${raw}`;
  }
  if (/MCP_TIMEOUT/.test(raw)) {
    return `MCP 调用超时，可能是那个服务卡住了。原始信息：${raw}`;
  }
  if (/STEP_LIMIT/.test(raw)) {
    return `这一轮跑满了步数还没交回正文，已经停下；把任务拆小，或让它先汇报当前进展。原始信息：${raw}`;
  }
  if (/TOOL_REPEAT|TOOL_CONSECUTIVE/.test(raw)) {
    return `模型在重复调同一个工具，已经停下；换个说法，或让它先总结再继续。原始信息：${raw}`;
  }
  if (/LLM_NETWORK|fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(raw)) {
    return `连不上模型服务，检查网络、代理或服务是否在跑。原始信息：${raw}`;
  }
  // 与「已停止」区分开：这条是模型自己不出字了，不是点停止键的结果。
  if (/LLM_TIMEOUT/.test(raw)) {
    return `模型长时间没回任何数据，这一轮自己断了（不是按了停止）；多半是服务卡住或网络断了，确认后重试。原始信息：${raw}`;
  }
  if (/LLM_NO_BASE_URL|MODEL_PROVIDER_UNKNOWN|MODEL_KEY_MISSING/.test(raw)) {
    return `模型配置不完整，去全局设置或委员页检查 provider、model 与密钥。原始信息：${raw}`;
  }
  if (/EMPTY_PROMPT/.test(raw)) return '消息是空的，写点内容再发。';
  return raw;
}

// 一轮结束时不要拿开头读到的 member 整份覆盖：用户可能在中途改了模型、MCP、名字或车间。
// 只把这一轮的会话字段写回最新读到的 member.json。
function saveTurnState(member, session) {
  session.updatedAt = now();
  session.unread = true;
  try {
    const fresh = loadMember(member.id);
    const target = (fresh.sessions ?? []).find((item) => item.id === session.id);
    if (target) {
      // 写侧兜住：空/空白/旧版字面量「空」不写回，避免把已污染的标题再扩散或覆盖用户后来改好的标题。
      if (!isPlaceholderSessionTitle(session)) target.title = session.title;
      // 标题元数据（titleSource/titleStatus/titleLocked/titleGeneratedAt 等）一起写回，
      // 否则规则占位标题改了、状态却还是上一份 member.json 里的旧值。
      for (const key of ['titleSource', 'titleStatus', 'titleLocked', 'titleGeneratedAt', 'titleAttempts', 'titleError', 'titleModel', 'titleUsage', 'titleDurationMs']) {
        if (session[key] !== undefined) target[key] = session[key];
      }
      target.updatedAt = session.updatedAt;
      target.unread = true;
    }
    fresh.lastActiveAt = now();
    member.lastActiveAt = fresh.lastActiveAt;
    saveMember(fresh);
  } catch {
    // 委员已被删掉或配置读不出时，不要用旧对象把它写回来。
  }
}

// 一轮开始时就把用户消息落盘：中途断线、面板重启、进程被杀都不会丢。
// 2026-12-12：之前只在轮次结束时成对写入 user+assistant，面板一重启，用户刚发的消息就没了。
/** 提交 id 只接受一个窄字符集与长度：它是客户端给的，不能让它把记录写脏。 */
export function normalizeSubmissionId(value) {
  if (value === undefined || value === null) return '';
  const text = String(value).trim();
  if (!/^[A-Za-z0-9._:-]{1,80}$/.test(text)) return '';
  return text;
}

function beginTurn(member, session, text, attachments, submissionId = '') {
  const entry = { role: 'user', text };
  if (Array.isArray(attachments) && attachments.length) entry.attachments = attachments;
  // 客户端提交 id：恢复时据此精确认出「这一条就是我那次提交」，不再靠正文相同 + 时间窗口。
  // 旧客户端不传，记录里就没有这个字段，旧记录照常可读。
  if (submissionId) entry.submissionId = String(submissionId);
  // 内核原文里这条用户消息的稳定 id（截断/编辑时用来对齐 transcript 视图）。
  try {
    const before = historyCounts(memberDir(member.id), session.id);
    entry.messageId = `m-${before + 1}`;
    turnUserMessageId.set(session, entry.messageId);
  } catch { /* 计数失败不影响发送 */ }
  appendTranscript(member.id, session.id, entry);
  saveTurnState(member, session);
  poke('state', { memberId: member.id, sessionId: session.id });
}

function finishTurn(member, session, text, answer, error, steps, emit, ok, attachments, meta = {}) {
  const friendly = friendlyError(error);
  const assistantEntry = { role: 'assistant', text: answer, error: friendly, steps };
  try {
    const after = historyCounts(memberDir(member.id), session.id);
    if (after > 0) assistantEntry.messageId = `m-${after}`;
    const userMid = turnUserMessageId.get(session);
    if (userMid) assistantEntry.fromMessageId = userMid;
  } catch { /* 计数失败不影响收尾 */ }
  if (error && friendly !== String(error)) assistantEntry.rawError = String(error);
  // 用量与耗时落盘：面板会话记录里能查「这次花了多少、慢在哪」。
  if (meta.usage) assistantEntry.usage = meta.usage;
  // 本轮总额（跨步累加）：面板与今日统计读这个；usage 只代表最后一步，用于算上下文占用。
  if (meta.usageTotal) assistantEntry.usageTotal = meta.usageTotal;
  if (Number.isFinite(meta.durationMs)) assistantEntry.durationMs = meta.durationMs;
  if (Number.isFinite(meta.bootMs)) assistantEntry.bootMs = meta.bootMs;
  if (Number.isFinite(meta.firstTokenMs)) assistantEntry.firstTokenMs = meta.firstTokenMs;
  if (Number.isFinite(meta.mcpMs)) assistantEntry.mcpMs = meta.mcpMs;
  // 模型与窗口随记录落盘：模型切换后，旧轮的上下文占用仍按当时的模型窗口算，不引用新模型。
  if (meta.model) assistantEntry.model = meta.model;
  if (meta.provider) assistantEntry.provider = meta.provider;
  if (Number.isFinite(meta.contextWindow)) assistantEntry.contextWindow = meta.contextWindow;
  if (meta.context && typeof meta.context === 'object') assistantEntry.context = meta.context;
  // 旁白的花费与最后一句一起落盘：刷新后还能看到那句话，花费单列不并进会话累计。
  const narration = takeNarration(member, session);
  if (narration?.usage && Number(narration.usage.total_tokens) > 0) assistantEntry.narrationUsage = narration.usage;
  if (narration?.text) assistantEntry.narration = narration.text;
  appendTranscript(member.id, session.id, assistantEntry);
  // 首轮有效交互：先落一个规则占位标题（即时可见），模型命名在 done 之后异步做，失败不影响回答。
  applyProvisionalTitle(session, text, attachments);
  saveTurnState(member, session);
  emit({ type: 'done', ok, answer, error: friendly, rawError: error && friendly !== String(error) ? String(error) : undefined, usage: meta.usage, usageTotal: meta.usageTotal, durationMs: meta.durationMs, firstTokenMs: meta.firstTokenMs, model: meta.model ?? null, provider: meta.provider ?? null, contextWindow: meta.contextWindow ?? null, context: meta.context ?? null, narrationUsage: narration?.usage });
  // 一轮结束：广播 state，别的页面据此刷新会话列表与状态。
  poke('state', { memberId: member.id, sessionId: session.id });
  // 自动命名：异步、不 await；成功替换规则标题，失败只记在会话元数据上。
  if (ok) scheduleAutoTitle({ member, sessionId: session.id, userText: text, answer, attachments });
  return { ok, answer, error: friendly };
}

/* ---------------- 常驻进程 ---------------- */

function spawnHost(member) {
  const cwd = member.cwd ?? member.workspace;
  const generationId = nextGenerationId++;
  const hostId = `host-${member.id}-gen-${generationId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const hostEnv = {
    ...memberEnv(member),
    MY_AGENT_HOST_GENERATION: String(generationId),
    MY_AGENT_HOST_ID: hostId,
    ...(process.env.MY_AGENT_MAX_CONCURRENT_SESSIONS ? { MY_AGENT_MAX_CONCURRENT_SESSIONS: String(process.env.MY_AGENT_MAX_CONCURRENT_SESSIONS) } : {}),
  };
  let child;
  try {
    child = spawn(process.execPath, [path.join(CODE_ROOT, 'kernel', 'main.mjs'), '--serve'], {
      cwd,
      env: hostEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (error) {
    // spawn 也可能同步抛（cwd 不存在、参数非法）：包一层带上下文的错误，
    // 否则调用方只看到一句 ENOENT，不知道是哪个目录/哪个进程起的。
    throw new Error(`HOST_SPAWN_FAILED:cwd=${cwd} ${error?.code ?? ''} ${error?.message ?? error}`.trim());
  }

  const host = {
    memberId: member.id,
    child,
    buffer: '',
    stderr: '',
    pending: new Map(),
    nextId: 1,
    idleTimer: null,
    dead: false,
    // Host Generation / Drain 生命周期：active → draining → stopping → dead；draining 不接新请求但不杀在途任务。
    state: 'active',
    acceptingRequests: true,
    generationId,
    hostId,
    drainingReason: null,
    // 启动耗时：从 spawn 到第一个事件，用于「连接慢」的拆分。
    createdAt: Date.now(),
    readyMs: null,
    // 进程启动时 kernel 源码的指纹；ensureHost 用它发现「源码改了但进程还活着」。
    codeFingerprint: runtimeFingerprint(),
  };

  const rejectAll = (message) => {
    for (const [, waiter] of host.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
    host.pending.clear();
    maybeDrainHost(host);
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    host.buffer += chunk;
    const lines = host.buffer.split(String.fromCharCode(10));
    host.buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const waiter = host.pending.get(event.requestId ?? event.id);
      if (!waiter) continue;
      if (host.readyMs === null) host.readyMs = Date.now() - host.createdAt;
      if (event.type === 'turn_done') {
        clearTimeout(waiter.timer);
        host.pending.delete(event.id);
        waiter.resolve();
        maybeDrainHost(host);
        continue;
      }
      try { waiter.onEvent?.(event); } catch {}
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { host.stderr = `${host.stderr}${chunk}`.slice(-4000); });

  child.on('error', (error) => {
    host.dead = true;
    host.state = 'dead';
    drainingHosts.delete(host);
    if (host.idleTimer) { clearTimeout(host.idleTimer); host.idleTimer = null; }
    rejectAll(`HOST_SPAWN_FAILED:${error.message}`);
    if (hosts.get(member.id) === host) hosts.delete(member.id);
  });
  child.on('close', (code) => {
    host.dead = true;
    host.state = 'dead';
    drainingHosts.delete(host);
    if (host.idleTimer) { clearTimeout(host.idleTimer); host.idleTimer = null; }
    rejectAll(`HOST_CLOSED:${code ?? 'signal'} ${host.stderr.split(String.fromCharCode(10)).slice(-2).join(' ')}`);
    if (hosts.get(member.id) === host) hosts.delete(member.id);
  });

  // 暴露给「让 host 失效」的路径用：写失败/进程崩了之后要一次性结束它身上所有 pending，
  // 不能让别的会话一直挂着等一个已经坏掉的进程。
  host.owner = { pid: child.pid ?? null, generationId, hostId, memberId: member.id };
  host.rejectAll = rejectAll;
  hosts.set(member.id, host);
  return host;
}

/** 空闲的 draining host 才允许优雅关闭（结束 stdin 让 serve 自行退出）；绝不因代码更新强杀正在处理副作用的调用。 */
function maybeDrainHost(host) {
  if (!host || host.dead) return;
  if (host.state !== 'draining') return;
  if (host.pending.size > 0) return;
  host.state = 'stopping';
  host.acceptingRequests = false;
  try { host.child.stdin.end(); } catch { /* 已经退出/流已关 */ }
  poke('state', { memberId: host.memberId, hostState: 'stopping', generationId: host.generationId, reason: host.drainingReason ?? 'CODE_CHANGED' });
}

/** 源码指纹变化：旧 generation 标 draining 并退出活动表，不 reject pending、不 kill；新请求由新 generation 承担。 */
function drainHostForUpdate(memberId, host, reason = 'CODE_CHANGED') {
  if (!host || host.dead) return;
  if (host.state === 'active') {
    host.state = 'draining';
    host.drainingReason = reason;
    drainingHosts.add(host);
  }
  host.acceptingRequests = false;
  if (hosts.get(memberId) === host) hosts.delete(memberId);
  poke('state', { memberId, hostState: 'draining', generationId: host.generationId, inFlight: host.pending.size, reason });
  maybeDrainHost(host);
}

/**
 * 让一个 host 立即失效并回收。
 * 三条规矩：
 *   1. 只删「当前表里就是它自己」那一项——别把后来新建的 host 从表里删掉（否则下一次又复用坏实例）；
 *   2. 它身上其它 pending 请求一次性结束，不能悬着；
 *   3. 子进程尽量回收，但不影响调用方随后的回退逻辑。
 */
function invalidateHost(memberId, host, reason) {
  if (!host) return;
  const wasCurrent = hosts.get(memberId) === host;
  host.dead = true;
  host.state = 'dead';
  host.acceptingRequests = false;
  drainingHosts.delete(host);
  if (host.idleTimer) { clearTimeout(host.idleTimer); host.idleTimer = null; }
  if (wasCurrent) hosts.delete(memberId);
  try { host.rejectAll?.(`HOST_WRITE_FAILED:${reason}`); } catch { /* 重复收尾不影响 */ }
  try { host.child?.kill(); } catch { /* 可能已经退出 */ }
}

function ensureHost(member) {
  let existing = hosts.get(member.id);
  // kernel 源码变了就回收旧进程、重建一个跑新代码的；不主动杀进程，只在下一次请求到达时按需替换。
  // 注意：测试/历史注入的 host 可能没有 codeFingerprint 字段，这种视为「无法判定」，不强制回收；
  // 生产里由 spawnHost 建的 host 一定带该字段，fingerprintChanged 遇到取不到指纹时宁可重建也不跑旧代码。
  if (existing && !existing.dead && typeof existing.codeFingerprint === 'string'
      && fingerprintChanged(runtimeFingerprint(), existing.codeFingerprint)) {
    drainHostForUpdate(member.id, existing, 'CODE_CHANGED');
    existing = null;
  }
  if (existing && !existing.dead) {
    if (existing.state === undefined || (existing.acceptingRequests !== false && existing.state === 'active')) return existing;
    if (existing.state === 'draining') existing = null;
  }
  return spawnHost(member);
}

function elevatedMeta(finalEvent) {
  return finalEvent ? {
    usage: finalEvent.usage,
    usageTotal: finalEvent.turnUsage,
    durationMs: finalEvent.durationMs,
    bootMs: undefined,
    firstTokenMs: finalEvent.firstTokenMs,
    mcpMs: finalEvent.mcpMs,
    model: finalEvent.model ?? null,
    provider: finalEvent.provider ?? null,
    contextWindow: Number.isFinite(finalEvent.contextWindow) ? finalEvent.contextWindow : null,
    context: finalEvent.context && typeof finalEvent.context === 'object' ? finalEvent.context : null,
  } : {};
}

async function streamTurnElevated(member, session, text, onEvent, emit, attachments, mode, researchStage, submissionId) {
  const key = `${member.id}/${session.id}`;
  const events = [];
  let lastText = '';
  const onWorkerEvent = (event) => {
    if (event.type === 'text' && typeof event.text === 'string') lastText = event.text;
    else events.push(event);
    emit(event);
  };
  let error = null;
  try {
    await callElevatedTurn({
      memberDir: memberDir(member.id),
      payload: {
        id: 'elevated',
        sessionId: session.id,
        text,
        attachments,
        mode: mode === 'plan' ? 'research_plan' : '',
        researchStage: researchStage === 'planning' ? 'planning' : 'research',
        submissionId,
      },
      onEvent: onWorkerEvent,
    });
  } catch (err) {
    error = String(err?.message ?? err);
  }
  running.delete(key);
      queued.delete(key);
  children.delete(key);
  const finalEvent = events.find((event) => event.type === 'final');
  const ok = !error && Boolean(finalEvent) && finalEvent.reason?.kind !== 'error' && finalEvent.reason?.kind !== 'stopped';
  const answer = (finalEvent?.text || lastText || '').trim();
  const finalError = error ?? (ok ? null : (finalEvent?.error ?? (finalEvent ? '失败' : '提升进程没有交回 final')));
  return finishTurn(member, session, text, answer, finalError, collectSteps(events), emit, ok, attachments, elevatedMeta(finalEvent));
}

async function runTurnElevated(member, session, text, attachments, mode, researchStage, submissionId, lifecycle = null) {
  const key = `${member.id}/${session.id}`;
  const events = [];
  let lastText = '';
  let error = null;
  try {
    await callElevatedTurn({
      memberDir: memberDir(member.id),
      payload: {
        id: 'elevated', sessionId: session.id, text, attachments,
        mode: mode === 'plan' ? 'research_plan' : '',
        researchStage: researchStage === 'planning' ? 'planning' : 'research',
        submissionId,
      },
      onEvent: (event) => {
        if (event.type === 'text' && typeof event.text === 'string') lastText = event.text;
        else events.push(event);
        if (lifecycle?.publish) lifecycle.publish(event);
        else poke('turn', { memberId: member.id, sessionId: session.id, event });
      },
    });
  } catch (err) {
    error = String(err?.message ?? err);
  }
  running.delete(key);
      queued.delete(key);
  children.delete(key);
  const finalEvent = events.find((event) => event.type === 'final');
  const ok = !error && Boolean(finalEvent) && finalEvent.reason?.kind !== 'error' && finalEvent.reason?.kind !== 'stopped';
  const answer = (finalEvent?.text || lastText || '').trim();
  const finalError = error ?? (ok ? null : (finalEvent?.error ?? (finalEvent ? '失败' : '提升进程没有交回 final')));
  const result = finishTurn(member, session, text, answer, finalError, collectSteps(events), () => {}, ok, attachments, elevatedMeta(finalEvent));
  lifecycle?.complete?.(result, finalEvent?.turnUsage ?? finalEvent?.usage ?? null);
  return result;
}

/* ---------------- 一次性进程（回退） ---------------- */

function normalizeTurnMode(mode) {
  return (mode === 'plan' || mode === 'research_plan') ? 'plan' : '';
}

function spawnOnce(member, session, text, mode = '', researchStage = 'research') {
  const cwd = prepareSession(member, session);
  const args = [path.join(CODE_ROOT, 'kernel', 'main.mjs'), '--json'];
  if (normalizeTurnMode(mode) === 'plan') args.push('--mode', 'plan', '--research-stage', researchStage === 'planning' ? 'planning' : 'research');
  args.push(text);
  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd,
      env: { ...memberEnv(member), MY_AGENT_SESSION_ID: session.id },
      windowsHide: true,
    });
  } catch (error) {
    throw new Error(`TURN_SPAWN_FAILED:cwd=${cwd} ${error?.code ?? ''} ${error?.message ?? error}`.trim());
  }
  children.set(`${member.id}/${session.id}`, child);
  return child;
}

export function runTurn(member, session, text, options = {}) {
  const attachments = Array.isArray(options.attachments) ? options.attachments : [];
  const mode = normalizeTurnMode(options.mode);
  const researchStage = options.researchStage === 'planning' ? 'planning' : 'research';
  const submissionId = normalizeSubmissionId(options.submissionId);
  const key = `${member.id}/${session.id}`;
  if (running.has(key)) throw new Error('这个会话正在跑，等它结束');
  running.add(key);
  markQueued(member, session);
  beginTurn(member, session, text, attachments, submissionId);
  const dir = memberDir(member.id);
  const turnId = startTurnEvents({ memberId: member.id, memberDir: dir, sessionId: session.id });
  const journal = createTurnJournal({ memberDir: dir, memberId: member.id, sessionId: session.id, turnId, submissionState: 'accepted' });
  const persist = () => { try { persistTurnEvents({ memberId: member.id, memberDir: dir, sessionId: session.id }); } catch { /* ignore */ } };
  const complete = (result, usage = null) => {
    const errorText = String(result?.error ?? '');
    const status = errorText === '已停止' ? 'cancelled' : (result?.ok ? 'completed' : 'failed');
    try { journal.finish({ status, usage, error: errorText }); } catch { /* ignore */ }
    persist();
  };
  const publish = (event) => {
    const envelope = envelopeFor({ memberId: member.id, memberDir: dir, sessionId: session.id, event });
    try { journal.observe(envelope); } catch { /* ignore */ }
    observeSessionPhase(member, session, event);
    poke('turn', { memberId: member.id, sessionId: session.id, event: envelope });
    return envelope;
  };
  if (permissionLevelOf(member) === 'admin') {
    return runTurnElevated(member, session, text, attachments, mode, researchStage, submissionId, { publish, complete });
  }

  let child;
  try {
    child = spawnOnce(member, session, text, mode, researchStage);
  } catch (error) {
    // 起不来也要收尾：否则这个会话会永久显示「正在跑」，面板再发消息全被拒。
    running.delete(key);
      queued.delete(key);
    children.delete(key);
    appendTranscript(member.id, session.id, { role: 'assistant', text: '', error: friendlyError(String(error?.message ?? error)) });
    saveTurnState(member, session);
    poke('state', { memberId: member.id, sessionId: session.id });
    const result = { ok: false, answer: '', error: friendlyError(String(error?.message ?? error)) };
    complete(result);
    return result;
  }
  let buffered = '';
  let stderr = '';
  let finalText = '';
  let lastText = '';
  let finalUsage = null;
  const consume = (line) => {
    if (!line.trim()) return;
    try {
      const event = JSON.parse(line);
      if (event.type === 'text' && typeof event.text === 'string') lastText = event.text;
      if (event.type === 'final' && typeof event.text === 'string') finalText = event.text;
      if (event.type === 'final') finalUsage = event.turnUsage ?? event.usage ?? null;
      // 非流式路径也要广播 turn（带版本化信封与 seq），否则旁观页面看不到这一轮在干什么。
      observeSessionPhase(member, session, event);
      publish(event);
    } catch {
      // 非 JSON 行是内核的意外输出，不拼进回答。
    }
  };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffered += chunk;
    const lines = buffered.split(String.fromCharCode(10));
    buffered = lines.pop() ?? '';
    for (const line of lines) consume(line);
  });
  child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-8000); });
  const timer = HOST_TIMEOUT_MS > 0 ? setTimeout(() => child.kill(), HOST_TIMEOUT_MS) : null;

  return new Promise((resolve) => {
    let settled = false;
    const done = (ok, answer, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(key);
      queued.delete(key);
      children.delete(key);
      appendTranscript(member.id, session.id, (() => {
        const entry = { role: 'assistant', text: answer, error };
        try {
          const after = historyCounts(memberDir(member.id), session.id);
          if (after > 0) entry.messageId = `m-${after}`;
          const userMid = turnUserMessageId.get(session);
          if (userMid) entry.fromMessageId = userMid;
        } catch { /* 计数失败不影响收尾 */ }
        return entry;
      })());
      applyProvisionalTitle(session, text, attachments);
      saveTurnState(member, session);
      poke('state', { memberId: member.id, sessionId: session.id });
      complete({ ok, answer, error }, finalUsage);
      if (ok) scheduleAutoTitle({ member, sessionId: session.id, userText: text, answer, attachments });
      resolve({ ok, answer, error });
    };

    child.on('error', (error) => done(false, (finalText || lastText).trim(), error.message));
    child.on('close', (code) => {
      if (buffered.trim()) consume(buffered);
      const answer = (finalText || lastText).trim();
      const stopped = child.killed || code === null;
      const error = code === 0 ? null : (stopped ? '已停止' : errorOf(stderr, `exit ${code}`));
      done(code === 0, answer, error);
    });
  });
}

/* ---------------- 带流的一轮 ---------------- */

function streamTurnOnce(member, session, text, onEvent, emit, attachments, mode = '', researchStage = 'research') {
  const key = `${member.id}/${session.id}`;
  // 调用方（streamTurn 的回退路径）已经释放过 running，这里重新占上，
  // 否则面板会显示空闲，却还有一轮在跑。
  running.add(key);
  let child;
  try {
    child = spawnOnce(member, session, text, mode, researchStage);
  } catch (error) {
    // 回退路径也起不来：释放 running 并交回一轮失败（而不是抛出去让调用方悬着）
    running.delete(key);
      queued.delete(key);
    children.delete(key);
    return Promise.resolve(finishTurn(
      member, session, text, '', String(error?.message ?? error), [], emit, false, attachments,
    ));
  }
  let buffered = '';
  let stderr = '';
  const events = [];
  let lastText = '';

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffered += chunk;
    const lines = buffered.split(String.fromCharCode(10));
    buffered = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (event.type === 'text' && typeof event.text === 'string') lastText = event.text;
        else events.push(event);
        emit(event);
      } catch {
        emit({ type: 'raw', text: line });
      }
    }
  });
  child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-8000); });
  const timer = HOST_TIMEOUT_MS > 0 ? setTimeout(() => { try { child.kill(); } catch {} }, HOST_TIMEOUT_MS) : null;

  return new Promise((resolve) => {
    let settled = false;
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(key);
      queued.delete(key);
      children.delete(key);
      resolve(finishTurn(member, session, text, lastText, error.message, collectSteps(events), emit, false, attachments));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(key);
      queued.delete(key);
      children.delete(key);
      const finalEvent = events.find((event) => event.type === 'final');
      const answer = (finalEvent?.text || lastText || '').trim();
      const stopped = child.killed || code === null;
      const error = code === 0 ? null : (stopped ? '已停止' : (finalEvent?.error ?? errorOf(stderr, `exit ${code}`)));
      // 回退路径也要把用量与耗时带上：以前这里完全不传 meta，
      // 一退回一次性进程，面板上的「花了多少、慢在哪」就全变空白。
      resolve(finishTurn(member, session, text, answer, error, collectSteps(events), emit, code === 0, attachments, finalEvent ? {
        usage: finalEvent.usage,
        usageTotal: finalEvent.turnUsage,
        durationMs: finalEvent.durationMs,
        firstTokenMs: finalEvent.firstTokenMs,
        mcpMs: finalEvent.mcpMs,
        model: finalEvent.model ?? member.model?.model ?? null,
        provider: finalEvent.provider ?? member.model?.provider ?? null,
        contextWindow: Number.isFinite(finalEvent.contextWindow) ? finalEvent.contextWindow : null,
        context: finalEvent.context ?? null,
      } : {}));
    });
  });
}

/**
 * 带流的一轮：优先走常驻进程；常驻进程起不来就退回一次性进程。
 * onEvent 收到内核事件原样（status / text / tool_call / tool_result / final）。
 */
export function streamTurn(member, session, text, onEvent, options = {}) {
  const attachments = Array.isArray(options.attachments) ? options.attachments : [];
  const mode = normalizeTurnMode(options.mode);
  const researchStage = options.researchStage === 'planning' ? 'planning' : 'research';
  const submissionId = normalizeSubmissionId(options.submissionId);
  const key = `${member.id}/${session.id}`;
  if (running.has(key)) throw new Error('这个会话正在跑，等它结束');
  running.add(key);
  markQueued(member, session);
  beginTurn(member, session, text, attachments, submissionId);
  const dir = memberDir(member.id);
  // 新一轮：分配 turnId、开 Turn Journal、建本会话的事件 seq 缓冲。
  const turnId = startTurnEvents({ memberId: member.id, memberDir: dir, sessionId: session.id });
  const journal = createTurnJournal({ memberDir: dir, memberId: member.id, sessionId: session.id, turnId, submissionState: 'accepted' });

  const emit = (event) => {
    observeSessionPhase(member, session, event);
    const envelope = envelopeFor({ memberId: member.id, memberDir: dir, sessionId: session.id, event });
    try { journal.observe(envelope); } catch { /* 日志失败不影响主流程 */ }
    try { onEvent?.(envelope); } catch {}
    // 旁白跟着内核事件走：每次「思考之后调用的那个工具」（tool_call）触发一次。
    try { narrator?.observe(envelope); } catch {}
    // 同一条事件也推给全局总线：页面刷新后能重新接上正在跑的轮次。
    poke('turn', { memberId: member.id, sessionId: session.id, event: envelope });
    if (envelope.type === 'done') {
      const errorText = String(envelope.error ?? '');
      const status = errorText === '已停止' ? 'cancelled' : (envelope.ok ? 'completed' : 'failed');
      try { journal.finish({ status, usage: envelope.usageTotal ?? envelope.usage ?? null, error: errorText }); } catch { /* ignore */ }
      try { persistTurnEvents({ memberId: member.id, memberDir: dir, sessionId: session.id }); } catch { /* ignore */ }
    }
  };
  const narrator = narrationEnabled(member) ? createNarrator({ member, session, text, emit }) : { observe() {} };
  if (permissionLevelOf(member) === 'admin') {
    return streamTurnElevated(member, session, text, onEvent, emit, attachments, mode, researchStage, submissionId);
  }

  let host;
  try {
    host = ensureHost(member);
  } catch {
    // 常驻起不来（比如环境被改坏）：退回一次性进程，宁可慢一轮也不断服务。
    // 注意：running 已经加过，回退时必须释放，否则这个会话永久显示「正在跑」。
    running.delete(key);
      queued.delete(key);
    return streamTurnOnce(member, session, text, onEvent, emit, attachments, mode, researchStage);
  }

  if (host.idleTimer) { clearTimeout(host.idleTimer); host.idleTimer = null; }

  const id = String(host.nextId++);
  const events = [];
  let lastText = '';

  return new Promise((resolve) => {
    const waiter = {
      events,
      // 正文是累计全文，不用把每一帧都留在内存里；只留最后一帧给中断时的回答。
      onEvent: (event) => {
        observeSessionPhase(member, session, event);
        if (event.type === 'text' && typeof event.text === 'string') lastText = event.text;
        else events.push(event);
        emit(event);
      },
      timer: HOST_TIMEOUT_MS > 0 ? setTimeout(() => {
        host.pending.delete(id);
        running.delete(key);
      queued.delete(key);
        try { host.child.stdin.write(`${JSON.stringify({ id, action: 'stop' })}\n`); } catch {}
        resolve(finishTurn(member, session, text, lastText, '内核超时未回', collectSteps(events), emit, false, attachments));
      }, HOST_TIMEOUT_MS) : null,
      reject: (error) => {
        clearTimeout(waiter.timer);
        running.delete(key);
      queued.delete(key);
        resolve(finishTurn(member, session, text, lastText, String(error?.message ?? error), collectSteps(events), emit, false, attachments));
        maybeDrainHost(host);
      },
      resolve: () => {
        clearTimeout(waiter.timer);
        running.delete(key);
      queued.delete(key);
        maybeDrainHost(host);
        // 只有没有别的轮次在排队时才挂空闲回收定时器；
        // 定时器触发时也要确认 hosts 里还是这个进程，否则会把新起的进程从表里删掉。
        if (host.idleTimer) { clearTimeout(host.idleTimer); host.idleTimer = null; }
        if (host.pending.size === 0) {
          host.idleTimer = setTimeout(() => {
            host.idleTimer = null;
            if (host.state === 'draining') { maybeDrainHost(host); return; }
            if (hosts.get(member.id) !== host) return;
            hosts.delete(member.id);
            try { host.child.kill(); } catch {}
          }, IDLE_MS);
          // 空闲回收定时器不该把进程钉住：CLI / 测试 / 一次性脚本跑完就该能退
          host.idleTimer.unref?.();
        }
        const finalEvent = events.find((event) => event.type === 'final');
        const ok = finalEvent ? finalEvent.reason?.kind !== 'error' && finalEvent.reason?.kind !== 'stopped' : false;
        const answer = (finalEvent?.text || lastText || '').trim();
        resolve(finishTurn(member, session, text, answer, ok ? null : (finalEvent?.error ?? (finalEvent ? '失败' : '内核没有交回 final')), collectSteps(events), emit, ok, attachments, {
          usage: finalEvent?.usage,
          usageTotal: finalEvent?.turnUsage,
          durationMs: finalEvent?.durationMs,
          bootMs: host.readyMs,
          firstTokenMs: finalEvent?.firstTokenMs,
          mcpMs: finalEvent?.mcpMs,
          model: finalEvent?.model ?? member.model?.model ?? null,
          provider: finalEvent?.provider ?? member.model?.provider ?? null,
          contextWindow: Number.isFinite(finalEvent?.contextWindow) ? finalEvent.contextWindow : null,
          context: finalEvent?.context ?? null,
        }));
      },
    };

    waiter.sessionId = session.id;
    host.pending.set(id, waiter);
    try {
      host.child.stdin.write(`${JSON.stringify({ id, sessionId: session.id, text, attachments, ...(mode ? { mode, researchStage } : {}) })}\n`);
    } catch (error) {
      // 写不进去（EPIPE / 流已销毁）说明这个常驻进程已经不可用了：
      //   - 立刻判死并从 hosts 里摘掉，否则下一次请求还会复用它，继续失败；
      //   - 把它身上其它会话的 pending 一并结束（它们等的这个进程已经不能干活了）；
      //   - 当前这一轮走一次性进程回退，仍然只写一条 assistant 记录。
      host.pending.delete(id);
      clearTimeout(waiter.timer);
      running.delete(key);
      queued.delete(key);
      invalidateHost(member.id, host, error?.code ?? error?.message ?? error);
      resolve(streamTurnOnce(member, session, text, onEvent, emit, attachments, mode, researchStage));
    }
  });
}

/** 向常驻 Host 发一条无 pending 的控制指令（如 run_bootstrap / cancel_run / cancel_child）；Host 不存在时按需拉起。 */
export function sendMemberHostControl(member, payload = {}) {
  // 测试/离线 API 场景不需要拉起真实常驻 Host（否则会为一个控制指令 spawn 一个进程并挂住）。
  if (process.env.MY_AGENT_NO_HOST_CONTROL === '1') return false;
  try {
    const host = ensureHost(member);
    if (!host || host.dead) return false;
    if (host.idleTimer) { clearTimeout(host.idleTimer); host.idleTimer = null; }
    const id = `control-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    host.child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
    return true;
  } catch {
    return false;
  }
}

/** API 解决等待对象后唤醒 Host Recovery Bootstrap（不直接调用模型/工具，仍走 Host Scheduler）。 */
export function wakeMemberHost(member) {
  return sendMemberHostControl(member, { action: 'run_bootstrap' });
}

// 只给测试用：把三张表暴露出来，好在不启动真内核的情况下断言「停谁、状态怎么报」。
// 生产代码不读取它，也不会写它；正常运行时它与 hosts/children/running 是同一份对象。
export function resetMemberHost(memberId) {
  const host = hosts.get(memberId);
  if (!host) return false;
  hosts.delete(memberId);
  try { host.child.kill(); } catch { /* 已退 */ }
  return true;
}

export const _testState = { hosts, children, running, drainingHosts };

/** 这个会话此刻有没有一轮在跑（面板据此决定消息是追加还是直接发）。 */
export function isRunning(memberId, sessionId) {
  const key = `${memberId}/${sessionId}`;
  return running.has(key) && !queued.has(key);
}
export function isQueued(memberId, sessionId) {
  return queued.has(`${memberId}/${sessionId}`);
}

/**
 * 「停这一轮」要停谁：纯函数，能单独测。
 * 两条硬规矩（单测锁住）：
 *   1. 常驻 kernel 进程可能同时在跑这个委员的多个会话——只能发「按会话的 stop 指令」，绝不能杀进程；
 *   2. 只有「一次性单会话进程」才允许 kill（它本来就只承载这一轮）。
 * 永远不会动 Workshop：my-workshop 的 run 是独立 detached worker，停会话不该牵连生产任务。
 */
export function resolveStop({ pendingSessionIds = [], hasOnceChild = false, sessionId }) {
  if (typeof sessionId !== 'string' || sessionId === '') return { action: 'none' };
  if (pendingSessionIds.includes(sessionId)) return { action: 'signal-host' };
  if (hasOnceChild === true) return { action: 'kill-once' };
  return { action: 'none' };
}

export function stopSession(memberId, sessionId, options = {}) {
  // 返回里同时保留老的 stopped 布尔，并补上新字段：
  //   state: none / requested（请求已发出）/ terminating（进程正在退出）/ stopped（已确认停下）/ failed
  //   requested：停止请求是否真的送到了目标（stdin 写失败就是 false）
  //   confirmed：是否已确认停下（默认不等待，confirmMs>0 时会有界等一小会儿）
  // 兼容性：stopped=true 仍然表示「我们这边已经把该做的做了」，老调用方不用改。
  const disc = readElevationDiscovery(memberDir(memberId));
  if (disc?.alive && running.has(`${memberId}/${sessionId}`)) {
    stopElevatedTurn(memberDir(memberId), sessionId).catch(() => {});
    return { stopped: true, state: 'requested', requested: true, confirmed: false };
  }
  const host = hosts.get(memberId);
  const pendingSessionIds = host && host.pending.size > 0
    ? [...host.pending.values()].map((waiter) => waiter.sessionId)
    : [];
  const decision = resolveStop({
    pendingSessionIds,
    hasOnceChild: children.has(`${memberId}/${sessionId}`),
    sessionId,
  });

  if (decision.action === 'signal-host') {
    // 按会话停，不盲停「最后一个」：否则两个会话同时跑会停错人
    const hit = [...host.pending.entries()].find(([, waiter]) => waiter.sessionId === sessionId);
    if (!hit) return { stopped: false, state: 'none', requested: false, confirmed: false };
    const [id, waiter] = hit;
    try {
      host.child.stdin.write(`${JSON.stringify({ id, sessionId, action: 'stop' })}\n`);
    } catch (error) {
      // 写不进去（stdin 已销毁 / 管道断开）＝请求根本没送到，不能报 stopped
      return {
        stopped: false,
        state: 'failed',
        requested: false,
        confirmed: false,
        error: `STOP_SIGNAL_FAILED:${error?.code ?? ''} ${error?.message ?? error}`.trim(),
      };
    }
    waiter.stopRequestedAt = Date.now();
    return confirmStop({ memberId, sessionId, host, waiter, state: 'requested', options });
  }

  if (decision.action === 'kill-once') {
    const child = children.get(`${memberId}/${sessionId}`);
    let delivered = false;
    try {
      // Node 的 child.kill() 返回 false 表示「信号没能发出去」（进程已退出 / 没有权限），
      // 不等于「已经停住」。这两种情况必须分开报，不能都塞进 stopped:true。
      delivered = child?.kill() !== false;
    } catch (error) {
      return {
        stopped: false,
        state: 'failed',
        requested: false,
        confirmed: false,
        error: `STOP_KILL_FAILED:${error?.code ?? ''} ${error?.message ?? error}`.trim(),
      };
    }
    if (!delivered) {
      const exited = !child || child.exitCode !== null || child.signalCode !== null;
      if (exited) {
        // 已经退出：目标其实已经停了，只是不需要再发信号
        return { stopped: true, state: 'stopped', requested: false, confirmed: true, note: '进程已退出，无需再发信号' };
      }
      return {
        stopped: false,
        state: 'failed',
        requested: false,
        confirmed: false,
        error: 'STOP_KILL_NOT_DELIVERED（信号没能发出，进程似乎既没退出也收不到信号）',
      };
    }
    return confirmStop({ memberId, sessionId, child, state: 'terminating', options });
  }

  return { stopped: false, state: 'none', requested: false, confirmed: false };
}

/**
 * 「请求已发出」不等于「已经停下」。默认立刻返回 requested/terminating；
 * 调用方给了 confirmMs 时，有界地等一小会儿再如实报告是 stopped 还是还没停。
 * 注意：等不到不是错误——内核可能正卡在一个长工具调用里，状态如实写 terminating 即可。
 */
function confirmStop({ memberId, sessionId, host, child, waiter, state, options }) {
  const confirmMs = Number.isFinite(options?.confirmMs) ? Math.max(0, options.confirmMs) : 0;
  const stillRunning = () => running.has(`${memberId}/${sessionId}`);
  if (confirmMs === 0) {
    return { stopped: true, state, requested: true, confirmed: false };
  }
  return new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const done = !stillRunning();
      if (done) {
        clearInterval(timer);
        resolve({ stopped: true, state: 'stopped', requested: true, confirmed: true });
        return;
      }
      if (Date.now() - started >= confirmMs) {
        clearInterval(timer);
        resolve({ stopped: true, state, requested: true, confirmed: false });
      }
    }, 40);
    timer.unref?.();
    // 进程提前退出也立刻收尾（一次性进程被杀 / 常驻进程崩了）
    child?.once?.('exit', () => {
      clearInterval(timer);
      resolve({ stopped: true, state: 'stopped', requested: true, confirmed: true });
    });
    if (state === 'requested' && !waiter) {
      clearInterval(timer);
      resolve({ stopped: false, state: 'none', requested: false, confirmed: false });
    }
  });
}
