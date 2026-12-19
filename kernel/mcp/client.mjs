// 我们自己的 MCP 客户端：起一个 stdio 子进程，按换行分帧的 JSON-RPC 说话。
// 只实现 agent 需要的四个动作：initialize、tools/list、tools/call、关闭。
// 不引第三方库。
//
// 2026-12-12 A档改造：
//   1. 断线自动重连（指数退避 500ms 起，最多 3 次），重连后重新 initialize；
//   2. 超时分级：initialize/tools/list 默认 20s，tools/call 默认 120s，可按 server 覆盖；
//   3. 工具结果超过 100KB 落盘 temp/mcp-results/，上下文里只留头尾与文件路径；
//   4. 关闭、超时、服务器错误都带 server 名，便于定位是哪个 MCP 挂了。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import pathMod from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { mcpChildEnv } from '../child-env.mjs';

// 协议协商：先试 MCP 2026-07-28 无握手 server/discover；老服务不认这个方法时
// 回退到旧版 initialize（支持 2025-11-25 及更早握手），不强制一端只支持一种。
export const MODERN_PROTOCOL_VERSION = '2026-07-28';
export const LEGACY_PROTOCOL_VERSION = '2025-11-25';
const PROTOCOL = LEGACY_PROTOCOL_VERSION;
const MODERN_META_PREFIX = 'io.modelcontextprotocol/';
const DISCOVERY_TIMEOUT_MS = 750;
const CLIENT_INFO = { name: 'my-agent', version: '0.2.0' };
// 0 = 不设超时（2026-12-13 用户令「不要加限制」）。等一个慢服务器是正常的；
// 真卡住了由人来停这一轮，不由定时器替人做决定。
const DEFAULT_LIST_TIMEOUT = 0;
const DEFAULT_CALL_TIMEOUT = 0;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX = 3;
const RESULT_LIMIT_BYTES = 100 * 1024;
const CLIENT_DIR = pathMod.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = process.env.MY_AGENT_HOME
  ? pathMod.resolve(process.env.MY_AGENT_HOME)
  : pathMod.resolve(CLIENT_DIR, '..', '..');
const RESULT_DIR = pathMod.join(ROOT_DIR, 'temp', 'mcp-results');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 按 UTF-8 边界裁一段文本：头部约 85%，尾部约 15%。导出来是为了能单独测边界。 */
export function clipToBytes(text, limitBytes) {
  const buf = Buffer.from(String(text ?? ''), 'utf8');
  if (buf.length <= limitBytes) return { text: String(text ?? ''), clipped: false, bytes: buf.length };
  const headBytes = Math.floor(limitBytes * 0.85);
  const tailBytes = limitBytes - headBytes;
  // toString 遇到被切开的半个字符会出 U+FFFD，去掉首尾那个就行。
  const head = buf.subarray(0, headBytes).toString('utf8').replace(/\uFFFD+$/, '');
  const tail = buf.subarray(buf.length - tailBytes).toString('utf8').replace(/^\uFFFD+/, '');
  return { text: `${head}\n\n…（中间省略 ${buf.length - Buffer.byteLength(head) - Buffer.byteLength(tail)} 字节）…\n\n${tail}`, clipped: true, bytes: buf.length };
}

/**
 * 一个 MCP 服务器连接。
 * spec: { serverName, command, args, env, cwd, timeoutMs?, listTimeoutMs? }
 */
export function connect(spec, options = {}) {
  const callTimeout = Number(spec.timeoutMs) || Number(options.timeoutMs) || DEFAULT_CALL_TIMEOUT;
  const listTimeout = Number(spec.listTimeoutMs) || Number(options.listTimeoutMs) || DEFAULT_LIST_TIMEOUT;

  let child = null;
  let rl = null;
  let nextId = 1;
  const pending = new Map();
  let stderrTail = '';
  let closed = true;
  let manualClose = false;
  let attempts = 0;
  // 服务自述与元数据：initialize 返回的 instructions 仅作能力说明，由 Prompt Composer 消费，不是授权或全局规则。
  let serverInstructions = '';
  let serverInfo = null;
  let serverCapabilities = {};
  let negotiatedProtocol = '';
  let protocolEra = 'legacy';
  let connecting = null;

  function modernMeta() {
    return {
      'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
      'io.modelcontextprotocol/clientCapabilities': {},
      'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
    };
  }

  function withModernMeta(params, modern) {
    if (!modern) return params ?? {};
    const base = params && typeof params === 'object' && !Array.isArray(params) ? { ...params } : {};
    base._meta = { ...(base._meta && typeof base._meta === 'object' ? base._meta : {}), ...modernMeta() };
    return base;
  }

  const failAll = (error) => {
    for (const [, waiter] of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    pending.clear();
  };

  function spawnChild() {
    child = spawn(spec.command, spec.args ?? [], {
      cwd: spec.cwd,
      // 只给 MCP 子进程基础运行环境 + 该服务显式配置的 env / 任务 env（env:/vault: 引用先解析），
      // 不把 Host 进程里的模型 Key、token 等无关敏感环境变量整份继承下去。
      env: mcpChildEnv(spec.env ?? {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    closed = false;
    stderrTail = '';

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-4000);
    });

    child.on('close', (code) => {
      closed = true;
      if (manualClose) return;
      failAll(new Error(`MCP_CLOSED:${spec.serverName}:${code ?? 'signal'} ${stderrTail.split(String.fromCharCode(10)).slice(-2).join(' ')}`));
    });
    child.on('error', (error) => {
      closed = true;
      failAll(new Error(`MCP_SPAWN_FAILED:${spec.serverName}:${error.message}`));
    });

    rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.id === undefined) return; // 通知：本版不需要
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(`MCP_ERROR:${spec.serverName}:${message.error.message ?? 'unknown'}`));
      else waiter.resolve(message.result);
    });
  }

  // 2026-12-12：加 signal。点「停止」时原来只掐了模型请求，卡在工具里的调用要等满
  // callTimeout（120s）才回来，页面看着像停不掉。现在 abort 会清定时器、从 pending 里
  // 摘掉这条请求，并给服务器发一条标准取消通知（notifications/cancelled）。
  function requestRaw(method, params, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      if (closed) { reject(new Error(`MCP_CLOSED:${spec.serverName}`)); return; }
      if (signal?.aborted) {
        reject(Object.assign(new Error(`MCP_ABORTED:${spec.serverName}:${method}`), { name: 'AbortError' }));
        return;
      }
      const id = nextId++;
      const cleanup = () => {
        clearTimeout(timer);
        pending.delete(id);
        signal?.removeEventListener?.('abort', onAbort);
      };
      const timer = timeoutMs > 0 ? setTimeout(() => {
        cleanup();
        reject(new Error(`MCP_TIMEOUT:${spec.serverName}:${method}:${timeoutMs}ms`));
      }, timeoutMs) : null;
      const onAbort = () => {
        cleanup();
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'client aborted' } })}${String.fromCharCode(10)}`);
        } catch { /* 进程已经退出，通知发不出去也不影响本端立刻收手 */ }
        reject(Object.assign(new Error(`MCP_ABORTED:${spec.serverName}:${method}`), { name: 'AbortError' }));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      // 正常回包时也要摘掉 abort 监听：否则这一轮的 signal 上会一直挂着监听，
      // 之后真 abort 时会多发出一次无关的 cancelled 通知。
      pending.set(id, {
        resolve: (value) => { cleanup(); resolve(value); },
        reject: (error) => { cleanup(); reject(error); },
        timer,
      });
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}${String.fromCharCode(10)}`);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  async function initialize() {
    protocolEra = 'legacy';
    // 1) 现代协议：无握手，server/discover 一次拿服务信息；给旧服务一个短超时，
    //    它们不认这个 method 或永不回包时立刻转旧版 initialize。
    try {
      const discovered = await requestRaw('server/discover', withModernMeta({}, true), Math.min(DISCOVERY_TIMEOUT_MS, listTimeout > 0 ? listTimeout : DISCOVERY_TIMEOUT_MS));
      const supported = Array.isArray(discovered?.supportedVersions) ? discovered.supportedVersions : [];
      if (discovered && (supported.includes(MODERN_PROTOCOL_VERSION) || supported.length === 0)) {
        protocolEra = 'modern';
        serverInstructions = typeof discovered?.instructions === 'string' ? discovered.instructions.trim() : '';
        serverInfo = discovered?.serverInfo && typeof discovered.serverInfo === 'object' ? { ...discovered.serverInfo } : null;
        serverCapabilities = discovered?.capabilities && typeof discovered.capabilities === 'object' ? discovered.capabilities : {};
        negotiatedProtocol = MODERN_PROTOCOL_VERSION;
        return;
      }
    } catch (error) {
      if (error?.code === 'MCP_CLOSED' || /MCP_SPAWN_FAILED/.test(String(error?.message ?? ''))) throw error;
      // 旧版服务器：继续握手路径
    }
    // 2) 旧版握手（兼容 2025-11-25 / 2025-06-18 / 2025-03-26 / 2024-11-05 服务）。
    const init = await requestRaw('initialize', {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    }, listTimeout);
    serverInstructions = typeof init?.instructions === 'string' ? init.instructions.trim() : '';
    serverInfo = init?.serverInfo && typeof init.serverInfo === 'object' ? { ...init.serverInfo } : null;
    serverCapabilities = init?.capabilities && typeof init.capabilities === 'object' ? init.capabilities : {};
    negotiatedProtocol = typeof init?.protocolVersion === 'string' ? init.protocolVersion : '';
    // 服务端若在 initialize 中回现代版本，仍按现代协议发后续请求元数据。
    if (negotiatedProtocol === MODERN_PROTOCOL_VERSION) protocolEra = 'modern';
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}${String.fromCharCode(10)}`);
    } catch { /* 通知发不出去不影响后续请求 */ }
  }

  /** 断线后重连；单飞，避免并发请求各起一个进程。 */
  async function ensureOpen() {
    if (!closed) return;
    if (manualClose) throw new Error(`MCP_CLOSED:${spec.serverName}:manual`);
    if (connecting) return connecting;
    if (attempts >= RECONNECT_MAX) throw new Error(`MCP_UNAVAILABLE:${spec.serverName}（重连 ${RECONNECT_MAX} 次仍失败）`);

    connecting = (async () => {
      let lastError = null;
      while (attempts < RECONNECT_MAX) {
        const wait = RECONNECT_BASE_MS * 2 ** attempts;
        attempts += 1;
        await sleep(wait);
        try {
          spawnChild();
          await initialize();
          attempts = 0;
          return;
        } catch (error) {
          lastError = error;
          try { child?.kill(); } catch { /* 已经退出 */ }
          closed = true;
        }
      }
      throw new Error(`MCP_RECONNECT_FAILED:${spec.serverName}:${lastError?.message ?? 'unknown'}`);
    })().finally(() => {
      connecting = null;
    });
    return connecting;
  }

  async function request(method, params, timeoutMs, signal) {
    if (signal?.aborted) throw Object.assign(new Error(`MCP_ABORTED:${spec.serverName}:${method}`), { name: 'AbortError' });
    await ensureOpen();
    return requestRaw(method, withModernMeta(params, protocolEra === 'modern'), timeoutMs, signal);
  }

  const session = {
    name: spec.serverName,
    async start() {
      spawnChild();
      try {
        await initialize();
        const list = await requestRaw('tools/list', withModernMeta({}, protocolEra === 'modern'), listTimeout);
        return list.tools ?? [];
      } catch (error) {
        // initialize 超时/失败时子进程还活着；不关会留一个连不上的服务器进程。
        session.close();
        throw error;
      }
    },
    async call(toolName, args, signal) {
      return request('tools/call', { name: toolName, arguments: args ?? {} }, callTimeout, signal);
    },
    /** initialize 返回的 instructions（重连后会跟着刷新）。 */
    instructions() {
      return serverInstructions;
    },
    /** MCP 服务自描述与协商结果快照（重连/重新 initialize 后刷新）。 */
    metadata() {
      return {
        serverName: spec.serverName,
        name: serverInfo?.name ?? '',
        version: serverInfo?.version ?? '',
        serverInfo: serverInfo ? { ...serverInfo } : null,
        protocolVersion: negotiatedProtocol,
        protocolEra,
        capabilities: { ...serverCapabilities },
        instructions: serverInstructions,
        workspace: spec.workspace ?? null,
      };
    },
    close() {
      manualClose = true;
      closed = true;
      try { rl?.close(); } catch { /* 已经关了 */ }
      try { child?.stdin.end(); } catch { /* 进程可能已退出 */ }
      try { child?.kill(); } catch { /* 同上 */ }
      failAll(new Error(`MCP_CLOSED:${spec.serverName}:manual`));
    },
  };

  return session;
}

/** 把 MCP tools/call 的 content 拆成 text / image / 其他类型（其他类型记名字，不静默丢掉）。
 *  图片按 MCP ImageContent 原样保留：{ mimeType, data(base64) }。 */
export function extractMcpContent(result) {
  const parts = Array.isArray(result?.content) ? result.content : [];
  const texts = [];
  const images = [];
  const other = [];
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') texts.push(part.text);
    else if (part.type === 'image' && typeof part.data === 'string' && part.data !== '') {
      images.push({ mimeType: String(part.mimeType || 'image/png'), data: part.data });
    } else other.push(String(part.type ?? 'unknown'));
  }
  return { texts, images, other };
}

/** 从 tools/call 的返回里取出文本；失败时抛错，让上层看到原因。
 *  服务器给了 structuredContent 就用它（省掉从文本里猜 JSON 结构）；
 *  没有才退回 text 通道，老服务器照样能接。 */
async function textBodyOf(result, options = {}) {
  const parts = Array.isArray(result?.content) ? result.content : [];
  const text = parts.filter((part) => part?.type === 'text').map((part) => part.text).join(String.fromCharCode(10));
  if (result?.isError) {
    const payload = result.structuredContent;
    const detail = payload?.error;
    if (detail && typeof detail === 'object') {
      const parts2 = [detail.code, detail.message].filter(Boolean).join('：');
      throw new Error(`MCP_TOOL_ERROR:${String(parts2).slice(0, 500)}${detail.hint ? `（建议：${detail.hint}）` : ''}`);
    }
    throw new Error(`MCP_TOOL_ERROR:${String(text).slice(0, 500)}`);
  }

  const structured = result?.structuredContent;
  const body = structured && typeof structured === 'object' ? JSON.stringify(structured, null, 2) : text;
  const clipped = clipToBytes(body, RESULT_LIMIT_BYTES);
  if (!clipped.clipped) return body;

  // 超过上限就落盘全文；写不进去也不能让这次调用失败。
  // 文件名带随机后缀：并发调用同一毫秒也不会互相覆盖。
  const name = `${options.serverName ?? 'mcp'}-${options.toolName ?? 'result'}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}.txt`
    .replace(/[^A-Za-z0-9._-]/g, '_');
  const file = pathMod.join(RESULT_DIR, name);
  let note = '';
  try {
    await fs.mkdir(RESULT_DIR, { recursive: true });
    await fs.writeFile(file, body, 'utf8');
    note = `（完整结果 ${clipped.bytes} 字节，全文在 ${file}；需要时用 read 分段读）`;
    pruneResultDir().catch(() => {});
  } catch (error) {
    note = `（完整结果 ${clipped.bytes} 字节，落盘失败：${error?.message ?? error}）`;
  }
  return `${clipped.text}\n\n${note}`;
}

/** temp/mcp-results 清理：只保留最近 RESULT_KEEP_FILES 个文件，或删掉超过 RESULT_KEEP_DAYS 天的旧文件。 */
const RESULT_KEEP_FILES = 200;
const RESULT_KEEP_DAYS = 7;
export async function pruneResultDir(dir = RESULT_DIR) {
  let names = [];
  try { names = await fs.readdir(dir); } catch { return { removed: 0 }; }
  const rows = [];
  for (const name of names) {
    if (name.endsWith('.tmp') || name === 'images') continue;
    try {
      const stat = await fs.stat(pathMod.join(dir, name));
      if (stat.isFile()) rows.push({ name, mtimeMs: stat.mtimeMs, size: stat.size });
    } catch { /* 文件刚被删 */ }
  }
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const cutoff = Date.now() - RESULT_KEEP_DAYS * 24 * 3600 * 1000;
  let removed = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (index >= RESULT_KEEP_FILES || row.mtimeMs < cutoff) {
      try { await fs.rm(pathMod.join(dir, row.name), { force: true }); removed += 1; } catch { /* ignore */ }
    }
  }
  return { removed };
}

/** 兼容旧调用：只要文本。 */
export async function textOf(result, options = {}) {
  const { images, other } = extractMcpContent(result);
  const body = await textBodyOf(result, options);
  const extra = other.length > 0 ? `\n（结果里还有 ${other.length} 个未识别的内容类型：${[...new Set(other)].join('、')}）` : '';
  // 有图片但调用方只要文本时：不能假装没有图片——明确写出来（图片本体由 toolResultOf 的调用方处理）。
  const imageNote = images.length > 0 ? `\n（结果里还有 ${images.length} 张图片${extra ? '' : ''}）` : '';
  return `${body}${extra}${imageNote}`;
}

/** 工具结果（多模态）：{ text, images }。图片是 MCP ImageContent 的 { mimeType, data(base64) } 数组。 */
export async function toolResultOf(result, options = {}) {
  const { images, other } = extractMcpContent(result);
  const body = await textBodyOf(result, options);
  const extra = other.length > 0 ? `\n（结果里还有 ${other.length} 个未识别的内容类型：${[...new Set(other)].join('、')}）` : '';
  return { text: `${body}${extra}`, images };
}
